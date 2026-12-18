import { type AnalyticsMetric, type AnalyticsRange, type AnalyticsSeries } from './types';
export declare const HUD_ANALYTICS_POPOVER_ID = "agy-hub-analytics-popover";
/** Layering floor strictly above the Dock (2147483000) and main popover (Contract UI v3.3 §4.2). */
export declare const HUD_ANALYTICS_Z_INDEX = 2147483002;
export interface AnalyticsPopoverDeps {
    providerId: string;
    providerLabel?: string;
    iconUrls?: Map<string, string>;
    endpoint?: string;
    series: AnalyticsSeries | null;
    range: AnalyticsRange;
    metric: AnalyticsMetric;
    loading?: boolean;
}
/** Render the analytics popover shell (header + chart body). */
export declare function renderAnalyticsPopover(deps: AnalyticsPopoverDeps): string;
/**
 * Contract UI v3.3 §4.2 — position the analytics popover as a true overlay.
 *
 * Anchors over/aligned with the main HUD popover (right/bottom aligned) so it
 * is allowed to overlap and cover the main popover and Dock instead of trying
 * to sit beside it and overflow viewport bounds. Width/height are capped to
 * fit the viewport and left/top are strictly clamped to `[12, max - 12]` with
 * a z-index cleanly above both the Dock and the main popover.
 */
export declare function positionAnalyticsPopover(analyticsEl: HTMLElement | null, mainEl: HTMLElement | null, vw: number, vh: number): void;
/** Bind hover-only tooltip behavior to every chart card under `rootEl`. */
export declare function bindChartHover(rootEl: HTMLElement | null): void;
//# sourceMappingURL=analyticsPopover.d.ts.map