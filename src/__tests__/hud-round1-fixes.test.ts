import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import {
  RECENT_TASK_LIMIT,
  activeTasks,
  recentTasks,
  renderTaskDrawer,
} from '../hud/taskDrawer';
import { renderCapabilityCard, renderDeepseekCard } from '../hud/providerCards';
import { createFloatingHub } from '../hud/floatingHub';
import {
  createLiveMotion,
  type LiveMotionController,
  type LiveMotionInput,
} from '../hud/liveMotion';
import { HUD_BASE_CSS } from '../hud/stylesBase';
import type {
  HubPublicSnapshot,
  SubagentActivity,
  TaskSnapshot,
  VisibleProviderSummary,
} from '../hud/types';

/* -------------------------------------------------------------------------- */
/* Shared fixture helpers                                                     */
/* -------------------------------------------------------------------------- */

const NOW = Date.parse('2026-12-15T12:00:00.000Z');

function iso(offsetSec: number): string {
  return new Date(NOW + offsetSec * 1000).toISOString();
}

function makeTask(overrides: Partial<TaskSnapshot> & { taskId: string }): TaskSnapshot {
  return {
    taskId: overrides.taskId,
    tool: 'delegate_heavy_subagent',
    status: 'completed',
    provider: 'deepseek',
    model: 'deepseek-chat',
    startedAt: iso(-40),
    updatedAt: iso(-30),
    endedAt: iso(-30),
    tokens: { input: 1200, output: 300 },
    logs: [],
    ...overrides,
  };
}

function makeActivity(
  overrides: Partial<SubagentActivity> & { id: string; providerId: string },
): SubagentActivity {
  return {
    id: overrides.id,
    source: 'hub_mcp',
    providerId: overrides.providerId,
    modelId: 'deepseek-chat',
    status: 'running',
    startedAt: NOW - 15_000,
    lastActivityAt: NOW - 2_000,
    inputTokens: 800,
    outputTokens: 200,
    cacheHitTokens: 0,
    cacheMissTokens: 800,
    totalTokens: 1000,
    retryCount: 0,
    ...overrides,
  };
}

function makeSnapshot(): HubPublicSnapshot {
  const workbuddyRecent = Array.from({ length: RECENT_TASK_LIMIT + 1 }, (_, i) =>
    makeTask({
      taskId: `wb-done-${i + 1}`,
      provider: 'workbuddy',
      model: 'workbuddy-default',
      status: 'completed',
      startedAt: iso(-120 - i * 10),
      endedAt: iso(-110 - i * 10),
    }),
  );
  const tasks: TaskSnapshot[] = [
    makeTask({
      taskId: 'ds-run-1',
      provider: 'deepseek',
      status: 'running',
      startedAt: iso(-10),
      updatedAt: iso(-1),
      endedAt: undefined,
    }),
    makeTask({
      taskId: 'wb-queue-1',
      provider: 'workbuddy',
      model: 'workbuddy-default',
      status: 'queued',
      startedAt: iso(-8),
      updatedAt: iso(-2),
      endedAt: undefined,
    }),
    makeTask({
      taskId: 'ds-done-1',
      provider: 'deepseek',
      status: 'completed',
      startedAt: iso(-90),
      updatedAt: iso(-80),
      endedAt: iso(-80),
    }),
    makeTask({
      taskId: 'ds-done-2',
      provider: 'deepseek',
      status: 'completed',
      startedAt: iso(-80),
      updatedAt: iso(-70),
      endedAt: iso(-70),
    }),
    ...workbuddyRecent,
  ];

  const activeSubagents: SubagentActivity[] = [
    makeActivity({
      id: 'ds-act-1',
      providerId: 'deepseek',
      modelId: 'deepseek-chat',
      status: 'running',
    }),
    makeActivity({
      id: 'wb-act-1',
      providerId: 'workbuddy',
      modelId: 'workbuddy-default',
      status: 'waiting',
    }),
  ];

  const providers: VisibleProviderSummary[] = [
    {
      id: 'deepseek',
      label: 'DeepSeek',
      driver: 'api_agent',
      quota_driver: 'balance_api',
      configured: true,
      models: [{ id: 'deepseek-chat' }],
      thinkingKinds: 'field',
      category: 'official',
    },
    {
      id: 'workbuddy',
      label: 'WorkBuddy CLI',
      driver: 'cli_subagent',
      quota_driver: 'oauth_credits',
      configured: true,
      models: [{ id: 'workbuddy-default' }],
      thinkingKinds: 'none',
      category: 'cli',
    },
  ];

  return {
    version: 1,
    cliReady: true,
    providers,
    tiers: {},
    activeSubagents,
    state: {
      version: 1,
      updatedAt: iso(-1),
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
      workbuddy: {
        enabled: true,
        selectedModel: 'workbuddy-default',
        allowAutoModelSwitch: true,
        autoSwitchScope: 'per_task',
        allowedAutoModels: ['workbuddy-default'],
        maxTurns: 15,
        creditFuseLimit: 25,
        officialCredits: 80,
        activeTaskSpentCredits: 0,
        expiringSoon: [],
        quotaSource: 'cli_frame',
        lastSyncAt: null,
      },
      providerSettings: {},
      cooldowns: {},
      quotas: {},
      tasks,
      ui: { pinnedSlots: ['workbuddy'] },
    },
  } as unknown as HubPublicSnapshot;
}

const MOCK_STATS = {
  success: true,
  configured: true,
  balance: null,
  lastRequest: null,
  session: {
    inputTokens: 0,
    outputTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    requests: 0,
  },
  today: {
    inputTokens: 0,
    outputTokens: 0,
    cacheHitTokens: 0,
    cacheMissTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    requests: 0,
  },
};

/* -------------------------------------------------------------------------- */
/* I.2 — Provider-local task drawer                                           */
/* -------------------------------------------------------------------------- */

describe('I.2 provider-local task drawer filtering', () => {
  it('filters activeTasks and recentTasks by provider (including before the recent limit)', () => {
    const snap = makeSnapshot();

    expect(activeTasks(snap, 'deepseek').map((t) => t.taskId)).toEqual(['ds-run-1']);
    expect(activeTasks(snap, 'workbuddy').map((t) => t.taskId)).toEqual(['wb-queue-1']);
    expect(activeTasks(snap).map((t) => t.taskId)).toEqual(['ds-run-1', 'wb-queue-1']);
    expect(activeTasks(snap, 'overview').map((t) => t.taskId)).toEqual(['ds-run-1', 'wb-queue-1']);
    expect(activeTasks(snap, 'missing-provider')).toEqual([]);

    // DeepSeek's completed tasks are older than the 6 WorkBuddy tasks; filtering
    // must happen before slice(-RECENT_TASK_LIMIT) so they are not lost.
    expect(recentTasks(snap, 'deepseek').map((t) => t.taskId)).toEqual(['ds-done-2', 'ds-done-1']);
    const wbRecent = recentTasks(snap, 'workbuddy');
    expect(wbRecent).toHaveLength(RECENT_TASK_LIMIT);
    expect(wbRecent.every((t) => t.provider === 'workbuddy')).toBe(true);
    expect(wbRecent[0].taskId).toBe('wb-done-6');
    expect(recentTasks(snap, 'overview')).toHaveLength(RECENT_TASK_LIMIT);
    expect(recentTasks(snap, 'missing-provider')).toEqual([]);
  });

  it('renderTaskDrawer filters both activities and tasks, with omitted/overview unfiltered', () => {
    const snap = makeSnapshot();

    const dsDrawer = renderTaskDrawer(snap, NOW, 'deepseek');
    expect(dsDrawer).toContain('data-agy-hub-activity="ds-act-1"');
    expect(dsDrawer).toContain('data-agy-hub-task="ds-run-1"');
    expect(dsDrawer).toContain('data-agy-hub-task="ds-done-1"');
    expect(dsDrawer).not.toContain('wb-act-1');
    expect(dsDrawer).not.toContain('wb-queue-1');
    expect(dsDrawer).not.toContain('wb-done-1');

    const wbDrawer = renderTaskDrawer(snap, NOW, 'workbuddy');
    expect(wbDrawer).toContain('data-agy-hub-activity="wb-act-1"');
    expect(wbDrawer).toContain('data-agy-hub-task="wb-queue-1"');
    expect(wbDrawer).toContain('data-agy-hub-task="wb-done-2"');
    expect(wbDrawer).not.toContain('ds-act-1');
    expect(wbDrawer).not.toContain('ds-run-1');
    expect(wbDrawer).not.toContain('ds-done-1');

    const allDrawer = renderTaskDrawer(snap, NOW);
    expect(allDrawer).toContain('ds-act-1');
    expect(allDrawer).toContain('wb-act-1');
    expect(allDrawer).toContain('ds-run-1');
    expect(allDrawer).toContain('wb-queue-1');

    const overviewDrawer = renderTaskDrawer(snap, NOW, 'overview');
    expect(overviewDrawer).toContain('ds-act-1');
    expect(overviewDrawer).toContain('wb-act-1');
    expect(overviewDrawer).toContain('ds-run-1');
    expect(overviewDrawer).toContain('wb-queue-1');

    expect(renderTaskDrawer(snap, NOW, 'missing-provider')).toContain('No subagent tasks yet.');
  });

  it('provider cards pass provider.id to the fallback task drawer and keep overrides', () => {
    const snap = makeSnapshot();
    const deps = {
      stats: MOCK_STATS,
      snapshot: snap,
      subagentConfig: null,
      now: NOW,
      selectedProviderId: 'deepseek',
    };

    const dsCard = renderDeepseekCard(deps as never);
    expect(dsCard).toContain('data-agy-hub-activity="ds-act-1"');
    expect(dsCard).toContain('data-agy-hub-task="ds-run-1"');
    expect(dsCard).toContain('data-agy-hub-task="ds-done-1"');
    expect(dsCard).not.toContain('wb-act-1');
    expect(dsCard).not.toContain('wb-queue-1');

    const wbCard = renderCapabilityCard({ ...deps, selectedProviderId: 'workbuddy' } as never);
    expect(wbCard).toContain('data-agy-hub-activity="wb-act-1"');
    expect(wbCard).toContain('data-agy-hub-task="wb-queue-1"');
    expect(wbCard).toContain('data-agy-hub-task="wb-done-2"');
    expect(wbCard).not.toContain('ds-act-1');
    expect(wbCard).not.toContain('ds-run-1');

    const overridden = renderDeepseekCard({
      ...deps,
      taskDrawerHtml: '<div data-test-drawer="override"></div>',
    } as never);
    expect(overridden).toContain('data-test-drawer="override"');
    expect(overridden).not.toContain('data-agy-hub-task="ds-run-1"');
  });

  it('floatingHub passes selectedProviderId so provider views are local and overview shows all', async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
      url: 'http://localhost/',
    });
    const win = dom.window as unknown as Window & typeof globalThis & Record<string, unknown>;
    if (!win.matchMedia) {
      win.matchMedia = (() => ({
        matches: false,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
      })) as unknown as typeof win.matchMedia;
    }
    Object.defineProperty(dom.window.document, 'hidden', { configurable: true, get: () => false });
    const snap = makeSnapshot();
    const ipc = {
      invoke: vi.fn(async (channel: string) => {
        if (channel === 'hub:get-state') return snap;
        if (channel === 'deepseek:get-stats') return MOCK_STATS;
        return { success: true };
      }),
      on: vi.fn(),
      send: vi.fn(),
      removeListener: vi.fn(),
    };
    const hub = createFloatingHub({
      ipc: ipc as never,
      document: dom.window.document,
      window: win as unknown as Window & typeof globalThis,
    });
    try {
      hub.setStats(MOCK_STATS as never);
      hub.setSnapshot(snap);
      const popover = hub.popover!;
      expect(popover).toBeTruthy();

      const clickProvider = async (providerId: string): Promise<void> => {
        const btn = popover.querySelector<HTMLElement>(
          `[data-agy-hub-control="select-provider"][data-agy-hub-value="${providerId}"]`,
        );
        expect(btn).toBeTruthy();
        btn!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 20));
      };

      // Default view is DeepSeek -> only DeepSeek tasks/activities render.
      expect(popover.querySelector('[data-agy-hub-task="ds-run-1"]')).toBeTruthy();
      expect(popover.querySelector('[data-agy-hub-activity="ds-act-1"]')).toBeTruthy();
      expect(popover.querySelector('[data-agy-hub-task="wb-queue-1"]')).toBeNull();
      expect(popover.querySelector('[data-agy-hub-activity="wb-act-1"]')).toBeNull();

      await clickProvider('workbuddy');
      expect(popover.querySelector('[data-agy-hub-task="wb-queue-1"]')).toBeTruthy();
      expect(popover.querySelector('[data-agy-hub-activity="wb-act-1"]')).toBeTruthy();
      expect(popover.querySelector('[data-agy-hub-task="ds-run-1"]')).toBeNull();
      expect(popover.querySelector('[data-agy-hub-activity="ds-act-1"]')).toBeNull();

      await clickProvider('overview');
      expect(popover.querySelector('[data-agy-hub-task="ds-run-1"]')).toBeTruthy();
      expect(popover.querySelector('[data-agy-hub-task="wb-queue-1"]')).toBeTruthy();
      expect(popover.querySelector('[data-agy-hub-activity="ds-act-1"]')).toBeTruthy();
      expect(popover.querySelector('[data-agy-hub-activity="wb-act-1"]')).toBeTruthy();

      await clickProvider('deepseek');
      expect(popover.querySelector('[data-agy-hub-task="ds-run-1"]')).toBeTruthy();
      expect(popover.querySelector('[data-agy-hub-task="wb-queue-1"]')).toBeNull();
    } finally {
      hub.destroy();
      dom.window.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* I.4 — Live motion CSS + driver behavior                                    */
/* -------------------------------------------------------------------------- */

function cssRuleFor(css: string, selectorNeedle: string): string {
  const parts = css.split('}');
  for (const part of parts) {
    if (part.includes(selectorNeedle)) return `${part}}`;
  }
  return '';
}

describe('I.4 live motion CSS rules', () => {
  it('removes the descendant capsule custom-prop reset and keeps root defaults', () => {
    expect(HUD_BASE_CSS).not.toMatch(/\[data-live-motion\][^{]*\.ag-capsule[^{]*\{[^}]*--agy-lm-/);
    expect(HUD_BASE_CSS).toContain(
      '[data-live-motion]{--agy-lm-hue:210deg;--agy-lm-glow:0;--agy-lm-pulse:0;--agy-lm-opacity:0;}',
    );
    expect(HUD_BASE_CSS).not.toContain('--agy-lm-angle');
  });

  it('renders the border rainbow with a full-coverage conic gradient, CSS compositor spin, and hue/glow filter', () => {
    const rule = cssRuleFor(HUD_BASE_CSS, '[data-live-motion] .ag-cap-rainbow::before{');
    expect(rule).toContain(
      'background-image:conic-gradient(from 0deg, #4285F4, #EA4335, #FBBC05, #34A853, #4285F4)',
    );
    expect(rule).toContain('background-size:100% 100%');
    expect(rule).toContain('transform:translate(-50%,-50%)');
    expect(rule).toContain('hue-rotate(var(--agy-lm-hue,210deg))');
    expect(rule).toContain('saturate(calc(0.85 + var(--agy-lm-glow,0) * 0.5))');
    expect(rule).toContain('brightness(calc(0.85 + var(--agy-lm-glow,0) * 0.4))');
    expect(rule).not.toContain('--agy-lm-sprite');
    expect(rule).not.toContain('--agy-lm-angle');
    expect(HUD_BASE_CSS).toContain(
      '[data-live-motion] .ag-cap-rainbow{display:block;opacity:var(--agy-lm-opacity,0);transition:none;contain:layout paint;}',
    );
    expect(HUD_BASE_CSS).toContain(
      '[data-live-motion="active"] .ag-cap-rainbow::before{animation:ag-cap-rainbow-spin 3s linear infinite !important;}',
    );
    expect(HUD_BASE_CSS).toContain(
      '[data-live-motion="paused"] .ag-cap-rainbow::before{animation:none !important;}',
    );
    const baseRule = cssRuleFor(HUD_BASE_CSS, '.ag-cap-rainbow{');
    expect(baseRule).toContain('overflow:hidden');
    expect(baseRule).not.toContain('transition:opacity');
    expect(HUD_BASE_CSS.indexOf('[data-live-motion] .ag-cap-rainbow{')).toBeGreaterThan(
      HUD_BASE_CSS.indexOf('.ag-cap-rainbow{display:none;}'),
    );
  });

  it('keeps orb/ring layers visible and state-driven under live motion', () => {
    const bloomRule = cssRuleFor(HUD_BASE_CSS, '[data-live-motion] .orb-glow-bloom,');
    expect(bloomRule).toContain('display:block');
    expect(bloomRule).toContain('opacity:var(--agy-lm-opacity,0)');
    expect(bloomRule).toContain('background-image:var(--agy-lm-sprite');

    const spotlightRule = cssRuleFor(
      HUD_BASE_CSS,
      '[data-live-motion] .orb-glow-spotlight,[data-live-motion] .orb-glow-rainbow',
    );
    expect(spotlightRule).toContain('display:block');
    expect(spotlightRule).toContain('opacity:var(--agy-lm-opacity,0)');

    const ringRule = cssRuleFor(HUD_BASE_CSS, '[data-live-motion] .orb-rainbow-ring,');
    expect(ringRule).toContain('display:block');
    expect(ringRule).toContain('opacity:var(--agy-lm-opacity,0)');
    expect(ringRule).toContain('filter:hue-rotate(var(--agy-lm-hue,210deg))');
    expect(ringRule).not.toContain('--agy-lm-sprite');
    expect(HUD_BASE_CSS.indexOf('[data-live-motion] .orb-rainbow-ring,')).toBeGreaterThan(
      HUD_BASE_CSS.indexOf('.orb-rainbow-ring{display:none;'),
    );

    const anomalyRule = cssRuleFor(
      HUD_BASE_CSS,
      '[data-live-motion] .orb-anomaly-ring,[data-live-motion] .orb-anomaly-orbit-glow',
    );
    expect(anomalyRule).toContain('display:block');
    expect(anomalyRule).toContain('opacity:var(--agy-lm-opacity,0)');
    expect(anomalyRule).toContain('filter:hue-rotate(var(--agy-lm-hue,210deg))');

    const coreRule = cssRuleFor(HUD_BASE_CSS, '[data-live-motion] .orb-core,');
    expect(coreRule).toContain('display:inline-flex');
    expect(coreRule).toContain('opacity:1');
  });

  it('restores parallel lane motion without putting lanes or rainbow into the animation-kill list', () => {
    const killNeedle = '[data-live-motion] .orb-glow-spotlight,';
    const killRule =
      HUD_BASE_CSS.split('}')
        .map((part) => `${part}}`)
        .find((part) => part.includes(killNeedle) && part.includes('animation:none !important')) ?? '';
    expect(killRule).toContain(killNeedle);
    expect(killRule).toContain('animation:none !important');
    expect(killRule).not.toContain('ag-cap-lanes');
    expect(killRule).not.toContain('ag-cap-rainbow');
    expect(HUD_BASE_CSS).toContain(
      '[data-live-motion="active"] .ag-capsule[data-state="parallel"] .ag-cap-lanes i{animation:ag-cap-lane-pulse 1.6s ease-in-out infinite;filter:hue-rotate(var(--agy-lm-hue,210deg));}',
    );
    expect(HUD_BASE_CSS).toContain(
      '[data-live-motion="paused"] .ag-cap-lanes i{animation:none !important;}',
    );
  });
});

interface LiveFixture {
  badge: HTMLElement;
  popover: HTMLElement;
  dock: HTMLElement;
  keystone: HTMLElement;
  capsule: HTMLElement;
  rainbow: HTMLElement;
  bloom: HTMLElement;
  spotlight: HTMLElement;
  glowRainbow: HTMLElement;
  ring: HTMLElement;
  anomalyRing: HTMLElement;
  anomalyOrbit: HTMLElement;
  core: HTMLElement;
}

interface LiveHarness {
  dom: JSDOM;
  win: Window & typeof globalThis & Record<string, unknown>;
  doc: Document;
  fixture: LiveFixture;
  driver: LiveMotionController;
  clock: { now: number };
  pending: Map<number, FrameRequestCallback>;
  stepFrame: (ts: number) => number;
}

const liveCleanups: Array<() => void> = [];

afterEach(() => {
  while (liveCleanups.length) {
    const fn = liveCleanups.pop()!;
    try {
      fn();
    } catch {
      /* ignore cleanup */
    }
  }
  vi.restoreAllMocks();
});

function makeLiveFixture(doc: Document): LiveFixture {
  const badge = doc.createElement('div');
  badge.id = 'agy-deepseek-hud';
  const capsule = doc.createElement('div');
  capsule.className = 'ag-capsule';
  capsule.setAttribute('data-state', 'running');
  const rainbow = doc.createElement('span');
  rainbow.className = 'ag-cap-rainbow';
  capsule.appendChild(rainbow);
  badge.appendChild(capsule);

  const popover = doc.createElement('div');
  popover.id = 'agy-deepseek-popover';
  const dock = doc.createElement('div');
  dock.className = 'agy-hub-dock';
  const keystone = doc.createElement('button');
  keystone.className = 'agy-hub-keystone agy-hub-dock-btn';
  keystone.setAttribute('data-running', 'true');
  const bloom = doc.createElement('span');
  bloom.className = 'orb-glow-bloom';
  const spotlight = doc.createElement('span');
  spotlight.className = 'orb-glow-spotlight';
  const glowRainbow = doc.createElement('span');
  glowRainbow.className = 'orb-glow-rainbow';
  const ring = doc.createElement('span');
  ring.className = 'orb-rainbow-ring';
  const anomalyRing = doc.createElement('span');
  anomalyRing.className = 'orb-anomaly-ring';
  const anomalyOrbit = doc.createElement('span');
  anomalyOrbit.className = 'orb-anomaly-orbit-glow';
  const core = doc.createElement('span');
  core.className = 'orb-core';
  keystone.append(bloom, spotlight, glowRainbow, ring, anomalyRing, anomalyOrbit, core);
  dock.appendChild(keystone);
  popover.appendChild(dock);
  doc.body.append(badge, popover);

  return {
    badge,
    popover,
    dock,
    keystone,
    capsule,
    rainbow,
    bloom,
    spotlight,
    glowRainbow,
    ring,
    anomalyRing,
    anomalyOrbit,
    core,
  };
}

function setupLive(options: { getBattery?: () => Promise<unknown> } = {}): LiveHarness {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { pretendToBeVisual: true });
  const win = dom.window as unknown as Window & typeof globalThis & Record<string, unknown>;
  const doc = dom.window.document;
  if (options.getBattery) {
    Object.defineProperty(win.navigator, 'getBattery', {
      configurable: true,
      value: options.getBattery,
    });
  }
  const pending = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  const clock = { now: 0 };
  win.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    const id = nextId++;
    pending.set(id, cb);
    return id;
  }) as unknown as typeof win.requestAnimationFrame;
  win.cancelAnimationFrame = ((id: number) => {
    pending.delete(id);
  }) as unknown as typeof win.cancelAnimationFrame;

  // Force CSS fallback mode: no canvas sprite needed for state/DOM assertions.
  const origCreate = doc.createElement.bind(doc);
  vi.spyOn(doc, 'createElement').mockImplementation(((tag: string, opts?: ElementCreationOptions) => {
    const el = origCreate(tag, opts);
    if (String(tag).toLowerCase() === 'canvas') {
      (el as HTMLCanvasElement).getContext = (() => null) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    }
    return el;
  }) as unknown as typeof doc.createElement);

  const fixture = makeLiveFixture(doc);
  const driver = createLiveMotion({
    win: win as unknown as Window,
    doc,
    reducedMotion: false,
    now: () => clock.now,
  });
  driver.attach({
    badge: fixture.badge,
    popover: fixture.popover,
    dock: fixture.dock,
    keystone: fixture.keystone,
  });

  const stepFrame = (ts: number): number => {
    clock.now = ts;
    const entries = Array.from(pending.entries());
    pending.clear();
    for (const [, cb] of entries) cb(ts);
    return entries.length;
  };

  liveCleanups.push(() => {
    try {
      driver.destroy();
    } catch {
      /* ignore */
    }
    try {
      dom.window.close();
    } catch {
      /* ignore */
    }
  });

  return {
    dom,
    win,
    doc,
    fixture,
    driver,
    clock,
    pending,
    stepFrame,
  };
}

function advanceLive(h: LiveHarness, frames: number, startTs = 0): number {
  const dt = 1000 / 60;
  let ts = startTs;
  for (let i = 0; i < frames; i++) {
    h.stepFrame(ts);
    ts += dt;
  }
  return ts;
}

function phaseInput(phase: LiveMotionInput['phase'], overrides: Partial<LiveMotionInput> = {}): LiveMotionInput {
  const anomalyLevel =
    phase === 'anomaly_high' ? 5 : phase === 'anomaly_low' ? 2 : phase === 'degraded' ? 1 : 0;
  return {
    phase,
    activeCount: phase === 'idle' ? 0 : 1,
    anomalyLevel,
    anomalyCount: anomalyLevel > 0 ? 1 : 0,
    routingLocked: false,
    hasPendingTodo: false,
    tokensPerSec: phase === 'idle' ? 0 : 100,
    ...overrides,
  };
}

describe('I.4 live motion driver state transitions and pause policy', () => {
  it('drives non-zero, phase-distinct hue/glow/opacity and active layers for every active phase', () => {
    const phases: Array<NonNullable<LiveMotionInput['phase']>> = [
      'running',
      'parallel',
      'waiting',
      'degraded',
      'anomaly_low',
      'anomaly_high',
    ];
    const hues = new Map<string, number>();

    for (const phase of phases) {
      const h = setupLive();
      h.clock.now = 0;
      h.driver.setState(phaseInput(phase));
      advanceLive(h, 40, 0);

      const hueRaw = h.fixture.badge.style.getPropertyValue('--agy-lm-hue');
      const glow = parseFloat(h.fixture.badge.style.getPropertyValue('--agy-lm-glow'));
      const opacity = parseFloat(h.fixture.badge.style.getPropertyValue('--agy-lm-opacity'));
      const pulse = parseFloat(h.fixture.badge.style.getPropertyValue('--agy-lm-pulse'));
      expect(hueRaw).toMatch(/^\d+deg$/);
      expect(glow).toBeGreaterThan(0);
      expect(opacity).toBeGreaterThan(0);
      expect(Number.isFinite(pulse)).toBe(true);

      // .ag-cap-rainbow is CSS-animated and must not be JS-mutated.
      expect(h.fixture.rainbow.getAttribute('style')).toBeNull();
      expect(h.fixture.rainbow.style.opacity).toBe('');
      expect(h.fixture.rainbow.style.getPropertyValue('--agy-lm-angle')).toBe('');
      // Layers are materialized/visible and driven via inline vars/styles.
      expect(parseFloat(h.fixture.bloom.style.opacity)).toBeGreaterThan(0);
      expect(parseFloat(h.fixture.spotlight.style.opacity)).toBeGreaterThan(0);
      expect(parseFloat(h.fixture.glowRainbow.style.opacity)).toBeGreaterThan(0);
      expect(parseFloat(h.fixture.anomalyRing.style.opacity)).toBeGreaterThan(0);
      expect(parseFloat(h.fixture.anomalyOrbit.style.opacity)).toBeGreaterThan(0);
      // .orb-rainbow-ring is opacity-driven by the root CSS var (no inline opacity write).
      const ringOpacity = Number.isNaN(parseFloat(h.fixture.ring.style.opacity))
        ? opacity
        : parseFloat(h.fixture.ring.style.opacity);
      expect(ringOpacity).toBeGreaterThan(0);
      expect(h.fixture.spotlight.style.transform).toMatch(/^rotate\(/);
      expect(h.fixture.ring.style.transform).toMatch(/^rotate\(/);
      expect(h.fixture.glowRainbow.style.transform).toMatch(/^rotate\(/);

      // Root attributes stay active across roots.
      expect(h.fixture.badge.getAttribute('data-live-motion')).toBe('active');
      expect(h.fixture.popover.getAttribute('data-live-motion')).toBe('active');
      expect(h.fixture.dock.getAttribute('data-live-motion')).toBe('active');
      expect(h.fixture.keystone.getAttribute('data-live-motion')).toBe('active');

      hues.set(phase, parseInt(hueRaw, 10));
    }

    // Every active phase produces a distinguishable hue bucket.
    expect(new Set(hues.values()).size).toBe(phases.length);
    expect(hues.get('running')!).toBeGreaterThanOrEqual(190);
    expect(hues.get('running')!).toBeLessThanOrEqual(270);
    expect(hues.get('parallel')!).toBeGreaterThan(hues.get('running')!);
    expect(hues.get('waiting')!).toBeGreaterThanOrEqual(30);
    expect(hues.get('waiting')!).toBeLessThanOrEqual(44);
    expect(hues.get('degraded')!).toBeGreaterThanOrEqual(20);
    expect(hues.get('degraded')!).toBeLessThanOrEqual(36);
    expect(hues.get('anomaly_low')!).toBeGreaterThanOrEqual(12);
    expect(hues.get('anomaly_low')!).toBeLessThanOrEqual(28);
    expect(hues.get('anomaly_high')!).toBeLessThanOrEqual(8);
  });

  it('rotates the orb spotlight faster in parallel than running while leaving the rainbow untouched', () => {
    const parseRotation = (transform: string): number => {
      const match = /^rotate\((-?\d+(?:\.\d+)?)deg\)$/.exec(transform);
      expect(match).not.toBeNull();
      return parseFloat(match![1]);
    };
    const measureDelta = (phase: 'running' | 'parallel'): number => {
      const h = setupLive();
      h.clock.now = 0;
      h.driver.setState(phaseInput(phase));
      let ts = advanceLive(h, 40, 0);
      const a1 = parseRotation(h.fixture.spotlight.style.transform);
      expect(Number.isFinite(a1)).toBe(true);
      ts = advanceLive(h, 5, ts);
      const a2 = parseRotation(h.fixture.spotlight.style.transform);
      expect(Number.isFinite(a2)).toBe(true);
      const delta = (a2 - a1 + 360) % 360;
      expect(h.pending.size).toBe(1);
      expect(h.fixture.rainbow.getAttribute('style')).toBeNull();
      expect(h.fixture.rainbow.style.getPropertyValue('--agy-lm-angle')).toBe('');
      return delta;
    };
    const runningDelta = measureDelta('running');
    const parallelDelta = measureDelta('parallel');
    expect(runningDelta).toBeGreaterThan(0);
    expect(parallelDelta).toBeGreaterThan(runningDelta);
  });

  it('animates border hue during idle/settled transitions before stopping cleanly', () => {
    const h = setupLive();
    h.clock.now = 0;
    h.driver.setState(phaseInput('running'));
    let ts = advanceLive(h, 40, 0);
    const activeHue = parseInt(h.fixture.badge.style.getPropertyValue('--agy-lm-hue'), 10);
    expect(activeHue).toBeGreaterThanOrEqual(190);

    // Running -> settled (subtle static hue 152deg, glow 0.12): fade transitions hue then stops.
    h.clock.now = ts;
    h.driver.setState(phaseInput('settled', { activeCount: 0, tokensPerSec: 0 }));
    const settledHues = new Set<string>();
    let steps = 0;
    const dt = 1000 / 60;
    while (h.pending.size > 0 && steps < 160) {
      h.stepFrame(ts);
      ts += dt;
      steps++;
      const v = h.fixture.badge.style.getPropertyValue('--agy-lm-hue');
      if (v) settledHues.add(v);
    }
    expect(h.pending.size).toBe(0);
    expect(h.driver.diagnostics.pausedReason).toBe('idle');
    expect(settledHues.size).toBeGreaterThan(1);
    expect(h.fixture.badge.style.getPropertyValue('--agy-lm-hue')).toBe('152deg');
    expect(parseFloat(h.fixture.badge.style.getPropertyValue('--agy-lm-glow'))).toBeCloseTo(0.12, 2);
    expect(parseFloat(h.fixture.badge.style.getPropertyValue('--agy-lm-opacity'))).toBe(0);
    expect(h.fixture.badge.getAttribute('data-live-motion')).toBe('paused');

    // Settled -> idle (default 210deg -> quantized 208deg): subtle transition still updates hue.
    h.clock.now = ts;
    h.driver.setState(phaseInput('idle', { activeCount: 0, anomalyLevel: 0, tokensPerSec: 0 }));
    const idleHues = new Set<string>();
    steps = 0;
    while (h.pending.size > 0 && steps < 160) {
      h.stepFrame(ts);
      ts += dt;
      steps++;
      const v = h.fixture.badge.style.getPropertyValue('--agy-lm-hue');
      if (v) idleHues.add(v);
    }
    expect(h.pending.size).toBe(0);
    expect(idleHues.size).toBeGreaterThan(1);
    expect(h.fixture.badge.style.getPropertyValue('--agy-lm-hue')).toBe('208deg');
    expect(parseFloat(h.fixture.badge.style.getPropertyValue('--agy-lm-glow'))).toBe(0);
    expect(parseFloat(h.fixture.badge.style.getPropertyValue('--agy-lm-opacity'))).toBe(0);
  });

  it('keeps frames running while visible and unfocused, and pauses only for hidden/reduced-motion', () => {
    const h = setupLive();
    h.driver.setState(phaseInput('running'));
    let ts = advanceLive(h, 5, 0);
    const framesBefore = h.driver.diagnostics.framesRendered;

    // Window blur + setFocused(false) must not freeze a visible HUD.
    h.win.dispatchEvent(new h.win.Event('blur'));
    h.driver.setFocused(false);
    expect(h.driver.diagnostics.pausedReason).toBe('none');
    expect(h.pending.size).toBe(1);
    expect(h.fixture.badge.getAttribute('data-live-motion')).toBe('active');
    ts = advanceLive(h, 3, ts);
    expect(h.driver.diagnostics.framesRendered).toBeGreaterThan(framesBefore);

    // State transitions still apply while unfocused.
    h.driver.setState(phaseInput('parallel', { activeCount: 2 }));
    ts = advanceLive(h, 40, ts);
    expect(parseInt(h.fixture.badge.style.getPropertyValue('--agy-lm-hue'), 10)).toBeGreaterThan(240);
    expect(h.pending.size).toBe(1);

    // Hidden pauses; unhide resumes even while unfocused.
    h.driver.setHidden(true);
    expect(h.driver.diagnostics.pausedReason).toBe('hidden');
    expect(h.pending.size).toBe(0);
    expect(h.fixture.badge.getAttribute('data-live-motion')).toBe('paused');
    h.driver.setHidden(false);
    expect(h.driver.diagnostics.pausedReason).toBe('none');
    expect(h.pending.size).toBe(1);
    expect(h.fixture.badge.getAttribute('data-live-motion')).toBe('active');

    // Reduced motion pauses; clearing resumes.
    h.driver.setReducedMotion(true);
    expect(h.driver.diagnostics.pausedReason).toBe('reduced-motion');
    expect(h.pending.size).toBe(0);
    expect(h.fixture.badge.getAttribute('data-live-motion')).toBe('paused');
    h.driver.setReducedMotion(false);
    expect(h.driver.diagnostics.pausedReason).toBe('none');
    expect(h.pending.size).toBe(1);
    expect(h.fixture.badge.getAttribute('data-live-motion')).toBe('active');
  });

  it('pauses for low discharging battery and resumes when no longer low-power', async () => {
    const listeners: Record<string, () => void> = {};
    const battery: {
      charging: boolean;
      level: number;
      addEventListener: (type: string, listener: () => void) => void;
      removeEventListener: () => void;
    } = {
      charging: false,
      level: 0.04,
      addEventListener: (type: string, listener: () => void) => {
        listeners[type] = listener;
      },
      removeEventListener: () => undefined,
    };
    const h = setupLive({ getBattery: () => Promise.resolve(battery) });
    await Promise.resolve();
    await Promise.resolve();

    h.driver.setState(phaseInput('running'));
    advanceLive(h, 2, 0);
    expect(h.driver.diagnostics.batteryLowPower).toBe(true);
    expect(h.driver.diagnostics.pausedReason).toBe('battery');
    expect(h.pending.size).toBe(0);
    expect(h.fixture.badge.getAttribute('data-live-motion')).toBe('paused');

    battery.charging = true;
    listeners.chargingchange?.();
    expect(h.driver.diagnostics.pausedReason).toBe('none');
    expect(h.pending.size).toBe(1);
    expect(h.fixture.badge.getAttribute('data-live-motion')).toBe('active');
  });

  it('keeps the steady frame path zero-allocation (no queries/elements/rules)', () => {
    const h = setupLive();
    h.driver.setState(phaseInput('running'));
    let ts = advanceLive(h, 30, 0);
    // Realign spies after attach; steady frames must not call DOM queries/createElement.
    vi.restoreAllMocks();
    const querySelectorSpy = vi.spyOn(h.doc, 'querySelector');
    const querySelectorAllSpy = vi.spyOn(h.doc, 'querySelectorAll');
    const createElementSpy = vi.spyOn(h.doc, 'createElement');
    const framesBefore = h.driver.diagnostics.framesRendered;
    ts = advanceLive(h, 6, ts);
    expect(h.driver.diagnostics.framesRendered).toBeGreaterThan(framesBefore);
    expect(querySelectorSpy).not.toHaveBeenCalled();
    expect(querySelectorAllSpy).not.toHaveBeenCalled();
    expect(createElementSpy).not.toHaveBeenCalled();
    expect(h.driver.diagnostics.styleRuleAdditions).toBe(0);
    expect(h.pending.size).toBe(1);
  });
});
