/**
 * Contract UI v2 §4 — Pure SVG analytics chart.
 *
 * Zero external dependencies and no DOM access: returns an HTML string only.
 * Tooltips are hover-only (single hidden div per card, populated by
 * analyticsPopover.ts) — no <foreignObject> text stacked over bars.
 */
import { AnalyticsMetric, AnalyticsRange, AnalyticsSeries } from './types';
export interface AnalyticsChartOptions {
    range: AnalyticsRange;
    metric: AnalyticsMetric;
    loading?: boolean;
}
/** Render the analytics chart card as an HTML string. */
export declare function renderAnalyticsChart(series: AnalyticsSeries | null, options: AnalyticsChartOptions): string;
//# sourceMappingURL=charts.d.ts.map