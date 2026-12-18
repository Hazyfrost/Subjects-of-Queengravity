import {
  HubFlashEvent,
  HubPublicSnapshot,
  HudVisualTelemetry,
  ProviderQuotaSnapshot,
  Stats,
  SubagentActivity,
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_IDS,
  balanceText,
  clampVisualCount,
  esc,
  formatTokens,
  hudLookupProviderEntry,
  hudProviderIdsMatch,
  isWorkbuddyProviderId,
  providerShortLabel,
  resolveVisualState,
  shortName,
  sourceIdForHudWorkbuddy,
} from './types';
import { formatTokenSpeed } from './overviewPanel';

export interface CapsuleSlot {
  id: string;
  html: string;
}

export interface CapsuleRenderState {
  stats: Stats | null;
  snapshot: HubPublicSnapshot | null;
  flash: HubFlashEvent | null;
  now: number;
  /** Active HUD theme (contract_ui_v3.2 §4.2 `.ag-capsule[data-theme]`). */
  theme?: 'light' | 'dark';
  /** Optional pre-resolved visual telemetry to avoid per-render fallback work. */
  visualState?: HudVisualTelemetry;
}

export const FLASH_DURATION_MS = 1500;

/** contract_v2 §6 — what the capsule should focus on right now. */
export interface CapsuleFocus {
  /** Which activity (if any) the capsule is focused on. */
  activity?: SubagentActivity;
  /** Provider id the capsule is showing (always set). */
  providerId: string;
  /** Why this focus was chosen — useful for tests / debugging. */
  reason:
    | 'deepseek_running'
    | 'anomaly'
    | 'running'
    | 'last_session_burn'
    | 'default';
  /** Number of parallel running/waiting activities (for the `+N` badge). */
  parallelCount: number;
}

function parseBalanceNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function formatBalanceValue(value: number, currency: string): string {
  const upper = String(currency || '').trim().toUpperCase();
  const sym = upper === 'CNY' || upper === 'RMB' ? '\u00a5' : upper === 'EUR' ? '\u20ac' : upper === 'USD' ? '$' : '';
  return `${sym}${value.toFixed(Math.abs(value) >= 100 ? 0 : 2)}`;
}

interface BalanceCandidate {
  value: number;
  currency: string;
  timestamp?: number;
}

function extractDeepseekStatsBalance(snapshot: HubPublicSnapshot | null): BalanceCandidate | undefined {
  const raw = snapshot?.deepseekStats;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const root = raw as Record<string, unknown>;
  const summary =
    root.balance && typeof root.balance === 'object' && !Array.isArray(root.balance)
      ? (root.balance as Record<string, unknown>)
      : root;
  const value = parseBalanceNumber(
    summary.totalBalance ?? summary.total_balance ?? summary.balance ?? root.totalBalance,
  );
  if (value === undefined) return undefined;
  const currency =
    typeof summary.currency === 'string' && summary.currency.trim()
      ? summary.currency.trim().toUpperCase()
      : 'CNY';
  const tsRaw = summary.fetchedAt ?? summary.updatedAt;
  const ts =
    typeof tsRaw === 'number' && Number.isFinite(tsRaw)
      ? tsRaw
      : typeof tsRaw === 'string'
        ? Date.parse(tsRaw)
        : undefined;
  return { value, currency, ...(ts !== undefined && Number.isFinite(ts) ? { timestamp: ts } : {}) };
}

function resolveDeepseekLiveBalance(
  snapshot: HubPublicSnapshot | null,
  stats: Stats | null,
): BalanceCandidate | undefined {
  const quota = snapshot?.state?.quotas?.['deepseek'];
  const quotaCandidate: BalanceCandidate | undefined =
    quota && quota.status !== 'unconfigured' && typeof quota.balance === 'number' && Number.isFinite(quota.balance)
      ? {
          value: quota.balance,
          currency: (quota.currency || 'CNY').toUpperCase(),
          ...(quota.updatedAt && Number.isFinite(Date.parse(quota.updatedAt))
            ? { timestamp: Date.parse(quota.updatedAt) }
            : {}),
        }
      : undefined;
  const statsCandidate = extractDeepseekStatsBalance(snapshot);
  let fresh: BalanceCandidate | undefined;
  if (statsCandidate && quotaCandidate) {
    if (
      statsCandidate.timestamp !== undefined &&
      quotaCandidate.timestamp !== undefined &&
      statsCandidate.timestamp !== quotaCandidate.timestamp
    ) {
      fresh = statsCandidate.timestamp > quotaCandidate.timestamp ? statsCandidate : quotaCandidate;
    } else {
      fresh = statsCandidate;
    }
  } else {
    fresh = statsCandidate ?? quotaCandidate;
  }
  if (fresh) return fresh;
  const cny = snapshot?.state?.deepseek?.balanceCny;
  if (typeof cny === 'number' && Number.isFinite(cny)) {
    return { value: cny, currency: 'CNY' };
  }
  const legacy = stats?.balance;
  if (legacy && legacy.isAvailable !== false) {
    const value = parseBalanceNumber(legacy.totalBalance);
    if (value !== undefined) {
      return { value, currency: (legacy.currency || 'CNY').toUpperCase() };
    }
  }
  return undefined;
}

/** Core quota one-liner for a provider (LED-free, capsule sized). */
export function coreQuota(snapshot: HubPublicSnapshot | null, providerId: string): string {
  if (!snapshot) return '';
  const quota: ProviderQuotaSnapshot | undefined = hudLookupProviderEntry(
    snapshot.state.quotas,
    providerId,
  );
  if (
    quota &&
    quota.status !== 'unconfigured' &&
    typeof quota.balance === 'number' &&
    Number.isFinite(quota.balance)
  ) {
    const sym = quota.currency === 'CNY' ? '\u00a5' : quota.currency === 'EUR' ? '\u20ac' : '$';
    return `${sym}${quota.balance.toFixed(quota.balance >= 100 ? 0 : 2)}`;
  }
  if (providerId === 'deepseek') {
    const live = resolveDeepseekLiveBalance(snapshot, null);
    if (live) return formatBalanceValue(live.value, live.currency);
  }
  if (!quota || quota.status === 'unconfigured') return '';
  if (typeof quota.remainingToday === 'number') {
    const limit = quota.dailyLimit;
    return limit ? `${quota.remainingToday}/${limit}` : String(quota.remainingToday);
  }
  if (typeof quota.spentTodayUsd === 'number') return `$${quota.spentTodayUsd.toFixed(2)}`;
  return '';
}

/** Dynamic primary provider: active task wins, then locked target, else DeepSeek. */
export function primaryProviderId(snapshot: HubPublicSnapshot | null): string {
  if (!snapshot) return 'deepseek';
  const running = snapshot.state.tasks.filter((t) => t.status === 'running');
  const last = running.length ? running[running.length - 1] : null;
  if (last?.provider) {
    const matched = snapshot.providers.find((p) => p.id === last.provider) ??
      snapshot.providers.find((p) => hudProviderIdsMatch(p.id, last.provider));
    return matched?.id ?? last.provider;
  }
  const locked = snapshot.state.routing.lockedTarget || '';
  const head = locked.split(':')[0];
  if (head) {
    const matched = snapshot.providers.find((p) => p.id === head) ??
      snapshot.providers.find((p) => hudProviderIdsMatch(p.id, head));
    if (matched) return matched.id;
  }
  return 'deepseek';
}

function quotaText(snapshot: HubPublicSnapshot | null, stats: Stats | null, providerId: string): string {
  if (providerId === 'deepseek') {
    const live = resolveDeepseekLiveBalance(snapshot, stats);
    if (live) return formatBalanceValue(live.value, live.currency);
  }
  return coreQuota(snapshot, providerId);
}

/** Legacy capsule text, preserved verbatim for the no-hub fallback path. */
export function legacyCapsuleHtml(stats: Stats): string {
  const low = (stats.balance?.isAvailable ?? false) && parseFloat(stats.balance?.totalBalance ?? '') < 10;
  const dot = low ? '#f87171' : '#4ade80';
  return (
    `<span class="agy-ds-dot" style="background:${dot}"></span>` +
    `<span class="agy-ds-text">DS ${esc(balanceText(stats.balance))} \u00b7 0 tok/s \u00b7 Day ${esc(
      formatTokens(stats.today.totalTokens),
    )}</span>`
  );
}

function slotHtmlFromLeaves(
  providerId: string,
  label: string,
  modelText: string,
  quota: string,
): string {
  return (
    `<span class="agy-hub-slot" data-agy-hub-slot="${esc(providerId)}">` +
    `<span class="agy-hub-name">${esc(label)}</span>` +
    (modelText ? ` <span class="agy-hub-model">${esc(modelText)}</span>` : '') +
    (quota ? ` <span class="agy-hub-quota">${esc(quota)}</span>` : '') +
    `</span>`
  );
}

export function isLowBalance(stats: Stats | null): boolean {
  return (stats?.balance?.isAvailable ?? false) && parseFloat(stats?.balance?.totalBalance ?? '') < 10;
}

export function hasExpiringCredits(snapshot: HubPublicSnapshot | null): boolean {
  const lists = [
    snapshot?.state.workbuddy?.expiringSoon ?? [],
    ...WORKBUDDY_SOURCE_IDS.map((sourceId) => snapshot?.state.workbuddySources?.[sourceId]?.expiringSoon ?? []),
  ];
  return lists.some((list) => list.some((entry) => entry.daysLeft <= 7 && entry.amount > 0));
}

export function isFlashActive(flash: HubFlashEvent | null, now: number): boolean {
  return !!flash && now - flash.timestamp < FLASH_DURATION_MS;
}

/* ------------------------------------------------------------------ */
/* contract_v2 §6 — capsule smart focus + red-flash detection          */
/* ------------------------------------------------------------------ */

function isLive(activity: SubagentActivity): boolean {
  return activity.status === 'running' || activity.status === 'waiting';
}

/** An anomaly is "active" while it has not been cleared and (if it has a
 *  `displayUntil`) that deadline has not passed. */
function isAnomalyActive(activity: SubagentActivity, now: number): boolean {
  const anomaly = activity.anomaly;
  if (!anomaly) return false;
  if (typeof anomaly.displayUntil === 'number' && now >= anomaly.displayUntil) return false;
  return true;
}

/** Ended red-flash grace period: stale ended activities stop flashing red. */
const ENDED_FLASH_GRACE_MS = 60_000;

/** Completed/aborted activities are self-resolved — never surface their anomaly. */
function isTerminalQuiet(activity: SubagentActivity): boolean {
  return activity.status === 'completed' || activity.status === 'aborted';
}

/** An ended activity that is older than the 60s retention window is stale. */
function isEndedStale(activity: SubagentActivity, now: number): boolean {
  return typeof activity.endedAt === 'number' && now - activity.endedAt > ENDED_FLASH_GRACE_MS;
}

/** Higher tok/s wins; tie-break on totalTokens. */
function pickFastest(list: SubagentActivity[]): SubagentActivity | undefined {
  let best: SubagentActivity | undefined;
  for (const activity of list) {
    if (!best) {
      best = activity;
      continue;
    }
    const aSpeed = activity.tokensPerSec ?? 0;
    const bSpeed = best.tokensPerSec ?? 0;
    if (aSpeed > bSpeed) {
      best = activity;
    } else if (aSpeed === bSpeed && activity.totalTokens > best.totalTokens) {
      best = activity;
    }
  }
  return best;
}

/** Tier ranking for anomaly focus (lower = higher priority). */
function anomalyTier(activity: SubagentActivity, now: number): number {
  const anomaly = activity.anomaly;
  if (!anomaly) return Number.POSITIVE_INFINITY;
  switch (anomaly.severity) {
    case 'urgent_loop':
      return 1;
    case 'blocking':
      return 2;
    case 'hanging':
      // hanging is only focus-worthy while its 10s flash window is live.
      return typeof anomaly.flashUntil === 'number' && now < anomaly.flashUntil ? 2 : Number.POSITIVE_INFINITY;
    case 'context':
      return 3;
    case 'fatal_transient':
      return typeof anomaly.displayUntil === 'number' && now < anomaly.displayUntil
        ? 4
        : Number.POSITIVE_INFINITY;
    default:
      return Number.POSITIVE_INFINITY;
  }
}

function finiteNonNeg(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

interface CapsuleProviderCandidate {
  id: string;
  tokensPerSec: number;
  activeCount: number;
  runTokens: number;
  anomalyTier: number;
}

function isBetterCapsuleProvider(a: CapsuleProviderCandidate, b: CapsuleProviderCandidate): boolean {
  if (a.tokensPerSec !== b.tokensPerSec) return a.tokensPerSec > b.tokensPerSec;
  if (a.activeCount !== b.activeCount) return a.activeCount > b.activeCount;
  if (a.runTokens !== b.runTokens) return a.runTokens > b.runTokens;
  return a.anomalyTier < b.anomalyTier;
}

/**
 * Contract UI v3.3 §2.2 — Single-Source Capsule provider selection.
 *
 * Among running/active providers, pick the one with the highest `tokensPerSec`
 * (tie-break by `activeCount`, then `runTokens`). When idle, default to
 * `'deepseek'` (falling back to the first visible provider if deepseek is absent).
 */
export function selectCapsuleProvider(snapshot: HubPublicSnapshot | null, now = 0): string {
  if (!snapshot) return 'deepseek';

  const statsById = snapshot.providerStats ?? {};
  const liveByProvider = new Map<string, { tokensPerSec: number; activeCount: number; runTokens: number }>();
  const touch = (id: string) => {
    let agg = liveByProvider.get(id);
    if (!agg) {
      agg = { tokensPerSec: 0, activeCount: 0, runTokens: 0 };
      liveByProvider.set(id, agg);
    }
    return agg;
  };

  const activities = snapshot.activeSubagents ?? [];
  for (const activity of activities) {
    if (!activity?.providerId || !isLive(activity)) continue;
    const agg = touch(activity.providerId);
    agg.activeCount += 1;
    agg.tokensPerSec += finiteNonNeg(activity.tokensPerSec);
    agg.runTokens += finiteNonNeg(activity.totalTokens);
  }

  for (const task of snapshot.state?.tasks ?? []) {
    if (task?.status !== 'running' || !task.provider) continue;
    touch(task.provider).activeCount += 1;
  }

  const candidateIds = new Set<string>();
  for (const [id, stat] of Object.entries(statsById)) {
    if (!id || !stat) continue;
    if (finiteNonNeg(stat.activeCount) > 0) candidateIds.add(id);
  }
  for (const [id, agg] of liveByProvider) {
    if (agg.activeCount > 0) candidateIds.add(id);
  }

  let best: CapsuleProviderCandidate | undefined;
  for (const id of candidateIds) {
    const stat = hudLookupProviderEntry(statsById, id);
    const agg = liveByProvider.get(id);
    let bestAnomalyTier = Number.POSITIVE_INFINITY;
    for (const activity of activities) {
      if (!hudProviderIdsMatch(activity?.providerId, id)) continue;
      if (isTerminalQuiet(activity) || !isAnomalyActive(activity, now)) continue;
      const tier = anomalyTier(activity, now);
      if (tier < bestAnomalyTier) bestAnomalyTier = tier;
    }
    const candidate: CapsuleProviderCandidate = {
      id,
      tokensPerSec:
        stat && typeof stat.tokensPerSec === 'number' && Number.isFinite(stat.tokensPerSec)
          ? Math.max(0, stat.tokensPerSec)
          : (agg?.tokensPerSec ?? 0),
      activeCount:
        stat && typeof stat.activeCount === 'number' && Number.isFinite(stat.activeCount)
          ? Math.max(0, stat.activeCount)
          : (agg?.activeCount ?? 0),
      runTokens:
        stat && typeof stat.runTokens === 'number' && Number.isFinite(stat.runTokens)
          ? Math.max(0, stat.runTokens)
          : (agg?.runTokens ?? 0),
      anomalyTier: bestAnomalyTier,
    };
    if (!best || isBetterCapsuleProvider(candidate, best)) best = candidate;
  }
  if (best) return best.id;

  // Idle — default to deepseek, falling back to the first visible provider if absent.
  const providers = snapshot.providers ?? [];
  if (providers.length > 0) {
    if (providers.some((p) => p?.id === 'deepseek')) return 'deepseek';
    const firstVisible = providers.find((p) => p?.id);
    if (firstVisible) return firstVisible.id;
  }
  return 'deepseek';
}

/**
 * contract_v2 §6 + contract_ui_v3.3 §2.2 — pick what the capsule should show:
 *   1. running/waiting activity for the selected single-source provider (fastest if several)
 *   2. active anomaly (tiered: urgent_loop > blocking/hanging > context > fatal_transient)
 *   3. any running/waiting activity fallback
 *   4. lastSessionTopBurn
 *   5. default
 * The `providerId` always follows §2.2 single-source selection: highest tokensPerSec
 * among active providers (tie-break activeCount then runTokens), else idle deepseek.
 */
export function selectCapsuleFocus(snapshot: HubPublicSnapshot | null, now: number): CapsuleFocus {
  const activities = snapshot?.activeSubagents ?? [];
  const live = activities.filter(isLive);
  const parallelCount = live.length;

  if (!snapshot) {
    return { providerId: 'deepseek', reason: 'default', parallelCount };
  }

  const providerId = selectCapsuleProvider(snapshot, now);

  // 1) Running/waiting activity for the selected provider.
  const providerLive = live.filter((a) => hudProviderIdsMatch(a.providerId, providerId));
  if (providerLive.length > 0) {
    const activity = pickFastest(providerLive);
    if (activity && activity.anomaly && isAnomalyActive(activity, now)) {
      return { activity, providerId, reason: 'anomaly', parallelCount };
    }
    return {
      activity,
      providerId,
      reason: providerId === 'deepseek' ? 'deepseek_running' : 'running',
      parallelCount,
    };
  }

  // 2) Active anomaly — pick the highest-priority tier.
  let bestAnomaly: SubagentActivity | undefined;
  let bestTier = Number.POSITIVE_INFINITY;
  for (const activity of activities) {
    if (isTerminalQuiet(activity)) continue;
    if (!isAnomalyActive(activity, now)) continue;
    const tier = anomalyTier(activity, now);
    if (tier < bestTier) {
      bestTier = tier;
      bestAnomaly = activity;
    }
  }
  if (bestAnomaly) {
    return {
      activity: bestAnomaly,
      providerId,
      reason: 'anomaly',
      parallelCount,
    };
  }

  // 3) Any running/waiting activity fallback.
  if (live.length > 0) {
    const activity = pickFastest(live);
    return {
      activity,
      providerId,
      reason: providerId === 'deepseek' ? 'deepseek_running' : 'running',
      parallelCount,
    };
  }

  // 4) Last session top burn.
  const topBurn = snapshot.lastSessionTopBurn;
  if (topBurn) {
    return { providerId, reason: 'last_session_burn', parallelCount };
  }

  // 5) Default.
  return { providerId, reason: 'default', parallelCount };
}

/**
 * contract_v2 §6 — red flash when any activity has a continuous
 * `urgent_loop` / `blocking` anomaly, or a `hanging` anomaly still inside its
 * 10-second `flashUntil` window.
 */
export function shouldFlashRed(snapshot: HubPublicSnapshot | null, now: number): boolean {
  const activities = snapshot?.activeSubagents ?? [];
  for (const activity of activities) {
    if (isTerminalQuiet(activity) || isEndedStale(activity, now)) continue;
    const anomaly = activity.anomaly;
    if (!anomaly) continue;
    if (anomaly.severity === 'urgent_loop' || anomaly.severity === 'blocking') return true;
    if (
      anomaly.severity === 'hanging' &&
      typeof anomaly.flashUntil === 'number' &&
      now < anomaly.flashUntil
    ) {
      return true;
    }
  }
  return false;
}

/** Short human label for the focused activity's anomaly (capsule-sized). */
function anomalyLabel(activity: SubagentActivity | undefined): string {
  const anomaly = activity?.anomaly;
  if (!anomaly) return '';
  switch (anomaly.kind) {
    case 'tool_loop':
      return 'loop';
    case 'retry_storm':
      return 'retry';
    case 'hanging':
      return 'hang';
    case 'awaiting_approval':
      return 'approve';
    case 'provider_auth_401':
      return '401';
    case 'provider_billing_402':
      return '402';
    case 'provider_rate_limit_429':
      return '429';
    case 'context_high':
      return 'ctx';
    case 'fatal':
      return 'fatal';
    case 'circuit_broken':
      return 'circuit';
    default:
      return '';
  }
}

/** Map a degraded reason to a compact capsule badge label. */
function degradedBadgeText(reason: HudVisualTelemetry['degradedReason'] | undefined): string {
  switch (reason) {
    case 'fallback':
      return 'fallback';
    case 'model_cooldown':
      return 'cool';
    case 'multiplier_drift':
      return 'drift';
    default:
      return 'degraded';
  }
}

/**
 * Live token consumption rate for the capsule (`tok/s`). Prefers the sum of live
 * running/waiting activities, then snapshot-level rate, then the focused activity
 * or active primary provider stats. Idle defaults to `0 tok/s`.
 */
function resolveCapsuleRate(
  snapshot: HubPublicSnapshot | null,
  focus: CapsuleFocus,
  providerId: string,
): number {
  if (!snapshot) return 0;
  let liveSum = 0;
  for (const activity of snapshot.activeSubagents ?? []) {
    if (!activity || (activity.status !== 'running' && activity.status !== 'waiting')) continue;
    if (
      typeof activity.tokensPerSec === 'number' &&
      Number.isFinite(activity.tokensPerSec) &&
      activity.tokensPerSec > 0
    ) {
      liveSum += activity.tokensPerSec;
    }
  }
  if (liveSum > 0) return liveSum;
  const snapSpeed = snapshot.tokensPerSec;
  if (typeof snapSpeed === 'number' && Number.isFinite(snapSpeed) && snapSpeed > 0) return snapSpeed;
  const focusSpeed = focus.activity?.tokensPerSec;
  if (
    typeof focusSpeed === 'number' &&
    Number.isFinite(focusSpeed) &&
    focusSpeed > 0
  ) {
    return focusSpeed;
  }
  const providerStat = hudLookupProviderEntry(snapshot.providerStats, providerId);
  if (
    providerStat &&
    typeof providerStat.tokensPerSec === 'number' &&
    Number.isFinite(providerStat.tokensPerSec) &&
    providerStat.tokensPerSec > 0 &&
    (providerStat.activeCount ?? 0) > 0
  ) {
    return providerStat.tokensPerSec;
  }
  return 0;
}

function resolveCapsuleTodayTokens(
  snapshot: HubPublicSnapshot | null,
  stats: Stats | null,
  providerId: string,
): number {
  const fromWindow = hudLookupProviderEntry(snapshot?.windowStats?.byProvider, providerId)?.today?.tokens;
  if (typeof fromWindow === 'number' && Number.isFinite(fromWindow) && fromWindow >= 0) {
    return fromWindow;
  }
  const fromProvider = hudLookupProviderEntry(snapshot?.providerStats, providerId)?.todayTokens;
  if (typeof fromProvider === 'number' && Number.isFinite(fromProvider) && fromProvider >= 0) {
    return fromProvider;
  }
  if (providerId === 'deepseek') {
    const fromStats = stats?.today?.totalTokens;
    if (typeof fromStats === 'number' && Number.isFinite(fromStats) && fromStats >= 0) {
      return fromStats;
    }
  }
  return 0;
}

export interface CapsuleLabelLeaves {
  providerId: string;
  providerLabel: string;
  modelText: string;
  quotaText: string;
  hasLive: boolean;
  anomalyLabel: string;
  tokensText: string;
  speedText: string;
  parallelText: string;
  flashText: string;
  rateText: string;
  todayText: string;
  hasFlash: boolean;
}

export interface CapsuleDomModel {
  theme: 'light' | 'dark';
  phase: string;
  alert: boolean;
  concurrency: number;
  locked: boolean;
  todo: boolean;
  settledSeq?: number;
  labelHtml: string;
  leaves: CapsuleLabelLeaves;
  laneCount: number;
  lanesHtml: string;
  badgeClass: string;
  badgeAriaLabel: string;
  badgeText: string;
  html: string;
}

/**
 * Contract UI v3.5 §2.1/§2.2 — build the structured capsule model so
 * `renderCapsule()` and incremental DOM patching share one source of truth.
 */
export function buildCapsuleModel(state: CapsuleRenderState): CapsuleDomModel | null {
  const { stats, snapshot, flash, now } = state;
  if (!snapshot) return null;

  const theme: 'light' | 'dark' = state.theme === 'dark' ? 'dark' : 'light';
  const visual = state.visualState ?? resolveVisualState(snapshot, now);
  const phase = visual.phase;
  const focus = selectCapsuleFocus(snapshot, now);
  const primary = selectCapsuleProvider(snapshot, now);
  const summary =
    snapshot.providers.find((p) => p.id === primary) ??
    snapshot.providers.find((p) => hudProviderIdsMatch(p.id, primary));
  const providerLabel = providerShortLabel(primary, summary?.label);
  const quota = quotaText(snapshot, stats, primary);
  const rawModel = hudLookupProviderEntry(snapshot.state.providerSettings, primary)?.selectedModel ??
    (isWorkbuddyProviderId(primary)
      ? (() => {
          const sourceId = sourceIdForHudWorkbuddy(primary);
          return (
            snapshot.state.workbuddySources?.[sourceId]?.selectedModel ??
            (sourceId === WORKBUDDY_SOURCE_CN ? snapshot.state.workbuddy?.selectedModel : undefined)
          );
        })()
      : undefined);
  const modelText = rawModel ? shortName(rawModel, 10) : '';
  const activity = focus.activity;
  const anomalyText = anomalyLabel(activity);
  const tokensText = activity && activity.totalTokens > 0 ? formatTokens(activity.totalTokens) : '';
  const speedText =
    activity && typeof activity.tokensPerSec === 'number' && activity.tokensPerSec > 0
      ? `${activity.tokensPerSec.toFixed(1)}/s`
      : '';
  const hasFlash = isFlashActive(flash, now);
  const flashText = hasFlash ? shortName(flash!.model || flash!.text, 16) : '';
  const errorCount = Math.max(0, Number(snapshot.errorAgentCount ?? 0));
  let concurrency = clampVisualCount(visual.activeCount);
  if (phase === 'parallel' && concurrency < 2) {
    concurrency = clampVisualCount(Math.max(2, focus.parallelCount || 2));
  }
  if ((phase === 'running' || phase === 'waiting' || phase === 'degraded') && concurrency === 0) {
    concurrency = 1;
  }
  const parallelCount = Math.max(focus.parallelCount, concurrency);
  const parallelText = parallelCount > 1 ? String(parallelCount - 1) : '';
  const todo = Boolean(visual.hasPendingTodo);
  const locked = Boolean(visual.routingLocked);
  const laneCount = phase === 'parallel' ? Math.min(4, Math.max(2, concurrency || 2)) : 0;
  const lanesHtml =
    `<span class="ag-cap-lanes" aria-hidden="true">${'<i></i>'.repeat(laneCount)}</span>`;

  let badgeText = '';
  let badgeExtraClass = '';
  let badgeAriaLabel = '';
  if (errorCount > 0) {
    badgeText = errorCount > 99 ? '99+' : String(errorCount);
    badgeExtraClass = ' agy-hub-err-badge';
    badgeAriaLabel = `${errorCount} ${errorCount === 1 ? 'error' : 'errors'}`;
  } else if (phase === 'anomaly_low' || phase === 'anomaly_high') {
    badgeText = anomalyLabel(focus.activity) || (visual.anomalyCount > 0 ? String(visual.anomalyCount) : '!');
  } else if (phase === 'degraded') {
    badgeText = degradedBadgeText(visual.degradedReason);
  }
  const badgeClass = `ag-cap-badge${badgeExtraClass}`;
  const badgeAria = badgeAriaLabel ? ` aria-label="${esc(badgeAriaLabel)}"` : '';
  const badgeHtml = `<span class="${badgeClass}"${badgeAria}>${esc(badgeText)}</span>`;

  const alert = phase === 'anomaly_low' || phase === 'anomaly_high';
  const alertClass = alert ? ' agy-hub-alert-red' : '';
  const rate = resolveCapsuleRate(snapshot, focus, primary);
  const rateText = formatTokenSpeed(rate);
  const rateHtml = `<span class="agy-ds-text agy-hub-rate">${esc(rateText)}</span>`;
  const todayTokens = resolveCapsuleTodayTokens(snapshot, stats, primary);
  const todayText = formatTokens(todayTokens);
  const todayHtml = `<span class="agy-hub-today">\u00b7 Day ${esc(todayText)}</span>`;
  const leaves: CapsuleLabelLeaves = {
    providerId: primary,
    providerLabel,
    modelText,
    quotaText: quota,
    hasLive: Boolean(anomalyText || tokensText || speedText),
    anomalyLabel: anomalyText,
    tokensText,
    speedText,
    parallelText,
    flashText,
    rateText,
    todayText,
    hasFlash,
  };
  const labelHtml =
    slotHtmlFromLeaves(primary, providerLabel, '', quota) + rateHtml + todayHtml;
  const settledAttr =
    typeof visual.settledSeq === 'number' ? ` data-settled-seq="${esc(visual.settledSeq)}"` : '';

  const html =
    `<span class="ag-capsule${alertClass}" ` +
    `data-theme="${theme}" data-state="${esc(phase)}" data-concurrency="${concurrency}" ` +
    `data-lock="${locked ? 'true' : 'false'}" data-todo="${todo ? 'true' : 'false'}"${settledAttr}>` +
    `<svg class="ag-cap-border" width="100%" height="100%" aria-hidden="true" focusable="false">` +
    `<rect class="cap-track" x="1" y="1" width="100%" height="100%" rx="10" ry="10" />` +
    `<rect class="cap-sweep" x="1" y="1" width="100%" height="100%" rx="10" ry="10" pathLength="100" />` +
    `</svg>` +
    `<span class="ag-cap-rainbow" aria-hidden="true"></span>` +
    `<span class="ag-cap-hatch" aria-hidden="true"></span>` +
    `<span class="ag-cap-label">${labelHtml}</span>` +
    lanesHtml +
    `<span class="ag-cap-todo-dot" aria-hidden="true"></span>` +
    badgeHtml +
    `</span>`;

  return {
    theme,
    phase,
    alert,
    concurrency,
    locked,
    todo,
    settledSeq: typeof visual.settledSeq === 'number' ? visual.settledSeq : undefined,
    labelHtml,
    leaves,
    laneCount,
    lanesHtml,
    badgeClass,
    badgeAriaLabel,
    badgeText,
    html,
  };
}

/**
 * Render the capsule (contract_ui_v3.2 §4.2 + contract_ui_v3.3 §2.2 + contract_ui_v3.5 §2.2).
 * When no hub snapshot is available the output is exactly the legacy DeepSeek capsule;
 * otherwise it is an 8-state `.ag-capsule` driven purely by `visualState` (with a safe
 * `fallbackVisualState` derivation when a legacy hub omits it) showing strictly ONE
 * provider slot (no multi-slot pinned concatenation) and live `tok/s`.
 */
export function renderCapsule(state: CapsuleRenderState): string {
  const { stats, snapshot } = state;
  if (!snapshot) return stats ? legacyCapsuleHtml(stats) : '';
  return buildCapsuleModel(state)?.html ?? '';
}

export function flashLabel(event: HubFlashEvent): string {
  if (event.kind === 'fallback') return `\u26A1 ${event.text}`;
  if (event.kind === 'auto_model') return `\u26A1 ${event.model || event.text}`;
  if (event.kind === 'fuse') return `\u{1F6A8} ${event.text}`;
  if (event.kind === 'login_success') return event.message || event.text || '\u2713 WorkBuddy 登录成功';
  if (event.kind === 'login_status') return event.message || event.text;
  return `\u26A0 ${event.text}`;
}
