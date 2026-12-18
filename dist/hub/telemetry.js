"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.SubagentTelemetry = exports.SnapshotFingerprint = exports.TimeValueRingBuffer = void 0;
exports.buildProviderStats = buildProviderStats;
exports.applyDeepseekStatsFallback = applyDeepseekStatsFallback;
function roundCacheRate(rate) {
    return Math.round(Math.min(1, Math.max(0, rate)) * 10000) / 10000;
}
/**
 * Fixed-capacity FIFO ring buffer backed by two Float64Arrays (timestamps +
 * values). Pushing after capacity overwrites the oldest sample; pruning
 * advances the head cursor. Constant memory for 1 min vs 10 h of samples.
 */
class TimeValueRingBuffer {
    constructor(capacity) {
        this.head = 0;
        this.size = 0;
        const cap = Number.isFinite(capacity) && capacity > 0 ? Math.floor(capacity) : 1;
        this.capacity = cap;
        this.times = new Float64Array(cap);
        this.values = new Float64Array(cap);
    }
    get count() {
        return this.size;
    }
    clear() {
        this.head = 0;
        this.size = 0;
    }
    /** Append a sample; overwrites the oldest entry once at capacity. */
    push(at, value) {
        const cap = this.capacity;
        let idx;
        if (this.size < cap) {
            idx = (this.head + this.size) % cap;
            this.size += 1;
        }
        else {
            idx = this.head;
            this.head = (this.head + 1) % cap;
        }
        this.times[idx] = at;
        this.values[idx] = value;
    }
    /** Drop samples with timestamp <= cutoff (chronological FIFO order). */
    prune(cutoff) {
        const cap = this.capacity;
        while (this.size > 0 && this.times[this.head] <= cutoff) {
            this.head = (this.head + 1) % cap;
            this.size -= 1;
        }
    }
    timeAt(index) {
        return this.times[(this.head + index) % this.capacity];
    }
    valueAt(index) {
        return this.values[(this.head + index) % this.capacity];
    }
    sumValues() {
        const cap = this.capacity;
        let sum = 0;
        for (let i = 0; i < this.size; i += 1)
            sum += this.values[(this.head + i) % cap];
        return sum;
    }
}
exports.TimeValueRingBuffer = TimeValueRingBuffer;
const FNV_OFFSET_1 = 0x811c9dc5;
const FNV_PRIME_1 = 0x01000193;
const FNV_OFFSET_2 = 0x9e3779b9;
const FNV_PRIME_2 = 0x85ebca6b;
const HASH_TAG_NULL = 0x00;
const HASH_TAG_FALSE = 0x01;
const HASH_TAG_TRUE = 0x02;
const HASH_TAG_NUMBER = 0x03;
const HASH_TAG_STRING = 0x04;
const HASH_TAG_ARRAY_OPEN = 0x05;
const HASH_TAG_ARRAY_CLOSE = 0x06;
const HASH_TAG_OBJECT_OPEN = 0x07;
const HASH_TAG_OBJECT_CLOSE = 0x08;
const HASH_TAG_OPAQUE = 0x09;
/**
 * Streaming dual-lane FNV-1a hasher for change detection without
 * `JSON.stringify` / content copies. Deterministic for primitive/array/plain
 * object trees; skips object keys whose values are `undefined`/functions/
 * symbols (matching JSON omission semantics).
 */
class SnapshotFingerprint {
    constructor() {
        this.h1 = FNV_OFFSET_1;
        this.h2 = FNV_OFFSET_2;
        this.numBuf = new Float64Array(1);
        this.numWords = new Uint32Array(this.numBuf.buffer);
    }
    reset() {
        this.h1 = FNV_OFFSET_1;
        this.h2 = FNV_OFFSET_2;
    }
    get first() {
        return this.h1 >>> 0;
    }
    get second() {
        return this.h2 >>> 0;
    }
    mixByte(byte) {
        this.h1 = Math.imul(this.h1 ^ (byte & 0xff), FNV_PRIME_1) >>> 0;
        this.h2 = Math.imul(this.h2 ^ (byte & 0xff), FNV_PRIME_2) >>> 0;
    }
    mixTag(tag) {
        this.mixByte(tag);
    }
    mixUint32(value) {
        const v = value >>> 0;
        this.mixByte(v & 0xff);
        this.mixByte((v >>> 8) & 0xff);
        this.mixByte((v >>> 16) & 0xff);
        this.mixByte((v >>> 24) & 0xff);
    }
    writeNumber(value) {
        if (!Number.isFinite(value)) {
            this.mixTag(HASH_TAG_NULL);
            return;
        }
        this.mixTag(HASH_TAG_NUMBER);
        this.numBuf[0] = value === 0 ? 0 : value;
        this.mixUint32(this.numWords[0]);
        this.mixUint32(this.numWords[1]);
    }
    writeString(value) {
        this.mixTag(HASH_TAG_STRING);
        this.mixUint32(value.length);
        let h1 = this.h1;
        let h2 = this.h2;
        for (let i = 0; i < value.length; i += 1) {
            const code = value.charCodeAt(i);
            h1 = Math.imul(h1 ^ code, FNV_PRIME_1) >>> 0;
            h2 = Math.imul(h2 ^ code, FNV_PRIME_2) >>> 0;
        }
        this.h1 = h1;
        this.h2 = h2;
    }
    writeValue(value, depth = 0) {
        if (value === null || value === undefined) {
            this.mixTag(HASH_TAG_NULL);
            return;
        }
        const type = typeof value;
        if (type === 'boolean') {
            this.mixTag(value ? HASH_TAG_TRUE : HASH_TAG_FALSE);
            return;
        }
        if (type === 'number') {
            this.writeNumber(value);
            return;
        }
        if (type === 'string') {
            this.writeString(value);
            return;
        }
        if (type === 'bigint') {
            this.writeString(value.toString());
            return;
        }
        if (depth > 64) {
            this.mixTag(HASH_TAG_OPAQUE);
            return;
        }
        if (Array.isArray(value)) {
            this.mixTag(HASH_TAG_ARRAY_OPEN);
            this.mixUint32(value.length);
            for (let i = 0; i < value.length; i += 1) {
                const item = value[i];
                if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
                    this.mixTag(HASH_TAG_NULL);
                }
                else {
                    this.writeValue(item, depth + 1);
                }
            }
            this.mixTag(HASH_TAG_ARRAY_CLOSE);
            return;
        }
        if (type === 'object') {
            this.mixTag(HASH_TAG_OBJECT_OPEN);
            const record = value;
            for (const key in record) {
                if (!Object.prototype.hasOwnProperty.call(record, key))
                    continue;
                const entry = record[key];
                if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol')
                    continue;
                this.writeString(key);
                this.writeValue(entry, depth + 1);
            }
            this.mixTag(HASH_TAG_OBJECT_CLOSE);
            return;
        }
        this.mixTag(HASH_TAG_OPAQUE);
    }
    /** Hash an object's own enumerable content, optionally skipping one top-level key. */
    writeObjectExcludingKey(value, excludeKey) {
        this.reset();
        this.mixTag(HASH_TAG_OBJECT_OPEN);
        const record = value;
        for (const key in record) {
            if (excludeKey !== undefined && key === excludeKey)
                continue;
            if (!Object.prototype.hasOwnProperty.call(record, key))
                continue;
            const entry = record[key];
            if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol')
                continue;
            this.writeString(key);
            this.writeValue(entry, 1);
        }
        this.mixTag(HASH_TAG_OBJECT_CLOSE);
    }
    /** Convenience digest string for tests/debug only (allocates one short string). */
    digest(value, excludeKey) {
        this.writeObjectExcludingKey(value, excludeKey);
        return `${this.first.toString(16)}:${this.second.toString(16)}`;
    }
}
exports.SnapshotFingerprint = SnapshotFingerprint;
function makeProviderStat(id, telemetryStats, dailyStats) {
    const tele = telemetryStats?.[id];
    const daily = dailyStats?.[id];
    const rawSpeed = tele && Number.isFinite(tele.tokensPerSec) ? Math.max(0, tele.tokensPerSec) : 0;
    const stat = {
        runTokens: Math.max(0, Math.round(tele?.runTokens ?? 0)),
        todayTokens: Math.max(0, Math.round(daily?.todayTokens ?? 0)),
        tokensPerSec: Math.round(rawSpeed * 10) / 10,
        activeCount: Math.max(0, Math.floor(tele?.activeCount ?? 0)),
    };
    const rate = tele?.cacheHitRate ?? daily?.cacheHitRate;
    if (typeof rate === 'number' && Number.isFinite(rate)) {
        stat.cacheHitRate = roundCacheRate(rate);
    }
    return stat;
}
function buildProviderStats(telemetryStats, dailyStats, extraProviderIds = []) {
    const out = {};
    if (telemetryStats) {
        for (const id in telemetryStats) {
            if (!Object.prototype.hasOwnProperty.call(telemetryStats, id))
                continue;
            if (Object.prototype.hasOwnProperty.call(out, id))
                continue;
            out[id] = makeProviderStat(id, telemetryStats, dailyStats);
        }
    }
    if (dailyStats) {
        for (const id in dailyStats) {
            if (!Object.prototype.hasOwnProperty.call(dailyStats, id))
                continue;
            if (Object.prototype.hasOwnProperty.call(out, id))
                continue;
            out[id] = makeProviderStat(id, telemetryStats, dailyStats);
        }
    }
    for (const id of extraProviderIds) {
        if (!id || Object.prototype.hasOwnProperty.call(out, id))
            continue;
        out[id] = makeProviderStat(id, telemetryStats, dailyStats);
    }
    return out;
}
/**
 * DeepSeek-only fallback: merge legacy proxy-monitor session/today counters into
 * `providerStats.deepseek` without sharing `deepseekStats` across other providers.
 */
function applyDeepseekStatsFallback(providerStats, deepseekStats) {
    if (!deepseekStats || typeof deepseekStats !== 'object')
        return providerStats;
    const ds = deepseekStats;
    const num = (value) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
    const sessionTokens = num(ds.session?.totalTokens);
    const todayTokens = num(ds.today?.totalTokens);
    const sessionHit = num(ds.session?.cacheHitTokens);
    const sessionMiss = num(ds.session?.cacheMissTokens);
    const todayHit = num(ds.today?.cacheHitTokens);
    const todayMiss = num(ds.today?.cacheMissTokens);
    if (!sessionTokens && !todayTokens && sessionHit + sessionMiss === 0 && todayHit + todayMiss === 0) {
        return providerStats;
    }
    const prev = providerStats.deepseek ?? {
        runTokens: 0,
        todayTokens: 0,
        tokensPerSec: 0,
        activeCount: 0,
    };
    const next = { ...prev };
    if (sessionTokens > next.runTokens)
        next.runTokens = Math.round(sessionTokens);
    if (todayTokens > next.todayTokens)
        next.todayTokens = Math.round(todayTokens);
    if (next.cacheHitRate === undefined) {
        const hit = sessionHit + sessionMiss > 0 ? sessionHit : todayHit;
        const miss = sessionHit + sessionMiss > 0 ? sessionMiss : todayMiss;
        if (hit + miss > 0)
            next.cacheHitRate = roundCacheRate(hit / (hit + miss));
    }
    return { ...providerStats, deepseek: next };
}
const DEFAULT_HANGING_MS = 30000;
/** Normal multi-turn agent traffic easily reaches 6 tool calls per 30s; only a
 *  genuine storm (>= 20 requests in the 30s window) should raise retry_storm. */
const DEFAULT_RPM_THRESHOLD = 20;
const RPM_WINDOW_MS = 30000;
const FLASH_MS = 10000;
const DISPLAY_MS = 10000;
const COMPLETED_RETENTION_MS = 60000;
const MAX_RECENT_COMPLETED = 12;
const TOKEN_SPEED_WINDOW_MS = 30000;
const TOKEN_SPEED_SAMPLE_CAPACITY = 1024;
const PROVIDER_SPEED_SAMPLE_CAPACITY = 512;
const REQUEST_WINDOW_CAPACITY = 64;
function cloneActivity(activity) {
    const out = {
        id: activity.id,
        source: activity.source,
        providerId: activity.providerId,
        modelId: activity.modelId,
        status: activity.status,
        startedAt: activity.startedAt,
        lastActivityAt: activity.lastActivityAt,
        inputTokens: activity.inputTokens,
        outputTokens: activity.outputTokens,
        cacheHitTokens: activity.cacheHitTokens,
        cacheMissTokens: activity.cacheMissTokens,
        totalTokens: activity.totalTokens,
        retryCount: activity.retryCount,
    };
    if (activity.endedAt !== undefined)
        out.endedAt = activity.endedAt;
    if (activity.tokensPerSec !== undefined)
        out.tokensPerSec = activity.tokensPerSec;
    if (activity.contextUsagePct !== undefined)
        out.contextUsagePct = activity.contextUsagePct;
    if (activity.anomaly)
        out.anomaly = { ...activity.anomaly };
    if (activity.checkpoint)
        out.checkpoint = { ...activity.checkpoint };
    return out;
}
class SubagentTelemetry {
    constructor(options = {}) {
        this.activities = new Map();
        /** Sliding-window request timestamps keyed by `providerId:modelId` (fixed ring). */
        this.requestWindows = new Map();
        /** Sliding-window token deltas for aggregate consumption speed (fixed ring). */
        this.tokenSpeedSamples = new TimeValueRingBuffer(TOKEN_SPEED_SAMPLE_CAPACITY);
        /** Per-provider run totals, cache counters, and sliding speed samples. */
        this.providerAccumulators = new Map();
        /** Reused scratch arrays for getSnapshot() (no per-call Array.from/filter/Set). */
        this.scratchActive = [];
        this.scratchCompleted = [];
        this.scratchRecent = [];
        this.scratchSorted = [];
        this.now = options.now ?? (() => Date.now());
        this.hangingThresholdMs =
            typeof options.hangingThresholdMs === 'number' && options.hangingThresholdMs > 0
                ? options.hangingThresholdMs
                : DEFAULT_HANGING_MS;
        this.rpmThreshold =
            typeof options.rpmThreshold === 'number' && options.rpmThreshold > 0
                ? options.rpmThreshold
                : DEFAULT_RPM_THRESHOLD;
        this.onUpdate = options.onUpdate;
        this.onAbort = options.onAbort;
        this.onRecover = options.onRecover;
    }
    notify() {
        try {
            this.onUpdate?.();
        }
        catch {
            /* listeners must not break telemetry */
        }
    }
    windowKey(providerId, modelId) {
        return `${providerId}:${modelId}`;
    }
    trackRequest(providerId, modelId, at) {
        const key = this.windowKey(providerId, modelId);
        let window = this.requestWindows.get(key);
        if (!window) {
            window = new TimeValueRingBuffer(REQUEST_WINDOW_CAPACITY);
            this.requestWindows.set(key, window);
        }
        window.prune(at - RPM_WINDOW_MS);
        window.push(at, 1);
        return window.count;
    }
    recordTokenSample(tokens, at) {
        if (!Number.isFinite(tokens) || tokens <= 0)
            return;
        this.tokenSpeedSamples.prune(at - TOKEN_SPEED_WINDOW_MS);
        this.tokenSpeedSamples.push(at, tokens);
    }
    providerAccumulator(providerId) {
        let acc = this.providerAccumulators.get(providerId);
        if (!acc) {
            acc = {
                runTokens: 0,
                cacheHitTokens: 0,
                cacheMissTokens: 0,
                speedSamples: new TimeValueRingBuffer(PROVIDER_SPEED_SAMPLE_CAPACITY),
                activeCount: 0,
                liveSpeed: 0,
            };
            this.providerAccumulators.set(providerId, acc);
        }
        return acc;
    }
    pushProviderSpeedSample(acc, tokens, at) {
        if (!Number.isFinite(tokens) || tokens <= 0)
            return;
        acc.speedSamples.prune(at - TOKEN_SPEED_WINDOW_MS);
        acc.speedSamples.push(at, tokens);
    }
    syncProviderActivity(activity, at) {
        const acc = this.providerAccumulator(activity.providerId);
        const tokensDelta = activity.totalTokens - activity.lastRunTokens;
        if (tokensDelta !== 0) {
            acc.runTokens = Math.max(0, acc.runTokens + tokensDelta);
            if (tokensDelta > 0)
                this.pushProviderSpeedSample(acc, tokensDelta, at);
            activity.lastRunTokens = activity.totalTokens;
        }
        const hitDelta = activity.cacheHitTokens - activity.lastRunCacheHit;
        if (hitDelta !== 0) {
            acc.cacheHitTokens = Math.max(0, acc.cacheHitTokens + hitDelta);
            activity.lastRunCacheHit = activity.cacheHitTokens;
        }
        const missDelta = activity.cacheMissTokens - activity.lastRunCacheMiss;
        if (missDelta !== 0) {
            acc.cacheMissTokens = Math.max(0, acc.cacheMissTokens + missDelta);
            activity.lastRunCacheMiss = activity.cacheMissTokens;
        }
    }
    setAnomaly(activity, anomaly) {
        activity.anomaly = anomaly;
    }
    beginActivity(input) {
        const at = this.now();
        const count = this.trackRequest(input.providerId, input.modelId, at);
        const activity = {
            id: input.id,
            source: input.source,
            providerId: input.providerId,
            modelId: input.modelId,
            status: 'running',
            startedAt: at,
            lastActivityAt: at,
            inputTokens: 0,
            outputTokens: 0,
            cacheHitTokens: 0,
            cacheMissTokens: 0,
            totalTokens: 0,
            retryCount: 0,
            ...(typeof input.contextUsagePct === 'number' ? { contextUsagePct: input.contextUsagePct } : {}),
            ...(input.checkpoint ? { checkpoint: { ...input.checkpoint } } : {}),
            consecutiveToolFailures: 0,
            hangingFlagged: false,
            lastRunTokens: 0,
            lastRunCacheHit: 0,
            lastRunCacheMiss: 0,
        };
        this.providerAccumulator(input.providerId);
        if (count >= this.rpmThreshold) {
            this.setAnomaly(activity, {
                kind: 'retry_storm',
                severity: 'urgent_loop',
                message: `Retry storm: ${count} requests in ${RPM_WINDOW_MS / 1000}s`,
                detectedAt: at,
            });
        }
        this.activities.set(activity.id, activity);
        this.notify();
        return cloneActivity(activity);
    }
    updateActivity(id, delta) {
        const activity = this.activities.get(id);
        if (!activity)
            return undefined;
        const at = this.now();
        const prevTotal = activity.totalTokens;
        if (typeof delta.inputTokens === 'number')
            activity.inputTokens += delta.inputTokens;
        if (typeof delta.outputTokens === 'number')
            activity.outputTokens += delta.outputTokens;
        if (typeof delta.cacheHitTokens === 'number')
            activity.cacheHitTokens += delta.cacheHitTokens;
        if (typeof delta.cacheMissTokens === 'number')
            activity.cacheMissTokens += delta.cacheMissTokens;
        if (typeof delta.totalTokens === 'number') {
            activity.totalTokens += delta.totalTokens;
        }
        else if (typeof delta.inputTokens === 'number' ||
            typeof delta.outputTokens === 'number' ||
            typeof delta.cacheHitTokens === 'number' ||
            typeof delta.cacheMissTokens === 'number') {
            activity.totalTokens =
                activity.inputTokens + activity.outputTokens + activity.cacheHitTokens + activity.cacheMissTokens;
        }
        if (typeof delta.contextUsagePct === 'number')
            activity.contextUsagePct = delta.contextUsagePct;
        if (delta.status)
            activity.status = delta.status;
        if (typeof delta.retryIncrement === 'number' && delta.retryIncrement > 0) {
            activity.retryCount += delta.retryIncrement;
        }
        activity.lastActivityAt = at;
        activity.hangingFlagged = false;
        const addedTokens = activity.totalTokens - prevTotal;
        if (addedTokens > 0)
            this.recordTokenSample(addedTokens, at);
        this.syncProviderActivity(activity, at);
        if (typeof delta.tokensPerSec === 'number' &&
            Number.isFinite(delta.tokensPerSec) &&
            delta.tokensPerSec >= 0) {
            activity.tokensPerSec = delta.tokensPerSec;
        }
        else {
            const elapsedMs = at - activity.startedAt;
            if (elapsedMs > 0) {
                const produced = activity.outputTokens > 0 ? activity.outputTokens : activity.totalTokens;
                if (produced > 0)
                    activity.tokensPerSec = produced / (elapsedMs / 1000);
            }
        }
        // Self-resolved anomalies: real progress disproves the flag, so stale
        // anomalies must never keep the capsule flashing red forever.
        const priorKind = activity.anomaly?.kind;
        if (priorKind === 'hanging' ||
            (priorKind === 'tool_loop' && delta.toolFailure === false) ||
            (priorKind === 'provider_rate_limit_429' && (delta.outputTokens ?? 0) > 0)) {
            activity.anomaly = undefined;
        }
        if (delta.toolFailure) {
            activity.consecutiveToolFailures += 1;
        }
        else if (delta.toolFailure === false) {
            // A successful tool call ends the retry/tool-loop episode.
            activity.consecutiveToolFailures = 0;
            activity.retryCount = 0;
        }
        if (activity.retryCount >= 2 || activity.consecutiveToolFailures >= 2) {
            this.setAnomaly(activity, {
                kind: 'tool_loop',
                severity: 'urgent_loop',
                message: activity.retryCount >= 2
                    ? `Tool loop: ${activity.retryCount} retries`
                    : `Tool loop: ${activity.consecutiveToolFailures} consecutive failures`,
                detectedAt: at,
            });
        }
        else if (delta.awaitingApproval) {
            this.setAnomaly(activity, {
                kind: 'awaiting_approval',
                severity: 'blocking',
                message: 'Awaiting approval',
                detectedAt: at,
            });
        }
        else if (typeof activity.contextUsagePct === 'number' && activity.contextUsagePct >= 0.8) {
            this.setAnomaly(activity, {
                kind: 'context_high',
                severity: 'context',
                message: `Context usage ${Math.round(activity.contextUsagePct * 100)}%`,
                detectedAt: at,
            });
        }
        this.notify();
        return cloneActivity(activity);
    }
    recordProviderError(id, error) {
        const activity = this.activities.get(id);
        if (!activity)
            return undefined;
        const at = this.now();
        activity.lastActivityAt = at;
        let anomaly;
        if (error.circuitBroken) {
            anomaly = {
                kind: 'circuit_broken',
                severity: 'fatal_transient',
                message: error.message || 'Circuit broken',
                detectedAt: at,
                displayUntil: at + DISPLAY_MS,
            };
        }
        else if (error.fatal) {
            anomaly = {
                kind: 'fatal',
                severity: 'fatal_transient',
                message: error.message || 'Fatal error',
                detectedAt: at,
                displayUntil: at + DISPLAY_MS,
            };
        }
        else if (error.status === 401) {
            anomaly = {
                kind: 'provider_auth_401',
                severity: 'blocking',
                message: error.message || 'Provider auth failed (401)',
                detectedAt: at,
            };
        }
        else if (error.status === 402) {
            anomaly = {
                kind: 'provider_billing_402',
                severity: 'blocking',
                message: error.message || 'Provider billing required (402)',
                detectedAt: at,
            };
        }
        else if (error.status === 429) {
            anomaly = {
                kind: 'provider_rate_limit_429',
                severity: 'blocking',
                message: error.message || 'Provider rate limited (429)',
                detectedAt: at,
            };
        }
        if (anomaly)
            this.setAnomaly(activity, anomaly);
        this.notify();
        return cloneActivity(activity);
    }
    endActivity(id, outcome) {
        const activity = this.activities.get(id);
        if (!activity)
            return undefined;
        const at = this.now();
        const prevTotal = activity.totalTokens;
        if (typeof outcome.inputTokens === 'number')
            activity.inputTokens = outcome.inputTokens;
        if (typeof outcome.outputTokens === 'number')
            activity.outputTokens = outcome.outputTokens;
        if (typeof outcome.cacheHitTokens === 'number')
            activity.cacheHitTokens = outcome.cacheHitTokens;
        if (typeof outcome.cacheMissTokens === 'number')
            activity.cacheMissTokens = outcome.cacheMissTokens;
        if (typeof outcome.totalTokens === 'number') {
            activity.totalTokens = outcome.totalTokens;
        }
        else {
            activity.totalTokens =
                activity.inputTokens + activity.outputTokens + activity.cacheHitTokens + activity.cacheMissTokens;
        }
        const addedTokens = activity.totalTokens - prevTotal;
        if (addedTokens > 0)
            this.recordTokenSample(addedTokens, at);
        this.syncProviderActivity(activity, at);
        activity.status = outcome.status;
        activity.endedAt = at;
        activity.lastActivityAt = at;
        if (typeof outcome.tokensPerSec === 'number' &&
            Number.isFinite(outcome.tokensPerSec) &&
            outcome.tokensPerSec >= 0) {
            activity.tokensPerSec = outcome.tokensPerSec;
        }
        // Finished tasks (completed/aborted) are self-resolved: their anomaly must
        // not keep flashing red or inflate errorAgentCount. A failed task keeps it.
        if (outcome.status === 'completed' || outcome.status === 'aborted') {
            activity.anomaly = undefined;
        }
        if (activity.totalTokens > 0 &&
            (!this.lastSessionTopBurn || activity.totalTokens > this.lastSessionTopBurn.totalTokens)) {
            this.lastSessionTopBurn = {
                providerId: activity.providerId,
                modelId: activity.modelId,
                totalTokens: activity.totalTokens,
                endedAt: at,
            };
        }
        this.notify();
        return cloneActivity(activity);
    }
    checkHanging(now) {
        const at = now ?? this.now();
        let changed = false;
        for (const activity of this.activities.values()) {
            if (activity.status !== 'running' && activity.status !== 'waiting')
                continue;
            if (activity.hangingFlagged)
                continue;
            if (activity.anomaly && activity.anomaly.kind === 'hanging')
                continue;
            if (at - activity.lastActivityAt < this.hangingThresholdMs)
                continue;
            this.setAnomaly(activity, {
                kind: 'hanging',
                severity: 'hanging',
                message: `No output for ${Math.round((at - activity.lastActivityAt) / 1000)}s`,
                detectedAt: at,
                flashUntil: at + FLASH_MS,
            });
            activity.hangingFlagged = true;
            changed = true;
        }
        if (changed)
            this.notify();
        return changed;
    }
    abortActivity(id) {
        const activity = this.activities.get(id);
        if (!activity)
            return { ok: false };
        const at = this.now();
        activity.status = 'aborted';
        activity.endedAt = at;
        activity.lastActivityAt = at;
        activity.anomaly = undefined;
        let aborted = true;
        try {
            const result = this.onAbort?.(id);
            if (result === false)
                aborted = false;
        }
        catch {
            aborted = false;
        }
        this.notify();
        return { ok: aborted, status: activity.status };
    }
    recoverActivity(id) {
        const activity = this.activities.get(id);
        if (!activity)
            return { ok: false };
        const at = this.now();
        if (activity.status === 'running' || activity.status === 'waiting') {
            try {
                this.onAbort?.(id);
            }
            catch {
                /* ignore abort errors during recovery */
            }
        }
        activity.anomaly = undefined;
        activity.retryCount = 0;
        activity.consecutiveToolFailures = 0;
        activity.hangingFlagged = false;
        activity.status = 'recovered';
        activity.endedAt = at;
        activity.lastActivityAt = at;
        const snapshot = cloneActivity(activity);
        try {
            this.onRecover?.(snapshot);
        }
        catch {
            /* recovery callback errors must not break telemetry */
        }
        this.notify();
        return {
            ok: true,
            ...(activity.checkpoint ? { checkpoint: { ...activity.checkpoint } } : {}),
            status: activity.status,
        };
    }
    getSnapshot(now) {
        const at = now ?? this.now();
        const active = this.scratchActive;
        const completed = this.scratchCompleted;
        active.length = 0;
        completed.length = 0;
        for (const activity of this.activities.values()) {
            if (activity.status === 'completed' || activity.status === 'failed' || activity.status === 'aborted') {
                completed.push(activity);
            }
            else {
                active.push(activity);
            }
        }
        const recent = this.scratchRecent;
        recent.length = 0;
        for (let i = 0; i < completed.length; i += 1) {
            const activity = completed[i];
            if (activity.endedAt === undefined || at - activity.endedAt <= COMPLETED_RETENTION_MS) {
                recent.push(activity);
            }
        }
        recent.sort((a, b) => (b.endedAt ?? b.lastActivityAt) - (a.endedAt ?? a.lastActivityAt));
        if (recent.length > MAX_RECENT_COMPLETED)
            recent.length = MAX_RECENT_COMPLETED;
        // Drop completed activities that are both old and beyond the retention cap
        // (linear scan over the <=12 retained entries avoids a Set allocation).
        if (completed.length > recent.length) {
            for (let i = 0; i < completed.length; i += 1) {
                const activity = completed[i];
                let keep = false;
                for (let j = 0; j < recent.length; j += 1) {
                    if (recent[j] === activity) {
                        keep = true;
                        break;
                    }
                }
                if (!keep)
                    this.activities.delete(activity.id);
            }
        }
        const sorted = this.scratchSorted;
        sorted.length = 0;
        for (let i = 0; i < active.length; i += 1)
            sorted.push(active[i]);
        for (let i = 0; i < recent.length; i += 1)
            sorted.push(recent[i]);
        sorted.sort((a, b) => b.startedAt - a.startedAt);
        const activeSubagents = new Array(sorted.length);
        for (let i = 0; i < sorted.length; i += 1)
            activeSubagents[i] = cloneActivity(sorted[i]);
        let errorAgentCount = 0;
        for (let i = 0; i < active.length; i += 1) {
            const anomaly = active[i].anomaly;
            if (!anomaly)
                continue;
            if (typeof anomaly.displayUntil === 'number' && at >= anomaly.displayUntil)
                continue;
            errorAgentCount += 1;
        }
        let liveSpeed = 0;
        for (let i = 0; i < active.length; i += 1) {
            const speed = active[i].tokensPerSec;
            if (typeof speed === 'number' && Number.isFinite(speed) && speed > 0)
                liveSpeed += speed;
        }
        const speedCutoff = at - TOKEN_SPEED_WINDOW_MS;
        this.tokenSpeedSamples.prune(speedCutoff);
        let tokensPerSec = liveSpeed;
        if (tokensPerSec <= 0 && this.tokenSpeedSamples.count > 0) {
            tokensPerSec = this.tokenSpeedSamples.sumValues() / (TOKEN_SPEED_WINDOW_MS / 1000);
        }
        for (const acc of this.providerAccumulators.values()) {
            acc.activeCount = 0;
            acc.liveSpeed = 0;
        }
        for (let i = 0; i < active.length; i += 1) {
            const activity = active[i];
            if (activity.status !== 'running' && activity.status !== 'waiting')
                continue;
            const acc = this.providerAccumulators.get(activity.providerId);
            if (!acc)
                continue;
            acc.activeCount += 1;
            const speed = activity.tokensPerSec;
            if (typeof speed === 'number' && Number.isFinite(speed) && speed > 0)
                acc.liveSpeed += speed;
        }
        const providerStats = {};
        for (const [providerId, acc] of this.providerAccumulators) {
            let providerSpeed = acc.liveSpeed;
            acc.speedSamples.prune(speedCutoff);
            if (providerSpeed <= 0 && acc.speedSamples.count > 0) {
                providerSpeed = acc.speedSamples.sumValues() / (TOKEN_SPEED_WINDOW_MS / 1000);
            }
            const stat = {
                runTokens: Math.max(0, Math.round(acc.runTokens)),
                tokensPerSec: Math.round(Math.max(0, providerSpeed) * 10) / 10,
                activeCount: acc.activeCount,
            };
            const cacheDenom = acc.cacheHitTokens + acc.cacheMissTokens;
            if (cacheDenom > 0) {
                stat.cacheHitRate = roundCacheRate(acc.cacheHitTokens / cacheDenom);
            }
            providerStats[providerId] = stat;
        }
        return {
            activeSubagents,
            errorAgentCount,
            tokensPerSec,
            providerStats,
            ...(this.lastSessionTopBurn ? { lastSessionTopBurn: { ...this.lastSessionTopBurn } } : {}),
        };
    }
}
exports.SubagentTelemetry = SubagentTelemetry;
//# sourceMappingURL=telemetry.js.map