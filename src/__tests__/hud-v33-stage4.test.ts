/**
 * Contract UI v3.3 Stage 4 (§4.1–§4.2) tests:
 *  - Analytics popover header/legend icon sizing (compact 24px, object-fit:contain, flex-shrink:0)
 *  - Analytics popover overlay positioning (overlaps main popover/Dock, strict viewport clamping, z-index)
 */
import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { HUD_CSS } from '../hud/styles';
import { HUD_BASE_CSS } from '../hud/stylesBase';
import {
  HUD_ANALYTICS_POPOVER_ID,
  HUD_ANALYTICS_Z_INDEX,
  positionAnalyticsPopover,
  renderAnalyticsPopover,
} from '../hud/analyticsPopover';
import { renderAnalyticsChart } from '../hud/charts';
import { createFloatingHub } from '../hud/floatingHub';
import type { AnalyticsSeries, HubPublicSnapshot, Stats, VisibleProviderSummary } from '../hud/types';

function makeSeries(overrides: Partial<AnalyticsSeries> = {}): AnalyticsSeries {
  return {
    providerId: 'deepseek',
    range: 'week',
    totalTokens: 300,
    totalRequests: 3,
    hasCacheData: true,
    hasSpeedData: true,
    buckets: [
      {
        key: '2024-06-10',
        label: '06-10',
        inputCacheHit: 100,
        inputCacheMiss: 50,
        output: 50,
        totalTokens: 200,
        requests: 2,
        avgSpeed: 30,
      },
    ],
    ...overrides,
  };
}

function makeProvider(overrides: Partial<VisibleProviderSummary> = {}): VisibleProviderSummary {
  return {
    id: 'deepseek',
    label: 'DeepSeek',
    driver: 'api_agent',
    quota_driver: 'balance_api',
    configured: true,
    models: [],
    thinkingKinds: 'field',
    category: 'official',
    hasApiKey: true,
    ...overrides,
  };
}

function makeStats(overrides: Partial<Stats> = {}): Stats {
  return {
    success: true,
    configured: true,
    balance: {
      isAvailable: true,
      currency: 'CNY',
      totalBalance: '42.50',
      grantedBalance: '10.00',
      toppedUpBalance: '32.50',
      fetchedAt: 1,
      refreshing: false,
    },
    lastRequest: null,
    session: {
      inputTokens: 900,
      outputTokens: 500,
      cacheHitTokens: 1200,
      cacheMissTokens: 400,
      reasoningTokens: 0,
      totalTokens: 1800,
      requests: 2,
    },
    today: {
      inputTokens: 3000,
      outputTokens: 2000,
      cacheHitTokens: 5000,
      cacheMissTokens: 2500,
      reasoningTokens: 0,
      totalTokens: 7500,
      requests: 5,
    },
    recent: [],
    sessionEffort: null,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<HubPublicSnapshot> = {}): HubPublicSnapshot {
  return {
    version: 1,
    cliReady: true,
    tiers: {
      free_first: { label: 'Free First', chain: [], fallback_on: [] },
      cheap_workhorse: { label: 'Workhorse', chain: [], fallback_on: [] },
    },
    providers: [
      makeProvider({
        id: 'deepseek',
        label: 'DeepSeek',
        category: 'official',
        hasApiKey: true,
        baseUrl: 'https://api.deepseek.com',
      }),
    ],
    state: {
      version: 1,
      updatedAt: new Date(0).toISOString(),
      routing: { allowAgentPickEngine: false, lockedTarget: 'free_first' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: 42.5 },
      workbuddy: {
        enabled: true,
        selectedModel: 'Fast',
        allowAutoModelSwitch: true,
        autoSwitchScope: 'per_task',
        allowedAutoModels: [],
        maxTurns: 15,
        creditFuseLimit: 25,
        officialCredits: 80,
        activeTaskSpentCredits: 0,
        expiringSoon: [],
        quotaSource: 'local_ledger',
        lastSyncAt: null,
      },
      providerSettings: {},
      cooldowns: {},
      quotas: {},
      tasks: [],
      ui: { pinnedSlots: ['deepseek'] },
    },
    activeSubagents: [],
    errorAgentCount: 0,
    ...overrides,
  };
}

function makePositionHarness(
  mainRect: Partial<DOMRect>,
  offsetHeight: number,
): { dom: JSDOM; doc: Document; badge: HTMLElement; mainEl: HTMLElement; analyticsEl: HTMLElement } {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const doc = dom.window.document;
  const badge = doc.createElement('div');
  badge.id = 'agy-deepseek-hud';
  badge.style.zIndex = '2147483000';
  doc.body.appendChild(badge);

  const mainEl = doc.createElement('div');
  mainEl.id = 'agy-deepseek-popover';
  mainEl.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      right: 0,
      bottom: 0,
      width: 0,
      height: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
      ...mainRect,
    }) as DOMRect;
  doc.body.appendChild(mainEl);

  const analyticsEl = doc.createElement('div');
  Object.defineProperty(analyticsEl, 'offsetHeight', { value: offsetHeight, configurable: true });
  doc.body.appendChild(analyticsEl);
  return { dom, doc, badge, mainEl, analyticsEl };
}

/* ------------------------------------------------------------------ */
/* §4.1 Analytics popover icon size                                    */
/* ------------------------------------------------------------------ */

describe('§4.1 Analytics popover icon sizing', () => {
  it('renders the header icon slot with the compact analytics class in both img and monogram modes', () => {
    const withImg = renderAnalyticsPopover({
      providerId: 'deepseek',
      providerLabel: 'DeepSeek',
      iconUrls: new Map([['deepseek', 'data:image/png;base64,iVBORw0KGgo=']]),
      series: null,
      range: 'week',
      metric: 'tokens',
    });
    expect(withImg).toContain('agy-hub-icon-slot--analytics');
    expect(withImg).toContain('agy-hub-analytics-head');
    expect(withImg).toContain('agy-hub-icon-img');

    const withMono = renderAnalyticsPopover({
      providerId: 'overview',
      providerLabel: 'Overview',
      series: makeSeries(),
      range: 'week',
      metric: 'tokens',
    });
    expect(withMono).toContain('agy-hub-icon-slot--mono');
    expect(withMono).toContain('agy-hub-icon-slot--analytics');
  });

  it('sizes analytics popover icon slots/images to explicit 24px with object-fit:contain and flex-shrink:0', () => {
    for (const css of [HUD_BASE_CSS, HUD_CSS]) {
      const slotRule = css.match(
        /\.agy-hub-icon-slot--analytics[^{]*\{[^}]*width:24px;height:24px[^}]*\}/,
      );
      expect(slotRule).toBeTruthy();
      expect(slotRule![0]).toContain('max-width:24px');
      expect(slotRule![0]).toContain('max-height:24px');
      expect(slotRule![0]).toContain('overflow:hidden');
      expect(slotRule![0]).toContain('flex-shrink:0');

      const imgRule = css.match(
        /#agy-hub-analytics-popover \.agy-hub-icon-img[^{]*\{[^}]*width:24px;height:24px[^}]*\}/,
      );
      expect(imgRule).toBeTruthy();
      expect(imgRule![0]).toContain('object-fit:contain');
      expect(imgRule![0]).toContain('flex-shrink:0');
    }
  });

  it('keeps chart legend icons compact and non-shrinking', () => {
    const html = renderAnalyticsChart(makeSeries(), { range: 'week', metric: 'tokens' });
    expect(html).toContain('agy-hub-chart-legend-item');
    expect(html).toContain('agy-hub-chart-legend-swatch');
    expect(HUD_CSS).toContain('.agy-hub-chart-legend-swatch{');
    expect(HUD_CSS).toMatch(/\.agy-hub-chart-legend-swatch\{[^}]*width:8px;height:8px[^}]*flex-shrink:0/);
  });
});

/* ------------------------------------------------------------------ */
/* §4.2 Analytics popover overlay positioning                          */
/* ------------------------------------------------------------------ */

describe('§4.2 Analytics popover overlay positioning', () => {
  it('anchors over/aligned with mainEl and stays strictly within viewport bounds with higher z-index', () => {
    const { dom, badge, mainEl, analyticsEl } = makePositionHarness(
      { left: 100, top: 200, right: 582, bottom: 700, width: 482, height: 500 },
      360,
    );
    mainEl.style.zIndex = '2147483005';
    badge.style.zIndex = '2147483004';

    positionAnalyticsPopover(analyticsEl, mainEl, 1280, 800);

    const width = 520;
    const height = 360;
    const left = parseFloat(analyticsEl.style.left);
    const top = parseFloat(analyticsEl.style.top);

    expect(analyticsEl.style.width).toBe('520px');
    expect(analyticsEl.style.maxWidth).toBe('calc(100vw - 24px)');
    expect(analyticsEl.style.maxHeight).toBe('776px');
    expect(left).toBe(62);
    expect(top).toBe(340);
    expect(left).toBeGreaterThanOrEqual(12);
    expect(left).toBeLessThanOrEqual(1280 - width - 12);
    expect(top).toBeGreaterThanOrEqual(12);
    expect(top).toBeLessThanOrEqual(800 - height - 12);

    // Overlaps/aligns with main popover instead of sitting beside it.
    expect(left).toBeLessThan(582);
    expect(left + width).toBeGreaterThan(100);
    expect(top).toBeLessThan(700);
    expect(top + height).toBeGreaterThan(200);

    const z = parseInt(analyticsEl.style.zIndex, 10);
    expect(z).toBeGreaterThan(2147483005);
    expect(z).toBeGreaterThan(2147483004);
    expect(z).toBeGreaterThanOrEqual(HUD_ANALYTICS_Z_INDEX);
    dom.window.close();
  });

  it('strictly clamps left/top when mainEl overflows right/bottom or sits off-screen left/top', () => {
    // Overflow right/bottom.
    {
      const { dom, mainEl, analyticsEl } = makePositionHarness(
        { left: 1000, top: 600, right: 1482, bottom: 1100, width: 482, height: 500 },
        360,
      );
      positionAnalyticsPopover(analyticsEl, mainEl, 1280, 800);
      expect(analyticsEl.style.left).toBe(`${1280 - 520 - 12}px`);
      expect(analyticsEl.style.top).toBe(`${800 - 360 - 12}px`);
      dom.window.close();
    }

    // Off-screen negative (top/left).
    {
      const { dom, mainEl, analyticsEl } = makePositionHarness(
        { left: -5000, top: -5000, right: -4518, bottom: -4500, width: 482, height: 500 },
        360,
      );
      positionAnalyticsPopover(analyticsEl, mainEl, 1280, 800);
      expect(analyticsEl.style.left).toBe('12px');
      expect(analyticsEl.style.top).toBe('12px');
      dom.window.close();
    }
  });

  it('caps width and height to fit narrow/short and tiny viewports', () => {
    // Narrow + short viewport: width=376, maxHeight=276 -> clamps to 12px.
    {
      const { dom, mainEl, analyticsEl } = makePositionHarness(
        { left: 200, top: 200, right: 682, bottom: 700, width: 482, height: 500 },
        500,
      );
      positionAnalyticsPopover(analyticsEl, mainEl, 400, 300);
      expect(analyticsEl.style.width).toBe('376px');
      expect(analyticsEl.style.maxHeight).toBe('276px');
      expect(analyticsEl.style.left).toBe('12px');
      expect(analyticsEl.style.top).toBe('12px');
      dom.window.close();
    }

    // Height capped by short viewport where mainEl bottom sits low.
    {
      const { dom, mainEl, analyticsEl } = makePositionHarness(
        { left: 100, top: 200, right: 582, bottom: 700, width: 482, height: 500 },
        500,
      );
      positionAnalyticsPopover(analyticsEl, mainEl, 800, 420);
      expect(analyticsEl.style.width).toBe('520px');
      expect(analyticsEl.style.maxHeight).toBe('396px');
      expect(analyticsEl.style.left).toBe('62px');
      expect(analyticsEl.style.top).toBe('12px');
      dom.window.close();
    }

    // Tiny viewport keeps non-negative width/height and >= 12px margins.
    {
      const { dom, mainEl, analyticsEl } = makePositionHarness(
        { left: 0, top: 0, right: 10, bottom: 10, width: 10, height: 10 },
        360,
      );
      positionAnalyticsPopover(analyticsEl, mainEl, 20, 20);
      expect(analyticsEl.style.width).toBe('0px');
      expect(analyticsEl.style.maxHeight).toBe('0px');
      expect(analyticsEl.style.left).toBe('12px');
      expect(analyticsEl.style.top).toBe('12px');
      dom.window.close();
    }
  });

  it('handles partial DOMRect mocks and null elements safely', () => {
    const { dom, mainEl, analyticsEl } = makePositionHarness({}, 360);
    mainEl.getBoundingClientRect = () =>
      ({ left: 200, right: 700, top: 100, bottom: 600 }) as DOMRect;
    positionAnalyticsPopover(analyticsEl, mainEl, 1280, 800);
    // 700 - 520 = 180; 600 - 360 = 240.
    expect(analyticsEl.style.left).toBe('180px');
    expect(analyticsEl.style.top).toBe('240px');

    expect(() => positionAnalyticsPopover(null, mainEl, 1280, 800)).not.toThrow();
    expect(() => positionAnalyticsPopover(analyticsEl, null, 1280, 800)).not.toThrow();
    dom.window.close();
  });

  it('positions analytics popover above Dock and main popover in CSS and live floating hub', async () => {
    const analyticsRule = HUD_CSS.match(/#agy-hub-analytics-popover\{[^}]*\}/);
    expect(analyticsRule).toBeTruthy();
    expect(analyticsRule![0]).toContain(`z-index:${HUD_ANALYTICS_Z_INDEX}`);
    expect(HUD_BASE_CSS).toMatch(/#agy-hub-analytics-popover\{[^}]*z-index:2147483002/);
    expect(HUD_CSS).toMatch(/#agy-deepseek-hud\{[^}]*z-index:2147483000/);
    expect(HUD_ANALYTICS_Z_INDEX).toBeGreaterThan(2147483000);

    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
    const win = dom.window as unknown as Window & typeof globalThis;
    if (!win.matchMedia) {
      win.matchMedia = (() => ({
        matches: false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      })) as unknown as typeof win.matchMedia;
    }
    const ipc = {
      invoke: vi.fn(async (channel: string) => {
        if (channel === 'deepseek:get-stats') return makeStats();
        if (channel === 'hub:get-state') return makeSnapshot();
        if (channel.includes('get-analytics')) return { success: false };
        return { success: true };
      }),
      on: vi.fn(),
      send: vi.fn(),
      removeListener: vi.fn(),
    };
    const hub = createFloatingHub({
      ipc: ipc as never,
      document: dom.window.document,
      window: win,
    });
    hub.setStats(makeStats());
    hub.setSnapshot(makeSnapshot());

    const badge = dom.window.document.getElementById('agy-deepseek-hud')!;
    const popover = hub.popover!;
    badge.click();
    await new Promise((r) => setTimeout(r, 10));
    const toggle = popover.querySelector<HTMLElement>('[data-agy-hub-control="toggle-stats"]')!;
    expect(toggle).toBeTruthy();
    toggle.click();
    await new Promise((r) => setTimeout(r, 10));

    const analytics = dom.window.document.getElementById(HUD_ANALYTICS_POPOVER_ID)!;
    expect(analytics).toBeTruthy();
    expect(analytics.classList.contains('agy-ds-pop-open')).toBe(true);

    const vw = win.innerWidth;
    const vh = win.innerHeight;
    const width = parseFloat(analytics.style.width);
    const left = parseFloat(analytics.style.left);
    const top = parseFloat(analytics.style.top);
    expect(width).toBe(Math.min(520, Math.max(0, vw - 24)));
    expect(left).toBeGreaterThanOrEqual(12);
    expect(left).toBeLessThanOrEqual(Math.max(12, vw - width - 12));
    expect(top).toBeGreaterThanOrEqual(12);
    expect(top).toBeLessThanOrEqual(Math.max(12, vh - 360 - 12));

    const analyticsZ = parseInt(analytics.style.zIndex, 10);
    expect(analyticsZ).toBeGreaterThanOrEqual(HUD_ANALYTICS_Z_INDEX);
    expect(analyticsZ).toBeGreaterThan(parseInt(popover.style.zIndex || '0', 10));
    expect(analyticsZ).toBeGreaterThan(2147483000);

    hub.destroy();
    dom.window.close();
  });
});
