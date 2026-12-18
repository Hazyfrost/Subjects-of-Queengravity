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
import { type HudVisualTelemetry, type VisibleProviderSummary, type WorkbuddySourceId } from './types';
/** Maximum number of preset provider buttons (excluding Overview keystone). */
export declare const MAX_DOCK_PRESETS = 6;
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
export declare function selectDockProviders(providers: VisibleProviderSummary[], pinnedSlots?: string[]): VisibleProviderSummary[];
/**
 * Render a single icon slot. When an online icon URL is available it renders an
 * `<img>` (hydrated later by iconHydrator); otherwise it renders a monogram
 * fallback tinted with the brand accent color.
 */
export declare function renderIconSlot(iconId: string, label: string, iconUrls?: Map<string, string>, endpoint?: string, sizeClass?: string): string;
/** Resolved visual affordances for the enlarged circular Hub keystone button. */
export interface KeystoneVisualState {
    phase?: string;
    running: boolean;
    activeCount: number;
    locked: boolean;
    anomaly: 'low' | 'high' | null;
}
/** Derive `data-running` / `data-locked` / `data-anomaly` for the Hub keystone. */
export declare function resolveKeystoneVisual(deps: Pick<SourceDockDeps, 'visualState' | 'errorAgentCount' | 'providerStatus'>): KeystoneVisualState;
/**
 * Render the full left dock. The first button is always the Hub Keystone
 * (Overview); subsequent buttons are strictly the user's pinned favorites
 * (Contract UI v3.3 §2.3, max `MAX_DOCK_PRESETS`).
 *
 * Scheme B: when the active provider is not in the favorites dock, the Hub
 * Keystone receives `agy-hub-dock-parent` (visual "back to overview" affordance)
 * and NO temporary button is added.
 */
export declare function renderSourceDock(deps: SourceDockDeps): string;
//# sourceMappingURL=sourceDock.d.ts.map