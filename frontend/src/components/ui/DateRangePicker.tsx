"use client";

import React, { useState, useRef, useEffect } from "react";
import { Calendar, ChevronDown, ChevronLeft, ChevronRight, ArrowRight } from "lucide-react";

export interface DateRangeValue {
  label: string;
  days: number;
  startDate: Date;
  endDate: Date;
}

interface DateRangePickerProps {
  value: DateRangeValue;
  onChange: (value: DateRangeValue) => void;
}

type SidebarMenu = "main" | "last" | "period" | "quarters";

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function startOfDay(d: Date): Date {
  const copy = new Date(d);
  copy.setHours(0, 0, 0, 0);
  return copy;
}

function endOfDay(d: Date): Date {
  const copy = new Date(d);
  copy.setHours(23, 59, 59, 999);
  return copy;
}

function addDays(d: Date, n: number): Date {
  const copy = new Date(d);
  copy.setDate(copy.getDate() + n);
  return copy;
}

function diffDays(start: Date, end: Date): number {
  const ms = startOfDay(end).getTime() - startOfDay(start).getTime();
  return Math.max(1, Math.round(ms / 86_400_000) + 1);
}

function sameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function formatDateInput(d: Date): string {
  return `${SHORT_MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

function formatRangeLabel(start: Date, end: Date): string {
  if (sameDay(start, end)) return formatDateInput(start);
  if (start.getFullYear() === end.getFullYear()) {
    if (start.getMonth() === end.getMonth()) {
      return `${SHORT_MONTHS[start.getMonth()]} ${start.getDate()} – ${end.getDate()}, ${start.getFullYear()}`;
    }
    return `${SHORT_MONTHS[start.getMonth()]} ${start.getDate()} – ${SHORT_MONTHS[end.getMonth()]} ${end.getDate()}, ${start.getFullYear()}`;
  }
  return `${formatDateInput(start)} – ${formatDateInput(end)}`;
}

/** `from`/`to` query params (ISO instants) for the exact window the picker shows, for a metrics/pnl API call. */
export function rangeQueryParams(value: DateRangeValue): string {
  return `from=${encodeURIComponent(value.startDate.toISOString())}&to=${encodeURIComponent(value.endDate.toISOString())}`;
}

export function createPresetRange(presetKey: string): DateRangeValue {
  const now = new Date();
  const today = startOfDay(now);

  switch (presetKey) {
    case "today":
      return { label: "Today", days: 1, startDate: today, endDate: endOfDay(today) };
    case "yesterday": {
      const y = addDays(today, -1);
      return { label: "Yesterday", days: 1, startDate: y, endDate: endOfDay(y) };
    }
    case "last_7":
      return { label: "Last 7 days", days: 7, startDate: addDays(today, -6), endDate: endOfDay(today) };
    case "last_30":
      return { label: "Last 30 days", days: 30, startDate: addDays(today, -29), endDate: endOfDay(today) };
    case "last_90":
      return { label: "Last 90 days", days: 90, startDate: addDays(today, -89), endDate: endOfDay(today) };
    case "last_365":
      return { label: "Last 365 days", days: 365, startDate: addDays(today, -364), endDate: endOfDay(today) };
    case "last_week": {
      const day = today.getDay();
      const end = addDays(today, -day - 1);
      const start = addDays(end, -6);
      return { label: "Last week", days: 7, startDate: start, endDate: endOfDay(end) };
    }
    case "last_month": {
      const start = new Date(today.getFullYear(), today.getMonth() - 1, 1);
      const end = new Date(today.getFullYear(), today.getMonth(), 0);
      return { label: "Last month", days: diffDays(start, end), startDate: start, endDate: endOfDay(end) };
    }
    case "last_quarter": {
      const currentQ = Math.floor(today.getMonth() / 3);
      const prevQ = currentQ === 0 ? 3 : currentQ - 1;
      const year = currentQ === 0 ? today.getFullYear() - 1 : today.getFullYear();
      const start = new Date(year, prevQ * 3, 1);
      const end = new Date(year, prevQ * 3 + 3, 0);
      return { label: "Last quarter", days: diffDays(start, end), startDate: start, endDate: endOfDay(end) };
    }
    case "last_12_months": {
      const start = new Date(today.getFullYear() - 1, today.getMonth(), today.getDate());
      return { label: "Last 12 months", days: diffDays(start, today), startDate: start, endDate: endOfDay(today) };
    }
    case "last_year": {
      const y = today.getFullYear() - 1;
      const start = new Date(y, 0, 1);
      const end = new Date(y, 11, 31);
      return { label: "Last year", days: diffDays(start, end), startDate: start, endDate: endOfDay(end) };
    }
    case "wtd": {
      const start = addDays(today, -today.getDay());
      return { label: "Week to date", days: diffDays(start, today), startDate: start, endDate: endOfDay(today) };
    }
    case "mtd": {
      const start = new Date(today.getFullYear(), today.getMonth(), 1);
      return { label: "Month to date", days: diffDays(start, today), startDate: start, endDate: endOfDay(today) };
    }
    case "qtd": {
      const q = Math.floor(today.getMonth() / 3);
      const start = new Date(today.getFullYear(), q * 3, 1);
      return { label: "Quarter to date", days: diffDays(start, today), startDate: start, endDate: endOfDay(today) };
    }
    case "ytd": {
      const start = new Date(today.getFullYear(), 0, 1);
      return { label: "Year to date", days: diffDays(start, today), startDate: start, endDate: endOfDay(today) };
    }
    case "q1": {
      const start = new Date(today.getFullYear(), 0, 1);
      const end = new Date(today.getFullYear(), 3, 0);
      return { label: `Q1 ${today.getFullYear()}`, days: diffDays(start, end), startDate: start, endDate: endOfDay(end) };
    }
    case "q2": {
      const start = new Date(today.getFullYear(), 3, 1);
      const end = new Date(today.getFullYear(), 6, 0);
      return { label: `Q2 ${today.getFullYear()}`, days: diffDays(start, end), startDate: start, endDate: endOfDay(end) };
    }
    case "q3": {
      const start = new Date(today.getFullYear(), 6, 1);
      const end = new Date(today.getFullYear(), 9, 0);
      return { label: `Q3 ${today.getFullYear()}`, days: diffDays(start, end), startDate: start, endDate: endOfDay(end) };
    }
    case "q4": {
      const start = new Date(today.getFullYear(), 9, 1);
      const end = new Date(today.getFullYear(), 12, 0);
      return { label: `Q4 ${today.getFullYear()}`, days: diffDays(start, end), startDate: start, endDate: endOfDay(end) };
    }
    default:
      return { label: "Last 30 days", days: 30, startDate: addDays(today, -29), endDate: endOfDay(today) };
  }
}

export function DateRangePicker({ value, onChange }: DateRangePickerProps) {
  const [open, setOpen] = useState(false);
  const [menu, setMenu] = useState<SidebarMenu>("main");
  const [draft, setDraft] = useState<DateRangeValue>(value);
  const [selectingEnd, setSelectingEnd] = useState(false);

  // Left calendar month (right calendar is leftMonth + 1)
  const [leftMonth, setLeftMonth] = useState<Date>(() => {
    const d = new Date(value.endDate);
    return new Date(d.getFullYear(), d.getMonth() - 1, 1);
  });

  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  useEffect(() => {
    function handleClickOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    if (open) {
      document.addEventListener("mousedown", handleClickOutside);
    }
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, [open]);

  const rightMonth = new Date(leftMonth.getFullYear(), leftMonth.getMonth() + 1, 1);

  const handlePreset = (key: string) => {
    const next = createPresetRange(key);
    setDraft(next);
    setSelectingEnd(false);
    setLeftMonth(new Date(next.endDate.getFullYear(), next.endDate.getMonth() - 1, 1));
  };

  const handleDayClick = (day: Date) => {
    const clicked = startOfDay(day);
    if (!selectingEnd) {
      setDraft({
        label: formatRangeLabel(clicked, clicked),
        days: 1,
        startDate: clicked,
        endDate: endOfDay(clicked),
      });
      setSelectingEnd(true);
    } else {
      const start = clicked < draft.startDate ? clicked : draft.startDate;
      const end = clicked < draft.startDate ? draft.startDate : clicked;
      setDraft({
        label: formatRangeLabel(start, end),
        days: diffDays(start, end),
        startDate: start,
        endDate: endOfDay(end),
      });
      setSelectingEnd(false);
    }
  };

  const handleApply = () => {
    onChange(draft);
    setOpen(false);
  };

  const handleCancel = () => {
    setDraft(value);
    setSelectingEnd(false);
    setOpen(false);
  };

  const renderMonth = (monthDate: Date) => {
    const year = monthDate.getFullYear();
    const month = monthDate.getMonth();
    const firstDayOfWeek = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();

    const cells: (Date | null)[] = [];
    for (let i = 0; i < firstDayOfWeek; i++) cells.push(null);
    for (let d = 1; d <= daysInMonth; d++) cells.push(new Date(year, month, d));

    return (
      <div className="w-[240px]">
        <div className="grid grid-cols-7 gap-0.5 text-center mb-1.5">
          {WEEKDAYS.map((w) => (
            <div key={w} className="text-[10px] font-semibold text-charcoal-400 py-1">
              {w}
            </div>
          ))}
        </div>
        <div className="grid grid-cols-7 gap-y-0.5 text-center">
          {cells.map((cell, idx) => {
            if (!cell) return <div key={`empty-${idx}`} className="h-8" />;
            const isStart = sameDay(cell, draft.startDate);
            const isEnd = sameDay(cell, draft.endDate);
            const inRange =
              startOfDay(cell) > startOfDay(draft.startDate) &&
              startOfDay(cell) < startOfDay(draft.endDate);

            return (
              <button
                key={cell.toISOString()}
                type="button"
                onClick={() => handleDayClick(cell)}
                className={`h-8 w-full text-xs flex items-center justify-center transition-colors ${
                  isStart || isEnd
                    ? "bg-forest-900 text-ivory-100 font-semibold rounded-lg shadow-sm"
                    : inRange
                    ? "bg-forest-900/10 text-forest-900 font-medium"
                    : "text-charcoal-700 hover:bg-ivory-200 rounded-lg"
                }`}
              >
                {cell.getDate()}
              </button>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <div className="relative" ref={containerRef}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="inline-flex items-center space-x-2 px-3 py-1.5 text-xs font-semibold bg-white border border-ivory-300 rounded-lg text-charcoal-700 hover:bg-ivory-50 focus:outline-none focus:ring-1 focus:ring-terracotta-500 shadow-sm transition-colors"
      >
        <Calendar className="w-3.5 h-3.5 text-charcoal-500" />
        <span>{value.label}</span>
        <ChevronDown className="w-3.5 h-3.5 text-charcoal-400" />
      </button>

      {open && (
        <div className="absolute right-0 mt-2 z-50 bg-white rounded-xl border border-ivory-300 shadow-xl flex flex-col sm:flex-row overflow-hidden">
          {/* Left Sidebar */}
          <div className="w-full sm:w-44 border-b sm:border-b-0 sm:border-r border-ivory-200 bg-ivory-50/60 p-2 flex flex-col text-xs">
            {menu === "main" && (
              <div className="space-y-0.5">
                <button
                  type="button"
                  onClick={() => handlePreset("today")}
                  className={`w-full text-left px-3 py-2 rounded-lg font-medium transition-colors ${
                    draft.label === "Today" ? "bg-ivory-200 text-charcoal-900 font-semibold" : "text-charcoal-700 hover:bg-ivory-200/70"
                  }`}
                >
                  Today
                </button>
                <button
                  type="button"
                  onClick={() => handlePreset("yesterday")}
                  className={`w-full text-left px-3 py-2 rounded-lg font-medium transition-colors ${
                    draft.label === "Yesterday" ? "bg-ivory-200 text-charcoal-900 font-semibold" : "text-charcoal-700 hover:bg-ivory-200/70"
                  }`}
                >
                  Yesterday
                </button>
                <button
                  type="button"
                  onClick={() => setMenu("last")}
                  className="w-full flex items-center justify-between px-3 py-2 rounded-lg font-medium text-charcoal-700 hover:bg-ivory-200/70 transition-colors"
                >
                  <span>Last</span>
                  <ChevronRight className="w-3.5 h-3.5 text-charcoal-400" />
                </button>
                <button
                  type="button"
                  onClick={() => setMenu("period")}
                  className="w-full flex items-center justify-between px-3 py-2 rounded-lg font-medium text-charcoal-700 hover:bg-ivory-200/70 transition-colors"
                >
                  <span>Period to date</span>
                  <ChevronRight className="w-3.5 h-3.5 text-charcoal-400" />
                </button>
                <button
                  type="button"
                  onClick={() => setMenu("quarters")}
                  className="w-full flex items-center justify-between px-3 py-2 rounded-lg font-medium text-charcoal-700 hover:bg-ivory-200/70 transition-colors"
                >
                  <span>Quarters</span>
                  <ChevronRight className="w-3.5 h-3.5 text-charcoal-400" />
                </button>
                <div className="my-1 border-t border-ivory-200" />
                <button
                  type="button"
                  onClick={() => setSelectingEnd(false)}
                  className="w-full text-left px-3 py-2 rounded-lg font-semibold text-forest-900 bg-ivory-200/60"
                >
                  Custom range
                </button>
              </div>
            )}

            {menu === "last" && (
              <div className="space-y-0.5">
                <button
                  type="button"
                  onClick={() => setMenu("main")}
                  className="w-full flex items-center space-x-1.5 px-2 py-1.5 mb-1 rounded-lg font-semibold text-charcoal-900 hover:bg-ivory-200/70"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  <span>Last</span>
                </button>
                {[
                  ["last_7", "Last 7 days"],
                  ["last_30", "Last 30 days"],
                  ["last_90", "Last 90 days"],
                  ["last_365", "Last 365 days"],
                  ["last_week", "Last week"],
                  ["last_month", "Last month"],
                  ["last_quarter", "Last quarter"],
                  ["last_12_months", "Last 12 months"],
                  ["last_year", "Last year"],
                ].map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => handlePreset(key)}
                    className={`w-full text-left px-3 py-1.5 rounded-lg font-medium transition-colors ${
                      draft.label === label ? "bg-ivory-200 text-charcoal-900 font-semibold" : "text-charcoal-700 hover:bg-ivory-200/70"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}

            {menu === "period" && (
              <div className="space-y-0.5">
                <button
                  type="button"
                  onClick={() => setMenu("main")}
                  className="w-full flex items-center space-x-1.5 px-2 py-1.5 mb-1 rounded-lg font-semibold text-charcoal-900 hover:bg-ivory-200/70"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  <span>Period to date</span>
                </button>
                {[
                  ["wtd", "Week to date"],
                  ["mtd", "Month to date"],
                  ["qtd", "Quarter to date"],
                  ["ytd", "Year to date"],
                ].map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => handlePreset(key)}
                    className={`w-full text-left px-3 py-1.5 rounded-lg font-medium transition-colors ${
                      draft.label === label ? "bg-ivory-200 text-charcoal-900 font-semibold" : "text-charcoal-700 hover:bg-ivory-200/70"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}

            {menu === "quarters" && (
              <div className="space-y-0.5">
                <button
                  type="button"
                  onClick={() => setMenu("main")}
                  className="w-full flex items-center space-x-1.5 px-2 py-1.5 mb-1 rounded-lg font-semibold text-charcoal-900 hover:bg-ivory-200/70"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  <span>Quarters</span>
                </button>
                {[
                  ["q1", "Q1 (Jan – Mar)"],
                  ["q2", "Q2 (Apr – Jun)"],
                  ["q3", "Q3 (Jul – Sep)"],
                  ["q4", "Q4 (Oct – Dec)"],
                ].map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => handlePreset(key)}
                    className="w-full text-left px-3 py-1.5 rounded-lg font-medium text-charcoal-700 hover:bg-ivory-200/70 transition-colors"
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
          </div>

          {/* Right Calendar Area */}
          <div className="p-4 flex flex-col justify-between space-y-4">
            {/* Top Date Range Display */}
            <div className="flex items-center space-x-2">
              <div className="flex-1 px-3 py-1.5 rounded-lg border border-ivory-300 bg-ivory-50 text-xs font-medium text-charcoal-800 text-center">
                {formatDateInput(draft.startDate)}
              </div>
              <ArrowRight className="w-3.5 h-3.5 text-charcoal-400 flex-shrink-0" />
              <div className="flex-1 px-3 py-1.5 rounded-lg border border-ivory-300 bg-ivory-50 text-xs font-medium text-charcoal-800 text-center">
                {formatDateInput(draft.endDate)}
              </div>
            </div>

            {/* Dual Month Navigation & Grids */}
            <div className="space-y-2">
              <div className="flex items-center justify-between px-1">
                <button
                  type="button"
                  onClick={() => setLeftMonth(new Date(leftMonth.getFullYear(), leftMonth.getMonth() - 1, 1))}
                  className="p-1 rounded-md hover:bg-ivory-200 text-charcoal-600"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <div className="flex items-center space-x-12 text-xs font-bold text-charcoal-900">
                  <span>{MONTHS[leftMonth.getMonth()]} {leftMonth.getFullYear()}</span>
                  <span className="hidden md:inline">{MONTHS[rightMonth.getMonth()]} {rightMonth.getFullYear()}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setLeftMonth(new Date(leftMonth.getFullYear(), leftMonth.getMonth() + 1, 1))}
                  className="p-1 rounded-md hover:bg-ivory-200 text-charcoal-600"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>

              <div className="flex flex-col md:flex-row gap-4">
                {renderMonth(leftMonth)}
                <div className="hidden md:block">{renderMonth(rightMonth)}</div>
              </div>
            </div>

            {/* Footer Actions */}
            <div className="flex items-center justify-end space-x-2 pt-2 border-t border-ivory-200">
              <button
                type="button"
                onClick={handleCancel}
                className="px-3.5 py-1.5 rounded-lg border border-ivory-300 text-xs font-semibold text-charcoal-700 hover:bg-ivory-100 transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleApply}
                className="px-4 py-1.5 rounded-lg bg-forest-900 hover:bg-forest-800 text-ivory-100 text-xs font-semibold shadow-sm transition-colors"
              >
                Apply
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
