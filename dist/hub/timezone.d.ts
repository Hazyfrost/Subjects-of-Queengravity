/**
 * Timezone helpers for WorkBuddy free-quota reset boundaries (Contract v1 §A/B).
 * Uses Intl.DateTimeFormat only; no hardcoded UTC+8 offsets.
 */
export declare const DEFAULT_RESET_TIMEZONE_CN = "Asia/Shanghai";
export declare const DEFAULT_RESET_TIMEZONE_INTL = "UTC";
export interface ZonedDateParts {
    year: number;
    month: number;
    day: number;
    hour: number;
    minute: number;
    second: number;
}
/**
 * Validate an IANA timezone (or `UTC`). Invalid/missing values fall back to
 * `fallback` (defaults: CN `Asia/Shanghai`, INTL callers pass `UTC`).
 */
export declare function normalizeResetTimezone(tz?: string | null, fallback?: string): string;
/** Extract local calendar/clock parts for `date` in `tz` (24-hour clock). */
export declare function getZonedDateParts(date: Date, tz: string): ZonedDateParts;
/** Return `YYYY-MM-DD` for `date` in `tz` via Intl (`hourCycle: h23`). */
export declare function getDateKeyInTimezone(date: Date, tz: string): string;
/**
 * Offset of `tz` from UTC at `date` in milliseconds (positive east of UTC;
 * e.g. `Asia/Shanghai` = `+28800000`, `UTC` = `0`, New York winter = `-18000000`).
 */
export declare function getTimezoneOffsetMs(date: Date, tz: string): number;
/** Format `HH:mm` (24-hour) for `date` in `tz`. */
export declare function formatHHmmInTimezone(date: Date, tz: string): string;
/**
 * Compute the next local midnight in `tz` after `date`, DST-aware via Intl
 * calendar parts and offset probes (never a fixed offset).
 */
export declare function getNextMidnightInTimezone(date: Date, tz: string): Date;
//# sourceMappingURL=timezone.d.ts.map