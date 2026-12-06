// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 UncleJS

// Calendar maths for the date picker. Every value is a yyyy-MM-dd string and every calculation runs in UTC,
// so daylight-saving changes and the viewer's locale can never shift a day. Weeks start on Monday (ISO 8601).

import { isValidDateOnly } from "./date-format";

/** The range the API accepts for audit dates. */
export const MIN_DATE = "1900-01-01";
export const MAX_DATE = "2999-12-31";

/** Fixed English weekday names, Monday first: never taken from the browser locale. */
export const WEEKDAYS = [
  { short: "Mo", long: "Monday" },
  { short: "Tu", long: "Tuesday" },
  { short: "We", long: "Wednesday" },
  { short: "Th", long: "Thursday" },
  { short: "Fr", long: "Friday" },
  { short: "Sa", long: "Saturday" },
  { short: "Su", long: "Sunday" },
] as const;

const pad = (value: number, width: number): string => String(value).padStart(width, "0");

/** UTC midnight of a valid yyyy-MM-dd as a Date (setUTCFullYear keeps years below 100 literal). */
const toUtcDate = (value: string): Date => {
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  return date;
};

const fromUtcDate = (date: Date): string =>
  `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1, 2)}-${pad(date.getUTCDate(), 2)}`;

/** Clamps a valid yyyy-MM-dd into [min, max]; plain string comparison works for 4-digit years. */
export const clampDate = (value: string, min = MIN_DATE, max = MAX_DATE): string =>
  value < min ? min : value > max ? max : value;

export const addDays = (value: string, days: number): string => {
  const date = toUtcDate(value);
  date.setUTCDate(date.getUTCDate() + days);
  return fromUtcDate(date);
};

/** Moves by whole months, keeping the day where it exists and otherwise using the month's last day. */
export const addMonths = (value: string, months: number): string => {
  const [year, month, day] = value.split("-").map(Number);
  const index = year * 12 + (month - 1) + months;
  const targetYear = Math.floor(index / 12);
  const targetMonth = index - targetYear * 12 + 1;
  const last = daysInMonth(targetYear, targetMonth);
  return `${pad(targetYear, 4)}-${pad(targetMonth, 2)}-${pad(Math.min(day, last), 2)}`;
};

export const daysInMonth = (year: number, month: number): number => {
  const date = new Date(0);
  date.setUTCFullYear(year, month, 0);
  return date.getUTCDate();
};

/** 0 = Monday … 6 = Sunday. */
export const weekdayIndex = (value: string): number => (toUtcDate(value).getUTCDay() + 6) % 7;

export const weekdayName = (value: string): string => WEEKDAYS[weekdayIndex(value)].long;

export const startOfWeek = (value: string): string => addDays(value, -weekdayIndex(value));

export const endOfWeek = (value: string): string => addDays(value, 6 - weekdayIndex(value));

/** The month heading, yyyy-MM. */
export const yearMonthOf = (value: string): string => value.slice(0, 7);

/** Six Monday-first weeks covering the month of `value`, with leading and trailing days of the next months. */
export const monthGrid = (value: string): string[][] => {
  const first = `${value.slice(0, 7)}-01`;
  let day = startOfWeek(first);
  const weeks: string[][] = [];
  for (let week = 0; week < 6; week += 1) {
    const row: string[] = [];
    for (let weekday = 0; weekday < 7; weekday += 1) {
      row.push(day);
      day = addDays(day, 1);
    }
    weeks.push(row);
  }
  return weeks;
};

/** Where keyboard focus goes for a key inside the day grid, or null when the key is not a grid key. */
export const dateForKey = (current: string, key: string, shiftKey = false): string | null => {
  switch (key) {
    case "ArrowLeft":
      return addDays(current, -1);
    case "ArrowRight":
      return addDays(current, 1);
    case "ArrowUp":
      return addDays(current, -7);
    case "ArrowDown":
      return addDays(current, 7);
    case "Home":
      return startOfWeek(current);
    case "End":
      return endOfWeek(current);
    case "PageUp":
      return addMonths(current, shiftKey ? -12 : -1);
    case "PageDown":
      return addMonths(current, shiftKey ? 12 : 1);
    default:
      return null;
  }
};

/** The day the calendar opens on: the field's value when it is a real date, otherwise today. */
export const initialFocusDate = (value: string, today: string): string =>
  clampDate(isValidDateOnly(value) ? value : today);
