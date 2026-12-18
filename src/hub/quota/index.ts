/**
 * QuotaManager facade (Contract v1 §2, §3, §B): wires the three quota drivers and
 * WorkBuddy's non-fabricated status, pushing snapshots into the HubStateStore.
 * Supports per-source WorkBuddy drivers (`workbuddy-cn` / `workbuddy-intl`) with
 * legacy methods mapping to CN for back-compat.
 */
import { resolveProviderApiKey, type ResolveDeps } from '../config';
import type { HubState, ProviderConfig, ProviderModelSpec, ProviderQuotaSnapshot } from '../types';
import type { HubStateStore } from '../stateStore';
import { refreshBalanceApiQuota, nodeFetch, type FetchLike } from './balanceApi';
import { RateLimitTracker, computeRateLimitCooldown, parseRateLimitHeaders, rateLimitSnapshot } from './rateLimit';
import { LocalLedger } from './localLedger';
import {
  OAuthCreditsQuota,
  type RecordCliFrameCreditsMeta,
  type ReconcileManualInput,
  type WorkbuddyCreditsStoreData,
  type WorkbuddyJsonlLedgerApplyResult,
} from './oauthCredits';
import {
  emptyWorkbuddyJsonlSessionSummary,
  readWorkbuddySessionJsonl,
  type WorkbuddyJsonlSessionSummary,
} from './workbuddyJsonlLedger';
import type { FreeQuotaAlert } from '../workbuddyFreeQuota';
import {
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
  WORKBUDDY_SOURCE_IDS,
  normalizeWorkbuddySourceId,
  type WorkbuddySourceId,
} from '../workbuddyProfiles';
import {
  DEFAULT_RESET_TIMEZONE_CN,
  DEFAULT_RESET_TIMEZONE_INTL,
  normalizeResetTimezone,
} from '../timezone';

export { refreshBalanceApiQuota, refreshDeepseekQuota, refreshOpenRouterQuota, nodeFetch } from './balanceApi';
export { RateLimitTracker, computeRateLimitCooldown, parseRateLimitHeaders, rateLimitSnapshot } from './rateLimit';
export { LocalLedger, estimateCostUsd } from './localLedger';
export {
  OAuthCreditsQuota,
  type WorkbuddyExpiringCredit,
  type WorkbuddyCreditsStoreData,
  type RecordCliFrameCreditsMeta,
  type ReconcileManualInput,
  type RefreshCreditsEndpointOptions,
  type RefreshCreditsEndpointResult,
  type WorkbuddyJsonlLedgerApplyResult,
} from './oauthCredits';

export type { WorkbuddySourceId };

export type WorkbuddySourceSelector =
  | WorkbuddySourceId
  | string
  | {
      sourceId?: WorkbuddySourceId | string | null;
      providerId?: WorkbuddySourceId | string | null;
      source?: WorkbuddySourceId | string | null;
    }
  | null
  | undefined;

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

export class QuotaManager {
  private readonly store: HubStateStore;
  private readonly hubDir: string;
  private readonly resolveDeps: ResolveDeps;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  readonly rateLimits: RateLimitTracker;
  readonly ledger: LocalLedger;
  /** Legacy CN/back-compat WorkBuddy credits driver (maps to `workbuddy-cn`). */
  readonly oauthCredits: OAuthCreditsQuota;
  /** Per-source WorkBuddy credits/state drivers. */
  readonly oauthCreditsBySource: Record<WorkbuddySourceId, OAuthCreditsQuota>;

  constructor(options: QuotaManagerOptions) {
    this.store = options.store;
    this.hubDir = options.hubDir;
    this.resolveDeps = options.resolveDeps ?? {};
    this.fetchImpl = options.fetchImpl ?? nodeFetch;
    this.now = options.now ?? Date.now;
    this.rateLimits = new RateLimitTracker(this.now);
    this.ledger = new LocalLedger(this.hubDir, this.now);
    const buildDriver = (sourceId: WorkbuddySourceId): OAuthCreditsQuota => {
      const resetTimezone = this.resolveInitialResetTimezone(sourceId, options.resetTimezones);
      return new OAuthCreditsQuota(this.hubDir, this.now, this.fetchImpl, {
        sourceId,
        resetTimezone,
        ...(options.onFreeQuotaAlert ? { onFreeQuotaAlert: options.onFreeQuotaAlert } : {}),
        ...(options.onMultiplierDrift ? { onMultiplierDrift: options.onMultiplierDrift } : {}),
      });
    };
    const cnDriver = buildDriver(WORKBUDDY_SOURCE_CN);
    const intlDriver = buildDriver(WORKBUDDY_SOURCE_INTL);
    this.oauthCreditsBySource = {
      [WORKBUDDY_SOURCE_CN]: cnDriver,
      [WORKBUDDY_SOURCE_INTL]: intlDriver,
    };
    this.oauthCredits = cnDriver;
  }

  private resolveInitialResetTimezone(
    sourceId: WorkbuddySourceId,
    overrides?: Partial<Record<WorkbuddySourceId, string>>,
  ): string {
    const fallback =
      sourceId === WORKBUDDY_SOURCE_INTL
        ? DEFAULT_RESET_TIMEZONE_INTL
        : DEFAULT_RESET_TIMEZONE_CN;
    const explicit = overrides?.[sourceId];
    if (typeof explicit === 'string' && explicit.trim()) {
      return normalizeResetTimezone(explicit, fallback);
    }
    try {
      const provider = this.providers().find(
        (p) => p.driver === 'cli_subagent' && this.sourceIdForProvider(p) === sourceId,
      );
      if (provider?.resetTimezone) {
        return normalizeResetTimezone(provider.resetTimezone, fallback);
      }
      const sourceState = this.store.getWorkbuddySourceState(sourceId);
      if (sourceState?.resetTimezone) {
        return normalizeResetTimezone(sourceState.resetTimezone, fallback);
      }
    } catch {
      /* fall back to source default */
    }
    return fallback;
  }

  private providers(): ProviderConfig[] {
    return this.store.getConfigs().providers.providers;
  }

  private find(providerId: string): ProviderConfig | undefined {
    return this.providers().find((p) => p.id === providerId);
  }

  private apiKey(provider: ProviderConfig): string | undefined {
    return resolveProviderApiKey(provider, this.resolveDeps);
  }

  // ───────────────────────────── WorkBuddy source routing helpers ─────────────────────────────

  private normalizeSourceSelector(selector?: WorkbuddySourceSelector): WorkbuddySourceId | undefined {
    if (selector === undefined || selector === null) return undefined;
    if (typeof selector === 'string') {
      return normalizeWorkbuddySourceId(selector) ?? undefined;
    }
    if (typeof selector === 'object') {
      return (
        normalizeWorkbuddySourceId(selector.sourceId) ??
        normalizeWorkbuddySourceId(selector.providerId) ??
        normalizeWorkbuddySourceId(selector.source) ??
        undefined
      );
    }
    return undefined;
  }

  private resolveWorkbuddySource(selector?: WorkbuddySourceSelector): WorkbuddySourceId {
    return this.normalizeSourceSelector(selector) ?? WORKBUDDY_SOURCE_CN;
  }

  private sourceIdForProvider(provider: ProviderConfig): WorkbuddySourceId {
    return (
      normalizeWorkbuddySourceId(provider.id) ??
      normalizeWorkbuddySourceId(provider.workbuddySource) ??
      WORKBUDDY_SOURCE_CN
    );
  }

  /** Resolve any source selector / legacy provider alias to a canonical source id (legacy -> CN). */
  resolveWorkbuddySourceId(selector?: WorkbuddySourceSelector): WorkbuddySourceId {
    return this.resolveWorkbuddySource(selector);
  }

  /** Get the WorkBuddy credits/state driver for a source (omitted -> CN). */
  getOAuthCredits(sourceId?: WorkbuddySourceSelector): OAuthCreditsQuota {
    const canonical = this.resolveWorkbuddySource(sourceId);
    return this.oauthCreditsBySource[canonical] ?? this.oauthCredits;
  }

  private findProviderForSource(sourceId: WorkbuddySourceId): ProviderConfig {
    const direct = this.find(sourceId);
    if (direct) return direct;
    const bySourceField = this.providers().find(
      (p) => p.driver === 'cli_subagent' && this.sourceIdForProvider(p) === sourceId,
    );
    if (bySourceField) return bySourceField;
    if (sourceId === WORKBUDDY_SOURCE_CN) {
      const legacy = this.find('workbuddy') ?? this.find('workbuddy_cli');
      if (legacy) return legacy;
    }
    return {
      id: sourceId,
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
      models: [],
      workbuddySource: sourceId === WORKBUDDY_SOURCE_INTL ? 'intl' : 'cn',
      resetTimezone:
        sourceId === WORKBUDDY_SOURCE_INTL
          ? DEFAULT_RESET_TIMEZONE_INTL
          : DEFAULT_RESET_TIMEZONE_CN,
    };
  }

  /**
   * Legacy (source-less) callers historically wrote snapshots under the
   * `workbuddy` provider id even after config migration renamed the provider.
   */
  private legacyWorkbuddyProvider(): ProviderConfig {
    const legacy = this.find('workbuddy') ?? this.find('workbuddy_cli');
    if (legacy) return legacy;
    return {
      id: 'workbuddy',
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
      models: [],
      workbuddySource: 'cn',
      resetTimezone: DEFAULT_RESET_TIMEZONE_CN,
    };
  }

  /** Refresh one provider's quota snapshot and persist it. */
  async refreshProvider(providerId: string): Promise<ProviderQuotaSnapshot> {
    const provider = this.find(providerId);
    if (!provider) {
      const missing: ProviderQuotaSnapshot = {
        providerId,
        driver: 'unknown',
        status: 'unconfigured',
        source: 'unknown',
        updatedAt: new Date(this.now()).toISOString(),
      };
      this.store.updateQuota(missing);
      return missing;
    }
    let snapshot: ProviderQuotaSnapshot;
    if (provider.driver === 'cli_subagent') {
      snapshot = this.workbuddySnapshot(provider, this.sourceIdForProvider(provider));
    } else if (provider.quota_driver === 'balance_api') {
      snapshot = await refreshBalanceApiQuota(provider, this.apiKey(provider), this.fetchImpl);
    } else if (provider.quota_driver === 'rate_limit') {
      snapshot = rateLimitSnapshot(provider, {}, this.rateLimits.countToday(provider.id));
    } else {
      snapshot = this.ledger.snapshot(provider);
    }
    this.store.updateQuota(snapshot);
    return snapshot;
  }

  /** Refresh every configured provider. */
  async refreshAll(): Promise<ProviderQuotaSnapshot[]> {
    const results: ProviderQuotaSnapshot[] = [];
    for (const provider of this.providers()) {
      try {
        results.push(await this.refreshProvider(provider.id));
      } catch {
        /* isolate per-provider failures */
      }
    }
    return results;
  }

  /** Record a successful request: rate-limit count + ledger spend. */
  recordUsage(providerId: string, model: ProviderModelSpec, inputTokens: number, outputTokens: number): void {
    const provider = this.find(providerId);
    if (!provider) return;
    if (provider.quota_driver === 'rate_limit') {
      this.rateLimits.record(providerId);
      this.store.updateQuota(rateLimitSnapshot(provider, {}, this.rateLimits.countToday(providerId)));
    } else if (provider.quota_driver === 'local_ledger') {
      this.ledger.record(providerId, model, inputTokens, outputTokens);
      this.store.updateQuota(this.ledger.snapshot(provider));
    }
  }

  /** Apply a 429 response: parse headers, set cooldown, update snapshot. */
  applyRateLimitResponse(providerId: string, headers: Record<string, string | string[] | undefined>): void {
    const provider = this.find(providerId);
    if (!provider) return;
    const parsed = parseRateLimitHeaders(headers, this.now());
    const cooldown = computeRateLimitCooldown(parsed, this.now());
    this.store.setCooldown(`${providerId}:*`, cooldown);
    this.store.updateQuota(rateLimitSnapshot(provider, parsed, this.rateLimits.countToday(providerId)));
  }

  /** Record credits spent by a WorkBuddy CLI frame and update store + quota snapshot. */
  recordWorkbuddyCredits(
    creditsUsed: number,
    meta?: RecordCliFrameCreditsMeta,
    sourceIdOrOptions?: WorkbuddySourceSelector,
  ): ProviderQuotaSnapshot {
    const metaSource =
      meta && typeof meta === 'object' && 'sourceId' in meta
        ? (meta as RecordCliFrameCreditsMeta & { sourceId?: WorkbuddySourceSelector }).sourceId
        : undefined;
    const explicitSource = sourceIdOrOptions ?? metaSource;
    const hasExplicitSource = this.normalizeSourceSelector(explicitSource) !== undefined;
    const sourceId = this.resolveWorkbuddySource(explicitSource);
    const driver = this.getOAuthCredits(sourceId);
    const data = driver.recordCliFrameCredits(creditsUsed, meta);
    const wbPatch: Partial<HubState['workbuddy']> = {
      activeTaskSpentCredits: data.spentTodayCredits,
      quotaSource:
        data.source === 'oauth_api' ? 'oauth' : data.source === 'cli_frame' ? 'cli_frame' : 'local_ledger',
      lastSyncAt: data.updatedAt ?? new Date(this.now()).toISOString(),
      ...(data.remainingCredits !== undefined ? { officialCredits: data.remainingCredits } : {}),
      ...(meta?.expiringSoon !== undefined ? { expiringSoon: data.expiringSoon } : {}),
      freeQuota: driver.getFreeQuota(),
    };
    this.store.setWorkbuddyConfig(wbPatch, sourceId);
    const provider = hasExplicitSource
      ? this.findProviderForSource(sourceId)
      : this.legacyWorkbuddyProvider();
    const snapshot = this.workbuddySnapshot(provider, sourceId);
    this.store.updateQuota(snapshot);
    return snapshot;
  }

  /** Read/apply a WorkBuddy session JSONL ledger and refresh the quota snapshot when relevant. */
  recordWorkbuddyJsonlUsage(
    profileDir: string,
    sessionId: string | undefined,
    explicitSource?: WorkbuddySourceSelector,
  ): { summary: WorkbuddyJsonlSessionSummary; result: WorkbuddyJsonlLedgerApplyResult } {
    const sourceId = this.resolveWorkbuddySource(explicitSource);
    const driver = this.getOAuthCredits(sourceId);
    const summary =
      typeof sessionId === 'string' && sessionId.trim()
        ? readWorkbuddySessionJsonl(profileDir, sessionId)
        : emptyWorkbuddyJsonlSessionSummary();
    const result = driver.applyJsonlLedger(summary);
    if (result.found || result.appliedRecords > 0 || result.freeQuotasUpdated.length > 0) {
      const hasExplicitSource = this.normalizeSourceSelector(explicitSource) !== undefined;
      const provider = hasExplicitSource
        ? this.findProviderForSource(sourceId)
        : this.legacyWorkbuddyProvider();
      this.store.updateQuota(this.workbuddySnapshot(provider, sourceId));
    }
    return { summary, result };
  }

  /** Manually reconcile WorkBuddy credits and sync store + quota snapshot. */
  reconcileWorkbuddyCredits(
    input: ReconcileManualInput,
    sourceIdOrOptions?: WorkbuddySourceSelector,
  ): { data: WorkbuddyCreditsStoreData; snapshot: ProviderQuotaSnapshot } {
    const inputSource =
      input && typeof input === 'object' && 'sourceId' in input
        ? (input as ReconcileManualInput & { sourceId?: WorkbuddySourceSelector }).sourceId
        : undefined;
    const explicitSource = sourceIdOrOptions ?? inputSource;
    const hasExplicitSource = this.normalizeSourceSelector(explicitSource) !== undefined;
    const sourceId = this.resolveWorkbuddySource(explicitSource);
    const driver = this.getOAuthCredits(sourceId);
    const data = driver.reconcileManual(input);
    const wbPatch: Partial<HubState['workbuddy']> = {
      quotaSource: 'local_ledger',
      lastSyncAt: data.reconciledAt ?? new Date(this.now()).toISOString(),
      ...(data.remainingCredits !== undefined ? { officialCredits: data.remainingCredits } : {}),
      ...(input.expiringSoon !== undefined ? { expiringSoon: data.expiringSoon } : {}),
      freeQuota: driver.getFreeQuota(),
    };
    this.store.setWorkbuddyConfig(wbPatch, sourceId);
    const provider = hasExplicitSource
      ? this.findProviderForSource(sourceId)
      : this.legacyWorkbuddyProvider();
    const snapshot = this.workbuddySnapshot(provider, sourceId);
    this.store.updateQuota(snapshot);
    return { data, snapshot };
  }

  /** Convenience: build a source snapshot without requiring a ProviderConfig lookup. */
  workbuddySourceSnapshot(sourceId?: WorkbuddySourceSelector): ProviderQuotaSnapshot {
    const canonical = this.resolveWorkbuddySource(sourceId);
    return this.workbuddySnapshot(this.findProviderForSource(canonical), canonical);
  }

  /** WorkBuddy status is never fabricated: delegates to the source OAuthCreditsQuota once recorded/reconciled. */
  workbuddySnapshot(
    provider: ProviderConfig,
    sourceIdOrOptions?: WorkbuddySourceSelector,
  ): ProviderQuotaSnapshot {
    const sourceId = this.normalizeSourceSelector(sourceIdOrOptions) ?? this.sourceIdForProvider(provider);
    const driver = this.getOAuthCredits(sourceId);
    const state = this.store.getState();
    const wb = this.store.getWorkbuddySourceState(sourceId);
    const oauthData = driver.getData();
    const freeQuota = driver.getFreeQuota();
    if (oauthData.source !== 'unconfigured') {
      return driver.snapshot(provider, wb, this.store.getPublicSnapshot().cliReady);
    }
    const configured =
      state.routing.allowAgentPickEngine ||
      state.routing.lockedTarget === provider.id ||
      normalizeWorkbuddySourceId(state.routing.lockedTarget) === sourceId;
    const source = wb.quotaSource;
    const usable = wb.enabled && configured && source !== 'unconfigured';
    if (!usable) {
      return {
        providerId: provider.id,
        driver: 'oauth_credits',
        status: 'unconfigured',
        source: 'unconfigured',
        updatedAt: new Date(this.now()).toISOString(),
        freeQuota,
      };
    }
    const spentMonthUsd = wb.activeTaskSpentCredits;
    const warn = wb.creditFuseLimit > 0 && spentMonthUsd >= wb.creditFuseLimit;
    return {
      providerId: provider.id,
      driver: 'oauth_credits',
      status: warn ? 'warn' : 'ok',
      source: 'local_ledger',
      spentMonthUsd,
      ...(wb.creditFuseLimit > 0 ? { budgetWarnUsd: wb.creditFuseLimit } : {}),
      ...(wb.expiringSoon.length ? { expiringSoon: wb.expiringSoon } : {}),
      updatedAt: new Date(this.now()).toISOString(),
      freeQuota,
    };
  }
}

export { WORKBUDDY_SOURCE_CN, WORKBUDDY_SOURCE_INTL, WORKBUDDY_SOURCE_IDS };
