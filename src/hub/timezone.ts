/**
 * Timezone helpers for WorkBuddy free-quota reset boundaries (Contract v1 §A/B).
 * Uses Intl.DateTimeFormat only; no hardcoded UTC+8 offsets.
 */

export const DEFAULT_RESET_TIMEZONE_CN = 'Asia/Shanghai';
export const DEFAULT_RESET_TIMEZONE_INTL = 'UTC';

export interface ZonedDateParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function getPartsFormatter(tz: string): Intl.DateTimeFormat {
  let formatter = formatterCache.get(tz);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatterCache.set(tz, formatter);
  }
  return formatter;
}

/**
 * Validate an IANA timezone (or `UTC`). Invalid/missing values fall back to
 * `fallback` (defaults: CN `Asia/Shanghai`, INTL callers pass `UTC`).
 */
export function normalizeResetTimezone(
  tz?: string | null,
  fallback: string = DEFAULT_RESET_TIMEZONE_CN,
): string {
  let safeFallback = DEFAULT_RESET_TIMEZONE_CN;
  if (typeof fallback === 'string' && fallback.trim()) {
    const candidateFallback = fallback.trim();
    const canonicalFallback = candidateFallback.toLowerCase() === 'utc' ? 'UTC' : candidateFallback;
    if (isValidTimezone(canonicalFallback)) safeFallback = canonicalFallback;
  }
  if (typeof tz !== 'string') return safeFallback;
  const trimmed = tz.trim();
  if (!trimmed) return safeFallback;
  const canonical = trimmed.toLowerCase() === 'utc' ? 'UTC' : trimmed;
  return isValidTimezone(canonical) ? canonical : safeFallback;
}

/** Extract local calendar/clock parts for `date` in `tz` (24-hour clock). */
export function getZonedDateParts(date: Date, tz: string): ZonedDateParts {
  const safeTz = normalizeResetTimezone(tz, DEFAULT_RESET_TIMEZONE_CN);
  const parts = getPartsFormatter(safeTz).formatToParts(date);
  const result: ZonedDateParts = {
    year: 0,
    month: 0,
    day: 0,
    hour: 0,
    minute: 0,
    second: 0,
  };
  for (const part of parts) {
    switch (part.type) {
      case 'year':
        result.year = Number(part.value);
        break;
      case 'month':
        result.month = Number(part.value);
        break;
      case 'day':
        result.day = Number(part.value);
        break;
      case 'hour':
        // `hourCycle: 'h23'` yields 00-23, but normalize defensively in case a
        // runtime still supplies `24` for midnight.
        result.hour = Number(part.value) % 24;
        break;
      case 'minute':
        result.minute = Number(part.value);
        break;
      case 'second':
        result.second = Number(part.value);
        break;
      default:
        break;
    }
  }
  return result;
}

function dateKeyFromParts(parts: ZonedDateParts): string {
  const y = String(parts.year).padStart(4, '0');
  const m = String(parts.month).padStart(2, '0');
  const d = String(parts.day).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Return `YYYY-MM-DD` for `date` in `tz` via Intl (`hourCycle: h23`). */
export function getDateKeyInTimezone(date: Date, tz: string): string {
  return dateKeyFromParts(getZonedDateParts(date, tz));
}

/**
 * Offset of `tz` from UTC at `date` in milliseconds (positive east of UTC;
 * e.g. `Asia/Shanghai` = `+28800000`, `UTC` = `0`, New York winter = `-18000000`).
 */
export function getTimezoneOffsetMs(date: Date, tz: string): number {
  const parts = getZonedDateParts(date, tz);
  const localAsUtcMs = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
    0,
  );
  const utcSecondFloorMs = Math.floor(date.getTime() / 1000) * 1000;
  return localAsUtcMs - utcSecondFloorMs;
}

/** Format `HH:mm` (24-hour) for `date` in `tz`. */
export function formatHHmmInTimezone(date: Date, tz: string): string {
  const parts = getZonedDateParts(date, tz);
  return `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
}

/**
 * Compute the next local midnight in `tz` after `date`, DST-aware via Intl
 * calendar parts and offset probes (never a fixed offset).
 */
export function getNextMidnightInTimezone(date: Date, tz: string): Date {
  const safeTz = normalizeResetTimezone(tz, DEFAULT_RESET_TIMEZONE_CN);
  const current = getZonedDateParts(date, safeTz);

  // Next calendar day in the target timezone.
  const nextDay = new Date(Date.UTC(current.year, current.month - 1, current.day + 1, 0, 0, 0, 0));
  const y2 = nextDay.getUTCFullYear();
  const m2 = nextDay.getUTCMonth() + 1;
  const d2 = nextDay.getUTCDate();
  const nextDateKey = `${String(y2).padStart(4, '0')}-${String(m2).padStart(2, '0')}-${String(d2).padStart(2, '0')}`;
  const targetWallMs = Date.UTC(y2, m2 - 1, d2, 0, 0, 0, 0);

  // Probe offsets around the boundary so DST transitions (including midnight
  // gaps/folds) resolve to the earliest instant of the next local calendar day.
  const hourMs = 3600_000;
  const offsets = new Set<number>([
    getTimezoneOffsetMs(new Date(targetWallMs), safeTz),
    getTimezoneOffsetMs(new Date(targetWallMs - 24 * hourMs), safeTz),
    getTimezoneOffsetMs(new Date(targetWallMs + 24 * hourMs), safeTz),
    getTimezoneOffsetMs(new Date(targetWallMs - 2 * hourMs), safeTz),
    getTimezoneOffsetMs(new Date(targetWallMs + 2 * hourMs), safeTz),
  ]);

  const exactMidnightCandidates: number[] = [];
  const startOfDayCandidates: number[] = [];
  for (const offset of offsets) {
    const candidate = targetWallMs - offset;
    const parts = getZonedDateParts(new Date(candidate), safeTz);
    if (dateKeyFromParts(parts) !== nextDateKey) continue;
    startOfDayCandidates.push(candidate);
    if (parts.hour === 0 && parts.minute === 0 && parts.second === 0) {
      exactMidnightCandidates.push(candidate);
    }
  }

  const pool = exactMidnightCandidates.length > 0 ? exactMidnightCandidates : startOfDayCandidates;
  if (pool.length > 0) {
    const chosen = Math.min(...pool);
    if (chosen > date.getTime()) return new Date(chosen);
  }

  // Defensive iterative fallback (should not normally be reached).
  let candidate = targetWallMs - getTimezoneOffsetMs(new Date(targetWallMs), safeTz);
  for (let i = 0; i < 3; i += 1) {
    const next = targetWallMs - getTimezoneOffsetMs(new Date(candidate), safeTz);
    if (next === candidate) break;
    candidate = next;
  }
  if (candidate <= date.getTime()) candidate += 24 * hourMs;
  return new Date(candidate);
}
