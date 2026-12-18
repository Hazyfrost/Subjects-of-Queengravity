/**
 * Contract UI v2 §4 — Pure SVG analytics chart.
 *
 * Zero external dependencies and no DOM access: returns an HTML string only.
 * Tooltips are hover-only (single hidden div per card, populated by
 * analyticsPopover.ts) — no <foreignObject> text stacked over bars.
 */
import { AnalyticsBucket, AnalyticsMetric, AnalyticsRange, AnalyticsSeries, esc, formatTokens } from './types';

export interface AnalyticsChartOptions {
  range: AnalyticsRange;
  metric: AnalyticsMetric;
  loading?: boolean;
}

const RANGES: Array<{ value: AnalyticsRange; label: string }> = [
  { value: 'hour', label: 'Hour' },
  { value: 'week', label: 'Week' },
  { value: 'month', label: 'Month' },
  { value: 'year', label: 'Year' },
];

const METRICS: Array<{ value: AnalyticsMetric; label: string }> = [
  { value: 'tokens', label: 'Tokens' },
  { value: 'speed', label: 'Speed' },
  { value: 'requests', label: 'Requests' },
];

const COLOR_CACHE_HIT = '#93D5FF';
const COLOR_CACHE_MISS = '#54A8FF';
const COLOR_OUTPUT = '#0066FF';
const COLOR_SPEED = '#10B981';
const COLOR_REQUESTS = '#6366F1';

const W = 480;
const H = 220;
const PAD_L = 44;
const PAD_R = 14;
const PAD_T = 16;
const PAD_B = 28;

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function niceMax(value: number): number {
  if (value <= 0) return 1;
  const exp = Math.pow(10, Math.floor(Math.log10(value)));
  const frac = value / exp;
  const nice = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
  return nice * exp;
}

function tickLabel(value: number, metric: AnalyticsMetric): string {
  if (metric === 'speed') return `${value >= 10 ? Math.round(value) : Number(value.toFixed(1))}/s`;
  if (metric === 'requests') return String(Math.round(value));
  return formatTokens(Math.round(value));
}

function controlButtons(
  control: 'analytics-range' | 'analytics-metric',
  items: Array<{ value: string; label: string }>,
  active: string,
): string {
  return (
    `<span class="agy-hub-chart-tabs">` +
    items
      .map(
        (item) =>
          `<button class="agy-hub-btn${item.value === active ? ' agy-hub-active' : ''}" type="button" ` +
          `data-agy-hub-control="${control}" data-agy-hub-value="${esc(item.value)}">${esc(item.label)}</button>`,
      )
      .join('') +
    `</span>`
  );
}

function headerTotal(series: AnalyticsSeries, metric: AnalyticsMetric): string {
  if (metric === 'speed') {
    const v = num(series.avgSpeed);
    return `${v >= 10 ? Math.round(v) : Number(v.toFixed(1))} tok/s`;
  }
  if (metric === 'requests') return `${Math.round(num(series.totalRequests))} req`;
  return formatTokens(Math.round(num(series.totalTokens)));
}

function bucketValue(bucket: AnalyticsBucket, metric: AnalyticsMetric): number {
  if (metric === 'speed') return num(bucket.avgSpeed);
  if (metric === 'requests') return num(bucket.requests);
  return num(bucket.inputCacheHit) + num(bucket.inputCacheMiss) + num(bucket.output);
}

function bucketTip(bucket: AnalyticsBucket, index: number, metric: AnalyticsMetric, showCache: boolean): string {
  return JSON.stringify({
    index,
    label: bucket.label || bucket.key,
    metric,
    cacheHit: num(bucket.inputCacheHit),
    cacheMiss: num(bucket.inputCacheMiss),
    output: num(bucket.output),
    total: bucketValue(bucket, metric),
    speed: typeof bucket.avgSpeed === 'number' ? bucket.avgSpeed : null,
    requests: num(bucket.requests),
    showCache,
  });
}

/** Render the analytics chart card as an HTML string. */
export function renderAnalyticsChart(series: AnalyticsSeries | null, options: AnalyticsChartOptions): string {
  const range: AnalyticsRange = options?.range ?? 'week';
  const metric: AnalyticsMetric = options?.metric ?? 'tokens';
  const loading = options?.loading === true;

  if (loading) {
    return (
      `<div class="agy-hub-chart-card agy-hub-chart-loading" data-agy-chart-state="loading">` +
      `<div class="agy-hub-chart-head">` +
      controlButtons('analytics-range', RANGES, range) +
      controlButtons('analytics-metric', METRICS, metric) +
      `</div><div class="agy-hub-empty">Loading\u2026</div></div>`
    );
  }

  if (!series || (num(series.totalTokens) === 0 && num(series.totalRequests) === 0)) {
    return (
      `<div class="agy-hub-chart-card agy-hub-chart-empty" data-agy-chart-state="empty">` +
      `<div class="agy-hub-chart-head">` +
      controlButtons('analytics-range', RANGES, range) +
      controlButtons('analytics-metric', METRICS, metric) +
      `</div>` +
      `<div class="agy-hub-empty">No usage data yet</div>` +
      `</div>`
    );
  }

  const metrics = METRICS.filter((m) => m.value !== 'speed' || series.hasSpeedData === true);
  const effectiveMetric: AnalyticsMetric = metric === 'speed' && series.hasSpeedData !== true ? 'tokens' : metric;
  const showCache = effectiveMetric === 'tokens' && series.hasCacheData === true;

  const buckets = Array.isArray(series.buckets) ? series.buckets : [];
  const values = buckets.map((b) => bucketValue(b, effectiveMetric));
  const max = niceMax(Math.max(...values, 0));
  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;
  const count = Math.max(buckets.length, 1);
  const slot = plotW / count;
  const barW = Math.max(2, Math.min(28, slot * 0.6));
  const y = (v: number): number => PAD_T + plotH - (max > 0 ? (v / max) * plotH : 0);

  const ticks = [0, max / 3, (max * 2) / 3, max];
  const axis = ticks
    .map((t) => {
      const ty = y(t);
      return (
        `<line x1="${PAD_L}" y1="${ty.toFixed(2)}" x2="${W - PAD_R}" y2="${ty.toFixed(2)}" class="agy-hub-chart-grid" />` +
        `<text x="${PAD_L - 6}" y="${(ty + 3).toFixed(2)}" class="agy-hub-chart-tick" text-anchor="end">${esc(tickLabel(t, effectiveMetric))}</text>`
      );
    })
    .join('');

  const labelEvery = count > 7 ? Math.ceil(count / 7) : 1;
  const bars = buckets
    .map((bucket, index) => {
      const cx = PAD_L + slot * index + slot / 2;
      const x = cx - barW / 2;
      const parts: string[] = [];
      let acc = 0;
      const seg = (value: number, color: string): void => {
        const v = num(value);
        if (v <= 0) return;
        const h = (v / max) * plotH;
        const top = y(acc + v);
        parts.push(
          `<rect x="${x.toFixed(2)}" y="${top.toFixed(2)}" width="${barW.toFixed(2)}" height="${Math.max(h, 0.5).toFixed(2)}" rx="2" fill="${color}" />`,
        );
        acc += v;
      };
      if (effectiveMetric === 'tokens') {
        if (showCache) seg(bucket.inputCacheHit, COLOR_CACHE_HIT);
        seg(bucket.inputCacheMiss, COLOR_CACHE_MISS);
        seg(bucket.output, COLOR_OUTPUT);
      } else if (effectiveMetric === 'speed') {
        seg(bucket.avgSpeed ?? 0, COLOR_SPEED);
      } else {
        seg(bucket.requests, COLOR_REQUESTS);
      }
      const label =
        index % labelEvery === 0
          ? `<text x="${cx.toFixed(2)}" y="${H - 8}" class="agy-hub-chart-tick" text-anchor="middle">${esc(bucket.label || bucket.key)}</text>`
          : '';
      return (
        `<g class="agy-hub-chart-bar" data-agy-chart-bar="${index}" data-agy-chart-tip="${esc(bucketTip(bucket, index, effectiveMetric, showCache))}">` +
        `<line class="agy-hub-chart-guide" x1="${cx.toFixed(2)}" y1="${PAD_T}" x2="${cx.toFixed(2)}" y2="${PAD_T + plotH}" />` +
        `<rect class="agy-hub-chart-hit" x="${(cx - slot / 2).toFixed(2)}" y="${PAD_T}" width="${slot.toFixed(2)}" height="${plotH}" />` +
        parts.join('') +
        label +
        `</g>`
      );
    })
    .join('');

  const legend =
    effectiveMetric === 'tokens'
      ? `<div class="agy-hub-chart-legend">` +
        (showCache
          ? `<span class="agy-hub-chart-legend-item"><i class="agy-hub-chart-legend-swatch" style="background:${COLOR_CACHE_HIT}" aria-hidden="true"></i>Input Cache Hit</span>`
          : '') +
        `<span class="agy-hub-chart-legend-item"><i class="agy-hub-chart-legend-swatch" style="background:${COLOR_CACHE_MISS}" aria-hidden="true"></i>Input Cache Miss</span>` +
        `<span class="agy-hub-chart-legend-item"><i class="agy-hub-chart-legend-swatch" style="background:${COLOR_OUTPUT}" aria-hidden="true"></i>Output</span>` +
        `</div>`
      : '';

  return (
    `<div class="agy-hub-chart-card" data-agy-chart-state="ready" data-agy-chart-metric="${esc(effectiveMetric)}">` +
    `<div class="agy-hub-chart-head">` +
    `<div class="agy-hub-chart-total">${esc(headerTotal(series, effectiveMetric))}</div>` +
    controlButtons('analytics-range', RANGES, range) +
    controlButtons('analytics-metric', metrics, effectiveMetric) +
    `</div>` +
    legend +
    `<svg class="agy-hub-chart-svg" viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="Usage chart">` +
    axis +
    bars +
    `</svg>` +
    `<div class="agy-hub-chart-tooltip" role="tooltip"></div>` +
    `</div>`
  );
}
