"use strict";
/**
 * Contract UI v1 §1.1–1.3 / §2 — redesigned Overview panel.
 * Contract UI v2 §5 — compact Global Analytics launcher card.
 *
 * Pure string renderer (no DOM access). Only relative imports allowed.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.METRIC_RANGE_OPTIONS = void 0;
exports.activeRoutingTier = activeRoutingTier;
exports.renderRoutingStrip = renderRoutingStrip;
exports.activeRoutingMode = activeRoutingMode;
exports.renderRoutingModeToggle = renderRoutingModeToggle;
exports.normalizeMetricRange = normalizeMetricRange;
exports.renderMetricRangeSlider = renderMetricRangeSlider;
exports.renderMetricsCard = renderMetricsCard;
exports.renderOverviewHeader = renderOverviewHeader;
exports.formatTokenSpeed = formatTokenSpeed;
exports.mergeProviderPriorityOrder = mergeProviderPriorityOrder;
exports.renderOverviewPanel = renderOverviewPanel;
const types_1 = require("./types");
const sourceDock_1 = require("./sourceDock");
const taskDrawer_1 = require("./taskDrawer");
const CATEGORY_LABELS = {
    official: 'Official API',
    cli: 'Agent CLI',
    relay: 'Relays',
    local: 'Local Models',
};
function toIconMap(iconUrls) {
    if (!iconUrls)
        return undefined;
    if (iconUrls instanceof Map)
        return iconUrls;
    const map = new Map();
    for (const [k, v] of Object.entries(iconUrls)) {
        if (typeof v === 'string' && v)
            map.set(k, v);
    }
    return map;
}
function iconMap(deps) {
    return toIconMap(deps.iconUrls);
}
function categoryOf(provider) {
    if (provider.category)
        return provider.category;
    if (provider.driver === 'cli_subagent')
        return 'cli';
    if (provider.endpoint)
        return 'relay';
    return 'official';
}
const ROUTING_TIER_OPTIONS = [
    { id: 'free_first', label: 'Free First' },
    { id: 'cheap_workhorse', label: 'Workhorse' },
];
function normalizeRoutingTierTarget(raw) {
    const target = String(raw ?? '').trim().toLowerCase();
    if (!target)
        return null;
    const normalized = target.startsWith('tier:') ? target.slice('tier:'.length) : target;
    if (normalized === 'free_first')
        return 'free_first';
    if (normalized === 'cheap_workhorse' || normalized === 'workbuddy_cli')
        return 'cheap_workhorse';
    return null;
}
/** Resolve the active routing tier (legacy `workbuddy_cli` maps to `cheap_workhorse`). */
function activeRoutingTier(snapshot) {
    const routing = snapshot?.state?.routing;
    if (!routing)
        return null;
    if (routing.allowAgentPickEngine === true)
        return null;
    return normalizeRoutingTierTarget(routing.lockedTarget);
}
/** Contract UI v3.3 §3.1 — 2-state sliding routing tier toggle (`Free First` ⇄ `Workhorse`). */
function renderRoutingStrip(snapshot) {
    const active = activeRoutingTier(snapshot);
    const rawTarget = String(snapshot?.state?.routing?.lockedTarget ?? '').trim();
    const normalizedRaw = rawTarget.toLowerCase().replace(/^tier:/, '');
    const lockedTarget = rawTarget && normalizedRaw !== 'auto' && normalizeRoutingTierTarget(rawTarget) === null ? rawTarget : '';
    const options = ROUTING_TIER_OPTIONS.map((tier) => {
        const isActive = tier.id === active;
        return (`<button type="button" class="agy-hub-tier-option${isActive ? ' agy-hub-active' : ''}" ` +
            `data-agy-hub-control="tier" data-agy-hub-value="${(0, types_1.esc)(tier.id)}" ` +
            `aria-pressed="${isActive ? 'true' : 'false'}">${(0, types_1.esc)(tier.label)}</button>`);
    }).join('');
    const thumbTransform = active === 'cheap_workhorse' ? 'transform:translateX(100%)' : 'transform:translateX(0)';
    const thumbStyle = active === null ? `${thumbTransform};opacity:0` : thumbTransform;
    const lockedNote = lockedTarget
        ? `<span class="agy-hub-tier-locked-note" title="Locked routing target">Locked: ${(0, types_1.esc)(lockedTarget)}</span>`
        : '';
    return (`<div class="agy-hub-routing-strip">` +
        `<div class="agy-hub-tier-toggle" role="group" aria-label="Routing Tier" data-agy-active-tier="${active ?? 'none'}"` +
        `${lockedTarget ? ` data-agy-locked-target="${(0, types_1.esc)(lockedTarget)}"` : ''}>` +
        `<span class="agy-hub-tier-thumb" style="${thumbStyle}" aria-hidden="true"></span>` +
        options +
        `</div>` +
        lockedNote +
        `</div>`);
}
/** Resolve the active routing mode (`locked` vs `auto`) from hub state. */
function activeRoutingMode(snapshot) {
    const routing = snapshot?.state?.routing;
    if (!routing)
        return 'auto';
    if (typeof routing.allowAgentPickEngine === 'boolean') {
        return routing.allowAgentPickEngine ? 'auto' : 'locked';
    }
    const target = String(routing.lockedTarget || '').trim();
    return target && target !== 'auto' ? 'locked' : 'auto';
}
/** Contract UI v3.5 §2.5 — 2-state sliding routing mode toggle (`Locked` ⇄ `Agent Auto`). */
function renderRoutingModeToggle(snapshot) {
    const mode = activeRoutingMode(snapshot);
    const options = [
        { id: 'locked', label: 'Locked' },
        { id: 'auto', label: 'Agent Auto' },
    ]
        .map((opt) => {
        const isActive = opt.id === mode;
        return (`<button type="button" class="agy-hub-mode-option${isActive ? ' agy-hub-active' : ''}" ` +
            `data-agy-hub-control="routing-mode" data-agy-hub-value="${opt.id}" ` +
            `aria-pressed="${isActive ? 'true' : 'false'}">${opt.label}</button>`);
    })
        .join('');
    return (`<div class="agy-hub-routing-mode" role="group" aria-label="Routing Mode" data-agy-active-mode="${mode}">` +
        `<span class="agy-hub-mode-thumb" style="transform:translateX(${mode === 'auto' ? '100%' : '0'})" aria-hidden="true"></span>` +
        options +
        `</div>`);
}
function activeCount(activities) {
    return activities.filter((a) => a.status === 'running' || a.status === 'waiting').length;
}
/** Contract UI v3.4 §3.2 — 4-stop cumulative metrics ranges. */
exports.METRIC_RANGE_OPTIONS = [
    { id: 'today', label: 'Today' },
    { id: 'yesterday', label: 'Yesterday' },
    { id: '7d', label: '7D' },
    { id: '30d', label: '30D' },
];
function normalizeMetricRange(value) {
    if (value === 'yesterday' || value === '7d' || value === '30d')
        return value;
    return 'today';
}
/** Contract UI v3.4 §3.2 — 4-stop sliding range toggle (`Today` | `Yesterday` | `7D` | `30D`). */
function renderMetricRangeSlider(active) {
    const range = normalizeMetricRange(active);
    const idx = Math.max(0, exports.METRIC_RANGE_OPTIONS.findIndex((r) => r.id === range));
    const options = exports.METRIC_RANGE_OPTIONS.map((r) => {
        const isActive = r.id === range;
        return (`<button type="button" class="agy-hub-range-option${isActive ? ' agy-hub-active' : ''}" ` +
            `data-agy-hub-control="metric-range" data-agy-hub-value="${(0, types_1.esc)(r.id)}" ` +
            `aria-pressed="${isActive ? 'true' : 'false'}">${(0, types_1.esc)(r.label)}</button>`);
    }).join('');
    return (`<div class="agy-hub-range-toggle" role="group" aria-label="Metrics Range" data-agy-active-range="${(0, types_1.esc)(range)}">` +
        `<span class="agy-hub-range-thumb" style="transform:translateX(${idx * 100}%)" aria-hidden="true"></span>` +
        options +
        `</div>`);
}
/** Contract UI v3.4 §3.2 — unified range-slider metrics card with integrated Open Analytics. */
function renderMetricsCard(opts) {
    const range = normalizeMetricRange(opts.activeRange);
    const expanded = opts.expanded === true;
    const scope = opts.scope === 'overview' ? 'overview' : 'provider';
    const providerId = opts.providerId || scope;
    const runSub = opts.runSub
        ? `<span class="agy-hub-tile-sub">${(0, types_1.esc)(opts.runSub)}</span>`
        : '';
    return (`<div class="agy-hub-card agy-hub-metrics-card" data-agy-metrics-scope="${(0, types_1.esc)(scope)}" data-agy-metric-range="${(0, types_1.esc)(range)}">` +
        renderMetricRangeSlider(range) +
        `<div class="agy-hub-tile-grid agy-hub-tile-grid--3" data-agy-provider-metrics="${(0, types_1.esc)(providerId)}">` +
        `<div class="agy-hub-tile agy-hub-tile--run"><span class="agy-hub-tile-label">This Run</span>` +
        `<span class="agy-hub-tile-value agy-hub-tabular">${(0, types_1.esc)((0, types_1.formatTokens)(opts.runTokens))}</span>` +
        runSub +
        `</div>` +
        `<div class="agy-hub-tile agy-hub-tile--tokens"><span class="agy-hub-tile-label">Tokens</span>` +
        `<span class="agy-hub-tile-value agy-hub-tabular">${(0, types_1.esc)((0, types_1.formatTokens)(opts.tokens))}</span>` +
        `</div>` +
        `<div class="agy-hub-tile agy-hub-tile--spent"><span class="agy-hub-tile-label">Spent</span>` +
        `<span class="agy-hub-tile-value agy-hub-tabular">${(0, types_1.esc)(opts.spendLabel || '\u2014')}</span>` +
        `</div>` +
        `</div>` +
        `<div class="agy-hub-metrics-actions">` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-analytics-open-btn${expanded ? ' agy-hub-active' : ''}" data-agy-hub-control="toggle-stats">${expanded ? 'Close Analytics' : 'Open Analytics \u2197'}</button>` +
        `</div>` +
        `</div>`);
}
/** Fixed panel header: title, active/idle pill, top-right tok/s rate, routing toggle, refresh button. */
function renderOverviewHeader(deps) {
    const activities = deps.snapshot?.activeSubagents || [];
    const active = activeCount(activities);
    const errors = Number(deps.snapshot?.errorAgentCount || 0);
    const pillClass = errors > 0 ? 'agy-hub-pill--err' : active > 0 ? 'agy-hub-pill--active' : 'agy-hub-pill--idle';
    const pillText = errors > 0 ? `${errors} error${errors === 1 ? '' : 's'}` : active > 0 ? `${active} active` : 'Idle';
    return (`<header class="agy-hub-panel-head">` +
        `<div class="agy-hub-panel-title">Subagent Hub</div>` +
        `<span class="agy-hub-pill ${pillClass}">${(0, types_1.esc)(pillText)}</span>` +
        `<span class="agy-hub-head-spacer"></span>` +
        renderRoutingModeToggle(deps.snapshot) +
        renderRoutingStrip(deps.snapshot) +
        `<button type="button" class="agy-hub-icon-btn" data-agy-hub-control="refresh-hub" title="Refresh" aria-label="Refresh">\u21bb</button>` +
        `<span class="agy-hub-head-rate agy-hub-tabular" title="Live tok/s rate" aria-label="Token rate" data-agy-head-rate="overview">${(0, types_1.esc)(formatTokenSpeed(resolveTokenSpeed(deps)))}</span>` +
        `</header>`);
}
function renderAnomalies(activities) {
    const anomalous = activities.filter((a) => a.anomaly && (a.status === 'running' || a.status === 'waiting' || a.status === 'failed'));
    if (anomalous.length === 0)
        return '';
    const first = anomalous[0];
    const anomaly = first.anomaly;
    const severity = anomaly.severity;
    const more = anomalous.length > 1 ? ` (+${anomalous.length - 1} more)` : '';
    return (`<div class="agy-hub-anomaly-banner" data-agy-anomaly-severity="${(0, types_1.esc)(severity)}">` +
        `<div class="agy-hub-anomaly-head">` +
        `<span class="agy-hub-anomaly-title">Anomalies &amp; Alerts</span>` +
        `<span class="agy-hub-anomaly-badge">${(0, types_1.esc)(severity.replace(/_/g, ' '))}</span>` +
        `</div>` +
        `<div class="agy-hub-anomaly-msg">${(0, types_1.esc)(anomaly.message)}${(0, types_1.esc)(more)}</div>` +
        `<div class="agy-hub-anomaly-actions">` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--danger" data-agy-hub-control="abort-activity" data-agy-hub-value="${(0, types_1.esc)(first.id)}">Abort</button>` +
        `<button type="button" class="agy-hub-btn" data-agy-hub-control="recover-activity" data-agy-hub-value="${(0, types_1.esc)(first.id)}">Recover</button>` +
        `</div>` +
        `</div>`);
}
function formatTokenSpeed(tps) {
    if (!Number.isFinite(tps) || tps <= 0)
        return '0 tok/s';
    if (tps >= 1000)
        return `${(tps / 1000).toFixed(1)}k tok/s`;
    if (Number.isInteger(tps) || Math.abs(tps - Math.round(tps)) < 0.05)
        return `${Math.round(tps)} tok/s`;
    if (tps >= 10)
        return `${tps.toFixed(1).replace(/\.0$/, '')} tok/s`;
    return `${tps.toFixed(1)} tok/s`;
}
function resolveTokenSpeed(deps) {
    const activities = deps.snapshot?.activeSubagents || [];
    let live = 0;
    for (const a of activities) {
        if (a.status !== 'running' && a.status !== 'waiting')
            continue;
        if (typeof a.tokensPerSec === 'number' && Number.isFinite(a.tokensPerSec) && a.tokensPerSec > 0) {
            live += a.tokensPerSec;
        }
    }
    if (live > 0)
        return live;
    const snapSpeed = deps.snapshot?.tokensPerSec;
    return typeof snapSpeed === 'number' && Number.isFinite(snapSpeed) && snapSpeed > 0 ? snapSpeed : 0;
}
function toNonNegNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}
function overviewRunMetrics(deps) {
    const activities = deps.snapshot?.activeSubagents || [];
    let runTokens = 0;
    for (const a of activities) {
        if (a.status !== 'running' && a.status !== 'waiting')
            continue;
        runTokens += toNonNegNumber(a.totalTokens);
    }
    if (runTokens <= 0 && deps.snapshot?.providerStats) {
        for (const ps of Object.values(deps.snapshot.providerStats)) {
            runTokens += toNonNegNumber(ps.runTokens);
        }
    }
    if (runTokens <= 0)
        runTokens = toNonNegNumber(deps.stats?.session?.totalTokens);
    const hit = deps.stats?.session?.cacheHitTokens ?? 0;
    const miss = deps.stats?.session?.cacheMissTokens ?? 0;
    const rate = (0, types_1.cacheRate)(hit, miss);
    return {
        runTokens,
        ...(rate !== '\u2014' ? { runSub: `${rate} cache` } : {}),
    };
}
function overviewRangeMetrics(deps, range) {
    const summary = deps.snapshot?.windowStats?.overall?.[range];
    let tokens;
    if (summary && typeof summary.tokens === 'number' && Number.isFinite(summary.tokens)) {
        tokens = summary.tokens;
    }
    if (tokens === undefined && range === 'today') {
        const legacy = deps.stats?.today?.totalTokens;
        if (typeof legacy === 'number' && Number.isFinite(legacy) && legacy > 0) {
            tokens = legacy;
        }
        else if (deps.snapshot?.providerStats) {
            tokens = Object.values(deps.snapshot.providerStats).reduce((sum, ps) => sum + toNonNegNumber(ps.todayTokens), 0);
        }
    }
    const spendRaw = summary?.spendLabel;
    const spendLabel = typeof spendRaw === 'string' && spendRaw.trim() ? spendRaw.trim() : '\u2014';
    return { tokens: tokens ?? 0, spendLabel };
}
function renderOverviewMetricsCard(deps) {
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
function providerStatusText(provider, snapshot, now) {
    const quota = (0, types_1.hudLookupProviderEntry)(snapshot?.state?.quotas, provider.id);
    if (quota) {
        if ((0, types_1.isCoolingDown)(quota.cooldownUntil, now)) {
            return `cooldown ${(0, types_1.formatCountdown)(quota.cooldownUntil, now)}`;
        }
        if (typeof quota.balance === 'number') {
            return `${quota.currency || ''}${quota.balance}`;
        }
        if (typeof quota.remainingToday === 'number') {
            return `${quota.remainingToday} left`;
        }
    }
    if (provider.id === 'deepseek') {
        const b = (0, types_1.balanceText)(deps_balance(snapshot));
        if (b !== '--')
            return b;
    }
    return provider.configured ? 'ready' : 'unconfigured';
}
function deps_balance(snapshot) {
    const bal = snapshot?.state?.deepseek?.balanceCny;
    if (typeof bal !== 'number')
        return null;
    return { isAvailable: true, currency: 'CNY', totalBalance: String(bal), grantedBalance: null, toppedUpBalance: null, fetchedAt: null, refreshing: false };
}
/** Resolve the cooldown `until` ISO timestamp for a provider, if any. */
function cooldownUntil(provider, snapshot) {
    const quota = (0, types_1.hudLookupProviderEntry)(snapshot?.state?.quotas, provider.id);
    if (quota?.cooldownUntil)
        return quota.cooldownUntil;
    const entry = (0, types_1.hudLookupProviderEntry)(snapshot?.state?.cooldowns, provider.id);
    if (entry?.until)
        return entry.until;
    return undefined;
}
function renderAddProviderForm(deps) {
    const kind = deps.addProviderKind === 'local' ? 'local' : 'api';
    const draft = deps.addProviderDraft || {};
    const apiKeyField = kind === 'api'
        ? `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">API Key</span>` +
            `<input class="agy-hub-input" type="password" autocomplete="off" name="apiKey" ` +
            `data-agy-hub-input="add-provider-api-key" placeholder="API key" /></label>`
        : '';
    return (`<div class="agy-hub-add-provider" data-agy-add-kind="${kind}">` +
        `<div class="agy-hub-ctrl-grid">` +
        `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Kind</span>` +
        `<select class="agy-hub-select" name="kind" data-agy-hub-control="add-provider-kind">` +
        `<option value="api"${kind === 'api' ? ' selected' : ''}>API</option>` +
        `<option value="local"${kind === 'local' ? ' selected' : ''}>Local</option>` +
        `</select></label>` +
        `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Name</span>` +
        `<input class="agy-hub-input" type="text" name="label" data-agy-hub-input="add-provider-name" ` +
        `placeholder="Provider name" value="${(0, types_1.esc)(draft.name || '')}" /></label>` +
        `<label class="agy-hub-ctrl-field agy-hub-add-span"><span class="agy-hub-ctrl-label">Base URL</span>` +
        `<input class="agy-hub-input" type="url" name="baseUrl" data-agy-hub-input="add-provider-base-url" ` +
        `placeholder="https://api.example.com/v1" value="${(0, types_1.esc)(draft.baseUrl || '')}" /></label>` +
        apiKeyField +
        `<label class="agy-hub-ctrl-field"><span class="agy-hub-ctrl-label">Default Model</span>` +
        `<input class="agy-hub-input" type="text" name="defaultModel" data-agy-hub-input="add-provider-default-model" ` +
        `placeholder="default model" value="${(0, types_1.esc)(draft.defaultModel || '')}" /></label>` +
        `</div>` +
        `<div class="agy-hub-add-actions">` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-btn--primary" ` +
        `data-agy-hub-control="add-provider-submit">Add Provider</button>` +
        `<button type="button" class="agy-hub-btn agy-hub-btn--sm" ` +
        `data-agy-hub-control="toggle-add-provider">Cancel</button>` +
        `</div>` +
        `</div>`);
}
function renderProviderRows(deps) {
    const providers = deps.snapshot?.providers || [];
    const entries = (0, types_1.collapseHudWorkbuddyOverviewProviders)(providers, deps.selectedProviderId, deps.activeWorkbuddySourceId, deps.snapshot);
    const pinned = new Set(deps.snapshot?.state?.ui?.pinnedSlots || []);
    const icons = iconMap(deps);
    const rows = entries
        .map(({ provider: p, unifiedWorkbuddy, unifiedWorkbuddySource }) => {
        const cat = categoryOf(p);
        const status = providerStatusText(p, deps.snapshot, deps.now);
        const valueId = unifiedWorkbuddy ? (unifiedWorkbuddySource ?? types_1.WORKBUDDY_SOURCE_CN) : p.id;
        const label = unifiedWorkbuddy ? 'WorkBuddy' : p.label || p.id;
        const isPinned = (0, types_1.isHudWorkbuddyAlias)(p.id)
            ? [...pinned].some((id) => (0, types_1.isHudWorkbuddyAlias)(id))
            : pinned.has(p.id) || [...pinned].some((id) => (0, types_1.hudProviderIdsMatch)(id, p.id));
        const active = unifiedWorkbuddy
            ? (0, types_1.hudWorkbuddyGroupMatch)(p.id, deps.selectedProviderId)
            : p.id === deps.selectedProviderId || (0, types_1.hudProviderIdsMatch)(p.id, deps.selectedProviderId);
        const until = cooldownUntil(p, deps.snapshot);
        const cooling = (0, types_1.isCoolingDown)(until, deps.now);
        const dotClass = !p.configured ? 'agy-hub-dot--idle' : cooling ? 'agy-hub-dot--cooldown' : 'agy-hub-dot--ok';
        const rowClass = `agy-hub-prov-row` +
            (active ? ' agy-hub-prov-row--active' : '') +
            (cooling ? ' agy-hub-cooldown' : '');
        const meta = cooling ? `cooldown ${(0, types_1.formatCountdown)(until, deps.now)}` : status;
        const compaction = (0, taskDrawer_1.providerCompactionSummary)(deps.snapshot, p.id);
        const compactionBadge = compaction ? (0, taskDrawer_1.renderCompactionBadge)(compaction) : '';
        return (`<div class="${rowClass}"${unifiedWorkbuddy ? ' data-agy-hub-wb-unified="true"' : ''}>` +
            `<button type="button" class="agy-hub-prov-main" data-agy-hub-control="select-provider" data-agy-hub-value="${(0, types_1.esc)(valueId)}">` +
            (0, sourceDock_1.renderIconSlot)(p.id, label, icons, p.endpoint, 'agy-hub-icon-slot--sm') +
            `<span class="agy-hub-prov-name">${(0, types_1.esc)(label)}</span>` +
            `<span class="agy-hub-prov-cat">${(0, types_1.esc)(CATEGORY_LABELS[cat])}</span>` +
            compactionBadge +
            `<span class="agy-hub-dot ${dotClass}" aria-hidden="true"></span>` +
            `<span class="agy-hub-prov-status">${(0, types_1.esc)(meta)}</span>` +
            `</button>` +
            `<button type="button" class="agy-hub-pin-btn${isPinned ? ' agy-hub-active' : ''}" ` +
            `data-agy-hub-control="pin" data-agy-hub-value="${(0, types_1.esc)(valueId)}" ` +
            `title="${isPinned ? 'Unpin' : 'Pin'}" aria-label="${isPinned ? 'Unpin' : 'Pin'}">\u2605</button>` +
            `</div>`);
    })
        .join('');
    const listHtml = `<div class="agy-hub-prov-list">${rows || `<div class="agy-hub-empty">No providers configured</div>`}</div>`;
    const addOpen = deps.addProviderOpen === true;
    const addToggle = `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-add-toggle${addOpen ? ' agy-hub-active' : ''}" ` +
        `data-agy-hub-control="toggle-add-provider" aria-expanded="${addOpen ? 'true' : 'false'}">+ Add Provider</button>`;
    const priorityEnabled = deps.snapshot?.state?.providerPriority?.enabled === true;
    const priorityBtn = `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-priority-btn${priorityEnabled ? ' agy-hub-active' : ''}" ` +
        `data-agy-hub-control="open-priority-modal">` +
        `Subagents Priority <span class="agy-hub-priority-badge${priorityEnabled ? ' agy-hub-priority-badge--on' : ''}">${priorityEnabled ? 'On' : 'Off'}</span>` +
        `</button>`;
    return (`<div class="agy-hub-card agy-hub-providers-card">` +
        listHtml +
        `<div class="agy-hub-prov-footer">${addToggle}${priorityBtn}</div>` +
        (addOpen ? renderAddProviderForm(deps) : '') +
        `</div>`);
}
/** Merge saved priority order with all visible providers (each provider once). */
function mergeProviderPriorityOrder(providers, savedOrder) {
    const byId = new Map();
    for (const p of providers)
        byId.set(p.id, p);
    const out = [];
    const seen = new Set();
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
function renderPriorityModal(deps) {
    const providers = deps.snapshot?.providers || [];
    const priority = deps.snapshot?.state?.providerPriority;
    const enabled = priority?.enabled === true;
    const ordered = mergeProviderPriorityOrder(providers, priority?.order);
    const icons = iconMap(deps);
    const rows = ordered
        .map((p, idx) => {
        const isFirst = idx === 0;
        const isLast = idx === ordered.length - 1;
        return (`<div class="agy-hub-priority-row" data-agy-hub-provider="${(0, types_1.esc)(p.id)}">` +
            `<span class="agy-hub-priority-rank">#${idx + 1}</span>` +
            (0, sourceDock_1.renderIconSlot)(p.id, p.label || p.id, icons, p.endpoint, 'agy-hub-icon-slot--sm') +
            `<span class="agy-hub-priority-name">${(0, types_1.esc)(p.label || p.id)}</span>` +
            `<span class="agy-hub-priority-actions">` +
            `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-priority-move-btn" ` +
            `data-agy-hub-control="priority-move-up" data-agy-hub-value="${(0, types_1.esc)(p.id)}" ` +
            `aria-label="Move ${(0, types_1.esc)(p.label || p.id)} up"${isFirst ? ' disabled' : ''}>\u2191</button>` +
            `<button type="button" class="agy-hub-btn agy-hub-btn--sm agy-hub-priority-move-btn" ` +
            `data-agy-hub-control="priority-move-down" data-agy-hub-value="${(0, types_1.esc)(p.id)}" ` +
            `aria-label="Move ${(0, types_1.esc)(p.label || p.id)} down"${isLast ? ' disabled' : ''}>\u2193</button>` +
            `</span>` +
            `</div>`);
    })
        .join('');
    return (`<div class="agy-hub-wb-modal-backdrop" role="dialog" aria-modal="true" aria-label="Subagents Priority">` +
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
        `</div>`);
}
function renderOverrides(deps) {
    const config = deps.subagentConfig;
    const models = config?.models || [];
    const overrides = deps.snapshot?.state?.subagentOverrides || {};
    const defaults = deps.snapshot?.state?.subagentDefaults || {};
    const optionLabels = {
        inherit: 'Inherit',
        free_then_cheap: 'Free \u2192 Cheap \u2192 Fast',
        lock: 'Lock',
    };
    const rows = models
        .map((m) => {
        const policy = overrides[m.name];
        const defaultPolicy = defaults[m.name];
        let mode = 'inherit';
        if (policy && (policy.mode === 'lock' || policy.mode === 'fixed'))
            mode = 'lock';
        else if (policy && policy.mode === 'free_then_cheap')
            mode = 'free_then_cheap';
        else if (defaultPolicy && defaultPolicy.strategy === 'free_then_cheap')
            mode = 'free_then_cheap';
        const opts = ['inherit', 'free_then_cheap', 'lock']
            .map((v) => `<option value="${v}"${v === mode ? ' selected' : ''}>${(0, types_1.esc)(optionLabels[v])}</option>`)
            .join('');
        return (`<div class="agy-hub-override-row">` +
            `<span class="agy-hub-override-name">${(0, types_1.esc)(m.displayName || m.name)}</span>` +
            `<select class="agy-hub-select" data-agy-hub-control="subagent-override" data-agy-hub-value="${(0, types_1.esc)(m.name)}">${opts}</select>` +
            `</div>`);
    })
        .join('');
    return (`<details class="agy-hub-accordion">` +
        `<summary>Subagent Overrides</summary>` +
        `<div class="agy-hub-accordion-body">` +
        `<button type="button" class="agy-hub-btn" data-agy-hub-control="apply-free-cheap-fast">Apply Free \u2192 Cheap \u2192 Fast</button>` +
        (rows || `<div class="agy-hub-empty">No subagent models</div>`) +
        `</div>` +
        `</details>`);
}
/** Full Overview panel body (header is rendered separately by the popover). */
function renderOverviewPanel(deps) {
    const activities = deps.snapshot?.activeSubagents || [];
    const drawer = deps.taskDrawerHtml !== undefined
        ? deps.taskDrawerHtml
        : deps.snapshot && (deps.snapshot.state?.tasks?.length ?? 0) > 0
            ? (0, taskDrawer_1.renderTaskDrawer)(deps.snapshot, deps.now)
            : '';
    return (`<div class="agy-hub-overview" data-agy-hub-card="overview">` +
        renderAnomalies(activities) +
        renderOverviewMetricsCard(deps) +
        renderProviderRows(deps) +
        renderOverrides(deps) +
        drawer +
        (deps.priorityModalOpen === true ? renderPriorityModal(deps) : '') +
        `</div>`);
}
//# sourceMappingURL=overviewPanel.js.map