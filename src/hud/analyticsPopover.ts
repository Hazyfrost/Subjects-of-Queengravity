/**
 * Contract UI v2 §5 — separate floating analytics popover + hover binding.
 *
 * Rendered beside the main HUD (never crammed inline), with a hover-only
 * tooltip populated via safe DOM nodes (no innerHTML from data).
 */
import { renderAnalyticsChart, type AnalyticsChartOptions } from './charts';
import { renderIconSlot } from './sourceDock';
import {
  HUD_BADGE_ID,
  esc,
  type AnalyticsMetric,
  type AnalyticsRange,
  type AnalyticsSeries,
} from './types';

export const HUD_ANALYTICS_POPOVER_ID = 'agy-hub-analytics-popover';
/** Layering floor strictly above the Dock (2147483000) and main popover (Contract UI v3.3 §4.2). */
export const HUD_ANALYTICS_Z_INDEX = 2147483002;
const VIEWPORT_MARGIN = 12;
const ANALYTICS_MAX_WIDTH = 520;
const ANALYTICS_DEFAULT_HEIGHT = 360;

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
export function renderAnalyticsPopover(deps: AnalyticsPopoverDeps): string {
  const isGlobal = !deps.providerId || deps.providerId === 'overview';
  const title = isGlobal ? 'Global Usage Analytics' : `${deps.providerLabel || deps.providerId} \u00b7 Usage Analytics`;
  const icon = renderIconSlot(
    deps.providerId || 'overview',
    deps.providerLabel || 'Overview',
    deps.iconUrls,
    deps.endpoint,
    'agy-hub-icon-slot--analytics',
  );
  const chartOptions: AnalyticsChartOptions = { range: deps.range, metric: deps.metric, loading: deps.loading };
  return (
    `<div class="agy-hub-analytics-head">` +
    icon +
    `<span class="agy-hub-analytics-title">${esc(title)}</span>` +
    `<button type="button" class="agy-hub-analytics-close" data-agy-hub-control="close-analytics" title="Close" aria-label="Close">\u00d7</button>` +
    `</div>` +
    `<div class="agy-hub-analytics-body">${renderAnalyticsChart(deps.series, chartOptions)}</div>`
  );
}

/**
 * Contract UI v3.3 §4.2 — position the analytics popover as a true overlay.
 *
 * Anchors over/aligned with the main HUD popover (right/bottom aligned) so it
 * is allowed to overlap and cover the main popover and Dock instead of trying
 * to sit beside it and overflow viewport bounds. Width/height are capped to
 * fit the viewport and left/top are strictly clamped to `[12, max - 12]` with
 * a z-index cleanly above both the Dock and the main popover.
 */
export function positionAnalyticsPopover(
  analyticsEl: HTMLElement | null,
  mainEl: HTMLElement | null,
  vw: number,
  vh: number,
): void {
  if (!analyticsEl || !mainEl) return;
  const safeVw = Number.isFinite(vw) && vw > 0 ? vw : 0;
  const safeVh = Number.isFinite(vh) && vh > 0 ? vh : 0;
  const mainRect = mainEl.getBoundingClientRect();

  const width = Math.min(ANALYTICS_MAX_WIDTH, Math.max(0, safeVw - VIEWPORT_MARGIN * 2));
  const maxHeight = Math.max(0, safeVh - VIEWPORT_MARGIN * 2);
  const rawHeight = analyticsEl.offsetHeight || ANALYTICS_DEFAULT_HEIGHT;
  const height = Math.min(rawHeight, maxHeight);

  const mainLeft = Number.isFinite(mainRect.left) ? mainRect.left : 0;
  const mainRight = Number.isFinite(mainRect.right)
    ? mainRect.right
    : mainLeft + (Number.isFinite(mainRect.width) ? mainRect.width : 0);
  const mainTop = Number.isFinite(mainRect.top) ? mainRect.top : 0;
  const mainBottom = Number.isFinite(mainRect.bottom)
    ? mainRect.bottom
    : mainTop + (Number.isFinite(mainRect.height) ? mainRect.height : 0);

  const minLeft = VIEWPORT_MARGIN;
  const maxLeft = Math.max(minLeft, safeVw - width - VIEWPORT_MARGIN);
  const minTop = VIEWPORT_MARGIN;
  const maxTop = Math.max(minTop, safeVh - height - VIEWPORT_MARGIN);

  const clampedLeft = Math.min(Math.max(minLeft, mainRight - width), maxLeft);
  const clampedTop = Math.min(Math.max(minTop, mainBottom - height), maxTop);
  const left = Math.max(minLeft, Math.min(Math.round(clampedLeft), Math.floor(maxLeft)));
  const top = Math.max(minTop, Math.min(Math.round(clampedTop), Math.floor(maxTop)));

  analyticsEl.style.width = `${width}px`;
  analyticsEl.style.maxWidth = `calc(100vw - 24px)`;
  analyticsEl.style.maxHeight = `${maxHeight}px`;
  analyticsEl.style.left = `${left}px`;
  analyticsEl.style.top = `${top}px`;

  const doc = analyticsEl.ownerDocument;
  const popoverZ = parseInt(mainEl.style.zIndex || '', 10) || 0;
  const badgeEl =
    doc && typeof doc.getElementById === 'function' ? doc.getElementById(HUD_BADGE_ID) : null;
  const badgeZ = badgeEl ? parseInt(badgeEl.style.zIndex || '', 10) || 0 : 0;
  analyticsEl.style.zIndex = String(Math.max(HUD_ANALYTICS_Z_INDEX, popoverZ + 1, badgeZ + 1));
}

interface TipPayload {
  label?: string;
  metric?: string;
  cacheHit?: number;
  cacheMiss?: number;
  output?: number;
  total?: number;
  speed?: number | null;
  requests?: number;
  showCache?: boolean;
}

function fmt(n: unknown): string {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(v));
}

function populateTooltip(tip: HTMLElement, payload: TipPayload): void {
  const doc = tip.ownerDocument;
  while (tip.firstChild) tip.removeChild(tip.firstChild);
  const row = (color: string | null, label: string, value: string): void => {
    const div = doc.createElement('div');
    div.className = 'agy-hub-chart-tip-row';
    if (color) {
      const i = doc.createElement('i');
      i.style.background = color;
      div.appendChild(i);
    }
    const span = doc.createElement('span');
    span.textContent = label;
    const b = doc.createElement('b');
    b.textContent = value;
    div.appendChild(span);
    div.appendChild(b);
    tip.appendChild(div);
  };
  const head = doc.createElement('div');
  head.className = 'agy-hub-chart-tip-date';
  head.textContent = String(payload.label || '');
  tip.appendChild(head);
  if (payload.metric === 'speed') {
    row('#10B981', 'Speed', `${Number(Number(payload.speed || 0).toFixed(1))} tok/s`);
  } else if (payload.metric === 'requests') {
    row('#6366F1', 'Requests', fmt(payload.requests));
  } else {
    if (payload.showCache) row('#93D5FF', 'Input Cache Hit', fmt(payload.cacheHit));
    row('#54A8FF', 'Input Cache Miss', fmt(payload.cacheMiss));
    row('#0066FF', 'Output', fmt(payload.output));
    row(null, 'Total', fmt(payload.total));
  }
}

/** Bind hover-only tooltip behavior to every chart card under `rootEl`. */
export function bindChartHover(rootEl: HTMLElement | null): void {
  if (!rootEl) return;
  const cards = rootEl.querySelectorAll<HTMLElement>('.agy-hub-chart-card');
  cards.forEach((card) => {
    if ((card as any).__agyBound) return;
    (card as any).__agyBound = true;
    const tip = card.querySelector<HTMLElement>('.agy-hub-chart-tooltip');
    if (!tip) return;
    const hide = (): void => {
      tip.classList.remove('agy-hub-tip-visible');
      card.querySelectorAll('.agy-hub-chart-bar--hover').forEach((b) => b.classList.remove('agy-hub-chart-bar--hover'));
    };
    const place = (ev: MouseEvent): void => {
      const rect = card.getBoundingClientRect();
      const tw = tip.offsetWidth || 160;
      const th = tip.offsetHeight || 80;
      const x = Math.min(Math.max(4, ev.clientX - rect.left + 12), Math.max(4, rect.width - tw - 4));
      const y = Math.min(Math.max(4, ev.clientY - rect.top - th - 8), Math.max(4, rect.height - th - 4));
      tip.style.left = `${Math.round(x)}px`;
      tip.style.top = `${Math.round(y)}px`;
    };
    card.addEventListener('mouseover', (ev) => {
      const target = ev.target as Element | null;
      const bar = target && target.closest ? (target.closest('.agy-hub-chart-bar') as SVGGElement | null) : null;
      if (!bar) return;
      card.querySelectorAll('.agy-hub-chart-bar--hover').forEach((b) => b.classList.remove('agy-hub-chart-bar--hover'));
      bar.classList.add('agy-hub-chart-bar--hover');
      let payload: TipPayload = {};
      try {
        payload = JSON.parse(bar.getAttribute('data-agy-chart-tip') || '{}') as TipPayload;
      } catch {
        payload = {};
      }
      populateTooltip(tip, payload);
      tip.classList.add('agy-hub-tip-visible');
      place(ev);
    });
    card.addEventListener('mousemove', (ev) => {
      if (!tip.classList.contains('agy-hub-tip-visible')) return;
      place(ev);
    });
    card.addEventListener('mouseout', (ev) => {
      const target = ev.target as Element | null;
      const related = (ev as MouseEvent).relatedTarget as Element | null;
      if (related && target && target.closest && target.closest('.agy-hub-chart-bar') && related.closest && related.closest('.agy-hub-chart-bar')) {
        return;
      }
      hide();
    });
  });
}
