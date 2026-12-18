/**
 * WorkBuddy Dual-Mode Free-Quota Engine (Contract UI v3.4 §1).
 *
 * Mode A (`server_exact`): passive recursive scan of model catalog / local cache
 * snapshots, CLI `stream-json` frames, and hard-limit error text (regex for
 * `resetAt` + limit). Also maintains a sanitized field-name tree (field names
 * and value types only — never values, auth tokens, or cookies).
 *
 * Mode B (`learned_estimate` / `uncalibrated`): Asia/Shanghai day rollover,
 * 14-day sample ring buffer (one sample per first exhaustion), primary unit
 * chosen by lowest coefficient of variation across >= 3 samples (else
 * `billable_tokens`), median -> `learnedCap.value`, and `manualCapOverride`
 * taking priority over `learnedCap`.
 *
 * Zero active probing, zero timers, zero network/OAuth calls, Node stdlib only.
 */
import {
  DEFAULT_RESET_TIMEZONE_CN,
  DEFAULT_RESET_TIMEZONE_INTL,
  getDateKeyInTimezone,
  getNextMidnightInTimezone,
  getTimezoneOffsetMs,
  getZonedDateParts,
  normalizeResetTimezone,
} from './timezone';
import { WORKBUDDY_SOURCE_INTL, normalizeWorkbuddySourceId } from './workbuddyProfiles';

export type FreeQuotaMode = 'server_exact' | 'learned_estimate' | 'uncalibrated';

export type FreeQuotaUnit =
  | 'billable_tokens'
  | 'total_tokens'
  | 'input_tokens'
  | 'cache_read_tokens'
  | 'output_tokens'
  | 'requests'
  | 'percent';

export const FREE_QUOTA_COUNTER_UNITS: readonly FreeQuotaUnit[] = [
  'billable_tokens',
  'total_tokens',
  'input_tokens',
  'cache_read_tokens',
  'output_tokens',
  'requests',
];

export const FREE_QUOTA_UNITS: readonly FreeQuotaUnit[] = [
  ...FREE_QUOTA_COUNTER_UNITS,
  'percent',
];

export type FreeQuotaExhaustedReason =
  | 'hard_limit_error'
  | 'credit_fallback_detected'
  | 'server_zero_remaining';

export type FreeQuotaSignal =
  | 'zero_cost_run'
  | 'hard_limit_error'
  | 'credit_fallback_detected'
  | 'multiplier_drift';

export type FreeQuotaAlertCode =
  | 'free_quota_near_limit'
  | 'free_quota_exhausted_fallback'
  | 'free_quota_multiplier_drift'
  | 'free_quota_hard_limit';

export interface FreeQuotaAlert {
  code: FreeQuotaAlertCode;
  severity: 'info' | 'warn' | 'error';
  modelId: string;
  message: string;
  action?: string;
  /** Near-limit is an amber todo dot only — never a red anomaly glow. */
  amberOnly?: boolean;
  createdAt: string;
}

export interface FreeModelCapSample {
  /** Asia/Shanghai calendar date (`YYYY-MM-DD`). */
  date: string;
  capturedAt: string;
  unit: FreeQuotaUnit;
  value: number;
  billableTokens: number;
  totalTokens: number;
  inputTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  requests: number;
  reason?: FreeQuotaExhaustedReason;
}

export interface FreeQuotaCap {
  value: number;
  unit: FreeQuotaUnit;
  sampleCount: number;
  updatedAt: string;
  cv?: number;
}

export interface FreeQuotaCapOverride {
  unit: FreeQuotaUnit;
  value: number;
  updatedAt: string;
}

export interface FreeModelDailyQuota {
  modelId: string;
  dayKey: string;
  mode: FreeQuotaMode;
  unit: FreeQuotaUnit;
  zeroCostRunsToday: number;
  usedRequests: number;
  usedInputTokens: number;
  usedCacheReadTokens: number;
  usedOutputTokens: number;
  usedBillableTokens: number;
  usedTotalTokens: number;
  serverRemaining?: number;
  serverLimit?: number;
  serverUnit?: FreeQuotaUnit;
  serverFieldPath?: string;
  serverUpdatedAt?: string;
  serverSource?: ServerFreeQuotaSource;
  learnedCap?: FreeQuotaCap;
  manualCapOverride?: FreeQuotaCapOverride;
  exhaustedToday: boolean;
  exhaustedReason?: FreeQuotaExhaustedReason;
  resetAt: string;
  softWarnRatio: number;
  nearLimitWarned: boolean;
  recentSamples: FreeModelCapSample[];
  driftDetected?: boolean;
  updatedAt?: string;
  lastSignal?: FreeQuotaSignal;
}

export type SanitizedFieldType =
  | 'object'
  | 'array'
  | 'number'
  | 'string'
  | 'boolean'
  | 'null'
  | 'unknown';

export interface SanitizedFieldEntry {
  path: string;
  type: SanitizedFieldType;
  source: string;
}

export interface SanitizedFieldNode {
  name: string;
  type: SanitizedFieldType;
  children?: SanitizedFieldNode[];
}

export interface FreeQuotaFieldInspection {
  sanitized: true;
  updatedAt?: string;
  sources: string[];
  fieldPaths: string[];
  tree: SanitizedFieldNode[];
}

export type ServerFreeQuotaSource =
  | 'catalog'
  | 'local_cache'
  | 'stream_json'
  | 'error_text'
  | 'manual';

export interface ServerFreeQuotaExtraction {
  modelId?: string;
  remaining?: number;
  limit?: number;
  used?: number;
  remainingPercent?: number;
  unit?: FreeQuotaUnit;
  fieldPath: string;
  resetAt?: string;
  hardLimit?: boolean;
  source: ServerFreeQuotaSource;
  scannedAt: string;
}

export interface ExtractServerFreeQuotaOptions {
  source?: ServerFreeQuotaSource;
  modelId?: string;
  nowMs?: number;
  /** IANA timezone for naive/relative reset timestamps (defaults to Asia/Shanghai). */
  resetTimezone?: string;
  timezone?: string;
}

export interface FreeQuotaRunInput {
  creditsUsed: number;
  requests?: number;
  inputTokens?: number;
  cacheReadTokens?: number;
  outputTokens?: number;
  isFreeModel?: boolean;
}

export interface FreeQuotaRunResult {
  modelId: string;
  signal: FreeQuotaSignal;
  quota: FreeModelDailyQuota;
  nearLimitWarned: boolean;
  emittedAlerts: FreeQuotaAlert[];
}

export interface FreeQuotaHardLimitOptions {
  nowMs?: number;
  usage?: {
    requests?: number;
    inputTokens?: number;
    cacheReadTokens?: number;
    outputTokens?: number;
  };
  isFreeModel?: boolean;
}

export interface WorkbuddyFreeQuotaEngineOptions {
  now?: () => number;
  initial?: Record<string, FreeModelDailyQuota>;
  persist?: (freeQuotas: Record<string, FreeModelDailyQuota>) => void;
  onAlert?: (alert: FreeQuotaAlert) => void;
  onMultiplierDrift?: (modelId: string, creditsUsed: number) => void;
  /** IANA reset timezone (defaults to Asia/Shanghai for CN/legacy, UTC for INTL sourceId). */
  resetTimezone?: string;
  timezone?: string;
  sourceId?: string;
}

export const FREE_QUOTA_SOFT_WARN_RATIO = 0.85;
export const FREE_QUOTA_SAMPLE_RING_SIZE = 14;
export const FREE_QUOTA_MIN_CV_SAMPLES = 3;

const MAX_FIELD_TREE_DEPTH = 6;
const MAX_FIELD_TREE_PATHS = 400;
const MAX_QUOTA_SCAN_DEPTH = 8;
const MAX_SCAN_NODES = 6000;
const MAX_SCAN_ARRAY_ITEMS = 200;

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.replace(/[,_\s]/g, ''));
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function finiteNonNeg(value: unknown): number | undefined {
  const n = finiteNumber(value);
  return n !== undefined && n >= 0 ? n : undefined;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function resolveQuotaTimezone(
  tz?: string | null,
  fallback: string = DEFAULT_RESET_TIMEZONE_CN,
): string {
  return normalizeResetTimezone(tz, fallback);
}

function localWallTimeToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  millisecond: number,
  tz: string,
): number {
  const wallMs = Date.UTC(year, month - 1, day, hour, minute, second, millisecond);
  let offset = getTimezoneOffsetMs(new Date(wallMs), tz);
  let timestamp = wallMs - offset;
  const refined = getTimezoneOffsetMs(new Date(timestamp), tz);
  if (refined !== offset) {
    offset = refined;
    timestamp = wallMs - offset;
  }
  return timestamp;
}

export function nextShanghaiMidnightIso(
  nowMs: number = Date.now(),
  tz: string = DEFAULT_RESET_TIMEZONE_CN,
): string {
  const safeTz = resolveQuotaTimezone(tz);
  return getNextMidnightInTimezone(new Date(nowMs), safeTz).toISOString();
}

function nextShanghaiTimeIso(
  hour: number,
  minute: number,
  second: number,
  nowMs: number,
  tz: string = DEFAULT_RESET_TIMEZONE_CN,
): string | undefined {
  if (hour > 23 || minute > 59 || second > 59 || hour < 0 || minute < 0 || second < 0) return undefined;
  const safeTz = resolveQuotaTimezone(tz);
  const current = getZonedDateParts(new Date(nowMs), safeTz);
  for (let dayOffset = 0; dayOffset <= 2; dayOffset += 1) {
    const day = new Date(Date.UTC(current.year, current.month - 1, current.day + dayOffset));
    const ms = localWallTimeToUtcMs(
      day.getUTCFullYear(),
      day.getUTCMonth() + 1,
      day.getUTCDate(),
      hour,
      minute,
      second,
      0,
      safeTz,
    );
    if (Number.isFinite(ms) && ms > nowMs) return new Date(ms).toISOString();
  }
  return undefined;
}

export function normalizeFreeQuotaUnit(raw: unknown): FreeQuotaUnit | undefined {
  if (typeof raw !== 'string') return undefined;
  const k = raw.trim().toLowerCase().replace(/[^a-z0-9%]/g, '');
  if (!k) return undefined;
  if (
    k === 'billabletokens' ||
    k === 'billabletoken' ||
    k === 'billable' ||
    k === 'tokens' ||
    k === 'token' ||
    k === 'tokenbillable' ||
    k === 'freequotatokens'
  ) {
    return 'billable_tokens';
  }
  if (k === 'totaltokens' || k === 'totaltoken' || k === 'total') return 'total_tokens';
  if (k === 'inputtokens' || k === 'inputtoken' || k === 'input' || k === 'prompttokens') {
    return 'input_tokens';
  }
  if (
    k === 'cachereadtokens' ||
    k === 'cacheread' ||
    k === 'cachedtokens' ||
    k === 'cached'
  ) {
    return 'cache_read_tokens';
  }
  if (k === 'outputtokens' || k === 'outputtoken' || k === 'output' || k === 'completiontokens') {
    return 'output_tokens';
  }
  if (k === 'requests' || k === 'request' || k === 'calls' || k === 'reqs' || k === 'count') {
    return 'requests';
  }
  if (k === 'percent' || k === 'percentage' || k === 'pct' || k === '%') return 'percent';
  return undefined;
}

export function quotaCounterValue(
  quota: Pick<
    FreeModelDailyQuota,
    | 'usedBillableTokens'
    | 'usedTotalTokens'
    | 'usedInputTokens'
    | 'usedCacheReadTokens'
    | 'usedOutputTokens'
    | 'usedRequests'
  >,
  unit: FreeQuotaUnit,
): number {
  switch (unit) {
    case 'billable_tokens':
      return quota.usedBillableTokens;
    case 'total_tokens':
      return quota.usedTotalTokens;
    case 'input_tokens':
      return quota.usedInputTokens;
    case 'cache_read_tokens':
      return quota.usedCacheReadTokens;
    case 'output_tokens':
      return quota.usedOutputTokens;
    case 'requests':
      return quota.usedRequests;
    case 'percent':
    default:
      return 0;
  }
}

function sampleCounterValue(sample: FreeModelCapSample, unit: FreeQuotaUnit): number {
  switch (unit) {
    case 'billable_tokens':
      return sample.billableTokens;
    case 'total_tokens':
      return sample.totalTokens;
    case 'input_tokens':
      return sample.inputTokens;
    case 'cache_read_tokens':
      return sample.cacheReadTokens;
    case 'output_tokens':
      return sample.outputTokens;
    case 'requests':
      return sample.requests;
    case 'percent':
    default:
      return 0;
  }
}

export function median(values: number[]): number {
  if (!Array.isArray(values) || values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function coefficientOfVariation(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const mean = values.reduce((sum, v) => sum + v, 0) / values.length;
  if (!(mean > 0)) return undefined;
  const variance = values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / values.length;
  return Math.sqrt(variance) / mean;
}

/**
 * Primary unit = lowest CV across >= 3 positive samples, else `billable_tokens`.
 */
export function selectPrimaryUnit(samples: FreeModelCapSample[]): FreeQuotaUnit {
  if (!Array.isArray(samples) || samples.length < FREE_QUOTA_MIN_CV_SAMPLES) return 'billable_tokens';
  let bestUnit: FreeQuotaUnit = 'billable_tokens';
  let bestCv = Number.POSITIVE_INFINITY;
  for (const unit of FREE_QUOTA_COUNTER_UNITS) {
    const values = samples
      .map((sample) => sampleCounterValue(sample, unit))
      .filter((value) => Number.isFinite(value) && value > 0);
    if (values.length < FREE_QUOTA_MIN_CV_SAMPLES) continue;
    const cv = coefficientOfVariation(values);
    if (cv !== undefined && cv < bestCv - 1e-12) {
      bestCv = cv;
      bestUnit = unit;
    }
  }
  return bestUnit;
}

export function computeLearnedCap(
  samples: FreeModelCapSample[],
  unit: FreeQuotaUnit,
  updatedAt: string,
): FreeQuotaCap | undefined {
  const values = (samples ?? [])
    .map((sample) => sampleCounterValue(sample, unit))
    .filter((value) => Number.isFinite(value) && value > 0);
  if (values.length === 0) return undefined;
  const cv = coefficientOfVariation(values);
  return {
    value: median(values),
    unit,
    sampleCount: values.length,
    updatedAt,
    ...(cv !== undefined ? { cv } : {}),
  };
}

export function effectiveCapForQuota(
  quota: FreeModelDailyQuota,
): { value: number; unit: FreeQuotaUnit; source: 'manual' | 'learned' } | undefined {
  const manual = quota.manualCapOverride;
  if (manual && Number.isFinite(manual.value) && manual.value > 0) {
    return { value: manual.value, unit: manual.unit, source: 'manual' };
  }
  const learned = quota.learnedCap;
  if (learned && Number.isFinite(learned.value) && learned.value > 0) {
    return { value: learned.value, unit: learned.unit, source: 'learned' };
  }
  return undefined;
}

export function computeQuotaUsageRatio(quota: FreeModelDailyQuota): number | undefined {
  if (
    quota.mode === 'server_exact' &&
    typeof quota.serverRemaining === 'number' &&
    Number.isFinite(quota.serverRemaining)
  ) {
    if (typeof quota.serverLimit === 'number' && quota.serverLimit > 0) {
      return Math.max(0, 1 - quota.serverRemaining / quota.serverLimit);
    }
    if (quota.serverUnit === 'percent') {
      return Math.max(0, 1 - quota.serverRemaining / 100);
    }
    return undefined;
  }
  const cap = effectiveCapForQuota(quota);
  if (!cap || !(cap.value > 0)) return undefined;
  const used = quotaCounterValue(quota, cap.unit);
  return Math.max(0, used / cap.value);
}

// ───────────────────────────── Sanitized field-name tree ─────────────────────────────

function valueTypeOf(value: unknown): SanitizedFieldType {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  const t = typeof value;
  if (t === 'object' || t === 'number' || t === 'string' || t === 'boolean') return t;
  return 'unknown';
}

function isSensitiveKey(rawKey: string): boolean {
  const k = rawKey.toLowerCase();
  if (!k) return false;
  if (/(cookie|authorization|api[_-]?key|apikey|secret|password|passwd|credential|private[_-]?key|bearer)/.test(k)) {
    return true;
  }
  if (/(?:^|[_-])(?:access|refresh|id|auth|session|csrf|oauth)[_-]?token(?:$|[_-])/.test(k)) {
    return true;
  }
  if (k === 'token') return true;
  return false;
}

function sanitizeFieldKey(rawKey: string): string {
  return rawKey
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 80);
}

/**
 * Walk a value and collect field paths + value types only. Values are never
 * stored; keys that look like auth tokens / cookies / secrets are redacted and
 * never traversed.
 */
export function collectSanitizedFieldEntries(
  value: unknown,
  source: string = 'catalog',
  maxEntries: number = MAX_FIELD_TREE_PATHS,
): SanitizedFieldEntry[] {
  const entries: SanitizedFieldEntry[] = [];
  const seen = new Set<string>();
  const pushEntry = (path: string, type: SanitizedFieldType): void => {
    if (!path || seen.has(path) || entries.length >= maxEntries) return;
    seen.add(path);
    entries.push({ path, type, source });
  };

  const walk = (val: unknown, path: string, depth: number): void => {
    if (entries.length >= maxEntries || depth > MAX_FIELD_TREE_DEPTH) return;
    if (Array.isArray(val)) {
      if (!path) {
        if (val.length > 0) {
          pushEntry('root', 'array');
          walk(val, 'root', depth);
        }
        return;
      }
      const itemPath = `${path}[]`;
      let objectItems = 0;
      for (let i = 0; i < val.length && i < 25; i += 1) {
        const item = val[i];
        if (item && typeof item === 'object') {
          walk(item, itemPath, depth + 1);
          objectItems += 1;
          if (objectItems >= 8) break;
        } else if (i === 0 && item !== null && item !== undefined) {
          pushEntry(itemPath, valueTypeOf(item));
        }
      }
      return;
    }
    if (!val || typeof val !== 'object') return;
    for (const [rawKey, child] of Object.entries(val as Record<string, unknown>)) {
      if (entries.length >= maxEntries) return;
      const sensitive = isSensitiveKey(rawKey);
      const safeKey = sensitive ? '[redacted]' : sanitizeFieldKey(rawKey);
      if (!safeKey) continue;
      const childPath = path ? `${path}.${safeKey}` : safeKey;
      pushEntry(childPath, valueTypeOf(child));
      if (sensitive) continue;
      if (child && typeof child === 'object') walk(child, childPath, depth + 1);
    }
  };

  walk(value, '', 0);
  return entries;
}

export function buildSanitizedFieldTree(entries: SanitizedFieldEntry[]): SanitizedFieldNode[] {
  const roots: SanitizedFieldNode[] = [];
  for (const entry of entries ?? []) {
    if (!entry || !entry.path) continue;
    const segments = entry.path.split('.').filter(Boolean);
    let level = roots;
    for (let i = 0; i < segments.length; i += 1) {
      const rawSegment = segments[i];
      const isArraySuffix = rawSegment.endsWith('[]');
      const name = isArraySuffix ? rawSegment.slice(0, -2) : rawSegment;
      if (!name) continue;
      const isLast = i === segments.length - 1;
      let node = level.find((n) => n.name === name);
      if (!node) {
        node = {
          name,
          type: isArraySuffix ? 'array' : isLast ? entry.type : 'object',
        };
        level.push(node);
      } else if (isArraySuffix) {
        node.type = 'array';
      } else if (isLast && node.type === 'unknown') {
        node.type = entry.type;
      }
      if (!isLast) {
        if (!node.children) node.children = [];
        level = node.children;
      }
    }
  }
  const sortNodes = (nodes: SanitizedFieldNode[]): void => {
    nodes.sort((a, b) => a.name.localeCompare(b.name));
    for (const node of nodes) {
      if (node.children) sortNodes(node.children);
    }
  };
  sortNodes(roots);
  return roots;
}

// ───────────────────────────── Mode A: Server quota extraction ─────────────────────────────

interface PatternSpec {
  re: RegExp;
  numIdx: number;
  multIdx?: number;
  unitIdx?: number;
}

function parseCountToken(numRaw: string, suffix?: string): number | undefined {
  const n = Number(String(numRaw).replace(/[,_\s]/g, ''));
  if (!Number.isFinite(n) || n < 0) return undefined;
  const s = (suffix || '').toLowerCase();
  if (s === 'k' || s === 'thousand') return n * 1_000;
  if (s === 'm' || s === 'million') return n * 1_000_000;
  return n;
}

function unitFromWord(word?: string): FreeQuotaUnit | undefined {
  if (!word) return undefined;
  const w = word.toLowerCase();
  if (/req/.test(w)) return 'requests';
  if (/token/.test(w)) return 'billable_tokens';
  if (/%|percent/.test(w)) return 'percent';
  return undefined;
}

function parseLimitFromText(text: string): { limit?: number; unit?: FreeQuotaUnit } {
  const specs: PatternSpec[] = [
    {
      re: /\b(?:free\s+)?(?:daily\s+)?(?:quota|limit)\b[^\d\n]{0,24}(\d[\d,_]*(?:\.\d+)?)\s*(k|m)?\s*(tokens?|requests?|reqs?)\b/i,
      numIdx: 1,
      multIdx: 2,
      unitIdx: 3,
    },
    {
      re: /\b(?:free\s+)?(?:daily\s+)?(?:quota|limit)\b[^\d\n]{0,24}(\d[\d,_]*(?:\.\d+)?)\s*(k|m)?\b/i,
      numIdx: 1,
      multIdx: 2,
    },
    {
      re: /\b(\d[\d,_]*(?:\.\d+)?)\s*(k|m)?\s*(?:free\s+)?(?:daily\s+)?(tokens?|requests?|reqs?)\s*(?:free\s+)?(?:quota|limit)\b/i,
      numIdx: 1,
      multIdx: 2,
      unitIdx: 3,
    },
    {
      re: /\b(\d[\d,_]*(?:\.\d+)?)\s*(k|m)?\s*(?:free\s+)?(tokens?|requests?|reqs?)\b/i,
      numIdx: 1,
      multIdx: 2,
      unitIdx: 3,
    },
  ];
  for (const spec of specs) {
    const match = spec.re.exec(text);
    if (!match) continue;
    const value = parseCountToken(match[spec.numIdx], spec.multIdx ? match[spec.multIdx] : undefined);
    if (value === undefined) continue;
    const unit = spec.unitIdx ? unitFromWord(match[spec.unitIdx]) : undefined;
    return { limit: value, ...(unit ? { unit } : {}) };
  }
  return {};
}

function extractRemainingFromText(text: string): { value?: number; percent?: number; unit?: FreeQuotaUnit } {
  const pctMatch =
    /(?:remaining|left|available)\s*(?:free\s+)?(?:quota\s+)?[:=]?\s*(\d+(?:\.\d+)?)\s*%/i.exec(text);
  if (pctMatch) {
    const pct = Number(pctMatch[1]);
    if (Number.isFinite(pct)) {
      const clamped = Math.min(100, Math.max(0, pct));
      return { percent: clamped, value: clamped, unit: 'percent' };
    }
  }
  const match =
    /\bremaining(?:\s+(?:free\s+)?(?:quota|tokens|requests))?\s*[:=]?\s*(\d[\d,_]*(?:\.\d+)?)\s*(k|m)?\s*(tokens?|requests?|reqs?)?(?!\s*(?:hours?|hrs?|h\b|minutes?|mins?|m\b|seconds?|secs?|s\b))/i.exec(
      text,
    );
  if (!match) return {};
  const value = parseCountToken(match[1], match[2]);
  if (value === undefined) return {};
  return { value, ...(unitFromWord(match[3]) ? { unit: unitFromWord(match[3]) } : {}) };
}

function extractUsedFromText(text: string): { value?: number; unit?: FreeQuotaUnit } {
  const match =
    /\bused(?:\s+(?:free\s+)?(?:quota|tokens|requests))?\s*[:=]?\s*(\d[\d,_]*(?:\.\d+)?)\s*(k|m)?\s*(tokens?|requests?|reqs?)?(?!\s*(?:hours?|hrs?|h\b|minutes?|mins?|m\b|seconds?|secs?|s\b))/i.exec(
      text,
    );
  if (!match) return {};
  const value = parseCountToken(match[1], match[2]);
  if (value === undefined) return {};
  return { value, ...(unitFromWord(match[3]) ? { unit: unitFromWord(match[3]) } : {}) };
}

function parseDateLike(
  raw: string,
  nowMs: number,
  tz: string = DEFAULT_RESET_TIMEZONE_CN,
): string | undefined {
  const safeTz = resolveQuotaTimezone(tz);
  const s = String(raw ?? '').trim();
  if (!s) return undefined;
  const isoLike =
    /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?(?:\s*(Z|[+-]\d{2}:?\d{2}))?$/i.exec(
      s,
    );
  if (isoLike) {
    const [, y, mo, d, h, mi, sec, frac, tz] = isoLike;
    const hasTime = h !== undefined;
    if (!hasTime) {
      const msVal = localWallTimeToUtcMs(Number(y), Number(mo), Number(d), 0, 0, 0, 0, safeTz);
      if (Number.isFinite(msVal)) return iso(msVal);
    }
    const hh = Number(h);
    const mm = Number(mi ?? 0);
    const ss = Number(sec ?? 0);
    const mmm = Number((frac ?? '0').padEnd(3, '0'));
    if (tz) {
      const z = tz.toUpperCase() === 'Z' ? 'Z' : tz.includes(':') ? tz : `${tz.slice(0, 3)}:${tz.slice(3)}`;
      const parsed = Date.parse(
        `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}.${String(mmm).padStart(3, '0')}${z}`,
      );
      if (Number.isFinite(parsed)) return iso(parsed);
    }
    const msVal = localWallTimeToUtcMs(Number(y), Number(mo), Number(d), hh, mm, ss, mmm, safeTz);
    if (Number.isFinite(msVal)) return iso(msVal);
  }
  const timeOnly = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(s);
  if (timeOnly) {
    return nextShanghaiTimeIso(
      Number(timeOnly[1]),
      Number(timeOnly[2]),
      Number(timeOnly[3] ?? 0),
      nowMs,
      safeTz,
    );
  }
  const parsed = Date.parse(s);
  if (Number.isFinite(parsed)) return iso(parsed);
  return undefined;
}

function extractResetAtFromText(
  text: string,
  nowMs: number,
  tz: string = DEFAULT_RESET_TIMEZONE_CN,
): string | undefined {
  const safeTz = resolveQuotaTimezone(tz);
  const relative = /reset(?:s|ting)?\s+in\s+(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h)\b/i.exec(
    text,
  );
  if (relative) {
    const n = Number(relative[1]);
    const u = relative[2].toLowerCase();
    const unitMs = u.startsWith('s') ? 1000 : u.startsWith('m') ? 60_000 : 3_600_000;
    if (Number.isFinite(n) && n >= 0) return iso(nowMs + n * unitMs);
  }
  if (/reset(?:s|ting)?\s+(?:at\s+)?midnight/i.test(text)) {
    return nextShanghaiMidnightIso(nowMs, safeTz);
  }
  const isoCtx =
    /reset(?:s|ting)?(?:At|_at|sAt|_s_at)?[^.\n]{0,48}?(\d{4}[-/]\d{1,2}[-/]\d{1,2}[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:\s*(?:Z|[+-]\d{2}:?\d{2}))?)/i.exec(
      text,
    );
  if (isoCtx) {
    const parsed = parseDateLike(isoCtx[1], nowMs, safeTz);
    if (parsed) return parsed;
  }
  const dateCtx = /reset(?:s|ting)?(?:At|_at|sAt|_s_at)?[^.\n]{0,48}?(\d{4}[-/]\d{1,2}[-/]\d{1,2})/i.exec(text);
  if (dateCtx) {
    const parsed = parseDateLike(dateCtx[1], nowMs, safeTz);
    if (parsed) return parsed;
  }
  const epochCtx = /reset(?:s|ting)?(?:At|_at|sAt|_s_at|Timestamp|_timestamp)?[^.\n]{0,48}?\b(\d{10,13})\b/i.exec(
    text,
  );
  if (epochCtx) {
    const raw = Number(epochCtx[1]);
    const msVal = epochCtx[1].length <= 10 ? raw * 1000 : raw;
    if (Number.isFinite(msVal) && msVal > 1_000_000_000_000) return iso(msVal);
  }
  const timeCtx = /reset(?:s|ting)?\s+(?:at\s+)?(\d{1,2}):(\d{2})(?::(\d{2}))?/i.exec(text);
  if (timeCtx) {
    const parsed = nextShanghaiTimeIso(
      Number(timeCtx[1]),
      Number(timeCtx[2]),
      Number(timeCtx[3] ?? 0),
      nowMs,
      safeTz,
    );
    if (parsed) return parsed;
  }
  const untilIso =
    /(?:until|available\s+(?:again\s+)?at|try\s+again\s+at|next\s+reset)\s*[:=]?\s*(\d{4}[-/]\d{1,2}[-/]\d{1,2}[T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:\s*(?:Z|[+-]\d{2}:?\d{2}))?)/i.exec(
      text,
    );
  if (untilIso) {
    const parsed = parseDateLike(untilIso[1], nowMs, safeTz);
    if (parsed) return parsed;
  }
  return undefined;
}

export function extractServerFreeQuotaFromText(
  text: string,
  options: ExtractServerFreeQuotaOptions = {},
): ServerFreeQuotaExtraction | undefined {
  if (typeof text !== 'string' || !text.trim()) return undefined;
  const nowMs = options.nowMs ?? Date.now();
  const tz = resolveQuotaTimezone(options.resetTimezone ?? options.timezone);
  const hardLimitPhrase =
    /\bhard[_ -]?limit\b/i.test(text) ||
    /\bfree[_ -]?(?:quota|tier|model|usage|limit)\b[^\n]{0,120}\b(?:exhaust\w*|reached|hit|used\s*up|run\s*out|depleted|exceed\w*|no\s+(?:remaining|more)\s+free)\b/i.test(
      text,
    ) ||
    /\b(?:daily\s+)?free\b[^\n]{0,80}\b(?:exhaust\w*|limit\s*reached|quota\s*reached)\b/i.test(text) ||
    /\b(?:quota|limit)\b[^\n]{0,40}\b(?:exhaust\w*|exceed\w*)\b[^\n]{0,80}\bfree\b/i.test(text);
  const hasFreeContext =
    /\bfree\b/i.test(text) && /(quota|limit|token|model|tier|usage|0\.00x)/i.test(text);
  if (!hardLimitPhrase && !hasFreeContext) return undefined;

  const resetAt = extractResetAtFromText(text, nowMs, tz);
  const limitInfo = parseLimitFromText(text);
  const remainingInfo = extractRemainingFromText(text);
  const usedInfo = extractUsedFromText(text);
  const hasData =
    resetAt !== undefined ||
    limitInfo.limit !== undefined ||
    remainingInfo.value !== undefined ||
    remainingInfo.percent !== undefined ||
    usedInfo.value !== undefined;
  if (!hasData && !hardLimitPhrase) return undefined;

  const unit = limitInfo.unit ?? remainingInfo.unit ?? usedInfo.unit;
  return {
    ...(options.modelId ? { modelId: options.modelId } : {}),
    ...(remainingInfo.value !== undefined ? { remaining: remainingInfo.value } : {}),
    ...(limitInfo.limit !== undefined ? { limit: limitInfo.limit } : {}),
    ...(usedInfo.value !== undefined ? { used: usedInfo.value } : {}),
    ...(remainingInfo.percent !== undefined ? { remainingPercent: remainingInfo.percent } : {}),
    ...(unit ? { unit } : {}),
    ...(resetAt ? { resetAt } : {}),
    hardLimit: hardLimitPhrase || hasFreeContext,
    source: options.source ?? 'error_text',
    fieldPath: 'error_text',
    scannedAt: iso(nowMs),
  };
}

function keyAliases(rawKey: string): Set<string> {
  const base = rawKey.toLowerCase().replace(/[^a-z0-9]/g, '');
  const aliases = new Set<string>([base]);
  const prefixes = ['freequota', 'freemodel', 'free', 'quota', 'daily', 'model'];
  const suffixes = ['tokens', 'token', 'requests', 'request', 'count', 'pct'];
  const queue = [base];
  while (queue.length > 0) {
    const current = queue.shift() as string;
    for (const prefix of prefixes) {
      if (current.startsWith(prefix) && current.length > prefix.length) {
        const next = current.slice(prefix.length);
        if (!aliases.has(next)) {
          aliases.add(next);
          queue.push(next);
        }
      }
    }
    for (const suffix of suffixes) {
      if (current.endsWith(suffix) && current.length > suffix.length) {
        const next = current.slice(0, current.length - suffix.length);
        if (!aliases.has(next)) {
          aliases.add(next);
          queue.push(next);
        }
      }
    }
  }
  return aliases;
}

function parseQuotaFieldsFromObject(
  obj: Record<string, unknown>,
  inFreeContainer: boolean,
  nowMs: number,
  modelId: string | undefined,
  basePath: string,
  source: ServerFreeQuotaSource,
  tz: string = DEFAULT_RESET_TIMEZONE_CN,
): ServerFreeQuotaExtraction | null {
  let remaining: number | undefined;
  let limit: number | undefined;
  let used: number | undefined;
  let remainingPercent: number | undefined;
  let resetAt: string | undefined;
  let unitRaw: unknown;
  let exhausted = false;
  let remainingKey: string | undefined;
  let limitKey: string | undefined;
  let usedKey: string | undefined;
  let percentKey: string | undefined;
  let resetKey: string | undefined;

  for (const [rawKey, rawVal] of Object.entries(obj)) {
    if (isSensitiveKey(rawKey)) continue;
    const norm = rawKey.toLowerCase().replace(/[^a-z0-9]/g, '');
    const isFreeKey = norm.includes('free');
    const allowed = inFreeContainer || isFreeKey;
    if (!allowed) continue;
    const aliases = keyAliases(rawKey);

    if (
      aliases.has('unit') ||
      aliases.has('quotaunit') ||
      norm === 'freequotaunit' ||
      (isFreeKey && (norm.endsWith('unit') || norm.endsWith('unitname')))
    ) {
      if (typeof rawVal === 'string') unitRaw = rawVal;
      continue;
    }

    const isPercent =
      norm.endsWith('percent') ||
      norm.endsWith('pct') ||
      aliases.has('percent') ||
      aliases.has('percentage') ||
      aliases.has('remainingpercent') ||
      aliases.has('availablepercent');
    if (isPercent) {
      const n = finiteNonNeg(rawVal);
      if (n !== undefined) {
        remainingPercent = Math.min(100, Math.max(0, n));
        percentKey = rawKey;
      }
      continue;
    }

    const isExhaustedKey =
      aliases.has('exhausted') ||
      aliases.has('exhaustedtoday') ||
      aliases.has('hardlimit') ||
      aliases.has('limitreached') ||
      aliases.has('reached') ||
      aliases.has('quotaexhausted');
    if (isExhaustedKey) {
      if (rawVal === true || String(rawVal).toLowerCase() === 'true') exhausted = true;
      continue;
    }

    const isResetKey =
      aliases.has('reset') ||
      aliases.has('resets') ||
      aliases.has('resettime') ||
      aliases.has('resetdate') ||
      aliases.has('resetat') ||
      aliases.has('resetsat') ||
      aliases.has('nextresetat') ||
      aliases.has('resetin') ||
      norm.includes('reset');
    if (isResetKey && (typeof rawVal === 'string' || typeof rawVal === 'number')) {
      const parsed = parseDateLike(String(rawVal), nowMs, tz);
      if (parsed) {
        resetAt = parsed;
        resetKey = rawKey;
      }
      continue;
    }

    if (aliases.has('remaining') || aliases.has('left') || aliases.has('available')) {
      const n = finiteNonNeg(rawVal);
      if (n !== undefined) {
        remaining = n;
        remainingKey = rawKey;
      }
      continue;
    }

    if (aliases.has('limit') || aliases.has('total') || aliases.has('max') || aliases.has('cap') || aliases.has('quota')) {
      const n = finiteNonNeg(rawVal);
      if (n !== undefined) {
        limit = n;
        limitKey = rawKey;
      }
      continue;
    }

    if (aliases.has('used') || aliases.has('consumed') || aliases.has('spent')) {
      const n = finiteNonNeg(rawVal);
      if (n !== undefined) {
        used = n;
        usedKey = rawKey;
      }
    }
  }

  if (
    remaining === undefined &&
    limit === undefined &&
    used === undefined &&
    remainingPercent === undefined
  ) {
    return null;
  }

  let resolvedUnit: FreeQuotaUnit | undefined = normalizeFreeQuotaUnit(unitRaw);
  if (!resolvedUnit) {
    const joined = [percentKey, remainingKey, limitKey, usedKey]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    if (joined.includes('request')) resolvedUnit = 'requests';
    else if (joined.includes('token')) resolvedUnit = 'billable_tokens';
    else if (percentKey) resolvedUnit = 'percent';
  }

  if (remainingPercent !== undefined) {
    if (limit !== undefined && limit > 0) {
      if (remaining === undefined) {
        remaining = Number(((remainingPercent / 100) * limit).toFixed(6));
      }
    } else if (remaining === undefined && used === undefined) {
      remaining = remainingPercent;
      limit = 100;
      resolvedUnit = resolvedUnit ?? 'percent';
    }
  }

  if (remaining === undefined && used !== undefined && limit !== undefined && limit > 0) {
    remaining = Math.max(0, limit - used);
  }

  const specificKey = percentKey ?? remainingKey ?? limitKey ?? usedKey ?? resetKey;
  const fieldPath = basePath && specificKey ? `${basePath}.${specificKey}` : basePath || specificKey || 'root';
  const hardLimit =
    exhausted ||
    remaining === 0 ||
    remainingPercent === 0;

  return {
    ...(modelId ? { modelId } : {}),
    ...(remaining !== undefined ? { remaining: Math.max(0, remaining) } : {}),
    ...(limit !== undefined ? { limit: Math.max(0, limit) } : {}),
    ...(used !== undefined ? { used: Math.max(0, used) } : {}),
    ...(remainingPercent !== undefined ? { remainingPercent } : {}),
    ...(resolvedUnit ? { unit: resolvedUnit } : {}),
    ...(resetAt ? { resetAt } : {}),
    ...(hardLimit ? { hardLimit: true } : {}),
    source,
    fieldPath: fieldPath.slice(0, 200),
    scannedAt: iso(nowMs),
  };
}

function isFreeQuotaContainerKey(rawKey: string): boolean {
  const norm = rawKey.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!norm.includes('free')) return false;
  if (norm === 'free') return true;
  return /(quota|limit|usage|tier|allowance|remaining|plan|status|bucket|model|entitlement)/.test(norm);
}

function pickModelId(obj: Record<string, unknown>, allowGenericId: boolean): string | undefined {
  const keys = ['modelId', 'model_id', 'model', 'modelName', 'model_name'];
  if (allowGenericId) keys.push('id', 'name');
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (!trimmed || trimmed.length > 120) continue;
      if (/^https?:\/\//i.test(trimmed) || /bearer|sk-[a-z0-9]/i.test(trimmed)) continue;
      if (/[\r\n]/.test(trimmed)) continue;
      return trimmed;
    }
  }
  return undefined;
}

interface ScanState {
  source: ServerFreeQuotaSource;
  nowMs: number;
  allowGenericId: boolean;
  results: ServerFreeQuotaExtraction[];
  visited: number;
  tz: string;
}

function scanQuotaValue(
  value: unknown,
  path: string,
  inheritedModelId: string | undefined,
  inFreeContainer: boolean,
  depth: number,
  state: ScanState,
): void {
  if (state.visited >= MAX_SCAN_NODES || depth > MAX_QUOTA_SCAN_DEPTH) return;
  if (Array.isArray(value)) {
    const len = Math.min(value.length, MAX_SCAN_ARRAY_ITEMS);
    for (let i = 0; i < len; i += 1) {
      const itemPath = path ? `${path}[${i}]` : `[${i}]`;
      scanQuotaValue(value[i], itemPath, inheritedModelId, inFreeContainer, depth + 1, state);
    }
    return;
  }
  if (!value || typeof value !== 'object') return;
  state.visited += 1;
  const obj = value as Record<string, unknown>;
  const modelId = pickModelId(obj, state.allowGenericId) ?? inheritedModelId;
  const parsed = parseQuotaFieldsFromObject(
    obj,
    inFreeContainer,
    state.nowMs,
    modelId,
    path,
    state.source,
    state.tz,
  );
  if (parsed) state.results.push(parsed);

  for (const [rawKey, child] of Object.entries(obj)) {
    if (!child || typeof child !== 'object') continue;
    if (isSensitiveKey(rawKey)) continue;
    const childPath = path ? `${path}.${rawKey}` : rawKey;
    scanQuotaValue(
      child,
      childPath,
      modelId,
      inFreeContainer || isFreeQuotaContainerKey(rawKey),
      depth + 1,
      state,
    );
  }
}

function scoreExtraction(extraction: ServerFreeQuotaExtraction): number {
  let score = 0;
  if (extraction.remaining !== undefined) score += 4;
  if (extraction.limit !== undefined) score += 4;
  if (extraction.remainingPercent !== undefined) score += 3;
  if (extraction.used !== undefined) score += 1;
  if (extraction.resetAt) score += 2;
  if (extraction.unit) score += 1;
  if (extraction.modelId) score += 1;
  if (/free|quota/i.test(extraction.fieldPath)) score += 1;
  return score;
}

export function collectServerFreeQuotaExtractions(
  input: unknown,
  options: ExtractServerFreeQuotaOptions = {},
): ServerFreeQuotaExtraction[] {
  if (typeof input === 'string') {
    const single = extractServerFreeQuotaFromText(input, options);
    return single ? [single] : [];
  }
  if (!input || typeof input !== 'object') return [];
  const source = options.source ?? 'catalog';
  const state: ScanState = {
    source,
    nowMs: options.nowMs ?? Date.now(),
    allowGenericId: source !== 'stream_json',
    results: [],
    visited: 0,
    tz: resolveQuotaTimezone(options.resetTimezone ?? options.timezone),
  };
  scanQuotaValue(input, '', options.modelId, false, 0, state);
  const byModel = new Map<string, ServerFreeQuotaExtraction>();
  for (const extraction of state.results) {
    const key = extraction.modelId ?? '__unattributed__';
    const prev = byModel.get(key);
    if (!prev || scoreExtraction(extraction) > scoreExtraction(prev)) {
      byModel.set(key, extraction);
    }
  }
  return [...byModel.values()];
}

export function extractServerFreeQuota(
  input: unknown,
  options: ExtractServerFreeQuotaOptions = {},
): ServerFreeQuotaExtraction | undefined {
  if (typeof input === 'string') return extractServerFreeQuotaFromText(input, options);
  const list = collectServerFreeQuotaExtractions(input, options);
  if (list.length === 0) return undefined;
  if (options.modelId) {
    const match = list.find((entry) => entry.modelId === options.modelId);
    if (match) return match;
  }
  return [...list].sort((a, b) => scoreExtraction(b) - scoreExtraction(a))[0];
}

function collectCatalogModelIds(snapshot: unknown, depth = 0): Set<string> {
  const ids = new Set<string>();
  if (!snapshot || depth > 3) return ids;
  if (Array.isArray(snapshot)) {
    for (const item of snapshot) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const id = pickModelId(item as Record<string, unknown>, true);
        if (id) ids.add(id);
      }
    }
    return ids;
  }
  if (typeof snapshot !== 'object') return ids;
  const obj = snapshot as Record<string, unknown>;
  const topId = pickModelId(obj, true);
  if (topId && (obj.multiplier !== undefined || obj.context_window !== undefined || obj.contextWindow !== undefined)) {
    ids.add(topId);
  }
  for (const [rawKey, child] of Object.entries(obj)) {
    if (!child || typeof child !== 'object') continue;
    const norm = rawKey.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (norm === 'models' || norm === 'modellist' || norm === 'catalog' || norm === 'items' || norm === 'data') {
      for (const id of collectCatalogModelIds(child, depth + 1)) ids.add(id);
    }
  }
  return ids;
}

// ───────────────────────────── Sanitization / cloning ─────────────────────────────

function isExhaustedReason(value: unknown): value is FreeQuotaExhaustedReason {
  return (
    value === 'hard_limit_error' ||
    value === 'credit_fallback_detected' ||
    value === 'server_zero_remaining'
  );
}

function isFreeQuotaSignal(value: unknown): value is FreeQuotaSignal {
  return (
    value === 'zero_cost_run' ||
    value === 'hard_limit_error' ||
    value === 'credit_fallback_detected' ||
    value === 'multiplier_drift'
  );
}

function isServerSource(value: unknown): value is ServerFreeQuotaSource {
  return (
    value === 'catalog' ||
    value === 'local_cache' ||
    value === 'stream_json' ||
    value === 'error_text' ||
    value === 'manual'
  );
}

function sanitizeSample(
  raw: unknown,
  fallbackUnit: FreeQuotaUnit,
  fallbackDate: string,
  nowMs: number,
): FreeModelCapSample | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const date = typeof o.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(o.date) ? o.date : fallbackDate;
  const inputTokens = finiteNonNeg(o.inputTokens) ?? 0;
  const cacheReadTokens = finiteNonNeg(o.cacheReadTokens) ?? 0;
  const outputTokens = finiteNonNeg(o.outputTokens) ?? 0;
  const requests = finiteNonNeg(o.requests) ?? 0;
  const billableTokens = finiteNonNeg(o.billableTokens) ?? inputTokens + outputTokens;
  const totalTokens = finiteNonNeg(o.totalTokens) ?? inputTokens + cacheReadTokens + outputTokens;
  const unit = normalizeFreeQuotaUnit(o.unit) ?? fallbackUnit;
  const base: FreeModelCapSample = {
    date,
    capturedAt:
      typeof o.capturedAt === 'string' && Number.isFinite(Date.parse(o.capturedAt))
        ? iso(Date.parse(o.capturedAt))
        : iso(nowMs),
    unit,
    value: 0,
    billableTokens,
    totalTokens,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    requests,
    ...(isExhaustedReason(o.reason) ? { reason: o.reason } : {}),
  };
  const computed = unit === 'percent' ? 0 : sampleCounterValue(base, unit);
  base.value = computed > 0 ? computed : finiteNonNeg(o.value) ?? 0;
  return base;
}

function sanitizeLearnedCap(raw: unknown): FreeQuotaCap | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const value = finiteNonNeg(o.value);
  if (value === undefined || value <= 0) return undefined;
  const unit = normalizeFreeQuotaUnit(o.unit) ?? 'billable_tokens';
  const sampleCount = Math.max(0, Math.floor(finiteNonNeg(o.sampleCount) ?? 0));
  const updatedAt =
    typeof o.updatedAt === 'string' && Number.isFinite(Date.parse(o.updatedAt))
      ? iso(Date.parse(o.updatedAt))
      : iso(Date.now());
  const cv = finiteNonNeg(o.cv);
  return {
    value,
    unit,
    sampleCount,
    updatedAt,
    ...(cv !== undefined ? { cv } : {}),
  };
}

function sanitizeManualOverride(raw: unknown): FreeQuotaCapOverride | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  const value = finiteNonNeg(o.value);
  if (value === undefined || value <= 0) return undefined;
  const unit = normalizeFreeQuotaUnit(o.unit) ?? 'billable_tokens';
  const updatedAt =
    typeof o.updatedAt === 'string' && Number.isFinite(Date.parse(o.updatedAt))
      ? iso(Date.parse(o.updatedAt))
      : iso(Date.now());
  return { unit, value, updatedAt };
}

export function syncDerivedFields(quota: FreeModelDailyQuota, nowMs: number): void {
  const samples = Array.isArray(quota.recentSamples) ? quota.recentSamples : [];
  if (samples.length > 0) {
    const primaryUnit = selectPrimaryUnit(samples);
    for (const sample of samples) {
      sample.unit = primaryUnit;
      sample.value = sampleCounterValue(sample, primaryUnit);
    }
    const updatedAt = quota.learnedCap?.updatedAt ?? iso(nowMs);
    const computed = computeLearnedCap(samples, primaryUnit, updatedAt);
    if (computed) quota.learnedCap = computed;
    else delete quota.learnedCap;
  }
  const hasServer =
    typeof quota.serverRemaining === 'number' && Number.isFinite(quota.serverRemaining);
  if (hasServer) {
    quota.mode = 'server_exact';
    quota.unit = quota.serverUnit ?? 'billable_tokens';
    return;
  }
  const cap = effectiveCapForQuota(quota);
  if (cap) {
    quota.mode = 'learned_estimate';
    quota.unit = cap.unit;
  } else {
    quota.mode = 'uncalibrated';
    quota.unit = 'billable_tokens';
  }
}

export function cloneFreeModelDailyQuota(quota: FreeModelDailyQuota): FreeModelDailyQuota {
  return {
    ...quota,
    ...(quota.learnedCap ? { learnedCap: { ...quota.learnedCap } } : {}),
    ...(quota.manualCapOverride ? { manualCapOverride: { ...quota.manualCapOverride } } : {}),
    recentSamples: Array.isArray(quota.recentSamples)
      ? quota.recentSamples.map((sample) => ({ ...sample }))
      : [],
  };
}

export function cloneFreeQuotasMap(
  map: Record<string, FreeModelDailyQuota> | undefined,
): Record<string, FreeModelDailyQuota> {
  const out: Record<string, FreeModelDailyQuota> = {};
  if (!map || typeof map !== 'object') return out;
  for (const [key, value] of Object.entries(map)) {
    if (value) out[key] = cloneFreeModelDailyQuota(value);
  }
  return out;
}

export function sanitizeFreeModelDailyQuota(
  raw: unknown,
  nowMs: number = Date.now(),
  fallbackModelId?: string,
  tz: string = DEFAULT_RESET_TIMEZONE_CN,
): FreeModelDailyQuota | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const safeTz = resolveQuotaTimezone(tz);
  const o = raw as Record<string, unknown>;
  const modelId =
    typeof o.modelId === 'string' && o.modelId.trim()
      ? o.modelId.trim()
      : fallbackModelId && fallbackModelId.trim()
        ? fallbackModelId.trim()
        : undefined;
  if (!modelId) return undefined;

  const inputTokens = finiteNonNeg(o.usedInputTokens) ?? 0;
  const cacheReadTokens = finiteNonNeg(o.usedCacheReadTokens) ?? 0;
  const outputTokens = finiteNonNeg(o.usedOutputTokens) ?? 0;
  const usedRequests = finiteNonNeg(o.usedRequests) ?? 0;
  const usedBillableTokens = finiteNonNeg(o.usedBillableTokens) ?? inputTokens + outputTokens;
  const usedTotalTokens =
    finiteNonNeg(o.usedTotalTokens) ?? inputTokens + cacheReadTokens + outputTokens;
  const dayKey =
    typeof o.dayKey === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(o.dayKey)
      ? o.dayKey
      : getDateKeyInTimezone(new Date(nowMs), safeTz);
  const resetAt =
    typeof o.resetAt === 'string' && Number.isFinite(Date.parse(o.resetAt))
      ? iso(Date.parse(o.resetAt))
      : nextShanghaiMidnightIso(nowMs, safeTz);
  const softWarn = finiteNonNeg(o.softWarnRatio);
  const unit = normalizeFreeQuotaUnit(o.unit) ?? 'billable_tokens';
  const samples: FreeModelCapSample[] = [];
  if (Array.isArray(o.recentSamples)) {
    for (const item of o.recentSamples.slice(-FREE_QUOTA_SAMPLE_RING_SIZE)) {
      const sample = sanitizeSample(item, unit, dayKey, nowMs);
      if (sample) samples.push(sample);
    }
  }
  const learnedCap = sanitizeLearnedCap(o.learnedCap);
  const manualCapOverride = sanitizeManualOverride(o.manualCapOverride);
  const serverRemaining = finiteNonNeg(o.serverRemaining);
  const serverLimit = finiteNonNeg(o.serverLimit);
  const serverUnit = normalizeFreeQuotaUnit(o.serverUnit);
  const modeRaw =
    o.mode === 'server_exact' || o.mode === 'learned_estimate' || o.mode === 'uncalibrated'
      ? (o.mode as FreeQuotaMode)
      : undefined;

  const quota: FreeModelDailyQuota = {
    modelId,
    dayKey,
    mode: modeRaw ?? 'uncalibrated',
    unit,
    zeroCostRunsToday: Math.max(0, Math.floor(finiteNonNeg(o.zeroCostRunsToday) ?? 0)),
    usedRequests,
    usedInputTokens: inputTokens,
    usedCacheReadTokens: cacheReadTokens,
    usedOutputTokens: outputTokens,
    usedBillableTokens,
    usedTotalTokens,
    ...(serverRemaining !== undefined ? { serverRemaining } : {}),
    ...(serverLimit !== undefined ? { serverLimit } : {}),
    ...(serverUnit ? { serverUnit } : {}),
    ...(typeof o.serverFieldPath === 'string' && o.serverFieldPath
      ? { serverFieldPath: o.serverFieldPath.slice(0, 200) }
      : {}),
    ...(typeof o.serverUpdatedAt === 'string' && Number.isFinite(Date.parse(o.serverUpdatedAt))
      ? { serverUpdatedAt: iso(Date.parse(o.serverUpdatedAt)) }
      : {}),
    ...(isServerSource(o.serverSource) ? { serverSource: o.serverSource } : {}),
    ...(learnedCap ? { learnedCap } : {}),
    ...(manualCapOverride ? { manualCapOverride } : {}),
    exhaustedToday: o.exhaustedToday === true,
    ...(isExhaustedReason(o.exhaustedReason) ? { exhaustedReason: o.exhaustedReason } : {}),
    resetAt,
    softWarnRatio: softWarn !== undefined && softWarn > 0 && softWarn <= 1 ? softWarn : FREE_QUOTA_SOFT_WARN_RATIO,
    nearLimitWarned: o.nearLimitWarned === true,
    recentSamples: samples,
    ...(o.driftDetected === true ? { driftDetected: true } : {}),
    ...(typeof o.updatedAt === 'string' && Number.isFinite(Date.parse(o.updatedAt))
      ? { updatedAt: iso(Date.parse(o.updatedAt)) }
      : {}),
    ...(isFreeQuotaSignal(o.lastSignal) ? { lastSignal: o.lastSignal } : {}),
  };
  syncDerivedFields(quota, nowMs);
  return quota;
}

export function sanitizeFreeQuotasMap(
  raw: unknown,
  nowMs: number = Date.now(),
  tz: string = DEFAULT_RESET_TIMEZONE_CN,
): Record<string, FreeModelDailyQuota> {
  const out: Record<string, FreeModelDailyQuota> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const quota = sanitizeFreeModelDailyQuota(value, nowMs, key, tz);
    if (quota) out[quota.modelId] = quota;
  }
  return out;
}

// ───────────────────────────── Engine ─────────────────────────────

export class WorkbuddyFreeQuotaEngine {
  private readonly options: WorkbuddyFreeQuotaEngineOptions;
  private quotas: Record<string, FreeModelDailyQuota>;
  private resetTimezone: string;
  private readonly fieldMap = new Map<string, { type: SanitizedFieldType; sources: Set<string> }>();
  private readonly fieldSources = new Set<string>();
  private fieldUpdatedAt?: string;

  constructor(options: WorkbuddyFreeQuotaEngineOptions = {}) {
    this.options = options;
    const fallbackTz =
      normalizeWorkbuddySourceId(options.sourceId) === WORKBUDDY_SOURCE_INTL
        ? DEFAULT_RESET_TIMEZONE_INTL
        : DEFAULT_RESET_TIMEZONE_CN;
    this.resetTimezone = normalizeResetTimezone(
      options.resetTimezone ?? options.timezone,
      fallbackTz,
    );
    this.quotas = sanitizeFreeQuotasMap(
      options.initial,
      (options.now ?? Date.now)(),
      this.resetTimezone,
    );
  }

  getResetTimezone(): string {
    return this.resetTimezone;
  }

  setResetTimezone(tz?: string | null, nowMsArg?: number): string {
    const fallback =
      normalizeWorkbuddySourceId(this.options.sourceId) === WORKBUDDY_SOURCE_INTL
        ? DEFAULT_RESET_TIMEZONE_INTL
        : DEFAULT_RESET_TIMEZONE_CN;
    const next = normalizeResetTimezone(tz, fallback);
    if (next !== this.resetTimezone) {
      this.resetTimezone = next;
      const nowMs = nowMsArg ?? this.nowMs();
      for (const quota of Object.values(this.quotas)) {
        if (quota) quota.resetAt = nextShanghaiMidnightIso(nowMs, this.resetTimezone);
      }
      this.persist();
    }
    return this.resetTimezone;
  }

  private nowMs(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  private persist(): void {
    try {
      this.options.persist?.(cloneFreeQuotasMap(this.quotas));
    } catch {
      /* persistence errors must never break routing */
    }
  }

  private emitAlert(alert: FreeQuotaAlert): void {
    try {
      this.options.onAlert?.(alert);
    } catch {
      /* alert listener errors are isolated */
    }
  }

  private makeAlert(
    code: FreeQuotaAlertCode,
    modelId: string,
    message: string,
    action: string | undefined,
    nowMs: number,
  ): FreeQuotaAlert {
    return {
      code,
      severity: code === 'free_quota_multiplier_drift' ? 'error' : 'warn',
      modelId,
      message,
      ...(action ? { action } : {}),
      ...(code === 'free_quota_near_limit' ? { amberOnly: true } : {}),
      createdAt: iso(nowMs),
    };
  }

  private createEmptyQuota(modelId: string, nowMs: number): FreeModelDailyQuota {
    const base = sanitizeFreeModelDailyQuota(
      {
        modelId,
        dayKey: getDateKeyInTimezone(new Date(nowMs), this.resetTimezone),
        mode: 'uncalibrated',
        unit: 'billable_tokens',
        zeroCostRunsToday: 0,
        usedRequests: 0,
        usedInputTokens: 0,
        usedCacheReadTokens: 0,
        usedOutputTokens: 0,
        usedBillableTokens: 0,
        usedTotalTokens: 0,
        exhaustedToday: false,
        resetAt: nextShanghaiMidnightIso(nowMs, this.resetTimezone),
        softWarnRatio: FREE_QUOTA_SOFT_WARN_RATIO,
        nearLimitWarned: false,
        recentSamples: [],
      },
      nowMs,
      modelId,
      this.resetTimezone,
    );
    if (base) return base;
    return {
      modelId,
      dayKey: getDateKeyInTimezone(new Date(nowMs), this.resetTimezone),
      mode: 'uncalibrated',
      unit: 'billable_tokens',
      zeroCostRunsToday: 0,
      usedRequests: 0,
      usedInputTokens: 0,
      usedCacheReadTokens: 0,
      usedOutputTokens: 0,
      usedBillableTokens: 0,
      usedTotalTokens: 0,
      exhaustedToday: false,
      resetAt: nextShanghaiMidnightIso(nowMs, this.resetTimezone),
      softWarnRatio: FREE_QUOTA_SOFT_WARN_RATIO,
      nearLimitWarned: false,
      recentSamples: [],
    };
  }

  private applyUsageCounters(
    quota: FreeModelDailyQuota,
    usage: { requests?: number; inputTokens?: number; cacheReadTokens?: number; outputTokens?: number },
  ): void {
    const add = (v: unknown): number => finiteNonNeg(v) ?? 0;
    quota.usedRequests += add(usage.requests);
    quota.usedInputTokens += add(usage.inputTokens);
    quota.usedCacheReadTokens += add(usage.cacheReadTokens);
    quota.usedOutputTokens += add(usage.outputTokens);
    quota.usedBillableTokens = quota.usedInputTokens + quota.usedOutputTokens;
    quota.usedTotalTokens =
      quota.usedInputTokens + quota.usedCacheReadTokens + quota.usedOutputTokens;
  }

  private recordSampleOnceToday(
    quota: FreeModelDailyQuota,
    nowMs: number,
    reason: FreeQuotaExhaustedReason,
  ): FreeModelCapSample | undefined {
    const today = getDateKeyInTimezone(new Date(nowMs), this.resetTimezone);
    quota.recentSamples = Array.isArray(quota.recentSamples) ? quota.recentSamples : [];
    if (quota.recentSamples.some((sample) => sample && sample.date === today)) {
      return undefined;
    }
    const unitBefore = selectPrimaryUnit(quota.recentSamples);
    const sample: FreeModelCapSample = {
      date: today,
      capturedAt: iso(nowMs),
      unit: unitBefore,
      value: quotaCounterValue(quota, unitBefore),
      billableTokens: quota.usedBillableTokens,
      totalTokens: quota.usedTotalTokens,
      inputTokens: quota.usedInputTokens,
      cacheReadTokens: quota.usedCacheReadTokens,
      outputTokens: quota.usedOutputTokens,
      requests: quota.usedRequests,
      reason,
    };
    quota.recentSamples.push(sample);
    while (quota.recentSamples.length > FREE_QUOTA_SAMPLE_RING_SIZE) {
      quota.recentSamples.shift();
    }
    syncDerivedFields(quota, nowMs);
    return sample;
  }

  private recomputeQuota(
    quota: FreeModelDailyQuota,
    nowMs: number,
    emittedAlerts?: FreeQuotaAlert[],
  ): void {
    const prevWarned = quota.nearLimitWarned === true;
    syncDerivedFields(quota, nowMs);
    const warnRatio =
      Number.isFinite(quota.softWarnRatio) && quota.softWarnRatio > 0 && quota.softWarnRatio <= 1
        ? quota.softWarnRatio
        : FREE_QUOTA_SOFT_WARN_RATIO;
    quota.softWarnRatio = warnRatio;
    const ratio = computeQuotaUsageRatio(quota);
    if (ratio !== undefined && ratio >= warnRatio) {
      quota.nearLimitWarned = true;
      if (!prevWarned) {
        const alert = this.makeAlert(
          'free_quota_near_limit',
          quota.modelId,
          `WorkBuddy free quota for ${quota.modelId} reached ${Math.round(ratio * 100)}% (>=${Math.round(warnRatio * 100)}%).`,
          'free_quota_inspect',
          nowMs,
        );
        emittedAlerts?.push(alert);
        this.emitAlert(alert);
      }
    } else if (!quota.exhaustedToday) {
      quota.nearLimitWarned = false;
    }
  }

  private resetDailyFields(
    quota: FreeModelDailyQuota,
    nowMs: number,
    tz: string = this.resetTimezone,
  ): void {
    quota.dayKey = getDateKeyInTimezone(new Date(nowMs), tz);
    quota.zeroCostRunsToday = 0;
    quota.usedRequests = 0;
    quota.usedInputTokens = 0;
    quota.usedCacheReadTokens = 0;
    quota.usedOutputTokens = 0;
    quota.usedBillableTokens = 0;
    quota.usedTotalTokens = 0;
    quota.exhaustedToday = false;
    delete quota.exhaustedReason;
    quota.nearLimitWarned = false;
    delete quota.serverRemaining;
    delete quota.serverLimit;
    delete quota.serverUnit;
    delete quota.serverFieldPath;
    delete quota.serverUpdatedAt;
    delete quota.serverSource;
    delete quota.lastSignal;
    quota.resetAt = nextShanghaiMidnightIso(nowMs, tz);
    quota.updatedAt = iso(nowMs);
    syncDerivedFields(quota, nowMs);
  }

  private rolloverIfNeeded(nowMs: number): boolean {
    const today = getDateKeyInTimezone(new Date(nowMs), this.resetTimezone);
    let changed = false;
    for (const quota of Object.values(this.quotas)) {
      if (!quota) continue;
      if (quota.dayKey !== today) {
        this.resetDailyFields(quota, nowMs);
        changed = true;
        continue;
      }
      if (quota.exhaustedToday && quota.resetAt) {
        const resetMs = Date.parse(quota.resetAt);
        if (Number.isFinite(resetMs) && nowMs >= resetMs) {
          this.resetDailyFields(quota, nowMs);
          changed = true;
        }
      }
    }
    return changed;
  }

  getAll(nowMsArg?: number): Record<string, FreeModelDailyQuota> {
    const nowMs = nowMsArg ?? this.nowMs();
    if (this.rolloverIfNeeded(nowMs)) this.persist();
    return cloneFreeQuotasMap(this.quotas);
  }

  get(modelId: string, nowMsArg?: number): FreeModelDailyQuota | undefined {
    if (!modelId) return undefined;
    const nowMs = nowMsArg ?? this.nowMs();
    if (this.rolloverIfNeeded(nowMs)) this.persist();
    const quota = this.quotas[modelId];
    return quota ? cloneFreeModelDailyQuota(quota) : undefined;
  }

  isExhausted(modelId: string, nowMsArg?: number): boolean {
    if (!modelId) return false;
    const nowMs = nowMsArg ?? this.nowMs();
    if (this.rolloverIfNeeded(nowMs)) this.persist();
    const quota = this.quotas[modelId];
    if (!quota || !quota.exhaustedToday) return false;
    if (quota.resetAt) {
      const resetMs = Date.parse(quota.resetAt);
      if (Number.isFinite(resetMs) && nowMs >= resetMs) return false;
    }
    return true;
  }

  recordRun(
    modelId: string,
    input: FreeQuotaRunInput,
    nowMsArg?: number,
  ): FreeQuotaRunResult | undefined {
    if (!modelId) return undefined;
    const nowMs = nowMsArg ?? this.nowMs();
    if (this.rolloverIfNeeded(nowMs)) this.persist();
    const existing = this.quotas[modelId];
    if (!existing && input.isFreeModel === false) return undefined;
    const quota = existing ?? this.createEmptyQuota(modelId, nowMs);
    this.quotas[modelId] = quota;
    const emittedAlerts: FreeQuotaAlert[] = [];
    const prevExhaustedReason = quota.exhaustedToday ? quota.exhaustedReason : undefined;

    this.applyUsageCounters(quota, {
      requests: input.requests ?? 1,
      inputTokens: input.inputTokens,
      cacheReadTokens: input.cacheReadTokens,
      outputTokens: input.outputTokens,
    });

    const creditsUsed = finiteNonNeg(input.creditsUsed) ?? 0;
    let signal: FreeQuotaSignal;
    if (creditsUsed === 0) {
      // Free run: increment zero-cost counter and heal temporary exhaustion / drift.
      quota.zeroCostRunsToday += 1;
      if (quota.exhaustedToday && quota.exhaustedReason !== 'server_zero_remaining') {
        quota.exhaustedToday = false;
        delete quota.exhaustedReason;
      }
      signal = 'zero_cost_run';
    } else if (quota.zeroCostRunsToday > 0) {
      // Free model was running free earlier today, then billed credits: quota fallback,
      // NOT permanent multiplier drift and NOT a permanent `free_now` strip.
      signal = 'credit_fallback_detected';
      quota.exhaustedToday = true;
      quota.exhaustedReason = 'credit_fallback_detected';
      this.recordSampleOnceToday(quota, nowMs, 'credit_fallback_detected');
      if (prevExhaustedReason !== 'credit_fallback_detected') {
        const alert = this.makeAlert(
          'free_quota_exhausted_fallback',
          modelId,
          `WorkBuddy free quota for ${modelId} exhausted today; paid-credit fallback detected (credit_fallback_detected).`,
          'free_quota_reset_day',
          nowMs,
        );
        emittedAlerts.push(alert);
        this.emitAlert(alert);
      }
    } else {
      // Never observed a zero-credit run today yet billed credits: permanent multiplier drift.
      signal = 'multiplier_drift';
      const wasDrift = quota.driftDetected === true;
      quota.driftDetected = true;
      if (!wasDrift) {
        try {
          this.options.onMultiplierDrift?.(modelId, creditsUsed);
        } catch {
          /* drift callback errors are isolated */
        }
      }
    }

    quota.lastSignal = signal;
    quota.updatedAt = iso(nowMs);
    this.recomputeQuota(quota, nowMs, emittedAlerts);
    this.persist();
    return {
      modelId,
      signal,
      quota: cloneFreeModelDailyQuota(quota),
      nearLimitWarned: quota.nearLimitWarned,
      emittedAlerts,
    };
  }

  private applyExtractionFields(
    quota: FreeModelDailyQuota,
    extraction: ServerFreeQuotaExtraction,
    nowMs: number,
    forceHardLimit = false,
  ): void {
    const unitFromExtraction =
      (extraction.unit ? normalizeFreeQuotaUnit(extraction.unit) : undefined) ??
      quota.serverUnit ??
      'billable_tokens';
    let limit = finiteNonNeg(extraction.limit);
    let remaining = finiteNonNeg(extraction.remaining);
    const used = finiteNonNeg(extraction.used);
    const pct = finiteNonNeg(extraction.remainingPercent);
    let percentOnly = false;

    if (pct !== undefined) {
      const clampedPct = Math.min(100, pct);
      if (limit !== undefined && limit > 0) {
        if (remaining === undefined) {
          remaining = Number(((clampedPct / 100) * limit).toFixed(6));
        }
      } else if (remaining === undefined && used === undefined) {
        remaining = clampedPct;
        limit = 100;
        percentOnly = !extraction.unit;
      }
    }
    if (remaining === undefined && used !== undefined && limit !== undefined && limit > 0) {
      remaining = Math.max(0, limit - used);
    }

    const hasNumeric =
      remaining !== undefined ||
      limit !== undefined ||
      pct !== undefined ||
      used !== undefined;
    if (hasNumeric) {
      const resolvedUnit: FreeQuotaUnit = percentOnly
        ? 'percent'
        : extraction.unit
          ? unitFromExtraction
          : quota.serverUnit ?? unitFromExtraction;
      if (remaining !== undefined) quota.serverRemaining = Math.max(0, remaining);
      if (limit !== undefined) quota.serverLimit = Math.max(0, limit);
      quota.serverUnit = resolvedUnit;
      quota.serverFieldPath = extraction.fieldPath
        ? extraction.fieldPath.slice(0, 200)
        : 'unknown';
      quota.serverUpdatedAt = extraction.scannedAt || iso(nowMs);
      quota.serverSource = extraction.source;
    }

    if (extraction.resetAt) {
      const ms = Date.parse(extraction.resetAt);
      if (Number.isFinite(ms)) quota.resetAt = iso(ms);
    }

    if (forceHardLimit || extraction.hardLimit || quota.serverRemaining === 0) {
      const isErrorText = forceHardLimit || extraction.source === 'error_text';
      quota.exhaustedToday = true;
      quota.exhaustedReason = isErrorText
        ? 'hard_limit_error'
        : quota.serverRemaining === 0
          ? 'server_zero_remaining'
          : 'hard_limit_error';
    } else if (
      typeof quota.serverRemaining === 'number' &&
      quota.serverRemaining > 0 &&
      (quota.exhaustedReason === 'hard_limit_error' ||
        quota.exhaustedReason === 'server_zero_remaining')
    ) {
      // A fresh positive server reading heals server-derived exhaustion.
      quota.exhaustedToday = false;
      delete quota.exhaustedReason;
    }
  }

  private applyServerExtractionInternal(
    modelId: string,
    extraction: ServerFreeQuotaExtraction,
    nowMs: number,
    emittedAlerts?: FreeQuotaAlert[],
  ): FreeModelDailyQuota {
    const quota = this.quotas[modelId] ?? this.createEmptyQuota(modelId, nowMs);
    this.quotas[modelId] = quota;
    this.applyExtractionFields(quota, extraction, nowMs);
    quota.updatedAt = iso(nowMs);
    if (quota.exhaustedToday) {
      this.recordSampleOnceToday(
        quota,
        nowMs,
        quota.exhaustedReason ?? 'server_zero_remaining',
      );
    }
    this.recomputeQuota(quota, nowMs, emittedAlerts);
    return quota;
  }

  applyServerExtraction(
    modelId: string,
    extraction: ServerFreeQuotaExtraction,
    nowMsArg?: number,
  ): FreeModelDailyQuota | undefined {
    if (!modelId || !extraction) return undefined;
    const nowMs = nowMsArg ?? this.nowMs();
    this.rolloverIfNeeded(nowMs);
    const quota = this.applyServerExtractionInternal(modelId, extraction, nowMs);
    this.persist();
    return cloneFreeModelDailyQuota(quota);
  }

  private recordTextFieldEntries(extraction: ServerFreeQuotaExtraction): void {
    const entries: SanitizedFieldEntry[] = [{ path: 'error_text', type: 'object', source: 'error_text' }];
    if (extraction.resetAt) {
      entries.push({ path: 'error_text.resetAt', type: 'string', source: 'error_text' });
    }
    if (extraction.limit !== undefined) {
      entries.push({ path: 'error_text.limit', type: 'number', source: 'error_text' });
    }
    if (extraction.used !== undefined) {
      entries.push({ path: 'error_text.used', type: 'number', source: 'error_text' });
    }
    if (extraction.remaining !== undefined) {
      entries.push({ path: 'error_text.remaining', type: 'number', source: 'error_text' });
    }
    if (extraction.remainingPercent !== undefined) {
      entries.push({ path: 'error_text.remainingPercent', type: 'number', source: 'error_text' });
    }
    this.mergeFieldEntries(entries);
  }

  recordHardLimitError(
    modelId: string,
    input: unknown,
    options: FreeQuotaHardLimitOptions = {},
  ): FreeQuotaRunResult | undefined {
    if (!modelId) return undefined;
    const nowMs = options.nowMs ?? this.nowMs();
    if (this.rolloverIfNeeded(nowMs)) this.persist();
    const existing = this.quotas[modelId];
    if (!existing && options.isFreeModel === false) return undefined;
    const quota = existing ?? this.createEmptyQuota(modelId, nowMs);
    this.quotas[modelId] = quota;

    let extraction: ServerFreeQuotaExtraction | undefined;
    if (typeof input === 'string') {
      extraction = extractServerFreeQuotaFromText(input, {
        source: 'error_text',
        modelId,
        nowMs,
        resetTimezone: this.resetTimezone,
      });
      if (extraction) this.recordTextFieldEntries(extraction);
    } else if (input && typeof input === 'object') {
      const maybe = input as Partial<ServerFreeQuotaExtraction>;
      if (
        typeof maybe.source === 'string' &&
        typeof maybe.fieldPath === 'string' &&
        typeof maybe.scannedAt === 'string'
      ) {
        extraction = {
          ...(maybe as ServerFreeQuotaExtraction),
          ...(maybe.modelId ? {} : { modelId }),
        };
      } else {
        this.recordFieldTree('error_text', input);
        extraction = extractServerFreeQuota(input, {
          source: 'error_text',
          modelId,
          nowMs,
          resetTimezone: this.resetTimezone,
        });
      }
    }

    if (options.usage) {
      this.applyUsageCounters(quota, {
        requests: options.usage.requests ?? 1,
        inputTokens: options.usage.inputTokens,
        cacheReadTokens: options.usage.cacheReadTokens,
        outputTokens: options.usage.outputTokens,
      });
    } else {
      this.applyUsageCounters(quota, { requests: 1 });
    }

    quota.exhaustedToday = true;
    quota.exhaustedReason = 'hard_limit_error';
    quota.lastSignal = 'hard_limit_error';
    quota.updatedAt = iso(nowMs);
    // Never set permanent driftDetected from a hard-limit error.
    if (extraction) this.applyExtractionFields(quota, extraction, nowMs, true);
    quota.exhaustedToday = true;
    quota.exhaustedReason = 'hard_limit_error';
    this.recordSampleOnceToday(quota, nowMs, 'hard_limit_error');

    const emittedAlerts: FreeQuotaAlert[] = [];
    this.recomputeQuota(quota, nowMs, emittedAlerts);
    this.persist();
    return {
      modelId,
      signal: 'hard_limit_error',
      quota: cloneFreeModelDailyQuota(quota),
      nearLimitWarned: quota.nearLimitWarned,
      emittedAlerts,
    };
  }

  recordServerFrame(
    frame: unknown,
    options: { modelId?: string; fallbackModelId?: string; nowMs?: number; source?: ServerFreeQuotaSource } = {},
  ): ServerFreeQuotaExtraction | undefined {
    const nowMs = options.nowMs ?? this.nowMs();
    if (this.rolloverIfNeeded(nowMs)) this.persist();
    const source = options.source ?? 'stream_json';
    this.recordFieldTree(source, frame);
    const extraction = extractServerFreeQuota(frame, {
      source,
      ...(options.modelId ? { modelId: options.modelId } : {}),
      nowMs,
      resetTimezone: this.resetTimezone,
    });
    if (!extraction) return undefined;
    const modelId = extraction.modelId ?? options.modelId ?? options.fallbackModelId;
    if (modelId) {
      this.applyServerExtractionInternal(modelId, extraction, nowMs);
      this.persist();
    }
    return extraction;
  }

  scanSnapshotForServerQuota(
    snapshot: unknown,
    options: { source?: ServerFreeQuotaSource; nowMs?: number } = {},
  ): ServerFreeQuotaExtraction[] {
    if (snapshot === undefined || snapshot === null) return [];
    const nowMs = options.nowMs ?? this.nowMs();
    const source = options.source ?? 'catalog';
    const rolled = this.rolloverIfNeeded(nowMs);
    this.recordFieldTree(source, snapshot);
    const extractions = collectServerFreeQuotaExtractions(snapshot, {
      source,
      nowMs,
      resetTimezone: this.resetTimezone,
    });
    const extractedByModel = new Map<string, ServerFreeQuotaExtraction>();
    for (const extraction of extractions) {
      if (!extraction.modelId) continue;
      extractedByModel.set(extraction.modelId, extraction);
    }
    const catalogIds = collectCatalogModelIds(snapshot);
    let mutated = false;

    for (const [modelId, extraction] of extractedByModel) {
      const existed = Boolean(this.quotas[modelId]);
      this.applyServerExtractionInternal(modelId, extraction, nowMs);
      mutated = true;
      if (!existed) mutated = true;
    }

    // Smooth fallback to Mode B when server fields vanish from the same passive source.
    for (const [modelId, quota] of Object.entries(this.quotas)) {
      if (!quota || extractedByModel.has(modelId)) continue;
      const hasServerFields =
        quota.serverRemaining !== undefined ||
        quota.serverLimit !== undefined ||
        quota.serverFieldPath !== undefined ||
        quota.serverSource !== undefined;
      if (!hasServerFields) continue;
      const sameSource =
        quota.serverSource === source ||
        ((source === 'catalog' || source === 'local_cache') &&
          (quota.serverSource === 'catalog' || quota.serverSource === 'local_cache'));
      if (!sameSource) continue;
      delete quota.serverRemaining;
      delete quota.serverLimit;
      delete quota.serverUnit;
      delete quota.serverFieldPath;
      delete quota.serverUpdatedAt;
      delete quota.serverSource;
      syncDerivedFields(quota, nowMs);
      quota.updatedAt = iso(nowMs);
      mutated = true;
    }

    if (mutated || rolled) this.persist();
    return extractions;
  }

  setManualOverride(
    modelId: string,
    unit: FreeQuotaUnit | string,
    value: number,
    nowMsArg?: number,
  ): FreeModelDailyQuota {
    const id = typeof modelId === 'string' ? modelId.trim() : '';
    if (!id) throw new Error('modelId is required');
    const normalizedUnit = normalizeFreeQuotaUnit(unit);
    if (!normalizedUnit) throw new Error(`Invalid free-quota unit: ${String(unit)}`);
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw new Error('value must be a positive number');
    }
    const nowMs = nowMsArg ?? this.nowMs();
    this.rolloverIfNeeded(nowMs);
    const quota = this.quotas[id] ?? this.createEmptyQuota(id, nowMs);
    this.quotas[id] = quota;
    quota.manualCapOverride = {
      unit: normalizedUnit,
      value,
      updatedAt: iso(nowMs),
    };
    quota.updatedAt = iso(nowMs);
    this.recomputeQuota(quota, nowMs);
    this.persist();
    return cloneFreeModelDailyQuota(quota);
  }

  clearManualOverride(modelId: string, nowMsArg?: number): FreeModelDailyQuota | undefined {
    const id = typeof modelId === 'string' ? modelId.trim() : '';
    if (!id) return undefined;
    const nowMs = nowMsArg ?? this.nowMs();
    if (this.rolloverIfNeeded(nowMs)) this.persist();
    const quota = this.quotas[id];
    if (!quota) return undefined;
    if (quota.manualCapOverride) {
      delete quota.manualCapOverride;
      quota.updatedAt = iso(nowMs);
      this.recomputeQuota(quota, nowMs);
      this.persist();
    }
    return cloneFreeModelDailyQuota(quota);
  }

  resetDay(
    modelId?: string,
    nowMsArg?: number,
    tz?: string,
  ): Record<string, FreeModelDailyQuota> {
    const nowMs = nowMsArg ?? this.nowMs();
    const effectiveTz = resolveQuotaTimezone(tz ?? this.resetTimezone, this.resetTimezone);
    const target = typeof modelId === 'string' ? modelId.trim() : '';
    const resetAll = !target || target === '*' || target === 'all';
    if (resetAll) {
      for (const quota of Object.values(this.quotas)) {
        if (quota) this.resetDailyFields(quota, nowMs, effectiveTz);
      }
    } else {
      const quota = this.quotas[target] ?? this.createEmptyQuota(target, nowMs);
      this.quotas[target] = quota;
      this.resetDailyFields(quota, nowMs, effectiveTz);
    }
    this.persist();
    return cloneFreeQuotasMap(this.quotas);
  }

  getActiveAlerts(nowMsArg?: number): FreeQuotaAlert[] {
    const nowMs = nowMsArg ?? this.nowMs();
    if (this.rolloverIfNeeded(nowMs)) this.persist();
    const alerts: FreeQuotaAlert[] = [];
    const createdAt = iso(nowMs);
    for (const quota of Object.values(this.quotas)) {
      if (!quota) continue;
      if (quota.nearLimitWarned && !quota.exhaustedToday) {
        alerts.push({
          code: 'free_quota_near_limit',
          severity: 'warn',
          modelId: quota.modelId,
          message: `WorkBuddy free quota for ${quota.modelId} is near its daily limit (>=${Math.round((quota.softWarnRatio || FREE_QUOTA_SOFT_WARN_RATIO) * 100)}%).`,
          action: 'free_quota_inspect',
          amberOnly: true,
          createdAt,
        });
      }
      if (
        quota.exhaustedToday &&
        quota.exhaustedReason === 'credit_fallback_detected'
      ) {
        alerts.push({
          code: 'free_quota_exhausted_fallback',
          severity: 'warn',
          modelId: quota.modelId,
          message: `WorkBuddy free quota for ${quota.modelId} exhausted today; paid-credit fallback detected.`,
          action: 'free_quota_reset_day',
          createdAt,
        });
      }
    }
    return alerts;
  }

  recordFieldTree(source: string, value: unknown): void {
    if (value === undefined) return;
    const entries = collectSanitizedFieldEntries(value, source);
    this.mergeFieldEntries(entries);
  }

  recordSanitizedFieldEntries(source: string, entries: SanitizedFieldEntry[]): void {
    if (!Array.isArray(entries) || entries.length === 0) return;
    this.mergeFieldEntries(
      entries.map((entry) => ({
        path: entry.path,
        type: entry.type,
        source: entry.source || source,
      })),
    );
  }

  private mergeFieldEntries(entries: SanitizedFieldEntry[]): void {
    if (!Array.isArray(entries) || entries.length === 0) return;
    let touched = false;
    for (const entry of entries) {
      if (!entry || !entry.path) continue;
      const source = entry.source || 'unknown';
      const existing = this.fieldMap.get(entry.path);
      if (existing) {
        existing.sources.add(source);
        if (
          existing.type !== entry.type &&
          (entry.type === 'object' || entry.type === 'array')
        ) {
          existing.type = entry.type;
        }
        touched = true;
        continue;
      }
      if (this.fieldMap.size >= MAX_FIELD_TREE_PATHS) continue;
      this.fieldMap.set(entry.path, { type: entry.type, sources: new Set([source]) });
      this.fieldSources.add(source);
      touched = true;
    }
    if (touched) this.fieldUpdatedAt = iso(this.nowMs());
  }

  getFieldInspection(): FreeQuotaFieldInspection {
    const sorted = [...this.fieldMap.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const entries: SanitizedFieldEntry[] = sorted.map(([path, value]) => ({
      path,
      type: value.type,
      source: [...value.sources].sort().join(','),
    }));
    return {
      sanitized: true,
      ...(this.fieldUpdatedAt ? { updatedAt: this.fieldUpdatedAt } : {}),
      sources: [...this.fieldSources].sort(),
      fieldPaths: sorted.map(([path]) => path),
      tree: buildSanitizedFieldTree(entries),
    };
  }
}
