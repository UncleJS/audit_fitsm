// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

"use client";

import { CalendarDays, ChevronLeft, ChevronRight } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import {
  addMonths,
  clampDate,
  dateForKey,
  initialFocusDate,
  MAX_DATE,
  MIN_DATE,
  monthGrid,
  WEEKDAYS,
  weekdayName,
  yearMonthOf,
} from "../lib/calendar";
import { isValidDateOnly, localDateString } from "../lib/date-format";

type DateOnlyInputProps = {
  id?: string;
  name?: string;
  value: string;
  onChange: (nextValue: string) => void;
  disabled?: boolean;
  required?: boolean;
  ariaLabel?: string;
};

const navButton =
  "inline-flex size-9 items-center justify-center rounded-lg border border-border-strong text-fg-secondary transition hover:bg-surface-2 hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-40";

/**
 * Date entry that always shows yyyy-MM-dd, whatever the browser locale.
 * The visible field is a text input; the calendar button opens our own calendar in a popover
 * (no native date input anywhere, so no locale formatting can leak in).
 * `onChange` only receives complete, valid dates (or "" when cleared).
 * While the text is not a real yyyy-MM-dd date the field reports a custom validity error, so
 * the surrounding form cannot be submitted (button or Enter) with a stale previous value.
 */
export default function DateOnlyInput({
  id,
  name,
  value,
  onChange,
  disabled,
  required,
  ariaLabel,
}: DateOnlyInputProps) {
  const [draft, setDraft] = useState(value);
  const [touched, setTouched] = useState(false);
  const [open, setOpen] = useState(false);
  const [today, setToday] = useState(() => localDateString());
  const [focusDate, setFocusDate] = useState(() => initialFocusDate(value, localDateString()));
  const textRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLTableElement>(null);
  const moveFocusRef = useRef(false);
  const baseId = useId();
  const errorId = `${baseId}-error`;
  const popoverId = `${baseId}-calendar`;
  const headingId = `${baseId}-month`;
  const label = ariaLabel ?? "Date";

  useEffect(() => {
    setDraft(value);
  }, [value]);

  const commit = (next: string) => {
    setDraft(next);
    if (next === "" || isValidDateOnly(next)) {
      onChange(next);
    }
  };

  const invalid = draft !== "" && !isValidDateOnly(draft);
  const errorText = invalid
    ? /^\d{4}-\d{2}-\d{2}$/.test(draft)
      ? `${draft} is not a real calendar date.`
      : "Enter the date as yyyy-MM-dd."
    : "";
  const showError = invalid && (touched || draft.length >= 10);

  useEffect(() => {
    textRef.current?.setCustomValidity(errorText);
  }, [errorText]);

  // The popover opens and closes natively (popovertarget, Escape, click outside); mirror its state here.
  useEffect(() => {
    const popover = popoverRef.current;
    if (!popover) return;
    const onToggle = (event: Event) => {
      const isOpen = (event as ToggleEvent).newState === "open";
      setOpen(isOpen);
      if (isOpen) {
        const now = localDateString();
        setToday(now);
        setFocusDate(initialFocusDate(textRef.current?.value ?? "", now));
        moveFocusRef.current = true;
      } else if (popover.contains(document.activeElement) || document.activeElement === document.body) {
        triggerRef.current?.focus();
      }
    };
    popover.addEventListener("toggle", onToggle);
    return () => popover.removeEventListener("toggle", onToggle);
  }, []);

  // After opening or a keyboard move, put focus on the active day (roving tabindex).
  useEffect(() => {
    if (!open || !moveFocusRef.current) return;
    moveFocusRef.current = false;
    const button = gridRef.current?.querySelector<HTMLButtonElement>(`button[data-date="${focusDate}"]`);
    button?.focus();
    button?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [open, focusDate]);

  const close = () => {
    try {
      popoverRef.current?.hidePopover();
    } catch {
      // Already closed.
    }
    triggerRef.current?.focus();
  };

  const choose = (date: string) => {
    setTouched(true);
    commit(date);
    close();
  };

  const onGridKeyDown = (event: KeyboardEvent<HTMLTableElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.defaultPrevented) return;
    const next = dateForKey(focusDate, event.key, event.shiftKey);
    if (next === null) return;
    const clamped = clampDate(next);
    if (clamped === focusDate) return; // nothing to move to: leave the key to the browser
    event.preventDefault();
    moveFocusRef.current = true;
    setFocusDate(clamped);
  };

  const shownMonth = yearMonthOf(focusDate);
  const weeks = monthGrid(focusDate);
  const selected = isValidDateOnly(value) ? value : "";
  const prevMonth = clampDate(addMonths(focusDate, -1));
  const nextMonth = clampDate(addMonths(focusDate, 1));

  return (
    <div className="grid gap-1">
      <div className="flex min-w-40 items-center gap-2">
        {name ? <input type="hidden" name={name} value={value} /> : null}
        <input
          ref={textRef}
          id={id}
          type="text"
          inputMode="numeric"
          autoComplete="off"
          pattern="\d{4}-\d{2}-\d{2}"
          placeholder="yyyy-MM-dd"
          maxLength={10}
          value={draft}
          onChange={(event) => commit(event.target.value.trim())}
          onBlur={() => setTouched(true)}
          disabled={disabled}
          required={required}
          aria-label={ariaLabel}
          aria-invalid={showError || undefined}
          aria-describedby={showError ? errorId : undefined}
          title="Date as yyyy-MM-dd"
          className="font-mono"
        />
        <button
          ref={triggerRef}
          type="button"
          popoverTarget={popoverId}
          disabled={disabled}
          aria-label={`Choose ${label.toLowerCase()} from calendar`}
          className="date-picker-trigger inline-flex size-10 shrink-0 items-center justify-center rounded-xl border border-border-strong bg-surface-2/80 text-fg-secondary transition hover:text-fg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-60"
        >
          <CalendarDays aria-hidden="true" className="size-4" />
        </button>
        <div
          ref={popoverRef}
          id={popoverId}
          popover="auto"
          role="dialog"
          aria-label={`Choose ${label.toLowerCase()}`}
          onKeyDown={(event) => {
            // Close on Escape ourselves: an enclosing modal (the Radix sheet) cancels the native
            // Escape so the sheet stays open, and that also cancels the popover's own close request.
            if (event.key !== "Escape") return;
            event.stopPropagation();
            close();
          }}
          className="date-picker-popover w-max rounded-xl border border-border-strong bg-surface p-3 text-fg shadow-2xl"
        >
          {open ? (
            <>
              <div className="mb-2 flex items-center justify-between gap-2">
                <button
                  type="button"
                  className={navButton}
                  aria-label="Previous month"
                  disabled={yearMonthOf(prevMonth) === shownMonth}
                  onClick={() => setFocusDate(prevMonth)}
                >
                  <ChevronLeft aria-hidden="true" className="size-4" />
                </button>
                <h2 id={headingId} aria-live="polite" className="font-mono text-sm font-semibold">
                  {shownMonth}
                </h2>
                <button
                  type="button"
                  className={navButton}
                  aria-label="Next month"
                  disabled={yearMonthOf(nextMonth) === shownMonth}
                  onClick={() => setFocusDate(nextMonth)}
                >
                  <ChevronRight aria-hidden="true" className="size-4" />
                </button>
              </div>
              <table
                ref={gridRef}
                // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: W3C APG date picker pattern; role="grid" gives the roving-tabindex day buttons grid semantics
                role="grid"
                aria-labelledby={headingId}
                className="w-full border-collapse"
                onKeyDown={onGridKeyDown}
              >
                <thead>
                  <tr>
                    {WEEKDAYS.map((day) => (
                      <th
                        key={day.short}
                        scope="col"
                        abbr={day.long}
                        className="pb-1 text-center text-xs font-medium text-muted"
                      >
                        {day.short}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {weeks.map((week) => (
                    <tr key={week[0]}>
                      {week.map((date) => {
                        const outside = yearMonthOf(date) !== shownMonth;
                        const isSelected = date === selected;
                        const isToday = date === today;
                        const outOfRange = date < MIN_DATE || date > MAX_DATE;
                        return (
                          // biome-ignore lint/a11y/useAriaPropsSupportedByRole: a td inside a role="grid" table is a gridcell, which supports aria-selected
                          <td key={date} aria-selected={isSelected} className="p-0.5 text-center">
                            <button
                              type="button"
                              data-date={date}
                              tabIndex={date === focusDate ? 0 : -1}
                              disabled={outOfRange}
                              aria-label={`${weekdayName(date)} ${date}`}
                              aria-current={isToday ? "date" : undefined}
                              onClick={() => choose(date)}
                              onFocus={() => setFocusDate(date)}
                              className={[
                                "inline-flex size-9 items-center justify-center rounded-lg font-mono text-sm transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus",
                                isSelected
                                  ? "date-picker-selected bg-primary font-semibold text-primary-contrast"
                                  : outside
                                    ? "text-muted hover:bg-surface-2"
                                    : "text-fg hover:bg-surface-2",
                                isToday && !isSelected ? "border border-border-strong" : "",
                              ].join(" ")}
                            >
                              {Number(date.slice(8))}
                            </button>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
              <div className="mt-2 flex items-center justify-between gap-2 border-t border-border pt-2 text-sm">
                <button
                  type="button"
                  className="rounded-lg px-2 py-1 text-accent hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                  onClick={() => choose(clampDate(today))}
                >
                  Today ({today})
                </button>
                {!required && value ? (
                  <button
                    type="button"
                    className="rounded-lg px-2 py-1 text-fg-secondary hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                    onClick={() => choose("")}
                  >
                    Clear
                  </button>
                ) : null}
              </div>
            </>
          ) : null}
        </div>
      </div>
      {showError ? (
        <p id={errorId} className="text-xs text-danger-fg">
          {errorText}
        </p>
      ) : null}
    </div>
  );
}
