/**
 * HUD visual state arbitration (Contract UI v3.2 §3).
 *
 * Provides the pure `deriveHudVisualTelemetry(snapshot, nowMs)` formula and a
 * stateful tracker that handles the monotonic `settledSeq`, the 400ms
 * anti-flicker minimum run duration, and the 850ms one-shot `settled` phase.
 *
 * Node stdlib only; no I/O, no timers, no Electron.
 */
import type {
  HubFlashEvent,
  HubPublicSnapshot,
  HubState,
  SubagentActivity,
  SubagentAnomaly,
} from './types';

export type CapsuleVisualPhase =
  | 'idle'
  | 'running'
  | 'parallel'
  | 'waiting'
  | 'degraded'
  | 'anomaly_low'
  | 'anomaly_high'
  | 'settled';

export type HudAnomalyLevel = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export type HudDegradedReason = 'fallback' | 'model_cooldown' | 'multiplier_drift';

export interface HudVisualTelemetry {
  phase: CapsuleVisualPhase;
  activeCount: number;
  anomalyLevel: HudAnomalyLevel;
  anomalyCount: number;
  routingLocked: boolean;
  hasPendingTodo: boolean;
  degradedReason?: HudDegradedReason;
  waitingSinceMs?: number;
  settledSeq?: number;
}

export const WAITING_THRESHOLD_MS = 12_000;
export const SETTLED_DURATION_MS = 850;
export const SETTLED_MIN_RUN_MS = 400;
export const SETTLED_ANTI_FLICKER_MS = SETTLED_MIN_RUN_MS;
export const FALLBACK_SIGNAL_TTL_MS = 15_000;

const ENDED_ANOMALY_GRACE_MS = 60_000;

/** Optional runtime signals that are derived outside `HubState`. */
export interface HudVisualSignals {
  fallbackActive?: boolean;
  fallbackAtMs?: number;
  modelCooldown?: boolean;
  multiplierDrift?: boolean;
  multiplierDriftAtMs?: number;
  credentialPaused?: boolean;
  checkinPending?: boolean;
  expiringSoon?: boolean;
  hasPendingTodo?: boolean;
  cliColdStart?: boolean;
  anomalyLevel?: number;
  anomalyCount?: number;
}

export interface HudWorkbuddyQuadLike {
  credentialHealth?: { status?: string };
  checkin?: {
    mode?: 'client_link_only' | 'manual_link' | 'manual_api';
    serverVerified?: boolean;
    localDismissedDate?: string;
    lastAttemptAt?: string;
    blockedUntil?: string;
    lastError?: string;
    claimUrl?: string;
    endpoint?: string;
  };
  modelCooldowns?: Record<string, { untilMs?: number; reason?: string }>;
  expiringSoonCredits?: number | null;
  actionAlerts?: Array<{ code?: string; severity?: string }>;
  totalRemaining?: number | null;
}

export interface HudWorkbuddyModelsLike {
  models?: Array<{ driftDetected?: boolean; driftReason?: string }>;
}

/** Snapshot shape accepted by `deriveHudVisualTelemetry` (plain `HubPublicSnapshot` is assignable). */
export interface HudVisualSnapshot extends HubPublicSnapshot {
  hudSignals?: HudVisualSignals;
  workbuddyQuad?: HudWorkbuddyQuadLike;
  workbuddyModels?: HudWorkbuddyModelsLike;
  lastFlash?: HubFlashEvent;
}

export interface HudVisualStateTrackerOptions {
  now?: () => number;
  waitingThresholdMs?: number;
  settledDurationMs?: number;
  minRunDurationMs?: number;
}

interface ActiveProbe {
  id: string;
  providerId?: string;
  status: 'running' | 'waiting' | 'queued';
  startedAtMs: number;
  lastActivityAtMs: number;
  totalTokens: number;
  isCli: boolean;
  fallbackInLogs: boolean;
}

interface VisualFacts {
  activeCount: number;
  earliestActiveStartedAtMs?: number;
  waitingSinceMs?: number;
  isWaiting: boolean;
  anomalyLevel: HudAnomalyLevel;
  anomalyCount: number;
  routingLocked: boolean;
  hasPendingTodo: boolean;
  degradedReason?: HudDegradedReason;
  recentCompletedDurationMs?: number;
  recentCompletedEndedAtMs?: number;
}

interface ExtractOptions {
  waitingThresholdMs: number;
  settledDurationMs: number;
  minRunDurationMs: number;
}

const DEFAULT_EXTRACT_OPTIONS: ExtractOptions = {
  waitingThresholdMs: WAITING_THRESHOLD_MS,
  settledDurationMs: SETTLED_DURATION_MS,
  minRunDurationMs: SETTLED_MIN_RUN_MS,
};

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function parseIsoMs(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

function clampAnomalyLevel(value: number): HudAnomalyLevel {
  const int = Math.round(Number.isFinite(value) ? value : 0);
  if (int <= 0) return 0;
  if (int >= 6) return 6;
  return int as HudAnomalyLevel;
}

function anomalyLevelOf(anomaly: SubagentAnomaly): HudAnomalyLevel {
  switch (anomaly.kind) {
    case 'retry_storm':
      return 6;
    case 'circuit_broken':
      return 6;
    case 'provider_auth_401':
      return 5;
    case 'tool_loop':
      return 5;
    case 'fatal':
      return 4;
    case 'provider_billing_402':
      return 4;
    case 'hanging':
      return 3;
    case 'provider_rate_limit_429':
      return 2;
    case 'awaiting_approval':
      return 2;
    case 'context_high':
      return 1;
    default: {
      switch (anomaly.severity) {
        case 'urgent_loop':
          return 5;
        case 'fatal_transient':
          return 4;
        case 'hanging':
          return 3;
        case 'blocking':
          return 3;
        case 'context':
          return 1;
        default:
          return 1;
      }
    }
  }
}

function isCliProvider(providerId: string | undefined, cliProviderIds: Set<string>): boolean {
  return Boolean(providerId && cliProviderIds.has(providerId));
}

function hasActiveModelCooldown(state: HubState | undefined, nowMs: number): boolean {
  if (!state || typeof state !== 'object') return false;
  const cooldowns = state.cooldowns;
  if (cooldowns && typeof cooldowns === 'object') {
    for (const entry of Object.values(cooldowns)) {
      if (!entry || typeof entry !== 'object') continue;
      const until = parseIsoMs(entry.until);
      if (until !== undefined && until > nowMs) return true;
    }
  }
  const quotas = state.quotas;
  if (quotas && typeof quotas === 'object') {
    for (const quota of Object.values(quotas)) {
      if (!quota || typeof quota !== 'object') continue;
      if (quota.status === 'cooldown') return true;
      const until = parseIsoMs(quota.cooldownUntil);
      if (until !== undefined && until > nowMs) return true;
    }
  }
  return false;
}

function hasActiveQuadModelCooldown(quad: HudWorkbuddyQuadLike | undefined, nowMs: number): boolean {
  if (!quad || !quad.modelCooldowns || typeof quad.modelCooldowns !== 'object') return false;
  for (const entry of Object.values(quad.modelCooldowns)) {
    if (entry && typeof entry.untilMs === 'number' && entry.untilMs > nowMs) return true;
  }
  return false;
}

const LOW_BALANCE_CNY = 10;
const LOW_BALANCE_USD = 1;
const LOW_WORKBUDDY_CREDITS = 20;
const LOW_ROLLING_5H_REMAINING_PCT = 10;

type QuotaCurrencyKind = 'CNY' | 'USD' | 'CREDITS';

function normalizeQuotaCurrency(value: unknown): QuotaCurrencyKind | undefined {
  if (typeof value !== 'string') return undefined;
  const upper = value.trim().toUpperCase();
  if (upper === 'CNY' || upper === 'RMB' || upper === '\u00a5' || upper === '\uffe5') return 'CNY';
  if (upper === 'USD' || upper === '$') return 'USD';
  if (upper === 'CREDITS' || upper === 'CREDIT' || upper === 'PTS' || upper === 'POINTS') return 'CREDITS';
  return undefined;
}

function defaultQuotaCurrency(providerId: string): QuotaCurrencyKind {
  const id = String(providerId || '').toLowerCase();
  if (
    id === 'workbuddy' ||
    id.startsWith('workbuddy') ||
    id === 'wb-cn' ||
    id === 'wb-intl' ||
    id.startsWith('wb-cn:') ||
    id.startsWith('wb-intl:')
  ) {
    return 'CREDITS';
  }
  if (id === 'deepseek' || id.startsWith('deepseek')) return 'CNY';
  return 'USD';
}

function clampQuotaPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function extractDeepseekStatsBalance(
  deepseekStats: unknown,
): { balance: number; currency: QuotaCurrencyKind } | undefined {
  if (!deepseekStats || typeof deepseekStats !== 'object' || Array.isArray(deepseekStats)) return undefined;
  const root = deepseekStats as Record<string, unknown>;
  const balanceObj =
    root.balance && typeof root.balance === 'object' && !Array.isArray(root.balance)
      ? (root.balance as Record<string, unknown>)
      : root;
  const rawTotal = balanceObj.totalBalance ?? balanceObj.total_balance ?? balanceObj.balance;
  const parsed =
    typeof rawTotal === 'number'
      ? Number.isFinite(rawTotal)
        ? rawTotal
        : undefined
      : typeof rawTotal === 'string' && rawTotal.trim() !== '' && Number.isFinite(Number(rawTotal))
        ? Number(rawTotal)
        : undefined;
  if (parsed === undefined) return undefined;
  return {
    balance: parsed,
    currency: normalizeQuotaCurrency(balanceObj.currency) ?? 'CNY',
  };
}

function extractRolling5hRemainingPct(quota: Record<string, unknown>): number | undefined {
  const values: number[] = [];
  const pushPct = (value: unknown): void => {
    const n = finiteNumber(value);
    if (n !== undefined) values.push(clampQuotaPercent(n));
  };
  const pushFraction = (value: unknown): void => {
    const n = finiteNumber(value);
    if (n !== undefined) values.push(clampQuotaPercent(n * 100));
  };
  const pushRemainingLimit = (remaining: unknown, limit: unknown): void => {
    const r = finiteNumber(remaining);
    const l = finiteNumber(limit);
    if (r !== undefined && l !== undefined && l > 0) values.push(clampQuotaPercent((r / l) * 100));
  };

  pushPct(quota.window5hRemainingPct);
  pushPct(quota.window5hRemainingPercent);
  pushPct(quota.remainingWindow5hPct);
  pushPct(quota.remainingWindow5hPercent);
  pushPct(quota.remaining5hPct);
  pushPct(quota.remaining5hPercent);
  pushPct(quota.rolling5hRemainingPct);
  pushPct(quota.rolling5hRemainingPercent);
  pushPct(quota.fiveHourRemainingPct);
  pushPct(quota.fiveHourRemainingPercent);
  pushFraction(quota.window5hRemainingFraction);
  pushFraction(quota.remainingWindow5hFraction);
  pushFraction(quota.remaining5hFraction);
  pushFraction(quota.fiveHourRemainingFraction);
  pushFraction(quota.rolling5hRemainingFraction);
  pushFraction(quota.remainingFraction);
  pushRemainingLimit(quota.window5hRemaining, quota.window5hLimit ?? quota.limit);
  pushRemainingLimit(quota.fiveHourRemaining, quota.fiveHourLimit ?? quota.window5hLimit ?? quota.limit);
  pushRemainingLimit(quota.rolling5hRemaining, quota.rolling5hLimit ?? quota.limit);
  pushRemainingLimit(
    quota.remaining5h,
    quota.window5hLimit ?? quota.fiveHourLimit ?? quota.rolling5hLimit ?? quota.limit,
  );

  for (const key of [
    'window5h',
    'rolling5hWindow',
    'fiveHourWindow',
    'window5hQuota',
    'rolling5h',
    'fiveHour',
    'rateLimitWindow',
  ]) {
    const nested = quota[key];
    if (!nested || typeof nested !== 'object' || Array.isArray(nested)) continue;
    const obj = nested as Record<string, unknown>;
    pushPct(obj.remainingPct);
    pushPct(obj.remainingPercent);
    pushFraction(obj.remainingFraction);
    pushRemainingLimit(obj.remaining, obj.limit ?? obj.max);
  }

  if (Array.isArray(quota.buckets)) {
    for (const item of quota.buckets) {
      if (!item || typeof item !== 'object') continue;
      const bucket = item as Record<string, unknown>;
      const id = String(bucket.id ?? bucket.bucketId ?? bucket.name ?? '').toLowerCase();
      if (!/(five.?hour|5.?h|rolling)/.test(id)) continue;
      pushPct(bucket.remainingPercent);
      pushPct(bucket.remainingPct);
      pushFraction(bucket.remainingFraction);
      pushRemainingLimit(bucket.remaining, bucket.limit);
    }
  }

  return values.length > 0 ? Math.min(...values) : undefined;
}

interface HudWorkbuddySourceSnapshotLike {
  providerId?: string;
  edition?: string;
  credentialHealth?: { status?: string };
  quad?: HudWorkbuddyQuadLike;
  models?: HudWorkbuddyModelsLike;
}

function normalizeHudWorkbuddySourceKey(providerId: unknown): string | undefined {
  if (typeof providerId !== 'string') return undefined;
  const id = providerId.trim().toLowerCase();
  if (!id) return undefined;
  if (
    id === 'workbuddy-cn' ||
    id === 'wb-cn' ||
    id === 'cn' ||
    id === 'workbuddy' ||
    id === 'workbuddy_cli' ||
    id === 'workbuddy:active'
  ) {
    return 'workbuddy-cn';
  }
  if (id === 'workbuddy-intl' || id === 'wb-intl' || id === 'intl') {
    return 'workbuddy-intl';
  }
  if (
    id.startsWith('workbuddy-cn:') ||
    id.startsWith('wb-cn:') ||
    id.startsWith('cn:') ||
    id.startsWith('workbuddy:')
  ) {
    return 'workbuddy-cn';
  }
  if (id.startsWith('workbuddy-intl:') || id.startsWith('wb-intl:') || id.startsWith('intl:')) {
    return 'workbuddy-intl';
  }
  return undefined;
}

function readHudWorkbuddySourceSnapshots(
  snapshot: HudVisualSnapshot | null | undefined,
): Record<string, HudWorkbuddySourceSnapshotLike> {
  const raw = (snapshot as unknown as { workbuddySources?: unknown } | null | undefined)
    ?.workbuddySources;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return raw as Record<string, HudWorkbuddySourceSnapshotLike>;
}

function readHudWorkbuddySourceSnapshot(
  snapshots: Record<string, HudWorkbuddySourceSnapshotLike>,
  sourceKey: string,
): HudWorkbuddySourceSnapshotLike | undefined {
  if (snapshots[sourceKey]) return snapshots[sourceKey];
  for (const [key, value] of Object.entries(snapshots)) {
    if (normalizeHudWorkbuddySourceKey(key) === sourceKey) return value;
  }
  return undefined;
}

function readHudWorkbuddyState(
  state: HubState | undefined,
  sourceKey: string,
): Record<string, unknown> | undefined {
  const map = (state as unknown as { workbuddySources?: unknown } | undefined)?.workbuddySources;
  if (map && typeof map === 'object' && !Array.isArray(map)) {
    const record = map as Record<string, unknown>;
    if (record[sourceKey] && typeof record[sourceKey] === 'object') {
      return record[sourceKey] as Record<string, unknown>;
    }
    for (const [key, value] of Object.entries(record)) {
      if (normalizeHudWorkbuddySourceKey(key) === sourceKey && value && typeof value === 'object') {
        return value as Record<string, unknown>;
      }
    }
  }
  if (sourceKey === 'workbuddy-cn' && state?.workbuddy && typeof state.workbuddy === 'object') {
    return state.workbuddy as unknown as Record<string, unknown>;
  }
  return undefined;
}

function countLowQuotaIssues(snapshot: HudVisualSnapshot | null | undefined): number {
  if (!snapshot || typeof snapshot !== 'object') return 0;
  const state = snapshot.state;
  const quotasRaw =
    state && state.quotas && typeof state.quotas === 'object'
      ? (state.quotas as Record<string, unknown>)
      : {};
  const providers = Array.isArray(snapshot.providers) ? snapshot.providers : [];
  const providerById = new Map<string, { configured?: boolean }>();
  for (const provider of providers) {
    if (!provider || typeof provider !== 'object') continue;
    const id = (provider as { id?: unknown }).id;
    if (typeof id === 'string' && id) {
      providerById.set(id, provider as { configured?: boolean });
    }
  }
  const disabled = new Set<string>(
    Array.isArray(state?.disabledProviders)
      ? (state?.disabledProviders ?? []).filter((entry): entry is string => typeof entry === 'string')
      : [],
  );
  const isDisabledId = (providerId: string): boolean => {
    if (!providerId) return false;
    if (disabled.has(providerId) || disabled.has(providerId.toLowerCase())) return true;
    const sourceKey = normalizeHudWorkbuddySourceKey(providerId);
    if (!sourceKey) return false;
    for (const entry of disabled) {
      if (normalizeHudWorkbuddySourceKey(entry) === sourceKey) return true;
    }
    return false;
  };
  const isEligible = (providerId: string): boolean => {
    if (!providerId || isDisabledId(providerId)) return false;
    const entry = providerById.get(providerId);
    if (entry) return entry.configured !== false;
    return true;
  };

  const sourceSnapshots = readHudWorkbuddySourceSnapshots(snapshot);
  const hasPerSourceSnapshots = Object.keys(sourceSnapshots).length > 0;
  const providerIds = new Set<string>();
  const workbuddySourceKeys = new Set<string>();
  const addSource = (selector: unknown): void => {
    const key = normalizeHudWorkbuddySourceKey(selector);
    if (key) workbuddySourceKeys.add(key);
  };
  for (const id of Object.keys(quotasRaw)) {
    if (normalizeHudWorkbuddySourceKey(id)) addSource(id);
    else providerIds.add(id);
  }
  if (state?.deepseek && typeof state.deepseek.balanceCny === 'number') providerIds.add('deepseek');
  if (extractDeepseekStatsBalance(snapshot.deepseekStats)) providerIds.add('deepseek');
  if (state?.workbuddy) addSource('workbuddy-cn');
  const stateSources = (state as unknown as { workbuddySources?: unknown } | undefined)
    ?.workbuddySources;
  if (stateSources && typeof stateSources === 'object' && !Array.isArray(stateSources)) {
    for (const key of Object.keys(stateSources as Record<string, unknown>)) addSource(key);
    addSource('workbuddy-cn');
    addSource('workbuddy-intl');
  }
  if (hasPerSourceSnapshots) {
    for (const key of Object.keys(sourceSnapshots)) addSource(key);
  } else if (
    snapshot.workbuddyQuad &&
    (snapshot.workbuddyQuad.totalRemaining === null ||
      typeof snapshot.workbuddyQuad.totalRemaining === 'number')
  ) {
    addSource('workbuddy-cn');
  }

  const aliasesForSource = (sourceKey: string): string[] =>
    sourceKey === 'workbuddy-intl'
      ? ['workbuddy-intl', 'wb-intl', 'intl', 'workbuddy_intl']
      : ['workbuddy-cn', 'workbuddy', 'workbuddy_cli', 'wb-cn', 'cn', 'workbuddy:active'];

  const lookupSourceEntry = (sourceKey: string) => {
    const aliases = aliasesForSource(sourceKey);
    let providerId: string | undefined;
    for (const id of aliases) {
      if (providerById.has(id)) {
        providerId = id;
        break;
      }
    }
    if (!providerId) {
      for (const id of providerById.keys()) {
        if (normalizeHudWorkbuddySourceKey(id) === sourceKey) {
          providerId = id;
          break;
        }
      }
    }
    let quotaKey: string | undefined;
    for (const id of aliases) {
      if (Object.prototype.hasOwnProperty.call(quotasRaw, id)) {
        quotaKey = id;
        break;
      }
    }
    if (!quotaKey) {
      for (const id of Object.keys(quotasRaw)) {
        if (normalizeHudWorkbuddySourceKey(id) === sourceKey) {
          quotaKey = id;
          break;
        }
      }
    }
    const quotaValue = quotaKey ? quotasRaw[quotaKey] : undefined;
    const quota =
      quotaValue && typeof quotaValue === 'object' && !Array.isArray(quotaValue)
        ? (quotaValue as Record<string, unknown>)
        : undefined;
    return {
      quota,
      providerEntry: providerId ? providerById.get(providerId) : undefined,
    };
  };

  let issues = 0;

  for (const providerId of providerIds) {
    if (!isEligible(providerId)) continue;
    const quotaValue = quotasRaw[providerId];
    const quota =
      quotaValue && typeof quotaValue === 'object' && !Array.isArray(quotaValue)
        ? (quotaValue as Record<string, unknown>)
        : undefined;
    if (quota && quota.status === 'unconfigured') {
      const lowerId = providerId.toLowerCase();
      const hasDeepseekFallback =
        lowerId === 'deepseek' &&
        (finiteNumber(state?.deepseek?.balanceCny) !== undefined ||
          extractDeepseekStatsBalance(snapshot.deepseekStats) !== undefined);
      if (!hasDeepseekFallback) continue;
    }

    let balanceIssue = Boolean(quota && quota.status === 'exhausted');
    let balance = quota ? finiteNumber(quota.balance) : undefined;
    let currency: QuotaCurrencyKind | undefined = quota
      ? normalizeQuotaCurrency(quota.currency)
      : undefined;
    if (!currency) currency = defaultQuotaCurrency(providerId);
    if (providerId.toLowerCase() === 'deepseek') {
      if (balance === undefined && state?.deepseek) {
        const dsBalance = finiteNumber(state.deepseek.balanceCny);
        if (dsBalance !== undefined) {
          balance = dsBalance;
          if (!quota || !normalizeQuotaCurrency(quota.currency)) currency = 'CNY';
        }
      }
      if (balance === undefined) {
        const statsBalance = extractDeepseekStatsBalance(snapshot.deepseekStats);
        if (statsBalance) {
          balance = statsBalance.balance;
          const quotaCurrency = quota ? normalizeQuotaCurrency(quota.currency) : undefined;
          currency = quotaCurrency ?? statsBalance.currency;
        }
      }
    }
    if (balance !== undefined) {
      if (currency === 'CNY' && balance < LOW_BALANCE_CNY) balanceIssue = true;
      else if (currency === 'USD' && balance <= LOW_BALANCE_USD) balanceIssue = true;
      else if (currency === 'CREDITS' && balance <= LOW_WORKBUDDY_CREDITS) balanceIssue = true;
    }
    if (balanceIssue) issues += 1;

    if (quota) {
      const remainingPct = extractRolling5hRemainingPct(quota);
      if (remainingPct !== undefined && remainingPct <= LOW_ROLLING_5H_REMAINING_PCT) {
        issues += 1;
      }
    }
  }

  for (const sourceKey of workbuddySourceKeys) {
    if (isDisabledId(sourceKey)) continue;
    const { quota, providerEntry } = lookupSourceEntry(sourceKey);
    if (providerEntry && providerEntry.configured === false) continue;
    if (quota && quota.status === 'unconfigured') continue;
    const wb = readHudWorkbuddyState(state, sourceKey);
    const sourceSnap = readHudWorkbuddySourceSnapshot(sourceSnapshots, sourceKey);
    const quad =
      sourceSnap?.quad ??
      (!hasPerSourceSnapshots && sourceKey === 'workbuddy-cn' ? snapshot.workbuddyQuad : undefined);
    const providerConfigured = providerEntry?.configured === true;
    const rawSource: string = typeof wb?.quotaSource === 'string' ? String(wb.quotaSource) : '';
    const sourceConfigured = rawSource !== '' && rawSource !== 'unconfigured' && rawSource !== 'none';
    const quotaActive = Boolean(quota && quota.status !== 'unconfigured');
    let balanceIssue = Boolean(quota && quota.status === 'exhausted');
    if (
      sourceConfigured ||
      wb?.enabled === true ||
      quotaActive ||
      providerConfigured ||
      rawSource !== 'none'
    ) {
      const creditValues: number[] = [];
      const officialCredits = finiteNumber(wb?.officialCredits);
      const officialConfigured =
        officialCredits !== undefined &&
        (wb?.enabled === true ||
          sourceConfigured ||
          quotaActive ||
          providerConfigured ||
          rawSource !== 'none');
      if (officialConfigured) creditValues.push(officialCredits);
      if (quota) {
        const qBalance = finiteNumber(quota.balance);
        const qCurrency = normalizeQuotaCurrency(quota.currency) ?? 'CREDITS';
        if (qBalance !== undefined) {
          if (qCurrency === 'CREDITS') creditValues.push(qBalance);
          else if (qCurrency === 'CNY' && qBalance < LOW_BALANCE_CNY) balanceIssue = true;
          else if (qCurrency === 'USD' && qBalance <= LOW_BALANCE_USD) balanceIssue = true;
        }
      }
      const quadTotalRemaining = finiteNumber(quad?.totalRemaining);
      if (quad && quadTotalRemaining !== undefined) {
        const quadKnown =
          sourceConfigured ||
          quotaActive ||
          officialCredits !== undefined ||
          quadTotalRemaining > 0 ||
          (Array.isArray((quad as { packages?: unknown[] }).packages) &&
            ((quad as { packages?: unknown[] }).packages?.length ?? 0) > 0);
        if (quadKnown) creditValues.push(quadTotalRemaining);
      }
      if (creditValues.some((value) => value <= LOW_WORKBUDDY_CREDITS)) balanceIssue = true;
    }
    if (balanceIssue) issues += 1;
    if (quota) {
      const remainingPct = extractRolling5hRemainingPct(quota);
      if (remainingPct !== undefined && remainingPct <= LOW_ROLLING_5H_REMAINING_PCT) {
        issues += 1;
      }
    }
  }
  return issues;
}

function extractVisualFacts(
  snapshot: HudVisualSnapshot | null | undefined,
  nowMs: number,
  options: ExtractOptions = DEFAULT_EXTRACT_OPTIONS,
): VisualFacts {
  const signals = snapshot?.hudSignals;
  const state = snapshot?.state;
  const activities: SubagentActivity[] =
    snapshot && Array.isArray(snapshot.activeSubagents) ? snapshot.activeSubagents : [];
  const tasks = state && Array.isArray(state.tasks) ? state.tasks : [];

  // CLI providers are identified from the provider list plus known WorkBuddy ids.
  const cliProviderIds = new Set<string>([
    'workbuddy',
    'workbuddy_cli',
    'workbuddy-cn',
    'workbuddy-intl',
    'wb-cn',
    'wb-intl',
  ]);
  if (snapshot && Array.isArray(snapshot.providers)) {
    for (const provider of snapshot.providers) {
      if (provider && provider.driver === 'cli_subagent' && typeof provider.id === 'string') {
        cliProviderIds.add(provider.id);
      }
    }
  }

  // Active activities + active Hub tasks (deduplicated by id, since TaskManager
  // mirrors taskId as the telemetry activity id).
  const activeById = new Map<string, ActiveProbe>();
  for (const activity of activities) {
    if (!activity || typeof activity !== 'object') continue;
    if (activity.status !== 'running' && activity.status !== 'waiting') continue;
    const id = typeof activity.id === 'string' && activity.id ? activity.id : '';
    if (!id) continue;
    const startedAtMs = finiteNumber(activity.startedAt) ?? nowMs;
    const lastActivityAtMs = finiteNumber(activity.lastActivityAt) ?? startedAtMs;
    const totalTokens =
      finiteNumber(activity.totalTokens) ??
      (finiteNumber(activity.inputTokens) ?? 0) +
        (finiteNumber(activity.outputTokens) ?? 0) +
        (finiteNumber(activity.cacheHitTokens) ?? 0) +
        (finiteNumber(activity.cacheMissTokens) ?? 0);
    const providerId = typeof activity.providerId === 'string' ? activity.providerId : undefined;
    activeById.set(id, {
      id,
      providerId,
      status: activity.status,
      startedAtMs,
      lastActivityAtMs,
      totalTokens,
      isCli: isCliProvider(providerId, cliProviderIds),
      fallbackInLogs: false,
    });
  }

  for (const task of tasks) {
    if (!task || typeof task !== 'object') continue;
    const logs = Array.isArray(task.logs) ? task.logs.slice(-16) : [];
    const hasFallbackLog = logs.some(
      (line) => typeof line === 'string' && /\b(fallback|cooldown)\b/i.test(line),
    );
    const id = typeof task.taskId === 'string' && task.taskId ? task.taskId : '';
    if ((task.status === 'running' || task.status === 'queued') && id) {
      const existing = activeById.get(id);
      if (existing) {
        if (hasFallbackLog) existing.fallbackInLogs = true;
        if (!existing.providerId && typeof task.provider === 'string') {
          existing.providerId = task.provider;
          existing.isCli = isCliProvider(task.provider, cliProviderIds);
        }
      } else {
        const startedAtMs = parseIsoMs(task.startedAt) ?? nowMs;
        const lastActivityAtMs = parseIsoMs(task.updatedAt) ?? startedAtMs;
        const tokens = task.tokens;
        const totalTokens = tokens
          ? (finiteNumber(tokens.input) ?? 0) +
            (finiteNumber(tokens.output) ?? 0) +
            (finiteNumber(tokens.cached) ?? 0) +
            (finiteNumber(tokens.reasoning) ?? 0)
          : 0;
        const providerId = typeof task.provider === 'string' ? task.provider : undefined;
        activeById.set(id, {
          id,
          providerId,
          status: task.status === 'queued' ? 'queued' : 'running',
          startedAtMs,
          lastActivityAtMs,
          totalTokens,
          isCli: isCliProvider(providerId, cliProviderIds),
          fallbackInLogs: hasFallbackLog,
        });
      }
    }
  }

  const activeEntries = Array.from(activeById.values());
  const activeCount = activeEntries.length;
  let earliestActiveStartedAtMs: number | undefined;
  for (const entry of activeEntries) {
    if (earliestActiveStartedAtMs === undefined || entry.startedAtMs < earliestActiveStartedAtMs) {
      earliestActiveStartedAtMs = entry.startedAtMs;
    }
  }

  let waitingSinceMs: number | undefined;
  let cliColdStart = signals?.cliColdStart === true;
  if (activeCount > 0) {
    let maxElapsed = 0;
    for (const entry of activeEntries) {
      const referenceMs = Math.min(entry.lastActivityAtMs, nowMs);
      const elapsed = Math.max(0, nowMs - referenceMs);
      if (elapsed > maxElapsed) maxElapsed = elapsed;
      if (entry.isCli && entry.totalTokens <= 0) {
        cliColdStart = true;
      }
    }
    waitingSinceMs = maxElapsed;
  }
  const isWaiting =
    activeCount > 0 && ((waitingSinceMs ?? 0) >= options.waitingThresholdMs || cliColdStart);

  // Anomaly aggregation from live/recently-ended activities.
  const anomalyById = new Map<string, HudAnomalyLevel>();
  for (const activity of activities) {
    if (!activity || typeof activity !== 'object') continue;
    if (
      activity.status === 'completed' ||
      activity.status === 'aborted' ||
      activity.status === 'recovered'
    ) {
      continue;
    }
    const endedAt = finiteNumber(activity.endedAt);
    if (
      activity.status === 'failed' &&
      endedAt !== undefined &&
      nowMs - endedAt > ENDED_ANOMALY_GRACE_MS
    ) {
      continue;
    }

    let level: HudAnomalyLevel = 0;
    if (activity.anomaly && typeof activity.anomaly === 'object') {
      const anomaly = activity.anomaly;
      const displayExpired =
        typeof anomaly.displayUntil === 'number' && nowMs >= anomaly.displayUntil;
      const flashExpired =
        anomaly.severity === 'hanging' &&
        typeof anomaly.flashUntil === 'number' &&
        nowMs >= anomaly.flashUntil;
      if (!displayExpired && !flashExpired) {
        level = Math.max(level, anomalyLevelOf(anomaly)) as HudAnomalyLevel;
      }
    }
    const retryCount = finiteNumber(activity.retryCount) ?? 0;
    if (retryCount > 0) {
      const retryLevel = clampAnomalyLevel(Math.min(3, Math.ceil(retryCount)));
      if (retryLevel > level) level = retryLevel;
    }
    if (level > 0) {
      const key = typeof activity.id === 'string' && activity.id ? activity.id : `activity-${anomalyById.size}`;
      anomalyById.set(key, Math.max(anomalyById.get(key) ?? 0, level) as HudAnomalyLevel);
    }
  }

  let anomalyCount = anomalyById.size;
  let anomalyLevel: HudAnomalyLevel = 0;
  for (const level of anomalyById.values()) {
    if (level > anomalyLevel) anomalyLevel = level;
  }

  const errorAgentCount = finiteNumber(snapshot?.errorAgentCount) ?? 0;
  if (errorAgentCount > 0) {
    anomalyCount = Math.max(anomalyCount, errorAgentCount);
    if (anomalyLevel === 0) {
      anomalyLevel = clampAnomalyLevel(Math.min(6, Math.max(1, errorAgentCount + 1)));
    }
  }

  const sourceSnapshots = readHudWorkbuddySourceSnapshots(snapshot);
  const sourceSnapEntries = Object.entries(sourceSnapshots)
    .map(([key, value]) => ({ sourceKey: normalizeHudWorkbuddySourceKey(key), value }))
    .filter(
      (entry): entry is { sourceKey: string; value: HudWorkbuddySourceSnapshotLike } =>
        Boolean(entry.sourceKey && entry.value && typeof entry.value === 'object'),
    );
  const quadEntries: Array<{ sourceKey: string; quad: HudWorkbuddyQuadLike }> = [];
  for (const entry of sourceSnapEntries) {
    if (entry.value.quad && typeof entry.value.quad === 'object') {
      quadEntries.push({ sourceKey: entry.sourceKey, quad: entry.value.quad });
    }
  }
  if (!quadEntries.length && snapshot?.workbuddyQuad && typeof snapshot.workbuddyQuad === 'object') {
    quadEntries.push({ sourceKey: 'workbuddy-cn', quad: snapshot.workbuddyQuad });
  }
  const quads = quadEntries.map((entry) => entry.quad);
  const sourceModels = sourceSnapEntries
    .map((entry) => entry.value.models)
    .filter((models): models is HudWorkbuddyModelsLike => Boolean(models));
  const stateWorkbuddySources = (state as unknown as { workbuddySources?: Record<string, { credentialHealth?: { status?: string } }> } | undefined)
    ?.workbuddySources;
  const credentialPaused =
    signals?.credentialPaused === true ||
    quads.some(
      (quad) =>
        quad?.credentialHealth?.status === 'paused' ||
        Boolean(quad?.actionAlerts?.some((alert) => alert?.code === 'credential_paused')),
    ) ||
    sourceSnapEntries.some((entry) => entry.value.credentialHealth?.status === 'paused') ||
    Boolean(
      stateWorkbuddySources &&
        typeof stateWorkbuddySources === 'object' &&
        Object.values(stateWorkbuddySources).some(
          (source) => source?.credentialHealth?.status === 'paused',
        ),
    );
  if (credentialPaused) {
    anomalyCount += 1;
    anomalyLevel = Math.max(anomalyLevel, 5) as HudAnomalyLevel;
  }

  // Degraded reasons: recent fallback, model cooldown, multiplier drift.
  const lastFlash = snapshot?.lastFlash;
  const lastFlashTimestamp = finiteNumber(lastFlash?.timestamp);
  const fallbackFlash =
    lastFlash?.kind === 'fallback' &&
    lastFlashTimestamp !== undefined &&
    nowMs - lastFlashTimestamp >= 0 &&
    nowMs - lastFlashTimestamp < FALLBACK_SIGNAL_TTL_MS;
  const fallbackAt = finiteNumber(signals?.fallbackAtMs);
  const fallbackBySignal =
    signals?.fallbackActive === true ||
    (fallbackAt !== undefined &&
      nowMs - fallbackAt >= 0 &&
      nowMs - fallbackAt < FALLBACK_SIGNAL_TTL_MS) ||
    fallbackFlash;
  const fallbackByLogs = activeEntries.some((entry) => entry.fallbackInLogs);
  const fallbackActive = fallbackBySignal || fallbackByLogs;

  const hasActiveCooldown =
    hasActiveModelCooldown(state, nowMs) ||
    signals?.modelCooldown === true ||
    quads.some((quad) => hasActiveQuadModelCooldown(quad, nowMs));

  const lastFlashDrift =
    lastFlash?.kind === 'warning' &&
    lastFlashTimestamp !== undefined &&
    nowMs - lastFlashTimestamp >= 0 &&
    nowMs - lastFlashTimestamp < FALLBACK_SIGNAL_TTL_MS &&
    /drift|multiplier/i.test(lastFlash.text || '');
  const driftAt = finiteNumber(signals?.multiplierDriftAtMs);
  const driftDetected =
    signals?.multiplierDrift === true ||
    (driftAt !== undefined &&
      nowMs - driftAt >= 0 &&
      nowMs - driftAt < FALLBACK_SIGNAL_TTL_MS) ||
    Boolean(lastFlashDrift) ||
    quads.some((quad) =>
      Boolean(quad?.actionAlerts?.some((alert) => /drift|multiplier/i.test(alert?.code || ''))),
    ) ||
    sourceModels.some((models) =>
      Boolean(models.models?.some((model) => model?.driftDetected === true)),
    ) ||
    Boolean(snapshot?.workbuddyModels?.models?.some((model) => model?.driftDetected === true));

  if (driftDetected) {
    anomalyCount += 1;
    anomalyLevel = Math.max(anomalyLevel, 2) as HudAnomalyLevel;
  }

  // Low balance/quota issues on enabled configured providers raise the red
  // anomaly badge count and floor the anomaly level at 2 (Contract UI v3.4 §2.2).
  const lowQuotaIssues = countLowQuotaIssues(snapshot);
  if (lowQuotaIssues > 0) {
    anomalyCount += lowQuotaIssues;
    anomalyLevel = Math.max(anomalyLevel, 2) as HudAnomalyLevel;
  }

  let degradedReason: HudDegradedReason | undefined;
  if (fallbackActive) degradedReason = 'fallback';
  else if (hasActiveCooldown) degradedReason = 'model_cooldown';
  else if (driftDetected) degradedReason = 'multiplier_drift';

  // Applied signal overrides (used by runtime/tests for explicit anomalies).
  const explicitLevel = finiteNumber(signals?.anomalyLevel);
  if (explicitLevel !== undefined && explicitLevel > 0) {
    anomalyLevel = Math.max(anomalyLevel, clampAnomalyLevel(explicitLevel)) as HudAnomalyLevel;
  }
  const explicitCount = finiteNumber(signals?.anomalyCount);
  if (explicitCount !== undefined && explicitCount > 0) {
    anomalyCount = Math.max(anomalyCount, Math.floor(explicitCount));
  }
  if (anomalyCount > 0 && anomalyLevel === 0) {
    anomalyLevel = 1;
  }

  // Orthogonal routing lock + pending todo modifiers.
  const routing = state?.routing;
  let routingLocked = false;
  if (routing && typeof routing === 'object') {
    if (typeof routing.allowAgentPickEngine === 'boolean') {
      routingLocked = routing.allowAgentPickEngine === false;
    } else if (typeof routing.lockedTarget === 'string') {
      routingLocked = routing.lockedTarget !== '' && routing.lockedTarget !== 'auto';
    }
  }

  let hasPendingTodo = Boolean(
    signals?.checkinPending || signals?.expiringSoon || signals?.hasPendingTodo,
  );
  const wbExpiringSources: Array<{ expiringSoon?: Array<{ amount?: number; daysLeft?: number }> }> = [];
  if (state?.workbuddy) wbExpiringSources.push(state.workbuddy);
  if (stateWorkbuddySources && typeof stateWorkbuddySources === 'object') {
    for (const source of Object.values(stateWorkbuddySources)) {
      if (source && typeof source === 'object') {
        wbExpiringSources.push(source as { expiringSoon?: Array<{ amount?: number; daysLeft?: number }> });
      }
    }
  }
  for (const wbSource of wbExpiringSources) {
    const wbExpiring = wbSource?.expiringSoon;
    if (
      Array.isArray(wbExpiring) &&
      wbExpiring.some((entry) => entry && (finiteNumber(entry.amount) ?? 0) > 0)
    ) {
      hasPendingTodo = true;
      break;
    }
  }
  if (state?.quotas && typeof state.quotas === 'object') {
    for (const quota of Object.values(state.quotas)) {
      if (
        quota &&
        Array.isArray(quota.expiringSoon) &&
        quota.expiringSoon.some((entry) => entry && (finiteNumber(entry.amount) ?? 0) > 0)
      ) {
        hasPendingTodo = true;
        break;
      }
    }
  }
  for (const { sourceKey, quad } of quadEntries) {
    if (!quad) continue;
    if (
      typeof quad.expiringSoonCredits === 'number' &&
      quad.expiringSoonCredits > 0
    ) {
      hasPendingTodo = true;
    }
    const sourceState = readHudWorkbuddyState(state, sourceKey);
    const wbEnabled =
      Boolean(sourceState?.enabled) ||
      (typeof sourceState?.quotaSource === 'string' &&
        sourceState.quotaSource !== 'unconfigured');
    if (
      Array.isArray(quad.actionAlerts) &&
      quad.actionAlerts.some(
        (alert) =>
          alert &&
          (alert.code === 'credits_expiring_soon' ||
            ((wbEnabled || sourceState?.enabled !== false) &&
              (alert.code === 'checkin_unclaimed' || alert.code === 'checkin_pending'))),
      )
    ) {
      hasPendingTodo = true;
    }
  }

  // Pure settled detection from recently completed activities/tasks.
  const recentMinRun = options.minRunDurationMs;
  const recentWindow = options.settledDurationMs;
  let recentCompletedDurationMs: number | undefined;
  let recentCompletedEndedAtMs: number | undefined;
  const considerCompleted = (startedAtMs: number | undefined, endedAtMs: number | undefined): void => {
    if (startedAtMs === undefined || endedAtMs === undefined) return;
    const elapsed = nowMs - endedAtMs;
    if (elapsed < 0 || elapsed >= recentWindow) return;
    const duration = endedAtMs - startedAtMs;
    if (duration < recentMinRun) return;
    if (recentCompletedEndedAtMs === undefined || endedAtMs > recentCompletedEndedAtMs) {
      recentCompletedEndedAtMs = endedAtMs;
      recentCompletedDurationMs = duration;
    }
  };
  for (const activity of activities) {
    if (!activity || typeof activity !== 'object') continue;
    if (
      activity.status !== 'completed' &&
      activity.status !== 'failed' &&
      activity.status !== 'aborted'
    ) {
      continue;
    }
    considerCompleted(finiteNumber(activity.startedAt), finiteNumber(activity.endedAt));
  }
  for (const task of tasks) {
    if (!task || typeof task !== 'object') continue;
    if (task.status !== 'completed' && task.status !== 'failed' && task.status !== 'aborted') {
      continue;
    }
    considerCompleted(parseIsoMs(task.startedAt), parseIsoMs(task.endedAt));
  }

  return {
    activeCount,
    earliestActiveStartedAtMs,
    waitingSinceMs,
    isWaiting,
    anomalyLevel,
    anomalyCount,
    routingLocked,
    hasPendingTodo,
    degradedReason,
    recentCompletedDurationMs,
    recentCompletedEndedAtMs,
  };
}

function pickPhaseFromFacts(facts: VisualFacts, settledActive: boolean): CapsuleVisualPhase {
  if (facts.anomalyLevel >= 4) return 'anomaly_high';
  if (facts.anomalyLevel >= 1) return 'anomaly_low';
  if (facts.activeCount > 0 && facts.degradedReason) return 'degraded';
  if (facts.isWaiting) return 'waiting';
  if (facts.activeCount >= 2) return 'parallel';
  if (facts.activeCount === 1) return 'running';
  if (settledActive) return 'settled';
  return 'idle';
}

/**
 * Pure HUD visual-telemetry derivation (Contract UI v3.2 §3).
 * Strict priority: anomaly_high > anomaly_low > degraded > waiting > parallel >
 * running > settled > idle.
 */
export function deriveHudVisualTelemetry(
  snapshot: HubPublicSnapshot | HudVisualSnapshot | null | undefined,
  nowMs: number = Date.now(),
): HudVisualTelemetry {
  const at = finiteNumber(nowMs) ?? Date.now();
  if (!snapshot || typeof snapshot !== 'object') {
    return {
      phase: 'idle',
      activeCount: 0,
      anomalyLevel: 0,
      anomalyCount: 0,
      routingLocked: false,
      hasPendingTodo: false,
    };
  }

  const visualSnapshot = snapshot as HudVisualSnapshot;
  const facts = extractVisualFacts(visualSnapshot, at, DEFAULT_EXTRACT_OPTIONS);
  const pureSettled =
    facts.recentCompletedDurationMs !== undefined &&
    facts.recentCompletedDurationMs >= SETTLED_MIN_RUN_MS &&
    facts.recentCompletedEndedAtMs !== undefined &&
    at - facts.recentCompletedEndedAtMs >= 0 &&
    at - facts.recentCompletedEndedAtMs < SETTLED_DURATION_MS;
  const phase = pickPhaseFromFacts(facts, pureSettled);

  const prevSeq = finiteNumber(snapshot.visualState?.settledSeq);
  const settledSeq = prevSeq !== undefined ? prevSeq : phase === 'settled' ? 1 : undefined;

  return {
    phase,
    activeCount: facts.activeCount,
    anomalyLevel: facts.anomalyLevel,
    anomalyCount: facts.anomalyCount,
    routingLocked: facts.routingLocked,
    hasPendingTodo: facts.hasPendingTodo,
    ...(facts.degradedReason ? { degradedReason: facts.degradedReason } : {}),
    ...(facts.activeCount > 0 && facts.waitingSinceMs !== undefined
      ? { waitingSinceMs: facts.waitingSinceMs }
      : {}),
    ...(settledSeq !== undefined ? { settledSeq } : {}),
  };
}

/**
 * Stateful tracker for HUD visual telemetry.
 *
 * - Tracks monotonic `settledSeq` (increments on >=400ms run end or anomaly clear).
 * - Anti-flicker: sub-400ms runs never trigger `settled`.
 * - `settled` lasts 850ms as a one-shot and is cancelled immediately by any new
 *   task or anomaly.
 */
export class HudVisualStateTracker {
  private readonly now: () => number;
  private readonly waitingThresholdMs: number;
  private readonly settledDurationMs: number;
  private readonly minRunDurationMs: number;

  private initialized = false;
  private lastAnomalyCount = 0;
  private lastActiveCount = 0;
  private runStartedAtMs: number | null = null;
  private settledSeq = 0;
  private settledAtMs: number | null = null;
  private handledCompletedEndedAtMs: number | null = null;
  private lastTelemetry?: HudVisualTelemetry;

  constructor(options: HudVisualStateTrackerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.waitingThresholdMs =
      typeof options.waitingThresholdMs === 'number' && options.waitingThresholdMs >= 0
        ? options.waitingThresholdMs
        : WAITING_THRESHOLD_MS;
    this.settledDurationMs =
      typeof options.settledDurationMs === 'number' && options.settledDurationMs >= 0
        ? options.settledDurationMs
        : SETTLED_DURATION_MS;
    this.minRunDurationMs =
      typeof options.minRunDurationMs === 'number' && options.minRunDurationMs >= 0
        ? options.minRunDurationMs
        : SETTLED_MIN_RUN_MS;
  }

  update(
    snapshot: HubPublicSnapshot | HudVisualSnapshot | null | undefined,
    nowMs?: number,
  ): HudVisualTelemetry {
    const at = finiteNumber(nowMs) ?? this.now();
    const facts = extractVisualFacts(snapshot as HudVisualSnapshot | null | undefined, at, {
      waitingThresholdMs: this.waitingThresholdMs,
      settledDurationMs: this.settledDurationMs,
      minRunDurationMs: this.minRunDurationMs,
    });

    // Cancel settled immediately on new task/anomaly; otherwise expire after window.
    if (facts.activeCount > 0 || facts.anomalyCount > 0) {
      this.settledAtMs = null;
    } else if (this.settledAtMs !== null && at - this.settledAtMs >= this.settledDurationMs) {
      this.settledAtMs = null;
    }

    let shouldSettle = false;
    let settleAtMs: number | null = null;

    // Track run lifecycle for the >=400ms run-end settled transition.
    if (facts.activeCount > 0) {
      if (this.runStartedAtMs === null) {
        const earliest = facts.earliestActiveStartedAtMs;
        this.runStartedAtMs = earliest !== undefined && earliest <= at ? earliest : at;
      }
    } else if (this.runStartedAtMs !== null) {
      const recentEnd = facts.recentCompletedEndedAtMs;
      const endMs =
        recentEnd !== undefined && recentEnd >= this.runStartedAtMs && recentEnd <= at
          ? recentEnd
          : at;
      const runDuration = Math.max(0, endMs - this.runStartedAtMs);
      this.runStartedAtMs = null;
      if (runDuration >= this.minRunDurationMs) {
        shouldSettle = true;
        settleAtMs = endMs;
        this.handledCompletedEndedAtMs = recentEnd ?? endMs;
      }
    }

    // Anomaly clearing to 0 increments settledSeq and enters settled when idle.
    const anomalyCleared =
      this.initialized && this.lastAnomalyCount > 0 && facts.anomalyCount === 0;
    if (anomalyCleared) {
      if (!shouldSettle) {
        shouldSettle = true;
        if (facts.activeCount === 0) settleAtMs = at;
      }
    }

    if (shouldSettle) {
      this.settledSeq += 1;
      if (settleAtMs !== null) {
        this.settledAtMs = settleAtMs;
      }
    }

    // Detect an already-completed qualifying run observed without a prior active update
    // (e.g., tracker constructed while a recent completed activity is still retained).
    const recentEnd = facts.recentCompletedEndedAtMs;
    const recentDuration = facts.recentCompletedDurationMs;
    if (
      !shouldSettle &&
      facts.activeCount === 0 &&
      facts.anomalyCount === 0 &&
      this.settledAtMs === null &&
      recentEnd !== undefined &&
      recentDuration !== undefined &&
      recentDuration >= this.minRunDurationMs &&
      recentEnd !== this.handledCompletedEndedAtMs &&
      at - recentEnd >= 0 &&
      at - recentEnd < this.settledDurationMs
    ) {
      this.settledSeq += 1;
      this.settledAtMs = recentEnd;
      this.handledCompletedEndedAtMs = recentEnd;
    }

    if (this.settledAtMs !== null && at - this.settledAtMs >= this.settledDurationMs) {
      this.settledAtMs = null;
    }

    const phase = pickPhaseFromFacts(facts, this.settledAtMs !== null);
    const telemetry: HudVisualTelemetry = {
      phase,
      activeCount: facts.activeCount,
      anomalyLevel: facts.anomalyLevel,
      anomalyCount: facts.anomalyCount,
      routingLocked: facts.routingLocked,
      hasPendingTodo: facts.hasPendingTodo,
      ...(facts.degradedReason ? { degradedReason: facts.degradedReason } : {}),
      ...(facts.activeCount > 0 && facts.waitingSinceMs !== undefined
        ? { waitingSinceMs: facts.waitingSinceMs }
        : {}),
      settledSeq: this.settledSeq,
    };

    this.initialized = true;
    this.lastActiveCount = facts.activeCount;
    this.lastAnomalyCount = facts.anomalyCount;
    this.lastTelemetry = telemetry;
    return telemetry;
  }

  /** Returns the most recent telemetry snapshot, if `update()` has been called. */
  getTelemetry(): HudVisualTelemetry | undefined {
    return this.lastTelemetry;
  }

  /** Alias for `getTelemetry()`. */
  getState(): HudVisualTelemetry | undefined {
    return this.lastTelemetry;
  }

  /** Current monotonic settled sequence counter. */
  getSettledSeq(): number {
    return this.settledSeq;
  }

  reset(): void {
    this.initialized = false;
    this.lastAnomalyCount = 0;
    this.lastActiveCount = 0;
    this.runStartedAtMs = null;
    this.settledSeq = 0;
    this.settledAtMs = null;
    this.handledCompletedEndedAtMs = null;
    this.lastTelemetry = undefined;
  }
}

export function createHudVisualStateTracker(
  options: HudVisualStateTrackerOptions = {},
): HudVisualStateTracker {
  return new HudVisualStateTracker(options);
}

/** Short alias for `createHudVisualStateTracker`. */
export function createHudVisualTracker(
  options: HudVisualStateTrackerOptions = {},
): HudVisualStateTracker {
  return new HudVisualStateTracker(options);
}
