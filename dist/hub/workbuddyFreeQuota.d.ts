export type FreeQuotaMode = 'server_exact' | 'learned_estimate' | 'uncalibrated';
export type FreeQuotaUnit = 'billable_tokens' | 'total_tokens' | 'input_tokens' | 'cache_read_tokens' | 'output_tokens' | 'requests' | 'percent';
export declare const FREE_QUOTA_COUNTER_UNITS: readonly FreeQuotaUnit[];
export declare const FREE_QUOTA_UNITS: readonly FreeQuotaUnit[];
export type FreeQuotaExhaustedReason = 'hard_limit_error' | 'credit_fallback_detected' | 'server_zero_remaining';
export type FreeQuotaSignal = 'zero_cost_run' | 'hard_limit_error' | 'credit_fallback_detected' | 'multiplier_drift';
export type FreeQuotaAlertCode = 'free_quota_near_limit' | 'free_quota_exhausted_fallback' | 'free_quota_multiplier_drift' | 'free_quota_hard_limit';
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
export type SanitizedFieldType = 'object' | 'array' | 'number' | 'string' | 'boolean' | 'null' | 'unknown';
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
export type ServerFreeQuotaSource = 'catalog' | 'local_cache' | 'stream_json' | 'error_text' | 'manual';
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
export declare const FREE_QUOTA_SOFT_WARN_RATIO = 0.85;
export declare const FREE_QUOTA_SAMPLE_RING_SIZE = 14;
export declare const FREE_QUOTA_MIN_CV_SAMPLES = 3;
export declare function nextShanghaiMidnightIso(nowMs?: number, tz?: string): string;
export declare function normalizeFreeQuotaUnit(raw: unknown): FreeQuotaUnit | undefined;
export declare function quotaCounterValue(quota: Pick<FreeModelDailyQuota, 'usedBillableTokens' | 'usedTotalTokens' | 'usedInputTokens' | 'usedCacheReadTokens' | 'usedOutputTokens' | 'usedRequests'>, unit: FreeQuotaUnit): number;
export declare function median(values: number[]): number;
/**
 * Primary unit = lowest CV across >= 3 positive samples, else `billable_tokens`.
 */
export declare function selectPrimaryUnit(samples: FreeModelCapSample[]): FreeQuotaUnit;
export declare function computeLearnedCap(samples: FreeModelCapSample[], unit: FreeQuotaUnit, updatedAt: string): FreeQuotaCap | undefined;
export declare function effectiveCapForQuota(quota: FreeModelDailyQuota): {
    value: number;
    unit: FreeQuotaUnit;
    source: 'manual' | 'learned';
} | undefined;
export declare function computeQuotaUsageRatio(quota: FreeModelDailyQuota): number | undefined;
/**
 * Walk a value and collect field paths + value types only. Values are never
 * stored; keys that look like auth tokens / cookies / secrets are redacted and
 * never traversed.
 */
export declare function collectSanitizedFieldEntries(value: unknown, source?: string, maxEntries?: number): SanitizedFieldEntry[];
export declare function buildSanitizedFieldTree(entries: SanitizedFieldEntry[]): SanitizedFieldNode[];
export declare function extractServerFreeQuotaFromText(text: string, options?: ExtractServerFreeQuotaOptions): ServerFreeQuotaExtraction | undefined;
export declare function collectServerFreeQuotaExtractions(input: unknown, options?: ExtractServerFreeQuotaOptions): ServerFreeQuotaExtraction[];
export declare function extractServerFreeQuota(input: unknown, options?: ExtractServerFreeQuotaOptions): ServerFreeQuotaExtraction | undefined;
export declare function syncDerivedFields(quota: FreeModelDailyQuota, nowMs: number): void;
export declare function cloneFreeModelDailyQuota(quota: FreeModelDailyQuota): FreeModelDailyQuota;
export declare function cloneFreeQuotasMap(map: Record<string, FreeModelDailyQuota> | undefined): Record<string, FreeModelDailyQuota>;
export declare function sanitizeFreeModelDailyQuota(raw: unknown, nowMs?: number, fallbackModelId?: string, tz?: string): FreeModelDailyQuota | undefined;
export declare function sanitizeFreeQuotasMap(raw: unknown, nowMs?: number, tz?: string): Record<string, FreeModelDailyQuota>;
export declare class WorkbuddyFreeQuotaEngine {
    private readonly options;
    private quotas;
    private resetTimezone;
    private readonly fieldMap;
    private readonly fieldSources;
    private fieldUpdatedAt?;
    constructor(options?: WorkbuddyFreeQuotaEngineOptions);
    getResetTimezone(): string;
    setResetTimezone(tz?: string | null, nowMsArg?: number): string;
    private nowMs;
    private persist;
    private emitAlert;
    private makeAlert;
    private createEmptyQuota;
    private applyUsageCounters;
    private recordSampleOnceToday;
    private recomputeQuota;
    private resetDailyFields;
    private rolloverIfNeeded;
    getAll(nowMsArg?: number): Record<string, FreeModelDailyQuota>;
    get(modelId: string, nowMsArg?: number): FreeModelDailyQuota | undefined;
    isExhausted(modelId: string, nowMsArg?: number): boolean;
    recordRun(modelId: string, input: FreeQuotaRunInput, nowMsArg?: number): FreeQuotaRunResult | undefined;
    private applyExtractionFields;
    private applyServerExtractionInternal;
    applyServerExtraction(modelId: string, extraction: ServerFreeQuotaExtraction, nowMsArg?: number): FreeModelDailyQuota | undefined;
    private recordTextFieldEntries;
    recordHardLimitError(modelId: string, input: unknown, options?: FreeQuotaHardLimitOptions): FreeQuotaRunResult | undefined;
    recordServerFrame(frame: unknown, options?: {
        modelId?: string;
        fallbackModelId?: string;
        nowMs?: number;
        source?: ServerFreeQuotaSource;
    }): ServerFreeQuotaExtraction | undefined;
    scanSnapshotForServerQuota(snapshot: unknown, options?: {
        source?: ServerFreeQuotaSource;
        nowMs?: number;
    }): ServerFreeQuotaExtraction[];
    setManualOverride(modelId: string, unit: FreeQuotaUnit | string, value: number, nowMsArg?: number): FreeModelDailyQuota;
    clearManualOverride(modelId: string, nowMsArg?: number): FreeModelDailyQuota | undefined;
    resetDay(modelId?: string, nowMsArg?: number, tz?: string): Record<string, FreeModelDailyQuota>;
    getActiveAlerts(nowMsArg?: number): FreeQuotaAlert[];
    recordFieldTree(source: string, value: unknown): void;
    recordSanitizedFieldEntries(source: string, entries: SanitizedFieldEntry[]): void;
    private mergeFieldEntries;
    getFieldInspection(): FreeQuotaFieldInspection;
}
//# sourceMappingURL=workbuddyFreeQuota.d.ts.map