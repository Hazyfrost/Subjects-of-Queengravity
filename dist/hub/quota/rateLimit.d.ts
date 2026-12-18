/**
 * Rate-limit quota driver (Contract v1 §2, §3).
 * Parses x-ratelimit-* / retry-after headers, tracks UTC-day request counts,
 * and computes 429 cooldowns (retryAfterSec, next UTC midnight for daily
 * exhaustion, or a 60s default).
 */
import type { CooldownEntry, ProviderConfig, ProviderQuotaSnapshot } from '../types';
export interface RateLimitHeaders {
    limit?: number;
    remaining?: number;
    resetAt?: number;
    retryAfterSec?: number;
}
/** Parse common rate-limit headers (OpenAI/Anthropic/OpenRouter variants). */
export declare function parseRateLimitHeaders(headers: Record<string, string | string[] | undefined>, now?: number): RateLimitHeaders;
/** Next UTC midnight in ms. */
export declare function nextUtcMidnight(now?: number): number;
export declare class RateLimitTracker {
    private readonly now;
    private readonly counts;
    constructor(now?: () => number);
    record(providerId: string): number;
    countToday(providerId: string): number;
}
/**
 * Compute the cooldown for a 429. Daily exhaustion (remaining === 0) waits until
 * the next UTC midnight; otherwise retry-after, else 60s.
 */
export declare function computeRateLimitCooldown(headers: RateLimitHeaders, now?: number): CooldownEntry;
export declare function rateLimitSnapshot(provider: ProviderConfig, headers: RateLimitHeaders, requestsToday: number): ProviderQuotaSnapshot;
//# sourceMappingURL=rateLimit.d.ts.map