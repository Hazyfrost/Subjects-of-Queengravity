import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import type {
  HubPublicSnapshot,
  SubagentActivity,
  VisibleProviderSummary,
  Stats,
} from '../hud/types';
import { HUD_CSS } from '../hud/styles';
import { HUD_BASE_CSS } from '../hud/stylesBase';
import { buildCapsuleModel, renderCapsule } from '../hud/capsuleView';
import { renderSourceDock } from '../hud/sourceDock';
import {
  activeRoutingMode,
  renderOverviewHeader,
  renderOverviewPanel,
  renderRoutingModeToggle,
} from '../hud/overviewPanel';
import { renderHubPanel } from '../hud/providerCards';
import { createFloatingHub } from '../hud/floatingHub';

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
    ...overrides,
  };
}

function makeHub(overrides: Partial<Record<string, any>> = {}) {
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
  const ipc = {
    invoke: vi.fn(async (channel: string, ...args: unknown[]) => {
      if (overrides[channel] !== undefined) {
        return typeof overrides[channel] === 'function' ? overrides[channel](...args) : overrides[channel];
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
  const flush = async (ms = 25) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  };
  return { dom, win, hub, ipc, listeners, flush };
}

function cssRule(css: string, selectorPrefix: string): string {
  const escaped = selectorPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\{[^}]*\\}`));
  return match ? match[0] : '';
}

/* ------------------------------------------------------------------ */
/* §2.1 Incremental DOM patching (zero animation reset)                */
/* ------------------------------------------------------------------ */

describe('§2.1 Incremental DOM patching (zero animation reset)', () => {
  it('patches the mounted .ag-capsule element in place across badge updates', async () => {
    const { dom, hub, flush } = makeHub();
    await flush();

    const badge = dom.window.document.getElementById('agy-deepseek-hud')!;
    const capsule = badge.querySelector<HTMLElement>('.ag-capsule')!;
    expect(capsule).toBeTruthy();
    const rainbowLayer = capsule.querySelector('.ag-cap-rainbow');
    const borderSvg = capsule.querySelector('.ag-cap-border');
    expect(rainbowLayer).toBeTruthy();
    expect(borderSvg).toBeTruthy();

    const parallelSnapshot = makeSnapshot({
      errorAgentCount: 2,
      activeSubagents: [
        makeActivity({ id: 'run-1', totalTokens: 1200, tokensPerSec: 40 }),
        makeActivity({ id: 'run-2', totalTokens: 900, tokensPerSec: 25 }),
        makeActivity({ id: 'run-3', totalTokens: 400, tokensPerSec: 15 }),
      ],
      visualState: {
        phase: 'parallel',
        activeCount: 3,
        anomalyLevel: 0,
        anomalyCount: 0,
        routingLocked: true,
        hasPendingTodo: true,
      },
    });
    hub.setSnapshot(parallelSnapshot);

    const patched = badge.querySelector<HTMLElement>('.ag-capsule')!;
    expect(patched).toBe(capsule);
    expect(patched.querySelector('.ag-cap-rainbow')).toBe(rainbowLayer);
    expect(patched.querySelector('.ag-cap-border')).toBe(borderSvg);
    expect(patched.getAttribute('data-state')).toBe('parallel');
    expect(patched.getAttribute('data-concurrency')).toBe('3');
    expect(patched.getAttribute('data-lock')).toBe('true');
    expect(patched.getAttribute('data-todo')).toBe('true');
    expect(patched.querySelectorAll('.ag-cap-lanes i').length).toBe(3);
    expect(patched.querySelector('.ag-cap-label')!.textContent).toContain('80 tok/s');
    expect(patched.querySelector('.ag-cap-badge')!.textContent).toBe('2');

    const settledSnapshot = makeSnapshot({
      errorAgentCount: 0,
      visualState: {
        phase: 'settled',
        activeCount: 0,
        anomalyLevel: 0,
        anomalyCount: 0,
        routingLocked: false,
        hasPendingTodo: false,
        settledSeq: 9,
      },
    });
    hub.setSnapshot(settledSnapshot);

    const settled = badge.querySelector<HTMLElement>('.ag-capsule')!;
    expect(settled).toBe(capsule);
    expect(settled.getAttribute('data-state')).toBe('settled');
    expect(settled.getAttribute('data-settled-seq')).toBe('9');
    expect(settled.getAttribute('data-todo')).toBe('false');
    expect(settled.querySelectorAll('.ag-cap-lanes i').length).toBe(0);
    expect(settled.querySelector('.ag-cap-badge')!.textContent).toBe('');

    // Subsequent idle push clears settled-seq without remounting.
    hub.setSnapshot(
      makeSnapshot({
        errorAgentCount: 0,
        visualState: {
          phase: 'idle',
          activeCount: 0,
          anomalyLevel: 0,
          anomalyCount: 0,
          routingLocked: false,
          hasPendingTodo: false,
        },
      }),
    );
    expect(badge.querySelector<HTMLElement>('.ag-capsule')).toBe(capsule);
    expect(capsule.hasAttribute('data-settled-seq')).toBe(false);
    hub.destroy();
    dom.window.close();
  });

  it('preserves the mounted .agy-hub-keystone element and its orb layers across hub:state pushes', async () => {
    const { dom, hub, flush } = makeHub();
    await flush();

    const popover = dom.window.document.getElementById('agy-deepseek-popover')!;
    const keystone = popover.querySelector<HTMLButtonElement>('button.agy-hub-keystone')!;
    expect(keystone).toBeTruthy();
    const bloom = keystone.querySelector('.orb-glow-bloom');
    const spotlight = keystone.querySelector('.orb-glow-spotlight');
    const glowRainbow = keystone.querySelector('.orb-glow-rainbow');
    const ring = keystone.querySelector('.orb-rainbow-ring');
    const core = keystone.querySelector('.orb-core');
    expect(bloom).toBeTruthy();
    expect(spotlight).toBeTruthy();
    expect(glowRainbow).toBeTruthy();
    expect(ring).toBeTruthy();
    expect(core).toBeTruthy();

    const runningSnapshot = makeSnapshot({
      activeSubagents: [
        makeActivity({ id: 'r1', tokensPerSec: 30 }),
        makeActivity({ id: 'r2', tokensPerSec: 20 }),
        makeActivity({ id: 'r3', tokensPerSec: 10 }),
      ],
      visualState: {
        phase: 'parallel',
        activeCount: 3,
        anomalyLevel: 0,
        anomalyCount: 0,
        routingLocked: true,
        hasPendingTodo: false,
      },
    });
    hub.setSnapshot(runningSnapshot);

    const sameKeystone = popover.querySelector<HTMLButtonElement>('button.agy-hub-keystone')!;
    expect(sameKeystone).toBe(keystone);
    expect(sameKeystone.querySelector('.orb-glow-bloom')).toBe(bloom);
    expect(sameKeystone.querySelector('.orb-glow-spotlight')).toBe(spotlight);
    expect(sameKeystone.querySelector('.orb-glow-rainbow')).toBe(glowRainbow);
    expect(sameKeystone.querySelector('.orb-rainbow-ring')).toBe(ring);
    expect(sameKeystone.querySelector('.orb-core')).toBe(core);
    expect(sameKeystone.getAttribute('data-running')).toBe('true');
    expect(sameKeystone.getAttribute('data-concurrency')).toBe('3');
    expect(sameKeystone.getAttribute('data-anomaly')).toBeNull();
    expect(sameKeystone.querySelectorAll('.hub-dots .hub-dot').length).toBe(3);

    // Same concurrency push keeps the hub-dots subtree mounted too.
    const dotsBefore = sameKeystone.querySelector('.hub-dots');
    hub.setSnapshot(
      makeSnapshot({
        activeSubagents: [
          makeActivity({ id: 'r1', tokensPerSec: 33 }),
          makeActivity({ id: 'r2', tokensPerSec: 22 }),
          makeActivity({ id: 'r3', tokensPerSec: 11 }),
        ],
        visualState: {
          phase: 'parallel',
          activeCount: 3,
          anomalyLevel: 0,
          anomalyCount: 0,
          routingLocked: true,
          hasPendingTodo: false,
        },
      }),
    );
    expect(popover.querySelector('button.agy-hub-keystone')).toBe(keystone);
    expect(keystone.querySelector('.hub-dots')).toBe(dotsBefore);

    // Anomaly priority patches data-anomaly and removes dots in place.
    hub.setSnapshot(
      makeSnapshot({
        visualState: {
          phase: 'anomaly_high',
          activeCount: 0,
          anomalyLevel: 5,
          anomalyCount: 2,
          routingLocked: false,
          hasPendingTodo: false,
        },
      }),
    );
    expect(popover.querySelector('button.agy-hub-keystone')).toBe(keystone);
    expect(keystone.getAttribute('data-running')).toBe('false');
    expect(keystone.getAttribute('data-concurrency')).toBe('0');
    expect(keystone.getAttribute('data-anomaly')).toBe('high');
    expect(keystone.querySelector('.hub-dots')).toBeNull();

    // Clearing anomaly removes data-anomaly in place.
    hub.setSnapshot(
      makeSnapshot({
        visualState: {
          phase: 'idle',
          activeCount: 0,
          anomalyLevel: 0,
          anomalyCount: 0,
          routingLocked: false,
          hasPendingTodo: false,
        },
      }),
    );
    expect(popover.querySelector('button.agy-hub-keystone')).toBe(keystone);
    expect(keystone.getAttribute('data-anomaly')).toBeNull();
    hub.destroy();
    dom.window.close();
  });
});

/* ------------------------------------------------------------------ */
/* §2.2 Capsule redesign                                               */
/* ------------------------------------------------------------------ */

describe('§2.2 Capsule redesign (white surface, rainbow border, tok/s, no brackets)', () => {
  it('uses a white surface in light mode, clean dark surface in dark mode, and no invert block', () => {
    for (const css of [HUD_BASE_CSS, HUD_CSS]) {
      expect(css).toContain('--ag-cap-run-bg:#ffffff');
      expect(css).toContain('--ag-cap-run-fg:#18181b');
      expect(css).toContain('--ag-cap-run-bg:#27272a');
      expect(css).not.toContain('--ag-cap-invert-bg');
      expect(css).not.toContain('background:var(--ag-cap-invert-bg)');
      expect(css).not.toContain('.ag-capsule[data-lock="true"]::before');
      expect(css).not.toContain('.ag-capsule[data-lock="true"]::after');
    }
  });

  it('renders a GPU-composited Google 4-color flowing rainbow border for running/parallel', () => {
    for (const css of [HUD_BASE_CSS, HUD_CSS]) {
      expect(css).toContain('conic-gradient(from 0deg, #4285F4, #EA4335, #FBBC05, #34A853, #4285F4)');
      expect(css).toContain('.ag-cap-rainbow{');
      expect(css).toContain('mask-composite:exclude');
      expect(css).toContain('.ag-cap-rainbow::before{');
      expect(css).toContain('animation:ag-cap-rainbow-spin 3s linear infinite');
      expect(css).toContain('will-change:transform');
      expect(css).toContain(
        '.ag-capsule[data-state="running"] .ag-cap-rainbow,.ag-capsule[data-state="parallel"] .ag-cap-rainbow{opacity:1;}',
      );
    }
    const keyframeBlocks = HUD_BASE_CSS.match(/@keyframes\s+[\w-]+\{(?:[^{}]|\{[^{}]*\})*\}/g) ?? [];
    expect(keyframeBlocks.length).toBeGreaterThan(0);
    for (const block of keyframeBlocks) expect(block).not.toContain('blur(');
  });

  it('replaces "Run xx / Day yy" with live tok/s rate and emits no square brackets', () => {
    const snap = makeSnapshot({
      activeSubagents: [
        makeActivity({ id: 'live-1', status: 'running', totalTokens: 1800, tokensPerSec: 42 }),
      ],
      tokensPerSec: 42,
      visualState: {
        phase: 'running',
        activeCount: 1,
        anomalyLevel: 0,
        anomalyCount: 0,
        routingLocked: true,
        hasPendingTodo: false,
      },
    });

    const html = renderCapsule({ stats: makeStats(), snapshot: snap, flash: null, now: 1000 });
    expect(html).toContain('42 tok/s');
    expect(html).toContain('ag-cap-rainbow');
    expect(html).not.toContain('Run ');
    expect(html).not.toContain('/ Day ');
    expect(html).not.toContain('[');
    expect(html).not.toContain(']');

    const model = buildCapsuleModel({
      stats: makeStats(),
      snapshot: snap,
      flash: null,
      now: 1000,
      theme: 'light',
    });
    expect(model).toBeTruthy();
    expect(model!.phase).toBe('running');
    expect(model!.concurrency).toBe(1);
    expect(model!.locked).toBe(true);
    expect(model!.labelHtml).toContain('42 tok/s');
    expect(model!.html).toContain('42 tok/s');

    const idleHtml = renderCapsule({
      stats: makeStats(),
      snapshot: makeSnapshot(),
      flash: null,
      now: 1000,
    });
    expect(idleHtml).toContain('0 tok/s');
    expect(idleHtml).not.toContain('Run ');
  });
});

/* ------------------------------------------------------------------ */
/* §2.3 Provider list alignment                                        */
/* ------------------------------------------------------------------ */

describe('§2.3 Provider list icon/name horizontal alignment', () => {
  it('uses flex row align-center layout for .agy-hub-prov-row and .agy-hub-prov-main', () => {
    expect(HUD_CSS).toContain(
      '.agy-hub-prov-row{display:flex;flex-direction:row;align-items:center;gap:8px;min-width:0;',
    );
    expect(HUD_CSS).toContain(
      '.agy-hub-prov-main{display:flex;flex-direction:row;align-items:center;gap:8px;min-width:0;',
    );
    const rowHtml = renderOverviewPanel({
      stats: makeStats(),
      snapshot: makeSnapshot(),
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'overview',
    });
    const dom = new JSDOM(`<body>${rowHtml}</body>`);
    const rows = Array.from(dom.window.document.querySelectorAll('.agy-hub-prov-main'));
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.querySelector('.agy-hub-icon-slot')).toBeTruthy();
      expect(row.querySelector('.agy-hub-prov-name')).toBeTruthy();
    }
  });
});

/* ------------------------------------------------------------------ */
/* §2.4 Subagent Hub circular button GPU polar-synced rainbow bloom    */
/* ------------------------------------------------------------------ */

describe('§2.4 Subagent Hub GPU polar-synced rainbow bloom', () => {
  it('mounts bloom -> spotlight -> rainbow, outer ring and core; removes old hub-orbit', () => {
    const providers = [
      makeProvider({ id: 'deepseek', label: 'DeepSeek' }),
      makeProvider({ id: 'workbuddy', label: 'WorkBuddy', category: 'cli' }),
    ];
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
    const dom = new JSDOM(`<body>${html}</body>`);
    const keystone = dom.window.document.querySelector('button.agy-hub-keystone')!;
    expect(keystone).toBeTruthy();
    expect(keystone.getAttribute('data-running')).toBe('true');
    expect(keystone.getAttribute('data-concurrency')).toBe('2');

    const bloom = keystone.querySelector('.orb-glow-bloom')!;
    const spotlight = keystone.querySelector('.orb-glow-spotlight')!;
    const glowRainbow = keystone.querySelector('.orb-glow-rainbow')!;
    const ring = keystone.querySelector('.orb-rainbow-ring')!;
    const core = keystone.querySelector('.orb-core')!;
    expect(bloom).toBeTruthy();
    expect(spotlight).toBeTruthy();
    expect(glowRainbow).toBeTruthy();
    expect(ring).toBeTruthy();
    expect(core).toBeTruthy();
    expect(bloom.contains(spotlight)).toBe(true);
    expect(spotlight.contains(glowRainbow)).toBe(true);
    expect(keystone.querySelector('.hub-orbit')).toBeNull();
    expect(keystone.querySelector('.hub-rainbow-ring')).toBeNull();
    expect(html).not.toContain('hub-orbit');
    expect(core.querySelector('.agy-hub-keystone-shape')).toBeTruthy();
    expect(core.querySelector('svg.agy-hub-keystone-svg')).toBeTruthy();
    expect(core.querySelector('.hub-glyph .agy-hub-icon-slot')).toBeTruthy();

    for (const css of [HUD_BASE_CSS, HUD_CSS]) {
      expect(css).not.toContain('.hub-orbit');
      expect(css).not.toContain('hub-orbit-flow');
      expect(css).not.toContain('agy-hub-orbit');
      expect(css).not.toContain('--hub-orbit');
      expect(css).toContain(
        '--orb-rainbow: conic-gradient(from 0deg, #4285F4, #EA4335, #FBBC05, #34A853, #4285F4)',
      );
    }
  });

  it('locks polar-synced angular velocities and animates purely via GPU transforms', () => {
    const bloomRule = cssRule(HUD_BASE_CSS, '.orb-glow-bloom');
    expect(bloomRule).toContain('inset:-7px');
    // Contract v1 §C: the dynamic blur was removed from active glow layers;
    // the bloom now uses the pre-baked low-res sprite (no filter blur).
    expect(bloomRule).not.toContain('filter:blur(');
    expect(bloomRule).toContain('opacity:0');
    expect(bloomRule).toContain('transition:opacity 240ms ease');
    expect(bloomRule).toContain('z-index:0');
    expect(bloomRule).toContain('pointer-events:none');
    expect(HUD_BASE_CSS).toContain(
      '.agy-hub-keystone[data-running="true"] .orb-glow-bloom{opacity:0.92;}',
    );

    const spotlightRule = cssRule(HUD_BASE_CSS, '.orb-glow-spotlight');
    expect(spotlightRule).toContain('conic-gradient(');
    expect(spotlightRule).toContain('mask:');
    expect(spotlightRule).toContain('animation:orb-spin-cw 2s linear infinite');
    expect(spotlightRule).toContain('will-change:transform');

    const glowRainbowRule = cssRule(HUD_BASE_CSS, '.orb-glow-rainbow');
    expect(glowRainbowRule).toContain('background:var(--orb-rainbow)');
    expect(glowRainbowRule).toContain('animation:orb-spin-ccw 4s linear infinite');
    expect(glowRainbowRule).toContain('will-change:transform');

    const ringRule = cssRule(HUD_BASE_CSS, '.orb-rainbow-ring');
    expect(ringRule).toContain('background:var(--orb-rainbow)');
    expect(ringRule).toContain('animation:orb-spin-cw 4s linear infinite');
    expect(ringRule).toContain('will-change:transform');
    expect(ringRule).toContain('z-index:1');
    expect(ringRule).toContain('pointer-events:none');

    const coreRule = cssRule(HUD_BASE_CSS, '.orb-core');
    expect(coreRule).toContain('inset:2px');
    expect(coreRule).toContain('border-radius:50%');
    expect(coreRule).toContain('z-index:2');

    expect(HUD_BASE_CSS).toContain(
      '@keyframes orb-spin-cw{from{transform:rotate(0deg);}to{transform:rotate(360deg);}}',
    );
    expect(HUD_BASE_CSS).toContain(
      '@keyframes orb-spin-ccw{from{transform:rotate(0deg);}to{transform:rotate(-360deg);}}',
    );

    // Phase-lock math: outer +1/4 rev/s (cw 4s), spotlight +1/2 rev/s (cw 2s),
    // inner relative -1/4 rev/s (ccw 4s) => world angle +1/4 rev/s matches outer ring.
    expect(1 / 4 - 1 / 2).toBe(-1 / 4);

    // Anomaly red priority + light/dark compatibility preserved.
    expect(HUD_BASE_CSS).toContain(
      '.agy-hub-keystone[data-anomaly="high"] .orb-rainbow-ring{opacity:0;animation:none;}',
    );
    expect(HUD_BASE_CSS).toContain(
      '.agy-hub-keystone[data-anomaly="high"] .orb-glow-bloom{opacity:0;}',
    );
    expect(HUD_BASE_CSS).toContain(
      '.agy-hub-keystone[data-anomaly="high"] .agy-hub-keystone-shape{',
    );
    expect(HUD_BASE_CSS).toContain('--hub-fill:rgba(255,255,255,0.95)');
    expect(HUD_BASE_CSS).toContain('--hub-fill:rgba(68,72,86,0.96)');

    const keyframeBlocks = HUD_BASE_CSS.match(/@keyframes\s+[\w-]+\{(?:[^{}]|\{[^{}]*\})*\}/g) ?? [];
    for (const block of keyframeBlocks) expect(block).not.toContain('blur(');
  });
});

/* ------------------------------------------------------------------ */
/* §2.5 Restore Locked | Agent Auto toggle in Overview header          */
/* ------------------------------------------------------------------ */

describe('§2.5 Restore Locked | Agent Auto toggle in Overview header', () => {
  it('renders Locked | Agent Auto toggle alongside Free First ⇄ Workhorse tier switch', () => {
    const autoSnap = makeSnapshot({
      state: {
        ...makeSnapshot().state,
        routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      },
    });
    expect(activeRoutingMode(autoSnap)).toBe('auto');
    const autoToggle = renderRoutingModeToggle(autoSnap);
    expect(autoToggle).toContain('data-agy-hub-control="routing-mode"');
    expect(autoToggle).toContain('data-agy-hub-value="locked"');
    expect(autoToggle).toContain('data-agy-hub-value="auto"');
    expect(autoToggle).toContain('Locked');
    expect(autoToggle).toContain('Agent Auto');
    expect(autoToggle).toContain('data-agy-active-mode="auto"');
    expect(autoToggle).toContain('transform:translateX(100%)');

    const header = renderOverviewHeader({
      stats: makeStats(),
      snapshot: autoSnap,
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'overview',
    });
    expect(header).toContain('data-agy-hub-control="routing-mode"');
    expect(header).toContain('data-agy-hub-value="locked"');
    expect(header).toContain('data-agy-hub-value="auto"');
    expect(header).toContain('Locked');
    expect(header).toContain('Agent Auto');
    expect(header).toContain('agy-hub-tier-toggle');
    expect(header).toContain('Free First');
    expect(header).toContain('Workhorse');
    expect(header).toContain('data-agy-hub-control="tier" data-agy-hub-value="free_first"');
    expect(header).toContain('data-agy-hub-control="tier" data-agy-hub-value="cheap_workhorse"');

    const lockedSnap = makeSnapshot({
      state: {
        ...makeSnapshot().state,
        routing: { allowAgentPickEngine: false, lockedTarget: 'deepseek' },
      },
    });
    expect(activeRoutingMode(lockedSnap)).toBe('locked');
    const lockedToggle = renderRoutingModeToggle(lockedSnap);
    expect(lockedToggle).toContain('data-agy-active-mode="locked"');
    expect(lockedToggle).toContain('aria-pressed="true">Locked<');
    expect(lockedToggle).toContain('aria-pressed="false">Agent Auto<');
    expect(lockedToggle).toContain('transform:translateX(0)');

    const panelHtml = renderHubPanel({
      stats: makeStats(),
      snapshot: autoSnap,
      subagentConfig: null,
      now: Date.now(),
      selectedProviderId: 'overview',
    });
    expect(panelHtml).toContain('data-agy-hub-control="routing-mode"');
    expect(panelHtml).toContain('agy-hub-tier-toggle');

    expect(HUD_CSS).toContain('.agy-hub-routing-mode{');
    expect(HUD_CSS).toContain('.agy-hub-mode-thumb{');
    expect(HUD_CSS).toContain('.agy-hub-mode-option{');
    expect(HUD_CSS).toContain('.agy-hub-routing-mode[data-agy-active-mode="auto"] .agy-hub-mode-thumb{transform:translateX(100%);}');
  });

  it('dispatches hub:set-routing when clicking Locked / Agent Auto controls', async () => {
    const { dom, hub, ipc, flush } = makeHub({
      'hub:get-state': () => {
        const snap = makeSnapshot();
        snap.state.routing = { allowAgentPickEngine: true, lockedTarget: 'deepseek' };
        return snap;
      },
      'hub:set-routing': () => ({ success: true }),
    });
    await flush();

    const popover = dom.window.document.getElementById('agy-deepseek-popover')!;
    const overviewBtn = popover.querySelector<HTMLElement>(
      'button.agy-hub-keystone[data-agy-hub-control="select-provider"][data-agy-hub-value="overview"]',
    )!;
    expect(overviewBtn).toBeTruthy();
    overviewBtn.click();
    await flush();

    const lockBtn = popover.querySelector<HTMLElement>(
      '[data-agy-hub-control="routing-mode"][data-agy-hub-value="locked"]',
    )!;
    expect(lockBtn).toBeTruthy();
    lockBtn.click();
    await flush();
    expect(ipc.invoke).toHaveBeenCalledWith('hub:set-routing', {
      allowAgentPickEngine: false,
      lockedTarget: 'deepseek',
    });

    const autoBtn = popover.querySelector<HTMLElement>(
      '[data-agy-hub-control="routing-mode"][data-agy-hub-value="auto"]',
    )!;
    expect(autoBtn).toBeTruthy();
    autoBtn.click();
    await flush();
    expect(ipc.invoke).toHaveBeenCalledWith('hub:set-routing', { allowAgentPickEngine: true });

    hub.destroy();
    dom.window.close();
  });

  it('defaults Locked to free_first when routing is Agent Auto with no tier target', async () => {
    const { dom, hub, ipc, flush } = makeHub({
      'hub:get-state': () => {
        const snap = makeSnapshot();
        snap.state.routing = { allowAgentPickEngine: true, lockedTarget: 'auto' };
        return snap;
      },
      'hub:set-routing': () => ({ success: true }),
    });
    await flush();

    const popover = dom.window.document.getElementById('agy-deepseek-popover')!;
    popover
      .querySelector<HTMLElement>(
        'button.agy-hub-keystone[data-agy-hub-control="select-provider"][data-agy-hub-value="overview"]',
      )!
      .click();
    await flush();
    popover
      .querySelector<HTMLElement>('[data-agy-hub-control="routing-mode"][data-agy-hub-value="locked"]')!
      .click();
    await flush();
    expect(ipc.invoke).toHaveBeenCalledWith('hub:set-routing', {
      allowAgentPickEngine: false,
      lockedTarget: 'free_first',
    });
    expect(ipc.invoke).not.toHaveBeenCalledWith(
      'hub:set-routing',
      expect.objectContaining({ lockedTarget: 'deepseek' }),
    );

    const tierBtn = popover.querySelector<HTMLElement>(
      '[data-agy-hub-control="tier"][data-agy-hub-value="cheap_workhorse"]',
    )!;
    expect(tierBtn).toBeTruthy();
    tierBtn.click();
    await flush();
    expect(ipc.invoke).toHaveBeenCalledWith('hub:set-routing', {
      allowAgentPickEngine: false,
      lockedTarget: 'cheap_workhorse',
    });

    hub.destroy();
    dom.window.close();
  });

  it('preserves a valid tier target when switching from Agent Auto to Locked', async () => {
    const { dom, hub, ipc, flush } = makeHub({
      'hub:get-state': () => {
        const snap = makeSnapshot();
        snap.state.routing = { allowAgentPickEngine: true, lockedTarget: 'cheap_workhorse' };
        return snap;
      },
      'hub:set-routing': () => ({ success: true }),
    });
    await flush();

    const popover = dom.window.document.getElementById('agy-deepseek-popover')!;
    popover
      .querySelector<HTMLElement>(
        'button.agy-hub-keystone[data-agy-hub-control="select-provider"][data-agy-hub-value="overview"]',
      )!
      .click();
    await flush();
    popover
      .querySelector<HTMLElement>('[data-agy-hub-control="routing-mode"][data-agy-hub-value="locked"]')!
      .click();
    await flush();
    expect(ipc.invoke).toHaveBeenCalledWith('hub:set-routing', {
      allowAgentPickEngine: false,
      lockedTarget: 'cheap_workhorse',
    });

    hub.destroy();
    dom.window.close();
  });
});
