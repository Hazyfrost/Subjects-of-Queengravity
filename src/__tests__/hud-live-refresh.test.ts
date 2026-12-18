import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import type {
  CapsuleVisualPhase,
  HudVisualTelemetry,
  HubPublicSnapshot,
  Stats,
  SubagentActivity,
  VisibleProviderSummary,
} from '../hud/types';
import { createFloatingHub } from '../hud/floatingHub';

const cleanups: Array<() => void> = [];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try {
      fn();
    } catch {
      /* ignore cleanup failures */
    }
  }
  vi.useRealTimers();
});

function makeProvider(overrides: Partial<VisibleProviderSummary> = {}): VisibleProviderSummary {
  return {
    id: 'deepseek',
    label: 'DeepSeek',
    driver: 'api_agent',
    quota_driver: 'balance_api',
    configured: true,
    models: [],
    thinkingKinds: 'field',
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

function makeStats(): Stats {
  return {
    success: true,
    configured: true,
    active: false,
    activeSince: null,
    session: {
      inputTokens: 1000,
      outputTokens: 500,
      cacheHitTokens: 600,
      cacheMissTokens: 400,
      reasoningTokens: 0,
      totalTokens: 1500,
      requests: 2,
    },
    today: {
      inputTokens: 8000,
      outputTokens: 4000,
      cacheHitTokens: 5000,
      cacheMissTokens: 3000,
      reasoningTokens: 0,
      totalTokens: 12000,
      requests: 10,
    },
    balance: {
      isAvailable: true,
      currency: 'CNY',
      totalBalance: '42.50',
      grantedBalance: null,
      toppedUpBalance: null,
      fetchedAt: null,
      refreshing: false,
    },
    recent: [],
    sessionEffort: null,
    orchestrator: { model: 'deepseek-reasoner', isDeepseek: true },
    orchestratorEffort: 'medium',
    subagentEffort: 'low',
    subagentModel: 'ds-sub',
  } as unknown as Stats;
}

function makeVisual(
  phase: CapsuleVisualPhase,
  overrides: Partial<HudVisualTelemetry> = {},
): HudVisualTelemetry {
  const anomalyLevel = phase === 'anomaly_high' ? 4 : phase === 'anomaly_low' ? 1 : 0;
  const activeCount =
    phase === 'parallel'
      ? 2
      : phase === 'running' || phase === 'waiting' || phase === 'degraded'
        ? 1
        : 0;
  return {
    phase,
    activeCount,
    anomalyLevel: anomalyLevel as HudVisualTelemetry['anomalyLevel'],
    anomalyCount: phase === 'anomaly_low' || phase === 'anomaly_high' ? 1 : 0,
    routingLocked: false,
    hasPendingTodo: false,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<HubPublicSnapshot> = {}): HubPublicSnapshot {
  return {
    version: 1,
    cliReady: true,
    tiers: {},
    providers: [
      makeProvider({ id: 'deepseek', label: 'DeepSeek', category: 'official' }),
      makeProvider({
        id: 'workbuddy',
        label: 'WorkBuddy',
        driver: 'cli_subagent',
        quota_driver: 'oauth_credits',
        category: 'cli',
        thinkingKinds: 'none',
      }),
    ],
    state: {
      version: 1,
      updatedAt: new Date(0).toISOString(),
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: 42.5 },
      workbuddy: {
        enabled: false,
        selectedModel: 'workbuddy-default',
        allowAutoModelSwitch: true,
        autoSwitchScope: 'per_task',
        allowedAutoModels: [],
        maxTurns: 15,
        creditFuseLimit: 0,
        officialCredits: null,
        activeTaskSpentCredits: 0,
        expiringSoon: [],
        quotaSource: 'unconfigured',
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
    visualState: makeVisual('idle'),
    ...overrides,
  };
}

function makeHub(overrides: Record<string, any> = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  const win = dom.window as unknown as Window & typeof globalThis;
  if (!win.matchMedia) {
    win.matchMedia = (() => ({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })) as unknown as typeof win.matchMedia;
  }
  const listeners: Record<string, Array<(...args: any[]) => void>> = {};
  Object.defineProperty(dom.window.document, 'hidden', {
    configurable: true,
    get: () => false,
  });
  const ipc = {
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
      if (overrides[channel] !== undefined) {
        return typeof overrides[channel] === 'function'
          ? overrides[channel](...args)
          : overrides[channel];
      }
      if (channel === 'deepseek:get-stats') return makeStats();
      if (channel === 'hub:get-state') return makeSnapshot();
      return { success: true };
    }),
    on: vi.fn((channel: string, listener: (...args: any[]) => void) => {
      (listeners[channel] ??= []).push(listener);
    }),
    send: vi.fn(),
    removeListener: vi.fn((channel: string, listener: (...args: any[]) => void) => {
      listeners[channel] = (listeners[channel] ?? []).filter((fn) => fn !== listener);
    }),
  };
  const hub = createFloatingHub({
    ipc: ipc as never,
    document: dom.window.document,
    window: win,
  });
  cleanups.push(() => {
    hub.destroy();
    dom.window.close();
  });
  const flush = async (ms = 0): Promise<void> => {
    if (ms > 0) await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 30; i++) await Promise.resolve();
  };
  const tick = async (ms = 1000): Promise<void> => {
    await flush(ms);
  };
  const channelCalls = (channel: string): number =>
    ipc.invoke.mock.calls.filter((call: unknown[]) => call[0] === channel).length;
  return { dom, win, hub, ipc, listeners, flush, tick, channelCalls };
}

describe('HUD 1s live refresh and uninterrupted live animations', () => {
  it('refreshes both hub state and stats every 1s while open with in-flight guards, visibility skip, and cleanup', async () => {
    let holdStats = false;
    let holdState = false;
    const pendingStats: Array<(value: any) => void> = [];
    const pendingState: Array<(value: any) => void> = [];
    const currentStats = makeStats();
    const currentSnap = makeSnapshot();
    const { dom, hub, flush, tick, channelCalls } = makeHub({
      'deepseek:get-stats': () => {
        if (holdStats) return new Promise((resolve) => pendingStats.push(resolve));
        return currentStats;
      },
      'hub:get-state': () => {
        if (holdState) return new Promise((resolve) => pendingState.push(resolve));
        return currentSnap;
      },
    });
    await flush();
    expect(channelCalls('deepseek:get-stats')).toBe(1);
    expect(channelCalls('hub:get-state')).toBe(1);

    // Opening the popover forces an immediate refresh and enters 1s cadence.
    const badge = dom.window.document.getElementById('agy-deepseek-hud') as HTMLElement;
    badge.click();
    await flush();
    expect(channelCalls('deepseek:get-stats')).toBe(2);
    expect(channelCalls('hub:get-state')).toBe(2);

    await tick(1000);
    expect(channelCalls('deepseek:get-stats')).toBe(3);
    expect(channelCalls('hub:get-state')).toBe(3);
    await tick(1000);
    expect(channelCalls('deepseek:get-stats')).toBe(4);
    expect(channelCalls('hub:get-state')).toBe(4);

    // Both channels in-flight: additional ticks must not overlap.
    holdStats = true;
    holdState = true;
    await tick(1000);
    expect(channelCalls('deepseek:get-stats')).toBe(5);
    expect(channelCalls('hub:get-state')).toBe(5);
    await tick(1000);
    await tick(1000);
    expect(channelCalls('deepseek:get-stats')).toBe(5);
    expect(channelCalls('hub:get-state')).toBe(5);

    // Resolving in-flight requests resets the guards for the next tick.
    pendingStats.splice(0).forEach((resolve) => resolve(currentStats));
    pendingState.splice(0).forEach((resolve) => resolve(currentSnap));
    holdStats = false;
    holdState = false;
    await flush();
    await tick(1000);
    expect(channelCalls('deepseek:get-stats')).toBe(6);
    expect(channelCalls('hub:get-state')).toBe(6);

    // Per-channel isolation: a stalled stats request must not block hub state polling.
    holdStats = true;
    await tick(1000);
    expect(channelCalls('deepseek:get-stats')).toBe(7);
    expect(channelCalls('hub:get-state')).toBe(7);
    await tick(1000);
    expect(channelCalls('deepseek:get-stats')).toBe(7);
    expect(channelCalls('hub:get-state')).toBe(8);
    pendingStats.splice(0).forEach((resolve) => resolve(currentStats));
    holdStats = false;
    await flush();

    // Hidden document skips all refresh ticks.
    const doc = dom.window.document;
    Object.defineProperty(doc, 'hidden', { configurable: true, get: () => true });
    const statsBeforeHidden = channelCalls('deepseek:get-stats');
    const stateBeforeHidden = channelCalls('hub:get-state');
    await tick(3000);
    expect(channelCalls('deepseek:get-stats')).toBe(statsBeforeHidden);
    expect(channelCalls('hub:get-state')).toBe(stateBeforeHidden);
    Object.defineProperty(doc, 'hidden', { configurable: true, get: () => false });

    // destroy() clears the live refresh interval.
    hub.destroy();
    const statsAfterDestroy = channelCalls('deepseek:get-stats');
    const stateAfterDestroy = channelCalls('hub:get-state');
    await tick(5000);
    expect(channelCalls('deepseek:get-stats')).toBe(statsAfterDestroy);
    expect(channelCalls('hub:get-state')).toBe(stateAfterDestroy);
  });

  it('polls every 5s with capsule-only updates when closed and forces an immediate refresh on open', async () => {
    let currentSnap = makeSnapshot({ visualState: makeVisual('idle') });
    let currentStats = makeStats();
    const { dom, hub, flush, tick, channelCalls } = makeHub({
      'deepseek:get-stats': () => currentStats,
      'hub:get-state': () => currentSnap,
    });
    await flush();
    expect(channelCalls('deepseek:get-stats')).toBe(1);
    expect(channelCalls('hub:get-state')).toBe(1);
    const doc = dom.window.document;
    const badge = doc.getElementById('agy-deepseek-hud') as HTMLElement;
    const popover = doc.getElementById('agy-deepseek-popover') as HTMLElement;
    const panel = popover.querySelector<HTMLElement>('section.agy-hub-panel')!;
    const htmlBefore = popover.innerHTML;
    const capsule = badge.querySelector<HTMLElement>('.ag-capsule')!;
    expect(capsule.getAttribute('data-state')).toBe('idle');

    currentSnap = makeSnapshot({
      activeSubagents: [
        makeActivity({ id: 'run-1', providerId: 'deepseek', status: 'running', tokensPerSec: 42 }),
      ],
      visualState: makeVisual('running', { activeCount: 1 }),
    });
    currentStats = makeStats();
    (currentStats.balance as { totalBalance: string }).totalBalance = '88.88';

    // Closed popover: no IPC polling and no capsule update before 5s.
    await tick(1000);
    expect(channelCalls('deepseek:get-stats')).toBe(1);
    expect(channelCalls('hub:get-state')).toBe(1);
    expect(capsule.getAttribute('data-state')).toBe('idle');
    await tick(3000);
    expect(channelCalls('deepseek:get-stats')).toBe(1);
    expect(channelCalls('hub:get-state')).toBe(1);

    // 5s closed tick refreshes the capsule only; closed popover DOM stays untouched.
    await tick(1000);
    expect(channelCalls('deepseek:get-stats')).toBe(2);
    expect(channelCalls('hub:get-state')).toBe(2);
    expect(badge.querySelector('.ag-capsule')).toBe(capsule);
    expect(capsule.getAttribute('data-state')).toBe('running');
    expect(popover.innerHTML).toBe(htmlBefore);
    expect(popover.querySelector('section.agy-hub-panel')).toBe(panel);

    // Opening forces an immediate refresh and renders the cached latest state synchronously.
    const beforeOpenStats = channelCalls('deepseek:get-stats');
    const beforeOpenState = channelCalls('hub:get-state');
    badge.click();
    expect(channelCalls('deepseek:get-stats')).toBe(beforeOpenStats + 1);
    expect(channelCalls('hub:get-state')).toBe(beforeOpenState + 1);
    await flush();
    expect(popover.classList.contains('agy-ds-pop-open')).toBe(true);
    expect(panel.textContent).toContain('88.88');

    // While open, live updates poll every 1s.
    currentSnap = makeSnapshot({
      providers: [makeProvider({ id: 'deepseek', label: 'DeepSeek Open', category: 'official' })],
      activeSubagents: [
        makeActivity({ id: 'run-2', providerId: 'deepseek', status: 'running', tokensPerSec: 55 }),
      ],
      visualState: makeVisual('running', { activeCount: 1 }),
    });
    await tick(1000);
    expect(channelCalls('deepseek:get-stats')).toBe(beforeOpenStats + 2);
    expect(channelCalls('hub:get-state')).toBe(beforeOpenState + 2);
    expect(popover.textContent).toContain('DeepSeek Open');
  });

  it('keeps the capsule cooldown state correct on local 1s ticks while the popover is closed', async () => {
    const t0 = Date.now();
    const currentSnap = makeSnapshot({
      activeSubagents: [
        makeActivity({ id: 'run-c', providerId: 'deepseek', status: 'running', tokensPerSec: 10 }),
      ],
      visualState: undefined as unknown as HudVisualTelemetry,
      state: {
        ...makeSnapshot().state,
        cooldowns: { deepseek: { until: new Date(t0 + 3000).toISOString(), reason: '429' } },
      },
    });
    const { dom, flush, tick, hub, channelCalls } = makeHub({
      'deepseek:get-stats': () => makeStats(),
      'hub:get-state': () => currentSnap,
    });
    await flush();
    const doc = dom.window.document;
    const badge = doc.getElementById('agy-deepseek-hud') as HTMLElement;
    const capsule = badge.querySelector<HTMLElement>('.ag-capsule')!;
    expect(capsule.getAttribute('data-state')).toBe('degraded');
    const callsAfterBoot = channelCalls('hub:get-state');
    const statsAfterBoot = channelCalls('deepseek:get-stats');

    // Local 1s cooldown ticks update the capsule without IPC polling while closed.
    await tick(1000);
    expect(channelCalls('hub:get-state')).toBe(callsAfterBoot);
    expect(channelCalls('deepseek:get-stats')).toBe(statsAfterBoot);
    expect(capsule.getAttribute('data-state')).toBe('degraded');
    await tick(1000);
    expect(channelCalls('hub:get-state')).toBe(callsAfterBoot);
    expect(capsule.getAttribute('data-state')).toBe('degraded');
    await tick(1000);
    // Cooldown expired at t0+3000: capsule transitions without waiting for the 5s poll.
    expect(capsule.getAttribute('data-state')).toBe('running');
    expect(channelCalls('hub:get-state')).toBe(callsAfterBoot);
  });

  it('creates and removes the badge from setSnapshot alone when stats are unavailable', async () => {
    const pending = new Promise(() => undefined);
    const { dom, hub, flush } = makeHub({
      'deepseek:get-stats': () => pending,
      'hub:get-state': () => pending,
    });
    await flush();
    expect(hub.badge).toBeNull();
    expect(dom.window.document.getElementById('agy-deepseek-hud')).toBeNull();

    hub.setSnapshot(makeSnapshot({ visualState: makeVisual('running') }));
    expect(hub.badge).not.toBeNull();
    const capsule = hub.badge!.querySelector<HTMLElement>('.ag-capsule')!;
    expect(capsule).toBeTruthy();
    expect(capsule.getAttribute('data-state')).toBe('running');
    expect(hub.popover?.querySelector('.agy-hub-panel')).toBeTruthy();
    expect(hub.popover?.querySelector('.agy-hub-dock')).toBeTruthy();

    hub.setSnapshot(null);
    expect(hub.badge).toBeNull();
    expect(dom.window.document.getElementById('agy-deepseek-popover')).toBeNull();
  });

  it('patches mounted dock, panel, and capsule nodes in place on live 1s updates', async () => {
    let currentStats = makeStats();
    let currentSnap = makeSnapshot({ visualState: makeVisual('idle') });
    const { dom, hub, flush, tick } = makeHub({
      'deepseek:get-stats': () => currentStats,
      'hub:get-state': () => currentSnap,
    });
    await flush();
    const doc = dom.window.document;
    const badge = doc.getElementById('agy-deepseek-hud')!;
    badge.click();
    await flush();

    const popover = doc.getElementById('agy-deepseek-popover')!;
    expect(popover.classList.contains('agy-ds-pop-open')).toBe(true);
    const capsule = badge.querySelector<HTMLElement>('.ag-capsule')!;
    const rainbow = capsule.querySelector('.ag-cap-rainbow');
    const border = capsule.querySelector('.ag-cap-border');
    const label = capsule.querySelector('.ag-cap-label');
    const lanes = capsule.querySelector('.ag-cap-lanes');
    const capBadge = capsule.querySelector('.ag-cap-badge');
    const dock = popover.querySelector<HTMLElement>('.agy-hub-dock')!;
    const keystone = dock.querySelector<HTMLElement>('button.agy-hub-keystone')!;
    const bloom = keystone.querySelector('.orb-glow-bloom');
    const deepseekBtn = dock.querySelector<HTMLElement>('button[data-agy-hub-value="deepseek"]')!;
    const statusDot = deepseekBtn.querySelector('.agy-hub-dock-dot')!;
    const ring = deepseekBtn.querySelector('.agy-hub-dock-ring');
    const panel = popover.querySelector<HTMLElement>('section.agy-hub-panel')!;
    const panelBody = panel.querySelector<HTMLElement>('.agy-hub-panel-body')!;
    const providerName = panel.querySelector<HTMLElement>('.agy-hub-provider-name')!;
    expect(providerName.textContent).toContain('DeepSeek');
    expect(panel.textContent).toContain('42.50');
    expect(statusDot.classList.contains('agy-hub-dock-dot--ok')).toBe(true);

    currentSnap = makeSnapshot({
      providers: [
        makeProvider({ id: 'deepseek', label: 'DeepSeek Live', category: 'official' }),
        makeProvider({
          id: 'workbuddy',
          label: 'WorkBuddy',
          driver: 'cli_subagent',
          quota_driver: 'oauth_credits',
          category: 'cli',
          thinkingKinds: 'none',
        }),
      ],
      activeSubagents: [
        makeActivity({ id: 'run-1', providerId: 'deepseek', status: 'running', tokensPerSec: 55 }),
      ],
      errorAgentCount: 2,
      visualState: makeVisual('parallel', {
        activeCount: 2,
        routingLocked: true,
        hasPendingTodo: true,
      }),
    });
    currentStats = makeStats();
    (currentStats.balance as { totalBalance: string }).totalBalance = '99.90';

    await tick(1000);

    // Capsule and every animation sibling keep node identity.
    expect(badge.querySelector('.ag-capsule')).toBe(capsule);
    expect(capsule.querySelector('.ag-cap-rainbow')).toBe(rainbow);
    expect(capsule.querySelector('.ag-cap-border')).toBe(border);
    expect(capsule.querySelector('.ag-cap-label')).toBe(label);
    expect(capsule.querySelector('.ag-cap-lanes')).toBe(lanes);
    expect(capsule.querySelector('.ag-cap-badge')).toBe(capBadge);
    expect(capsule.getAttribute('data-state')).toBe('parallel');
    expect(capsule.getAttribute('data-concurrency')).toBe('2');
    expect(capsule.getAttribute('data-lock')).toBe('true');
    expect(capsule.getAttribute('data-todo')).toBe('true');
    expect(lanes!.querySelectorAll('i').length).toBe(2);
    expect(capBadge!.textContent).toBe('2');
    expect(label!.textContent).toContain('55 tok/s');

    // Dock nodes stay mounted while attributes/status update live.
    expect(popover.querySelector('.agy-hub-dock')).toBe(dock);
    expect(popover.querySelector('button.agy-hub-keystone')).toBe(keystone);
    expect(keystone.querySelector('.orb-glow-bloom')).toBe(bloom);
    expect(dock.querySelector('button[data-agy-hub-value="deepseek"]')).toBe(deepseekBtn);
    expect(deepseekBtn.querySelector('.agy-hub-dock-ring')).toBe(ring);
    expect(deepseekBtn.getAttribute('aria-label')).toBe('DeepSeek Live');
    expect(deepseekBtn.getAttribute('title')).toBe('DeepSeek Live');
    expect(deepseekBtn.querySelector('.agy-hub-dock-dot')).toBe(statusDot);
    expect(statusDot.classList.contains('agy-hub-dock-dot--running')).toBe(true);
    expect(keystone.getAttribute('data-running')).toBe('true');
    expect(keystone.getAttribute('data-concurrency')).toBe('2');

    // Panel shell/body/header stay mounted; content updates live.
    expect(popover.querySelector('section.agy-hub-panel')).toBe(panel);
    expect(panel.querySelector('.agy-hub-panel-body')).toBe(panelBody);
    expect(panel.querySelector('.agy-hub-provider-name')).toBe(providerName);
    expect(providerName.textContent).toBe('DeepSeek Live');
    expect(panel.textContent).toContain('99.90');

    // Repeated identical polls keep every mounted capsule/dock/panel node in place.
    await tick(1000);
    expect(badge.querySelector('.ag-capsule')).toBe(capsule);
    expect(capsule.querySelector('.ag-cap-rainbow')).toBe(rainbow);
    expect(popover.querySelector('.agy-hub-dock')).toBe(dock);
    expect(popover.querySelector('button.agy-hub-keystone')).toBe(keystone);
    expect(keystone.querySelector('.orb-glow-bloom')).toBe(bloom);
    expect(dock.querySelector('button[data-agy-hub-value="deepseek"]')).toBe(deepseekBtn);
    expect(deepseekBtn.querySelector('.agy-hub-dock-dot')).toBe(statusDot);
    expect(deepseekBtn.querySelector('.agy-hub-dock-ring')).toBe(ring);
    expect(popover.querySelector('section.agy-hub-panel')).toBe(panel);
    expect(panel.querySelector('.agy-hub-panel-body')).toBe(panelBody);
    expect(panel.querySelector('.agy-hub-provider-name')).toBe(providerName);
  });

  it('skips closed-popover DOM rebuilds on background ticks and shows latest state immediately on open', async () => {
    let currentSnap = makeSnapshot({ visualState: makeVisual('idle') });
    let currentStats = makeStats();
    const { dom, flush, tick, hub } = makeHub({
      'deepseek:get-stats': () => currentStats,
      'hub:get-state': () => currentSnap,
    });
    await flush();
    const doc = dom.window.document;
    const badge = doc.getElementById('agy-deepseek-hud')!;
    const popover = doc.getElementById('agy-deepseek-popover')!;
    const panel = popover.querySelector<HTMLElement>('section.agy-hub-panel')!;
    const providerName = panel.querySelector<HTMLElement>('.agy-hub-provider-name')!;
    expect(popover.classList.contains('agy-ds-pop-open')).toBe(false);
    expect(providerName.textContent).toBe('DeepSeek');
    const htmlBefore = popover.innerHTML;

    currentSnap = makeSnapshot({
      providers: [
        makeProvider({ id: 'deepseek', label: 'DeepSeek Latest', category: 'official' }),
        makeProvider({
          id: 'workbuddy',
          label: 'WorkBuddy',
          driver: 'cli_subagent',
          quota_driver: 'oauth_credits',
          category: 'cli',
          thinkingKinds: 'none',
        }),
      ],
      activeSubagents: [
        makeActivity({ id: 'run-1', providerId: 'deepseek', status: 'running', tokensPerSec: 40 }),
      ],
      visualState: makeVisual('running'),
    });
    currentStats = makeStats();
    (currentStats.balance as { totalBalance: string }).totalBalance = '77.77';

    await tick(5000);
    // Closed popover DOM untouched by background refresh.
    expect(popover.innerHTML).toBe(htmlBefore);
    expect(popover.querySelector('section.agy-hub-panel')).toBe(panel);
    expect(providerName.textContent).toBe('DeepSeek');
    // Capsule still refreshes live.
    const capsule = badge.querySelector<HTMLElement>('.ag-capsule')!;
    expect(capsule.getAttribute('data-state')).toBe('running');

    // Click-open applies the latest snapshot synchronously.
    badge.click();
    expect(popover.classList.contains('agy-ds-pop-open')).toBe(true);
    expect(popover.querySelector('section.agy-hub-panel')).toBe(panel);
    expect(providerName.textContent).toBe('DeepSeek Latest');
    expect(panel.textContent).toContain('77.77');
    expect(
      popover.querySelector('.agy-hub-dock button[data-agy-hub-value="deepseek"]')!.getAttribute('aria-label'),
    ).toBe('DeepSeek Latest');
  });

  it('preserves open priority modal, add-provider form, details, focus, and typed input across live ticks', async () => {
    let currentSnap = makeSnapshot({ visualState: makeVisual('idle') });
    const { dom, hub, flush, tick } = makeHub({
      'hub:get-state': () => currentSnap,
      'deepseek:get-subagent-config': () => ({
        success: true,
        models: [{ name: 'm1', displayName: 'Model One' }],
      }),
    });
    await flush();
    const doc = dom.window.document;
    hub.badge!.click();
    await flush();
    const popover = doc.getElementById('agy-deepseek-popover')!;

    popover.querySelector<HTMLElement>('button.agy-hub-keystone')!.click();
    await flush();
    popover.querySelector<HTMLElement>('[data-agy-hub-control="toggle-add-provider"]')!.click();
    popover.querySelector<HTMLElement>('[data-agy-hub-control="open-priority-modal"]')!.click();

    const details = popover.querySelector<HTMLDetailsElement>('details.agy-hub-accordion')!;
    expect(details).toBeTruthy();
    details.open = true;
    const form = popover.querySelector<HTMLElement>('.agy-hub-add-provider')!;
    expect(form).toBeTruthy();
    const modal = popover.querySelector<HTMLElement>('.agy-hub-priority-modal')!;
    expect(modal).toBeTruthy();
    const nameInput = popover.querySelector<HTMLInputElement>('[data-agy-hub-input="add-provider-name"]')!;
    expect(nameInput).toBeTruthy();
    nameInput.focus();
    nameInput.value = 'My Typed Provider';
    expect(doc.activeElement).toBe(nameInput);

    currentSnap = makeSnapshot({
      providers: [
        makeProvider({ id: 'deepseek', label: 'DeepSeek Live', category: 'official' }),
        makeProvider({
          id: 'workbuddy',
          label: 'WorkBuddy Live',
          driver: 'cli_subagent',
          quota_driver: 'oauth_credits',
          category: 'cli',
          thinkingKinds: 'none',
        }),
      ],
      activeSubagents: [
        makeActivity({ id: 'run-1', providerId: 'deepseek', status: 'running', tokensPerSec: 12 }),
      ],
      visualState: makeVisual('parallel', { activeCount: 2 }),
    });

    await tick(1000);

    expect(popover.querySelector('.agy-hub-priority-modal')).toBe(modal);
    expect(popover.querySelector('.agy-hub-add-provider')).toBe(form);
    expect(popover.querySelector('[data-agy-hub-input="add-provider-name"]')).toBe(nameInput);
    expect(nameInput.isConnected).toBe(true);
    expect(doc.activeElement).toBe(nameInput);
    expect(nameInput.value).toBe('My Typed Provider');
    expect(popover.querySelector('details.agy-hub-accordion')).toBe(details);
    expect(details.open).toBe(true);
    // Surrounding panel content still updates live.
    expect(popover.querySelector('.agy-hub-prov-list')!.textContent).toContain('DeepSeek Live');
  });

  it('preserves capsule sibling DOM across visual states and triggers state/settled animation attributes only on real changes', async () => {
    const { dom, win, hub, flush } = makeHub();
    await flush();
    const doc = dom.window.document;
    const badge = doc.getElementById('agy-deepseek-hud')!;
    const capsule = badge.querySelector<HTMLElement>('.ag-capsule')!;
    const rainbow = capsule.querySelector('.ag-cap-rainbow');
    const border = capsule.querySelector('.ag-cap-border');
    const label = capsule.querySelector('.ag-cap-label');
    const lanes = capsule.querySelector<HTMLElement>('.ag-cap-lanes')!;
    const capBadge = capsule.querySelector('.ag-cap-badge');
    expect(capsule.getAttribute('data-state')).toBe('idle');

    const sequence: Array<{
      phase: CapsuleVisualPhase;
      activeCount?: number;
      extra?: Partial<HudVisualTelemetry>;
    }> = [
      { phase: 'running', activeCount: 1 },
      { phase: 'parallel', activeCount: 3 },
      { phase: 'waiting', activeCount: 1 },
      { phase: 'degraded', activeCount: 1 },
      { phase: 'anomaly_high', extra: { anomalyLevel: 4, anomalyCount: 2 } },
      { phase: 'anomaly_low', extra: { anomalyLevel: 1, anomalyCount: 1 } },
    ];
    for (const step of sequence) {
      const visual = makeVisual(step.phase, {
        ...(step.activeCount !== undefined ? { activeCount: step.activeCount } : {}),
        ...step.extra,
      });
      hub.setSnapshot(makeSnapshot({ visualState: visual }));
      expect(badge.querySelector('.ag-capsule')).toBe(capsule);
      expect(capsule.querySelector('.ag-cap-rainbow')).toBe(rainbow);
      expect(capsule.querySelector('.ag-cap-border')).toBe(border);
      expect(capsule.querySelector('.ag-cap-label')).toBe(label);
      expect(capsule.querySelector('.ag-cap-lanes')).toBe(lanes);
      expect(capsule.querySelector('.ag-cap-badge')).toBe(capBadge);
      expect(capsule.getAttribute('data-state')).toBe(step.phase);
      const shouldAlert = step.phase === 'anomaly_high' || step.phase === 'anomaly_low';
      expect(capsule.classList.contains('agy-hub-alert-red')).toBe(shouldAlert);
      if (step.phase === 'parallel') {
        expect(capsule.getAttribute('data-concurrency')).toBe('3');
        expect(lanes.querySelectorAll('i').length).toBe(3);
      }
    }

    const records: MutationRecord[] = [];
    const observer = new win.MutationObserver((list) => {
      records.push(...list);
    });
    observer.observe(capsule, {
      attributes: true,
      attributeFilter: ['data-state', 'data-settled-seq'],
    });

    // State change writes data-state and updates live capsule attrs.
    hub.setSnapshot(
      makeSnapshot({
        visualState: makeVisual('parallel', {
          activeCount: 2,
          routingLocked: true,
          hasPendingTodo: true,
        }),
      }),
    );
    await flush();
    expect(capsule.getAttribute('data-state')).toBe('parallel');
    expect(capsule.getAttribute('data-concurrency')).toBe('2');
    expect(capsule.getAttribute('data-lock')).toBe('true');
    expect(capsule.getAttribute('data-todo')).toBe('true');
    expect(lanes.querySelectorAll('i').length).toBe(2);
    expect(records.some((r) => r.attributeName === 'data-state')).toBe(true);

    // Identical poll produces zero animation-attribute mutations.
    records.length = 0;
    hub.setSnapshot(
      makeSnapshot({
        visualState: makeVisual('parallel', {
          activeCount: 2,
          routingLocked: true,
          hasPendingTodo: true,
        }),
      }),
    );
    await flush();
    expect(records.length).toBe(0);
    expect(badge.querySelector('.ag-capsule')).toBe(capsule);

    // Entering settled triggers state + settled-seq attributes.
    records.length = 0;
    hub.setSnapshot(makeSnapshot({ visualState: makeVisual('settled', { settledSeq: 5 }) }));
    await flush();
    expect(badge.querySelector('.ag-capsule')).toBe(capsule);
    expect(capsule.getAttribute('data-state')).toBe('settled');
    expect(capsule.getAttribute('data-settled-seq')).toBe('5');
    expect(records.some((r) => r.attributeName === 'data-settled-seq')).toBe(true);
    expect(records.some((r) => r.attributeName === 'data-state')).toBe(true);

    // Identical settled poll emits zero mutations.
    records.length = 0;
    hub.setSnapshot(makeSnapshot({ visualState: makeVisual('settled', { settledSeq: 5 }) }));
    await flush();
    expect(records.length).toBe(0);
    expect(badge.querySelector('.ag-capsule')).toBe(capsule);

    // Advancing settledSeq while still settled re-triggers data-state and updates seq.
    records.length = 0;
    hub.setSnapshot(makeSnapshot({ visualState: makeVisual('settled', { settledSeq: 6 }) }));
    await flush();
    expect(badge.querySelector('.ag-capsule')).toBe(capsule);
    expect(capsule.getAttribute('data-settled-seq')).toBe('6');
    expect(records.some((r) => r.attributeName === 'data-settled-seq')).toBe(true);
    expect(records.filter((r) => r.attributeName === 'data-state').length).toBeGreaterThan(0);

    // Returning to idle clears settled-seq without remounting.
    hub.setSnapshot(makeSnapshot({ visualState: makeVisual('idle') }));
    await flush();
    expect(badge.querySelector('.ag-capsule')).toBe(capsule);
    expect(capsule.getAttribute('data-state')).toBe('idle');
    expect(capsule.hasAttribute('data-settled-seq')).toBe(false);

    observer.disconnect();
  });

  it('skips render when snapshot and stats are unchanged', async () => {
    const stats = makeStats();
    const snap = makeSnapshot();
    const { hub, flush, tick } = makeHub({
      'hub:get-state': () => snap,
      'deepseek:get-stats': () => stats,
    });
    await flush();
    hub.badge!.click();
    await flush();
    const before = { ...hub.diagnostics };

    await tick(1000);
    expect(hub.diagnostics.renderBadgeCalls).toBe(before.renderBadgeCalls);
    expect(hub.diagnostics.renderPopoverCalls).toBe(before.renderPopoverCalls);
    expect(hub.diagnostics.positionBadgeCalls).toBe(before.positionBadgeCalls);

    // Identical direct snapshot push also skips redundant DOM work.
    hub.setSnapshot(makeSnapshot());
    expect(hub.diagnostics.renderBadgeCalls).toBe(before.renderBadgeCalls);
    expect(hub.diagnostics.renderPopoverCalls).toBe(before.renderPopoverCalls);
  });

  it('re-renders time-dependent task ages even when the snapshot hash is unchanged', async () => {
    const startedAt = Date.now() - 5000;
    const snap = makeSnapshot({
      activeSubagents: [
        makeActivity({ id: 'run-age', providerId: 'deepseek', status: 'running', startedAt, tokensPerSec: 20 }),
      ],
      visualState: makeVisual('running', { activeCount: 1 }),
    });
    const { dom, hub, flush, tick } = makeHub({
      'hub:get-state': () => snap,
      'deepseek:get-stats': () => makeStats(),
    });
    await flush();
    hub.badge!.click();
    await flush();
    const popover = dom.window.document.getElementById('agy-deepseek-popover')!;
    expect(popover.textContent).toMatch(/5s/);
    const before = { ...hub.diagnostics };
    await tick(1000);
    expect(hub.diagnostics.renderPopoverCalls).toBeGreaterThan(before.renderPopoverCalls);
    expect(popover.textContent).toMatch(/6s/);
  });

  it('avoids duplicate deepseek:get-stats while snapshot.deepseekStats is fresh', async () => {
    let includeStats = true;
    const { dom, flush, tick, channelCalls } = makeHub({
      'hub:get-state': () => {
        const snap = makeSnapshot();
        if (includeStats) snap.deepseekStats = makeStats();
        return snap;
      },
      'deepseek:get-stats': () => makeStats(),
    });
    await flush();
    expect(channelCalls('deepseek:get-stats')).toBe(1);
    expect(channelCalls('hub:get-state')).toBe(1);

    const badge = dom.window.document.getElementById('agy-deepseek-hud') as HTMLElement;
    badge.click();
    await flush();
    // Opening forces an immediate snapshot pull but skips the duplicate stats request.
    expect(channelCalls('hub:get-state')).toBe(2);
    expect(channelCalls('deepseek:get-stats')).toBe(1);

    await tick(1000);
    expect(channelCalls('hub:get-state')).toBe(3);
    expect(channelCalls('deepseek:get-stats')).toBe(1);

    // Once snapshots stop carrying deepseekStats, background stats polling resumes.
    includeStats = false;
    await tick(1000);
    expect(channelCalls('hub:get-state')).toBe(4);
    await tick(1000);
    expect(channelCalls('deepseek:get-stats')).toBe(2);
  });

  it('ignores HUD-originating DOM mutations in the body observer while still reacting to external mutations', async () => {
    const { dom, hub, flush, tick } = makeHub();
    await flush();
    const doc = dom.window.document;
    const before = hub.diagnostics.positionBadgeCalls;

    hub.badge!.appendChild(doc.createElement('span'));
    hub.popover!.appendChild(doc.createElement('span'));
    doc.getElementById('agy-hub-analytics-popover')!.appendChild(doc.createElement('span'));
    await flush();
    await tick(20);
    expect(hub.diagnostics.positionBadgeCalls).toBe(before);

    doc.body.appendChild(doc.createElement('div'));
    await flush();
    await tick(20);
    expect(hub.diagnostics.positionBadgeCalls).toBe(before + 1);
  });

  it('gates closed popover paint and idle infinite animations in CSS', async () => {
    const { HUD_BASE_CSS } = await import('../hud/stylesBase');
    expect(HUD_BASE_CSS).toContain('#agy-deepseek-popover:not(.agy-ds-pop-open){display:none;}');
    expect(HUD_BASE_CSS).toContain('#agy-hub-analytics-popover:not(.agy-ds-pop-open){display:none;}');
    expect(HUD_BASE_CSS).toContain('.ag-cap-rainbow::before{animation:none;}');
    expect(HUD_BASE_CSS).toContain(
      '.ag-capsule[data-state="running"] .ag-cap-rainbow::before,.ag-capsule[data-state="parallel"] .ag-cap-rainbow::before{animation:ag-cap-rainbow-spin 3s linear infinite;}',
    );
    expect(HUD_BASE_CSS).toContain('.ag-cap-lanes i{animation:none;}');
    expect(HUD_BASE_CSS).toContain(
      '.ag-capsule[data-state="parallel"] .ag-cap-lanes i{animation:ag-cap-lane-pulse 1.6s ease-in-out infinite;}',
    );
    expect(HUD_BASE_CSS).toContain('.orb-glow-spotlight,.orb-glow-rainbow{animation:none;}');
    expect(HUD_BASE_CSS).toContain(
      '.agy-hub-keystone[data-running="true"] .orb-glow-spotlight{animation:orb-spin-cw 2s linear infinite;}',
    );
    expect(HUD_BASE_CSS).toContain(
      '.agy-hub-keystone[data-running="true"] .orb-glow-rainbow{animation:orb-spin-ccw 4s linear infinite;}',
    );
    expect(HUD_BASE_CSS).toContain(
      '.agy-hub-keystone .hub-dots .hub-dot{animation:none;}',
    );
    expect(HUD_BASE_CSS).toContain(
      '.agy-hub-keystone[data-running="true"] .hub-dots .hub-dot{animation:agy-hub-dot-pulse 1.6s ease-in-out infinite;}',
    );
  });
});
