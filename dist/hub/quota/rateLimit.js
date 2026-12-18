"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.RateLimitTracker = void 0;
exports.parseRateLimitHeaders = parseRateLimitHeaders;
exports.nextUtcMidnight = nextUtcMidnight;
exports.computeRateLimitCooldown = computeRateLimitCooldown;
exports.rateLimitSnapshot = rateLimitSnapshot;
const requestOptions_1 = require("../../proxy/requestOptions");
function headerValue(headers, name) {
    const raw = headers[name] ?? headers[name.toLowerCase()];
    return Array.isArray(raw) ? raw[0] : raw;
}
function toNumber(value) {
    if (!value)
        return undefined;
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : undefined;
}
/** Parse common rate-limit headers (OpenAI/Anthropic/OpenRouter variants). */
function parseRateLimitHeaders(headers, now = Date.now()) {
    const limit = toNumber(headerValue(headers, 'x-ratelimit-limit-requests') ?? headerValue(headers, 'x-ratelimit-limit'));
    const remaining = toNumber(headerValue(headers, 'x-ratelimit-remaining-requests') ?? headerValue(headers, 'x-ratelimit-remaining'));
    const resetRaw = headerValue(headers, 'x-ratelimit-reset-requests') ?? headerValue(headers, 'x-ratelimit-reset');
    let resetAt;
    if (resetRaw) {
        const seconds = toNumber(resetRaw);
        if (seconds !== undefined)
            resetAt = now + seconds * 1000;
        else {
            const parsed = Date.parse(resetRaw);
            if (Number.isFinite(parsed))
                resetAt = parsed;
        }
    }
    const retryAfterSec = (0, requestOptions_1.parseRetryAfter)(headerValue(headers, 'retry-after'), now) / 1000 || undefined;
    return {
        ...(limit !== undefined ? { limit } : {}),
        ...(remaining !== undefined ? { remaining } : {}),
        ...(resetAt !== undefined ? { resetAt } : {}),
        ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
    };
}
/** Next UTC midnight in ms. */
function nextUtcMidnight(now = Date.now()) {
    const date = new Date(now);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
}
function utcDay(now = Date.now()) {
    return new Date(now).toISOString().slice(0, 10);
}
class RateLimitTracker {
    constructor(now = Date.now) {
        this.now = now;
        this.counts = new Map();
    }
    record(providerId) {
        const day = utcDay(this.now());
        const entry = this.counts.get(providerId);
        if (!entry || entry.day !== day) {
            this.counts.set(providerId, { day, count: 1 });
            return 1;
        }
        entry.count += 1;
        return entry.count;
    }
    countToday(providerId) {
        const entry = this.counts.get(providerId);
        return entry && entry.day === utcDay(this.now()) ? entry.count : 0;
    }
}
exports.RateLimitTracker = RateLimitTracker;
/**
 * Compute the cooldown for a 429. Daily exhaustion (remaining === 0) waits until
 * the next UTC midnight; otherwise retry-after, else 60s.
 */
function computeRateLimitCooldown(headers, now = Date.now()) {
    if (headers.remaining === 0) {
        const until = nextUtcMidnight(now);
        return { until: new Date(until).toISOString(), reason: 'daily_limit', retryAfterSec: Math.ceil((until - now) / 1000) };
    }
    const retryAfterSec = headers.retryAfterSec ?? 60;
    return {
        until: new Date(now + retryAfterSec * 1000).toISOString(),
        reason: 'rate_limit',
        retryAfterSec,
    };
}
function rateLimitSnapshot(provider, headers, requestsToday) {
    const dailyLimit = headers.limit;
    const remainingToday = headers.remaining ?? (dailyLimit !== undefined ? Math.max(0, dailyLimit - requestsToday) : undefined);
    const exhausted = remainingToday === 0;
    return {
        providerId: provider.id,
        driver: 'rate_limit',
        status: exhausted ? 'cooldown' : remainingToday !== undefined && remainingToday <= 5 ? 'warn' : 'ok',
        source: 'rate_limit',
        ...(remainingToday !== undefined ? { remainingToday } : {}),
        ...(dailyLimit !== undefined ? { dailyLimit } : {}),
        updatedAt: new Date().toISOString(),
        ...(exhausted ? { cooldownUntil: new Date(nextUtcMidnight()).toISOString(), cooldownReason: 'daily_limit' } : {}),
    };
}
//# sourceMappingURL=rateLimit.js.map