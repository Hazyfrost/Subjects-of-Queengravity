/**
 * v28 core P0 regression suite — T1 renderKey/revision, T2 push-first refresh +
 * throttled/revisioned hub broadcast + focus/visibility-aware desktop push,
 * T3 event-driven positioning (ResizeObserver, no rAF), T4 cached theme
 * sampling, T5 no global HUD body observer in modern mode, T6 lifecycle cleanup.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';

import type {
  CapsuleVisualPhase,
  HudVisualTelemetry,
  HubPublicSnapshot,
  Stats,
  SubagentActivity,
  VisibleProviderSummary,
} from '../hud/types';
import { createFloatingHub } from '../hud/floatingHub';
import { HubStateStore } from '../hub/stateStore';
import { createHubRuntime, type HubRuntime } from '../hub/index';

const BASE = 1_700_000_000_000;
type RevSnapshot = HubPublicSnapshot & { revision?: number };

const cleanups: Array<() => void> = [];
const tempDirs: string[] = [];
const activeRuntimes: HubRuntime[] = [];

afterEach(async () => {
  while (cleanups.length) {
    try {
      cleanups.pop()!();
    } catch {
      /* ignore cleanup failures */
    }
  }
  while (activeRuntimes.length) {
    try {
      await activeRuntimes.pop()!.stop();
    } catch {
      /* ignore */
    }
  }
  while (tempDirs.length) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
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
    id: 'run-1',
    source: 'native_subagent',
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
    status: 'running',
    startedAt: BASE - 5000,
    lastActivityAt: BASE - 5000,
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

function makeSnapshot(overrides: Partial<RevSnapshot> = {}): RevSnapshot {
  const { state: stateOverride, ...rest } = overrides;
  const baseState = {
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
  };
  return {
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
    activeSubagents: [],
    errorAgentCount: 0,
    visualState: makeVisual('idle'),
    ...rest,
    state: { ...baseState, ...((stateOverride as Record<string, unknown>) ?? {}) } as any,
  } as RevSnapshot;
}

async function flushTimers(ms = 0): Promise<void> {
  if (ms > 0) await vi.advanceTimersByTimeAsync(ms);
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 20; i++) await Promise.resolve();
}

interface HarnessOptions {
  html?: string;
  stats?: () => any;
  snap?: () => any;
  setup?: (win: any, doc: Document) => void;
  now?: () => number;
}

function makeHub(opts: HarnessOptions = {}) {
  const dom = new JSDOM(opts.html ?? '<!doctype html><html><body></body></html>', {
    url: 'http://localhost/',
  });
  const win = dom.window as unknown as Window & typeof globalThis & Record<string, any>;
  const doc = dom.window.document;
  let hiddenState = false;
  Object.defineProperty(doc, 'hidden', { configurable: true, get: () => hiddenState });
  const setHidden = (value: boolean): void => {
    hiddenState = value;
  };
  const mqState = { matches: false, handlers: new Set<(event?: unknown) => void>() };
  const mqAdd = vi.fn();
  const mqRemove = vi.fn();
  win.matchMedia = vi.fn(() => ({
    get matches() {
      return mqState.matches;
    },
    media: '(prefers-color-scheme: dark)',
    addEventListener: (type: string, fn: (event?: unknown) => void) => {
      mqAdd(type, fn);
      if (type === 'change') mqState.handlers.add(fn);
    },
    removeEventListener: (type: string, fn: (event?: unknown) => void) => {
      mqRemove(type, fn);
      if (type === 'change') mqState.handlers.delete(fn);
    },
  })) as any;
  opts.setup?.(win, doc);
  const listeners: Record<string, Array<(...args: any[]) => void>> = {};
  const invocations: Array<{ channel: string; args: unknown[] }> = [];
  const ipc = {
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
      invocations.push({ channel, args });
      if (channel === 'deepseek:get-stats') {
        return opts.stats ? await opts.stats() : makeStats();
      }
      if (channel === 'hub:get-state') {
        return opts.snap ? await opts.snap() : makeSnapshot();
      }
      if (channel.includes('get-icon')) {
        return { success: true, dataUrl: 'data:image/svg+xml;base64,PHN2Zy8+' };
      }
      if (channel.includes('subagent-config')) return { success: true, models: [] };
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
    document: doc,
    window: win,
    ...(opts.now ? { now: opts.now } : {}),
  });
  cleanups.push(() => {
    hub.destroy();
    dom.window.close();
  });
  return {
    dom,
    win,
    doc,
    hub,
    ipc,
    listeners,
    invocations,
    mqState,
    mqAdd,
    mqRemove,
    setHidden,
    channelCalls(channel: string): number {
      return invocations.filter((entry) => entry.channel === channel).length;
    },
    iconCalls(): number {
      return invocations.filter((entry) => entry.channel.includes('get-icon')).length;
    },
    emit(channel: string, ...args: unknown[]): void {
      for (const fn of [...(listeners[channel] ?? [])]) fn(...args);
    },
  };
}

function installSpyMutationObserver(win: any) {
  const RealMO = win.MutationObserver;
  const instances: Array<{
    observed: Array<{ target: Node; options?: MutationObserverInit }>;
    disconnected: number;
  }> = [];
  class SpyMO {
    observed: Array<{ target: Node; options?: MutationObserverInit }> = [];
    disconnected = 0;
    private real: MutationObserver;
    constructor(cb: MutationObserverCallback) {
      this.real = new RealMO(cb);
      instances.push(this);
    }
    observe(target: Node, options?: MutationObserverInit) {
      this.observed.push({ target, options });
      this.real.observe(target, options);
    }
    disconnect() {
      this.disconnected += 1;
      this.real.disconnect();
    }
    takeRecords() {
      return this.real.takeRecords();
    }
  }
  win.MutationObserver = SpyMO;
  return { instances };
}

function installFakeResizeObserver(win: any) {
  const instances: any[] = [];
  class FakeRO {
    observed = new Set<Element>();
    disconnected = false;
    constructor(public cb: ResizeObserverCallback) {
      instances.push(this);
    }
    observe(el: Element) {
      this.observed.add(el);
    }
    unobserve(el: Element) {
      this.observed.delete(el);
    }
    disconnect() {
      this.disconnected = true;
      this.observed.clear();
    }
  }
  win.ResizeObserver = FakeRO;
  return {
    instances,
    notify() {
      for (const inst of instances) {
        if (!inst.disconnected) inst.cb([], inst as unknown as ResizeObserver);
      }
    },
  };
}

function makeRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON() {
      return {};
    },
  } as DOMRect;
}

describe('v28 T1 — revision renderKey, no snapshot JSON.stringify, lightweight live text', () => {
  it('keeps render/tick/IPC flat for completed tasks and never stringifies the snapshot', async () => {
    vi.useFakeTimers({ now: BASE });
    const completedTask = {
      taskId: 'done-1',
      tool: 'offload_fast_task',
      status: 'completed',
      startedAt: new Date(BASE - 60_000).toISOString(),
      updatedAt: new Date(BASE - 59_000).toISOString(),
      logs: [],
    };
    const snap = makeSnapshot({
      revision: 7,
      state: {
        tasks: [completedTask],
        recentCompleted: [completedTask],
      } as any,
    });
    const h = makeHub({ snap: () => snap, stats: () => makeStats() });
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    await flushTimers();
    expect(h.channelCalls('hub:get-state')).toBe(1);
    expect(h.hub.badge).not.toBeNull();
    h.hub.badge!.click();
    await flushTimers();
    expect(h.hub.popover!.classList.contains('agy-ds-pop-open')).toBe(true);

    const stateCallsBefore = h.channelCalls('hub:get-state');
    const statsCallsBefore = h.channelCalls('deepseek:get-stats');
    const before = { ...h.hub.diagnostics };
    for (let i = 0; i < 10; i++) {
      await flushTimers(1000);
    }
    expect(h.channelCalls('hub:get-state')).toBe(stateCallsBefore);
    expect(h.channelCalls('deepseek:get-stats')).toBe(statsCallsBefore);
    expect(h.hub.diagnostics.renderBadgeCalls).toBe(before.renderBadgeCalls);
    expect(h.hub.diagnostics.renderPopoverCalls).toBe(before.renderPopoverCalls);
    expect(h.hub.diagnostics.positionBadgeCalls).toBe(before.positionBadgeCalls);
    const snapshotStringifyCalls = stringifySpy.mock.calls.filter(([value]) => {
      if (!value || typeof value !== 'object') return false;
      const obj = value as Record<string, unknown>;
      return obj === snap || ('providers' in obj && 'state' in obj);
    });
    expect(snapshotStringifyCalls.length).toBe(0);
  });

  it('patches active elapsed age and cooldown countdown text without re-rendering, then transitions on expiry', async () => {
    vi.useFakeTimers({ now: BASE });
    const snap = makeSnapshot({
      revision: 3,
      visualState: undefined as unknown as HudVisualTelemetry,
      activeSubagents: [
        makeActivity({ id: 'run-age', status: 'running', startedAt: BASE - 5000, tokensPerSec: 20 }),
      ],
      state: {
        cooldowns: { deepseek: { until: new Date(BASE + 3000).toISOString(), reason: '429' } },
      } as any,
    });
    const h = makeHub({ snap: () => snap, stats: () => makeStats() });
    await flushTimers();
    h.hub.badge!.click();
    await flushTimers();
    const popover = h.hub.popover!;
    // Switch to the overview panel so the provider list rows are mounted.
    popover
      .querySelector<HTMLElement>('[data-agy-hub-control="select-provider"][data-agy-hub-value="overview"]')
      ?.click();
    await flushTimers();
    const capsule = h.hub.badge!.querySelector<HTMLElement>('.ag-capsule')!;
    expect(capsule.getAttribute('data-state')).toBe('degraded');
    const row = popover.querySelector<HTMLElement>('.agy-hub-prov-row')!;
    expect(row).not.toBeNull();
    const statusEl = row.querySelector<HTMLElement>('.agy-hub-prov-status')!;
    const activityEl = popover.querySelector<HTMLElement>('.agy-hub-task[data-agy-hub-activity="run-age"]')!;
    const metaEl = Array.from(activityEl.children).find((el) =>
      el.classList.contains('agy-hub-provider-meta'),
    ) as HTMLElement;
    expect(statusEl.textContent).toBe('cooldown 3s');
    expect(metaEl.textContent).toMatch(/5s$/);
    const before = { ...h.hub.diagnostics };
    const stateCalls = h.channelCalls('hub:get-state');

    await flushTimers(1000);
    expect(statusEl.textContent).toBe('cooldown 2s');
    expect(metaEl.textContent).toMatch(/6s$/);
    expect(h.hub.diagnostics.renderBadgeCalls).toBe(before.renderBadgeCalls);
    expect(h.hub.diagnostics.renderPopoverCalls).toBe(before.renderPopoverCalls);
    expect(h.channelCalls('hub:get-state')).toBe(stateCalls);

    await flushTimers(2000);
    // Cooldown expired at t0+3000: capsule transitions without any IPC pull.
    expect(capsule.getAttribute('data-state')).toBe('running');
    expect(h.hub.diagnostics.renderBadgeCalls).toBeGreaterThan(before.renderBadgeCalls);
    expect(h.channelCalls('hub:get-state')).toBe(stateCalls);
  });
});

describe('v28 T2 — push-driven HUD refresh, fallback cadence, focus/visibility, hub/desktop broadcast', () => {
  it('closed idle 30s performs no extra hub:get-state pulls and renders pushes via hub:state', async () => {
    vi.useFakeTimers({ now: BASE });
    let current = makeSnapshot({ revision: 1 });
    const h = makeHub({ snap: () => current, stats: () => makeStats() });
    await flushTimers();
    expect(h.channelCalls('hub:get-state')).toBe(1);
    expect(h.channelCalls('deepseek:get-stats')).toBe(1);
    const badgeBefore = { ...h.hub.diagnostics };
    await flushTimers(30_000);
    expect(h.channelCalls('hub:get-state')).toBe(1);
    expect(h.channelCalls('deepseek:get-stats')).toBe(1);
    expect(h.hub.diagnostics.renderBadgeCalls).toBe(badgeBefore.renderBadgeCalls);

    const popoverHtmlBefore = h.hub.popover!.innerHTML;
    const next = makeSnapshot({
      revision: 2,
      providers: [
        makeProvider({ id: 'deepseek', label: 'DeepSeek Pushed', category: 'official' }),
      ],
    });
    current = next;
    h.emit('hub:state', next);
    await flushTimers();
    expect(h.hub.diagnostics.renderBadgeCalls).toBe(badgeBefore.renderBadgeCalls + 1);
    // Closed popover DOM stays untouched by a background push.
    expect(h.hub.popover!.innerHTML).toBe(popoverHtmlBefore);
    expect(h.channelCalls('hub:get-state')).toBe(1);
  });

  it('open popover uses a 20s fallback only when no push refreshes lastHubStateAt', async () => {
    vi.useFakeTimers({ now: BASE });
    let current = makeSnapshot({ revision: 1 });
    const h = makeHub({ snap: () => current, stats: () => makeStats() });
    await flushTimers();
    h.hub.badge!.click();
    await flushTimers();
    expect(h.channelCalls('hub:get-state')).toBe(1);
    const statsBoot = h.channelCalls('deepseek:get-stats');

    await flushTimers(25_000);
    expect(h.channelCalls('hub:get-state')).toBe(2);
    expect(h.channelCalls('deepseek:get-stats')).toBeGreaterThanOrEqual(statsBoot);

    // Push resets the fallback clock.
    current = makeSnapshot({ revision: 2 });
    h.emit('hub:state', current);
    await flushTimers();
    const stateAfterPush = h.channelCalls('hub:get-state');
    await flushTimers(15_000);
    expect(h.channelCalls('hub:get-state')).toBe(stateAfterPush);
    await flushTimers(7_000);
    expect(h.channelCalls('hub:get-state')).toBe(stateAfterPush + 1);
  });

  it('pauses fallback pulls while hidden/unfocused and refreshes on focus/visibility resume', async () => {
    vi.useFakeTimers({ now: BASE });
    let current = makeSnapshot({ revision: 1 });
    const h = makeHub({ snap: () => current, stats: () => makeStats() });
    const doc = h.doc;
    let hidden = false;
    Object.defineProperty(doc, 'hidden', { configurable: true, get: () => hidden });
    h.setHidden(false);
    await flushTimers();
    expect(h.channelCalls('hub:get-state')).toBe(1);

    h.win.dispatchEvent(new h.win.Event('blur'));
    await flushTimers();
    const posAfterBlur = h.hub.diagnostics.positionBadgeCalls;
    await flushTimers(30_000);
    expect(h.channelCalls('hub:get-state')).toBe(1);
    expect(h.hub.diagnostics.positionBadgeCalls).toBe(posAfterBlur);

    h.win.dispatchEvent(new h.win.Event('focus'));
    await flushTimers();
    expect(h.channelCalls('hub:get-state')).toBe(2);
    expect(h.hub.diagnostics.positionBadgeCalls).toBeGreaterThan(posAfterBlur);

    hidden = true;
    doc.dispatchEvent(new h.win.Event('visibilitychange'));
    await flushTimers();
    const stateHidden = h.channelCalls('hub:get-state');
    await flushTimers(60_000);
    expect(h.channelCalls('hub:get-state')).toBe(stateHidden);

    hidden = false;
    doc.dispatchEvent(new h.win.Event('visibilitychange'));
    await flushTimers();
    expect(h.channelCalls('hub:get-state')).toBe(stateHidden + 1);
  });

  it('stateStore and hub runtime expose monotonic revisions and coalesce store-driven broadcasts', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-v28-hub-'));
    tempDirs.push(root);
    const storeDir = path.join(root, 'store');
    fs.mkdirSync(path.join(storeDir, 'hub'), { recursive: true });
    const store = new HubStateStore({ dataDir: storeDir });
    const s0 = store.getPublicSnapshot() as RevSnapshot;
    const s1 = store.getPublicSnapshot() as RevSnapshot;
    expect(typeof s0.revision).toBe('number');
    expect(s1.revision).toBe(s0.revision);
    store.setRouting({ allowAgentPickEngine: false, lockedTarget: 'deepseek:deepseek-chat' });
    const s2 = store.getPublicSnapshot() as RevSnapshot;
    expect(s2.revision!).toBeGreaterThan(s1.revision!);
    store.dispose();

    const runtimeDir = path.join(root, 'runtime');
    const hubDir = path.join(runtimeDir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    fs.writeFileSync(
      path.join(hubDir, 'providers.json'),
      JSON.stringify({ version: 1, providers: [] }),
      'utf8',
    );
    fs.writeFileSync(path.join(hubDir, 'tiers.json'), JSON.stringify({ version: 1, tiers: {} }), 'utf8');
    const broadcasts: RevSnapshot[] = [];
    const runtime = await createHubRuntime({
      dataDir: runtimeDir,
      port: 0,
      host: '127.0.0.1',
      cliReady: false,
      watch: false,
      env: {} as NodeJS.ProcessEnv,
      onStateBroadcast: (snapshot) => broadcasts.push(snapshot as RevSnapshot),
    });
    activeRuntimes.push(runtime);
    const r0 = runtime.getPublicSnapshot() as RevSnapshot;
    const r1 = runtime.getPublicSnapshot() as RevSnapshot;
    expect(typeof r0.revision).toBe('number');
    expect(r1.revision!).toBeGreaterThanOrEqual(r0.revision!);
    await new Promise((resolve) => setTimeout(resolve, 60));
    const baseCount = broadcasts.length;
    const beforeBurst = runtime.getPublicSnapshot() as RevSnapshot;
    runtime.store.setRouting({ allowAgentPickEngine: false, lockedTarget: 'deepseek:deepseek-chat' });
    // First change is broadcast immediately (leading edge); the rest coalesce.
    expect(broadcasts.length).toBeGreaterThanOrEqual(baseCount + 1);
    runtime.store.setRouting({ allowAgentPickEngine: true, lockedTarget: 'deepseek:deepseek-chat' });
    runtime.store.setRouting({ allowAgentPickEngine: false, lockedTarget: 'deepseek:deepseek-chat' });
    expect(broadcasts.length - baseCount).toBeLessThanOrEqual(2);
    await new Promise((resolve) => setTimeout(resolve, 420));
    const emitted = broadcasts.length - baseCount;
    expect(emitted).toBeGreaterThanOrEqual(1);
    expect(emitted).toBeLessThanOrEqual(2);
    const afterBurst = runtime.getPublicSnapshot() as RevSnapshot;
    expect(afterBurst.revision!).toBeGreaterThan(beforeBurst.revision!);
    const last = broadcasts[broadcasts.length - 1];
    expect(last.revision).toBe(afterBurst.revision);
    expect((last.visualState as HudVisualTelemetry).phase).toBeDefined();
    expect(last.state.routing.lockedTarget).toBe('deepseek:deepseek-chat');
  });

  it('desktop broadcast only sends full snapshots to focused/visible windows and flushes once on focus', async () => {
    const compiled = ts.transpileModule(readFileSync('src/desktop.ts', 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    }).outputText;
    const makeWin = (focused: boolean, visible: boolean) => {
      const listeners: Record<string, Array<() => void>> = {};
      const sent: Array<[string, unknown]> = [];
      return {
        focused,
        visible,
        destroyed: false,
        sent,
        webContents: {
          isDestroyed: () => false,
          send(channel: string, payload: unknown) {
            sent.push([channel, payload]);
          },
        },
        isDestroyed() {
          return this.destroyed;
        },
        isVisible() {
          return this.visible;
        },
        isFocused() {
          return this.focused;
        },
        on(name: string, fn: () => void) {
          (listeners[name] ??= []).push(fn);
        },
        emit(name: string) {
          for (const fn of [...(listeners[name] ?? [])]) fn();
        },
      };
    };
    const focusedWin = makeWin(true, true);
    const otherVisible = makeWin(false, true);
    const hiddenWin = makeWin(false, false);
    const allWindows = [focusedWin, otherVisible, hiddenWin];
    const events = new Map<string, (...args: unknown[]) => void>();
    const initHubRuntime = vi.fn().mockResolvedValue({
      store: {
        getState: vi.fn(() => ({})),
        getConfigs: vi.fn(() => ({ providers: { version: 1, providers: [] }, tiers: { version: 1, tiers: {} } })),
      },
      handleHttpRequest: vi.fn(),
      bindRuntimePort: vi.fn(),
      reportProxyActivity: vi.fn(),
      broadcastState: vi.fn(),
    });
    const dependencies = {
      electron: {
        app: {
          whenReady: () => Promise.resolve(),
          on: (name: string, fn: (...args: unknown[]) => void) => events.set(name, fn),
          getPath: () => '/tmp/home',
        },
        BrowserWindow: { getAllWindows: () => allWindows },
        session: { defaultSession: { webRequest: { onBeforeRequest: () => undefined } } },
        dialog: { showErrorBox: vi.fn() },
      },
      'node:path': path,
      './customIpc': { registerCustomModelHandlers: vi.fn() },
      './proxy': {
        getProxyPort: () => 50999,
        stopProxy: vi.fn().mockResolvedValue(undefined),
        setLanguageServerPortResolver: vi.fn(),
        loadCustomModels: vi.fn(() => []),
        setHubHooks: vi.fn(),
      },
      './proxy/deepseekMonitor': {
        getDeepseekStats: vi.fn(),
        recordExternalDeepseekUsage: vi.fn(),
        setDeepseekMonitorHooks: vi.fn(),
      },
      './hub/index': {
        initHubRuntime,
        getHubRuntime: vi.fn(() => null),
        stopHubRuntime: vi.fn().mockResolvedValue(undefined),
      },
      './hub/nativeSubagentRouter': { resolveNativeSubagentToCustomModel: vi.fn(() => ({ allowed: true })) },
      './hub/policyGuard': { evaluateNativeSubagentPolicy: vi.fn(() => ({ allowed: true })) },
    };
    const exported: { install?: (getPort: () => number) => void } = {};
    runInNewContext(compiled, {
      exports: exported,
      require: (name: string) => (dependencies as any)[name],
      URL,
      console,
    });
    exported.install!(() => 54321);
    await Promise.resolve();
    const options = initHubRuntime.mock.calls[0][0] as {
      onStateBroadcast: (snapshot: unknown) => void;
      onFlashBroadcast: (event: unknown) => void;
    };

    options.onStateBroadcast({ revision: 1 });
    expect(focusedWin.sent).toEqual([['hub:state', { revision: 1 }]]);
    expect(otherVisible.sent).toHaveLength(0);
    expect(hiddenWin.sent).toHaveLength(0);

    options.onStateBroadcast({ revision: 2 });
    expect(focusedWin.sent).toHaveLength(2);
    expect(otherVisible.sent).toHaveLength(0);

    // Focusing a dirty window flushes the latest snapshot exactly once.
    otherVisible.focused = true;
    otherVisible.emit('focus');
    expect(otherVisible.sent).toEqual([['hub:state', { revision: 2 }]]);
    otherVisible.emit('focus');
    expect(otherVisible.sent).toHaveLength(1);

    hiddenWin.visible = true;
    hiddenWin.focused = true;
    hiddenWin.emit('focus');
    expect(hiddenWin.sent).toHaveLength(1);
    expect(hiddenWin.sent[0][1]).toEqual({ revision: 2 });

    // Flash broadcasts still reach every live window (control feedback).
    options.onFlashBroadcast({ kind: 'fallback', text: 'x', timestamp: 1 });
    expect(focusedWin.sent.some(([ch]) => ch === 'hub:flash')).toBe(true);
    expect(otherVisible.sent.some(([ch]) => ch === 'hub:flash')).toBe(true);
    expect(hiddenWin.sent.some(([ch]) => ch === 'hub:flash')).toBe(true);
  });
});

describe('v28 T3 — ResizeObserver/event-driven positioning without rAF', () => {
  it('uses ResizeObserver + resize/scroll events, caches composer/styles, and pauses on blur', async () => {
    vi.useFakeTimers({ now: BASE });
    const rect = { left: 100, top: 600, width: 800, height: 120 };
    let ro: ReturnType<typeof installFakeResizeObserver> | null = null;
    const raf = vi.fn();
    const h = makeHub({
      html: '<!doctype html><html><body><textarea id="composer"></textarea></body></html>',
      setup: (win, doc) => {
        const composer = doc.getElementById('composer')!;
        composer.getBoundingClientRect = () => makeRect(rect.left, rect.top, rect.width, rect.height);
        ro = installFakeResizeObserver(win);
        win.requestAnimationFrame = raf;
        win.cancelAnimationFrame = vi.fn();
      },
    });
    await flushTimers();
    expect(ro!.instances.length).toBe(1);
    const observed = ro!.instances[0].observed as Set<Element>;
    expect(observed.has(h.hub.badge!)).toBe(true);
    expect(observed.has(h.hub.popover!)).toBe(true);
    expect(observed.has(h.doc.getElementById('agy-hub-analytics-popover')!)).toBe(true);
    expect(observed.has(h.doc.getElementById('composer')!)).toBe(true);

    await flushTimers(250);
    const callsAfterFirstTrack = h.hub.diagnostics.positionBadgeCalls;
    await flushTimers(5000);
    // Unchanged rect does not re-position the badge on the 4Hz tracker.
    expect(h.hub.diagnostics.positionBadgeCalls).toBe(callsAfterFirstTrack);
    expect(raf).not.toHaveBeenCalled();

    rect.left = 20;
    rect.top = 420;
    ro!.notify();
    await flushTimers();
    expect(h.hub.diagnostics.positionBadgeCalls).toBeGreaterThan(callsAfterFirstTrack);
    expect(h.hub.badge!.style.top).not.toBe('');

    const beforeResize = h.hub.diagnostics.positionBadgeCalls;
    h.win.dispatchEvent(new h.win.Event('resize'));
    expect(h.hub.diagnostics.positionBadgeCalls).toBe(beforeResize + 1);
    h.doc.dispatchEvent(new h.win.Event('scroll'));
    expect(h.hub.diagnostics.positionBadgeCalls).toBe(beforeResize + 2);

    // Blur pauses the tracker timer; focus resumes and triggers a resume pull.
    const timersBeforeBlur = vi.getTimerCount();
    h.win.dispatchEvent(new h.win.Event('blur'));
    const timersAfterBlur = vi.getTimerCount();
    expect(timersAfterBlur).toBe(timersBeforeBlur - 1);
    await flushTimers(2000);
    expect(raf).not.toHaveBeenCalled();
    const callsBeforeFocus = h.hub.diagnostics.positionBadgeCalls;
    h.win.dispatchEvent(new h.win.Event('focus'));
    await flushTimers();
    expect(vi.getTimerCount()).toBe(timersBeforeBlur);
    expect(h.hub.diagnostics.positionBadgeCalls).toBeGreaterThan(callsBeforeFocus);
  });

  it('bounds getComputedStyle calls over 30s idle to the v28 budget and never uses rAF', async () => {
    vi.useFakeTimers({ now: BASE });
    const rect = { left: 100, top: 600, width: 800, height: 120 };
    let gcsSpy!: ReturnType<typeof vi.spyOn>;
    const raf = vi.fn();
    const h = makeHub({
      html: '<!doctype html><html><body><textarea id="composer"></textarea></body></html>',
      snap: () => makeSnapshot({ revision: 1 }),
      stats: () => makeStats(),
      setup: (win, doc) => {
        const composer = doc.getElementById('composer')!;
        composer.getBoundingClientRect = () => makeRect(rect.left, rect.top, rect.width, rect.height);
        installFakeResizeObserver(win);
        win.requestAnimationFrame = raf;
        gcsSpy = vi.spyOn(win, 'getComputedStyle');
      },
    });
    await flushTimers();
    await flushTimers(30_000);
    expect(gcsSpy).not.toHaveBeenCalledTimes(0);
    expect(gcsSpy.mock.calls.length).toBeLessThan(150);
    expect(raf).not.toHaveBeenCalled();
    expect(h.hub.diagnostics.positionBadgeCalls).toBeGreaterThan(0);
  });

  it('keeps composer/positioning cached when ResizeObserver is unavailable', async () => {
    vi.useFakeTimers({ now: BASE });
    const rect = { left: 100, top: 600, width: 800, height: 120 };
    let gcsSpy!: ReturnType<typeof vi.spyOn>;
    const h = makeHub({
      html: '<!doctype html><html><body><textarea id="composer"></textarea></body></html>',
      snap: () => makeSnapshot({ revision: 1 }),
      stats: () => makeStats(),
      setup: (win, doc) => {
        const composer = doc.getElementById('composer')!;
        composer.getBoundingClientRect = () => makeRect(rect.left, rect.top, rect.width, rect.height);
        win.ResizeObserver = undefined;
        gcsSpy = vi.spyOn(win, 'getComputedStyle');
      },
    });
    await flushTimers();
    await flushTimers(30_000);
    expect(gcsSpy.mock.calls.length).toBeLessThan(150);
    expect(h.hub.diagnostics.positionBadgeCalls).toBeLessThan(10);
  });
});

describe('v28 T4 — cached theme sampling', () => {
  it('renderBadge does not resample; theme attribute changes debounce 250ms; unchanged theme keeps icon cache', async () => {
    vi.useFakeTimers({ now: BASE });
    let gcsSpy!: ReturnType<typeof vi.spyOn>;
    let current = makeSnapshot({ revision: 1 });
    const h = makeHub({
      snap: () => current,
      stats: () => makeStats(),
      setup: (win) => {
        gcsSpy = vi.spyOn(win, 'getComputedStyle');
      },
    });
    await flushTimers();
    expect(h.hub.diagnostics.iconUrls).toBeGreaterThan(0);
    const callsAfterBoot = gcsSpy.mock.calls.length;
    expect(callsAfterBoot).toBeGreaterThanOrEqual(2);
    const iconUrlsBefore = h.hub.diagnostics.iconUrls;

    // Push-driven renderBadge must not call applyTheme().
    current = makeSnapshot({
      revision: 2,
      providers: [makeProvider({ id: 'deepseek', label: 'DeepSeek Renamed', category: 'official' })],
    });
    h.emit('hub:state', current);
    await flushTimers();
    expect(h.hub.diagnostics.renderBadgeCalls).toBeGreaterThan(1);
    expect(gcsSpy.mock.calls.length).toBe(callsAfterBoot);

    // Non-theme result (class attr changed, sampled colors unchanged): debounce
    // fires once, but applySampledTheme/setTheme are skipped so icons survive.
    const iconCallsBefore = h.iconCalls();
    h.doc.body.setAttribute('class', 'unrelated-class');
    await flushTimers(0);
    await flushTimers(100);
    expect(gcsSpy.mock.calls.length).toBe(callsAfterBoot);
    await flushTimers(200);
    expect(gcsSpy.mock.calls.length).toBeGreaterThan(callsAfterBoot);
    expect(h.hub.diagnostics.iconUrls).toBe(iconUrlsBefore);
    expect(h.iconCalls()).toBe(iconCallsBefore);
    expect(h.hub.badge!.getAttribute('data-agy-theme')).toBe('light');

    // Real dark theme via root CSS variable changes theme + icon theme.
    const afterNoopSample = gcsSpy.mock.calls.length;
    h.doc.documentElement.style.setProperty('--vscode-editor-background', '#101010');
    await flushTimers(0);
    await flushTimers(100);
    expect(gcsSpy.mock.calls.length).toBe(afterNoopSample);
    await flushTimers(200);
    expect(gcsSpy.mock.calls.length).toBeGreaterThan(afterNoopSample);
    expect(h.hub.badge!.getAttribute('data-agy-theme')).toBe('dark');
    const capsule = h.hub.badge!.querySelector<HTMLElement>('.ag-capsule');
    expect(capsule?.getAttribute('data-theme')).toBe('dark');
  });

  it('matchMedia change is debounced and handler is removed on destroy/removeBadge', async () => {
    vi.useFakeTimers({ now: BASE });
    let gcsSpy!: ReturnType<typeof vi.spyOn>;
    const h = makeHub({
      snap: () => makeSnapshot({ revision: 1 }),
      stats: () => makeStats(),
      setup: (win) => {
        gcsSpy = vi.spyOn(win, 'getComputedStyle');
      },
    });
    await flushTimers();
    // Shared test matchMedia mock hosts both the theme MQ handler and
    // liveMotion's prefers-reduced-motion handler; both must be cleaned up.
    expect(h.mqState.handlers.size).toBe(2);
    const handlers = Array.from(h.mqState.handlers);
    const callsBefore = gcsSpy.mock.calls.length;
    h.mqState.matches = true;
    for (const fn of Array.from(h.mqState.handlers)) (fn as () => void)();
    await flushTimers(100);
    expect(gcsSpy.mock.calls.length).toBe(callsBefore);
    await flushTimers(200);
    expect(gcsSpy.mock.calls.length).toBeGreaterThan(callsBefore);
    expect(h.hub.badge!.getAttribute('data-agy-theme')).toBe('dark');

    h.hub.destroy();
    for (const handler of handlers) expect(h.mqRemove).toHaveBeenCalledWith('change', handler);
    expect(h.mqState.handlers.size).toBe(0);
  });
});

describe('v28 T5 — modern mode has no body MutationObserver and ignores HUD nodes', () => {
  it('installs only the attribute-only theme observer in revisioned mode', async () => {
    vi.useFakeTimers({ now: BASE });
    let mo: ReturnType<typeof installSpyMutationObserver> | null = null;
    const h = makeHub({
      snap: () => makeSnapshot({ revision: 1 }),
      stats: () => makeStats(),
      setup: (win) => {
        mo = installSpyMutationObserver(win);
      },
    });
    await flushTimers(20);
    expect(mo!.instances.length).toBe(1);
    const themeObserver = mo!.instances[0];
    expect(themeObserver.observed.length).toBeGreaterThanOrEqual(1);
    for (const entry of themeObserver.observed) {
      expect([h.doc.documentElement, h.doc.body]).toContain(entry.target);
      expect(entry.options?.attributes).toBe(true);
      expect(entry.options?.attributeOldValue).toBe(true);
      expect(entry.options?.childList).toBeUndefined();
      expect(entry.options?.subtree).toBeUndefined();
      expect(entry.options?.attributeFilter).toEqual(
        expect.arrayContaining(['class', 'style', 'data-theme']),
      );
    }
    const before = h.hub.diagnostics.positionBadgeCalls;
    h.doc.body.appendChild(h.doc.createElement('div'));
    h.hub.badge!.appendChild(h.doc.createElement('span'));
    await flushTimers(20);
    expect(h.hub.diagnostics.positionBadgeCalls).toBe(before);
  });
});

describe('v28 T6 — lifecycle cleanup and repeatable ensure/remove without leaks', () => {
  it('10 removeBadge/ensureBadge cycles keep listeners/observers/RO/timers/icon cache bounded; destroy is idempotent', async () => {
    vi.useFakeTimers({ now: BASE });
    const never = () => new Promise(() => undefined);
    const docAdds: Array<{ type: string; options: any }> = [];
    const winAdds: Array<{ type: string; options: any }> = [];
    let ro: ReturnType<typeof installFakeResizeObserver> | null = null;
    let mo: ReturnType<typeof installSpyMutationObserver> | null = null;
    const h = makeHub({
      stats: never,
      snap: never,
      setup: (win, doc) => {
        ro = installFakeResizeObserver(win);
        mo = installSpyMutationObserver(win);
        const origDocAdd = doc.addEventListener.bind(doc);
        doc.addEventListener = ((type: string, fn: any, options?: any) => {
          docAdds.push({ type, options });
          return origDocAdd(type, fn, options);
        }) as any;
        const origWinAdd = win.addEventListener.bind(win);
        win.addEventListener = ((type: string, fn: any, options?: any) => {
          winAdds.push({ type, options });
          return origWinAdd(type, fn, options);
        }) as any;
      },
    });
    await flushTimers();
    expect(h.hub.badge).toBeNull();
    const pagehideEntry = winAdds.find((entry) => entry.type === 'pagehide');
    expect(pagehideEntry?.options?.signal).toBeDefined();
    // Ignore the hub-level pagehide listener for per-badge listener checks.
    docAdds.length = 0;
    winAdds.length = 0;

    let perCycleDoc = 0;
    let perCycleWin = 0;
    for (let cycle = 0; cycle < 10; cycle++) {
      const mqRemovesBefore = h.mqRemove.mock.calls.length;
      h.hub.setSnapshot(makeSnapshot({ revision: 1 }));
      await flushMicrotasks();
      expect(h.hub.badge).not.toBeNull();
      expect(h.hub.diagnostics.iconUrls).toBeGreaterThan(0);
      const hudWinAdds = winAdds.filter((entry) => Boolean(entry.options?.signal));
      expect(hudWinAdds.map((entry) => entry.type).sort()).toEqual(['blur', 'focus', 'resize']);
      if (cycle === 0) {
        perCycleDoc = docAdds.length;
        perCycleWin = hudWinAdds.length;
      }
      expect(docAdds.length).toBe(perCycleDoc);
      expect(hudWinAdds.length).toBe(perCycleWin);
      expect(docAdds.length).toBeGreaterThan(0);
      expect(hudWinAdds.length).toBeGreaterThan(0);

      h.hub.setSnapshot(null);
      expect(h.hub.badge).toBeNull();
      expect(h.doc.getElementById('agy-deepseek-hud')).toBeNull();
      expect(h.doc.getElementById('agy-deepseek-popover')).toBeNull();
      expect(h.doc.getElementById('agy-hub-analytics-popover')).toBeNull();
      // Hub lifecycle listeners use AbortSignal; liveMotion's own
      // visibilitychange/blur/focus listeners are removed in destroy().
      for (const entry of docAdds) {
        if (entry.options?.signal) expect(entry.options.signal.aborted).toBe(true);
      }
      for (const entry of winAdds) {
        if (entry.options?.signal) expect(entry.options.signal.aborted).toBe(true);
      }
      expect(h.mqRemove.mock.calls.length).toBeGreaterThan(mqRemovesBefore);
      expect(h.mqState.handlers.size).toBe(0);
      const roInst = ro!.instances[cycle];
      expect(insts(ro!).length).toBe(cycle + 1);
      expect(roInst.disconnected).toBe(true);
      const moInst = mo!.instances[cycle];
      expect(moInst.disconnected).toBeGreaterThanOrEqual(1);
      expect(moInst.observed.some((entry) => entry.options?.childList)).toBe(false);
      expect(h.hub.diagnostics.iconUrls).toBe(0);
      expect(vi.getTimerCount()).toBe(1);
      docAdds.length = 0;
      winAdds.length = 0;
    }
    expect(ro!.instances.length).toBe(10);
    expect(mo!.instances.length).toBe(10);
    expect(() => h.hub.destroy()).not.toThrow();
    expect(pagehideEntry?.options?.signal?.aborted).toBe(true);
    expect(h.ipc.removeListener).toHaveBeenCalledWith('hub:state', expect.any(Function));
    expect(h.ipc.removeListener).toHaveBeenCalledWith('hub:flash', expect.any(Function));
    expect(h.ipc.removeListener).toHaveBeenCalledWith('deepseek:dump-overlays', expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
    expect(() => h.hub.destroy()).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
    expect(h.hub.diagnostics.iconUrls).toBe(0);

    // Safe rebuild: a fresh hub on the same document works after destroy.
    const rebuiltIpc = {
      invoke: vi.fn(async (channel: string) => {
        if (channel === 'deepseek:get-stats') return makeStats();
        if (channel === 'hub:get-state') return makeSnapshot({ revision: 1 });
        return { success: true };
      }),
      on: vi.fn(),
      send: vi.fn(),
      removeListener: vi.fn(),
    };
    const rebuilt = createFloatingHub({
      ipc: rebuiltIpc as never,
      document: h.doc,
      window: h.win,
    });
    cleanups.push(() => rebuilt.destroy());
    await flushTimers();
    expect(rebuilt.badge).not.toBeNull();
    rebuilt.destroy();
    expect(rebuilt.badge).toBeNull();
  });
});

function insts(ro: ReturnType<typeof installFakeResizeObserver>) {
  return ro.instances;
}
