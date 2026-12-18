import type { HubState, ProviderConfig, ProviderQuotaSnapshot } from '../types';
import type { WorkbuddyFreeQuota } from '../types';
import { type FetchLike } from './balanceApi';
import { type WorkbuddySourceId } from '../workbuddyProfiles';
import { WorkbuddyFreeQuotaEngine, type FreeModelDailyQuota, type FreeQuotaAlert, type FreeQuotaFieldInspection, type FreeQuotaHardLimitOptions, type FreeQuotaRunInput, type FreeQuotaRunResult, type FreeQuotaUnit, type SanitizedFieldEntry, type ServerFreeQuotaExtraction, type ServerFreeQuotaSource } from '../workbuddyFreeQuota';
import type { WorkbuddyJsonlSessionSummary } from './workbuddyJsonlLedger';
export type { WorkbuddyFreeQuota, WorkbuddyFreeQuotaSource } from '../types';
export interface WorkbuddyExpiringCredit {
    amount: number;
    daysLeft: number;
}
export type WorkbuddyCreditSource = 'jsonl_ledger' | 'jsonl_missing' | 'stream_json';
export interface WorkbuddyCreditsStoreData {
    version: 1;
    source: 'oauth_api' | 'cli_frame' | 'manual_reconcile' | 'jsonl_ledger' | 'unconfigured';
    remainingCredits?: number;
    spentTodayCredits: number;
    spentTodayOriginalCredits?: number;
    spentMonthCredits: number;
    dayKey: string;
    monthKey: string;
    expiringSoon: WorkbuddyExpiringCredit[];
    reconciledAt?: string;
    updatedAt?: string;
    note?: string;
    creditSource?: WorkbuddyCreditSource;
}
export interface RecordCliFrameCreditsMeta {
    remainingCredits?: number;
    expiringSoon?: WorkbuddyExpiringCredit[];
    freeQuota?: {
        remainingPercent?: number | null;
        used?: number;
        limit?: number;
    };
    freeQuotaPercent?: number | null;
    freeQuotaUsed?: number;
    freeQuotaLimit?: number;
}
export interface ReconcileManualInput {
    remainingCredits?: number;
    expiringSoon?: WorkbuddyExpiringCredit[];
    note?: string;
    freeQuotaPercent?: number | null;
}
export interface RefreshCreditsEndpointOptions {
    endpoint?: string;
    token?: string;
    lockFile?: string;
}
export interface RefreshCreditsEndpointResult {
    ok: boolean;
    data: WorkbuddyCreditsStoreData;
    error?: string;
}
export interface CreditPackage {
    id: string;
    label?: string;
    remaining: number;
    total?: number;
    expiresAt?: string;
    exhausted?: boolean;
}
export interface DailyTokenUsage {
    date: string;
    inputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    outputTokens: number;
    estimatedCreditsSpent: number;
}
export interface CheckinState {
    mode: 'client_link_only' | 'manual_link' | 'manual_api';
    localDismissedDate?: string;
    serverVerified?: boolean;
    lastAttemptAt?: string;
    blockedUntil?: string;
    lastError?: string;
    claimUrl?: string;
    endpoint?: string;
}
export interface CredentialHealthLedger {
    status: 'healthy' | 'paused' | 'unknown' | 'cli_missing';
    cliInstalled: boolean;
    cliVersion?: string;
    lastVerifiedAt?: string;
    pausedReason?: string;
    lastErrorCode?: string | number;
    consecutiveFailures: number;
}
export interface WorkbuddyActionAlert {
    code: string;
    severity: 'info' | 'warn' | 'error';
    message: string;
    action?: string;
    modelId?: string;
    /** Near-limit warnings render an amber todo dot only (no red anomaly glow). */
    amberOnly?: boolean;
}
export interface ModelCooldownEntry {
    untilMs: number;
    reason: string;
}
export interface LedgerSeenEntry {
    atMs: number;
    creditCents?: number;
    originalCents?: number;
}
export interface WorkbuddyStateStore {
    version: 2;
    packages: CreditPackage[];
    expiringSoonWindowHours: number;
    todayUsage: DailyTokenUsage;
    checkin: CheckinState;
    credentialHealth: CredentialHealthLedger;
    modelCooldowns: Record<string, ModelCooldownEntry>;
    freeQuotas: Record<string, FreeModelDailyQuota>;
    updatedAt?: string;
    freeQuota?: WorkbuddyFreeQuota;
    todayActualCreditsCents?: number;
    todayOriginalCreditsCents?: number;
    ledgerDayKey?: string;
    creditSource?: WorkbuddyCreditSource;
    ledgerSeen?: Record<string, LedgerSeenEntry>;
}
export interface WorkbuddyQuadState extends WorkbuddyStateStore {
    totalRemaining: number | null;
    expiringSoonCredits: number | null;
    billableTokens: number;
    cacheHitRate: number;
    actionAlerts: WorkbuddyActionAlert[];
    freeQuota?: WorkbuddyFreeQuota;
    freeQuotas: Record<string, FreeModelDailyQuota>;
    todayActualCredits?: number;
    todayOriginalCredits?: number;
    todayFreeSavedCredits?: number;
    creditSource?: WorkbuddyCreditSource;
    reconciledAt?: string | null;
}
export interface WorkbuddyJsonlLedgerApplyResult {
    found: boolean;
    appliedRecords: number;
    skippedRecords: number;
    actualCredits: number;
    originalCredits: number;
    freeSavedCredits: number;
    freeQuotasUpdated: string[];
    creditSource: 'jsonl_ledger' | 'jsonl_missing';
}
export interface RecordDailyUsageInput {
    inputTokens?: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
    outputTokens?: number;
    estimatedCreditsSpent?: number;
}
export interface ClaimViaApiOptions {
    endpoint?: string;
    token?: string;
}
export interface ClaimViaApiResult {
    ok: boolean;
    skipped?: boolean;
    claimedDate?: string;
    error?: string;
    status?: number;
}
export interface OAuthCreditsQuotaOptions {
    freeQuotaProbe?: () => WorkbuddyFreeQuota;
    onFreeQuotaAlert?: (alert: FreeQuotaAlert) => void;
    onMultiplierDrift?: (modelId: string, creditsUsed: number) => void;
    /** Per-source WorkBuddy selector (enables `workbuddy-cn-*` / `workbuddy-intl-*` files). */
    sourceId?: WorkbuddySourceId | string;
    /** Source reset timezone for free quota + daily counters (defaults: CN Asia/Shanghai, INTL UTC). */
    resetTimezone?: string;
    timezone?: string;
    /** Explicit copied profile snapshot directory for read-only free-quota probing. */
    snapshotDir?: string;
    /** Isolated profile directory (read-only fallback when probing without sourceId). */
    profileDir?: string;
}
/** Strip internal persisted bookkeeping that is not part of the public HUD snapshot. */
export declare function projectPublicWorkbuddyQuad<T extends object>(quad: T): T;
export declare class OAuthCreditsQuota {
    private readonly hubDir;
    private readonly file;
    private readonly stateFile;
    private readonly now;
    private readonly fetchImpl;
    private readonly freeQuotaProbe;
    readonly freeQuotaEngine: WorkbuddyFreeQuotaEngine;
    readonly sourceId?: WorkbuddySourceId;
    private resetTimezone;
    private creditsDayTimezone;
    private data;
    private state;
    private inflightRefresh;
    private lastFreeQuotaCacheProbeAt;
    constructor(hubDir: string, now?: () => number, fetchImpl?: FetchLike, options?: OAuthCreditsQuotaOptions);
    getResetTimezone(): string;
    getCreditsDayTimezone(): string;
    setResetTimezone(tz?: string | null, nowMsArg?: number): string;
    private probeFreeQuotaSafe;
    getFreeQuota(): WorkbuddyFreeQuota;
    /** Re-probe read-only local cache; keeps explicit reconcile/cli values unless `force` is true. */
    refreshFreeQuotaFromCache(force?: boolean): WorkbuddyFreeQuota;
    setFreeQuota(freeQuota: WorkbuddyFreeQuota): WorkbuddyFreeQuota;
    getFreeQuotas(nowMs?: number): Record<string, FreeModelDailyQuota>;
    getFreeQuotaForModel(modelId: string, nowMs?: number): FreeModelDailyQuota | undefined;
    isFreeQuotaExhausted(modelId: string, nowMs?: number): boolean;
    recordFreeQuotaRun(modelId: string, input: FreeQuotaRunInput, nowMs?: number): FreeQuotaRunResult | undefined;
    recordFreeQuotaHardLimit(modelId: string, input: unknown, options?: FreeQuotaHardLimitOptions): FreeQuotaRunResult | undefined;
    recordFreeQuotaServerFrame(frame: unknown, options?: {
        modelId?: string;
        fallbackModelId?: string;
        nowMs?: number;
        source?: ServerFreeQuotaSource;
    }): ServerFreeQuotaExtraction | undefined;
    applyFreeQuotaServerExtraction(modelId: string, extraction: ServerFreeQuotaExtraction, nowMs?: number): FreeModelDailyQuota | undefined;
    scanCatalogFreeQuota(snapshot: unknown, options?: {
        source?: ServerFreeQuotaSource;
        nowMs?: number;
    }): ServerFreeQuotaExtraction[];
    recordFreeQuotaFieldEntries(source: string, entries: SanitizedFieldEntry[]): void;
    setFreeQuotaOverride(modelId: string, unit: FreeQuotaUnit | string, value: number, nowMs?: number): FreeModelDailyQuota;
    clearFreeQuotaOverride(modelId: string, nowMs?: number): FreeModelDailyQuota | undefined;
    resetFreeQuotaDay(modelId?: string, nowMs?: number, tz?: string): Record<string, FreeModelDailyQuota>;
    getFreeQuotaFieldInspection(): FreeQuotaFieldInspection;
    getFreeQuotaAlerts(nowMs?: number): FreeQuotaAlert[];
    private load;
    private rollover;
    private persist;
    private persistState;
    private rolloverShanghaiDay;
    /**
     * Replace tracked credit packages and persist.
     */
    setPackages(packages: CreditPackage[]): WorkbuddyStateStore;
    /**
     * Configure checkin mode / endpoint / claimUrl and persist.
     */
    configureCheckin(patch: Partial<CheckinState>): CheckinState;
    /** Locally dismiss today's check-in reminder (same day key as `todayUsage.date`). */
    dismissCheckinToday(nowMs?: number): CheckinState;
    /**
     * Deduct credits across packages: earliest `expiresAt` first -> no-expiry next.
     * Sets `exhausted = true` when a package's remaining credits reach 0.
     */
    deductPackageCredits(creditsUsed: number): WorkbuddyStateStore;
    /**
     * Accumulate today's token usage, rolling on `Asia/Shanghai` (`YYYY-MM-DD`) boundary.
     */
    recordDailyUsage(input: RecordDailyUsageInput): DailyTokenUsage;
    /**
     * Legacy alias: delegates to local dismissal (never records a claimed state).
     */
    markCheckinClaimed(_source?: string): CheckinState;
    /**
     * Optional manual API check-in.
     * Only runs if `checkin.mode === 'manual_api'`, not in `blockedUntil`, and not paused.
     * Zero retries. On 401/403/429/risk sets 24h `blockedUntil` + `credentialHealth.status = 'paused'`.
     */
    claimViaApi(fetchFn?: FetchLike, options?: ClaimViaApiOptions): Promise<ClaimViaApiResult>;
    pauseCredentialHealth(reason: string, errorCode?: string | number): CredentialHealthLedger;
    healCredentialHealth(): CredentialHealthLedger;
    resetCredentialHealth(cliInstalled: boolean, cliVersion?: string): CredentialHealthLedger;
    setModelCooldown(modelId: string, durationMs: number, reason: string): void;
    isModelCoolingDown(modelId: string, nowMs?: number): boolean;
    /**
     * Return full v2 Quad-Telemetry state + derived metrics and action alerts.
     */
    getQuadState(nowMs?: number, options?: {
        includeLedgerSeen?: boolean;
    }): WorkbuddyQuadState;
    /** Return current store data (after UTC rollover). */
    getData(): WorkbuddyCreditsStoreData;
    /**
     * Record credits spent from a CLI stream-json frame.
     * Rolls UTC day/month counters, updates remainingCredits when known, and persists atomically.
     */
    recordCliFrameCredits(creditsUsed: number, meta?: RecordCliFrameCreditsMeta): WorkbuddyCreditsStoreData;
    /**
     * Apply a parsed session JSONL ledger once. `ledgerSeen` makes re-applying the
     * same records a no-op; daily cents reset on the source timezone day boundary.
     */
    applyJsonlLedger(summary: Pick<WorkbuddyJsonlSessionSummary, 'found' | 'sessionId' | 'records' | 'freeQuotas'>, nowMs?: number): WorkbuddyJsonlLedgerApplyResult;
    /** Persist the credit source marker (ledger / missing ledger / stream-json fallback). */
    markCreditSource(source: WorkbuddyCreditSource): void;
    /**
     * Manually reconcile remaining credits and/or expiring-soon entries.
     */
    reconcileManual(input: ReconcileManualInput): WorkbuddyCreditsStoreData;
    private acquireLock;
    private releaseLock;
    /**
     * Optional read-only endpoint refresh guarded by an in-process Single-Flight
     * promise and an exclusive `wx` lockfile (with >30s stale-lock cleanup).
     * Never overwrites valid reconciled/CLI data on failure.
     */
    refreshFromEndpoint(options: RefreshCreditsEndpointOptions): Promise<RefreshCreditsEndpointResult>;
    /**
     * Build a ProviderQuotaSnapshot for WorkBuddy.
     * Decision 4A: never fabricates fake credits.
     */
    snapshot(provider: ProviderConfig, wbState: HubState['workbuddy'], cliReady: boolean): ProviderQuotaSnapshot;
}
//# sourceMappingURL=oauthCredits.d.ts.map