import type { WorkbuddyFreeQuota } from './types';
import { type WorkbuddySourceId } from './workbuddyProfiles';
import type { FreeModelDailyQuota, FreeQuotaMode } from './workbuddyFreeQuota';
export type { WorkbuddyFreeQuota, WorkbuddyFreeQuotaSource } from './types';
export type WorkbuddyBadge = 'free_now' | 'pro_only' | 'beta' | 'new' | null;
export interface WorkbuddyModelMeta {
    id: string;
    label: string;
    multiplier: number;
    badge?: WorkbuddyBadge;
    iconKey?: string;
    source: 'preset' | 'local_cache' | 'cli' | 'custom';
    fetchedAt?: string;
    driftDetected?: boolean;
    driftReason?: string;
    enabled?: boolean;
}
export interface WorkbuddyModelOverride {
    label?: string;
    multiplier?: number;
    badge?: WorkbuddyBadge;
    iconKey?: string;
    custom?: boolean;
    enabled?: boolean;
    driftDetected?: boolean;
    driftReason?: string;
}
export interface WorkbuddyModelsStore {
    version: 2;
    selectedModelId: string;
    lastSyncedAt?: string;
    syncSource: 'preset' | 'local_cache' | 'cli';
    baseModels: WorkbuddyModelMeta[];
    overrides: Record<string, WorkbuddyModelOverride>;
}
export interface MergedWorkbuddyModel extends WorkbuddyModelMeta {
    staleFreeBadge?: boolean;
    isCustom?: boolean;
    overridden?: boolean;
    /** Merged from the dual-mode free-quota engine for routing stoploss + HUD. */
    exhaustedToday?: boolean;
    resetAt?: string;
    nearLimitWarned?: boolean;
    freeQuotaMode?: FreeQuotaMode;
    freeQuota?: FreeModelDailyQuota;
}
export interface WorkbuddyModelsSnapshot {
    selectedModelId: string;
    lastSyncedAt?: string;
    syncSource: 'preset' | 'local_cache' | 'cli';
    models: MergedWorkbuddyModel[];
    freeQuota?: WorkbuddyFreeQuota;
    freeQuotas?: Record<string, FreeModelDailyQuota>;
}
export interface WorkbuddyModelsProbeResult {
    models: WorkbuddyModelMeta[];
    source: 'preset' | 'local_cache' | 'cli';
    fetchedAt?: string;
    freeQuota?: WorkbuddyFreeQuota;
    /** Raw catalog/local-cache JSON snapshot for passive Mode A field scanning. */
    rawSnapshot?: unknown;
}
export interface WorkbuddyModelsManagerOptions {
    /** Live free-quota map provider (from the WorkBuddy quota engine). */
    getFreeQuotas?: (nowMs?: number) => Record<string, FreeModelDailyQuota>;
    /** Passive catalog/local-cache snapshot sink for Mode A server-field scanning. */
    onCatalogServerQuota?: (snapshot: unknown, nowMs: number) => void;
    /** Per-source WorkBuddy selector (enables `workbuddy-cn-models.json` / `workbuddy-intl-models.json`). */
    sourceId?: WorkbuddySourceId | string;
    /** Source timezone for reset metadata (defaults: CN Asia/Shanghai, INTL UTC). */
    resetTimezone?: string;
    timezone?: string;
    /** Explicit copied snapshot directory (bypasses automatic profile snapshot refresh). */
    snapshotDir?: string;
    /** Isolated profile directory (read-only fallback when no snapshot/hub source is used). */
    profileDir?: string;
}
export type WorkbuddyModelsProbeFn = () => Promise<WorkbuddyModelsProbeResult | null> | WorkbuddyModelsProbeResult | null;
export interface MultiplierDriftResult {
    drifted: boolean;
    modelId: string;
    creditsSpent: number;
    reason?: string;
}
export interface FreeQuotaProbeOptions {
    homeDir?: string;
    env?: NodeJS.ProcessEnv;
    appDataDir?: string;
    localAppDataDir?: string;
    /** Parse only from a copied profile snapshot directory (never official profile dirs). */
    snapshotDir?: string;
    /** Isolated profile directory (read-only fallback). */
    profileDir?: string;
}
/**
 * Read-only local cache probe for WorkBuddy free-model quota.
 * Scans `~/.codebuddy/*`, `%APPDATA%/WorkBuddy AI/*` and
 * `%LOCALAPPDATA%/CodeBuddyExtension/*` into buffer copies only. Never fabricates
 * `0`: returns `remainingPercent: null, source: 'unavailable'` when absent.
 */
export declare function probeWorkbuddyFreeQuotaSnapshot(options?: FreeQuotaProbeOptions): unknown | undefined;
export declare function probeWorkbuddyFreeQuota(options?: FreeQuotaProbeOptions): WorkbuddyFreeQuota;
/**
 * Extract WorkBuddy free-model quota fields from a single `stream-json` frame.
 * Read-only: scans the frame value for `freeQuota*` / `free_quota_*` keys.
 */
export declare function extractFreeQuotaFromStreamFrame(frame: unknown): WorkbuddyFreeQuota | undefined;
/** Extract the latest WorkBuddy free-model quota from NDJSON stdout or parsed frames. */
export declare function extractFreeQuotaFromStreamJson(input: string | readonly unknown[]): WorkbuddyFreeQuota | undefined;
/**
 * 9-model baseline matching WorkBuddy CLI / official catalog.
 */
export declare const DEFAULT_WORKBUDDY_MODELS: WorkbuddyModelMeta[];
/**
 * Translate a Hub logical/display WorkBuddy model ID into the CLI `--model` slug.
 * Valid CLI slugs are returned as-is; unknown values pass through unchanged.
 */
export declare function resolveWorkbuddyCliModelId(modelId: string | null | undefined, sourceId?: string | null): string;
/**
 * Merge `baseModels` with user `overrides`.
 * - `overrides[id]` always wins over `baseModels` (`badge: null` clears badge; `custom: true` adds user models).
 * - Sets `staleFreeBadge: true` when `badge === 'free_now'` and
 *   (`source === 'preset'` or `!fetchedAt` or `nowMs - Date.parse(fetchedAt) > 24h`).
 */
export declare function mergeModels(baseModels: WorkbuddyModelMeta[], overrides: Record<string, WorkbuddyModelOverride>, nowMs?: number): MergedWorkbuddyModel[];
export declare class WorkbuddyModelsManager {
    private readonly file;
    private readonly hubDir;
    private readonly now;
    private readonly freeQuotaProbe;
    private readonly options;
    private readonly sourceId?;
    private resetTimezone;
    private store;
    private freeQuota;
    constructor(hubDir: string, now?: () => number, freeQuotaProbe?: () => WorkbuddyFreeQuota, options?: WorkbuddyModelsManagerOptions);
    getSourceId(): WorkbuddySourceId | undefined;
    getResetTimezone(): string;
    setResetTimezone(tz?: string | null): string;
    private getSnapshotDir;
    private getProfileDirFallback;
    private probeFreeQuotaForScope;
    private probeFreeQuotaSnapshotForScope;
    private cacheProbeOptions;
    private safeProbeFreeQuota;
    private persist;
    getFreeQuotas(nowMs?: number): Record<string, FreeModelDailyQuota>;
    getSnapshot(nowMs?: number): WorkbuddyModelsSnapshot;
    getFreeQuota(): WorkbuddyFreeQuota;
    /**
     * Event-driven read-only sync. Updates `baseModels` + `lastSyncedAt` + `syncSource`
     * WITHOUT touching user `overrides`.
     */
    refresh(probeFn?: WorkbuddyModelsProbeFn): Promise<WorkbuddyModelsSnapshot>;
    selectModel(modelId: string): WorkbuddyModelsSnapshot;
    setOverride(modelId: string, patch: WorkbuddyModelOverride): WorkbuddyModelsSnapshot;
    resetOverride(modelIdOrAll?: string): WorkbuddyModelsSnapshot;
    /**
     * If a model expected to be free (`multiplier === 0` or `badge === 'free_now'`)
     * actually consumed credits (`creditsSpent > 0`), mark drift, strip `free_now`
     * routing eligibility, persist, and return `{ drifted: true, modelId, creditsSpent }`.
     */
    verifyMultiplierDrift(modelId: string, creditsSpent: number): MultiplierDriftResult;
}
//# sourceMappingURL=workbuddyModels.d.ts.map