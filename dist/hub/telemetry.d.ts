/**
 * Unified subagent telemetry: live activity tracking, anomaly detection,
 * abort/recover, and snapshot projection (Contract v2 §3).
 */
import type { ProviderStats, SubagentActivity, SubagentCheckpoint } from './types';
export interface SubagentTelemetryOptions {
    now?: () => number;
    hangingThresholdMs?: number;
    rpmThreshold?: number;
    onUpdate?: () => void;
    onAbort?: (id: string) => boolean | void;
    onRecover?: (activity: SubagentActivity) => void;
}
export interface BeginActivityInput {
    id: string;
    source: SubagentActivity['source'];
    providerId: string;
    modelId: string;
    contextUsagePct?: number;
    checkpoint?: SubagentCheckpoint;
}
export interface UpdateActivityDelta {
    inputTokens?: number;
    outputTokens?: number;
    cacheHitTokens?: number;
    cacheMissTokens?: number;
    totalTokens?: number;
    tokensPerSec?: number;
    contextUsagePct?: number;
    status?: 'running' | 'waiting';
    toolFailure?: boolean;
    retryIncrement?: number;
    awaitingApproval?: boolean;
}
export interface ProviderErrorInput {
    status?: number;
    code?: string;
    message: string;
    fatal?: boolean;
    circuitBroken?: boolean;
}
export interface EndActivityOutcome {
    status: 'completed' | 'failed' | 'aborted';
    inputTokens?: number;
    outputTokens?: number;
    cacheHitTokens?: number;
    cacheMissTokens?: number;
    totalTokens?: number;
    tokensPerSec?: number;
    errorMessage?: string;
}
export interface TelemetrySnapshot {
    activeSubagents: SubagentActivity[];
    errorAgentCount: number;
    tokensPerSec: number;
    providerStats?: Record<string, ProviderTelemetryStats>;
    lastSessionTopBurn?: {
        providerId: string;
        modelId: string;
        totalTokens: number;
        endedAt: number;
    };
}
export interface ProviderTelemetryStats {
    runTokens: number;
    tokensPerSec: number;
    cacheHitRate?: number;
    activeCount: number;
}
export interface ProviderDailyStatsLike {
    todayTokens: number;
    cacheHitRate?: number;
}
/**
 * Fixed-capacity FIFO ring buffer backed by two Float64Arrays (timestamps +
 * values). Pushing after capacity overwrites the oldest sample; pruning
 * advances the head cursor. Constant memory for 1 min vs 10 h of samples.
 */
export declare class TimeValueRingBuffer {
    readonly capacity: number;
    private readonly times;
    private readonly values;
    private head;
    private size;
    constructor(capacity: number);
    get count(): number;
    clear(): void;
    /** Append a sample; overwrites the oldest entry once at capacity. */
    push(at: number, value: number): void;
    /** Drop samples with timestamp <= cutoff (chronological FIFO order). */
    prune(cutoff: number): void;
    timeAt(index: number): number;
    valueAt(index: number): number;
    sumValues(): number;
}
/**
 * Streaming dual-lane FNV-1a hasher for change detection without
 * `JSON.stringify` / content copies. Deterministic for primitive/array/plain
 * object trees; skips object keys whose values are `undefined`/functions/
 * symbols (matching JSON omission semantics).
 */
export declare class SnapshotFingerprint {
    private h1;
    private h2;
    private readonly numBuf;
    private readonly numWords;
    reset(): void;
    get first(): number;
    get second(): number;
    private mixByte;
    private mixTag;
    private mixUint32;
    writeNumber(value: number): void;
    writeString(value: string): void;
    writeValue(value: unknown, depth?: number): void;
    /** Hash an object's own enumerable content, optionally skipping one top-level key. */
    writeObjectExcludingKey(value: object, excludeKey?: string): void;
    /** Convenience digest string for tests/debug only (allocates one short string). */
    digest(value: object, excludeKey?: string): string;
}
export declare function buildProviderStats(telemetryStats: Record<string, ProviderTelemetryStats> | undefined, dailyStats: Record<string, ProviderDailyStatsLike> | undefined, extraProviderIds?: Iterable<string>): Record<string, ProviderStats>;
/**
 * DeepSeek-only fallback: merge legacy proxy-monitor session/today counters into
 * `providerStats.deepseek` without sharing `deepseekStats` across other providers.
 */
export declare function applyDeepseekStatsFallback(providerStats: Record<string, ProviderStats>, deepseekStats: unknown): Record<string, ProviderStats>;
export declare class SubagentTelemetry {
    private readonly now;
    private readonly hangingThresholdMs;
    private readonly rpmThreshold;
    private readonly onUpdate?;
    private readonly onAbort?;
    private readonly onRecover?;
    private readonly activities;
    /** Sliding-window request timestamps keyed by `providerId:modelId` (fixed ring). */
    private readonly requestWindows;
    /** Sliding-window token deltas for aggregate consumption speed (fixed ring). */
    private readonly tokenSpeedSamples;
    private lastSessionTopBurn?;
    /** Per-provider run totals, cache counters, and sliding speed samples. */
    private readonly providerAccumulators;
    /** Reused scratch arrays for getSnapshot() (no per-call Array.from/filter/Set). */
    private readonly scratchActive;
    private readonly scratchCompleted;
    private readonly scratchRecent;
    private readonly scratchSorted;
    constructor(options?: SubagentTelemetryOptions);
    private notify;
    private windowKey;
    private trackRequest;
    private recordTokenSample;
    private providerAccumulator;
    private pushProviderSpeedSample;
    private syncProviderActivity;
    private setAnomaly;
    beginActivity(input: BeginActivityInput): SubagentActivity;
    updateActivity(id: string, delta: UpdateActivityDelta): SubagentActivity | undefined;
    recordProviderError(id: string, error: ProviderErrorInput): SubagentActivity | undefined;
    endActivity(id: string, outcome: EndActivityOutcome): SubagentActivity | undefined;
    checkHanging(now?: number): boolean;
    abortActivity(id: string): {
        ok: boolean;
        status?: string;
    };
    recoverActivity(id: string): {
        ok: boolean;
        checkpoint?: SubagentCheckpoint;
        status?: string;
    };
    getSnapshot(now?: number): TelemetrySnapshot;
}
//# sourceMappingURL=telemetry.d.ts.map