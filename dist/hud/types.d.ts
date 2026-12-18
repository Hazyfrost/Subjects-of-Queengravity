/**
 * Shared HUD-local types + tiny pure helpers.
 *
 * These intentionally mirror `src/hub/types.ts` structurally so the preload
 * bundle stays self-contained (no cross-module imports that the bundler would
 * have to resolve at runtime).
 */
export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high';
/** contract_v2 §1 — provider grouping for the Left-Rail popover. */
export type ProviderCategory = 'official' | 'cli' | 'relay' | 'local';
export type AnomalyKind = 'tool_loop' | 'retry_storm' | 'hanging' | 'awaiting_approval' | 'provider_auth_401' | 'provider_billing_402' | 'provider_rate_limit_429' | 'context_high' | 'fatal' | 'circuit_broken';
export type AnomalySeverity = 'urgent_loop' | 'blocking' | 'hanging' | 'context' | 'fatal_transient';
export interface SubagentAnomaly {
    kind: AnomalyKind;
    severity: AnomalySeverity;
    message: string;
    detectedAt: number;
    flashUntil?: number;
    displayUntil?: number;
}
export interface SubagentCheckpoint {
    providerId: string;
    modelId: string;
    thinkingLevel?: ThinkingLevel;
    sessionId?: string;
    prompt?: string;
    cwd?: string;
    savedAt: number;
}
export interface SubagentActivity {
    id: string;
    source: 'native_subagent' | 'hub_mcp' | 'orchestrator';
    providerId: string;
    modelId: string;
    status: 'running' | 'waiting' | 'completed' | 'failed' | 'aborted' | 'recovered';
    startedAt: number;
    lastActivityAt: number;
    endedAt?: number;
    inputTokens: number;
    outputTokens: number;
    cacheHitTokens: number;
    cacheMissTokens: number;
    totalTokens: number;
    tokensPerSec?: number;
    contextUsagePct?: number;
    retryCount: number;
    anomaly?: SubagentAnomaly;
    checkpoint?: SubagentCheckpoint;
}
export type AnalyticsRange = 'hour' | 'week' | 'month' | 'year';
export type AnalyticsMetric = 'tokens' | 'speed' | 'requests';
export interface AnalyticsBucket {
    key: string;
    label: string;
    inputCacheHit: number;
    inputCacheMiss: number;
    output: number;
    totalTokens: number;
    requests: number;
    avgSpeed?: number;
}
export interface AnalyticsSeries {
    providerId: string;
    range: AnalyticsRange;
    totalTokens: number;
    totalRequests: number;
    avgSpeed?: number;
    hasCacheData: boolean;
    hasSpeedData: boolean;
    buckets: AnalyticsBucket[];
}
export interface BalanceSummary {
    isAvailable: boolean;
    currency: string | null;
    totalBalance: string | null;
    grantedBalance: string | null;
    toppedUpBalance: string | null;
    fetchedAt: number | null;
    refreshing: boolean;
}
export interface RecentRequest {
    model: string;
    timestamp: number;
    inputTokens: number;
    outputTokens: number;
    cacheHitTokens: number;
    cacheMissTokens: number;
    reasoningTokens: number;
    totalTokens: number;
    balance: {
        currency: string;
        totalBalance: string;
    } | null;
}
export interface Totals {
    inputTokens: number;
    outputTokens: number;
    cacheHitTokens: number;
    cacheMissTokens: number;
    reasoningTokens: number;
    totalTokens: number;
    requests: number;
}
export interface Stats {
    success: boolean;
    configured: boolean;
    balance: BalanceSummary | null;
    lastRequest: RecentRequest | null;
    session: Totals;
    today: Totals;
    recent: RecentRequest[];
    sessionEffort: string | null;
    orchestrator?: {
        model: string | null;
        isDeepseek: boolean;
    };
    orchestratorEffort?: string | null;
    subagentEffort?: string | null;
    subagentModel?: string | null;
}
export interface SubagentModel {
    name: string;
    displayName: string;
    externalModelName: string;
}
export interface SubagentConfig {
    success: boolean;
    models: SubagentModel[];
    selected: string | null;
    efforts?: {
        orchestrator: string | null;
        subagent: string | null;
    };
}
export interface ProviderModelSpec {
    id: string;
    context_window: number;
    is_free?: boolean;
    price_per_1m_in?: number;
    price_per_1m_out?: number;
}
export interface VisibleProviderSummary {
    id: string;
    label: string;
    driver: 'api_agent' | 'cli_subagent';
    quota_driver: string;
    configured: boolean;
    models: ProviderModelSpec[];
    thinkingKinds: 'none' | 'model_switch' | 'field';
    category?: ProviderCategory;
    endpoint?: string;
    hasApiKey: boolean;
    baseUrl?: string;
    workbuddySource?: 'cn' | 'intl';
    resetTimezone?: string;
    profileDirName?: string;
}
export type WorkbuddyFreeQuotaSource = 'local_cache' | 'cli' | 'reconcile' | 'unavailable';
export declare const WORKBUDDY_EDITIONS: readonly ["cn", "intl", "cloudhosted", "selfhosted", "iOA"];
export type WorkbuddyEdition = (typeof WORKBUDDY_EDITIONS)[number];
/** Contract v1 §A — dual WorkBuddy virtual source ids. */
export declare const WORKBUDDY_SOURCE_CN: "workbuddy-cn";
export declare const WORKBUDDY_SOURCE_INTL: "workbuddy-intl";
export declare const WORKBUDDY_SOURCE_IDS: readonly ["workbuddy-cn", "workbuddy-intl"];
export type WorkbuddySourceId = (typeof WORKBUDDY_SOURCE_IDS)[number];
export declare function normalizeWorkbuddyEdition(value: unknown): WorkbuddyEdition;
/** Contract v1 §B/§F — resolve any HUD WorkBuddy source label/id to its canonical source id. */
export declare function normalizeHudWorkbuddySourceId(value: unknown): WorkbuddySourceId | null;
export declare function isWorkbuddyProviderId(value: unknown): boolean;
export declare function sourceIdForHudWorkbuddy(value: unknown): WorkbuddySourceId;
export declare function editionForHudWorkbuddySource(value: unknown): 'cn' | 'intl';
export declare function labelForHudWorkbuddySource(value: unknown): string;
/** True when two provider ids refer to the same provider, including legacy `workbuddy` ↔ `workbuddy-cn`. */
export declare function hudProviderIdsMatch(a: unknown, b: unknown): boolean;
/**
 * Contract unified view v1 §A.4 — group match across all WorkBuddy aliases
 * (CN/INTL/legacy). Use ONLY for unified UI grouping/active/pinned/dock checks;
 * keep `hudProviderIdsMatch` semantics untouched for tasks/source isolation/lookups.
 */
export declare function hudWorkbuddyGroupMatch(a: unknown, b: unknown): boolean;
/** Contract unified view v1 §A.5 — true when a pinned slot id is any WorkBuddy alias. */
export declare function isHudWorkbuddyAlias(value: unknown): boolean;
/**
 * Contract unified view v1 §A.2 — resolve the active canonical WorkBuddy page
 * source: canonical `selectedProviderId` first, else explicit override, else
 * normalized `workbuddyActiveSource` from snapshot/state, else legacy selected
 * source, else `workbuddy-cn`.
 */
export declare function resolveHudActiveWorkbuddySource(snapshot: HubPublicSnapshot | null | undefined, selectedProviderId?: string, explicitActiveSource?: unknown): WorkbuddySourceId;
export interface HudOverviewProviderEntry {
    provider: VisibleProviderSummary;
    unifiedWorkbuddy: boolean;
    unifiedWorkbuddySource?: WorkbuddySourceId;
}
/**
 * Contract unified view v1 §A.1 — collapse per-source WorkBuddy providers
 * (`workbuddy-cn` / `workbuddy-intl`) into one unified entry at the first
 * WorkBuddy position. Legacy single-source snapshots (only `workbuddy`) are
 * returned unchanged.
 */
export declare function collapseHudWorkbuddyOverviewProviders(providers: VisibleProviderSummary[], selectedProviderId: string, activeWorkbuddySourceId?: unknown, snapshot?: HubPublicSnapshot | null): HudOverviewProviderEntry[];
/** Lookup keys for quota/stats/overview maps (exact id first, then canonical/legacy aliases). */
export declare function hudProviderLookupKeys(providerId: string): string[];
export declare function hudLookupProviderEntry<T>(record: Record<string, T> | undefined | null, providerId: string): T | undefined;
/** Validate an IANA timezone name; falls back to the source default then UTC. */
export declare function normalizeHudResetTimezone(value: unknown, fallback?: string): string;
/** Format a WorkBuddy reset timestamp in the source's own timezone (no fixed +8h offset). */
export declare function formatHudWorkbuddyResetTime(resetAt: string | number | Date | undefined | null, resetTimezone?: unknown, fallbackTimezone?: string): string;
export interface WorkbuddyFreeQuota {
    remainingPercent: number | null;
    used?: number;
    limit?: number;
    source: WorkbuddyFreeQuotaSource;
}
export type FreeQuotaMode = 'server_exact' | 'learned_estimate' | 'uncalibrated';
export type FreeQuotaUnit = 'billable_tokens' | 'total_tokens' | 'input_tokens' | 'cache_read_tokens' | 'output_tokens' | 'requests' | 'percent';
export type FreeQuotaExhaustedReason = 'hard_limit_error' | 'credit_fallback_detected' | 'server_zero_remaining';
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
export interface FreeModelCapSample {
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
}
export interface SanitizedFieldNode {
    name: string;
    type: 'object' | 'array' | 'number' | 'string' | 'boolean' | 'null' | 'unknown';
    children?: SanitizedFieldNode[];
}
export interface WorkbuddyFreeQuotaInspection {
    sanitized: true;
    updatedAt?: string;
    sources: string[];
    fieldPaths: string[];
    tree: SanitizedFieldNode[];
}
export type WorkbuddyFreeQuotaAction = 'free-quota-reset-day' | 'free-quota-override' | 'free-quota-inspect';
export interface ProviderStats {
    runTokens: number;
    todayTokens: number;
    tokensPerSec: number;
    cacheHitRate?: number;
    activeCount: number;
}
export interface TierConfig {
    label: string;
    chain: string[];
    fallback_on: string[];
    max_context_pct?: number;
    timeout_ms?: number;
    max_steps?: number;
}
export interface CooldownEntry {
    until: string;
    reason: string;
    retryAfterSec?: number;
}
export interface TaskSnapshot {
    taskId: string;
    tool: 'offload_fast_task' | 'delegate_heavy_subagent';
    status: 'queued' | 'running' | 'completed' | 'failed' | 'aborted' | 'interrupted';
    tier?: string;
    provider?: string;
    model?: string;
    startedAt: string;
    updatedAt: string;
    endedAt?: string;
    spent?: string;
    spentCredits?: number;
    tokens?: {
        input: number;
        output: number;
        cached?: number;
        reasoning?: number;
    };
    sessionId?: string;
    cwd?: string;
    /** Contract UI v3.6 §1 — context compaction observability. */
    compactionCount?: number;
    savedTokensEst?: number;
    logs: string[];
    error?: string;
}
export interface ProviderQuotaSnapshot {
    providerId: string;
    driver: string;
    status: 'ok' | 'warn' | 'cooldown' | 'unconfigured' | 'exhausted' | 'cli_missing';
    source: string;
    balance?: number;
    currency?: string;
    remainingToday?: number;
    dailyLimit?: number;
    spentTodayUsd?: number;
    spentMonthUsd?: number;
    budgetWarnUsd?: number;
    cooldownUntil?: string;
    cooldownReason?: string;
    updatedAt?: string;
    expiringSoon?: Array<{
        amount: number;
        daysLeft: number;
    }>;
    freeQuota?: WorkbuddyFreeQuota;
    /** Contract UI v3.4 §2.2 — optional rolling 5h quota window telemetry. */
    window5hRemainingPct?: number;
    window5hRemainingPercent?: number;
    window5hRemainingFraction?: number;
    window5hRemaining?: number;
    window5hLimit?: number;
    remainingFraction?: number;
    fiveHourWindow?: {
        remainingPct?: number;
        remainingPercent?: number;
        remainingFraction?: number;
        remaining?: number;
        limit?: number;
    };
    rolling5hWindow?: {
        remainingPct?: number;
        remainingPercent?: number;
        remainingFraction?: number;
        remaining?: number;
        limit?: number;
    };
}
/** Per-subagent model override mode. */
export type SubagentOverrideMode = 'inherit' | 'lock' | 'fixed' | 'free_then_cheap';
/** Per-subagent model override policy. */
export interface SubagentOverridePolicy {
    mode: SubagentOverrideMode;
    target?: string;
    thinkingLevel?: ThinkingLevel;
}
/** Per-subagent default routing strategy. */
export type SubagentDefaultStrategy = 'free_first' | 'free_then_cheap' | 'cheap_workhorse' | 'workbuddy_or_workhorse';
/** Per-subagent default routing policy. */
export interface SubagentDefaultPolicy {
    strategy: SubagentDefaultStrategy;
    thinkingLevel?: ThinkingLevel;
}
/** User-defined subagent provider priority order. */
export interface ProviderPriorityConfig {
    enabled: boolean;
    order: string[];
}
/** Contract UI v3.6 §1 — 4-layer context compactor configuration (mirrors hub/contextCompactor). */
export interface ContextCompactionConfig {
    enabled: boolean;
    highWaterTokens: number;
    lowWaterTokens: number;
    preserveRecentMessages: number;
    toolOutputMaxChars: number;
    cliSegmentMaxTurns: number;
    semanticSummaryEnabled: boolean;
}
export interface WorkbuddyCredentialManagerConflict {
    risk: boolean;
    targets: number;
}
export interface WorkbuddyCredentialHealth {
    status: 'healthy' | 'paused' | 'unknown' | 'cli_missing';
    cliInstalled: boolean;
    cliVersion?: string;
    lastVerifiedAt?: string;
    pausedReason?: string;
    lastErrorCode?: string | number;
    consecutiveFailures: number;
    /** Contract v1 §A — shared Windows Credential Manager conflict warning. */
    credentialManagerConflict?: WorkbuddyCredentialManagerConflict;
    warning?: string;
}
/** Contract P0 v1 §R3.1 — five-state WorkBuddy auth model. */
export type WorkbuddyAuthState = 'disconnected' | 'unverified_local' | 'connected_verified' | 'auth_expired' | 'account_restricted';
export interface WorkbuddyAuthInfo {
    state: WorkbuddyAuthState;
    verifiedAt: string | null;
    lastAuthError?: string;
    lastErrorCode?: string | number;
}
export interface WorkbuddySourceState {
    enabled: boolean;
    /** Contract UI v3.7 §2 — regional edition selector (default 'cn'). */
    edition?: WorkbuddyEdition;
    /** Persisted WorkBuddy login status (synced with local auth cache). */
    loggedIn?: boolean;
    /** Contract P0 v1 §R3.1 — five-state auth info. */
    auth?: WorkbuddyAuthInfo;
    selectedModel: string;
    allowAutoModelSwitch: boolean;
    autoSwitchScope: 'per_task' | 'overwrite_default';
    allowedAutoModels: string[];
    maxTurns: number;
    creditFuseLimit: number;
    officialCredits: number | null;
    activeTaskSpentCredits: number;
    expiringSoon: Array<{
        amount: number;
        daysLeft: number;
    }>;
    quotaSource: 'oauth' | 'cli_frame' | 'local_ledger' | 'unconfigured';
    lastSyncAt: string | null;
    freeQuota?: WorkbuddyFreeQuota;
    credentialHealth?: WorkbuddyCredentialHealth;
    resetTimezone?: string;
}
export interface HubState {
    version: 1;
    updatedAt: string;
    routing: {
        allowAgentPickEngine: boolean;
        lockedTarget: string;
        paidFamilyOrder?: 'workbuddy_first' | 'api_first';
        nativeTierFallbackMode?: 'passthrough_with_warning' | 'block';
    };
    deepseek: {
        selectedModel: string;
        thinkingLevel: ThinkingLevel;
        balanceCny: number | null;
    };
    /** Legacy CN mirror kept in sync with `workbuddySources['workbuddy-cn']`. */
    workbuddy: WorkbuddySourceState;
    /** Contract v1 §B — per-source WorkBuddy state (optional until integrated). */
    workbuddySources?: Record<WorkbuddySourceId, WorkbuddySourceState>;
    workbuddyActiveSource?: WorkbuddySourceId;
    providerSettings: Record<string, {
        selectedModel?: string;
        thinkingLevel?: ThinkingLevel;
        enabledFreeModels?: string[];
    }>;
    cooldowns: Record<string, CooldownEntry>;
    quotas: Record<string, ProviderQuotaSnapshot>;
    tasks: TaskSnapshot[];
    ui: {
        pinnedSlots: string[];
    };
    subagentOverrides?: Record<string, SubagentOverridePolicy>;
    subagentDefaults?: Record<string, SubagentDefaultPolicy>;
    disabledProviders?: string[];
    providerPriority?: ProviderPriorityConfig;
}
export type CapsuleVisualPhase = 'idle' | 'running' | 'parallel' | 'waiting' | 'degraded' | 'anomaly_low' | 'anomaly_high' | 'settled';
export interface HudVisualTelemetry {
    phase: CapsuleVisualPhase;
    activeCount: number;
    anomalyLevel: 0 | 1 | 2 | 3 | 4 | 5 | 6;
    anomalyCount: number;
    routingLocked: boolean;
    hasPendingTodo: boolean;
    degradedReason?: 'fallback' | 'model_cooldown' | 'multiplier_drift';
    waitingSinceMs?: number;
    settledSeq?: number;
}
export declare const CAPSULE_VISUAL_PHASES: readonly CapsuleVisualPhase[];
export declare const WAITING_THRESHOLD_MS = 12000;
export declare const SETTLED_DURATION_MS = 850;
export declare const SETTLED_MIN_RUN_MS = 400;
export declare function isCapsuleVisualPhase(value: unknown): value is CapsuleVisualPhase;
export declare function clampVisualCount(value: unknown): number;
/** Contract UI v3.4 §2.1 — HUD cumulative metric ranges (Asia/Shanghai dates). */
export type HudMetricRange = 'today' | 'yesterday' | '7d' | '30d';
export interface RangeMetricSummary {
    tokens: number;
    spendLabel: string;
    costUsd?: number;
    costCny?: number;
    creditsSpent?: number;
    window5hUnits?: number;
}
export interface HubWindowStats {
    overall: Record<HudMetricRange, RangeMetricSummary>;
    byProvider: Record<string, Record<HudMetricRange, RangeMetricSummary>>;
}
export type WindowStats = HubWindowStats;
export interface WorkbuddySourcePublicSnapshot {
    providerId: WorkbuddySourceId;
    label: string;
    edition: 'cn' | 'intl';
    loggedIn: boolean;
    profileDir: string;
    profileIsolated: boolean;
    resetTimezone: string;
    selectedModel: string;
    config?: unknown;
    quad?: unknown;
    models?: unknown;
    freeQuota?: WorkbuddyFreeQuota;
    credentialHealth?: WorkbuddyCredentialHealth;
    /** Contract P0 v1 §R3.1 — five-state auth info. */
    auth?: WorkbuddyAuthInfo;
}
export interface HubPublicSnapshot {
    version: 1;
    state: HubState;
    providers: VisibleProviderSummary[];
    tiers: Record<string, TierConfig>;
    cliReady: boolean;
    deepseekStats?: unknown;
    providerStats?: Record<string, ProviderStats>;
    /** Contract UI v3.4 §2.1 — multi-range cumulative tokens + spend summary. */
    windowStats?: HubWindowStats;
    /** contract_v2 §1 additions (optional so v1 snapshots stay assignable). */
    activeSubagents?: SubagentActivity[];
    errorAgentCount?: number;
    tokensPerSec?: number;
    lastSessionTopBurn?: {
        providerId: string;
        modelId: string;
        totalTokens: number;
        endedAt: number;
    };
    /** contract_ui_v3.2 §3 — push-driven HUD visual telemetry (optional for legacy hubs). */
    visualState?: HudVisualTelemetry;
    /** Contract UI v3.6 §1 — 4-layer context compactor configuration. */
    compaction?: ContextCompactionConfig;
    /** Contract v1 §E — per-source WorkBuddy snapshot (optional until integrated). */
    workbuddySources?: Record<WorkbuddySourceId, WorkbuddySourcePublicSnapshot>;
    workbuddyActiveSource?: WorkbuddySourceId;
    /** Legacy active-source mirrors for back-compat. */
    workbuddyQuad?: unknown;
    workbuddyModels?: unknown;
}
/**
 * Safe fallback when a legacy hub snapshot omits `visualState`.
 * Mirrors the §3 priority chain so older snapshots still render a sensible state.
 */
export declare function fallbackVisualState(snapshot: HubPublicSnapshot | null, now?: number): HudVisualTelemetry;
/** Read the pushed `visualState` when present; otherwise derive a safe fallback. */
export declare function resolveVisualState(snapshot: HubPublicSnapshot | null, now?: number): HudVisualTelemetry;
export interface HubFlashEvent {
    kind: 'fallback' | 'auto_model' | 'fuse' | 'warning' | 'login_success' | 'login_status';
    text: string;
    provider?: string;
    providerId?: string;
    sourceId?: WorkbuddySourceId;
    edition?: WorkbuddyEdition;
    status?: 'pending' | 'success' | 'error';
    message?: string;
    model?: string;
    timestamp: number;
}
export type WorkbuddyBadge = 'free_now' | 'pro_only' | 'beta' | 'new' | null;
export interface MergedWorkbuddyModel {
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
    staleFreeBadge?: boolean;
    isCustom?: boolean;
    overridden?: boolean;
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
export interface WorkbuddyActionAlert {
    code: string;
    severity: 'info' | 'warn' | 'error';
    message: string;
    action?: string;
    modelId?: string;
    amberOnly?: boolean;
}
export interface WorkbuddyQuadState {
    version: 2;
    expiringSoonWindowHours: number;
    todayUsage: {
        date: string;
        inputTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
        outputTokens: number;
        estimatedCreditsSpent: number;
    };
    checkin: {
        mode: 'client_link_only' | 'manual_link' | 'manual_api';
        serverVerified?: boolean;
        localDismissedDate?: string;
        lastAttemptAt?: string;
        blockedUntil?: string;
        lastError?: string;
        claimUrl?: string;
        endpoint?: string;
    };
    credentialHealth: {
        status: 'healthy' | 'paused' | 'unknown' | 'cli_missing';
        cliInstalled: boolean;
        cliVersion?: string;
        lastVerifiedAt?: string;
        pausedReason?: string;
        lastErrorCode?: string | number;
        consecutiveFailures: number;
        credentialManagerConflict?: WorkbuddyCredentialManagerConflict;
        warning?: string;
    };
    totalRemaining: number | null;
    expiringSoonCredits: number | null;
    billableTokens: number;
    cacheHitRate: number;
    actionAlerts: WorkbuddyActionAlert[];
    freeQuota?: WorkbuddyFreeQuota;
    freeQuotas?: Record<string, FreeModelDailyQuota>;
}
export interface WorkbuddyV2Snapshot {
    success?: boolean;
    models: WorkbuddyModelsSnapshot | null;
    quad: WorkbuddyQuadState;
    cliReady?: boolean;
    freeQuota?: WorkbuddyFreeQuota;
    freeQuotas?: Record<string, FreeModelDailyQuota>;
    freeQuotaAlerts?: WorkbuddyActionAlert[];
}
/** Effort values accepted by the legacy DeepSeek controls (order preserved). */
export declare const EFFORTS: readonly ["", "none", "minimal", "low", "medium", "high", "xhigh", "max"];
export declare const HUD_BADGE_ID = "agy-deepseek-hud";
export declare const HUD_POPOVER_ID = "agy-deepseek-popover";
export declare const HUD_STYLE_ID = "agy-deepseek-hud-style";
/** Contract v1 §5 `hub:*` invoke channel names. */
export declare const HUB_CHANNELS: {
    readonly getState: "hub:get-state";
    readonly setRouting: "hub:set-routing";
    readonly setWorkbuddy: "hub:set-workbuddy";
    readonly setProviderSetting: "hub:set-provider-setting";
    readonly setPinnedSlots: "hub:set-pinned-slots";
    readonly refreshQuota: "hub:refresh-quota";
    readonly reloadConfig: "hub:reload-config";
    readonly abortTask: "hub:abort-task";
    readonly getAnalytics: "hub:get-analytics";
    readonly abortActivity: "hub:abort-activity";
    readonly recoverActivity: "hub:recover-activity";
    readonly setActiveSubagent: "hub:set-active-subagent";
    readonly reconcileWorkbuddyCredits: "hub:reconcile-workbuddy-credits";
    readonly setProviderDisabled: "hub:set-provider-disabled";
    readonly setProviderPriority: "hub:set-provider-priority";
    readonly openProviderLogin: "hub:open-provider-login";
    readonly installWorkbuddyCli: "hub:install-workbuddy-cli";
    readonly workbuddySnapshot: "hub:workbuddy-snapshot";
    readonly workbuddyAction: "hub:workbuddy-action";
    readonly updateProviderConfig: "hub:update-provider-config";
    readonly addProvider: "hub:add-provider";
};
/** Every `hub:*` invoke action understood by the HUD. */
export type HubIpcAction = 'get-state' | 'set-routing' | 'set-workbuddy' | 'set-provider-setting' | 'set-pinned-slots' | 'refresh-quota' | 'reload-config' | 'abort-task' | 'get-analytics' | 'abort-activity' | 'recover-activity' | 'set-active-subagent' | 'set-subagent-override' | 'set-provider-priority' | 'get-icon' | 'reconcile-workbuddy-credits' | 'set-provider-disabled' | 'open-provider-login' | 'install-workbuddy-cli' | 'workbuddy-snapshot' | 'workbuddy-action' | 'update-provider-config' | 'add-provider';
export declare function hubIpcChannel(name: HubIpcAction): string;
export declare function esc(value: unknown): string;
export declare function formatTokens(value: number): string;
export declare function currencySymbol(currency: string | null): string;
export declare function balanceText(balance: BalanceSummary | null): string;
export declare function cacheRate(hit: number, miss: number): string;
/** "2m10s" / "45s" / "0s" countdown for a cooldown `until` ISO timestamp. */
export declare function formatCountdown(until: string | undefined, now: number): string;
export declare function isCoolingDown(until: string | undefined, now: number): boolean;
/** Trim a long model / provider id into a capsule-sized short name. */
export declare function shortName(value: string | undefined, max?: number): string;
export declare function providerIcon(id: string): string;
export declare function providerShortLabel(id: string, label?: string): string;
/**
 * Contract UI v1 §1.2 — canonical ordering of preset providers that are
 * eligible for a floating dock button. Unconfigured presets are hidden and
 * non-preset providers never receive a dock button.
 */
export declare const PRESET_DOCK_PROVIDER_IDS: readonly ["deepseek", "google_gemini", "openai", "anthropic", "openrouter_free", "openrouter", "zhipu", "dashscope", "minimax", "workbuddy-cn", "workbuddy-intl", "workbuddy", "ollama"];
/** True when `id` is one of the preset dock-eligible providers. */
export declare function isPresetDockProvider(id: string): boolean;
/** Providers that have an official login / API key page (mirrors backend allowlist). */
export declare const PROVIDER_LOGIN_IDS: Set<string>;
export declare function hasProviderLoginUrl(providerId: string): boolean;
/**
 * Short monogram fallback shown while an online brand icon is loading (or if
 * it fails to resolve). Kept to 1–2 glyphs so it fits a 42px squircle.
 */
export declare function providerMonogram(id: string, label?: string): string;
/** Brand accent color used for the monogram fallback + status dot tinting. */
export declare function providerAccentColor(id: string): string;
//# sourceMappingURL=types.d.ts.map