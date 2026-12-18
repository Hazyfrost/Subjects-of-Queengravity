/**
 * Contract UI v1 §1.2 / §1.3 + v3.3 §2.3 — floating background-less dock.
 *
 * Renders the left rail of the popover: a transparent flex column of squircle
 * buttons. Slot 1 is always the 52×52 circular Hub Keystone (Overview); slots
 * 2..N are strictly the user's pinned favorite providers from
 * `snapshot.state.ui.pinnedSlots` (max `MAX_DOCK_PRESETS`). Providers not in the
 * favorites dock are reached via Overview / Scheme B instead.
 *
 * Only relative `./types` imports are allowed here (HUD bundler constraint).
 */

import {
  clampVisualCount,
  esc,
  hudLookupProviderEntry,
  hudProviderIdsMatch,
  hudProviderLookupKeys,
  hudWorkbuddyGroupMatch,
  isHudWorkbuddyAlias,
  isWorkbuddyProviderId,
  normalizeHudWorkbuddySourceId,
  providerAccentColor,
  providerMonogram,
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
  type HudVisualTelemetry,
  type VisibleProviderSummary,
  type WorkbuddySourceId,
} from './types';

/** Maximum number of preset provider buttons (excluding Overview keystone). */
export const MAX_DOCK_PRESETS = 6;

/** Status dot state for a dock button. */
export type DockStatus = 'ok' | 'warn' | 'cooldown' | 'running';

/** Dependencies injected by the caller (providerCards / popover renderer). */
export interface SourceDockDeps {
  /** All visible providers from the hub snapshot. */
  providers: VisibleProviderSummary[];
  /** Favorite provider ids from `snapshot.state.ui.pinnedSlots` (favorites-only dock). */
  pinnedSlots?: string[];
  /** Currently selected provider id (or `'overview'`). */
  activeProviderId: string;
  /** Number of subagents currently in an error state (drives red pill). */
  errorAgentCount?: number;
  /** Resolved online icon data URLs keyed by icon id (from iconHydrator). */
  iconUrls?: Map<string, string>;
  /** Per-provider status used for the corner dot. */
  providerStatus?: Record<string, DockStatus>;
  /** Provider IDs disabled by the user. */
  disabledProviders?: string[];
  /** Contract unified view v1 §A.2 — active canonical WorkBuddy source for unified dock entry. */
  activeWorkbuddySourceId?: WorkbuddySourceId;
  /** Number of WorkBuddy v2 action alerts (legacy fallback). */
  workbuddyAlertCount?: number;
  /** Contract v1 §F — per-source WorkBuddy action alert counts keyed by source id. */
  workbuddyAlertCounts?: Partial<Record<string, number>>;
  /** Optional override for "now" (ms) used for cooldown checks. */
  now?: number;
  /** contract_ui_v3.2 §4.1 — pushed HUD visual telemetry for the Hub keystone. */
  visualState?: HudVisualTelemetry;
}

/**
 * Select the favorite providers that should appear as dock buttons
 * (Contract UI v3.3 §2.3 — favorites-only dock).
 *
 * - Renders ONLY providers present in `snapshot.state.ui.pinnedSlots`
 *   (an explicit or omitted `[]` renders no provider buttons; fresh state
 *   defaults to `['deepseek']` on the Hub side).
 * - Preserves pinned order, deduplicates ids, skips unknown providers, and caps
 *   at `MAX_DOCK_PRESETS`.
 */
export function selectDockProviders(
  providers: VisibleProviderSummary[],
  pinnedSlots: string[] = [],
): VisibleProviderSummary[] {
  const byId = new Map<string, VisibleProviderSummary>();
  const providerList = (providers || []).filter((provider) => provider && provider.id);
  for (const provider of providerList) {
    if (!byId.has(provider.id)) byId.set(provider.id, provider);
  }
  const hasPerSourceWorkbuddy = providerList.some(
    (p) => p.id === WORKBUDDY_SOURCE_CN || p.id === WORKBUDDY_SOURCE_INTL,
  );
  const ordered: VisibleProviderSummary[] = [];
  const seen = new Set<string>();
  for (const id of pinnedSlots || []) {
    if (typeof id !== 'string' || !id || id === 'overview') continue;
    const isWbPinned = isHudWorkbuddyAlias(id);
    const sourceId = normalizeHudWorkbuddySourceId(id);
    const seenKey =
      hasPerSourceWorkbuddy && isWbPinned
        ? '__workbuddy_unified__'
        : (sourceId ?? id);
    if (seen.has(seenKey)) continue;
    seen.add(seenKey);
    let provider: VisibleProviderSummary | undefined;
    if (hasPerSourceWorkbuddy && isWbPinned) {
      const pinnedSource = normalizeHudWorkbuddySourceId(id);
      provider =
        (pinnedSource
          ? providerList.find(
              (p) => p.id === pinnedSource || normalizeHudWorkbuddySourceId(p.id) === pinnedSource,
            )
          : undefined) ??
        providerList.find((p) => p.id === WORKBUDDY_SOURCE_CN) ??
        providerList.find((p) => p.id === WORKBUDDY_SOURCE_INTL) ??
        providerList.find((p) => isWorkbuddyProviderId(p.id));
    } else {
      provider =
        byId.get(id) ??
        (sourceId
          ? providerList.find((p) => normalizeHudWorkbuddySourceId(p.id) === sourceId)
          : undefined);
    }
    if (!provider) continue;
    ordered.push(provider);
    if (ordered.length >= MAX_DOCK_PRESETS) break;
  }
  return ordered;
}

/**
 * Render a single icon slot. When an online icon URL is available it renders an
 * `<img>` (hydrated later by iconHydrator); otherwise it renders a monogram
 * fallback tinted with the brand accent color.
 */
export function renderIconSlot(
  iconId: string,
  label: string,
  iconUrls?: Map<string, string>,
  endpoint?: string,
  sizeClass?: string,
): string {
  const size = sizeClass ? ` ${esc(sizeClass)}` : '';
  const dataUrl = iconUrls ? iconUrls.get(iconId) : undefined;
  const endpointAttr = endpoint ? ` data-agy-icon-endpoint="${esc(endpoint)}"` : '';
  if (dataUrl) {
    return (
      `<span class="agy-hub-icon-slot agy-hub-icon-slot--img${size}" data-agy-icon-id="${esc(iconId)}"${endpointAttr}>` +
      `<img class="agy-hub-icon-img" src="${esc(dataUrl)}" alt="${esc(label)}" draggable="false" />` +
      `</span>`
    );
  }
  const monogram = providerMonogram(iconId, label);
  const accent = providerAccentColor(iconId);
  return (
    `<span class="agy-hub-icon-slot agy-hub-icon-slot--mono${size}" ` +
    `data-agy-icon-id="${esc(iconId)}"${endpointAttr} ` +
    `style="--agy-icon-accent:${esc(accent)}" aria-label="${esc(label)}">` +
    `<span class="agy-hub-icon-mono">${esc(monogram)}</span>` +
    `</span>`
  );
}

const SUPERELLIPSE_RING_SVG =
  `<svg class="agy-hub-dock-ring" viewBox="0 0 44 44" aria-hidden="true">` +
  `<path d="M 22,0.75 C 38.2,0.75 43.25,5.8 43.25,22 C 43.25,38.2 38.2,43.25 22,43.25 C 5.8,43.25 0.75,38.2 0.75,22 C 0.75,5.8 5.8,0.75 22,0.75 Z" />` +
  `</svg>`;

/** Resolved visual affordances for the enlarged circular Hub keystone button. */
export interface KeystoneVisualState {
  phase?: string;
  running: boolean;
  activeCount: number;
  locked: boolean;
  anomaly: 'low' | 'high' | null;
}

/** Derive `data-running` / `data-locked` / `data-anomaly` for the Hub keystone. */
export function resolveKeystoneVisual(
  deps: Pick<SourceDockDeps, 'visualState' | 'errorAgentCount' | 'providerStatus'>,
): KeystoneVisualState {
  const vs = deps.visualState;
  const errorCount = Math.max(0, Number(deps.errorAgentCount || 0));
  const runningProviders = Object.values(deps.providerStatus || {}).filter((s) => s === 'running').length;
  if (vs && typeof vs === 'object') {
    const phase = vs.phase;
    let activeCount = clampVisualCount(vs.activeCount);
    const running =
      activeCount > 0 ||
      phase === 'running' ||
      phase === 'parallel' ||
      phase === 'waiting' ||
      phase === 'degraded';
    if (running && activeCount === 0) activeCount = phase === 'parallel' ? 2 : 1;
    const anomaly: 'low' | 'high' | null =
      phase === 'anomaly_high' || (typeof vs.anomalyLevel === 'number' && vs.anomalyLevel >= 4)
        ? 'high'
        : phase === 'anomaly_low' || (typeof vs.anomalyLevel === 'number' && vs.anomalyLevel >= 1)
          ? 'low'
          : null;
    return { phase, running, activeCount, locked: Boolean(vs.routingLocked), anomaly };
  }
  // Safe fallback when a legacy caller omits `visualState`.
  const activeCount = clampVisualCount(runningProviders);
  const anomaly: 'low' | 'high' | null = errorCount >= 2 ? 'high' : errorCount > 0 ? 'low' : null;
  return { running: activeCount > 0, activeCount, locked: false, anomaly };
}

const KEYSTONE_SVG =
  `<svg class="agy-hub-keystone-svg" width="52" height="52" viewBox="0 0 52 52" aria-hidden="true">` +
  `<circle class="hub-fill" cx="26" cy="26" r="26" />` +
  `<circle class="hub-inner-rim" cx="26" cy="26" r="23" stroke-width="1" />` +
  `</svg>`;

function keystoneDotsHtml(running: boolean, activeCount: number, phase: string | undefined): string {
  if (!running) return '';
  const count = Math.min(4, Math.max(1, activeCount || (phase === 'parallel' ? 2 : 1)));
  return (
    `<span class="hub-dots" data-count="${count}" aria-hidden="true">` +
    `<i class="hub-dot"></i>`.repeat(count) +
    `</span>`
  );
}

function statusDot(status: DockStatus | undefined): string {
  if (!status) return '';
  return `<span class="agy-hub-dock-dot agy-hub-dock-dot--${esc(status)}" aria-hidden="true"></span>`;
}

/**
 * Render the full left dock. The first button is always the Hub Keystone
 * (Overview); subsequent buttons are strictly the user's pinned favorites
 * (Contract UI v3.3 §2.3, max `MAX_DOCK_PRESETS`).
 *
 * Scheme B: when the active provider is not in the favorites dock, the Hub
 * Keystone receives `agy-hub-dock-parent` (visual "back to overview" affordance)
 * and NO temporary button is added.
 */
export function renderSourceDock(deps: SourceDockDeps): string {
  const activeId = deps.activeProviderId || 'overview';
  const providerList = (deps.providers || []).filter((provider) => provider && provider.id);
  const hasPerSourceWorkbuddy = providerList.some(
    (p) => p.id === WORKBUDDY_SOURCE_CN || p.id === WORKBUDDY_SOURCE_INTL,
  );
  const activeWorkbuddySource: WorkbuddySourceId =
    deps.activeWorkbuddySourceId === WORKBUDDY_SOURCE_CN
      ? WORKBUDDY_SOURCE_CN
      : deps.activeWorkbuddySourceId === WORKBUDDY_SOURCE_INTL
        ? WORKBUDDY_SOURCE_INTL
        : activeId === WORKBUDDY_SOURCE_INTL
          ? WORKBUDDY_SOURCE_INTL
          : WORKBUDDY_SOURCE_CN;
  const dockProviders = selectDockProviders(providerList, deps.pinnedSlots);
  const dockIds = new Set(dockProviders.map((p) => p.id));
  const activeInDock =
    dockIds.has(activeId) || dockProviders.some((p) => hudWorkbuddyGroupMatch(p.id, activeId));
  const viewingNonPreset = activeId !== 'overview' && !activeInDock;
  const errorCount = Number(deps.errorAgentCount || 0);
  const disabledSet = new Set(deps.disabledProviders || []);
  const isProviderDisabled = (providerId: string): boolean =>
    disabledSet.has(providerId) || [...disabledSet].some((id) => hudProviderIdsMatch(id, providerId));

  const overviewActive = activeId === 'overview';
  const keystone = resolveKeystoneVisual(deps);
  const overviewClasses = ['agy-hub-dock-btn', 'agy-hub-rail-overview', 'agy-hub-keystone'];
  if (overviewActive) overviewClasses.push('agy-hub-dock-btn--active');
  if (viewingNonPreset) overviewClasses.push('agy-hub-dock-parent');

  const overviewPill =
    errorCount > 0
      ? `<span class="agy-hub-err-pill" aria-label="${esc(String(errorCount))} ${errorCount === 1 ? 'error' : 'errors'}">${esc(
          errorCount > 99 ? '99+' : String(errorCount),
        )}</span>`
      : '';

  const keystoneAttrs =
    ` data-running="${keystone.running ? 'true' : 'false'}"` +
    ` data-locked="${keystone.locked ? 'true' : 'false'}"` +
    ` data-concurrency="${keystone.activeCount}"` +
    (keystone.anomaly ? ` data-anomaly="${keystone.anomaly}"` : '') +
    (keystone.phase ? ` data-phase="${esc(keystone.phase)}"` : '');

  // contract_ui_v3.2 §4.1 — enlarged 52×52 circular Hub keystone (SVG circles).
  // contract_ui_v3.5 §2.4 — dual-layer counter-rotating GPU polar-synced rainbow bloom.
  const overviewButton =
    `<button type="button" class="${overviewClasses.join(' ')}" ` +
    `data-agy-hub-control="select-provider" data-agy-hub-value="overview" ` +
    `title="Overview" aria-label="Overview"${keystoneAttrs}>` +
    `<span class="orb-glow-bloom" aria-hidden="true">` +
    `<span class="orb-glow-spotlight">` +
    `<span class="orb-glow-rainbow"></span>` +
    `</span>` +
    `</span>` +
    `<span class="orb-rainbow-ring" aria-hidden="true"></span>` +
    `<span class="orb-anomaly-ring" aria-hidden="true"></span>` +
    `<span class="orb-anomaly-orbit-glow" aria-hidden="true"></span>` +
    `<span class="orb-core">` +
    `<span class="agy-hub-keystone-shape">` +
    KEYSTONE_SVG +
    `<span class="hub-glyph agy-hub-keystone-glyph">${renderIconSlot('overview', 'Overview', deps.iconUrls)}</span>` +
    keystoneDotsHtml(keystone.running, keystone.activeCount, keystone.phase) +
    `</span>` +
    `</span>` +
    overviewPill +
    `</button>`;

  const providerButtons = dockProviders.map((provider) => {
    const isUnifiedWorkbuddy = hasPerSourceWorkbuddy && isWorkbuddyProviderId(provider.id);
    if (isUnifiedWorkbuddy) {
      const buttonValue = activeWorkbuddySource;
      const activeWbProvider =
        providerList.find((p) => hudProviderIdsMatch(p.id, buttonValue)) ?? provider;
      const isActive = hudWorkbuddyGroupMatch(provider.id, activeId);
      const isDisabled = isProviderDisabled(buttonValue);
      const classes = ['agy-hub-dock-btn'];
      if (isActive) classes.push('agy-hub-dock-btn--active');
      if (isDisabled) classes.push('agy-hub-dock-btn--disabled');
      const status = deps.providerStatus
        ? hudLookupProviderEntry(deps.providerStatus, buttonValue)
        : undefined;
      let wbAlertCount = 0;
      let foundPerSourceAlertCount = false;
      const alertCounts = deps.workbuddyAlertCounts;
      if (alertCounts && typeof alertCounts === 'object') {
        const cnKeys = [WORKBUDDY_SOURCE_CN, 'workbuddy', 'workbuddy_cli'];
        for (const key of cnKeys) {
          if (Object.prototype.hasOwnProperty.call(alertCounts, key)) {
            const value = alertCounts[key];
            if (typeof value === 'number' && Number.isFinite(value)) {
              wbAlertCount += Math.max(0, value);
              foundPerSourceAlertCount = true;
              break;
            }
          }
        }
        if (Object.prototype.hasOwnProperty.call(alertCounts, WORKBUDDY_SOURCE_INTL)) {
          const value = alertCounts[WORKBUDDY_SOURCE_INTL];
          if (typeof value === 'number' && Number.isFinite(value)) {
            wbAlertCount += Math.max(0, value);
            foundPerSourceAlertCount = true;
          }
        }
      }
      if (!foundPerSourceAlertCount) {
        wbAlertCount = Math.max(0, Number(deps.workbuddyAlertCount || 0));
      }
      const wbAlertDot =
        wbAlertCount > 0
          ? `<span class="agy-hub-wb-alert-dot" aria-label="${esc(String(wbAlertCount))} WorkBuddy ${wbAlertCount === 1 ? 'alert' : 'alerts'}"></span>`
          : '';
      const title = isDisabled ? 'WorkBuddy (Disabled)' : 'WorkBuddy';
      return (
        `<button type="button" class="${classes.join(' ')}" ` +
        `data-agy-hub-control="select-provider" data-agy-hub-value="${esc(buttonValue)}" ` +
        `data-agy-hub-wb-unified="true" ` +
        `title="${esc(title)}" aria-label="${esc(title)}">` +
        `<span class="agy-hub-dock-shape">${renderIconSlot(activeWbProvider.id, 'WorkBuddy', deps.iconUrls, activeWbProvider.endpoint)}</span>` +
        SUPERELLIPSE_RING_SVG +
        statusDot(status) +
        wbAlertDot +
        `</button>`
      );
    }
    const isActive = provider.id === activeId || hudProviderIdsMatch(provider.id, activeId);
    const isDisabled = isProviderDisabled(provider.id);
    const classes = ['agy-hub-dock-btn'];
    if (isActive) classes.push('agy-hub-dock-btn--active');
    if (isDisabled) classes.push('agy-hub-dock-btn--disabled');
    const status = deps.providerStatus ? hudLookupProviderEntry(deps.providerStatus, provider.id) : undefined;
    let wbAlertCount = 0;
    if (isWorkbuddyProviderId(provider.id)) {
      let foundCount = false;
      if (deps.workbuddyAlertCounts && typeof deps.workbuddyAlertCounts === 'object') {
        for (const key of hudProviderLookupKeys(provider.id)) {
          if (Object.prototype.hasOwnProperty.call(deps.workbuddyAlertCounts, key)) {
            const value = deps.workbuddyAlertCounts[key];
            if (typeof value === 'number' && Number.isFinite(value)) {
              wbAlertCount = Math.max(0, value);
              foundCount = true;
              break;
            }
          }
        }
      }
      if (!foundCount) {
        wbAlertCount = Math.max(0, Number(deps.workbuddyAlertCount || 0));
      }
    }
    const wbAlertDot =
      isWorkbuddyProviderId(provider.id) && wbAlertCount > 0
        ? `<span class="agy-hub-wb-alert-dot" aria-label="${esc(String(wbAlertCount))} WorkBuddy ${wbAlertCount === 1 ? 'alert' : 'alerts'}"></span>`
        : '';
    const title = isDisabled ? `${provider.label || provider.id} (Disabled)` : provider.label || provider.id;
    return (
      `<button type="button" class="${classes.join(' ')}" ` +
      `data-agy-hub-control="select-provider" data-agy-hub-value="${esc(provider.id)}" ` +
      `title="${esc(title)}" aria-label="${esc(title)}">` +
      `<span class="agy-hub-dock-shape">${renderIconSlot(provider.id, provider.label || provider.id, deps.iconUrls, provider.endpoint)}</span>` +
      SUPERELLIPSE_RING_SVG +
      statusDot(status) +
      wbAlertDot +
      `</button>`
    );
  });

  return (
    `<div class="agy-hub-dock" role="toolbar" aria-label="Providers">` +
    overviewButton +
    providerButtons.join('') +
    `</div>`
  );
}
