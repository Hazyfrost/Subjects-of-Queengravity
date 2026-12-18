/**
 * Contract UI v1 §1.1–1.3 / §2 — redesigned Overview panel.
 * Contract UI v2 §5 — compact Global Analytics launcher card.
 *
 * Pure string renderer (no DOM access). Only relative imports allowed.
 */
import { type AnalyticsMetric, type AnalyticsRange, type AnalyticsSeries, type HudMetricRange, type HudVisualTelemetry, type HubPublicSnapshot, type Stats, type SubagentConfig, type VisibleProviderSummary } from './types';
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
    addProviderDraft?: {
        name?: string;
        baseUrl?: string;
        defaultModel?: string;
    };
    priorityModalOpen?: boolean;
}
export type RoutingTierId = 'free_first' | 'cheap_workhorse';
/** Resolve the active routing tier (legacy `workbuddy_cli` maps to `cheap_workhorse`). */
export declare function activeRoutingTier(snapshot: HubPublicSnapshot | null): RoutingTierId | null;
/** Contract UI v3.3 §3.1 — 2-state sliding routing tier toggle (`Free First` ⇄ `Workhorse`). */
export declare function renderRoutingStrip(snapshot: HubPublicSnapshot | null): string;
export type RoutingModeId = 'locked' | 'auto';
/** Resolve the active routing mode (`locked` vs `auto`) from hub state. */
export declare function activeRoutingMode(snapshot: HubPublicSnapshot | null): RoutingModeId;
/** Contract UI v3.5 §2.5 — 2-state sliding routing mode toggle (`Locked` ⇄ `Agent Auto`). */
export declare function renderRoutingModeToggle(snapshot: HubPublicSnapshot | null): string;
/** Contract UI v3.4 §3.2 — 4-stop cumulative metrics ranges. */
export declare const METRIC_RANGE_OPTIONS: ReadonlyArray<{
    id: HudMetricRange;
    label: string;
}>;
export declare function normalizeMetricRange(value: unknown): HudMetricRange;
/** Contract UI v3.4 §3.2 — 4-stop sliding range toggle (`Today` | `Yesterday` | `7D` | `30D`). */
export declare function renderMetricRangeSlider(active: HudMetricRange): string;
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
export declare function renderMetricsCard(opts: MetricsCardOptions): string;
/** Fixed panel header: title, active/idle pill, top-right tok/s rate, routing toggle, refresh button. */
export declare function renderOverviewHeader(deps: ProviderCardDeps): string;
export declare function formatTokenSpeed(tps: number): string;
/** Merge saved priority order with all visible providers (each provider once). */
export declare function mergeProviderPriorityOrder(providers: VisibleProviderSummary[], savedOrder?: string[]): VisibleProviderSummary[];
/** Full Overview panel body (header is rendered separately by the popover). */
export declare function renderOverviewPanel(deps: ProviderCardDeps): string;
//# sourceMappingURL=overviewPanel.d.ts.map