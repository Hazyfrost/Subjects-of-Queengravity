/**
 * Contract UI v3.4 Stage 3 (§3.1–§3.6) tests:
 *  - Sticky header swap (type/subtitle above provider name) + top-right tok/s rate
 *  - Unified range-slider metrics card + integrated Open Analytics button
 *  - Hub keystone reticle removal
 *  - Connection card at the bottom of single-provider panels
 *  - WorkBuddy `0.00x [Free now]` honest free-quota sub-rows + local UI link
 *  - Stage 3 dock cap regression (MAX_DOCK_PRESETS = 6)
 */
import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import type {
  FreeModelDailyQuota,
  HubPublicSnapshot,
  HubWindowStats,
  ProviderStats,
  Stats,
  SubagentActivity,
  VisibleProviderSummary,
  WorkbuddyV2Snapshot,
} from '../hud/types';
import { HUD_CSS } from '../hud/styles';
import { HUD_BASE_CSS } from '../hud/stylesBase';
import {
  METRIC_RANGE_OPTIONS,
  normalizeMetricRange,
  renderMetricRangeSlider,
  renderOverviewHeader,
  renderOverviewPanel,
  type ProviderCardDeps,
} from '../hud/overviewPanel';
import {
  renderCapabilityCard,
  renderDeepseekCard,
  renderHubPanel,
} from '../hud/providerCards';
import { renderSourceDock, selectDockProviders, MAX_DOCK_PRESETS } from '../hud/sourceDock';
import { createFloatingHub } from '../hud/floatingHub';
import { HUD_ANALYTICS_POPOVER_ID } from '../hud/analyticsPopover';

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

function makeActivity(overrides: Partial<SubagentActivity> = {}): SubagentActivity {
  return {
    id: 'a1',
    source: 'native_subagent',
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
    status: 'running',
    startedAt: 0,
    lastActivityAt: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    totalTokens: 0,
    retryCount: 0,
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

function makeWindowStats(): HubWindowStats {
  return {
    overall: {
      today: { tokens: 7500, spendLabel: '¥1.25' },
      yesterday: { tokens: 12000, spendLabel: '¥2.10' },
      '7d': { tokens: 88000, spendLabel: '$4.20' },
      '30d': { tokens: 320000, spendLabel: '$12.50 + ¥8.00' },
    },
    byProvider: {
      deepseek: {
        today: { tokens: 5600, spendLabel: '¥1.25' },
        yesterday: { tokens: 9000, spendLabel: '¥2.00' },
        '7d': { tokens: 60000, spendLabel: '¥12.00' },
        '30d': { tokens: 200000, spendLabel: '¥40.00' },
      },
      openrouter_free: {
        today: { tokens: 128000, spendLabel: '$0.42' },
        yesterday: { tokens: 200000, spendLabel: '$0.70' },
        '7d': { tokens: 900000, spendLabel: '$3.50' },
        '30d': { tokens: 3000000, spendLabel: '$12.00' },
      },
      workbuddy: {
        today: { tokens: 900, spendLabel: '12.5 pts' },
        yesterday: { tokens: 1800, spendLabel: '25 pts' },
        '7d': { tokens: 12600, spendLabel: '175 pts' },
        '30d': { tokens: 54000, spendLabel: '750 pts' },
      },
    },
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
      makeProvider({
        id: 'workbuddy',
        label: 'WorkBuddy',
        driver: 'cli_subagent',
        quota_driver: 'oauth_credits',
        category: 'cli',
        thinkingKinds: 'none',
        hasApiKey: false,
      }),
      makeProvider({
        id: 'openrouter_free',
        label: 'OpenRouter Free',
        category: 'relay',
        hasApiKey: true,
        baseUrl: 'https://openrouter.ai/api/v1',
      }),
      makeProvider({
        id: 'ollama',
        label: 'Ollama',
        driver: 'api_agent',
        quota_driver: 'local_ledger',
        category: 'local',
        thinkingKinds: 'none',
        hasApiKey: false,
        baseUrl: 'http://localhost:11434',
      }),
      makeProvider({
        id: 'zhipu',
        label: 'Zhipu',
        category: 'official',
        hasApiKey: true,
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
      ui: { pinnedSlots: ['deepseek', 'workbuddy'] },
    },
    windowStats: makeWindowStats(),
    activeSubagents: [],
    errorAgentCount: 0,
    ...overrides,
  };
}

function makeDeps(overrides: Partial<ProviderCardDeps> = {}): ProviderCardDeps {
  return {
    stats: makeStats(),
    snapshot: makeSnapshot(),
    subagentConfig: null,
    now: Date.parse('2026-12-14T12:00:00+08:00'),
    selectedProviderId: 'overview',
    ...overrides,
  };
}

function makeFreeQuota(overrides: Partial<FreeModelDailyQuota> = {}): FreeModelDailyQuota {
  return {
    modelId: 'Hy4 flash',
    dayKey: '2026-12-14',
    mode: 'uncalibrated',
    unit: 'billable_tokens',
    zeroCostRunsToday: 1,
    usedRequests: 1,
    usedInputTokens: 30000,
    usedCacheReadTokens: 20000,
    usedOutputTokens: 14000,
    usedBillableTokens: 64000,
    usedTotalTokens: 64000,
    exhaustedToday: false,
    resetAt: '2026-12-15T00:00:00+08:00',
    softWarnRatio: 0.85,
    nearLimitWarned: false,
    recentSamples: [],
    ...overrides,
  };
}

function makeWorkbuddySnapshot(
  models: NonNullable<WorkbuddyV2Snapshot['models']>['models'],
  freeQuotas: Record<string, FreeModelDailyQuota> = {},
): WorkbuddyV2Snapshot {
  return {
    success: true,
    cliReady: true,
    models: {
      selectedModelId: models[0]?.id || 'Fast',
      syncSource: 'cli',
      models,
      freeQuotas,
    },
    quad: {
      version: 2,
      expiringSoonWindowHours: 48,
      todayUsage: {
        date: '2026-12-14',
        inputTokens: 1000,
        cacheReadTokens: 500,
        cacheWriteTokens: 0,
        outputTokens: 200,
        estimatedCreditsSpent: 1,
      },
      checkin: { mode: 'manual_link' },
      credentialHealth: { status: 'healthy', cliInstalled: true, consecutiveFailures: 0 },
      totalRemaining: 80,
      expiringSoonCredits: null,
      billableTokens: 1000,
      cacheHitRate: 0.5,
      actionAlerts: [],
      freeQuotas,
    },
    freeQuotas,
  };
}

function makeFloatingHub(overrides: Partial<Record<string, any>> = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const win = dom.window as unknown as Window & typeof globalThis;
  if (!win.matchMedia) {
    win.matchMedia = (() => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof win.matchMedia;
  }
  const calls: Array<{ channel: string; args: unknown[] }> = [];
  const ipc = {
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
      calls.push({ channel, args });
      if (overrides[channel] !== undefined) {
        return typeof overrides[channel] === 'function' ? overrides[channel](...args) : overrides[channel];
      }
      if (channel === 'deepseek:get-stats') return makeStats();
      if (channel === 'hub:get-state') return makeSnapshot();
      if (channel === 'hub:get-analytics') return { success: false };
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
  return { dom, win, hub, ipc, calls };
}

/* ------------------------------------------------------------------ */
/* §3.1 Sticky header swap + top-right small tok/s rate                */
/* ------------------------------------------------------------------ */

describe('§3.1 Sticky header swap + top-right small tok/s rate', () => {
  it('places provider name right of the icon in head-row and shows live tok/s rate top-right', () => {
    const providerStats: Record<string, ProviderStats> = {
      deepseek: { runTokens: 1200, todayTokens: 5600, tokensPerSec: 22, cacheHitRate: 0.75, activeCount: 1 },
      openrouter_free: { runTokens: 64000, todayTokens: 128000, tokensPerSec: 42, activeCount: 2 },
    };
    const snap = makeSnapshot({ providerStats });

    const dsHtml = renderDeepseekCard(
      makeDeps({ snapshot: snap, selectedProviderId: 'deepseek' }),
    );
    const bodyStart = dsHtml.indexOf('<div class="agy-hub-panel-body">');
    const dsHeader = dsHtml.slice(0, bodyStart);
    const dsBody = dsHtml.slice(bodyStart);
    expect(dsHeader).not.toContain('agy-hub-provider-name-row');
    const dsTypeIdx = dsHeader.indexOf('agy-hub-provider-type-row');
    const dsHeadRow = dsHeader.slice(0, dsTypeIdx);
    expect(dsHeadRow).toMatch(
      /agy-hub-icon-slot[\s\S]*agy-hub-provider-name">DeepSeek<[\s\S]*agy-hub-head-spacer[\s\S]*agy-hub-head-rate[^>]*>22 tok\/s</,
    );
    expect(dsHeader).toContain('Official API');
    expect(dsTypeIdx).toBeGreaterThan(dsHeader.indexOf('agy-hub-provider-head-row'));
    expect(dsBody).not.toContain('22 tok/s');
    expect(dsBody).not.toContain('Rate (tok/s)');

    const orHtml = renderCapabilityCard(
      makeDeps({ snapshot: snap, selectedProviderId: 'openrouter_free' }),
    );
    const orBodyStart = orHtml.indexOf('<div class="agy-hub-panel-body">');
    const orHeader = orHtml.slice(0, orBodyStart);
    const orBody = orHtml.slice(orBodyStart);
    expect(orHeader).toMatch(
      /agy-hub-provider-head-row[\s\S]*agy-hub-icon-slot[\s\S]*agy-hub-provider-name">OpenRouter Free<[\s\S]*agy-hub-head-spacer[\s\S]*agy-hub-head-rate[^>]*>42 tok\/s</,
    );
    expect(orHeader.indexOf('agy-hub-provider-head-row')).toBeLessThan(orHeader.indexOf('>Relays<'));
    expect(orBody).not.toContain('42 tok/s');
  });

  it('shows the live tok/s rate at top-right of the Overview sticky header', () => {
    const snap = makeSnapshot({
      activeSubagents: [makeActivity({ tokensPerSec: 315, totalTokens: 1800, status: 'running' })],
      tokensPerSec: 315,
    });
    const header = renderOverviewHeader(makeDeps({ snapshot: snap }));
    expect(header).toMatch(/data-agy-hub-control="refresh-hub"[\s\S]*agy-hub-head-rate[^>]*>315 tok\/s<[\s\S]*<\/header>/);
    const overview = renderOverviewPanel(makeDeps({ snapshot: snap }));
    expect(overview).not.toContain('Rate (tok/s)');
    expect(overview).not.toContain('Token Speed');
    expect(HUD_CSS).toContain('.agy-hub-head-rate{');
    expect(HUD_CSS).toContain('.agy-hub-provider-type-row{');
  });
});

/* ------------------------------------------------------------------ */
/* §3.2 Unified range-slider metrics card + integrated Open Analytics  */
/* ------------------------------------------------------------------ */

describe('§3.2 Unified range-slider metrics card + integrated Open Analytics', () => {
  it('renders a 4-stop sliding toggle above 3 metrics and Open Analytics inside the same card', () => {
    expect(METRIC_RANGE_OPTIONS.map((r) => r.label)).toEqual(['Today', 'Yesterday', '7D', '30D']);
    expect(normalizeMetricRange('7d')).toBe('7d');
    expect(normalizeMetricRange('bogus')).toBe('today');

    const deps = makeDeps({ selectedProviderId: 'overview' });
    const overviewHtml = renderHubPanel(deps);
    const dom = new JSDOM(`<body>${overviewHtml}</body>`);
    const card = dom.window.document.querySelector('.agy-hub-metrics-card')!;
    expect(card).toBeTruthy();
    const buttons = Array.from(card.querySelectorAll('[data-agy-hub-control="metric-range"]'));
    expect(buttons.map((b) => b.textContent)).toEqual(['Today', 'Yesterday', '7D', '30D']);
    expect(card.querySelector('.agy-hub-range-toggle')?.getAttribute('data-agy-active-range')).toBe('today');
    expect(card.querySelector('.agy-hub-range-thumb')?.getAttribute('style')).toContain('translateX(0%)');
    expect(card.textContent).toContain('This Run');
    expect(card.textContent).toContain('Tokens');
    expect(card.textContent).toContain('Spent');
    expect(card.textContent).not.toContain('Today Tokens');
    expect(card.textContent).not.toContain('Rate (tok/s)');
    expect(card.textContent).not.toContain('Usage Analytics');
    expect(card.textContent).not.toContain('Global Analytics');
    expect(card.textContent).toContain('7.5k');
    expect(card.textContent).toContain('¥1.25');
    const toggle = card.querySelector('[data-agy-hub-control="toggle-stats"]')!;
    expect(toggle.textContent).toBe('Open Analytics \u2197');
    expect(card.querySelector('.agy-hub-metrics-actions')?.contains(toggle)).toBe(true);
    expect(card.innerHTML.indexOf('agy-hub-range-toggle')).toBeLessThan(
      card.innerHTML.indexOf('agy-hub-tile-grid'),
    );
    expect(card.innerHTML.indexOf('agy-hub-tile-grid')).toBeLessThan(
      card.innerHTML.indexOf('toggle-stats'),
    );
    expect(overviewHtml).not.toContain('agy-hub-analytics-launch');
    expect(overviewHtml).not.toContain('Usage Analytics');

    // Same card layout in single-provider panels.
    for (const [providerId, tokens, spent] of [
      ['deepseek', '5.6k', '¥1.25'],
      ['openrouter_free', '128k', '$0.42'],
      ['workbuddy', '900', '12.5 pts'],
    ] as const) {
      const html = renderCapabilityCard(makeDeps({ selectedProviderId: providerId }));
      const pDom = new JSDOM(`<body>${html}</body>`);
      const pCard = pDom.window.document.querySelector('.agy-hub-metrics-card')!;
      expect(pCard).toBeTruthy();
      expect(pCard.querySelectorAll('[data-agy-hub-control="metric-range"]').length).toBe(4);
      expect(pCard.querySelector('[data-agy-provider-metrics]')?.getAttribute('data-agy-provider-metrics')).toBe(
        providerId,
      );
      expect(pCard.textContent).toContain('This Run');
      expect(pCard.textContent).toContain('Tokens');
      expect(pCard.textContent).toContain('Spent');
      expect(pCard.textContent).toContain(tokens);
      expect(pCard.textContent).toContain(spent);
      expect(pCard.querySelector('.agy-hub-metrics-actions [data-agy-hub-control="toggle-stats"]')).toBeTruthy();
      expect(html).not.toContain('Usage Analytics');
      expect(html).not.toContain('agy-hub-analytics-launch');
    }
  });

  it('updates Tokens/Spent from windowStats for the selected range with a sliding thumb', () => {
    const overviewYesterday = renderOverviewPanel(
      makeDeps({ selectedProviderId: 'overview', metricRange: 'yesterday' }),
    );
    expect(overviewYesterday).toContain('data-agy-active-range="yesterday"');
    expect(overviewYesterday).toContain('transform:translateX(100%)');
    expect(overviewYesterday).toContain('12k');
    expect(overviewYesterday).toContain('¥2.10');

    const or7d = renderCapabilityCard(
      makeDeps({ selectedProviderId: 'openrouter_free', metricRange: '7d' }),
    );
    expect(or7d).toContain('data-agy-active-range="7d"');
    expect(or7d).toContain('transform:translateX(200%)');
    expect(or7d).toContain('900k');
    expect(or7d).toContain('$3.50');

    const or30d = renderCapabilityCard(
      makeDeps({ selectedProviderId: 'openrouter_free', metricRange: '30d' }),
    );
    expect(or30d).toContain('data-agy-active-range="30d"');
    expect(or30d).toContain('transform:translateX(300%)');
    expect(or30d).toContain('3M');
    expect(or30d).toContain('$12.00');

    const slider = renderMetricRangeSlider('7d');
    expect(slider).toContain('data-agy-active-range="7d"');
    expect(slider).toContain('transform:translateX(200%)');
    expect(HUD_CSS).toContain('.agy-hub-metrics-card{');
    expect(HUD_CSS).toContain('.agy-hub-range-toggle{');
    expect(HUD_CSS).toContain('.agy-hub-range-thumb{');
    expect(HUD_CSS).toContain('transition:transform');
    expect(HUD_CSS).toContain('transform:translateX(100%)');
    expect(HUD_CSS).toContain('transform:translateX(200%)');
    expect(HUD_CSS).toContain('transform:translateX(300%)');
    expect(HUD_CSS).toContain('.agy-hub-metrics-actions{');
  });

  it('wires range clicks and Open Analytics from the unified card in floatingHub', async () => {
    const { dom, hub, ipc } = makeFloatingHub();
    await new Promise((r) => setTimeout(r, 15));
    const popover = hub.popover!;
    expect(popover.querySelector('.agy-hub-metrics-card [data-agy-hub-control="metric-range"]')).toBeTruthy();

    // Default selected provider is deepseek; today = 5.6k / ¥1.25.
    expect(popover.querySelector('.agy-hub-metrics-card')?.textContent).toContain('5.6k');
    const range7d = popover.querySelector<HTMLElement>(
      '[data-agy-hub-control="metric-range"][data-agy-hub-value="7d"]',
    )!;
    range7d.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(popover.querySelector('.agy-hub-range-toggle')?.getAttribute('data-agy-active-range')).toBe('7d');
    expect(popover.querySelector('.agy-hub-range-thumb')?.getAttribute('style')).toContain('translateX(200%)');
    expect(popover.querySelector('.agy-hub-metrics-card')?.textContent).toContain('60k');
    expect(popover.querySelector('.agy-hub-metrics-card')?.textContent).toContain('¥12.00');

    const toggle = popover.querySelector<HTMLElement>(
      '.agy-hub-metrics-card [data-agy-hub-control="toggle-stats"]',
    )!;
    toggle.click();
    await new Promise((r) => setTimeout(r, 10));
    const analytics = dom.window.document.getElementById(HUD_ANALYTICS_POPOVER_ID)!;
    expect(analytics.classList.contains('agy-ds-pop-open')).toBe(true);
    expect(ipc.invoke).toHaveBeenCalledWith('hub:get-analytics', 'deepseek', expect.anything());

    hub.destroy();
    dom.window.close();
  });
});

/* ------------------------------------------------------------------ */
/* §3.3 Remove Hub keystone reticle                                    */
/* ------------------------------------------------------------------ */

describe('§3.3 Hub keystone reticle removal', () => {
  it('renders only the colored Antigravity glyph + rainbow ring without hub-reticle', () => {
    const providers = [makeProvider({ id: 'deepseek', label: 'DeepSeek' })];
    const html = renderSourceDock({
      providers,
      pinnedSlots: ['deepseek'],
      activeProviderId: 'overview',
      visualState: {
        phase: 'parallel',
        activeCount: 2,
        anomalyLevel: 0,
        anomalyCount: 0,
        routingLocked: true,
        hasPendingTodo: false,
      },
    });
    const kStart = html.indexOf('data-agy-hub-value="overview"');
    const kEnd = html.indexOf('data-agy-hub-value="deepseek"', kStart);
    const keystone = html.slice(kStart, kEnd);
    expect(keystone).not.toContain('hub-reticle');
    expect(keystone).not.toContain('<g class="hub-reticle">');
    expect(keystone).toContain('agy-hub-keystone-glyph');
    expect(keystone).toContain('agy-hub-icon-slot');
    expect(keystone).toContain('orb-rainbow-ring');
    expect(keystone).toContain('hub-fill');
    expect(keystone).not.toContain('hub-orbit');
    expect(keystone).toContain('orb-glow-bloom');
    expect(keystone).toContain('orb-glow-spotlight');
    expect(keystone).toContain('orb-glow-rainbow');
    expect(keystone).toContain('orb-core');
    expect(HUD_BASE_CSS).not.toContain('.hub-reticle');
    expect(HUD_CSS).not.toContain('.hub-reticle');
    expect(HUD_BASE_CSS).toContain('.orb-rainbow-ring{');
  });
});

/* ------------------------------------------------------------------ */
/* §3.4 Connection card at bottom of single-provider panels            */
/* ------------------------------------------------------------------ */

describe('§3.4 Connection card at very bottom of single-provider panels', () => {
  it('places Connection after all cards and the task drawer in DeepSeek and generic panels', () => {
    const drawer = '<div class="agy-hub-drawer" data-agy-test-drawer="1">tasks</div>';
    const dsHtml = renderDeepseekCard(
      makeDeps({ selectedProviderId: 'deepseek', taskDrawerHtml: drawer }),
    );
    const dsConn = dsHtml.lastIndexOf('agy-hub-connection-card');
    expect(dsConn).toBeGreaterThan(-1);
    expect(dsConn).toBeGreaterThan(dsHtml.indexOf('agy-hub-ctrl-card'));
    expect(dsConn).toBeGreaterThan(dsHtml.indexOf('agy-hub-hero-card'));
    expect(dsConn).toBeGreaterThan(dsHtml.indexOf('agy-hub-metrics-card'));
    expect(dsConn).toBeGreaterThan(dsHtml.indexOf('agy-hub-drawer'));

    for (const providerId of ['openrouter_free', 'ollama'] as const) {
      const html = renderCapabilityCard(
        makeDeps({ selectedProviderId: providerId, taskDrawerHtml: drawer }),
      );
      const conn = html.lastIndexOf('agy-hub-connection-card');
      expect(conn).toBeGreaterThan(-1);
      expect(conn).toBeGreaterThan(html.indexOf('agy-hub-ctrl-card'));
      expect(conn).toBeGreaterThan(html.indexOf('agy-hub-hero-card'));
      expect(conn).toBeGreaterThan(html.indexOf('agy-hub-metrics-card'));
      expect(conn).toBeGreaterThan(html.indexOf('agy-hub-drawer'));
      if (providerId === 'ollama') {
        expect(html.slice(conn)).toContain('Local Endpoint URL');
        expect(html.slice(conn)).toContain('save-provider-config');
      } else {
        expect(html.slice(conn)).toContain('data-agy-hub-input="provider-api-key"');
        expect(html.slice(conn)).toContain('data-agy-hub-input="provider-base-url"');
      }
    }
  });

  it('places a CLI Connection card at the very bottom of the WorkBuddy panel', () => {
    const drawer = '<div class="agy-hub-drawer" data-agy-test-drawer="1">tasks</div>';
    const wbSnap = makeWorkbuddySnapshot([
      { id: 'Fast', label: 'Fast', multiplier: 0.15, source: 'cli' },
    ]);
    const html = renderCapabilityCard(
      makeDeps({ selectedProviderId: 'workbuddy', workbuddySnapshot: wbSnap, taskDrawerHtml: drawer }),
    );
    const conn = html.lastIndexOf('agy-hub-connection-card');
    expect(conn).toBeGreaterThan(-1);
    expect(html.slice(conn)).toContain('data-agy-provider-kind="cli"');
    expect(conn).toBeGreaterThan(html.indexOf('agy-hub-wb-card'));
    expect(conn).toBeGreaterThan(html.indexOf('agy-hub-wb-ui-link'));
    expect(conn).toBeGreaterThan(html.indexOf('agy-hub-metrics-card'));
    expect(conn).toBeGreaterThan(html.indexOf('agy-hub-drawer'));
    const connHtml = html.slice(conn);
    expect(connHtml).toContain('CLI Ready');
    expect(connHtml).toContain('data-agy-hub-control="open-login" data-agy-hub-value="workbuddy"');
    expect(connHtml).not.toContain('data-agy-hub-input="provider-api-key"');
    expect(connHtml).not.toContain('Local Endpoint URL');
    expect(connHtml).not.toContain('save-provider-config');
  });
});

/* ------------------------------------------------------------------ */
/* §3.5 WorkBuddy free-quota honest sub-rows + local UI link           */
/* ------------------------------------------------------------------ */

describe('§3.5 WorkBuddy free-quota honest sub-rows & local UI link', () => {
  function buildWorkbuddyHtml() {
    const serverQuota = makeFreeQuota({
      modelId: 'Free Server',
      mode: 'server_exact',
      unit: 'billable_tokens',
      serverRemaining: 128000,
      serverLimit: 300000,
      serverUnit: 'billable_tokens',
      usedBillableTokens: 172000,
    });
    const learnedQuota = makeFreeQuota({
      modelId: 'Free Learned',
      mode: 'learned_estimate',
      unit: 'billable_tokens',
      usedBillableTokens: 180000,
      learnedCap: {
        value: 250000,
        unit: 'billable_tokens',
        sampleCount: 4,
        updatedAt: '2026-12-14T00:00:00+08:00',
      },
    });
    const warnQuota = makeFreeQuota({
      modelId: 'Free Warn',
      mode: 'learned_estimate',
      unit: 'billable_tokens',
      usedBillableTokens: 220000,
      learnedCap: {
        value: 250000,
        unit: 'billable_tokens',
        sampleCount: 9,
        updatedAt: '2026-12-14T00:00:00+08:00',
      },
      nearLimitWarned: true,
    });
    const manualQuota = makeFreeQuota({
      modelId: 'Free Manual',
      mode: 'learned_estimate',
      unit: 'billable_tokens',
      usedBillableTokens: 250000,
      learnedCap: {
        value: 250000,
        unit: 'billable_tokens',
        sampleCount: 3,
        updatedAt: '2026-12-14T00:00:00+08:00',
      },
      manualCapOverride: {
        value: 500000,
        unit: 'billable_tokens',
        updatedAt: '2026-12-14T00:00:00+08:00',
      },
    });
    const uncalQuota = makeFreeQuota({
      modelId: 'Free Uncal',
      mode: 'uncalibrated',
      usedBillableTokens: 64000,
    });
    const exhaustedQuota = makeFreeQuota({
      modelId: 'Free Out',
      mode: 'learned_estimate',
      usedBillableTokens: 100000,
      learnedCap: {
        value: 100000,
        unit: 'billable_tokens',
        sampleCount: 2,
        updatedAt: '2026-12-14T00:00:00+08:00',
      },
      exhaustedToday: true,
      exhaustedReason: 'hard_limit_error',
      resetAt: '2026-12-15T18:30:00+08:00',
    });
    const freeQuotas: Record<string, FreeModelDailyQuota> = {
      'Free Server': serverQuota,
      'Free Learned': learnedQuota,
      'Free Warn': warnQuota,
      'Free Manual': manualQuota,
      'Free Uncal': uncalQuota,
      'Free Out': exhaustedQuota,
    };
    const models = [
      { id: 'Fast', label: 'Fast', multiplier: 0.15, source: 'cli' as const },
      { id: 'Free Server', label: 'Free Server', multiplier: 0, badge: 'free_now' as const, source: 'cli' as const, freeQuota: serverQuota },
      { id: 'Free Learned', label: 'Free Learned', multiplier: 0, badge: 'free_now' as const, source: 'cli' as const, freeQuota: learnedQuota },
      { id: 'Free Warn', label: 'Free Warn', multiplier: 0, badge: 'free_now' as const, source: 'cli' as const, freeQuota: warnQuota, nearLimitWarned: true },
      { id: 'Free Manual', label: 'Free Manual', multiplier: 0, badge: 'free_now' as const, source: 'cli' as const, freeQuota: manualQuota },
      { id: 'Free Uncal', label: 'Free Uncal', multiplier: 0, badge: 'free_now' as const, source: 'cli' as const, freeQuota: uncalQuota },
      { id: 'Free Out', label: 'Free Out', multiplier: 0, badge: 'free_now' as const, source: 'cli' as const, freeQuota: exhaustedQuota, exhaustedToday: true },
    ];
    const wbSnap = makeWorkbuddySnapshot(models, freeQuotas);
    const html = renderCapabilityCard(
      makeDeps({ selectedProviderId: 'workbuddy', workbuddySnapshot: wbSnap, wbModelDropdownOpen: true }),
    );
    const dom = new JSDOM(`<body>${html}</body>`);
    const doc = dom.window.document;
    const row = (id: string) => doc.querySelector(`[data-agy-wb-model-id="${id}"]`)!;
    return { html, doc, row };
  }

  it('renders server_exact solid bar with 剩 XX% · remaining / limit', () => {
    const { row } = buildWorkbuddyHtml();
    const el = row('Free Server');
    expect(el.getAttribute('data-agy-free-quota-mode')).toBe('server_exact');
    expect(el.textContent).toContain('剩 43% · 128k / 300k');
    expect(el.querySelector('.agy-hub-wb-fq-bar--solid')).toBeTruthy();
    expect(el.querySelector('.agy-hub-wb-fq-fill')?.getAttribute('style')).toContain('width:43%');
    expect(el.className).not.toContain('agy-hub-wb-model-row--exhausted');
  });

  it('renders learned_estimate dashed bar with estimate, sample tooltip, and amber at >=85%', () => {
    const { row } = buildWorkbuddyHtml();
    const normal = row('Free Learned');
    expect(normal.getAttribute('data-agy-free-quota-mode')).toBe('learned_estimate');
    expect(normal.textContent).toContain('今日 180k / 估~250k');
    const bar = normal.querySelector('.agy-hub-wb-fq-bar--dashed')!;
    expect(bar).toBeTruthy();
    expect(bar.className).not.toContain('agy-hub-wb-fq-bar--amber');
    const sub = normal.querySelector('.agy-hub-wb-fq-sub')!;
    expect(sub.getAttribute('title')).toContain('4 samples');
    expect(normal.querySelector('.agy-hub-wb-fq-fill')?.getAttribute('style')).toContain('width:72%');

    const warn = row('Free Warn');
    expect(warn.textContent).toContain('今日 220k / 估~250k');
    const warnBar = warn.querySelector('.agy-hub-wb-fq-bar--dashed')!;
    expect(warnBar.className).toContain('agy-hub-wb-fq-bar--amber');
    expect(warn.querySelector('.agy-hub-wb-fq-sub')?.getAttribute('data-agy-free-quota-warn')).toBe('true');
    expect(warn.querySelector('.agy-hub-wb-fq-sub')?.getAttribute('title')).toContain('9 samples');
    expect(warn.querySelector('.agy-hub-wb-fq-fill')?.getAttribute('style')).toContain('width:88%');
  });

  it('gives manualCapOverride priority over learnedCap and shows updated estimate', () => {
    const { row } = buildWorkbuddyHtml();
    const el = row('Free Manual');
    expect(el.textContent).toContain('今日 250k / 估~500k');
    expect(el.querySelector('.agy-hub-wb-fq-sub')?.getAttribute('title')).toContain('Manual cap override');
    expect(el.querySelector('.agy-hub-wb-fq-fill')?.getAttribute('style')).toContain('width:50%');
  });

  it('renders uncalibrated status with used tokens, no bar and no fake percentage', () => {
    const { row } = buildWorkbuddyHtml();
    const el = row('Free Uncal');
    expect(el.getAttribute('data-agy-free-quota-mode')).toBe('uncalibrated');
    expect(el.textContent).toContain('今日已用 64k · 上限待首轮触限校准');
    expect(el.querySelector('.agy-hub-wb-fq-bar')).toBeNull();
    expect(el.querySelector('.agy-hub-wb-fq-status')?.textContent).not.toContain('%');
  });

  it('dims exhaustedToday rows and shows HH:mm reset + wired ↻ 解锁 button', () => {
    const { row } = buildWorkbuddyHtml();
    const el = row('Free Out');
    expect(el.className).toContain('agy-hub-wb-model-row--exhausted');
    expect(el.getAttribute('data-agy-free-quota-state')).toBe('exhausted');
    expect(el.textContent).toContain('今日免费已尽 · 18:30 重置');
    const unlock = el.querySelector<HTMLElement>(
      '[data-agy-hub-control="free-quota-reset-day"][data-agy-hub-value="Free Out"]',
    )!;
    expect(unlock).toBeTruthy();
    expect(unlock.textContent).toBe('↻ 解锁');
    expect(el.querySelector('.agy-hub-wb-fq-bar')).toBeNull();
  });

  it('adds a lightweight link to the local WorkBuddy UI even when the dropdown is closed', () => {
    const wbSnap = makeWorkbuddySnapshot([
      { id: 'Free Uncal', label: 'Free Uncal', multiplier: 0, badge: 'free_now', source: 'cli' },
    ]);
    const html = renderCapabilityCard(
      makeDeps({ selectedProviderId: 'workbuddy', workbuddySnapshot: wbSnap, wbModelDropdownOpen: false }),
    );
    const dom = new JSDOM(`<body>${html}</body>`);
    const link = dom.window.document.querySelector('a.agy-hub-wb-ui-link')!;
    expect(link).toBeTruthy();
    expect(link.getAttribute('href')).toBe('http://127.0.0.1:50999/_hub/ui#workbuddy');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    expect(link.getAttribute('title')).toContain('cap override');
    expect(link.getAttribute('title')).toContain('diagnostics');
    expect(HUD_CSS).toContain('.agy-hub-wb-ui-link{');
  });

  it('wires free-quota-reset-day unlock button through hub:workbuddy-action IPC', async () => {
    const wbSnap = makeWorkbuddySnapshot(
      [
        {
          id: 'Free Out',
          label: 'Free Out',
          multiplier: 0,
          badge: 'free_now',
          source: 'cli',
          exhaustedToday: true,
          resetAt: '2026-12-15T18:30:00+08:00',
          freeQuota: makeFreeQuota({
            modelId: 'Free Out',
            mode: 'learned_estimate',
            exhaustedToday: true,
            resetAt: '2026-12-15T18:30:00+08:00',
            learnedCap: {
              value: 100000,
              unit: 'billable_tokens',
              sampleCount: 2,
              updatedAt: '2026-12-14T00:00:00+08:00',
            },
          }),
        },
      ],
      {},
    );
    const { dom, hub, calls } = makeFloatingHub({
      'hub:workbuddy-snapshot': wbSnap,
      'hub:workbuddy-action': { success: true },
    });
    await new Promise((r) => setTimeout(r, 15));
    const popover = hub.popover!;
    popover
      .querySelector<HTMLElement>(
        '[data-agy-hub-control="select-provider"][data-agy-hub-value="workbuddy"]',
      )!
      .click();
    await new Promise((r) => setTimeout(r, 15));
    popover.querySelector<HTMLElement>('[data-agy-hub-control="wb-picker-toggle"]')!.click();
    await new Promise((r) => setTimeout(r, 10));
    const unlock = popover.querySelector<HTMLElement>(
      '[data-agy-hub-control="free-quota-reset-day"][data-agy-hub-value="Free Out"]',
    )!;
    expect(unlock).toBeTruthy();
    unlock.click();
    await new Promise((r) => setTimeout(r, 15));
    expect(calls).toContainEqual({
      channel: 'hub:workbuddy-action',
      args: ['free-quota-reset-day', { modelId: 'Free Out' }],
    });
    hub.destroy();
    dom.window.close();
  });

  it('defines solid/dashed/amber bar + exhausted + link styles in the HUD stylesheet', () => {
    expect(HUD_CSS).toContain('.agy-hub-wb-fq-bar--solid');
    expect(HUD_CSS).toContain('.agy-hub-wb-fq-bar--dashed');
    expect(HUD_CSS).toContain('repeating-linear-gradient');
    expect(HUD_CSS).toContain('.agy-hub-wb-fq-bar--amber');
    expect(HUD_CSS).toContain('.agy-hub-wb-model-row--exhausted{opacity');
    expect(HUD_CSS).toContain('.agy-hub-wb-fq-unlock{');
  });
});

/* ------------------------------------------------------------------ */
/* §3.6 Dock cap regression (MAX_DOCK_PRESETS = 6)                     */
/* ------------------------------------------------------------------ */

describe('§3.6 Dock favorites cap', () => {
  it('caps dock favorites at 6 providers excluding the Hub keystone', () => {
    expect(MAX_DOCK_PRESETS).toBe(6);
    const providers = Array.from({ length: 8 }, (_, i) =>
      makeProvider({ id: `p${i}`, label: `P${i}` }),
    );
    const selected = selectDockProviders(
      providers,
      providers.map((p) => p.id),
    );
    expect(selected.map((p) => p.id)).toEqual(['p0', 'p1', 'p2', 'p3', 'p4', 'p5']);
  });
});
