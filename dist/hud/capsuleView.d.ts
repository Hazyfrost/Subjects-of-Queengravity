import { HubFlashEvent, HubPublicSnapshot, HudVisualTelemetry, Stats, SubagentActivity } from './types';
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
export declare const FLASH_DURATION_MS = 1500;
/** contract_v2 §6 — what the capsule should focus on right now. */
export interface CapsuleFocus {
    /** Which activity (if any) the capsule is focused on. */
    activity?: SubagentActivity;
    /** Provider id the capsule is showing (always set). */
    providerId: string;
    /** Why this focus was chosen — useful for tests / debugging. */
    reason: 'deepseek_running' | 'anomaly' | 'running' | 'last_session_burn' | 'default';
    /** Number of parallel running/waiting activities (for the `+N` badge). */
    parallelCount: number;
}
/** Core quota one-liner for a provider (LED-free, capsule sized). */
export declare function coreQuota(snapshot: HubPublicSnapshot | null, providerId: string): string;
/** Dynamic primary provider: active task wins, then locked target, else DeepSeek. */
export declare function primaryProviderId(snapshot: HubPublicSnapshot | null): string;
/** Legacy capsule text, preserved verbatim for the no-hub fallback path. */
export declare function legacyCapsuleHtml(stats: Stats): string;
export declare function isLowBalance(stats: Stats | null): boolean;
export declare function hasExpiringCredits(snapshot: HubPublicSnapshot | null): boolean;
export declare function isFlashActive(flash: HubFlashEvent | null, now: number): boolean;
/**
 * Contract UI v3.3 §2.2 — Single-Source Capsule provider selection.
 *
 * Among running/active providers, pick the one with the highest `tokensPerSec`
 * (tie-break by `activeCount`, then `runTokens`). When idle, default to
 * `'deepseek'` (falling back to the first visible provider if deepseek is absent).
 */
export declare function selectCapsuleProvider(snapshot: HubPublicSnapshot | null, now?: number): string;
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
export declare function selectCapsuleFocus(snapshot: HubPublicSnapshot | null, now: number): CapsuleFocus;
/**
 * contract_v2 §6 — red flash when any activity has a continuous
 * `urgent_loop` / `blocking` anomaly, or a `hanging` anomaly still inside its
 * 10-second `flashUntil` window.
 */
export declare function shouldFlashRed(snapshot: HubPublicSnapshot | null, now: number): boolean;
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
export declare function buildCapsuleModel(state: CapsuleRenderState): CapsuleDomModel | null;
/**
 * Render the capsule (contract_ui_v3.2 §4.2 + contract_ui_v3.3 §2.2 + contract_ui_v3.5 §2.2).
 * When no hub snapshot is available the output is exactly the legacy DeepSeek capsule;
 * otherwise it is an 8-state `.ag-capsule` driven purely by `visualState` (with a safe
 * `fallbackVisualState` derivation when a legacy hub omits it) showing strictly ONE
 * provider slot (no multi-slot pinned concatenation) and live `tok/s`.
 */
export declare function renderCapsule(state: CapsuleRenderState): string;
export declare function flashLabel(event: HubFlashEvent): string;
//# sourceMappingURL=capsuleView.d.ts.map