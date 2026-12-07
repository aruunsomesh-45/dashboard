import { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { functionsBaseUrl, getAdminClient } from "@/lib/supabaseServer";
import {
  ADMIN_ROLES,
  RouteError,
  SessionContext,
  TenantContext,
  errorJson,
  requireSession,
  requireTenant,
  withSessionCookies,
} from "@/lib/serverAuth";
import { handleAccountRoute } from "@/lib/accountRoutes";
import { handleAttributionRoute } from "@/lib/attributionRoutes";
import { handleWorkspaceRoute } from "@/lib/workspaceRoutes";
import { decryptCredentialsFromPgHex, encryptCredentialsToPgHex, isEncryptionConfigured } from "@/lib/credentialCrypto";

/**
 * Catch-all dashboard API (a Vercel serverless function).
 *
 * Every route below authenticates the Supabase session and verifies workspace membership + brand ownership
 * BEFORE the service-role client reads tenant data. Routes with no real data source answer an explicit
 * error instead of fabricated success. Unknown paths are 404.
 */
export const dynamic = "force-dynamic";

type Params = { params: { path?: string[] } };
export const GET = (req: NextRequest, { params }: Params) => handleRequest(req, params?.path || [], "GET");
export const POST = (req: NextRequest, { params }: Params) => handleRequest(req, params?.path || [], "POST");
export const PUT = (req: NextRequest, { params }: Params) => handleRequest(req, params?.path || [], "PUT");
export const PATCH = (req: NextRequest, { params }: Params) => handleRequest(req, params?.path || [], "PATCH");
export const DELETE = (req: NextRequest, { params }: Params) => handleRequest(req, params?.path || [], "DELETE");

const PROVIDERS = new Set(["shopify", "razorpay", "delhivery", "meta_ads", "instagram"]);
const PROVIDER_DISPLAY: Record<string, string> = {
  shopify: "Shopify",
  razorpay: "Razorpay",
  delhivery: "Delhivery",
  meta_ads: "Meta Ads",
  instagram: "Instagram",
};
const SYNC_FUNCTIONS: Record<string, string> = {
  "shopify/sync-now": "shopify-sync",
  "marketing/sync-now": "meta-ads-sync",
  "payments/sync-now": "razorpay-sync",
  "instagram/sync-now": "instagram-sync",
  "logistics/sync-now": "delhivery-sync",
};

/** Window for a manual Meta sync: `days` (1-90) ending `end_offset_days` before today. */
function metaWindow(req: NextRequest): Record<string, number> {
  const q = req.nextUrl.searchParams;
  const days = Math.min(90, Math.max(1, parseInt(q.get("days") || "30", 10) || 30));
  const endOffset = Math.min(3650, Math.max(0, parseInt(q.get("end_offset_days") || "0", 10) || 0));
  return { days, end_offset_days: endOffset };
}

function notAvailable(feature: string) {
  return NextResponse.json(
    { error: `${feature} is not available in the serverless deployment yet.` },
    { status: 501 },
  );
}

async function handleRequest(req: NextRequest, rawPathParts: string[], method: string) {
  const pathParts = rawPathParts.filter(Boolean);
  const fullPath = pathParts.join("/");
  try {
    // ── Account features: 2FA, password reset, invitations (lib/accountRoutes.ts) ──
    const account = await handleAccountRoute(req, fullPath, method);
    if (account) return account;

    // ── Workspace management: create / rename / delete workspace, create brand, change or remove members ──
    const workspaceManagement = await handleWorkspaceRoute(req, pathParts, method);
    if (workspaceManagement) return workspaceManagement;

    // ── /w/:slug/... ──────────────────────────────────────────────────────────
    if (pathParts[0] !== "w" || pathParts.length < 3) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    const wsSlug = pathParts[1];
    const admin = getAdminClient();
    const session = await requireSession(req, admin);
    const respond = (body: unknown, status = 200) => withSessionCookies(NextResponse.json(body, { status }), session);

    // /w/:slug/b/:brandId/<action>
    if (pathParts[2] === "b" && pathParts.length >= 5) {
      const brandId = pathParts[3];
      const action = pathParts.slice(4).join("/");
      const isWrite = method !== "GET";
      const writeNeedsAdmin = action === "integrations" || action.startsWith("logistics/ndr/");
      const tenant = await requireTenant(admin, session, wsSlug, brandId, isWrite && writeNeedsAdmin ? ADMIN_ROLES : undefined);
      const range = resolveDateRange(req);

      if (method === "GET") {
        switch (action) {
          case "shopify/stats":
            return respond(await shopifyStats(admin, tenant, range));
          case "metrics":
            return respond(await overviewMetrics(admin, tenant, range));
          case "pnl":
            return respond(await profitAndLoss(admin, tenant, range));
          case "payments/stats":
          case "payments":
            return respond(await paymentStats(admin, tenant));
          case "payments/transactions":
            return respond(await paymentTransactions(admin, tenant, req));
          case "marketing/stats":
            return respond(await marketingStats(admin, tenant));
          case "logistics/summary":
            return respond(await logisticsSummary(admin, tenant));
          case "logistics/shipments":
          case "logistics":
            return respond(await logisticsShipments(admin, tenant, req));
          case "integrations":
            return respond(await listIntegrations(admin, tenant));
        }
      }
      // Phase 4 attribution: campaign links, campaign report, Meta comparison (lib/attributionRoutes.ts)
      if (action.startsWith("attribution/")) {
        return respond(await handleAttributionRoute(admin, tenant, session, req, action, method));
      }
      if (action === "integrations" && (method === "POST" || method === "PUT")) {
        return respond(await saveIntegration(admin, tenant, req));
      }
      if (action === "integrations" && method === "DELETE") {
        return respond(await disconnectIntegration(admin, tenant, req));
      }
      if (method === "POST" && SYNC_FUNCTIONS[action]) {
        // Optional body: waybill numbers for the Delhivery sync (other syncs send no body).
        const extra = await req.json().catch(() => ({} as Record<string, unknown>));
        const awbs = Array.isArray(extra?.awbs) ? extra.awbs : undefined;
        const res = await forwardToEdgeFunction(SYNC_FUNCTIONS[action], session, {
          workspace_id: tenant.workspaceId,
          brand_id: tenant.brand!.id,
          ...(awbs ? { awbs } : {}),
          // The Meta sync runs one window at a time (the Marketing page walks back through the year).
          ...(action === "marketing/sync-now" ? metaWindow(req) : {}),
        });
        return withSessionCookies(res, session);
      }
      if (method === "POST" && action.startsWith("logistics/ndr/")) {
        return notAvailable("Carrier NDR actions");
      }
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    // /w/:slug/members, /w/:slug/invites
    const sub = pathParts.slice(2).join("/");
    if (sub === "members" && method === "GET") {
      const tenant = await requireTenant(admin, session, wsSlug, null);
      const { data, error } = await admin
        .from("tenancy_workspacemember")
        .select("id, role, created_at, user:accounts_user(id, email, first_name, last_name, mfa_enabled, created_at)")
        .eq("workspace_id", tenant.workspaceId);
      if (error) throw new Error(error.message);
      return respond(data || []);
    }
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  } catch (err) {
    return errorJson(err);
  }
}

// ─── helpers ────────────────────────────────────────────────────────────────

function clampDays(raw: string | null): number {
  const n = parseInt(raw || "30", 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, 1), 365) : 30;
}

function clampLimit(req: NextRequest, fallback = 100): number {
  const n = parseInt(req.nextUrl.searchParams.get("limit") || String(fallback), 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, 1), 500) : fallback;
}

function sinceIso(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

/**
 * `analytics_factadsdaily.fact_date` is a bare calendar date with no time zone of its own: it is Meta's
 * `date_start`, reported in the ad account's local day (IST here — the same assumption `localToUtcIso` in
 * the sync functions makes for courier timestamps). Slicing an instant's UTC ISO string to get "the date"
 * is wrong for IST (UTC+5:30): local midnight is 18:30 UTC the day before, so the UTC slice of a since/until
 * boundary lands on the wrong calendar date and silently shifts the ad-spend window by a day. Shift the
 * instant into IST first, then take the date.
 */
function istDateString(iso: string): string {
  return new Date(new Date(iso).getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

type DateRange = { since: string; until: string; days: number };

/**
 * The window a metrics/pnl/shopify-stats request covers. `from`/`to` (ISO instants, inclusive) are the
 * exact boundaries the date-range picker shows the user, and win when present — this is what makes picking
 * an arbitrary past range (not just "last N days ending today") actually filter to that range. `days` alone
 * is kept for backwards compatibility and falls back to "last N days ending now".
 */
function resolveDateRange(req: NextRequest): DateRange {
  const q = req.nextUrl.searchParams;
  const fromRaw = q.get("from");
  const toRaw = q.get("to");
  if (fromRaw && toRaw) {
    const since = new Date(fromRaw);
    const until = new Date(toRaw);
    if (!Number.isNaN(since.getTime()) && !Number.isNaN(until.getTime()) && since.getTime() <= until.getTime()) {
      const days = Math.max(1, Math.ceil((until.getTime() - since.getTime()) / 86_400_000));
      return { since: since.toISOString(), until: until.toISOString(), days };
    }
  }
  const days = clampDays(q.get("days"));
  return { since: sinceIso(days), until: new Date().toISOString(), days };
}

/** PostgREST caps a response at max-rows (1000 by default); page through so totals are not silently truncated. */
async function fetchAll<T>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: any }>, cap = 50_000): Promise<T[]> {
  const out: T[] = [];
  const page = 1000;
  for (let from = 0; from < cap; from += page) {
    const { data, error } = await build(from, from + page - 1);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < page) break;
  }
  return out;
}

const sum = (rows: any[], key: string) => rows.reduce((s, r) => s + (Number(r[key]) || 0), 0);

const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * Revenue for a set of Shopify orders, in minor units. How the stored columns relate (see the Shopify mapper):
 *   gross_amount = Shopify total_price: AFTER discounts, INCLUDING tax and shipping (what the customer paid)
 *   net_sales    = gross_amount - tax - shipping (product revenue after discounts)
 * So the P&L waterfall is:
 *   gross_sales (before discounts) = net_sales + discount
 *   - discounts
 *   - refunds (orders Shopify marks fully refunded; partial refund amounts are not synced)
 *   = net_sales_minor
 * Cancelled and voided orders are never revenue. Tax and shipping charged are reported alongside, not in net sales.
 */
function revenueSummary(orders: any[]) {
  const valid = orders.filter((o) => !o.cancelled_at && o.financial_status !== "voided");
  const refunded = valid.filter((o) => o.financial_status === "refunded");
  const kept = valid.filter((o) => o.financial_status !== "refunded");
  const discounts = sum(valid, "discount_amount");
  const gross = sum(valid, "net_sales") + discounts;
  const refunds = sum(refunded, "net_sales");
  const net = gross - discounts - refunds;
  const count = kept.length;
  return {
    gross_sales_minor: gross,
    discount_total_minor: discounts,
    refunds_minor: refunds,
    net_sales_minor: net,
    tax_total_minor: sum(kept, "tax_amount"),
    shipping_total_minor: sum(kept, "shipping_amount"),
    order_total_minor: sum(kept, "gross_amount"),
    order_count: count,
    refunded_order_count: refunded.length,
    partially_refunded_order_count: kept.filter((o) => o.financial_status === "partially_refunded").length,
    aov_minor: count ? Math.round(net / count) : 0,
  };
}

/** % change from `prev` to `cur`; null when there is no previous value to compare against. */
const changePct = (cur: number, prev: number) => (prev > 0 ? round1(((cur - prev) / prev) * 100) : null);

async function shopifyStats(admin: SupabaseClient, tenant: TenantContext, range: DateRange) {
  const brandId = tenant.brand!.id;
  const { since, until, days } = range;
  // Previous period = the same-length window immediately before `since`, for the "vs previous period" comparison.
  const windowMs = new Date(until).getTime() - new Date(since).getTime();
  const prevSince = new Date(new Date(since).getTime() - windowMs).toISOString();
  const all = await fetchAll<any>((from, to) =>
    admin
      .from("commerce_order")
      .select(
        "id, provider_id, order_number, currency, gross_amount, discount_amount, tax_amount, shipping_amount, net_sales, financial_status, fulfillment_status, cancelled_at, source_created_at, customer:commerce_customer(email, first_name, last_name)",
      )
      .eq("brand_id", brandId)
      .gte("source_created_at", prevSince)
      .lte("source_created_at", until)
      .order("source_created_at", { ascending: false })
      .range(from, to),
  );
  const orders = all.filter((o) => o.source_created_at >= since && o.source_created_at <= until);
  const current = revenueSummary(orders);
  const previous = revenueSummary(all.filter((o) => o.source_created_at < since));
  const live = orders.filter((o) => !o.cancelled_at && o.financial_status !== "voided" && o.financial_status !== "refunded");
  const count = live.length;

  const recent = orders.slice(0, 50);
  const lineCounts = new Map<string, number>();
  if (recent.length) {
    const { data: lines } = await admin.from("commerce_orderline").select("order_id").in("order_id", recent.map((o) => o.id));
    for (const l of lines || []) lineCounts.set(l.order_id, (lineCounts.get(l.order_id) || 0) + 1);
  }

  return {
    brand: tenant.brand,
    days,
    since,
    until,
    metrics: current,
    previous: {
      net_sales_minor: previous.net_sales_minor,
      aov_minor: previous.aov_minor,
      order_count: previous.order_count,
    },
    change_pct: {
      net_sales: changePct(current.net_sales_minor, previous.net_sales_minor),
      aov: changePct(current.aov_minor, previous.aov_minor),
      orders: changePct(current.order_count, previous.order_count),
    },
    funnel: {
      placed: count,
      paid: live.filter((o) => o.financial_status === "paid").length,
      fulfilled: live.filter((o) => o.fulfillment_status === "fulfilled").length,
      partial: live.filter((o) => o.fulfillment_status === "partial").length,
      unfulfilled: live.filter((o) => o.fulfillment_status === "unfulfilled").length,
    },
    orders: recent.map((o) => ({
      id: o.id,
      provider_id: o.provider_id,
      order_number: o.order_number || "",
      customer_email: o.customer?.email || "",
      customer_name: [o.customer?.first_name, o.customer?.last_name].filter(Boolean).join(" ") || "Guest",
      currency: o.currency,
      gross_amount: o.gross_amount,
      discount_amount: o.discount_amount,
      tax_amount: o.tax_amount,
      shipping_amount: o.shipping_amount,
      net_sales: o.net_sales,
      financial_status: o.financial_status,
      fulfillment_status: o.fulfillment_status,
      source_created_at: o.source_created_at,
      lines_count: lineCounts.get(o.id) || 0,
    })),
  };
}

async function overviewMetrics(admin: SupabaseClient, tenant: TenantContext, range: DateRange) {
  const brandId = tenant.brand!.id;
  const { since, until } = range;
  const [orders, ads, newCustomers] = await Promise.all([
    // Unbounded by date: "orders to be shipped" is the live fulfillment queue, not a per-period metric.
    fetchAll<any>((from, to) =>
      admin
        .from("commerce_order")
        .select("net_sales, discount_amount, fulfillment_status, financial_status, cancelled_at, source_created_at")
        .eq("brand_id", brandId)
        .is("cancelled_at", null)
        .range(from, to),
    ),
    fetchAll<any>((from, to) =>
      admin
        .from("analytics_factadsdaily")
        .select("spend_minor")
        .eq("brand_id", brandId)
        .gte("fact_date", istDateString(since))
        .lte("fact_date", istDateString(until))
        .range(from, to),
    ),
    fetchAll<any>((from, to) =>
      admin
        .from("commerce_customer")
        .select("id")
        .eq("brand_id", brandId)
        .gte("source_created_at", since)
        .lte("source_created_at", until)
        .range(from, to),
    ),
  ]);
  const toShip = orders.filter((o) => o.fulfillment_status === "unfulfilled" && o.financial_status === "paid").length;
  const windowNet = revenueSummary(orders.filter((o) => o.source_created_at && o.source_created_at >= since && o.source_created_at <= until)).net_sales_minor;
  const spend = sum(ads, "spend_minor");
  const acquired = newCustomers.length;
  const na = { value: null, available: false };
  return {
    metrics: {
      // Blended ROAS = net sales / Meta spend over the same window; unavailable until ad spend is synced.
      blended_roas: spend > 0 ? { value: Math.round((windowNet / spend) * 100) / 100, available: true } : na,
      // Blended CAC = Meta spend / new customers acquired over the same window; unavailable until both are synced.
      blended_cac: spend > 0 && acquired > 0 ? { value: Math.round(spend / acquired), available: true } : na,
      delivery_success_pct: na,
      orders_to_be_shipped: { value: toShip, available: true },
      number_of_disputes: na, // no dispute source is synced
      organic_engagement: na,
    },
  };
}

/**
 * P&L ("Option 1": benchmark unit economics). Revenue and Meta ad spend are real synced data for the
 * selected window. COGS, gateway fees and freight are ESTIMATES from the benchmarks below, flagged as such
 * in the response, until real cost sources are connected. Fixed overheads are not tracked, so EBITDA is
 * null rather than a number that silently assumes zero overheads.
 */
const PNL_ASSUMPTIONS = {
  cogs_pct_of_net: 35,
  gateway_fee_pct_of_net: 2,
  freight_per_order_minor: 7500,
} as const;

async function profitAndLoss(admin: SupabaseClient, tenant: TenantContext, range: DateRange) {
  const brandId = tenant.brand!.id;
  const { since, until, days } = range;
  const [orders, ads, meta] = await Promise.all([
    fetchAll<any>((from, to) =>
      admin
        .from("commerce_order")
        .select("gross_amount, discount_amount, tax_amount, shipping_amount, net_sales, financial_status, cancelled_at, source_created_at")
        .eq("brand_id", brandId)
        .gte("source_created_at", since)
        .lte("source_created_at", until)
        .range(from, to),
    ),
    fetchAll<any>((from, to) =>
      admin
        .from("analytics_factadsdaily")
        .select("spend_minor")
        .eq("brand_id", brandId)
        .gte("fact_date", istDateString(since))
        .lte("fact_date", istDateString(until))
        .range(from, to),
    ),
    integrationStatus(admin, brandId, "meta_ads"),
  ]);

  const rev = revenueSummary(orders);
  const net = rev.net_sales_minor;
  const pct = (v: number | null) => (v == null || net <= 0 ? null : round1((v / net) * 100));

  const metaConnected = !!meta && meta.status !== "disconnected";
  // Real spend for the same window; null (shown as "—") only when Meta was never connected and nothing is synced.
  const adSpend = ads.length || metaConnected ? sum(ads, "spend_minor") : null;

  const cogs = Math.round((net * PNL_ASSUMPTIONS.cogs_pct_of_net) / 100);
  const gateway = Math.round((net * PNL_ASSUMPTIONS.gateway_fee_pct_of_net) / 100);
  const freight = rev.order_count * PNL_ASSUMPTIONS.freight_per_order_minor;
  const grossMargin = net - cogs;
  const cm1 = grossMargin - (adSpend ?? 0) - gateway - freight;

  return {
    brand: tenant.brand,
    days,
    since,
    until,
    revenue: rev,
    lines: {
      gross_sales_minor: rev.gross_sales_minor,
      discounts_minor: rev.discount_total_minor,
      refunds_minor: rev.refunds_minor,
      net_revenue_minor: net,
      cogs_minor: cogs,
      gross_margin_minor: grossMargin,
      ad_spend_minor: adSpend,
      gateway_charges_minor: gateway,
      shipping_costs_minor: freight,
      cm1_minor: cm1,
      fixed_overhead_minor: null,
      ebitda_minor: null,
    },
    pct_of_net: {
      gross_sales: pct(rev.gross_sales_minor),
      discounts: pct(rev.discount_total_minor),
      refunds: pct(rev.refunds_minor),
      cogs: pct(cogs),
      gross_margin: pct(grossMargin),
      ad_spend: pct(adSpend),
      gateway_charges: pct(gateway),
      shipping_costs: pct(freight),
      cm1: pct(cm1),
      ebitda: null,
    },
    memo: {
      tax_collected_minor: rev.tax_total_minor,
      shipping_charged_minor: rev.shipping_total_minor,
      partially_refunded_order_count: rev.partially_refunded_order_count,
    },
    estimated: ["cogs_minor", "gateway_charges_minor", "shipping_costs_minor"],
    assumptions: PNL_ASSUMPTIONS,
    sources: { ad_spend: adSpend == null ? "not_connected" : "meta_ads" },
  };
}

async function integrationStatus(admin: SupabaseClient, brandId: string, provider: string) {
  const { data } = await admin
    .from("integrations_integration")
    .select("status, last_synced_at, last_error_message")
    .eq("brand_id", brandId)
    .eq("provider", provider)
    .maybeSingle();
  return data;
}

async function paymentStats(admin: SupabaseClient, tenant: TenantContext) {
  const brandId = tenant.brand!.id;
  const [attempts, integ] = await Promise.all([
    fetchAll<any>((from, to) => admin.from("commerce_paymentattempt").select("status, method, amount_minor").eq("brand_id", brandId).range(from, to)),
    integrationStatus(admin, brandId, "razorpay"),
  ]);
  const captured = attempts.filter((p) => p.status === "captured");
  const byMethod: Record<string, number> = {};
  for (const p of captured) byMethod[p.method || "other"] = (byMethod[p.method || "other"] || 0) + 1;
  const method_splits: Record<string, number> = {};
  for (const [m, n] of Object.entries(byMethod)) method_splits[m] = Math.round((n / captured.length) * 1000) / 10;
  return {
    connected: integ?.status === "connected",
    provider: "razorpay",
    payment_count: captured.length,
    attempt_count: attempts.length,
    authorized_rate: attempts.length ? Math.round((captured.length / attempts.length) * 1000) / 10 : null,
    total_captured_minor: sum(captured, "amount_minor"),
    total_fees_minor: null, // Razorpay fees are not synced
    method_splits,
  };
}

async function paymentTransactions(admin: SupabaseClient, tenant: TenantContext, req: NextRequest) {
  const { data, error } = await admin
    .from("commerce_paymentattempt")
    .select("id, provider_id, gateway_order_id, amount_minor, currency, status, method, error_code, source_created_at, created_at")
    .eq("brand_id", tenant.brand!.id)
    .order("source_created_at", { ascending: false, nullsFirst: false })
    .limit(clampLimit(req));
  if (error) throw new Error(error.message);
  return (data || []).map((p) => ({
    id: p.provider_id || p.id,
    order_id: p.gateway_order_id || "",
    amount_minor: p.amount_minor,
    currency: p.currency,
    status: p.status,
    method: p.method,
    error_code: p.error_code || null,
    created_at: p.source_created_at || p.created_at,
  }));
}

function summarizeAds(rows: any[]) {
  const spend = sum(rows, "spend_minor");
  const impressions = sum(rows, "impressions");
  const clicks = sum(rows, "clicks");
  const orders = sum(rows, "attributed_conversions");
  const revenue = sum(rows, "attributed_revenue_minor");
  return {
    spend_minor: spend,
    impressions,
    clicks,
    // A ratio with no denominator is unavailable (null, shown as "—"), never a made-up 0.
    ctr: impressions ? Math.round((clicks / impressions) * 10000) / 100 : null,
    cpc_minor: clicks ? Math.round(spend / clicks) : null,
    cpm_minor: impressions ? Math.round((spend / impressions) * 1000) : null,
    orders,
    attributed_revenue_minor: revenue,
    roas: spend ? Math.round((revenue / spend) * 100) / 100 : 0,
  };
}

/**
 * Campaign totals for the last 30 days, grouped from the ad-level daily rows that meta-ads-sync stores.
 * Ratios are null when their denominator is zero (never shown as 0).
 */
async function metaCampaigns(admin: SupabaseClient, brandId: string, cutoff: string | null) {
  const rows = await fetchAll<any>((from, to) =>
    admin
      .from("analytics_meta_ad_daily")
      .select("campaign_id, campaign_name, campaign_status, report_date, spend_minor, impressions, clicks, purchases, purchase_value_minor")
      .eq("brand_id", brandId)
      .gte("report_date", cutoff ?? "1900-01-01")
      .range(from, to),
  );
  const byCampaign = new Map<string, any>();
  for (const r of rows) {
    if (!r.campaign_id) continue; // an ad that is not linked to a campaign is not a campaign
    const id = String(r.campaign_id);
    const c = byCampaign.get(id) ?? { id, name: "", status: "unknown", latest: "", spend: 0, impressions: 0, clicks: 0, orders: 0, revenue: 0 };
    c.spend += Number(r.spend_minor) || 0;
    c.impressions += Number(r.impressions) || 0;
    c.clicks += Number(r.clicks) || 0;
    c.orders += Number(r.purchases) || 0;
    c.revenue += Number(r.purchase_value_minor) || 0;
    // The name and status come from the most recent day that has them.
    if (String(r.report_date) >= c.latest) {
      c.latest = String(r.report_date);
      c.name = r.campaign_name || c.name;
      c.status = r.campaign_status || c.status;
    }
    byCampaign.set(id, c);
  }
  const ratio = (n: number, d: number, digits: number) => (d > 0 ? Math.round((n / d) * 10 ** digits) / 10 ** digits : null);
  return Array.from(byCampaign.values())
    .sort((a, b) => b.spend - a.spend)
    .map((c) => ({
      id: c.id,
      name: c.name || c.id,
      status: c.status === "active" ? "active" : "paused",
      effective_status: c.status,
      spend_minor: c.spend,
      impressions: c.impressions,
      clicks: c.clicks,
      ctr: ratio(c.clicks * 100, c.impressions, 2),
      cpc_minor: ratio(c.spend, c.clicks, 0),
      roas: ratio(c.revenue, c.spend, 2),
      orders: c.orders,
      attributed_revenue_minor: c.revenue,
    }));
}

async function marketingStats(admin: SupabaseClient, tenant: TenantContext) {
  const brandId = tenant.brand!.id;
  const integ = await integrationStatus(admin, brandId, "meta_ads");
  if (!integ || integ.status === "disconnected") {
    return { connected: false, message: "Meta Ads is not connected for this brand." };
  }
  const rows = await fetchAll<any>((from, to) =>
    admin
      .from("analytics_factadsdaily")
      .select("fact_date, spend_minor, impressions, clicks, attributed_conversions, attributed_revenue_minor")
      .eq("brand_id", brandId)
      .order("fact_date", { ascending: true })
      .range(from, to),
  );
  const cutoff = istDateString(sinceIso(30));
  const last30 = rows.filter((r) => r.fact_date >= cutoff);
  return {
    connected: true,
    token_expired: integ.status === "token_expiring" || /token/i.test(integ.last_error_message || ""),
    error: integ.status === "error" ? integ.last_error_message || "Last sync failed" : undefined,
    summary_30d: summarizeAds(last30),
    summary_lifetime: summarizeAds(rows),
    campaigns: await metaCampaigns(admin, brandId, cutoff),
    campaigns_lifetime: await metaCampaigns(admin, brandId, null),
    daily_trends: last30.map((r) => ({
      date: r.fact_date,
      spend_minor: r.spend_minor,
      impressions: r.impressions,
      clicks: r.clicks,
      orders: r.attributed_conversions,
      attributed_revenue_minor: r.attributed_revenue_minor,
      roas: r.spend_minor ? Math.round((r.attributed_revenue_minor / r.spend_minor) * 100) / 100 : 0,
    })),
    last_synced_at: integ.last_synced_at || undefined,
  };
}

async function logisticsSummary(admin: SupabaseClient, tenant: TenantContext) {
  const rows = await fetchAll<any>((from, to) =>
    admin.from("commerce_shipment").select("canonical_status, ndr_count, shipped_at, delivered_at").eq("brand_id", tenant.brand!.id).range(from, to),
  );
  const total = rows.length;
  const delivered = rows.filter((r) => r.canonical_status === "delivered");
  const rto = rows.filter((r) => r.canonical_status === "rto_initiated" || r.canonical_status === "rto_delivered").length;
  const ndr = rows.filter((r) => r.ndr_count > 0).length;
  const durations = delivered
    .filter((r) => r.shipped_at && r.delivered_at)
    .map((r) => (Date.parse(r.delivered_at) - Date.parse(r.shipped_at)) / 86_400_000);
  const pct = (n: number) => (total ? Math.round((n / total) * 1000) / 10 : null);
  return {
    total_shipments: total,
    in_transit_count: rows.filter((r) => ["in_transit", "out_for_delivery", "pickup_pending"].includes(r.canonical_status)).length,
    delivered_count: delivered.length,
    ndr_count: ndr,
    ndr_rate_percentage: pct(ndr),
    rto_rate_percentage: pct(rto),
    avg_delivery_days: durations.length ? Math.round((durations.reduce((a, b) => a + b, 0) / durations.length) * 10) / 10 : null,
  };
}

async function logisticsShipments(admin: SupabaseClient, tenant: TenantContext, req: NextRequest) {
  const { data, error } = await admin
    .from("commerce_shipment")
    .select("id, awb, courier_name, canonical_status, ndr_count, shipped_at, delivered_at")
    .eq("brand_id", tenant.brand!.id)
    .order("created_at", { ascending: false })
    .limit(clampLimit(req));
  if (error) throw new Error(error.message);
  return (data || []).map((s) => ({
    id: s.id,
    awb: s.awb,
    carrier: s.courier_name,
    status: s.canonical_status,
    ndr_count: s.ndr_count,
    dispatched_at: s.shipped_at,
    delivered_at: s.delivered_at,
  }));
}

async function listIntegrations(admin: SupabaseClient, tenant: TenantContext) {
  const { data, error } = await admin
    .from("integrations_integration")
    .select("id, provider, status, account_identifier, last_synced_at, last_error_message, created_at, updated_at")
    .eq("brand_id", tenant.brand!.id);
  if (error) throw new Error(error.message);
  return (data || []).map((i) => ({
    ...i,
    provider_display: PROVIDER_DISPLAY[i.provider] || i.provider,
    status_display: i.status,
  }));
}

async function saveIntegration(admin: SupabaseClient, tenant: TenantContext, req: NextRequest) {
  const body = await req.json().catch(() => null);
  const provider = String(body?.provider || "");
  if (!PROVIDERS.has(provider)) throw new RouteError(400, "Unsupported integration provider");
  const incoming = body?.credentials;
  if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
    throw new RouteError(400, "credentials must be an object");
  }
  if (!isEncryptionConfigured()) {
    throw new RouteError(503, "Credential storage is not configured on the server (INTEGRATION_ENCRYPTION_KEY).");
  }

  const brandId = tenant.brand!.id;
  const { data: existing } = await admin
    .from("integrations_integration")
    .select("id, encrypted_credentials")
    .eq("brand_id", brandId)
    .eq("provider", provider)
    .maybeSingle();

  // Merge: blank fields keep the stored secret, so re-saving the account id does not wipe the token.
  let merged: Record<string, unknown> = {};
  if (existing?.encrypted_credentials) {
    try {
      merged = decryptCredentialsFromPgHex(String(existing.encrypted_credentials));
    } catch {
      merged = {};
    }
  }
  for (const [k, v] of Object.entries(incoming as Record<string, unknown>)) {
    const s = typeof v === "string" ? v.trim() : "";
    if (s) merged[k] = s;
  }
  if (Object.keys(merged).length === 0) throw new RouteError(400, "Enter the integration credentials");

  const row = {
    workspace_id: tenant.workspaceId,
    brand_id: brandId,
    provider,
    account_identifier: String(body?.account_identifier || "").trim().slice(0, 255),
    encrypted_credentials: encryptCredentialsToPgHex(merged),
    status: "connected",
    last_error_message: "",
  };
  const { data, error } = await admin
    .from("integrations_integration")
    .upsert(row, { onConflict: "brand_id,provider" })
    .select("id, provider, status, account_identifier, last_synced_at, last_error_message")
    .single();
  if (error) throw new Error(error.message);
  return data;
}

async function disconnectIntegration(admin: SupabaseClient, tenant: TenantContext, req: NextRequest) {
  const provider = req.nextUrl.searchParams.get("provider") || "";
  if (!PROVIDERS.has(provider)) throw new RouteError(400, "Unsupported integration provider");
  const { data, error } = await admin
    .from("integrations_integration")
    .update({ status: "disconnected", encrypted_credentials: null })
    .eq("brand_id", tenant.brand!.id)
    .eq("provider", provider)
    .select("id");
  if (error) throw new Error(error.message);
  if (!data?.length) throw new RouteError(404, "Integration not found");
  return { success: true };
}

/**
 * Calls a Supabase Edge Function AS THE USER: the function re-checks the JWT, workspace membership and
 * module access itself. (Never forward the service-role key: it carries no user, so the function's
 * requireAuth() rejects it, and it must not leave the server.)
 */
async function forwardToEdgeFunction(functionName: string, session: SessionContext, payload: Record<string, unknown>) {
  const functionsUrl = functionsBaseUrl();
  const anonKey = (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "").trim();
  if (!functionsUrl || !anonKey) throw new RouteError(503, "Serverless functions URL is not configured");

  try {
    const res = await fetch(`${functionsUrl}/${functionName}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${session.accessToken}`,
        apikey: anonKey,
      },
      body: JSON.stringify(payload),
    });
    const json = await res.json().catch(() => null);
    if (!json) return NextResponse.json({ error: `${functionName} returned HTTP ${res.status}` }, { status: 502 });
    // Edge Functions answer { success, data | error }; the dashboard expects { message, ... } on success.
    if (res.ok && json.success !== false) return NextResponse.json(json.data ?? json, { status: res.status });
    return NextResponse.json({ error: json.error || `${functionName} failed`, details: json.details }, { status: res.status });
  } catch (err) {
    return NextResponse.json({ error: `Could not reach ${functionName}: ${(err as Error).message}` }, { status: 502 });
  }
}
