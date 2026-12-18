/**
 * QuotaManager facade (Contract v1 §2, §3, §B): wires the three quota drivers and
 * WorkBuddy's non-fabricated status, pushing snapshots into the HubStateStore.
 * Supports per-source WorkBuddy drivers (`workbuddy-cn` / `workbuddy-intl`) with
 * legacy methods mapping to CN for back-compat.
 */
import { type ResolveDeps } from '../config';
import type { ProviderConfig, ProviderModelSpec, ProviderQuotaSnapshot } from '../types';
import type { HubStateStore } from '../stateStore';
import { type FetchLike } from './balanceApi';
import { RateLimitTracker } from './rateLimit';
import { LocalLedger } from './localLedger';
import { OAuthCreditsQuota, type RecordCliFrameCreditsMeta, type ReconcileManualInput, type WorkbuddyCreditsStoreData, type WorkbuddyJsonlLedgerApplyResult } from './oauthCredits';
import { type WorkbuddyJsonlSessionSummary } from './workbuddyJsonlLedger';
import type { FreeQuotaAlert } from '../workbuddyFreeQuota';
import { WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL, WORKBUDDY_SOURCE_IDS, type WorkbuddySourceId } from '../workbuddyProfiles';
export { refreshBalanceApiQuota, refreshDeepseekQuota, refreshOpenRouterQuota, nodeFetch } from './balanceApi';
export { RateLimitTracker, computeRateLimitCooldown, parseRateLimitHeaders, rateLimitSnapshot } from './rateLimit';
export { LocalLedger, estimateCostUsd } from './localLedger';
export { OAuthCreditsQuota, type WorkbuddyExpiringCredit, type WorkbuddyCreditsStoreData, type RecordCliFrameCreditsMeta, type ReconcileManualInput, type RefreshCreditsEndpointOptions, type RefreshCreditsEndpointResult, type WorkbuddyJsonlLedgerApplyResult, } from './oauthCredits';
export type { WorkbuddySourceId };
export type WorkbuddySourceSelector = WorkbuddySourceId | string | {
    sourceId?: WorkbuddySourceId | string | null;
    providerId?: WorkbuddySourceId | string | null;
    source?: WorkbuddySourceId | string | null;
} | null | undefined;
export interface QuotaManagerOptions {
    store: HubStateStore;
    hubDir: string;
    resolveDeps?: ResolveDeps;
    fetchImpl?: FetchLike;
    now?: () => number;
    onFreeQuotaAlert?: (alert: FreeQuotaAlert) => void;
    onMultiplierDrift?: (modelId: string, creditsUsed: number) => void;
    /** Optional per-source reset timezone overrides (defaults: CN Asia/Shanghai, INTL UTC). */
    resetTimezones?: Partial<Record<WorkbuddySourceId, string>>;
}
export declare class QuotaManager {
    private readonly store;
    private readonly hubDir;
    private readonly resolveDeps;
    private readonly fetchImpl;
    private readonly now;
    readonly rateLimits: RateLimitTracker;
    readonly ledger: LocalLedger;
    /** Legacy CN/back-compat WorkBuddy credits driver (maps to `workbuddy-cn`). */
    readonly oauthCredits: OAuthCreditsQuota;
    /** Per-source WorkBuddy credits/state drivers. */
    readonly oauthCreditsBySource: Record<WorkbuddySourceId, OAuthCreditsQuota>;
    constructor(options: QuotaManagerOptions);
    private resolveInitialResetTimezone;
    private providers;
    private find;
    private apiKey;
    private normalizeSourceSelector;
    private resolveWorkbuddySource;
    private sourceIdForProvider;
    /** Resolve any source selector / legacy provider alias to a canonical source id (legacy -> CN). */
    resolveWorkbuddySourceId(selector?: WorkbuddySourceSelector): WorkbuddySourceId;
    /** Get the WorkBuddy credits/state driver for a source (omitted -> CN). */
    getOAuthCredits(sourceId?: WorkbuddySourceSelector): OAuthCreditsQuota;
    private findProviderForSource;
    /**
     * Legacy (source-less) callers historically wrote snapshots under the
     * `workbuddy` provider id even after config migration renamed the provider.
     */
    private legacyWorkbuddyProvider;
    /** Refresh one provider's quota snapshot and persist it. */
    refreshProvider(providerId: string): Promise<ProviderQuotaSnapshot>;
    /** Refresh every configured provider. */
    refreshAll(): Promise<ProviderQuotaSnapshot[]>;
    /** Record a successful request: rate-limit count + ledger spend. */
    recordUsage(providerId: string, model: ProviderModelSpec, inputTokens: number, outputTokens: number): void;
    /** Apply a 429 response: parse headers, set cooldown, update snapshot. */
    applyRateLimitResponse(providerId: string, headers: Record<string, string | string[] | undefined>): void;
    /** Record credits spent by a WorkBuddy CLI frame and update store + quota snapshot. */
    recordWorkbuddyCredits(creditsUsed: number, meta?: RecordCliFrameCreditsMeta, sourceIdOrOptions?: WorkbuddySourceSelector): ProviderQuotaSnapshot;
    /** Read/apply a WorkBuddy session JSONL ledger and refresh the quota snapshot when relevant. */
    recordWorkbuddyJsonlUsage(profileDir: string, sessionId: string | undefined, explicitSource?: WorkbuddySourceSelector): {
        summary: WorkbuddyJsonlSessionSummary;
        result: WorkbuddyJsonlLedgerApplyResult;
    };
    /** Manually reconcile WorkBuddy credits and sync store + quota snapshot. */
    reconcileWorkbuddyCredits(input: ReconcileManualInput, sourceIdOrOptions?: WorkbuddySourceSelector): {
        data: WorkbuddyCreditsStoreData;
        snapshot: ProviderQuotaSnapshot;
    };
    /** Convenience: build a source snapshot without requiring a ProviderConfig lookup. */
    workbuddySourceSnapshot(sourceId?: WorkbuddySourceSelector): ProviderQuotaSnapshot;
    /** WorkBuddy status is never fabricated: delegates to the source OAuthCreditsQuota once recorded/reconciled. */
    workbuddySnapshot(provider: ProviderConfig, sourceIdOrOptions?: WorkbuddySourceSelector): ProviderQuotaSnapshot;
}
export { WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL, WORKBUDDY_SOURCE_IDS };
//# sourceMappingURL=index.d.ts.map