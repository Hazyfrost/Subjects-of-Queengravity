"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAX_DOCK_PRESETS = void 0;
exports.selectDockProviders = selectDockProviders;
exports.renderIconSlot = renderIconSlot;
exports.resolveKeystoneVisual = resolveKeystoneVisual;
exports.renderSourceDock = renderSourceDock;
const types_1 = require("./types");
/** Maximum number of preset provider buttons (excluding Overview keystone). */
exports.MAX_DOCK_PRESETS = 6;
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
function selectDockProviders(providers, pinnedSlots = []) {
    const byId = new Map();
    const providerList = (providers || []).filter((provider) => provider && provider.id);
    for (const provider of providerList) {
        if (!byId.has(provider.id))
            byId.set(provider.id, provider);
    }
    const hasPerSourceWorkbuddy = providerList.some((p) => p.id === types_1.WORKBUDDY_SOURCE_CN || p.id === types_1.WORKBUDDY_SOURCE_INTL);
    const ordered = [];
    const seen = new Set();
    for (const id of pinnedSlots || []) {
        if (typeof id !== 'string' || !id || id === 'overview')
            continue;
        const isWbPinned = (0, types_1.isHudWorkbuddyAlias)(id);
        const sourceId = (0, types_1.normalizeHudWorkbuddySourceId)(id);
        const seenKey = hasPerSourceWorkbuddy && isWbPinned
            ? '__workbuddy_unified__'
            : (sourceId ?? id);
        if (seen.has(seenKey))
            continue;
        seen.add(seenKey);
        let provider;
        if (hasPerSourceWorkbuddy && isWbPinned) {
            const pinnedSource = (0, types_1.normalizeHudWorkbuddySourceId)(id);
            provider =
                (pinnedSource
                    ? providerList.find((p) => p.id === pinnedSource || (0, types_1.normalizeHudWorkbuddySourceId)(p.id) === pinnedSource)
                    : undefined) ??
                    providerList.find((p) => p.id === types_1.WORKBUDDY_SOURCE_CN) ??
                    providerList.find((p) => p.id === types_1.WORKBUDDY_SOURCE_INTL) ??
                    providerList.find((p) => (0, types_1.isWorkbuddyProviderId)(p.id));
        }
        else {
            provider =
                byId.get(id) ??
                    (sourceId
                        ? providerList.find((p) => (0, types_1.normalizeHudWorkbuddySourceId)(p.id) === sourceId)
                        : undefined);
        }
        if (!provider)
            continue;
        ordered.push(provider);
        if (ordered.length >= exports.MAX_DOCK_PRESETS)
            break;
    }
    return ordered;
}
/**
 * Render a single icon slot. When an online icon URL is available it renders an
 * `<img>` (hydrated later by iconHydrator); otherwise it renders a monogram
 * fallback tinted with the brand accent color.
 */
function renderIconSlot(iconId, label, iconUrls, endpoint, sizeClass) {
    const size = sizeClass ? ` ${(0, types_1.esc)(sizeClass)}` : '';
    const dataUrl = iconUrls ? iconUrls.get(iconId) : undefined;
    const endpointAttr = endpoint ? ` data-agy-icon-endpoint="${(0, types_1.esc)(endpoint)}"` : '';
    if (dataUrl) {
        return (`<span class="agy-hub-icon-slot agy-hub-icon-slot--img${size}" data-agy-icon-id="${(0, types_1.esc)(iconId)}"${endpointAttr}>` +
            `<img class="agy-hub-icon-img" src="${(0, types_1.esc)(dataUrl)}" alt="${(0, types_1.esc)(label)}" draggable="false" />` +
            `</span>`);
    }
    const monogram = (0, types_1.providerMonogram)(iconId, label);
    const accent = (0, types_1.providerAccentColor)(iconId);
    return (`<span class="agy-hub-icon-slot agy-hub-icon-slot--mono${size}" ` +
        `data-agy-icon-id="${(0, types_1.esc)(iconId)}"${endpointAttr} ` +
        `style="--agy-icon-accent:${(0, types_1.esc)(accent)}" aria-label="${(0, types_1.esc)(label)}">` +
        `<span class="agy-hub-icon-mono">${(0, types_1.esc)(monogram)}</span>` +
        `</span>`);
}
const SUPERELLIPSE_RING_SVG = `<svg class="agy-hub-dock-ring" viewBox="0 0 44 44" aria-hidden="true">` +
    `<path d="M 22,0.75 C 38.2,0.75 43.25,5.8 43.25,22 C 43.25,38.2 38.2,43.25 22,43.25 C 5.8,43.25 0.75,38.2 0.75,22 C 0.75,5.8 5.8,0.75 22,0.75 Z" />` +
    `</svg>`;
/** Derive `data-running` / `data-locked` / `data-anomaly` for the Hub keystone. */
function resolveKeystoneVisual(deps) {
    const vs = deps.visualState;
    const errorCount = Math.max(0, Number(deps.errorAgentCount || 0));
    const runningProviders = Object.values(deps.providerStatus || {}).filter((s) => s === 'running').length;
    if (vs && typeof vs === 'object') {
        const phase = vs.phase;
        let activeCount = (0, types_1.clampVisualCount)(vs.activeCount);
        const running = activeCount > 0 ||
            phase === 'running' ||
            phase === 'parallel' ||
            phase === 'waiting' ||
            phase === 'degraded';
        if (running && activeCount === 0)
            activeCount = phase === 'parallel' ? 2 : 1;
        const anomaly = phase === 'anomaly_high' || (typeof vs.anomalyLevel === 'number' && vs.anomalyLevel >= 4)
            ? 'high'
            : phase === 'anomaly_low' || (typeof vs.anomalyLevel === 'number' && vs.anomalyLevel >= 1)
                ? 'low'
                : null;
        return { phase, running, activeCount, locked: Boolean(vs.routingLocked), anomaly };
    }
    // Safe fallback when a legacy caller omits `visualState`.
    const activeCount = (0, types_1.clampVisualCount)(runningProviders);
    const anomaly = errorCount >= 2 ? 'high' : errorCount > 0 ? 'low' : null;
    return { running: activeCount > 0, activeCount, locked: false, anomaly };
}
const KEYSTONE_SVG = `<svg class="agy-hub-keystone-svg" width="52" height="52" viewBox="0 0 52 52" aria-hidden="true">` +
    `<circle class="hub-fill" cx="26" cy="26" r="26" />` +
    `<circle class="hub-inner-rim" cx="26" cy="26" r="23" stroke-width="1" />` +
    `</svg>`;
function keystoneDotsHtml(running, activeCount, phase) {
    if (!running)
        return '';
    const count = Math.min(4, Math.max(1, activeCount || (phase === 'parallel' ? 2 : 1)));
    return (`<span class="hub-dots" data-count="${count}" aria-hidden="true">` +
        `<i class="hub-dot"></i>`.repeat(count) +
        `</span>`);
}
function statusDot(status) {
    if (!status)
        return '';
    return `<span class="agy-hub-dock-dot agy-hub-dock-dot--${(0, types_1.esc)(status)}" aria-hidden="true"></span>`;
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
function renderSourceDock(deps) {
    const activeId = deps.activeProviderId || 'overview';
    const providerList = (deps.providers || []).filter((provider) => provider && provider.id);
    const hasPerSourceWorkbuddy = providerList.some((p) => p.id === types_1.WORKBUDDY_SOURCE_CN || p.id === types_1.WORKBUDDY_SOURCE_INTL);
    const activeWorkbuddySource = deps.activeWorkbuddySourceId === types_1.WORKBUDDY_SOURCE_CN
        ? types_1.WORKBUDDY_SOURCE_CN
        : deps.activeWorkbuddySourceId === types_1.WORKBUDDY_SOURCE_INTL
            ? types_1.WORKBUDDY_SOURCE_INTL
            : activeId === types_1.WORKBUDDY_SOURCE_INTL
                ? types_1.WORKBUDDY_SOURCE_INTL
                : types_1.WORKBUDDY_SOURCE_CN;
    const dockProviders = selectDockProviders(providerList, deps.pinnedSlots);
    const dockIds = new Set(dockProviders.map((p) => p.id));
    const activeInDock = dockIds.has(activeId) || dockProviders.some((p) => (0, types_1.hudWorkbuddyGroupMatch)(p.id, activeId));
    const viewingNonPreset = activeId !== 'overview' && !activeInDock;
    const errorCount = Number(deps.errorAgentCount || 0);
    const disabledSet = new Set(deps.disabledProviders || []);
    const isProviderDisabled = (providerId) => disabledSet.has(providerId) || [...disabledSet].some((id) => (0, types_1.hudProviderIdsMatch)(id, providerId));
    const overviewActive = activeId === 'overview';
    const keystone = resolveKeystoneVisual(deps);
    const overviewClasses = ['agy-hub-dock-btn', 'agy-hub-rail-overview', 'agy-hub-keystone'];
    if (overviewActive)
        overviewClasses.push('agy-hub-dock-btn--active');
    if (viewingNonPreset)
        overviewClasses.push('agy-hub-dock-parent');
    const overviewPill = errorCount > 0
        ? `<span class="agy-hub-err-pill" aria-label="${(0, types_1.esc)(String(errorCount))} ${errorCount === 1 ? 'error' : 'errors'}">${(0, types_1.esc)(errorCount > 99 ? '99+' : String(errorCount))}</span>`
        : '';
    const keystoneAttrs = ` data-running="${keystone.running ? 'true' : 'false'}"` +
        ` data-locked="${keystone.locked ? 'true' : 'false'}"` +
        ` data-concurrency="${keystone.activeCount}"` +
        (keystone.anomaly ? ` data-anomaly="${keystone.anomaly}"` : '') +
        (keystone.phase ? ` data-phase="${(0, types_1.esc)(keystone.phase)}"` : '');
    // contract_ui_v3.2 §4.1 — enlarged 52×52 circular Hub keystone (SVG circles).
    // contract_ui_v3.5 §2.4 — dual-layer counter-rotating GPU polar-synced rainbow bloom.
    const overviewButton = `<button type="button" class="${overviewClasses.join(' ')}" ` +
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
        const isUnifiedWorkbuddy = hasPerSourceWorkbuddy && (0, types_1.isWorkbuddyProviderId)(provider.id);
        if (isUnifiedWorkbuddy) {
            const buttonValue = activeWorkbuddySource;
            const activeWbProvider = providerList.find((p) => (0, types_1.hudProviderIdsMatch)(p.id, buttonValue)) ?? provider;
            const isActive = (0, types_1.hudWorkbuddyGroupMatch)(provider.id, activeId);
            const isDisabled = isProviderDisabled(buttonValue);
            const classes = ['agy-hub-dock-btn'];
            if (isActive)
                classes.push('agy-hub-dock-btn--active');
            if (isDisabled)
                classes.push('agy-hub-dock-btn--disabled');
            const status = deps.providerStatus
                ? (0, types_1.hudLookupProviderEntry)(deps.providerStatus, buttonValue)
                : undefined;
            let wbAlertCount = 0;
            let foundPerSourceAlertCount = false;
            const alertCounts = deps.workbuddyAlertCounts;
            if (alertCounts && typeof alertCounts === 'object') {
                const cnKeys = [types_1.WORKBUDDY_SOURCE_CN, 'workbuddy', 'workbuddy_cli'];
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
                if (Object.prototype.hasOwnProperty.call(alertCounts, types_1.WORKBUDDY_SOURCE_INTL)) {
                    const value = alertCounts[types_1.WORKBUDDY_SOURCE_INTL];
                    if (typeof value === 'number' && Number.isFinite(value)) {
                        wbAlertCount += Math.max(0, value);
                        foundPerSourceAlertCount = true;
                    }
                }
            }
            if (!foundPerSourceAlertCount) {
                wbAlertCount = Math.max(0, Number(deps.workbuddyAlertCount || 0));
            }
            const wbAlertDot = wbAlertCount > 0
                ? `<span class="agy-hub-wb-alert-dot" aria-label="${(0, types_1.esc)(String(wbAlertCount))} WorkBuddy ${wbAlertCount === 1 ? 'alert' : 'alerts'}"></span>`
                : '';
            const title = isDisabled ? 'WorkBuddy (Disabled)' : 'WorkBuddy';
            return (`<button type="button" class="${classes.join(' ')}" ` +
                `data-agy-hub-control="select-provider" data-agy-hub-value="${(0, types_1.esc)(buttonValue)}" ` +
                `data-agy-hub-wb-unified="true" ` +
                `title="${(0, types_1.esc)(title)}" aria-label="${(0, types_1.esc)(title)}">` +
                `<span class="agy-hub-dock-shape">${renderIconSlot(activeWbProvider.id, 'WorkBuddy', deps.iconUrls, activeWbProvider.endpoint)}</span>` +
                SUPERELLIPSE_RING_SVG +
                statusDot(status) +
                wbAlertDot +
                `</button>`);
        }
        const isActive = provider.id === activeId || (0, types_1.hudProviderIdsMatch)(provider.id, activeId);
        const isDisabled = isProviderDisabled(provider.id);
        const classes = ['agy-hub-dock-btn'];
        if (isActive)
            classes.push('agy-hub-dock-btn--active');
        if (isDisabled)
            classes.push('agy-hub-dock-btn--disabled');
        const status = deps.providerStatus ? (0, types_1.hudLookupProviderEntry)(deps.providerStatus, provider.id) : undefined;
        let wbAlertCount = 0;
        if ((0, types_1.isWorkbuddyProviderId)(provider.id)) {
            let foundCount = false;
            if (deps.workbuddyAlertCounts && typeof deps.workbuddyAlertCounts === 'object') {
                for (const key of (0, types_1.hudProviderLookupKeys)(provider.id)) {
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
        const wbAlertDot = (0, types_1.isWorkbuddyProviderId)(provider.id) && wbAlertCount > 0
            ? `<span class="agy-hub-wb-alert-dot" aria-label="${(0, types_1.esc)(String(wbAlertCount))} WorkBuddy ${wbAlertCount === 1 ? 'alert' : 'alerts'}"></span>`
            : '';
        const title = isDisabled ? `${provider.label || provider.id} (Disabled)` : provider.label || provider.id;
        return (`<button type="button" class="${classes.join(' ')}" ` +
            `data-agy-hub-control="select-provider" data-agy-hub-value="${(0, types_1.esc)(provider.id)}" ` +
            `title="${(0, types_1.esc)(title)}" aria-label="${(0, types_1.esc)(title)}">` +
            `<span class="agy-hub-dock-shape">${renderIconSlot(provider.id, provider.label || provider.id, deps.iconUrls, provider.endpoint)}</span>` +
            SUPERELLIPSE_RING_SVG +
            statusDot(status) +
            wbAlertDot +
            `</button>`);
    });
    return (`<div class="agy-hub-dock" role="toolbar" aria-label="Providers">` +
        overviewButton +
        providerButtons.join('') +
        `</div>`);
}
//# sourceMappingURL=sourceDock.js.map