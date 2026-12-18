/**
 * Contract v2 §2 — HubAnalyticsStore.
 * Contract UI v3.4 §2.1 — multi-range cumulative tokens + spend tracking
 * (`costUsd`, `costCny`, `creditsSpent`, `window5hUnits`) with Asia/Shanghai
 * calendar dates, backward-compatible with existing `analytics.json` files.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { writeJsonAtomic } from '../modelStore';
import type {
  AnalyticsBucket,
  AnalyticsRange,
  AnalyticsSeries,
  HudMetricRange,
  HubWindowStats,
  RangeMetricSummary,
} from './types';

interface RawBucket {
  inputCacheHit: number;
  inputCacheMiss: number;
  output: number;
  totalTokens: number;
  requests: number;
  speedSum: number;
  speedCount: number;
  costUsd: number;
  costCny: number;
  creditsSpent: number;
  window5hUnits: number;
}

interface ProviderBuckets {
  hourly: Record<string, RawBucket>;
  daily: Record<string, RawBucket>;
  monthly: Record<string, RawBucket>;
}

interface AnalyticsFile {
  version: 1;
  providers: Record<string, ProviderBuckets>;
}

export interface AnalyticsRecordEntry {
  providerId: string;
  timestamp?: number;
  inputCacheHit?: number;
  inputCacheMiss?: number;
  cachedTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  tokensPerSec?: number;
  requests?: number;
  costUsd?: number;
  costCny?: number;
  creditsSpent?: number;
  window5hUnits?: number;
}

export interface DeepseekCostInput {
  inputTokens?: number;
  cachedTokens?: number;
  outputTokens?: number;
}

/** DeepSeek official CNY pricing per 1M tokens (Contract UI v3.9 §1). */
export const DEEPSEEK_CNY_PER_M_CACHE_HIT = 0.2;
export const DEEPSEEK_CNY_PER_M_CACHE_MISS = 2.0;
export const DEEPSEEK_CNY_PER_M_OUTPUT = 3.0;

/**
 * Estimate DeepSeek spend in CNY from token counts using official CNY rates:
 * cache hit ¥0.2 / 1M, cache miss ¥2.0 / 1M, output ¥3.0 / 1M.
 */
export function estimateDeepseekCostCny(input: DeepseekCostInput): number {
  const inputTokens = nonNeg(input.inputTokens);
  const cachedTokens = nonNeg(input.cachedTokens);
  const outputTokens = nonNeg(input.outputTokens);
  const cacheHit = Math.min(inputTokens, cachedTokens);
  const cacheMiss = Math.max(0, inputTokens - cacheHit);
  const cost =
    (cacheHit * DEEPSEEK_CNY_PER_M_CACHE_HIT +
      cacheMiss * DEEPSEEK_CNY_PER_M_CACHE_MISS +
      outputTokens * DEEPSEEK_CNY_PER_M_OUTPUT) /
    1_000_000;
  return cost > 0 ? Math.round(cost * 1e8) / 1e8 : 0;
}

function isDeepseekProvider(providerId: string): boolean {
  const id = String(providerId || '').toLowerCase();
  return id === 'deepseek';
}

export type ProviderSpendUnit = 'usd' | 'cny' | 'credits' | 'window5h';

export interface SpendValues {
  costUsd?: number;
  costCny?: number;
  creditsSpent?: number;
  window5hUnits?: number;
}

export interface WindowStatsOptions {
  currencyByProvider?: Record<string, string>;
  unitByProvider?: Record<string, ProviderSpendUnit>;
  providerIds?: Iterable<string>;
  deepseekStats?: unknown;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const HOUR_RETENTION = 48;
const DAY_RETENTION = 90;
const MONTH_RETENTION = 24;
const SHANGHAI_OFFSET_MS = 8 * HOUR_MS;

/** Approximate USD -> CNY conversion used for CNY-denominated spend estimates. */
export const USD_TO_CNY = 7.2;

export const HUD_METRIC_RANGES: readonly HudMetricRange[] = ['today', 'yesterday', '7d', '30d'];

function nonNeg(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function round6(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

function emptyBucket(): RawBucket {
  return {
    inputCacheHit: 0,
    inputCacheMiss: 0,
    output: 0,
    totalTokens: 0,
    requests: 0,
    speedSum: 0,
    speedCount: 0,
    costUsd: 0,
    costCny: 0,
    creditsSpent: 0,
    window5hUnits: 0,
  };
}

function normalizeRawBucket(raw: unknown): RawBucket {
  const source = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    inputCacheHit: nonNeg(source.inputCacheHit),
    inputCacheMiss: nonNeg(source.inputCacheMiss),
    output: nonNeg(source.output),
    totalTokens: nonNeg(source.totalTokens),
    requests: nonNeg(source.requests),
    speedSum: nonNeg(source.speedSum),
    speedCount: nonNeg(source.speedCount),
    costUsd: nonNeg(source.costUsd),
    costCny: nonNeg(source.costCny),
    creditsSpent: nonNeg(source.creditsSpent),
    window5hUnits: nonNeg(source.window5hUnits),
  };
}

function normalizeBucketMap(raw: unknown): Record<string, RawBucket> {
  const out: Record<string, RawBucket> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    out[key] = normalizeRawBucket(value);
  }
  return out;
}

function emptyProviderBuckets(): ProviderBuckets {
  return { hourly: {}, daily: {}, monthly: {} };
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function hourKey(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}T${pad2(
    date.getUTCHours(),
  )}`;
}

/** Asia/Shanghai (UTC+8) calendar date key `YYYY-MM-DD`. */
export function shanghaiDayKey(timestamp: number): string {
  const date = new Date(timestamp + SHANGHAI_OFFSET_MS);
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

function dayKey(timestamp: number): string {
  return shanghaiDayKey(timestamp);
}

function monthKey(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}`;
}

function hourStart(timestamp: number): number {
  return Math.floor(timestamp / HOUR_MS) * HOUR_MS;
}

/** Start of the Asia/Shanghai calendar day containing `timestamp` (in epoch ms). */
function shanghaiDayStart(timestamp: number): number {
  return Math.floor((timestamp + SHANGHAI_OFFSET_MS) / DAY_MS) * DAY_MS - SHANGHAI_OFFSET_MS;
}

function dayKeyToMs(key: string): number {
  return Date.parse(`${key}T00:00:00+08:00`);
}

function monthStart(timestamp: number): number {
  const date = new Date(timestamp);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}

function addMonths(timestamp: number, months: number): number {
  const date = new Date(timestamp);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1);
}

function hourLabel(timestamp: number): string {
  const date = new Date(timestamp);
  return `${pad2(date.getUTCHours())}:00`;
}

function dayLabel(timestamp: number): string {
  const date = new Date(timestamp);
  return `${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

function monthLabel(timestamp: number): string {
  const date = new Date(timestamp);
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}`;
}

function rangeKeysFor(nowMs: number): Record<HudMetricRange, string[]> {
  const todayKey = dayKey(nowMs);
  const todayStart = shanghaiDayStart(nowMs);
  const yesterdayKey = dayKey(todayStart - DAY_MS);
  const last7: string[] = [];
  for (let i = 6; i >= 0; i -= 1) last7.push(dayKey(todayStart - i * DAY_MS));
  const last30: string[] = [];
  for (let i = 29; i >= 0; i -= 1) last30.push(dayKey(todayStart - i * DAY_MS));
  return {
    today: [todayKey],
    yesterday: [yesterdayKey],
    '7d': last7,
    '30d': last30,
  };
}

function addToBucket(bucket: RawBucket, entry: AnalyticsRecordEntry, hasCache: boolean): void {
  const inputTokens = Math.max(0, entry.inputTokens ?? 0);
  const outputTokens = Math.max(0, entry.outputTokens ?? 0);
  const rawHit = entry.inputCacheHit ?? entry.cachedTokens;
  let addedInput = inputTokens;
  if (hasCache) {
    const cacheHit = Math.max(0, rawHit ?? 0);
    const cacheMiss =
      typeof entry.inputCacheMiss === 'number'
        ? Math.max(0, entry.inputCacheMiss)
        : Math.max(0, inputTokens - cacheHit);
    bucket.inputCacheHit += cacheHit;
    bucket.inputCacheMiss += cacheMiss;
    addedInput = cacheHit + cacheMiss;
  } else {
    bucket.inputCacheMiss += inputTokens;
  }
  bucket.output += outputTokens;
  bucket.totalTokens += addedInput + outputTokens;
  bucket.requests += Math.max(0, entry.requests ?? 0);
  const speed = entry.tokensPerSec;
  if (typeof speed === 'number' && speed > 0) {
    bucket.speedSum += speed;
    bucket.speedCount += 1;
  }
  bucket.costUsd += nonNeg(entry.costUsd);
  bucket.costCny += nonNeg(entry.costCny);
  bucket.creditsSpent += nonNeg(entry.creditsSpent);
  bucket.window5hUnits += nonNeg(entry.window5hUnits);
}

function toBucket(key: string, label: string, raw: RawBucket | undefined): AnalyticsBucket {
  const source = raw ?? emptyBucket();
  const bucket: AnalyticsBucket = {
    key,
    label,
    inputCacheHit: source.inputCacheHit,
    inputCacheMiss: source.inputCacheMiss,
    output: source.output,
    totalTokens: source.totalTokens,
    requests: source.requests,
  };
  if (source.speedCount > 0) bucket.avgSpeed = source.speedSum / source.speedCount;
  return bucket;
}

/** Resolve the preferred spend display unit for a provider (Contract UI v3.4 §2.1). */
export function resolveProviderSpendUnit(providerId: string, currencyHint?: string): ProviderSpendUnit {
  const hint = String(currencyHint || '').trim().toUpperCase();
  if (hint === 'USD' || hint === '$') return 'usd';
  if (hint === 'CNY' || hint === 'RMB' || hint === '\u00a5' || hint === '\uffe5') return 'cny';
  if (hint === 'CREDITS' || hint === 'CREDIT' || hint === 'PTS' || hint === 'POINTS') return 'credits';
  const id = String(providerId || '').toLowerCase();
  if (
    id === 'workbuddy' ||
    id.startsWith('workbuddy') ||
    id === 'wb-cn' ||
    id === 'wb-intl' ||
    id.startsWith('wb-cn:') ||
    id.startsWith('wb-intl:')
  ) {
    return 'credits';
  }
  if (id === 'deepseek' || id.startsWith('deepseek')) return 'cny';
  if (id.includes('openrouter')) return 'usd';
  if (
    id === 'google_gemini' ||
    id.startsWith('google') ||
    id === 'anthropic' ||
    id === 'claude' ||
    id.startsWith('claude') ||
    id === 'openai' ||
    id.startsWith('openai') ||
    id.includes('codex') ||
    id.includes('5h') ||
    id.includes('five_hour')
  ) {
    return 'window5h';
  }
  return 'usd';
}

function formatUnitAmount(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  const rounded = Math.round(value * 100) / 100;
  if (rounded === 0) return String(Math.round(value * 10000) / 10000);
  return String(rounded);
}

export function formatProviderSpendLabel(
  values: SpendValues,
  providerId: string,
  currencyHint?: string,
  unitOverride?: ProviderSpendUnit,
): string {
  const usd = nonNeg(values.costUsd);
  const cny = nonNeg(values.costCny);
  const pts = nonNeg(values.creditsSpent);
  const w5 = nonNeg(values.window5hUnits);
  const preferred = unitOverride ?? resolveProviderSpendUnit(providerId, currencyHint);

  const usdPart = usd > 0 ? `$${usd.toFixed(2)}` : '';
  const cnyPart = cny > 0 ? `\u00a5${cny.toFixed(2)}` : '';
  const ptsPart = pts > 0 ? `${formatUnitAmount(pts)} pts` : '';
  const w5Part = w5 > 0 ? `${formatUnitAmount(w5)}\u00d75h` : '';

  const parts: string[] = [];
  const push = (part: string): void => {
    if (part && !parts.includes(part)) parts.push(part);
  };
  if (preferred === 'cny') {
    push(cnyPart);
    push(usdPart);
    push(ptsPart);
    push(w5Part);
  } else if (preferred === 'credits') {
    push(ptsPart);
    push(cnyPart);
    push(usdPart);
    push(w5Part);
  } else if (preferred === 'window5h') {
    push(w5Part);
    push(cnyPart);
    push(usdPart);
    push(ptsPart);
  } else {
    push(usdPart);
    push(cnyPart);
    push(ptsPart);
    push(w5Part);
  }

  if (parts.length > 0) return parts.join(' + ');
  switch (preferred) {
    case 'cny':
      return '\u00a50.00';
    case 'credits':
      return '0 pts';
    case 'window5h':
      return '0\u00d75h';
    default:
      return '$0.00';
  }
}

export function formatOverallSpendLabel(values: SpendValues): string {
  const usd = nonNeg(values.costUsd);
  const cny = nonNeg(values.costCny);
  const pts = nonNeg(values.creditsSpent);
  const w5 = nonNeg(values.window5hUnits);
  const parts: string[] = [];
  if (usd > 0) parts.push(`$${usd.toFixed(2)}`);
  if (cny > 0) parts.push(`\u00a5${cny.toFixed(2)}`);
  if (pts > 0) parts.push(`${formatUnitAmount(pts)} pts`);
  if (w5 > 0) parts.push(`${formatUnitAmount(w5)}\u00d75h`);
  return parts.length > 0 ? parts.join(' + ') : '$0.00';
}

interface RangeTotals {
  tokens: number;
  costUsd: number;
  costCny: number;
  creditsSpent: number;
  window5hUnits: number;
}

function emptyTotals(): RangeTotals {
  return { tokens: 0, costUsd: 0, costCny: 0, creditsSpent: 0, window5hUnits: 0 };
}

function estimateBucketDeepseekCostCny(raw: RawBucket): number {
  const cacheHit = nonNeg(raw.inputCacheHit);
  const cacheMiss = nonNeg(raw.inputCacheMiss);
  const output = nonNeg(raw.output);
  const totalInput = cacheHit + cacheMiss;
  if (totalInput > 0 || output > 0) {
    return estimateDeepseekCostCny({
      inputTokens: totalInput,
      cachedTokens: cacheHit,
      outputTokens: output,
    });
  }
  const totalTokens = nonNeg(raw.totalTokens);
  if (totalTokens > 0) {
    return estimateDeepseekCostCny({ inputTokens: totalTokens, cachedTokens: 0, outputTokens: 0 });
  }
  return 0;
}

function sumBucketsForKeys(
  daily: Record<string, RawBucket>,
  keys: string[],
  providerId?: string,
): RangeTotals {
  const totals = emptyTotals();
  const isDeepseek = providerId ? isDeepseekProvider(providerId) : false;
  for (const key of keys) {
    const raw = daily[key];
    if (!raw) continue;
    totals.tokens += nonNeg(raw.totalTokens);
    const usd = nonNeg(raw.costUsd);
    let cny = nonNeg(raw.costCny);
    if (isDeepseek && cny === 0 && usd === 0) {
      cny = estimateBucketDeepseekCostCny(raw);
    }
    totals.costUsd += usd;
    totals.costCny += cny;
    totals.creditsSpent += nonNeg(raw.creditsSpent);
    totals.window5hUnits += nonNeg(raw.window5hUnits);
  }
  return totals;
}

function extractDeepseekTodayFallback(deepseekStats: unknown): { tokens: number; costCny: number } | null {
  if (!deepseekStats || typeof deepseekStats !== 'object' || Array.isArray(deepseekStats)) return null;
  const ds = deepseekStats as {
    today?: {
      totalTokens?: unknown;
      inputTokens?: unknown;
      outputTokens?: unknown;
      cacheHitTokens?: unknown;
      cacheMissTokens?: unknown;
    };
  };
  const today = ds.today;
  if (!today || typeof today !== 'object') return null;
  const totalTokens = nonNeg(today.totalTokens);
  if (totalTokens <= 0) return null;
  const cacheHit = nonNeg(today.cacheHitTokens);
  const cacheMiss = nonNeg(today.cacheMissTokens);
  const outputTokens = nonNeg(today.outputTokens);
  const explicitInput = nonNeg(today.inputTokens);
  const inputTokens =
    cacheHit + cacheMiss > 0
      ? cacheHit + cacheMiss
      : explicitInput > 0
        ? explicitInput
        : Math.max(0, totalTokens - outputTokens);
  const costCny = estimateDeepseekCostCny({
    inputTokens,
    cachedTokens: cacheHit,
    outputTokens,
  });
  return { tokens: Math.round(totalTokens), costCny };
}

/** Zero-allocation comparison of a string map against cached key/value arrays. */
function recordMapMatches(map: Record<string, unknown> | undefined, keys: string[], vals: unknown[]): boolean {
  let i = 0;
  if (map) {
    for (const key in map) {
      if (!Object.prototype.hasOwnProperty.call(map, key)) continue;
      if (i >= keys.length || keys[i] !== key || vals[i] !== map[key]) return false;
      i += 1;
    }
  }
  return i === keys.length;
}

function readRecordMap(map: Record<string, unknown> | undefined, keys: string[], vals: unknown[]): void {
  keys.length = 0;
  vals.length = 0;
  if (!map) return;
  for (const key in map) {
    if (!Object.prototype.hasOwnProperty.call(map, key)) continue;
    keys.push(key);
    vals.push(map[key]);
  }
}

function stringIterableMatches(src: Iterable<string> | undefined, keys: string[]): boolean {
  let i = 0;
  if (src) {
    if (Array.isArray(src)) {
      for (let j = 0; j < src.length; j += 1) {
        const id = src[j];
        if (typeof id !== 'string' || !id) continue;
        if (i >= keys.length || keys[i] !== id) return false;
        i += 1;
      }
    } else {
      for (const id of src) {
        if (typeof id !== 'string' || !id) continue;
        if (i >= keys.length || keys[i] !== id) return false;
        i += 1;
      }
    }
  }
  return i === keys.length;
}

function readStringIterable(src: Iterable<string> | undefined, keys: string[]): void {
  keys.length = 0;
  if (!src) return;
  for (const id of src) {
    if (typeof id === 'string' && id) keys.push(id);
  }
}

interface WindowStatsCache {
  version: number;
  dayIndex: number;
  providerIds: string[];
  currencyKeys: string[];
  currencyVals: unknown[];
  unitKeys: string[];
  unitVals: unknown[];
  dsHasFallback: boolean;
  dsTokens: number;
  dsCostCny: number;
  value: HubWindowStats;
}

interface DailyStatsCache {
  version: number;
  dayKey: string;
  value: Record<string, { todayTokens: number; cacheHitRate?: number }>;
}

function buildSummary(totals: RangeTotals, spendLabel: string): RangeMetricSummary {
  const summary: RangeMetricSummary = {
    tokens: Math.max(0, Math.round(totals.tokens)),
    spendLabel,
  };
  if (totals.costUsd > 0) summary.costUsd = round6(totals.costUsd);
  if (totals.costCny > 0) summary.costCny = round6(totals.costCny);
  if (totals.creditsSpent > 0) summary.creditsSpent = round6(totals.creditsSpent);
  if (totals.window5hUnits > 0) summary.window5hUnits = round6(totals.window5hUnits);
  return summary;
}

export class HubAnalyticsStore {
  private data: AnalyticsFile;
  private readonly filename: string;
  private recordVersion = 0;
  private dailyStatsCache?: DailyStatsCache;
  private windowStatsCache?: WindowStatsCache;

  constructor(hubDir: string) {
    this.filename = path.join(hubDir, 'analytics.json');
    this.data = this.load();
  }

  private load(): AnalyticsFile {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filename, 'utf8')) as Partial<AnalyticsFile>;
      const providers: Record<string, ProviderBuckets> = {};
      if (parsed && typeof parsed === 'object' && parsed.providers && typeof parsed.providers === 'object') {
        for (const [providerId, buckets] of Object.entries(parsed.providers)) {
          const source = (buckets ?? {}) as Partial<ProviderBuckets>;
          providers[providerId] = {
            hourly: normalizeBucketMap(source.hourly),
            daily: normalizeBucketMap(source.daily),
            monthly: normalizeBucketMap(source.monthly),
          };
        }
      }
      return { version: 1, providers };
    } catch {
      return { version: 1, providers: {} };
    }
  }

  private persist(): void {
    writeJsonAtomic(this.filename, this.data);
  }

  private providerBuckets(providerId: string): ProviderBuckets {
    let buckets = this.data.providers[providerId];
    if (!buckets) {
      buckets = emptyProviderBuckets();
      this.data.providers[providerId] = buckets;
    }
    return buckets;
  }

  private prune(providerId: string, now: number): void {
    const buckets = this.providerBuckets(providerId);
    const hourFloor = hourStart(now) - (HOUR_RETENTION - 1) * HOUR_MS;
    const dayFloor = shanghaiDayStart(now) - (DAY_RETENTION - 1) * DAY_MS;
    const monthFloor = addMonths(monthStart(now), -(MONTH_RETENTION - 1));
    for (const key of Object.keys(buckets.hourly)) {
      const parsed = Date.parse(`${key}:00:00Z`);
      if (!Number.isFinite(parsed) || parsed < hourFloor) delete buckets.hourly[key];
    }
    for (const key of Object.keys(buckets.daily)) {
      const parsed = dayKeyToMs(key);
      if (!Number.isFinite(parsed) || parsed < dayFloor) delete buckets.daily[key];
    }
    for (const key of Object.keys(buckets.monthly)) {
      const parsed = Date.parse(`${key}-01T00:00:00Z`);
      if (!Number.isFinite(parsed) || parsed < monthFloor) delete buckets.monthly[key];
    }
  }

  record(entry: AnalyticsRecordEntry): void {
    if (!entry || typeof entry.providerId !== 'string' || !entry.providerId) return;
    const now = typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp) ? entry.timestamp : Date.now();
    const hasCache =
      typeof entry.inputCacheHit === 'number' ||
      typeof entry.inputCacheMiss === 'number' ||
      typeof entry.cachedTokens === 'number';
    let effectiveEntry = entry;
    if (
      isDeepseekProvider(entry.providerId) &&
      nonNeg(entry.costCny) === 0 &&
      nonNeg(entry.costUsd) === 0
    ) {
      const rawHit = entry.inputCacheHit ?? entry.cachedTokens;
      const cacheHit = nonNeg(rawHit);
      const cacheMiss =
        typeof entry.inputCacheMiss === 'number'
          ? nonNeg(entry.inputCacheMiss)
          : Math.max(0, nonNeg(entry.inputTokens) - cacheHit);
      const estInput = hasCache ? cacheHit + cacheMiss : nonNeg(entry.inputTokens);
      const estCached = hasCache ? cacheHit : 0;
      const estOutput = nonNeg(entry.outputTokens);
      if (estInput > 0 || estOutput > 0) {
        const estimated = estimateDeepseekCostCny({
          inputTokens: estInput,
          cachedTokens: estCached,
          outputTokens: estOutput,
        });
        if (estimated > 0) {
          effectiveEntry = { ...entry, costCny: estimated };
        }
      }
    }
    const buckets = this.providerBuckets(entry.providerId);

    const hKey = hourKey(now);
    const dKey = dayKey(now);
    const mKey = monthKey(now);

    buckets.hourly[hKey] ??= emptyBucket();
    buckets.daily[dKey] ??= emptyBucket();
    buckets.monthly[mKey] ??= emptyBucket();

    addToBucket(buckets.hourly[hKey], effectiveEntry, hasCache);
    addToBucket(buckets.daily[dKey], effectiveEntry, hasCache);
    addToBucket(buckets.monthly[mKey], effectiveEntry, hasCache);

    this.prune(entry.providerId, now);
    this.recordVersion += 1;
    this.persist();
  }

  /** Per-provider today (Asia/Shanghai day) totals and cache hit rate for providerStats projection. */
  getProviderDailyStats(
    nowMs: number = Date.now(),
  ): Record<string, { todayTokens: number; cacheHitRate?: number }> {
    const key = dayKey(nowMs);
    const cached = this.dailyStatsCache;
    if (cached && cached.version === this.recordVersion && cached.dayKey === key) {
      return cached.value;
    }
    const num = (value: unknown): number =>
      typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
    const out: Record<string, { todayTokens: number; cacheHitRate?: number }> = {};
    for (const [providerId, buckets] of Object.entries(this.data.providers)) {
      const raw = buckets?.daily?.[key];
      if (!raw) continue;
      const record: { todayTokens: number; cacheHitRate?: number } = {
        todayTokens: num(raw.totalTokens),
      };
      const cacheHit = num(raw.inputCacheHit);
      const cacheMiss = num(raw.inputCacheMiss);
      const cacheDenom = cacheHit + cacheMiss;
      if (cacheDenom > 0) {
        record.cacheHitRate = Math.round((cacheHit / cacheDenom) * 10000) / 10000;
      }
      out[providerId] = record;
    }
    this.dailyStatsCache = { version: this.recordVersion, dayKey: key, value: out };
    return out;
  }

  getTodayTokens(providerId: string, nowMs: number = Date.now()): number {
    const raw = this.data.providers[providerId]?.daily?.[dayKey(nowMs)];
    const total = raw?.totalTokens;
    return typeof total === 'number' && Number.isFinite(total) && total > 0 ? total : 0;
  }

  /**
   * Multi-range cumulative stats (`today` | `yesterday` | `7d` | `30d`) in
   * Asia/Shanghai calendar dates, with per-provider and overall spend labels
   * (Contract UI v3.4 §2.1).
   */
  getWindowStats(
    nowMs: number = Date.now(),
    options: WindowStatsOptions | Record<string, string> = {},
  ): HubWindowStats {
    const at = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    let opts: WindowStatsOptions;
    if (
      options &&
      typeof options === 'object' &&
      ('currencyByProvider' in options ||
        'unitByProvider' in options ||
        'providerIds' in options ||
        'deepseekStats' in options)
    ) {
      opts = options as WindowStatsOptions;
    } else {
      opts = { currencyByProvider: (options as Record<string, string>) ?? {} };
    }

    const keys = rangeKeysFor(at);
    const deepseekFallback = extractDeepseekTodayFallback(opts.deepseekStats);
    const dayIndex = Math.floor((at + SHANGHAI_OFFSET_MS) / DAY_MS);
    const cached = this.windowStatsCache;
    if (
      cached &&
      cached.version === this.recordVersion &&
      cached.dayIndex === dayIndex &&
      stringIterableMatches(opts.providerIds, cached.providerIds) &&
      recordMapMatches(opts.currencyByProvider as Record<string, unknown> | undefined, cached.currencyKeys, cached.currencyVals) &&
      recordMapMatches(opts.unitByProvider as Record<string, unknown> | undefined, cached.unitKeys, cached.unitVals) &&
      cached.dsHasFallback === (deepseekFallback !== null) &&
      cached.dsTokens === (deepseekFallback?.tokens ?? 0) &&
      cached.dsCostCny === (deepseekFallback?.costCny ?? 0)
    ) {
      return cached.value;
    }
    const providerIds = new Set<string>();
    for (const id of Object.keys(this.data.providers)) {
      if (id) providerIds.add(id);
    }
    if (opts.providerIds) {
      for (const id of opts.providerIds) {
        if (typeof id === 'string' && id) providerIds.add(id);
      }
    }
    if (deepseekFallback) providerIds.add('deepseek');

    const byProvider: Record<string, Record<HudMetricRange, RangeMetricSummary>> = {};
    const overallTotals: Record<HudMetricRange, RangeTotals> = {
      today: emptyTotals(),
      yesterday: emptyTotals(),
      '7d': emptyTotals(),
      '30d': emptyTotals(),
    };

    for (const providerId of providerIds) {
      const daily = this.data.providers[providerId]?.daily ?? {};
      const currencyHint = opts.currencyByProvider?.[providerId];
      const unitOverride = opts.unitByProvider?.[providerId];
      const providerSummary = {} as Record<HudMetricRange, RangeMetricSummary>;
      const applyDsTodayFallback =
        isDeepseekProvider(providerId) &&
        deepseekFallback !== null &&
        sumBucketsForKeys(daily, keys.today, providerId).tokens === 0;
      for (const range of HUD_METRIC_RANGES) {
        const totals = sumBucketsForKeys(daily, keys[range], providerId);
        if (applyDsTodayFallback && deepseekFallback && (range === 'today' || range === '7d' || range === '30d')) {
          totals.tokens += deepseekFallback.tokens;
          totals.costCny += deepseekFallback.costCny;
        }
        providerSummary[range] = buildSummary(
          totals,
          formatProviderSpendLabel(totals, providerId, currencyHint, unitOverride),
        );
        overallTotals[range].tokens += totals.tokens;
        overallTotals[range].costUsd += totals.costUsd;
        overallTotals[range].costCny += totals.costCny;
        overallTotals[range].creditsSpent += totals.creditsSpent;
        overallTotals[range].window5hUnits += totals.window5hUnits;
      }
      byProvider[providerId] = providerSummary;
    }

    const overall = {} as Record<HudMetricRange, RangeMetricSummary>;
    for (const range of HUD_METRIC_RANGES) {
      overall[range] = buildSummary(
        overallTotals[range],
        formatOverallSpendLabel(overallTotals[range]),
      );
    }

    const value: HubWindowStats = { overall, byProvider };
    const nextCache: WindowStatsCache = cached ?? {
      version: -1,
      dayIndex: 0,
      providerIds: [],
      currencyKeys: [],
      currencyVals: [],
      unitKeys: [],
      unitVals: [],
      dsHasFallback: false,
      dsTokens: 0,
      dsCostCny: 0,
      value,
    };
    nextCache.version = this.recordVersion;
    nextCache.dayIndex = dayIndex;
    nextCache.dsHasFallback = deepseekFallback !== null;
    nextCache.dsTokens = deepseekFallback?.tokens ?? 0;
    nextCache.dsCostCny = deepseekFallback?.costCny ?? 0;
    nextCache.value = value;
    if (!cached || !stringIterableMatches(opts.providerIds, cached.providerIds)) {
      readStringIterable(opts.providerIds, nextCache.providerIds);
    }
    if (!cached || !recordMapMatches(opts.currencyByProvider as Record<string, unknown> | undefined, cached.currencyKeys, cached.currencyVals)) {
      readRecordMap(opts.currencyByProvider as Record<string, unknown> | undefined, nextCache.currencyKeys, nextCache.currencyVals);
    }
    if (!cached || !recordMapMatches(opts.unitByProvider as Record<string, unknown> | undefined, cached.unitKeys, cached.unitVals)) {
      readRecordMap(opts.unitByProvider as Record<string, unknown> | undefined, nextCache.unitKeys, nextCache.unitVals);
    }
    this.windowStatsCache = nextCache;
    return value;
  }

  query(providerId: string | 'all', range: AnalyticsRange, now: number = Date.now()): AnalyticsSeries {
    const providerIds =
      providerId === 'all' ? Object.keys(this.data.providers) : [providerId];

    const series: AnalyticsSeries = {
      providerId,
      range,
      totalTokens: 0,
      totalRequests: 0,
      hasCacheData: false,
      hasSpeedData: false,
      buckets: [],
    };

    let speedSum = 0;
    let speedCount = 0;

    const mergeBucket = (target: RawBucket, source: RawBucket | undefined): void => {
      if (!source) return;
      target.inputCacheHit += nonNeg(source.inputCacheHit);
      target.inputCacheMiss += nonNeg(source.inputCacheMiss);
      target.output += nonNeg(source.output);
      target.totalTokens += nonNeg(source.totalTokens);
      target.requests += nonNeg(source.requests);
      target.speedSum += nonNeg(source.speedSum);
      target.speedCount += nonNeg(source.speedCount);
      target.costUsd += nonNeg(source.costUsd);
      target.costCny += nonNeg(source.costCny);
      target.creditsSpent += nonNeg(source.creditsSpent);
      target.window5hUnits += nonNeg(source.window5hUnits);
    };

    const collect = (): { keys: string[]; merged: Map<string, RawBucket>; label: (timestamp: number) => string } => {
      const merged = new Map<string, RawBucket>();
      for (const id of providerIds) {
        const buckets = this.data.providers[id];
        if (!buckets) continue;
        const source = range === 'hour' ? buckets.hourly : range === 'year' ? buckets.monthly : buckets.daily;
        for (const [key, raw] of Object.entries(source)) {
          let target = merged.get(key);
          if (!target) {
            target = emptyBucket();
            merged.set(key, target);
          }
          mergeBucket(target, raw);
        }
      }
      const keys = Array.from(merged.keys()).sort();
      const label = range === 'hour' ? hourLabel : range === 'year' ? monthLabel : dayLabel;
      return { keys, merged, label };
    };

    const { keys, merged, label } = collect();

    const orderedKeys: string[] = [];
    if (range === 'hour') {
      const start = hourStart(now) - 23 * HOUR_MS;
      for (let i = 0; i < 24; i += 1) orderedKeys.push(hourKey(start + i * HOUR_MS));
    } else if (range === 'week') {
      const start = shanghaiDayStart(now) - 6 * DAY_MS;
      for (let i = 0; i < 7; i += 1) orderedKeys.push(dayKey(start + i * DAY_MS));
    } else if (range === 'month') {
      const start = shanghaiDayStart(now) - 29 * DAY_MS;
      for (let i = 0; i < 30; i += 1) orderedKeys.push(dayKey(start + i * DAY_MS));
    } else {
      const start = addMonths(monthStart(now), -11);
      for (let i = 0; i < 12; i += 1) orderedKeys.push(monthKey(addMonths(start, i)));
    }

    const seen = new Set<string>();
    for (const key of orderedKeys) {
      if (seen.has(key)) continue;
      seen.add(key);
      const raw = merged.get(key);
      const bucket = toBucket(key, label(Date.parse(
        range === 'hour' ? `${key}:00:00Z` : range === 'year' ? `${key}-01T00:00:00Z` : `${key}T00:00:00Z`,
      )), raw);
      series.buckets.push(bucket);
    }
    // Include any out-of-window keys that still exist (defensive; pruning keeps these rare).
    for (const key of keys) {
      if (seen.has(key)) continue;
      seen.add(key);
      const raw = merged.get(key);
      const bucket = toBucket(key, label(Date.parse(
        range === 'hour' ? `${key}:00:00Z` : range === 'year' ? `${key}-01T00:00:00Z` : `${key}T00:00:00Z`,
      )), raw);
      series.buckets.push(bucket);
    }

    for (const bucket of series.buckets) {
      series.totalTokens += bucket.totalTokens;
      series.totalRequests += bucket.requests;
      if (bucket.inputCacheHit > 0 || bucket.inputCacheMiss > 0) {
        // hasCacheData is only true when real cache fields were recorded; we
        // infer from the presence of any cache-hit data.
        if (bucket.inputCacheHit > 0) series.hasCacheData = true;
      }
      if (typeof bucket.avgSpeed === 'number' && bucket.avgSpeed > 0) {
        series.hasSpeedData = true;
        speedSum += bucket.avgSpeed;
        speedCount += 1;
      }
    }

    // Recompute hasCacheData from raw buckets (cache-hit presence implies real cache fields).
    if (!series.hasCacheData) {
      for (const raw of merged.values()) {
        if (raw.inputCacheHit > 0) {
          series.hasCacheData = true;
          break;
        }
      }
    }

    if (speedCount > 0) series.avgSpeed = speedSum / speedCount;

    return series;
  }
}
