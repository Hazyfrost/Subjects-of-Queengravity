/**
 * Rate-limit quota driver (Contract v1 §2, §3).
 * Parses x-ratelimit-* / retry-after headers, tracks UTC-day request counts,
 * and computes 429 cooldowns (retryAfterSec, next UTC midnight for daily
 * exhaustion, or a 60s default).
 */
import type { CooldownEntry, ProviderConfig, ProviderQuotaSnapshot } from '../types';
import { parseRetryAfter } from '../../proxy/requestOptions';

export interface RateLimitHeaders {
  limit?: number;
  remaining?: number;
  resetAt?: number;
  retryAfterSec?: number;
}

function headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const raw = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(raw) ? raw[0] : raw;
}

function toNumber(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Parse common rate-limit headers (OpenAI/Anthropic/OpenRouter variants). */
export function parseRateLimitHeaders(
  headers: Record<string, string | string[] | undefined>,
  now = Date.now(),
): RateLimitHeaders {
  const limit = toNumber(headerValue(headers, 'x-ratelimit-limit-requests') ?? headerValue(headers, 'x-ratelimit-limit'));
  const remaining = toNumber(
    headerValue(headers, 'x-ratelimit-remaining-requests') ?? headerValue(headers, 'x-ratelimit-remaining'),
  );
  const resetRaw = headerValue(headers, 'x-ratelimit-reset-requests') ?? headerValue(headers, 'x-ratelimit-reset');
  let resetAt: number | undefined;
  if (resetRaw) {
    const seconds = toNumber(resetRaw);
    if (seconds !== undefined) resetAt = now + seconds * 1000;
    else {
      const parsed = Date.parse(resetRaw);
      if (Number.isFinite(parsed)) resetAt = parsed;
    }
  }
  const retryAfterSec = parseRetryAfter(headerValue(headers, 'retry-after'), now) / 1000 || undefined;
  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(retryAfterSec !== undefined ? { retryAfterSec } : {}),
  };
}

/** Next UTC midnight in ms. */
export function nextUtcMidnight(now = Date.now()): number {
  const date = new Date(now);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
}

function utcDay(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

export class RateLimitTracker {
  private readonly counts = new Map<string, { day: string; count: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  record(providerId: string): number {
    const day = utcDay(this.now());
    const entry = this.counts.get(providerId);
    if (!entry || entry.day !== day) {
      this.counts.set(providerId, { day, count: 1 });
      return 1;
    }
    entry.count += 1;
    return entry.count;
  }

  countToday(providerId: string): number {
    const entry = this.counts.get(providerId);
    return entry && entry.day === utcDay(this.now()) ? entry.count : 0;
  }
}

/**
 * Compute the cooldown for a 429. Daily exhaustion (remaining === 0) waits until
 * the next UTC midnight; otherwise retry-after, else 60s.
 */
export function computeRateLimitCooldown(
  headers: RateLimitHeaders,
  now = Date.now(),
): CooldownEntry {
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

export function rateLimitSnapshot(
  provider: ProviderConfig,
  headers: RateLimitHeaders,
  requestsToday: number,
): ProviderQuotaSnapshot {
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
