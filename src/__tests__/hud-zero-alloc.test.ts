import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import { createFloatingHub, type FloatingHub } from '../hud/floatingHub';
import type {
  CapsuleVisualPhase,
  HudVisualTelemetry,
  HubLiveDelta,
  HubPublicSnapshot,
  Stats,
  SubagentActivity,
  VisibleProviderSummary,
} from '../hud/types';

interface Harness {
  dom: JSDOM;
  win: Window & typeof globalThis & Record<string, unknown>;
  doc: Document;
  hub: FloatingHub;
  clock: { now: number };
  rafPending: Map<number, FrameRequestCallback>;
  rafCalls: () => number;
  cancelCalls: () => number;
  stepFrame: (ts: number) => number;
  emitDelta: (delta: HubLiveDelta) => void;
  bridge: {
    subscriptions: number;
    unsubscribed: number;
    listener: ((delta: HubLiveDelta) => void) | null;
  };
  mqHandlers: Set<() => void>;
  destroy: () => void;
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try {
      fn();
    } catch {
      /* ignore cleanup */
    }
  }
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

function makeStats(balance = '42.50'): Stats {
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
      totalBalance: balance,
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

function makeSnapshot(overrides: Record<string, unknown> = {}): HubPublicSnapshot {
  const balance = overrides.__balance as string | undefined;
  const snap: Record<string, unknown> = {
    version: 1,
    revision: 1,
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
    deepseekStats: makeStats(balance ?? '42.50'),
    providerStats: {
      deepseek: {
        runTokens: 1500,
        todayTokens: 12000,
        tokensPerSec: 0,
        cacheHitRate: 0.5,
        activeCount: 0,
      },
    },
    windowStats: {
      overall: { today: { tokens: 12000, spendLabel: '¥1.00' } },
      byProvider: { deepseek: { today: { tokens: 12000, spendLabel: '¥1.00' } } },
    },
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
      disabledProviders: [],
    },
    activeSubagents: [],
    errorAgentCount: 0,
    visualState: makeVisual('idle'),
    ...overrides,
  };
  delete snap.__balance;
  return snap as unknown as HubPublicSnapshot;
}

function setup(): Harness {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const win = dom.window as unknown as Window & typeof globalThis & Record<string, unknown>;
  const doc = dom.window.document;
  Object.defineProperty(doc, 'hidden', { configurable: true, get: () => false });
  const pending = new Map<number, FrameRequestCallback>();
  let nextRafId = 1;
  let rafCalls = 0;
  let cancelCalls = 0;
  const clock = { now: 1_000_000 };
  win.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    rafCalls++;
    const id = nextRafId++;
    pending.set(id, cb);
    return id;
  }) as unknown as typeof win.requestAnimationFrame;
  win.cancelAnimationFrame = ((id: number) => {
    cancelCalls++;
    pending.delete(id);
  }) as unknown as typeof win.cancelAnimationFrame;

  const mqHandlers = new Set<() => void>();
  win.matchMedia = vi.fn(() => ({
    matches: false,
    addEventListener: (_type: string, handler: () => void) => {
      mqHandlers.add(handler);
    },
    removeEventListener: (_type: string, handler: () => void) => {
      mqHandlers.delete(handler);
    },
  })) as unknown as typeof win.matchMedia;

  const bridge: Harness['bridge'] = { subscriptions: 0, unsubscribed: 0, listener: null };
  (win as any).__agyHubPreload = {
    onHubLiveDelta: (fn: (delta: HubLiveDelta) => void) => {
      bridge.subscriptions++;
      bridge.listener = fn;
      return () => {
        bridge.unsubscribed++;
      };
    },
  };

  const ipc = {
    invoke: vi.fn(() => new Promise(() => undefined)),
    on: vi.fn(() => undefined),
    send: vi.fn(),
    removeListener: vi.fn(),
  };

  const hub = createFloatingHub({
    ipc: ipc as never,
    document: doc,
    window: win,
    now: () => clock.now,
  });

  const stepFrame = (ts: number): number => {
    clock.now = ts;
    const entries = Array.from(pending.entries());
    pending.clear();
    for (const [, cb] of entries) cb(ts);
    return entries.length;
  };

  const destroy = () => {
    try {
      hub.destroy();
    } catch {
      /* ignore */
    }
    try {
      dom.window.close();
    } catch {
      /* ignore */
    }
  };
  cleanups.push(destroy);

  return {
    dom,
    win,
    doc,
    hub,
    clock,
    rafPending: pending,
    rafCalls: () => rafCalls,
    cancelCalls: () => cancelCalls,
    stepFrame,
    emitDelta: (delta) => bridge.listener?.(delta),
    bridge,
    mqHandlers,
    destroy,
  };
}

describe('HUD zero-allocation leaves, deltas, dirty-slice rendering and liveMotion lifecycle', () => {
  it('patches capsule and popover leaves in place without rebuilding label or panel HTML', async () => {
    const h = setup();
    h.hub.setSnapshot(
      makeSnapshot({
        revision: 1,
        visualState: makeVisual('running', { activeCount: 1 }),
        activeSubagents: [makeActivity({ id: 'run-1', status: 'running', tokensPerSec: 10 })],
        providerStats: {
          deepseek: {
            runTokens: 1500,
            todayTokens: 12000,
            tokensPerSec: 10,
            cacheHitRate: 0.5,
            activeCount: 1,
          },
        },
      }),
    );
    await Promise.resolve();
    const badge = h.hub.badge!;
    const popover = h.hub.popover!;
    badge.click();
    const panel = popover.querySelector<HTMLElement>('section.agy-hub-panel')!;
    const capsule = badge.querySelector<HTMLElement>('.ag-capsule')!;
    const label = capsule.querySelector<HTMLElement>('.ag-cap-label')!;
    const rateEl = capsule.querySelector<HTMLElement>('.agy-hub-rate')!;
    const hero = popover.querySelector<HTMLElement>('.agy-hub-hero-value')!;
    const headRate = popover.querySelector<HTMLElement>('.agy-hub-head-rate')!;
    expect(label).toBeTruthy();
    expect(rateEl).toBeTruthy();
    expect(hero.textContent).toBe('¥42.50');
    expect(headRate.textContent).toBe('10 tok/s');
    const buildsBefore = h.hub.diagnostics.popoverHtmlBuilds;
    const leafWritesBefore = h.hub.diagnostics.leafWrites;

    const mo = new h.win.MutationObserver(() => undefined);
    mo.observe(label, { childList: true, subtree: true, characterData: true });
    const labelChildrenBefore = Array.from(label.children);

    h.hub.setSnapshot(
      makeSnapshot({
        __balance: '88.88',
        revision: 2,
        visualState: makeVisual('running', { activeCount: 1 }),
        activeSubagents: [makeActivity({ id: 'run-1', status: 'running', tokensPerSec: 55 })],
        providerStats: {
          deepseek: {
            runTokens: 1500,
            todayTokens: 12000,
            tokensPerSec: 55,
            cacheHitRate: 0.5,
            activeCount: 1,
          },
        },
      }),
    );
    const records = mo.takeRecords();
    mo.disconnect();
    // Any mutation is limited to leaf text replacement; the label root itself
    // is never replaced or innerHTML-rebuilt.
    expect(records.every((r) => r.target !== label)).toBe(true);
    expect(label.children).toHaveLength(labelChildrenBefore.length);
    for (let i = 0; i < labelChildrenBefore.length; i++) {
      expect(label.children[i]).toBe(labelChildrenBefore[i]);
    }
    expect(capsule).toBe(badge.querySelector('.ag-capsule'));
    expect(label).toBe(capsule.querySelector('.ag-cap-label'));
    expect(rateEl).toBe(capsule.querySelector('.agy-hub-rate'));
    expect(label.textContent).not.toContain('55.0/s');
    expect(label.textContent).toContain('55 tok/s');
    expect(label.textContent).toContain('Day 12k');
    expect(rateEl.textContent).toBe('55 tok/s');
    expect(panel).toBe(popover.querySelector('section.agy-hub-panel'));
    expect(hero).toBe(popover.querySelector('.agy-hub-hero-value'));
    expect(headRate).toBe(popover.querySelector('.agy-hub-head-rate'));
    expect(hero.textContent).toBe('¥88.88');
    expect(headRate.textContent).toBe('55 tok/s');
    expect(h.hub.diagnostics.popoverHtmlBuilds).toBe(buildsBefore);
    expect(h.hub.diagnostics.leafWrites).toBeGreaterThan(leafWritesBefore);
  });

  it('applies live deltas through __agyHubPreload.onHubLiveDelta, wakes liveMotion, and drops stale frames', async () => {
    const h = setup();
    h.hub.setSnapshot(
      makeSnapshot({
        revision: 5,
        visualState: makeVisual('idle'),
        activeSubagents: [makeActivity({ id: 'run-1', status: 'running', tokensPerSec: 10 })],
      }),
    );
    await Promise.resolve();
    expect(h.bridge.subscriptions).toBe(1);
    const badge = h.hub.badge!;
    const popover = h.hub.popover!;
    badge.click();
    const panel = popover.querySelector<HTMLElement>('section.agy-hub-panel')!;
    const hero = popover.querySelector<HTMLElement>('.agy-hub-hero-value')!;
    const headRate = popover.querySelector<HTMLElement>('.agy-hub-head-rate')!;
    const capsule = badge.querySelector<HTMLElement>('.ag-capsule')!;
    const buildsBefore = h.hub.diagnostics.popoverHtmlBuilds;
    const renderBadgeBefore = h.hub.diagnostics.renderBadgeCalls;
    const renderPopoverBefore = h.hub.diagnostics.renderPopoverCalls;
    const liveDeltaBefore = h.hub.diagnostics.liveDeltaApplied;

    expect(badge.getAttribute('data-live-motion')).toBe('paused');
    expect(h.rafPending.size).toBe(0);

    h.emitDelta({
      version: 1,
      revision: 10,
      snapshotRevision: 5,
      visualState: makeVisual('running', { activeCount: 1 }),
      providerStats: {
        deepseek: {
          runTokens: 1500,
          todayTokens: 12000,
          tokensPerSec: 77,
          cacheHitRate: 0.5,
          activeCount: 1,
        },
      },
      tokenCounters: { balanceCny: 88.88, todayTokens: 12000 },
    });
    expect(h.hub.diagnostics.liveDeltaApplied).toBe(liveDeltaBefore + 1);
    expect(h.hub.diagnostics.renderBadgeCalls).toBe(renderBadgeBefore);
    expect(h.hub.diagnostics.renderPopoverCalls).toBe(renderPopoverBefore);
    expect(h.hub.diagnostics.popoverHtmlBuilds).toBe(buildsBefore);
    expect(panel).toBe(popover.querySelector('section.agy-hub-panel'));
    expect(hero).toBe(popover.querySelector('.agy-hub-hero-value'));
    expect(headRate).toBe(popover.querySelector('.agy-hub-head-rate'));
    expect(hero.textContent).toBe('¥88.88');
    expect(headRate.textContent).toBe('77 tok/s');
    expect(capsule).toBe(badge.querySelector('.ag-capsule'));
    expect(capsule.getAttribute('data-state')).toBe('running');
    expect(badge.getAttribute('data-live-motion')).toBe('active');
    expect(popover.querySelector('.agy-hub-dock')?.getAttribute('data-live-motion')).toBe('active');
    expect(popover.querySelector('button.agy-hub-keystone')?.getAttribute('data-live-motion')).toBe(
      'active',
    );
    expect(h.hub.diagnostics.animationPausedReason).toBe('none');
    expect(h.rafPending.size).toBe(1);
    expect(h.stepFrame(h.clock.now + 16)).toBe(1);
    expect(h.hub.diagnostics.animationFrames).toBeGreaterThan(0);

    // Duplicate revision, older revision, and stale snapshotRevision are dropped.
    const beforeStale = h.hub.diagnostics.liveDeltaApplied;
    h.emitDelta({ version: 1, revision: 10, snapshotRevision: 5, tokenCounters: { balanceCny: 1 } });
    h.emitDelta({ version: 1, revision: 9, snapshotRevision: 5, tokenCounters: { balanceCny: 1 } });
    h.emitDelta({ version: 1, revision: 11, snapshotRevision: 4, tokenCounters: { balanceCny: 1 } });
    expect(h.hub.diagnostics.liveDeltaApplied).toBe(beforeStale);
    expect(hero.textContent).toBe('¥88.88');
  });

  it('keeps a closed popover free of panel HTML builds until opened, and full snapshots supersede deltas', async () => {
    const h = setup();
    h.hub.setSnapshot(makeSnapshot({ revision: 1, visualState: makeVisual('idle') }));
    await Promise.resolve();
    const badge = h.hub.badge!;
    const popover = h.hub.popover!;
    const panel = popover.querySelector<HTMLElement>('section.agy-hub-panel')!;
    const buildsAfterMount = h.hub.diagnostics.popoverHtmlBuilds;
    expect(buildsAfterMount).toBe(1);

    // Closed delta: capsule animates, popover panel HTML is not rebuilt.
    h.emitDelta({
      version: 1,
      revision: 4,
      snapshotRevision: 1,
      visualState: makeVisual('running', { activeCount: 1 }),
      tokenCounters: { balanceCny: 77.77 },
    });
    expect(h.hub.diagnostics.liveDeltaApplied).toBe(1);
    expect(h.hub.diagnostics.popoverHtmlBuilds).toBe(buildsAfterMount);
    expect(panel).toBe(popover.querySelector('section.agy-hub-panel'));
    expect(h.rafPending.size).toBe(1);

    // Closed structural delta also defers HTML build until open.
    h.emitDelta({
      version: 1,
      revision: 5,
      snapshotRevision: 1,
      activeSubagents: [makeActivity({ id: 'run-2', status: 'running', tokensPerSec: 40 })],
      providerStats: {
        deepseek: {
          runTokens: 1500,
          todayTokens: 12000,
          tokensPerSec: 40,
          cacheHitRate: 0.5,
          activeCount: 1,
        },
      },
    });
    expect(h.hub.diagnostics.popoverHtmlBuilds).toBe(buildsAfterMount);

    badge.click();
    expect(h.hub.diagnostics.popoverHtmlBuilds).toBe(buildsAfterMount + 1);
    expect(panel).toBe(popover.querySelector('section.agy-hub-panel'));
    expect(popover.textContent).toContain('77.77');
    expect(popover.querySelector('.agy-hub-head-rate')?.textContent).toBe('40 tok/s');
    expect(popover.querySelector('button.agy-hub-keystone')?.getAttribute('data-running')).toBe(
      'true',
    );

    // Full snapshot supersedes live deltas; stale delta based on older snapshot is dropped.
    h.hub.setSnapshot(
      makeSnapshot({
        __balance: '99.99',
        revision: 6,
        visualState: makeVisual('running', { activeCount: 1 }),
      }),
    );
    const afterFull = h.hub.diagnostics.liveDeltaApplied;
    const hero = popover.querySelector<HTMLElement>('.agy-hub-hero-value')!;
    expect(hero.textContent).toBe('¥99.99');
    h.emitDelta({
      version: 1,
      revision: 6,
      snapshotRevision: 5,
      tokenCounters: { balanceCny: 11.11 },
    });
    expect(h.hub.diagnostics.liveDeltaApplied).toBe(afterFull);
    expect(hero.textContent).toBe('¥99.99');
  });

  it('morphs structural changes in place while preserving panel identity, focus and typed input', async () => {
    const h = setup();
    h.hub.setSnapshot(makeSnapshot({ revision: 1, visualState: makeVisual('idle') }));
    await Promise.resolve();
    const badge = h.hub.badge!;
    const popover = h.hub.popover!;
    badge.click();
    const panel = popover.querySelector<HTMLElement>('section.agy-hub-panel')!;
    const input = popover.querySelector<HTMLInputElement>(
      '[data-agy-hub-input="provider-api-key"]',
    )!;
    input.focus();
    input.value = 'draft-value';
    expect(h.doc.activeElement).toBe(input);
    const buildsBefore = h.hub.diagnostics.popoverHtmlBuilds;

    h.emitDelta({
      version: 1,
      revision: 8,
      snapshotRevision: 1,
      visualState: makeVisual('running', { activeCount: 1 }),
      activeSubagents: [makeActivity({ id: 'run-new', status: 'running', tokensPerSec: 42 })],
      providerStats: {
        deepseek: {
          runTokens: 1500,
          todayTokens: 12000,
          tokensPerSec: 42,
          cacheHitRate: 0.5,
          activeCount: 1,
        },
      },
    });
    expect(h.hub.diagnostics.popoverHtmlBuilds).toBe(buildsBefore + 1);
    expect(panel).toBe(popover.querySelector('section.agy-hub-panel'));
    expect(input).toBe(
      popover.querySelector('[data-agy-hub-input="provider-api-key"]'),
    );
    expect(input.value).toBe('draft-value');
    expect(h.doc.activeElement).toBe(input);
  });

  it('cleans up delta subscription and liveMotion driver on remove/remount/destroy without duplicate drivers', async () => {
    const h = setup();
    h.hub.setSnapshot(
      makeSnapshot({
        deepseekStats: null,
        revision: 1,
        visualState: makeVisual('running', { activeCount: 1 }),
        activeSubagents: [makeActivity({ id: 'run-1', status: 'running', tokensPerSec: 25 })],
      }),
    );
    await Promise.resolve();
    expect(h.bridge.subscriptions).toBe(1);
    expect(h.rafPending.size).toBe(1);
    expect(h.hub.diagnostics.animationPausedReason).toBe('none');

    // Removing the badge disposes the driver sub and cancels the pending frame.
    h.hub.setSnapshot(null);
    expect(h.hub.badge).toBeNull();
    expect(h.bridge.unsubscribed).toBe(1);
    expect(h.rafPending.size).toBe(0);
    expect(h.hub.diagnostics.animationPausedReason).toBe('destroyed');

    // Remount creates exactly one fresh subscription/driver.
    h.hub.setSnapshot(
      makeSnapshot({
        deepseekStats: null,
        revision: 2,
        visualState: makeVisual('running', { activeCount: 1 }),
        activeSubagents: [makeActivity({ id: 'run-1', status: 'running', tokensPerSec: 30 })],
      }),
    );
    await Promise.resolve();
    expect(h.bridge.subscriptions).toBe(2);
    expect(h.rafCalls()).toBeGreaterThanOrEqual(2);
    h.hub.setSnapshot(
      makeSnapshot({
        deepseekStats: null,
        revision: 3,
        visualState: makeVisual('running', { activeCount: 1 }),
      }),
    );
    expect(h.bridge.subscriptions).toBe(2);

    // destroy() is idempotent and removes remaining subscriptions/listeners.
    const handlersBeforeDestroy = h.mqHandlers.size;
    expect(handlersBeforeDestroy).toBeGreaterThan(0);
    h.destroy();
    expect(h.bridge.unsubscribed).toBe(2);
    expect(h.rafPending.size).toBe(0);
    expect(h.mqHandlers.size).toBe(0);
    expect(h.hub.diagnostics.animationPausedReason).toBe('destroyed');
    expect(() => h.hub.destroy()).not.toThrow();
    expect(h.bridge.unsubscribed).toBe(2);
  });
});
