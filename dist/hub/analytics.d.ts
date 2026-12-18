import type { AnalyticsRange, AnalyticsSeries, HudMetricRange, HubWindowStats } from './types';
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
export declare const DEEPSEEK_CNY_PER_M_CACHE_HIT = 0.2;
export declare const DEEPSEEK_CNY_PER_M_CACHE_MISS = 2;
export declare const DEEPSEEK_CNY_PER_M_OUTPUT = 3;
/**
 * Estimate DeepSeek spend in CNY from token counts using official CNY rates:
 * cache hit ¥0.2 / 1M, cache miss ¥2.0 / 1M, output ¥3.0 / 1M.
 */
export declare function estimateDeepseekCostCny(input: DeepseekCostInput): number;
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
/** Approximate USD -> CNY conversion used for CNY-denominated spend estimates. */
export declare const USD_TO_CNY = 7.2;
export declare const HUD_METRIC_RANGES: readonly HudMetricRange[];
/** Asia/Shanghai (UTC+8) calendar date key `YYYY-MM-DD`. */
export declare function shanghaiDayKey(timestamp: number): string;
/** Resolve the preferred spend display unit for a provider (Contract UI v3.4 §2.1). */
export declare function resolveProviderSpendUnit(providerId: string, currencyHint?: string): ProviderSpendUnit;
export declare function formatProviderSpendLabel(values: SpendValues, providerId: string, currencyHint?: string, unitOverride?: ProviderSpendUnit): string;
export declare function formatOverallSpendLabel(values: SpendValues): string;
export declare class HubAnalyticsStore {
    private data;
    private readonly filename;
    private recordVersion;
    private dailyStatsCache?;
    private windowStatsCache?;
    constructor(hubDir: string);
    private load;
    private persist;
    private providerBuckets;
    private prune;
    record(entry: AnalyticsRecordEntry): void;
    /** Per-provider today (Asia/Shanghai day) totals and cache hit rate for providerStats projection. */
    getProviderDailyStats(nowMs?: number): Record<string, {
        todayTokens: number;
        cacheHitRate?: number;
    }>;
    getTodayTokens(providerId: string, nowMs?: number): number;
    /**
     * Multi-range cumulative stats (`today` | `yesterday` | `7d` | `30d`) in
     * Asia/Shanghai calendar dates, with per-provider and overall spend labels
     * (Contract UI v3.4 §2.1).
     */
    getWindowStats(nowMs?: number, options?: WindowStatsOptions | Record<string, string>): HubWindowStats;
    query(providerId: string | 'all', range: AnalyticsRange, now?: number): AnalyticsSeries;
}
//# sourceMappingURL=analytics.d.ts.map