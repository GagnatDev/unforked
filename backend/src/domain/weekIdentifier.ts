import { addWeeks, getISOWeek, getISOWeekYear } from "date-fns";

/** ISO 8601 week identifier, e.g. "2026-W02". Ported from the Kotlin helper. */
export function currentWeekIdentifier(date: Date = new Date()): string {
  const year = getISOWeekYear(date);
  const week = getISOWeek(date);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

/** The ISO week after the given date's — week 52/53 rollovers included. */
export function nextWeekIdentifier(date: Date = new Date()): string {
  return currentWeekIdentifier(addWeeks(date, 1));
}

const WEEK_IDENTIFIER_PATTERN = /^\d{4}-W\d{2}$/;

/**
 * Resolve a machine-API week path segment: the `current`/`next` aliases (kept
 * server-side so callers never re-implement ISO-week arithmetic) or a literal
 * `YYYY-Wnn`. Returns null for anything else.
 */
export function resolveWeekAlias(raw: string, now: Date = new Date()): string | null {
  if (raw === "current") return currentWeekIdentifier(now);
  if (raw === "next") return nextWeekIdentifier(now);
  return WEEK_IDENTIFIER_PATTERN.test(raw) ? raw : null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The week identifier `weeks` weeks after `weekId` (negative moves back), or
 * null when `weekId` is not a real ISO week. Stepping goes via the week's
 * Monday, so year and 52/53-week boundaries come out right.
 */
export function shiftWeekIdentifier(weekId: string, weeks: number): string | null {
  if (!WEEK_IDENTIFIER_PATTERN.test(weekId)) return null;
  const year = Number(weekId.slice(0, 4));
  const week = Number(weekId.slice(6));
  if (week < 1 || week > 53) return null;
  // 4 January is always in ISO week 1; its Monday anchors the year's weeks.
  const jan4 = new Date(Date.UTC(year, 0, 4));
  const mondayOfWeek1 = Date.UTC(year, 0, 4 - ((jan4.getUTCDay() + 6) % 7));
  // Noon UTC keeps it on Monday in any server time zone date-fns reads it in.
  const monday = new Date(mondayOfWeek1 + (week - 1) * 7 * DAY_MS + DAY_MS / 2);
  // Week 53 of a 52-week year does not exist.
  if (currentWeekIdentifier(monday) !== weekId) return null;
  return currentWeekIdentifier(addWeeks(monday, weeks));
}
