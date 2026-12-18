/**
 * Contract UI v1 §1.1–1.3 / §2 — redesigned Overview panel.
 * Contract UI v2 §5 — compact Global Analytics launcher card.
 *
 * Pure string renderer (no DOM access). Only relative imports allowed.
 */

import {
  collapseHudWorkbuddyOverviewProviders,
  esc,
  formatTokens,
  balanceText,
  cacheRate,
  formatCountdown,
  hudLookupProviderEntry,
  hudProviderIdsMatch,
  hudWorkbuddyGroupMatch,
  isCoolingDown,
  isHudWorkbuddyAlias,
  isPresetDockProvider,
  WORKBUDDY_SOURCE_CN,
  type AnalyticsMetric,
  type AnalyticsRange,
  type AnalyticsSeries,
  type HudMetricRange,
  type HudVisualTelemetry,
  type HubPublicSnapshot,
  type ProviderCategory,
  type RangeMetricSummary,
  type Stats,
  type SubagentActivity,
  type SubagentConfig,
  type VisibleProviderSummary,
} from './types';
import { renderIconSlot } from './sourceDock';
import {
  providerCompactionSummary,
  renderCompactionBadge,
  renderTaskDrawer,
} from './taskDrawer';

export interface ProviderCardDeps {
  stats: Stats | null;
  snapshot: HubPublicSnapshot | null;
  subagentConfig: SubagentConfig | null;
  now: number;
  selectedProviderId: string;
  analyticsSeries?: AnalyticsSeries | null;
  analyticsRange?: AnalyticsRange;
  analyticsMetric?: AnalyticsMetric;
  analyticsLoading?: boolean;
  statsExpanded?: boolean;
  /** Contract UI v3.4 §3.2 — selected cumulative stats range (Today | Yesterday | 7D | 30D). */
  metricRange?: HudMetricRange;
  iconUrls?: Map<string, string> | Record<string, string | null>;
  taskDrawerHtml?: string;
  visualState?: HudVisualTelemetry;
  addProviderOpen?: boolean;
  addProviderKind?: 'api' | 'local';
  addProviderDraft?: { name?: string; baseUrl?: string; defaultModel?: string };
  priorityModalOpen?: boolean;
}

const CATEGORY_LABELS: Record<ProviderCategory, string> = {
  official: 'Official API',
  cli: 'Agent CLI',
  relay: 'Relays',
  local: 'Local Models',
};

function toIconMap(iconUrls?: Map<string, string> | Record<string, string | null>): Map<string, string> | undefined {
  if (!iconUrls) return undefined;
  if (iconUrls instanceof Map) return iconUrls;
  const map = new Map<string, string>();
  for (const [k, v] of Object.entries(iconUrls)) {
    if (typeof v === 'string' && v) map.set(k, v);
  }
  return map;
}

function iconMap(deps: ProviderCardDeps): Map<string, string> | undefined {
  return toIconMap(deps.iconUrls);
}

function categoryOf(provider: VisibleProviderSummary): ProviderCategory {
  if (provider.category) return provider.category;
  if (provider.driver === 'cli_subagent') return 'cli';
  if (provider.endpoint) return 'relay';
  return 'official';
}

export type RoutingTierId = 'free_first' | 'cheap_workhorse';

const ROUTING_TIER_OPTIONS: ReadonlyArray<{ id: RoutingTierId; label: string }> = [
  { id: 'free_first', label: 'Free First' },
  { id: 'cheap_workhorse', label: 'Workhorse' },
];

function normalizeRoutingTierTarget(raw: unknown): RoutingTierId | null {
  const target = String(raw ?? '').trim().toLowerCase();
  if (!target) return null;
  const normalized = target.startsWith('tier:') ? target.slice('tier:'.length) : target;
  if (normalized === 'free_first') return 'free_first';
  if (normalized === 'cheap_workhorse' || normalized === 'workbuddy_cli') return 'cheap_workhorse';
  return null;
}

/** Resolve the active routing tier (legacy `workbuddy_cli` maps to `cheap_workhorse`). */
export function activeRoutingTier(snapshot: HubPublicSnapshot | null): RoutingTierId | null {
  const routing = snapshot?.state?.routing;
  if (!routing) return null;
  if (routing.allowAgentPickEngine === true) return null;
  return normalizeRoutingTierTarget(routing.lockedTarget);
}

/** Contract UI v3.3 §3.1 — 2-state sliding routing tier toggle (`Free First` ⇄ `Workhorse`). */
export function renderRoutingStrip(snapshot: HubPublicSnapshot | null): string {
  const active = activeRoutingTier(snapshot);
  const rawTarget = String(snapshot?.state?.routing?.lockedTarget ?? '').trim();
  const normalizedRaw = rawTarget.toLowerCase().replace(/^tier:/, '');
  const lockedTarget =
    rawTarget && normalizedRaw !== 'auto' && normalizeRoutingTierTarget(rawTarget) === null ? rawTarget : '';
  const options = ROUTING_TIER_OPTIONS.map((tier) => {
    const isActive = tier.id === active;
    return (
      `<button type="button" class="agy-hub-tier-option${isActive ? ' agy-hub-active' : ''}" ` +
      `data-agy-hub-control="tier" data-agy-hub-value="${esc(tier.id)}" ` +
      `aria-pressed="${isActive ? 'true' : 'false'}">${esc(tier.label)}</button>`
    );
  }).join('');
  const thumbTransform = active === 'cheap_workhorse' ? 'transform:translateX(100%)' : 'transform:translateX(0)';
  const thumbStyle = active === null ? `${thumbTransform};opacity:0` : thumbTransform;
  const lockedNote = lockedTarget
    ? `<span class="agy-hub-tier-locked-note" title="Locked routing target">Locked: ${esc(lockedTarget)}</span>`
    : '';

  return (
    `<div class="agy-hub-routing-strip">` +
    `<div class="agy-hub-tier-toggle" role="group" aria-label="Routing Tier" data-agy-active-tier="${active ?? 'none'}"` +
    `${lockedTarget ? ` data-agy-locked-target="${esc(lockedTarget)}"` : ''}>` +
    `<span class="agy-hub-tier-thumb" style="${thumbStyle}" aria-hidden="true"></span>` +
    options +
    `</div>` +
    lockedNote +
    `</div>`
  );
}

export type RoutingModeId = 'locked' | 'auto';

/** Resolve the active routing mode (`locked` vs `auto`) from hub state. */
export function activeRoutingMode(snapshot: HubPublicSnapshot | null): RoutingModeId {
  const routing = snapshot?.state?.routing;
  if (!routing) return 'auto';
  if (typeof routing.allowAgentPickEngine === 'boolean') {
    return routing.allowAgentPickEngine ? 'auto' : 'locked';
  }
  const target = String(routing.lockedTarget || '').trim();
  return target && target !== 'auto' ? 'locked' : 'auto';
}

/** Contract UI v3.5 §2.5 — 2-state sliding routing mode toggle (`Locked` ⇄ `Agent Auto`). */
export function renderRoutingModeToggle(snapshot: HubPublicSnapshot | null): string {
  const mode = activeRoutingMode(snapshot);
  const options = (
    [
      { id: 'locked', label: 'Locked' },
      { id: 'auto', label: 'Agent Auto' },
    ] as const
  )
    .map((opt) => {
      const isActive = opt.id === mode;
      return (
        `<button type="button" class="agy-hub-mode-option${isActive ? ' agy-hub-active' : ''}" ` +
        `data-agy-hub-control="routing-mode" data-agy-hub-value="${opt.id}" ` +
        `aria-pressed="${isActive ? 'true' : 'false'}">${opt.label}</button>`
      );
    })
    .join('');

  return (
    `<div class="agy-hub-routing-mode" role="group" aria-label="Routing Mode" data-agy-active-mode="${mode}">` +
    `<span class="agy-hub-mode-thumb" style="transform:translateX(${mode === 'auto' ? '100%' : '0'})" aria-hidden="true"></span>` +
    options +
    `</div>`
  );
}

function activeCount(activities: SubagentActivity[]): number {
  return activities.filter((a) => a.status === 'running' || a.status === 'waiting').length;
}

/** Contract UI v3.4 §3.2 — 4-stop cumulative metrics ranges. */
export const METRIC_RANGE_OPTIONS: ReadonlyArray<{ id: HudMetricRange; label: string }> = [
  { id: 'today', label: 'Today' },
  { id: 'yesterday', label: 'Yesterday' },
  { id: '7d', label: '7D' },
  { id: '30d', label: '30D' },
];

export function normalizeMetricRange(value: unknown): HudMetricRange {
  if (value === 'yesterday' || value === '7d' || value === '30d') return value;
  return 'today';
}

/** Contract UI v3.4 §3.2 — 4-stop sliding range toggle (`Today` | `Yesterday` | `7D` | `30D`). */
export function renderMetricRangeSlider(active: HudMetricRange): string {
  const range = normalizeMetricRange(active);
  const idx = Math.max(0, METRIC_RANGE_OPTIONS.findIndex((r) => r.id === range));
  const options = METRIC_RANGE_OPTIONS.map((r) => {
    const isActive = r.id === range;
    return (
      `<button type="button" class="agy-hub-range-option${isActive ? ' agy-hub-active' : ''}" ` +
      `data-agy-hub-control="metric-range" data-agy-hub-value="${esc(r.id)}" ` +
      `aria-pressed="${isActive ? 'true' : 'false'}">${esc(r.label)}</button>`
    );
  }).join('');

  return (
    `<div class="agy-hub-range-toggle" role="group" aria-label="Metrics Range" data-agy-active-range="${esc(range)}">` +
    `<span class="agy-hub-range-thumb" style="transform:translateX(${idx * 100}%)" aria-hidden="true"></span>` +
    options +
    `</div>`
  );
}

export interface MetricsCardOptions {
  providerId?: string;
  scope?: 'overview' | 'provider';
  activeRange?: HudMetricRange;
  expanded?: boolean;
  runTokens: number;
  runSub?: string;
  tokens: number;
  spendLabel: string;
}

/** Contract UI v3.4 §3.2 — unified range-slider metrics card with integrated Open Analytics. */
export function renderMetricsCard(opts: MetricsCardOptions): string {
  const range = normalizeMetricRange(opts.activeRange);
  const expanded = opts.expanded === true;
  const scope = opts.scope === 'overview' ? 'overview' : 'provider';
  const providerId = opts.providerId || scope;
  const runSub = opts.runSub
    ? `<span class="agy-hub-tile-sub">${esc(opts.runSub)}</span>`
    : '';

  return (
    `<div class="agy-hub-card agy-hub-metrics-card" data-agy-metrics-scope="${esc(scope)}" data-agy-metric-range="${esc(range)}">` +
    renderMetricRangeSlider(range) +
    `<div class="agy-hub-tile-grid agy-hub-tile-grid--3" data-agy-provider-metrics="${esc(providerId)}">` +
    `<div class="agy-hub-tile agy-hub-tile--run"><span class="agy-hub-tile-label">This Run</span>` +
    `<span class="agy-hub-tile-value agy-hub-tabular">${esc(formatTokens(opts.runTokens))}</span>` +
    runSub +
    `</div>` +
    `<div class="agy-hub-tile agy-hub-tile--tokens"><span class="agy-hub-tile-label">Tokens</span>` +
    `<span class="agy-hub-tile-value agy-hub-tabular">${esc(formatTokens(opts.tokens))}</span>` +
    `</div>` +
    `<div class="agy-hub-tile agy-hub-tile--spent"><span class="agy-hub-tile-label">Spent</span>` +
    `<span class="agy-hub-tile-value agy-hub-tabular">${esc(opts.spendLabel || '\u2014')}</span>` +
    `</div>` +
    `</div>` +
    `<div class="agy-hub-metrics-actions">` +
    `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-analytics-open-btn${expanded ? ' agy-hub-active' : ''}" data-agy-hub-control="toggle-stats">${expanded ? 'Close Analytics' : 'Open Analytics \u2197'}</button>` +
    `</div>` +
    `</div>`
  );
}

/** Fixed panel header: title, active/idle pill, top-right tok/s rate, routing toggle, refresh button. */
export function renderOverviewHeader(deps: ProviderCardDeps): string {
  const activities = deps.snapshot?.activeSubagents || [];
  const active = activeCount(activities);
  const errors = Number(deps.snapshot?.errorAgentCount || 0);
  const pillClass = errors > 0 ? 'agy-hub-pill--err' : active > 0 ? 'agy-hub-pill--active' : 'agy-hub-pill--idle';
  const pillText = errors > 0 ? `${errors} error${errors === 1 ? '' : 's'}` : active > 0 ? `${active} active` : 'Idle';

  return (
    `<header class="agy-hub-panel-head">` +
    `<div class="agy-hub-panel-title">Subagent Hub</div>` +
    `<span class="agy-hub-pill ${pillClass}">${esc(pillText)}</span>` +
    `<span class="agy-hub-head-spacer"></span>` +
    renderRoutingModeToggle(deps.snapshot) +
    renderRoutingStrip(deps.snapshot) +
    `<button type="button" class="agy-hub-icon-btn" data-agy-hub-control="refresh-hub" title="Refresh" aria-label="Refresh">\u21bb</button>` +
    `<span class="agy-hub-head-rate agy-hub-tabular" title="Live tok/s rate" aria-label="Token rate" data-agy-head-rate="overview">${esc(formatTokenSpeed(resolveTokenSpeed(deps)))}</span>` +
    `</header>`
  );
}

function renderAnomalies(activities: SubagentActivity[]): string {
  const anomalous = activities.filter((a) => a.anomaly && (a.status === 'running' || a.status === 'waiting' || a.status === 'failed'));
  if (anomalous.length === 0) return '';
  const first = anomalous[0]!;
  const anomaly = first.anomaly!;
  const severity = anomaly.severity;
  const more = anomalous.length > 1 ? ` (+${anomalous.length - 1} more)` : '';
  return (
    `<div class="agy-hub-anomaly-banner" data-agy-anomaly-severity="${esc(severity)}">` +
    `<div class="agy-hub-anomaly-head">` +
    `<span class="agy-hub-anomaly-title">Anomalies &amp; Alerts</span>` +
    `<span class="agy-hub-anomaly-badge">${esc(severity.replace(/_/g, ' '))}</span>` +
    `</div>` +
    `<div class="agy-hub-anomaly-msg">${esc(anomaly.message)}${esc(more)}</div>` +
    `<div class="agy-hub-anomaly-actions">` +
    `<button type="button" class="agy-hub-btn agy-hub-btn--danger" data-agy-hub-control="abort-activity" data-agy-hub-value="${esc(first.id)}">Abort</button>` +
    `<button type="button" class="agy-hub-btn" data-agy-hub-control="recover-activity" data-agy-hub-value="${esc(first.id)}">Recover</button>` +
    `</div>` +
    `</div>`
  );
}

export function formatTokenSpeed(tps: number): string {
  if (!Number.isFinite(tps) || tps <= 0) return '0 tok/s';
  if (tps >= 1000) return `${(tps / 1000).toFixed(1)}k tok/s`;
  if (Number.isInteger(tps) || Math.abs(tps - Math.round(tps)) < 0.05) return `${Math.round(tps)} tok/s`;
  if (tps >= 10) return `${tps.toFixed(1).replace(/\.0$/, '')} tok/s`;
  return `${tps.toFixed(1)} tok/s`;
}

function resolveTokenSpeed(deps: ProviderCardDeps): number {
  const activities = deps.snapshot?.activeSubagents || [];
  let live = 0;
  for (const a of activities) {
    if (a.status !== 'running' && a.status !== 'waiting') continue;
    if (typeof a.tokensPerSec === 'number' && Number.isFinite(a.tokensPerSec) && a.tokensPerSec > 0) {
      live += a.tokensPerSec;
    }
  }
  if (live > 0) return live;
  const snapSpeed = deps.snapshot?.tokensPerSec;
  return typeof snapSpeed === 'number' && Number.isFinite(snapSpeed) && snapSpeed > 0 ? snapSpeed : 0;
}

function toNonNegNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function overviewRunMetrics(deps: ProviderCardDeps): { runTokens: number; runSub?: string } {
  const activities = deps.snapshot?.activeSubagents || [];
  let runTokens = 0;
  for (const a of activities) {
    if (a.status !== 'running' && a.status !== 'waiting') continue;
    runTokens += toNonNegNumber(a.totalTokens);
  }
  if (runTokens <= 0 && deps.snapshot?.providerStats) {
    for (const ps of Object.values(deps.snapshot.providerStats)) {
      runTokens += toNonNegNumber(ps.runTokens);
    }
  }
  if (runTokens <= 0) runTokens = toNonNegNumber(deps.stats?.session?.totalTokens);
  const hit = deps.stats?.session?.cacheHitTokens ?? 0;
  const miss = deps.stats?.session?.cacheMissTokens ?? 0;
  const rate = cacheRate(hit, miss);
  return {
    runTokens,
    ...(rate !== '\u2014' ? { runSub: `${rate} cache` } : {}),
  };
}

function overviewRangeMetrics(
  deps: ProviderCardDeps,
  range: HudMetricRange,
): { tokens: number; spendLabel: string } {
  const summary = deps.snapshot?.windowStats?.overall?.[range] as RangeMetricSummary | undefined;
  let tokens: number | undefined;
  if (summary && typeof summary.tokens === 'number' && Number.isFinite(summary.tokens)) {
    tokens = summary.tokens;
  }
  if (tokens === undefined && range === 'today') {
    const legacy = deps.stats?.today?.totalTokens;
    if (typeof legacy === 'number' && Number.isFinite(legacy) && legacy > 0) {
      tokens = legacy;
    } else if (deps.snapshot?.providerStats) {
      tokens = Object.values(deps.snapshot.providerStats).reduce(
        (sum, ps) => sum + toNonNegNumber(ps.todayTokens),
        0,
      );
    }
  }
  const spendRaw = summary?.spendLabel;
  const spendLabel = typeof spendRaw === 'string' && spendRaw.trim() ? spendRaw.trim() : '\u2014';
  return { tokens: tokens ?? 0, spendLabel };
}

function renderOverviewMetricsCard(deps: ProviderCardDeps): string {
  const range = normalizeMetricRange(deps.metricRange);
  const run = overviewRunMetrics(deps);
  const selected = overviewRangeMetrics(deps, range);
  return renderMetricsCard({
    providerId: 'overview',
    scope: 'overview',
    activeRange: range,
    expanded: deps.statsExpanded === true,
    runTokens: run.runTokens,
    runSub: run.runSub,
    tokens: selected.tokens,
    spendLabel: selected.spendLabel,
  });
}

function providerStatusText(provider: VisibleProviderSummary, snapshot: HubPublicSnapshot | null, now: number): string {
  const quota = hudLookupProviderEntry(snapshot?.state?.quotas, provider.id);
  if (quota) {
    if (isCoolingDown(quota.cooldownUntil, now)) {
      return `cooldown ${formatCountdown(quota.cooldownUntil, now)}`;
    }
    if (typeof quota.balance === 'number') {
      return `${quota.currency || ''}${quota.balance}`;
    }
    if (typeof quota.remainingToday === 'number') {
      return `${quota.remainingToday} left`;
    }
  }
  if (provider.id === 'deepseek') {
    const b = balanceText(deps_balance(snapshot));
    if (b !== '--') return b;
  }
  return provider.configured ? 'ready' : 'unconfigured';
}

function deps_balance(snapshot: HubPublicSnapshot | null) {
  const bal = snapshot?.state?.deepseek?.balanceCny;
  if (typeof bal !== 'number') return null;
  return { isAvailable: true, currency: 'CNY', totalBalance: String(bal), grantedBalance: null, toppedUpBalance: null, fetchedAt: null, refreshing: false };
}

/** Resolve the cooldown `until` ISO timestamp for a provider, if any. */
function cooldownUntil(provider: VisibleProviderSummary, snapshot: HubPublicSnapshot | null): string | undefined {
  const quota = hudLookupProviderEntry(snapshot?.state?.quotas, provider.id);
  if (quota?.cooldownUntil) return quota.cooldownUntil;
  const entry = hudLookupProviderEntry(snapshot?.state?.cooldowns, provider.id);
  if (entry?.until) return entry.until;
  return undefined;
}

function renderAddProviderForm(deps: ProviderCardDeps): string {
  const kind = deps.addProviderKind === 'local' ? 'local' : 'api';
  const draft = deps.addProviderDraft || {};
  const apiKeyField =
    kind === 'api'
      ? `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">API Key</span>` +
        `<input class="agy-hub-input" type="password" autocomplete="off" name="apiKey" ` +
        `data-agy-hub-input="add-provider-api-key" placeholder="API key" /></label>`
      : '';
  return (
    `<div class="agy-hub-add-provider" data-agy-add-kind="${kind}">` +
    `<div class="agy-hub-ctrl-grid">` +
    `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Kind</span>` +
    `<select class="agy-hub-select" name="kind" data-agy-hub-control="add-provider-kind">` +
    `<option value="api"${kind === 'api' ? ' selected' : ''}>API</option>` +
    `<option value="local"${kind === 'local' ? ' selected' : ''}>Local</option>` +
    `</select></label>` +
    `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Name</span>` +
    `<input class="agy-hub-input" type="text" name="label" data-agy-hub-input="add-provider-name" ` +
    `placeholder="Provider name" value="${esc(draft.name || '')}" /></label>` +
    `<label class="agy-hub-ctrl-field agy-hub-add-span"><span class="agy-hub-ctrl-label">Base URL</span>` +
    `<input class="agy-hub-input" type="url" name="baseUrl" data-agy-hub-input="add-provider-base-url" ` +
    `placeholder="https://api.example.com/v1" value="${esc(draft.baseUrl || '')}" /></label>` +
    apiKeyField +
    `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Default Model</span>` +
    `<input class="agy-hub-input" type="text" name="defaultModel" data-agy-hub-input="add-provider-default-model" ` +
    `placeholder="default model" value="${esc(draft.defaultModel || '')}" /></label>` +
    `</div>` +
    `<div class="agy-hub-add-actions">` +
    `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-btn--primary" ` +
    `data-agy-hub-control="add-provider-submit">Add Provider</button>` +
    `<button type="button" class="agy-hub-btn agy-hub-btn--sm" ` +
    `data-agy-hub-control="toggle-add-provider">Cancel</button>` +
    `</div>` +
    `</div>`
  );
}

function renderProviderRows(deps: ProviderCardDeps): string {
  const providers = deps.snapshot?.providers || [];
  const entries = collapseHudWorkbuddyOverviewProviders(
    providers,
    deps.selectedProviderId,
    (deps as { activeWorkbuddySourceId?: unknown }).activeWorkbuddySourceId,
    deps.snapshot,
  );
  const pinned = new Set(deps.snapshot?.state?.ui?.pinnedSlots || []);
  const icons = iconMap(deps);
  const rows = entries
    .map(({ provider: p, unifiedWorkbuddy, unifiedWorkbuddySource }) => {
      const cat = categoryOf(p);
      const status = providerStatusText(p, deps.snapshot, deps.now);
      const valueId = unifiedWorkbuddy ? (unifiedWorkbuddySource ?? WORKBUDDY_SOURCE_CN) : p.id;
      const label = unifiedWorkbuddy ? 'WorkBuddy' : p.label || p.id;
      const isPinned = isHudWorkbuddyAlias(p.id)
        ? [...pinned].some((id) => isHudWorkbuddyAlias(id))
        : pinned.has(p.id) || [...pinned].some((id) => hudProviderIdsMatch(id, p.id));
      const active = unifiedWorkbuddy
        ? hudWorkbuddyGroupMatch(p.id, deps.selectedProviderId)
        : p.id === deps.selectedProviderId || hudProviderIdsMatch(p.id, deps.selectedProviderId);
      const until = cooldownUntil(p, deps.snapshot);
      const cooling = isCoolingDown(until, deps.now);
      const dotClass = !p.configured ? 'agy-hub-dot--idle' : cooling ? 'agy-hub-dot--cooldown' : 'agy-hub-dot--ok';
      const rowClass =
        `agy-hub-prov-row` +
        (active ? ' agy-hub-prov-row--active' : '') +
        (cooling ? ' agy-hub-cooldown' : '');
      const meta = cooling ? `cooldown ${formatCountdown(until, deps.now)}` : status;
      const compaction = providerCompactionSummary(deps.snapshot, p.id);
      const compactionBadge = compaction ? renderCompactionBadge(compaction) : '';
      return (
        `<div class="${rowClass}"${unifiedWorkbuddy ? ' data-agy-hub-wb-unified="true"' : ''}>` +
        `<button type="button" class="agy-hub-prov-main" data-agy-hub-control="select-provider" data-agy-hub-value="${esc(valueId)}">` +
        renderIconSlot(p.id, label, icons, p.endpoint, 'agy-hub-icon-slot--sm') +
        `<span class="agy-hub-prov-name">${esc(label)}</span>` +
        `<span class="agy-hub-prov-cat">${esc(CATEGORY_LABELS[cat])}</span>` +
        compactionBadge +
        `<span class="agy-hub-dot ${dotClass}" aria-hidden="true"></span>` +
        `<span class="agy-hub-prov-status">${esc(meta)}</span>` +
        `</button>` +
        `<button type="button" class="agy-hub-pin-btn${isPinned ? ' agy-hub-active' : ''}" ` +
        `data-agy-hub-control="pin" data-agy-hub-value="${esc(valueId)}" ` +
        `title="${isPinned ? 'Unpin' : 'Pin'}" aria-label="${isPinned ? 'Unpin' : 'Pin'}">\u2605</button>` +
        `</div>`
      );
    })
    .join('');
  const listHtml = `<div class="agy-hub-prov-list">${rows || `<div class="agy-hub-empty">No providers configured</div>`}</div>`;
  const addOpen = deps.addProviderOpen === true;
  const addToggle =
    `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-add-toggle${addOpen ? ' agy-hub-active' : ''}" ` +
    `data-agy-hub-control="toggle-add-provider" aria-expanded="${addOpen ? 'true' : 'false'}">+ Add Provider</button>`;
  const priorityEnabled = deps.snapshot?.state?.providerPriority?.enabled === true;
  const priorityBtn =
    `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-priority-btn${priorityEnabled ? ' agy-hub-active' : ''}" ` +
    `data-agy-hub-control="open-priority-modal">` +
    `Subagents Priority <span class="agy-hub-priority-badge${priorityEnabled ? ' agy-hub-priority-badge--on' : ''}">${priorityEnabled ? 'On' : 'Off'}</span>` +
    `</button>`;
  return (
    `<div class="agy-hub-card agy-hub-providers-card">` +
    listHtml +
    `<div class="agy-hub-prov-footer">${addToggle}${priorityBtn}</div>` +
    (addOpen ? renderAddProviderForm(deps) : '') +
    `</div>`
  );
}

/** Merge saved priority order with all visible providers (each provider once). */
export function mergeProviderPriorityOrder(
  providers: VisibleProviderSummary[],
  savedOrder?: string[],
): VisibleProviderSummary[] {
  const byId = new Map<string, VisibleProviderSummary>();
  for (const p of providers) byId.set(p.id, p);
  const out: VisibleProviderSummary[] = [];
  const seen = new Set<string>();
  if (Array.isArray(savedOrder)) {
    for (const id of savedOrder) {
      const p = byId.get(id);
      if (p && !seen.has(p.id)) {
        seen.add(p.id);
        out.push(p);
      }
    }
  }
  for (const p of providers) {
    if (!seen.has(p.id)) {
      seen.add(p.id);
      out.push(p);
    }
  }
  return out;
}

function renderPriorityModal(deps: ProviderCardDeps): string {
  const providers = deps.snapshot?.providers || [];
  const priority = deps.snapshot?.state?.providerPriority;
  const enabled = priority?.enabled === true;
  const ordered = mergeProviderPriorityOrder(providers, priority?.order);
  const icons = iconMap(deps);
  const rows = ordered
    .map((p, idx) => {
      const isFirst = idx === 0;
      const isLast = idx === ordered.length - 1;
      return (
        `<div class="agy-hub-priority-row" data-agy-hub-provider="${esc(p.id)}">` +
        `<span class="agy-hub-priority-rank">#${idx + 1}</span>` +
        renderIconSlot(p.id, p.label || p.id, icons, p.endpoint, 'agy-hub-icon-slot--sm') +
        `<span class="agy-hub-priority-name">${esc(p.label || p.id)}</span>` +
        `<span class="agy-hub-priority-actions">` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-priority-move-btn" ` +
        `data-agy-hub-control="priority-move-up" data-agy-hub-value="${esc(p.id)}" ` +
        `aria-label="Move ${esc(p.label || p.id)} up"${isFirst ? ' disabled' : ''}>\u2191</button>` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-priority-move-btn" ` +
        `data-agy-hub-control="priority-move-down" data-agy-hub-value="${esc(p.id)}" ` +
        `aria-label="Move ${esc(p.label || p.id)} down"${isLast ? ' disabled' : ''}>\u2193</button>` +
        `</span>` +
        `</div>`
      );
    })
    .join('');

  return (
    `<div class="agy-hub-wb-modal-backdrop" role="dialog" aria-modal="true" aria-label="Subagents Priority">` +
    `<div class="agy-hub-wb-modal agy-hub-priority-modal">` +
    `<div class="agy-hub-wb-modal-head">` +
    `<span class="agy-hub-wb-modal-title">Subagents Priority</span>` +
    `<button type="button" class="agy-hub-icon-btn agy-hub-wb-modal-close" ` +
    `data-agy-hub-control="priority-modal-close" aria-label="Close">&times;</button>` +
    `</div>` +
    `<div class="agy-hub-priority-toggle-row">` +
    `<span class="agy-hub-priority-toggle-label">Use Priority Order</span>` +
    `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-priority-toggle-btn${enabled ? ' agy-hub-active' : ''}" ` +
    `data-agy-hub-control="priority-toggle" aria-pressed="${enabled ? 'true' : 'false'}">${enabled ? 'ON' : 'OFF'}</button>` +
    `</div>` +
    `<div class="agy-hub-priority-list${enabled ? '' : ' agy-hub-priority-list--disabled'}">` +
    (rows || `<div class="agy-hub-empty">No providers configured</div>`) +
    `</div>` +
    `<div class="agy-hub-wb-modal-foot">` +
    `<button type="button" class="agy-hub-btn agy-hub-btn--sm" data-agy-hub-control="priority-modal-close">Done</button>` +
    `</div>` +
    `</div>` +
    `</div>`
  );
}

function renderOverrides(deps: ProviderCardDeps): string {
  const config = deps.subagentConfig;
  const models = config?.models || [];
  const overrides = deps.snapshot?.state?.subagentOverrides || {};
  const defaults = deps.snapshot?.state?.subagentDefaults || {};
  const optionLabels: Record<'inherit' | 'free_then_cheap' | 'lock', string> = {
    inherit: 'Inherit',
    free_then_cheap: 'Free \u2192 Cheap \u2192 Fast',
    lock: 'Lock',
  };
  const rows = models
    .map((m) => {
      const policy = overrides[m.name];
      const defaultPolicy = defaults[m.name];
      let mode: 'inherit' | 'free_then_cheap' | 'lock' = 'inherit';
      if (policy && (policy.mode === 'lock' || policy.mode === 'fixed')) mode = 'lock';
      else if (policy && policy.mode === 'free_then_cheap') mode = 'free_then_cheap';
      else if (defaultPolicy && defaultPolicy.strategy === 'free_then_cheap') mode = 'free_then_cheap';
      const opts = (['inherit', 'free_then_cheap', 'lock'] as const)
        .map((v) => `<option value="${v}"${v === mode ? ' selected' : ''}>${esc(optionLabels[v])}</option>`)
        .join('');
      return (
        `<div class="agy-hub-override-row">` +
        `<span class="agy-hub-override-name">${esc(m.displayName || m.name)}</span>` +
        `<select class="agy-hub-select" data-agy-hub-control="subagent-override" data-agy-hub-value="${esc(m.name)}">${opts}</select>` +
        `</div>`
      );
    })
    .join('');
  return (
    `<details class="agy-hub-accordion">` +
    `<summary>Subagent Overrides</summary>` +
    `<div class="agy-hub-accordion-body">` +
    `<button type="button" class="agy-hub-btn" data-agy-hub-control="apply-free-cheap-fast">Apply Free \u2192 Cheap \u2192 Fast</button>` +
    (rows || `<div class="agy-hub-empty">No subagent models</div>`) +
    `</div>` +
    `</details>`
  );
}

/** Full Overview panel body (header is rendered separately by the popover). */
export function renderOverviewPanel(deps: ProviderCardDeps): string {
  const activities = deps.snapshot?.activeSubagents || [];
  const drawer =
    deps.taskDrawerHtml !== undefined
      ? deps.taskDrawerHtml
      : deps.snapshot && (deps.snapshot.state?.tasks?.length ?? 0) > 0
        ? renderTaskDrawer(deps.snapshot, deps.now)
        : '';

  return (
    `<div class="agy-hub-overview" data-agy-hub-card="overview">` +
    renderAnomalies(activities) +
    renderOverviewMetricsCard(deps) +
    renderProviderRows(deps) +
    renderOverrides(deps) +
    drawer +
    (deps.priorityModalOpen === true ? renderPriorityModal(deps) : '') +
    `</div>`
  );
}
