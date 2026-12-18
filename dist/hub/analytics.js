"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.HubAnalyticsStore = exports.HUD_METRIC_RANGES = exports.USD_TO_CNY = exports.DEEPSEEK_CNY_PER_M_OUTPUT = exports.DEEPSEEK_CNY_PER_M_CACHE_MISS = exports.DEEPSEEK_CNY_PER_M_CACHE_HIT = void 0;
exports.estimateDeepseekCostCny = estimateDeepseekCostCny;
exports.shanghaiDayKey = shanghaiDayKey;
exports.resolveProviderSpendUnit = resolveProviderSpendUnit;
exports.formatProviderSpendLabel = formatProviderSpendLabel;
exports.formatOverallSpendLabel = formatOverallSpendLabel;
/**
 * Contract v2 §2 — HubAnalyticsStore.
 * Contract UI v3.4 §2.1 — multi-range cumulative tokens + spend tracking
 * (`costUsd`, `costCny`, `creditsSpent`, `window5hUnits`) with Asia/Shanghai
 * calendar dates, backward-compatible with existing `analytics.json` files.
 */
const fs = __importStar(require("node:fs"));
const path = __importStar(require("node:path"));
const modelStore_1 = require("../modelStore");
/** DeepSeek official CNY pricing per 1M tokens (Contract UI v3.9 §1). */
exports.DEEPSEEK_CNY_PER_M_CACHE_HIT = 0.2;
exports.DEEPSEEK_CNY_PER_M_CACHE_MISS = 2.0;
exports.DEEPSEEK_CNY_PER_M_OUTPUT = 3.0;
/**
 * Estimate DeepSeek spend in CNY from token counts using official CNY rates:
 * cache hit ¥0.2 / 1M, cache miss ¥2.0 / 1M, output ¥3.0 / 1M.
 */
function estimateDeepseekCostCny(input) {
    const inputTokens = nonNeg(input.inputTokens);
    const cachedTokens = nonNeg(input.cachedTokens);
    const outputTokens = nonNeg(input.outputTokens);
    const cacheHit = Math.min(inputTokens, cachedTokens);
    const cacheMiss = Math.max(0, inputTokens - cacheHit);
    const cost = (cacheHit * exports.DEEPSEEK_CNY_PER_M_CACHE_HIT +
        cacheMiss * exports.DEEPSEEK_CNY_PER_M_CACHE_MISS +
        outputTokens * exports.DEEPSEEK_CNY_PER_M_OUTPUT) /
        1000000;
    return cost > 0 ? Math.round(cost * 1e8) / 1e8 : 0;
}
function isDeepseekProvider(providerId) {
    const id = String(providerId || '').toLowerCase();
    return id === 'deepseek';
}
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const HOUR_RETENTION = 48;
const DAY_RETENTION = 90;
const MONTH_RETENTION = 24;
const SHANGHAI_OFFSET_MS = 8 * HOUR_MS;
/** Approximate USD -> CNY conversion used for CNY-denominated spend estimates. */
exports.USD_TO_CNY = 7.2;
exports.HUD_METRIC_RANGES = ['today', 'yesterday', '7d', '30d'];
function nonNeg(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}
function round6(value) {
    return Math.round(value * 1e6) / 1e6;
}
function emptyBucket() {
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
function normalizeRawBucket(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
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
function normalizeBucketMap(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object')
        return out;
    for (const [key, value] of Object.entries(raw)) {
        out[key] = normalizeRawBucket(value);
    }
    return out;
}
function emptyProviderBuckets() {
    return { hourly: {}, daily: {}, monthly: {} };
}
function pad2(value) {
    return value < 10 ? `0${value}` : String(value);
}
function hourKey(timestamp) {
    const date = new Date(timestamp);
    return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}T${pad2(date.getUTCHours())}`;
}
/** Asia/Shanghai (UTC+8) calendar date key `YYYY-MM-DD`. */
function shanghaiDayKey(timestamp) {
    const date = new Date(timestamp + SHANGHAI_OFFSET_MS);
    return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}
function dayKey(timestamp) {
    return shanghaiDayKey(timestamp);
}
function monthKey(timestamp) {
    const date = new Date(timestamp);
    return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}`;
}
function hourStart(timestamp) {
    return Math.floor(timestamp / HOUR_MS) * HOUR_MS;
}
/** Start of the Asia/Shanghai calendar day containing `timestamp` (in epoch ms). */
function shanghaiDayStart(timestamp) {
    return Math.floor((timestamp + SHANGHAI_OFFSET_MS) / DAY_MS) * DAY_MS - SHANGHAI_OFFSET_MS;
}
function dayKeyToMs(key) {
    return Date.parse(`${key}T00:00:00+08:00`);
}
function monthStart(timestamp) {
    const date = new Date(timestamp);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
}
function addMonths(timestamp, months) {
    const date = new Date(timestamp);
    return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1);
}
function hourLabel(timestamp) {
    const date = new Date(timestamp);
    return `${pad2(date.getUTCHours())}:00`;
}
function dayLabel(timestamp) {
    const date = new Date(timestamp);
    return `${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}
function monthLabel(timestamp) {
    const date = new Date(timestamp);
    return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}`;
}
function rangeKeysFor(nowMs) {
    const todayKey = dayKey(nowMs);
    const todayStart = shanghaiDayStart(nowMs);
    const yesterdayKey = dayKey(todayStart - DAY_MS);
    const last7 = [];
    for (let i = 6; i >= 0; i -= 1)
        last7.push(dayKey(todayStart - i * DAY_MS));
    const last30 = [];
    for (let i = 29; i >= 0; i -= 1)
        last30.push(dayKey(todayStart - i * DAY_MS));
    return {
        today: [todayKey],
        yesterday: [yesterdayKey],
        '7d': last7,
        '30d': last30,
    };
}
function addToBucket(bucket, entry, hasCache) {
    const inputTokens = Math.max(0, entry.inputTokens ?? 0);
    const outputTokens = Math.max(0, entry.outputTokens ?? 0);
    const rawHit = entry.inputCacheHit ?? entry.cachedTokens;
    let addedInput = inputTokens;
    if (hasCache) {
        const cacheHit = Math.max(0, rawHit ?? 0);
        const cacheMiss = typeof entry.inputCacheMiss === 'number'
            ? Math.max(0, entry.inputCacheMiss)
            : Math.max(0, inputTokens - cacheHit);
        bucket.inputCacheHit += cacheHit;
        bucket.inputCacheMiss += cacheMiss;
        addedInput = cacheHit + cacheMiss;
    }
    else {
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
function toBucket(key, label, raw) {
    const source = raw ?? emptyBucket();
    const bucket = {
        key,
        label,
        inputCacheHit: source.inputCacheHit,
        inputCacheMiss: source.inputCacheMiss,
        output: source.output,
        totalTokens: source.totalTokens,
        requests: source.requests,
    };
    if (source.speedCount > 0)
        bucket.avgSpeed = source.speedSum / source.speedCount;
    return bucket;
}
/** Resolve the preferred spend display unit for a provider (Contract UI v3.4 §2.1). */
function resolveProviderSpendUnit(providerId, currencyHint) {
    const hint = String(currencyHint || '').trim().toUpperCase();
    if (hint === 'USD' || hint === '$')
        return 'usd';
    if (hint === 'CNY' || hint === 'RMB' || hint === '\u00a5' || hint === '\uffe5')
        return 'cny';
    if (hint === 'CREDITS' || hint === 'CREDIT' || hint === 'PTS' || hint === 'POINTS')
        return 'credits';
    const id = String(providerId || '').toLowerCase();
    if (id === 'workbuddy' ||
        id.startsWith('workbuddy') ||
        id === 'wb-cn' ||
        id === 'wb-intl' ||
        id.startsWith('wb-cn:') ||
        id.startsWith('wb-intl:')) {
        return 'credits';
    }
    if (id === 'deepseek' || id.startsWith('deepseek'))
        return 'cny';
    if (id.includes('openrouter'))
        return 'usd';
    if (id === 'google_gemini' ||
        id.startsWith('google') ||
        id === 'anthropic' ||
        id === 'claude' ||
        id.startsWith('claude') ||
        id === 'openai' ||
        id.startsWith('openai') ||
        id.includes('codex') ||
        id.includes('5h') ||
        id.includes('five_hour')) {
        return 'window5h';
    }
    return 'usd';
}
function formatUnitAmount(value) {
    if (!Number.isFinite(value) || value <= 0)
        return '0';
    const rounded = Math.round(value * 100) / 100;
    if (rounded === 0)
        return String(Math.round(value * 10000) / 10000);
    return String(rounded);
}
function formatProviderSpendLabel(values, providerId, currencyHint, unitOverride) {
    const usd = nonNeg(values.costUsd);
    const cny = nonNeg(values.costCny);
    const pts = nonNeg(values.creditsSpent);
    const w5 = nonNeg(values.window5hUnits);
    const preferred = unitOverride ?? resolveProviderSpendUnit(providerId, currencyHint);
    const usdPart = usd > 0 ? `$${usd.toFixed(2)}` : '';
    const cnyPart = cny > 0 ? `\u00a5${cny.toFixed(2)}` : '';
    const ptsPart = pts > 0 ? `${formatUnitAmount(pts)} pts` : '';
    const w5Part = w5 > 0 ? `${formatUnitAmount(w5)}\u00d75h` : '';
    const parts = [];
    const push = (part) => {
        if (part && !parts.includes(part))
            parts.push(part);
    };
    if (preferred === 'cny') {
        push(cnyPart);
        push(usdPart);
        push(ptsPart);
        push(w5Part);
    }
    else if (preferred === 'credits') {
        push(ptsPart);
        push(cnyPart);
        push(usdPart);
        push(w5Part);
    }
    else if (preferred === 'window5h') {
        push(w5Part);
        push(cnyPart);
        push(usdPart);
        push(ptsPart);
    }
    else {
        push(usdPart);
        push(cnyPart);
        push(ptsPart);
        push(w5Part);
    }
    if (parts.length > 0)
        return parts.join(' + ');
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
function formatOverallSpendLabel(values) {
    const usd = nonNeg(values.costUsd);
    const cny = nonNeg(values.costCny);
    const pts = nonNeg(values.creditsSpent);
    const w5 = nonNeg(values.window5hUnits);
    const parts = [];
    if (usd > 0)
        parts.push(`$${usd.toFixed(2)}`);
    if (cny > 0)
        parts.push(`\u00a5${cny.toFixed(2)}`);
    if (pts > 0)
        parts.push(`${formatUnitAmount(pts)} pts`);
    if (w5 > 0)
        parts.push(`${formatUnitAmount(w5)}\u00d75h`);
    return parts.length > 0 ? parts.join(' + ') : '$0.00';
}
function emptyTotals() {
    return { tokens: 0, costUsd: 0, costCny: 0, creditsSpent: 0, window5hUnits: 0 };
}
function estimateBucketDeepseekCostCny(raw) {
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
function sumBucketsForKeys(daily, keys, providerId) {
    const totals = emptyTotals();
    const isDeepseek = providerId ? isDeepseekProvider(providerId) : false;
    for (const key of keys) {
        const raw = daily[key];
        if (!raw)
            continue;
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
function extractDeepseekTodayFallback(deepseekStats) {
    if (!deepseekStats || typeof deepseekStats !== 'object' || Array.isArray(deepseekStats))
        return null;
    const ds = deepseekStats;
    const today = ds.today;
    if (!today || typeof today !== 'object')
        return null;
    const totalTokens = nonNeg(today.totalTokens);
    if (totalTokens <= 0)
        return null;
    const cacheHit = nonNeg(today.cacheHitTokens);
    const cacheMiss = nonNeg(today.cacheMissTokens);
    const outputTokens = nonNeg(today.outputTokens);
    const explicitInput = nonNeg(today.inputTokens);
    const inputTokens = cacheHit + cacheMiss > 0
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
function recordMapMatches(map, keys, vals) {
    let i = 0;
    if (map) {
        for (const key in map) {
            if (!Object.prototype.hasOwnProperty.call(map, key))
                continue;
            if (i >= keys.length || keys[i] !== key || vals[i] !== map[key])
                return false;
            i += 1;
        }
    }
    return i === keys.length;
}
function readRecordMap(map, keys, vals) {
    keys.length = 0;
    vals.length = 0;
    if (!map)
        return;
    for (const key in map) {
        if (!Object.prototype.hasOwnProperty.call(map, key))
            continue;
        keys.push(key);
        vals.push(map[key]);
    }
}
function stringIterableMatches(src, keys) {
    let i = 0;
    if (src) {
        if (Array.isArray(src)) {
            for (let j = 0; j < src.length; j += 1) {
                const id = src[j];
                if (typeof id !== 'string' || !id)
                    continue;
                if (i >= keys.length || keys[i] !== id)
                    return false;
                i += 1;
            }
        }
        else {
            for (const id of src) {
                if (typeof id !== 'string' || !id)
                    continue;
                if (i >= keys.length || keys[i] !== id)
                    return false;
                i += 1;
            }
        }
    }
    return i === keys.length;
}
function readStringIterable(src, keys) {
    keys.length = 0;
    if (!src)
        return;
    for (const id of src) {
        if (typeof id === 'string' && id)
            keys.push(id);
    }
}
function buildSummary(totals, spendLabel) {
    const summary = {
        tokens: Math.max(0, Math.round(totals.tokens)),
        spendLabel,
    };
    if (totals.costUsd > 0)
        summary.costUsd = round6(totals.costUsd);
    if (totals.costCny > 0)
        summary.costCny = round6(totals.costCny);
    if (totals.creditsSpent > 0)
        summary.creditsSpent = round6(totals.creditsSpent);
    if (totals.window5hUnits > 0)
        summary.window5hUnits = round6(totals.window5hUnits);
    return summary;
}
class HubAnalyticsStore {
    constructor(hubDir) {
        this.recordVersion = 0;
        this.filename = path.join(hubDir, 'analytics.json');
        this.data = this.load();
    }
    load() {
        try {
            const parsed = JSON.parse(fs.readFileSync(this.filename, 'utf8'));
            const providers = {};
            if (parsed && typeof parsed === 'object' && parsed.providers && typeof parsed.providers === 'object') {
                for (const [providerId, buckets] of Object.entries(parsed.providers)) {
                    const source = (buckets ?? {});
                    providers[providerId] = {
                        hourly: normalizeBucketMap(source.hourly),
                        daily: normalizeBucketMap(source.daily),
                        monthly: normalizeBucketMap(source.monthly),
                    };
                }
            }
            return { version: 1, providers };
        }
        catch {
            return { version: 1, providers: {} };
        }
    }
    persist() {
        (0, modelStore_1.writeJsonAtomic)(this.filename, this.data);
    }
    providerBuckets(providerId) {
        let buckets = this.data.providers[providerId];
        if (!buckets) {
            buckets = emptyProviderBuckets();
            this.data.providers[providerId] = buckets;
        }
        return buckets;
    }
    prune(providerId, now) {
        const buckets = this.providerBuckets(providerId);
        const hourFloor = hourStart(now) - (HOUR_RETENTION - 1) * HOUR_MS;
        const dayFloor = shanghaiDayStart(now) - (DAY_RETENTION - 1) * DAY_MS;
        const monthFloor = addMonths(monthStart(now), -(MONTH_RETENTION - 1));
        for (const key of Object.keys(buckets.hourly)) {
            const parsed = Date.parse(`${key}:00:00Z`);
            if (!Number.isFinite(parsed) || parsed < hourFloor)
                delete buckets.hourly[key];
        }
        for (const key of Object.keys(buckets.daily)) {
            const parsed = dayKeyToMs(key);
            if (!Number.isFinite(parsed) || parsed < dayFloor)
                delete buckets.daily[key];
        }
        for (const key of Object.keys(buckets.monthly)) {
            const parsed = Date.parse(`${key}-01T00:00:00Z`);
            if (!Number.isFinite(parsed) || parsed < monthFloor)
                delete buckets.monthly[key];
        }
    }
    record(entry) {
        var _a, _b, _c;
        if (!entry || typeof entry.providerId !== 'string' || !entry.providerId)
            return;
        const now = typeof entry.timestamp === 'number' && Number.isFinite(entry.timestamp) ? entry.timestamp : Date.now();
        const hasCache = typeof entry.inputCacheHit === 'number' ||
            typeof entry.inputCacheMiss === 'number' ||
            typeof entry.cachedTokens === 'number';
        let effectiveEntry = entry;
        if (isDeepseekProvider(entry.providerId) &&
            nonNeg(entry.costCny) === 0 &&
            nonNeg(entry.costUsd) === 0) {
            const rawHit = entry.inputCacheHit ?? entry.cachedTokens;
            const cacheHit = nonNeg(rawHit);
            const cacheMiss = typeof entry.inputCacheMiss === 'number'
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
        (_a = buckets.hourly)[hKey] ?? (_a[hKey] = emptyBucket());
        (_b = buckets.daily)[dKey] ?? (_b[dKey] = emptyBucket());
        (_c = buckets.monthly)[mKey] ?? (_c[mKey] = emptyBucket());
        addToBucket(buckets.hourly[hKey], effectiveEntry, hasCache);
        addToBucket(buckets.daily[dKey], effectiveEntry, hasCache);
        addToBucket(buckets.monthly[mKey], effectiveEntry, hasCache);
        this.prune(entry.providerId, now);
        this.recordVersion += 1;
        this.persist();
    }
    /** Per-provider today (Asia/Shanghai day) totals and cache hit rate for providerStats projection. */
    getProviderDailyStats(nowMs = Date.now()) {
        const key = dayKey(nowMs);
        const cached = this.dailyStatsCache;
        if (cached && cached.version === this.recordVersion && cached.dayKey === key) {
            return cached.value;
        }
        const num = (value) => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
        const out = {};
        for (const [providerId, buckets] of Object.entries(this.data.providers)) {
            const raw = buckets?.daily?.[key];
            if (!raw)
                continue;
            const record = {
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
    getTodayTokens(providerId, nowMs = Date.now()) {
        const raw = this.data.providers[providerId]?.daily?.[dayKey(nowMs)];
        const total = raw?.totalTokens;
        return typeof total === 'number' && Number.isFinite(total) && total > 0 ? total : 0;
    }
    /**
     * Multi-range cumulative stats (`today` | `yesterday` | `7d` | `30d`) in
     * Asia/Shanghai calendar dates, with per-provider and overall spend labels
     * (Contract UI v3.4 §2.1).
     */
    getWindowStats(nowMs = Date.now(), options = {}) {
        const at = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
        let opts;
        if (options &&
            typeof options === 'object' &&
            ('currencyByProvider' in options ||
                'unitByProvider' in options ||
                'providerIds' in options ||
                'deepseekStats' in options)) {
            opts = options;
        }
        else {
            opts = { currencyByProvider: options ?? {} };
        }
        const keys = rangeKeysFor(at);
        const deepseekFallback = extractDeepseekTodayFallback(opts.deepseekStats);
        const dayIndex = Math.floor((at + SHANGHAI_OFFSET_MS) / DAY_MS);
        const cached = this.windowStatsCache;
        if (cached &&
            cached.version === this.recordVersion &&
            cached.dayIndex === dayIndex &&
            stringIterableMatches(opts.providerIds, cached.providerIds) &&
            recordMapMatches(opts.currencyByProvider, cached.currencyKeys, cached.currencyVals) &&
            recordMapMatches(opts.unitByProvider, cached.unitKeys, cached.unitVals) &&
            cached.dsHasFallback === (deepseekFallback !== null) &&
            cached.dsTokens === (deepseekFallback?.tokens ?? 0) &&
            cached.dsCostCny === (deepseekFallback?.costCny ?? 0)) {
            return cached.value;
        }
        const providerIds = new Set();
        for (const id of Object.keys(this.data.providers)) {
            if (id)
                providerIds.add(id);
        }
        if (opts.providerIds) {
            for (const id of opts.providerIds) {
                if (typeof id === 'string' && id)
                    providerIds.add(id);
            }
        }
        if (deepseekFallback)
            providerIds.add('deepseek');
        const byProvider = {};
        const overallTotals = {
            today: emptyTotals(),
            yesterday: emptyTotals(),
            '7d': emptyTotals(),
            '30d': emptyTotals(),
        };
        for (const providerId of providerIds) {
            const daily = this.data.providers[providerId]?.daily ?? {};
            const currencyHint = opts.currencyByProvider?.[providerId];
            const unitOverride = opts.unitByProvider?.[providerId];
            const providerSummary = {};
            const applyDsTodayFallback = isDeepseekProvider(providerId) &&
                deepseekFallback !== null &&
                sumBucketsForKeys(daily, keys.today, providerId).tokens === 0;
            for (const range of exports.HUD_METRIC_RANGES) {
                const totals = sumBucketsForKeys(daily, keys[range], providerId);
                if (applyDsTodayFallback && deepseekFallback && (range === 'today' || range === '7d' || range === '30d')) {
                    totals.tokens += deepseekFallback.tokens;
                    totals.costCny += deepseekFallback.costCny;
                }
                providerSummary[range] = buildSummary(totals, formatProviderSpendLabel(totals, providerId, currencyHint, unitOverride));
                overallTotals[range].tokens += totals.tokens;
                overallTotals[range].costUsd += totals.costUsd;
                overallTotals[range].costCny += totals.costCny;
                overallTotals[range].creditsSpent += totals.creditsSpent;
                overallTotals[range].window5hUnits += totals.window5hUnits;
            }
            byProvider[providerId] = providerSummary;
        }
        const overall = {};
        for (const range of exports.HUD_METRIC_RANGES) {
            overall[range] = buildSummary(overallTotals[range], formatOverallSpendLabel(overallTotals[range]));
        }
        const value = { overall, byProvider };
        const nextCache = cached ?? {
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
        if (!cached || !recordMapMatches(opts.currencyByProvider, cached.currencyKeys, cached.currencyVals)) {
            readRecordMap(opts.currencyByProvider, nextCache.currencyKeys, nextCache.currencyVals);
        }
        if (!cached || !recordMapMatches(opts.unitByProvider, cached.unitKeys, cached.unitVals)) {
            readRecordMap(opts.unitByProvider, nextCache.unitKeys, nextCache.unitVals);
        }
        this.windowStatsCache = nextCache;
        return value;
    }
    query(providerId, range, now = Date.now()) {
        const providerIds = providerId === 'all' ? Object.keys(this.data.providers) : [providerId];
        const series = {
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
        const mergeBucket = (target, source) => {
            if (!source)
                return;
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
        const collect = () => {
            const merged = new Map();
            for (const id of providerIds) {
                const buckets = this.data.providers[id];
                if (!buckets)
                    continue;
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
        const orderedKeys = [];
        if (range === 'hour') {
            const start = hourStart(now) - 23 * HOUR_MS;
            for (let i = 0; i < 24; i += 1)
                orderedKeys.push(hourKey(start + i * HOUR_MS));
        }
        else if (range === 'week') {
            const start = shanghaiDayStart(now) - 6 * DAY_MS;
            for (let i = 0; i < 7; i += 1)
                orderedKeys.push(dayKey(start + i * DAY_MS));
        }
        else if (range === 'month') {
            const start = shanghaiDayStart(now) - 29 * DAY_MS;
            for (let i = 0; i < 30; i += 1)
                orderedKeys.push(dayKey(start + i * DAY_MS));
        }
        else {
            const start = addMonths(monthStart(now), -11);
            for (let i = 0; i < 12; i += 1)
                orderedKeys.push(monthKey(addMonths(start, i)));
        }
        const seen = new Set();
        for (const key of orderedKeys) {
            if (seen.has(key))
                continue;
            seen.add(key);
            const raw = merged.get(key);
            const bucket = toBucket(key, label(Date.parse(range === 'hour' ? `${key}:00:00Z` : range === 'year' ? `${key}-01T00:00:00Z` : `${key}T00:00:00Z`)), raw);
            series.buckets.push(bucket);
        }
        // Include any out-of-window keys that still exist (defensive; pruning keeps these rare).
        for (const key of keys) {
            if (seen.has(key))
                continue;
            seen.add(key);
            const raw = merged.get(key);
            const bucket = toBucket(key, label(Date.parse(range === 'hour' ? `${key}:00:00Z` : range === 'year' ? `${key}-01T00:00:00Z` : `${key}T00:00:00Z`)), raw);
            series.buckets.push(bucket);
        }
        for (const bucket of series.buckets) {
            series.totalTokens += bucket.totalTokens;
            series.totalRequests += bucket.requests;
            if (bucket.inputCacheHit > 0 || bucket.inputCacheMiss > 0) {
                // hasCacheData is only true when real cache fields were recorded; we
                // infer from the presence of any cache-hit data.
                if (bucket.inputCacheHit > 0)
                    series.hasCacheData = true;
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
        if (speedCount > 0)
            series.avgSpeed = speedSum / speedCount;
        return series;
    }
}
exports.HubAnalyticsStore = HubAnalyticsStore;
//# sourceMappingURL=analytics.js.map