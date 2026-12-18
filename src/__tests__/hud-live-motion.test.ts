import { afterEach, describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import {
  createLiveMotion,
  interpolateLiveMotion,
  interpolateLiveMotionHue,
  LIVE_MOTION_STEADY_FPS,
  LIVE_MOTION_TABLES,
  LIVE_MOTION_TRANSITION_MS,
  mapLiveMotionTargets,
  type LiveMotionController,
  type LiveMotionInput,
  type LiveMotionTargets,
} from '../hud/liveMotion';
import { HUD_BASE_CSS } from '../hud/stylesBase';
import { HUD_CSS } from '../hud/styles';

/* -------------------------------------------------------------------------- */
/* Harness                                                                    */
/* -------------------------------------------------------------------------- */

interface MockCanvas2D {
  created: HTMLCanvasElement[];
  createElementSpy: ReturnType<typeof vi.spyOn>;
  getContext: ReturnType<typeof vi.fn>;
  toDataURL: ReturnType<typeof vi.fn>;
  ctx: Record<string, unknown>;
}

function installMockCanvas(doc: Document): MockCanvas2D {
  const created: HTMLCanvasElement[] = [];
  const ctx: Record<string, unknown> = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    clearRect: vi.fn(),
    fillRect: vi.fn(),
    beginPath: vi.fn(),
    arc: vi.fn(),
    stroke: vi.fn(),
    createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
  };
  const getContext = vi.fn(() => ctx as unknown as CanvasRenderingContext2D);
  const toDataURL = vi.fn(() => 'data:image/png;base64,QUFB');
  const origCreate = doc.createElement.bind(doc);
  const createElementSpy = vi.spyOn(doc, 'createElement').mockImplementation(((
    tag: string,
    options?: ElementCreationOptions,
  ) => {
    const el = origCreate(tag, options);
    if (String(tag).toLowerCase() === 'canvas') {
      const canvas = el as HTMLCanvasElement;
      created.push(canvas);
      canvas.getContext = getContext as unknown as typeof canvas.getContext;
      canvas.toDataURL = toDataURL as unknown as typeof canvas.toDataURL;
    }
    return el;
  }) as unknown as typeof doc.createElement);
  return { created, createElementSpy, getContext, toDataURL, ctx };
}

function installNullCanvasContext(doc: Document): {
  createElementSpy: ReturnType<typeof vi.spyOn>;
  getContext: ReturnType<typeof vi.fn>;
  created: HTMLCanvasElement[];
} {
  const created: HTMLCanvasElement[] = [];
  const origCreate = doc.createElement.bind(doc);
  const getContext = vi.fn(() => null);
  const createElementSpy = vi.spyOn(doc, 'createElement').mockImplementation(((
    tag: string,
    options?: ElementCreationOptions,
  ) => {
    const el = origCreate(tag, options);
    if (String(tag).toLowerCase() === 'canvas') {
      const canvas = el as HTMLCanvasElement;
      created.push(canvas);
      canvas.getContext = getContext as unknown as typeof canvas.getContext;
    }
    return el;
  }) as unknown as typeof doc.createElement);
  return { createElementSpy, getContext, created };
}

interface Fixture {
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
}

function makeFixture(doc: Document): Fixture {
  const badge = doc.createElement('div');
  badge.id = 'agy-deepseek-hud';

  const capsule = doc.createElement('div');
  capsule.className = 'ag-capsule';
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
  keystone.append(bloom, spotlight, glowRainbow, ring, anomalyRing, anomalyOrbit);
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
  };
}

interface Harness {
  dom: JSDOM;
  win: Window & typeof globalThis & Record<string, unknown>;
  doc: Document;
  fixture: Fixture;
  driver: LiveMotionController;
  clock: { now: number };
  pending: Map<number, FrameRequestCallback>;
  rafCalls: () => number;
  cancelCalls: () => number;
  stepFrame: (ts: number) => number;
  destroy: () => void;
}

const activeCleanups: Array<() => void> = [];

afterEach(() => {
  while (activeCleanups.length) {
    const fn = activeCleanups.pop()!;
    try {
      fn();
    } catch {
      /* ignore cleanup */
    }
  }
});

function setup(
  options: {
    reducedMotion?: boolean;
    useReducedMotionOption?: boolean;
    canvas?: 'mock' | 'fallback';
    now?: () => number;
  } = {},
): Harness & { mockCanvas?: MockCanvas2D } {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    pretendToBeVisual: true,
  });
  const win = dom.window as unknown as Window & typeof globalThis & Record<string, unknown>;
  const doc = dom.window.document;
  const pending = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  let rafCalls = 0;
  let cancelCalls = 0;
  const clock = { now: 0 };
  win.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    rafCalls++;
    const id = nextId++;
    pending.set(id, cb);
    return id;
  }) as unknown as typeof win.requestAnimationFrame;
  win.cancelAnimationFrame = ((id: number) => {
    cancelCalls++;
    pending.delete(id);
  }) as unknown as typeof win.cancelAnimationFrame;

  const mockCanvas =
    options.canvas === 'fallback' ? undefined : installMockCanvas(doc);
  if (options.canvas === 'fallback') installNullCanvasContext(doc);

  const fixture = makeFixture(doc);
  const useOption = options.useReducedMotionOption !== false;
  const driver = createLiveMotion({
    win: win as unknown as Window,
    doc,
    ...(useOption ? { reducedMotion: options.reducedMotion ?? false } : {}),
    now: options.now ?? (() => clock.now),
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
      driver.destroy();
    } catch {
      /* ignore */
    }
    try {
      dom.window.close();
    } catch {
      /* ignore */
    }
  };
  activeCleanups.push(destroy);

  return {
    dom,
    win,
    doc,
    fixture,
    driver,
    clock,
    pending,
    rafCalls: () => rafCalls,
    cancelCalls: () => cancelCalls,
    stepFrame,
    destroy,
    mockCanvas,
  };
}

const runningInput: LiveMotionInput = {
  phase: 'running',
  activeCount: 1,
  anomalyLevel: 0,
  anomalyCount: 0,
  routingLocked: false,
  hasPendingTodo: false,
  tokensPerSec: 100,
};

const idleInput: LiveMotionInput = {
  phase: 'idle',
  activeCount: 0,
  anomalyLevel: 0,
  anomalyCount: 0,
  routingLocked: false,
  hasPendingTodo: false,
  tokensPerSec: 0,
};

/* -------------------------------------------------------------------------- */
/* Pure mapping + math                                                        */
/* -------------------------------------------------------------------------- */

describe('liveMotion pure target mapping', () => {
  const base: LiveMotionInput = {
    activeCount: 1,
    anomalyLevel: 0,
    routingLocked: false,
    hasPendingTodo: false,
    tokensPerSec: 50,
  };

  it('maps idle and settled to static/paused targets with zero flow and pulse', () => {
    const idle = mapLiveMotionTargets({ ...idleInput, activeCount: 4, hasPendingTodo: true });
    expect(idle.phase).toBe('idle');
    expect(idle.active).toBe(false);
    expect(idle.flowSpeed).toBe(0);
    expect(idle.pulseAmp).toBe(0);
    expect(idle.pulseHz).toBe(0);
    expect(idle.opacity).toBe(0);
    expect(idle.glow).toBe(0);

    const settled = mapLiveMotionTargets({
      ...idleInput,
      phase: 'settled',
      activeCount: 3,
      anomalyLevel: 6,
      routingLocked: true,
      hasPendingTodo: true,
    });
    expect(settled.phase).toBe('settled');
    expect(settled.active).toBe(false);
    expect(settled.flowSpeed).toBe(0);
    expect(settled.pulseAmp).toBe(0);
    expect(settled.pulseHz).toBe(0);
    expect(settled.opacity).toBe(0);
    expect(settled.hue).toBe(152);
    expect(settled.glow).toBeGreaterThan(0);
    expect(settled.glow).toBeLessThan(0.2);
  });

  it('maps running to cool cyan-violet flow scaled by tokensPerSec and activity', () => {
    const slow = mapLiveMotionTargets({ ...base, phase: 'running', tokensPerSec: 0, activeCount: 0 });
    const fast = mapLiveMotionTargets({ ...base, phase: 'running', tokensPerSec: 150, activeCount: 0 });
    const faster = mapLiveMotionTargets({
      ...base,
      phase: 'running',
      tokensPerSec: 150,
      activeCount: 0,
      activity: 1,
    });

    expect(slow.active).toBe(true);
    expect(slow.flowSpeed).toBeGreaterThan(0);
    expect(fast.flowSpeed).toBeGreaterThan(slow.flowSpeed);
    expect(faster.flowSpeed).toBeGreaterThan(fast.flowSpeed);
    expect(slow.hue).toBeGreaterThanOrEqual(190);
    expect(slow.hue).toBeLessThanOrEqual(270);
    expect(fast.hue).toBeGreaterThanOrEqual(slow.hue);
    expect(fast.hue).toBeLessThanOrEqual(270);
    expect(slow.opacity).toBeGreaterThan(0.8);
  });

  it('maps parallel to faster/deeper hue than running, waiting to amber slow flow', () => {
    const running = mapLiveMotionTargets({ ...base, phase: 'running', tokensPerSec: 100, activeCount: 2 });
    const parallel = mapLiveMotionTargets({
      ...base,
      phase: 'parallel',
      tokensPerSec: 100,
      activeCount: 2,
    });
    expect(parallel.active).toBe(true);
    expect(parallel.flowSpeed).toBeGreaterThan(running.flowSpeed);
    expect(parallel.hue).toBeGreaterThan(running.hue);
    expect(parallel.glow).toBeGreaterThanOrEqual(running.glow);

    const waiting = mapLiveMotionTargets({ ...base, phase: 'waiting', tokensPerSec: 100 });
    expect(waiting.active).toBe(true);
    expect(waiting.hue).toBeGreaterThanOrEqual(30);
    expect(waiting.hue).toBeLessThanOrEqual(48);
    expect(waiting.flowSpeed).toBeGreaterThan(0);
    expect(waiting.flowSpeed).toBeLessThan(running.flowSpeed);
  });

  it('maps degraded/anomaly_low to orange pulse and anomaly_high to urgent red with higher glow', () => {
    const running = mapLiveMotionTargets({ ...base, phase: 'running', tokensPerSec: 100 });
    const degraded = mapLiveMotionTargets({ ...base, phase: 'degraded', tokensPerSec: 100 });
    const low = mapLiveMotionTargets({ ...base, phase: 'anomaly_low', tokensPerSec: 100 });
    const high = mapLiveMotionTargets({ ...base, phase: 'anomaly_high', tokensPerSec: 100 });

    expect(degraded.active).toBe(true);
    expect(degraded.hue).toBeGreaterThanOrEqual(20);
    expect(degraded.hue).toBeLessThanOrEqual(40);
    expect(degraded.pulseAmp).toBeGreaterThan(running.pulseAmp);

    expect(low.active).toBe(true);
    expect(low.hue).toBeGreaterThanOrEqual(10);
    expect(low.hue).toBeLessThanOrEqual(30);
    expect(low.pulseAmp).toBeGreaterThan(degraded.pulseAmp);

    expect(high.active).toBe(true);
    expect(high.hue).toBeLessThanOrEqual(10);
    expect(high.pulseAmp).toBeGreaterThan(low.pulseAmp);
    expect(high.pulseHz).toBeGreaterThan(low.pulseHz);
    expect(high.glow).toBeGreaterThan(low.glow);
    expect(high.opacity).toBeGreaterThanOrEqual(low.opacity);
  });

  it('scales glow/pulse with activeCount, anomalyLevel, routingLocked, and hasPendingTodo deterministically', () => {
    const baseRun = mapLiveMotionTargets({ ...base, phase: 'running', activeCount: 0, anomalyLevel: 0 });
    const moreActive = mapLiveMotionTargets({ ...base, phase: 'running', activeCount: 4, anomalyLevel: 0 });
    const anomaly = mapLiveMotionTargets({ ...base, phase: 'running', activeCount: 0, anomalyLevel: 6 });
    const locked = mapLiveMotionTargets({
      ...base,
      phase: 'running',
      activeCount: 0,
      anomalyLevel: 0,
      routingLocked: true,
    });
    const pending = mapLiveMotionTargets({
      ...base,
      phase: 'running',
      activeCount: 0,
      anomalyLevel: 0,
      hasPendingTodo: true,
    });

    expect(moreActive.glow).toBeGreaterThan(baseRun.glow);
    expect(moreActive.pulseAmp).toBeGreaterThan(baseRun.pulseAmp);
    expect(anomaly.glow).toBeGreaterThan(baseRun.glow);
    expect(anomaly.pulseAmp).toBeGreaterThan(baseRun.pulseAmp);
    expect(anomaly.pulseHz).toBeGreaterThan(baseRun.pulseHz);
    expect(locked.glow).toBeGreaterThan(baseRun.glow);
    expect(locked.pulseAmp).toBeGreaterThan(baseRun.pulseAmp);
    expect(pending.pulseAmp).toBeGreaterThan(baseRun.pulseAmp);
    expect(pending.pulseHz).toBeGreaterThan(baseRun.pulseHz);

    // Deterministic: repeated calls produce identical targets.
    expect(mapLiveMotionTargets({ ...base, phase: 'running' })).toEqual(
      mapLiveMotionTargets({ ...base, phase: 'running' }),
    );
  });

  it('accepts nested HudVisualTelemetry and fills an out object in place', () => {
    const out: LiveMotionTargets = {
      hue: 0,
      flowSpeed: 0,
      glow: 0,
      pulseAmp: 0,
      pulseHz: 0,
      opacity: 0,
      active: false,
      phase: 'idle',
    };
    const result = mapLiveMotionTargets(
      {
        visualState: {
          phase: 'parallel',
          activeCount: 2,
          anomalyLevel: 1,
          anomalyCount: 0,
          routingLocked: true,
          hasPendingTodo: false,
        },
        tokensPerSec: 80,
      },
      out,
    );
    expect(result).toBe(out);
    expect(out.phase).toBe('parallel');
    expect(out.active).toBe(true);
    expect(out.flowSpeed).toBeGreaterThan(150);
  });

  it('provides dt-based pure exponential interpolation and hue shortest path', () => {
    expect(interpolateLiveMotion(10, 90, 0, 60)).toBe(10);
    const oneTau = interpolateLiveMotion(0, 100, 60, 60);
    expect(oneTau).toBeCloseTo(100 * (1 - Math.exp(-1)), 6);
    expect(oneTau).toBeGreaterThan(50);
    expect(oneTau).toBeLessThan(100);
    const more = interpolateLiveMotion(oneTau, 100, 120, 60);
    expect(more).toBeGreaterThan(oneTau);
    expect(more).toBeLessThanOrEqual(100);

    // 350deg -> 10deg must take the short path through 360/0, not 180.
    const hueMid = interpolateLiveMotionHue(350, 10, 60, 60);
    expect(hueMid > 350 || hueMid < 10).toBe(true);
    expect(hueMid).not.toBeCloseTo(180, 0);
  });
});

/* -------------------------------------------------------------------------- */
/* Driver: wake/idle, adaptive FPS, single loop                               */
/* -------------------------------------------------------------------------- */

describe('liveMotion driver loop and adaptive FPS', () => {
  it('does not start rAF while idle, wakes on state change, and runs one loop under 10x/s switches', () => {
    const h = setup();
    h.driver.attach({
      badge: h.fixture.badge,
      popover: h.fixture.popover,
      dock: h.fixture.dock,
      keystone: h.fixture.keystone,
    });

    expect(h.driver.diagnostics.attached).toBe(true);
    expect(h.rafCalls()).toBe(0);
    expect(h.pending.size).toBe(0);
    expect(h.driver.diagnostics.pausedReason).toBe('idle');
    expect(h.fixture.badge.getAttribute('data-live-motion')).toBe('paused');

    // Re-feeding idle must not wake the loop.
    h.driver.setState(idleInput);
    expect(h.rafCalls()).toBe(0);
    expect(h.driver.diagnostics.targetChanges).toBe(0);

    h.clock.now = 0;
    h.driver.setState(runningInput);
    expect(h.rafCalls()).toBe(1);
    expect(h.pending.size).toBe(1);
    expect(h.driver.diagnostics.loopRunning).toBe(true);
    expect(h.driver.diagnostics.loopStarts).toBe(1);
    expect(h.fixture.badge.getAttribute('data-live-motion')).toBe('active');
    expect(h.fixture.popover.getAttribute('data-live-motion')).toBe('active');
    expect(h.fixture.dock.getAttribute('data-live-motion')).toBe('active');
    expect(h.fixture.keystone.getAttribute('data-live-motion')).toBe('active');

    // Rapid 10x/s phase switching while frames tick: still exactly one loop.
    const dt = 1000 / 60;
    let ts = 0;
    for (let i = 0; i < 60; i++) {
      h.stepFrame(ts);
      expect(h.pending.size).toBeLessThanOrEqual(1);
      if (i % 6 === 5) {
        const phases = ['running', 'parallel', 'waiting', 'degraded', 'anomaly_low', 'anomaly_high'];
        const phase = phases[Math.floor(i / 6) % phases.length];
        h.driver.setState({
          phase,
          activeCount: (i % 4) + 1,
          anomalyLevel: i % 3,
          routingLocked: i % 2 === 0,
          hasPendingTodo: i % 5 === 0,
          tokensPerSec: 40 + i,
        });
        expect(h.pending.size).toBeLessThanOrEqual(1);
      }
      ts += dt;
    }

    expect(h.driver.diagnostics.loopStarts).toBe(1);
    expect(h.driver.diagnostics.stateChanges).toBeGreaterThanOrEqual(10);
    expect(h.driver.diagnostics.loopRunning).toBe(true);
    expect(h.driver.diagnostics.lastFpsPhase).toBe('transition');
    expect(h.driver.diagnostics.targetChanges).toBeGreaterThanOrEqual(10);
  });

  it('caps transition cadence at <=24 FPS and adapts to ~24 FPS steady flow using rAF timestamps', () => {
    const h = setup();
    h.driver.attach({ badge: h.fixture.badge, popover: h.fixture.popover, dock: h.fixture.dock, keystone: h.fixture.keystone });
    h.clock.now = 0;
    h.driver.setState(runningInput);

    const dt = 1000 / 60;
    let ts = 0;
    let stepsInWindow = 0;
    while (ts < LIVE_MOTION_TRANSITION_MS) {
      const invoked = h.stepFrame(ts);
      expect(invoked).toBe(1);
      expect(h.pending.size).toBe(1);
      stepsInWindow++;
      ts += dt;
    }

    expect(h.driver.diagnostics.lastFpsPhase).toBe('transition');
    const renderedDuringWindow = h.driver.diagnostics.framesRendered;
    // 24 FPS cap: never render every rAF tick (60Hz) and stay bounded by ceil(duration/41.67ms).
    const maxTransitionFrames = Math.ceil(LIVE_MOTION_TRANSITION_MS / (1000 / 24)) + 2;
    expect(renderedDuringWindow).toBeLessThanOrEqual(maxTransitionFrames);
    expect(renderedDuringWindow).toBeGreaterThanOrEqual(8);
    expect(renderedDuringWindow).toBeLessThan(stepsInWindow * 0.65);
    expect(h.driver.diagnostics.transitionFrames).toBe(renderedDuringWindow);
    expect(h.driver.diagnostics.framesSkipped).toBeGreaterThan(0);

    // Step 1000ms in steady regime and count actually rendered frames.
    const steadyStartTs = ts;
    const renderedBefore = h.driver.diagnostics.framesRendered;
    const skippedBefore = h.driver.diagnostics.framesSkipped;
    let steadySteps = 0;
    while (ts < steadyStartTs + 1000) {
      const invoked = h.stepFrame(ts);
      expect(invoked).toBe(1);
      expect(h.pending.size).toBe(1);
      steadySteps++;
      ts += dt;
    }

    const steadyRendered = h.driver.diagnostics.framesRendered - renderedBefore;
    const steadySkipped = h.driver.diagnostics.framesSkipped - skippedBefore;
    expect(steadySteps).toBeGreaterThanOrEqual(59);
    expect(steadyRendered).toBeGreaterThanOrEqual(18);
    expect(steadyRendered).toBeLessThanOrEqual(32);
    expect(steadyRendered).toBeLessThan(steadySteps * 0.65);
    expect(steadySkipped).toBeGreaterThan(15);
    expect(LIVE_MOTION_STEADY_FPS).toBeGreaterThanOrEqual(20);
    expect(LIVE_MOTION_STEADY_FPS).toBeLessThanOrEqual(30);
    expect(h.driver.diagnostics.lastFpsPhase).toBe('steady');
    expect(h.driver.diagnostics.steadyFrames).toBeGreaterThanOrEqual(18);
    expect(h.driver.diagnostics.framesRequested).toBeGreaterThanOrEqual(
      h.driver.diagnostics.framesRendered + h.driver.diagnostics.framesSkipped,
    );
  });

  it('interpolates toward targets across frames and stops completely for idle/settled', () => {
    const h = setup();
    h.driver.attach({ badge: h.fixture.badge, popover: h.fixture.popover, dock: h.fixture.dock, keystone: h.fixture.keystone });
    h.clock.now = 0;
    h.driver.setState(runningInput);

    const dt = 1000 / 60;
    let ts = 0;
    for (let i = 0; i < 30; i++) {
      h.stepFrame(ts);
      ts += dt;
    }
    // Mid-transition values are smoothly between idle and target (not snapped).
    const diag = h.driver.diagnostics;
    expect(diag.transitionFrames).toBeGreaterThan(0);
    expect(diag.transformWrites).toBeGreaterThan(0);

    // Settle to idle: runs a short fade transition then cancels rAF completely.
    h.clock.now = ts;
    h.driver.setState(idleInput);
    let steps = 0;
    while (h.pending.size > 0 && steps < 120) {
      h.stepFrame(ts);
      ts += dt;
      steps++;
    }
    expect(h.pending.size).toBe(0);
    expect(h.driver.diagnostics.loopRunning).toBe(false);
    expect(h.driver.diagnostics.pausedReason).toBe('idle');
    expect(h.driver.diagnostics.loopStops).toBeGreaterThanOrEqual(1);
    expect(h.fixture.badge.getAttribute('data-live-motion')).toBe('paused');

    const renderedAtStop = h.driver.diagnostics.framesRendered;
    const rafAtStop = h.rafCalls();
    h.stepFrame(ts + 1000);
    expect(h.driver.diagnostics.framesRendered).toBe(renderedAtStop);
    expect(h.rafCalls()).toBe(rafAtStop);
    expect(h.pending.size).toBe(0);
  });

  it('pauses on hidden/visibility changes while staying active when unfocused, and wakes immediately when unblocked', () => {
    const h = setup();
    h.driver.attach({ badge: h.fixture.badge, popover: h.fixture.popover, dock: h.fixture.dock, keystone: h.fixture.keystone });
    h.clock.now = 0;
    h.driver.setState(runningInput);
    h.stepFrame(0);
    h.stepFrame(16.67);
    expect(h.pending.size).toBe(1);

    // setHidden(true)
    h.clock.now = 50;
    h.driver.setHidden(true);
    expect(h.driver.diagnostics.pausedReason).toBe('hidden');
    expect(h.driver.diagnostics.loopRunning).toBe(false);
    expect(h.pending.size).toBe(0);
    expect(h.fixture.badge.getAttribute('data-live-motion')).toBe('paused');
    const stoppedAt = h.driver.diagnostics.framesRendered;
    h.stepFrame(100);
    expect(h.driver.diagnostics.framesRendered).toBe(stoppedAt);

    // setHidden(false) wakes immediately.
    h.clock.now = 200;
    h.driver.setHidden(false);
    expect(h.pending.size).toBe(1);
    expect(h.driver.diagnostics.pausedReason).toBe('none');
    expect(h.fixture.badge.getAttribute('data-live-motion')).toBe('active');
    h.stepFrame(200);
    expect(h.pending.size).toBe(1);

    // Window blur / setFocused(false) must NOT freeze a visible HUD; only hidden/reduced-motion/battery pause.
    h.win.dispatchEvent(new h.win.Event('blur'));
    expect(h.driver.diagnostics.pausedReason).toBe('none');
    expect(h.pending.size).toBe(1);
    expect(h.fixture.badge.getAttribute('data-live-motion')).toBe('active');
    h.win.dispatchEvent(new h.win.Event('focus'));
    expect(h.driver.diagnostics.pausedReason).toBe('none');
    expect(h.pending.size).toBe(1);

    // setFocused(false/true) is tracked for API compatibility but does not pause visible motion.
    h.driver.setFocused(false);
    expect(h.driver.diagnostics.pausedReason).toBe('none');
    expect(h.pending.size).toBe(1);
    expect(h.fixture.badge.getAttribute('data-live-motion')).toBe('active');
    h.driver.setFocused(true);
    expect(h.pending.size).toBe(1);

    // document visibilitychange hidden/visible
    Object.defineProperty(h.doc, 'hidden', { configurable: true, get: () => true });
    h.doc.dispatchEvent(new h.win.Event('visibilitychange'));
    expect(h.driver.diagnostics.pausedReason).toBe('hidden');
    expect(h.pending.size).toBe(0);
    Object.defineProperty(h.doc, 'hidden', { configurable: true, get: () => false });
    h.doc.dispatchEvent(new h.win.Event('visibilitychange'));
    expect(h.driver.diagnostics.pausedReason).toBe('none');
    expect(h.pending.size).toBe(1);
    expect(h.driver.diagnostics.wakeCount).toBeGreaterThanOrEqual(3);
  });

  it('stays static under reduced motion and resumes when reduced motion clears', () => {
    const h = setup({ reducedMotion: true });
    h.driver.attach({ badge: h.fixture.badge, popover: h.fixture.popover, dock: h.fixture.dock, keystone: h.fixture.keystone });
    h.driver.setState(runningInput);

    expect(h.driver.diagnostics.reducedMotion).toBe(true);
    expect(h.driver.diagnostics.pausedReason).toBe('reduced-motion');
    expect(h.rafCalls()).toBe(0);
    expect(h.pending.size).toBe(0);
    expect(h.fixture.badge.getAttribute('data-live-motion')).toBe('paused');

    h.clock.now = 10;
    h.driver.setReducedMotion(false);
    expect(h.driver.diagnostics.reducedMotion).toBe(false);
    expect(h.driver.diagnostics.pausedReason).toBe('none');
    expect(h.pending.size).toBe(1);
  });

  it('honors matchMedia prefers-reduced-motion changes and removes the listener on destroy', () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    pretendToBeVisual: true,
  });
    const win = dom.window as unknown as Window & typeof globalThis & Record<string, unknown>;
    const doc = dom.window.document;
    const pending = new Map<number, FrameRequestCallback>();
    let rafCalls = 0;
    win.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafCalls++;
      const id = rafCalls;
      pending.set(id, cb);
      return id;
    }) as unknown as typeof win.requestAnimationFrame;
    win.cancelAnimationFrame = ((id: number) => {
      pending.delete(id);
    }) as unknown as typeof win.cancelAnimationFrame;
    installMockCanvas(doc);

    const listeners: Array<(event: { matches: boolean }) => void> = [];
    const addListener = vi.fn((type: string, fn: (event: { matches: boolean }) => void) => {
      if (type === 'change') listeners.push(fn);
    });
    const removeListener = vi.fn((type: string, fn: (event: { matches: boolean }) => void) => {
      if (type === 'change') {
        const i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      }
    });
    win.matchMedia = ((query: string) => ({
      media: query,
      matches: true,
      addEventListener: addListener,
      removeEventListener: removeListener,
    })) as unknown as typeof win.matchMedia;

    const driver = createLiveMotion({ win: win as unknown as Window, doc, now: () => 0 });
    const fixture = makeFixture(doc);
    activeCleanups.push(() => {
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

    expect(driver.diagnostics.reducedMotion).toBe(true);
    driver.attach({ badge: fixture.badge, popover: fixture.popover });
    driver.setState(runningInput);
    expect(rafCalls).toBe(0);
    expect(driver.diagnostics.pausedReason).toBe('reduced-motion');

    // Media query clears -> wakes immediately.
    for (const cb of listeners.slice()) cb({ matches: false });
    expect(driver.diagnostics.reducedMotion).toBe(false);
    expect(pending.size).toBe(1);

    driver.destroy();
    expect(removeListener).toHaveBeenCalledWith('change', expect.any(Function));
    expect(listeners.length).toBe(0);
    expect(pending.size).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* Canvas sprite + jsdom fallback                                             */
/* -------------------------------------------------------------------------- */

describe('liveMotion pre-baked glow sprite', () => {
  it('creates one low-res 64x64 canvas at init, reuses it across frames, and zeroes it on destroy', () => {
    const h = setup();
    const mock = h.mockCanvas!;
    expect(mock.created.length).toBe(1);
    const canvas = mock.created[0];
    expect(canvas.width).toBe(64);
    expect(canvas.height).toBe(64);
    expect(mock.getContext).toHaveBeenCalledTimes(1);
    expect(mock.getContext).toHaveBeenCalledWith('2d');
    expect(mock.toDataURL).toHaveBeenCalledTimes(1);
    expect(mock.ctx.clearRect).toHaveBeenCalled();
    expect(mock.ctx.fillRect).toHaveBeenCalled();
    expect(mock.ctx.arc).toHaveBeenCalled();
    expect(h.driver.diagnostics.spriteMode).toBe('canvas');
    expect(h.driver.diagnostics.spriteCreations).toBe(1);
    expect(h.driver.diagnostics.spriteDisposals).toBe(0);

    h.driver.attach({ badge: h.fixture.badge, popover: h.fixture.popover, dock: h.fixture.dock, keystone: h.fixture.keystone });
    expect(h.fixture.badge.style.getPropertyValue('--agy-lm-sprite')).toContain(
      'url("data:image/png;base64,QUFB")',
    );
    expect(h.fixture.keystone.style.getPropertyValue('--agy-lm-sprite')).toContain('data:image/png');

    h.clock.now = 0;
    h.driver.setState(runningInput);
    let ts = 0;
    for (let i = 0; i < 50; i++) {
      h.stepFrame(ts);
      ts += 1000 / 60;
    }
    // Never re-baked or re-created per frame.
    expect(mock.created.length).toBe(1);
    expect(mock.getContext).toHaveBeenCalledTimes(1);
    expect(mock.toDataURL).toHaveBeenCalledTimes(1);

    h.driver.destroy();
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    expect(h.driver.diagnostics.spriteDisposals).toBe(1);
    expect(h.fixture.badge.getAttribute('data-live-motion')).toBeNull();
    expect(h.fixture.badge.style.getPropertyValue('--agy-lm-sprite')).toBe('');
  });

  it('falls back cleanly to static CSS gradient when 2d context is unavailable (jsdom)', () => {
    const h = setup({ canvas: 'fallback' });
    const driver = h.driver;
    expect(driver.diagnostics.spriteMode).toBe('css-fallback');
    expect(driver.diagnostics.spriteCreations).toBe(1);
    // Canvas was created once and immediately disposed (no leak in fallback mode).
    expect(driver.diagnostics.spriteDisposals).toBe(1);

    expect(() =>
      driver.attach({ badge: h.fixture.badge, popover: h.fixture.popover, dock: h.fixture.dock, keystone: h.fixture.keystone }),
    ).not.toThrow();
    expect(h.fixture.badge.getAttribute('data-live-motion')).not.toBeNull();
    expect(h.fixture.badge.style.getPropertyValue('--agy-lm-sprite')).toBe('');

    h.clock.now = 0;
    expect(() => driver.setState(runningInput)).not.toThrow();
    expect(() => {
      let ts = 0;
      for (let i = 0; i < 20; i++) {
        h.stepFrame(ts);
        ts += 1000 / 60;
      }
    }).not.toThrow();
    expect(driver.diagnostics.framesRendered).toBeGreaterThan(0);

    driver.destroy();
    expect(driver.diagnostics.spriteDisposals).toBe(1);
  });

  it('falls back when canvas 2d painting or toDataURL fails and disposes the canvas', () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    pretendToBeVisual: true,
  });
    const win = dom.window as unknown as Window & typeof globalThis & Record<string, unknown>;
    const doc = dom.window.document;
    const origCreate = doc.createElement.bind(doc);
    let created: HTMLCanvasElement | null = null;
    vi.spyOn(doc, 'createElement').mockImplementation(((tag: string) => {
      const el = origCreate(tag);
      if (String(tag).toLowerCase() === 'canvas') {
        created = el as HTMLCanvasElement;
        created.getContext = vi.fn(() => ({
          clearRect: vi.fn(),
          fillRect: vi.fn(),
          // createRadialGradient intentionally missing -> paint fails safely.
        })) as unknown as typeof created.getContext;
      }
      return el;
    }) as unknown as typeof doc.createElement);

    const driver = createLiveMotion({ win: win as unknown as Window, doc, reducedMotion: false });
    activeCleanups.push(() => {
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
    expect(driver.diagnostics.spriteMode).toBe('css-fallback');
    expect(driver.diagnostics.spriteCreations).toBe(1);
    expect(driver.diagnostics.spriteDisposals).toBe(1);
    expect(created).not.toBeNull();
    expect((created as HTMLCanvasElement).width).toBe(0);
    expect((created as HTMLCanvasElement).height).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */
/* Zero per-frame allocation / table writes / CSS invariants                  */
/* -------------------------------------------------------------------------- */

describe('liveMotion zero-allocation frame path', () => {
  it('writes only quantized table values when buckets change, without DOM queries or new elements/rules', () => {
    const h = setup();
    const mock = h.mockCanvas!;
    h.driver.attach({ badge: h.fixture.badge, popover: h.fixture.popover, dock: h.fixture.dock, keystone: h.fixture.keystone });
    h.clock.now = 0;
    // Slow amber flow + pulse: many steady frames keep identical quantized buckets.
    h.driver.setState({
      phase: 'waiting',
      activeCount: 1,
      anomalyLevel: 0,
      routingLocked: false,
      hasPendingTodo: false,
      tokensPerSec: 0,
    });

    const dt = 1000 / 60;
    let ts = 0;
    // Run through transition window.
    while (ts < LIVE_MOTION_TRANSITION_MS + dt) {
      h.stepFrame(ts);
      ts += dt;
    }

    // After attach/transition, the frame path must never query or create DOM.
    mock.createElementSpy.mockClear();
    const getContextSpy = mock.getContext;
    const toDataURLSpy = mock.toDataURL;
    getContextSpy.mockClear();
    toDataURLSpy.mockClear();
    const querySpies = [
      vi.spyOn(h.fixture.badge, 'querySelectorAll'),
      vi.spyOn(h.fixture.badge, 'querySelector'),
      vi.spyOn(h.fixture.popover, 'querySelectorAll'),
      vi.spyOn(h.fixture.popover, 'querySelector'),
      vi.spyOn(h.fixture.dock, 'querySelectorAll'),
      vi.spyOn(h.fixture.keystone, 'querySelectorAll'),
    ];

    let zeroWriteRenderedFrames = 0;
    let renderedFrames = 0;
    let maxWritesInFrame = 0;
    let steadyStart = ts;
    while (ts < steadyStart + 900) {
      const r0 = h.driver.diagnostics.framesRendered;
      const w0 = h.driver.diagnostics.domWrites;
      h.stepFrame(ts);
      const dr = h.driver.diagnostics.framesRendered - r0;
      const dw = h.driver.diagnostics.domWrites - w0;
      if (dr > 0) {
        renderedFrames++;
        if (dw === 0) zeroWriteRenderedFrames++;
        if (dw > maxWritesInFrame) maxWritesInFrame = dw;
      }
      ts += dt;
    }

    expect(renderedFrames).toBeGreaterThan(10);
    // Quantization: some rendered frames change no bucket at all.
    expect(zeroWriteRenderedFrames).toBeGreaterThan(0);
    expect(maxWritesInFrame).toBeLessThan(24);
    // No DOM queries, canvas/texture re-creation, or style rule additions per frame.
    for (const spy of querySpies) expect(spy).not.toHaveBeenCalled();
    expect(mock.createElementSpy).not.toHaveBeenCalled();
    expect(getContextSpy).not.toHaveBeenCalled();
    expect(toDataURLSpy).not.toHaveBeenCalled();
    expect(h.driver.diagnostics.styleRuleAdditions).toBe(0);

    // Every written value comes from the precomputed lookup tables.
    const cwTable = new Set<string>(LIVE_MOTION_TABLES.rotateCw);
    const ccwTable = new Set<string>(LIVE_MOTION_TABLES.rotateCcw);
    const hueTable = new Set<string>(LIVE_MOTION_TABLES.hue);
    const unitTable = new Set<string>(LIVE_MOTION_TABLES.unit);
    expect(cwTable.has(h.fixture.spotlight.style.transform)).toBe(true);
    expect(cwTable.has(h.fixture.ring.style.transform)).toBe(true);
    expect(cwTable.has(h.fixture.anomalyOrbit.style.transform)).toBe(true);
    expect(ccwTable.has(h.fixture.glowRainbow.style.transform)).toBe(true);
    expect(hueTable.has(h.fixture.badge.style.getPropertyValue('--agy-lm-hue'))).toBe(true);
    expect(unitTable.has(h.fixture.badge.style.getPropertyValue('--agy-lm-glow'))).toBe(true);
    expect(unitTable.has(h.fixture.badge.style.getPropertyValue('--agy-lm-pulse'))).toBe(true);
    expect(unitTable.has(h.fixture.badge.style.getPropertyValue('--agy-lm-opacity'))).toBe(true);
    expect(unitTable.has(h.fixture.bloom.style.opacity)).toBe(true);
    expect(unitTable.has(h.fixture.spotlight.style.opacity)).toBe(true);
    // Rainbow border is CSS-animated and must never be touched by JS.
    expect(h.fixture.rainbow.getAttribute('style')).toBeNull();
    expect(h.fixture.rainbow.style.getPropertyValue('--agy-lm-angle')).toBe('');
    expect(h.driver.diagnostics.domWrites).toBeGreaterThan(0);
    expect(h.driver.diagnostics.transformWrites).toBeGreaterThan(0);
    expect(h.driver.diagnostics.opacityWrites).toBeGreaterThan(0);
    expect(h.driver.diagnostics.cssVarWrites).toBeGreaterThan(0);
  });

  it('deduplicates layers across overlapping roots and re-attaches without duplicate writes or loops', () => {
    const h = setup();
    const roots = {
      badge: h.fixture.badge,
      popover: h.fixture.popover,
      dock: h.fixture.dock,
      keystone: h.fixture.keystone,
    };
    h.driver.attach(roots);
    expect(h.driver.diagnostics.attachCount).toBe(1);
    expect(h.driver.diagnostics.attrWrites).toBe(4); // badge, popover, dock, keystone once each
    const writesAfterFirstAttach = h.driver.diagnostics.domWrites;
    expect(writesAfterFirstAttach).toBeGreaterThan(0);

    h.driver.attach(roots);
    expect(h.driver.diagnostics.attachCount).toBe(2);
    expect(h.driver.diagnostics.attrWrites).toBe(8);
    expect(h.pending.size).toBe(0); // still idle, no loop started

    // Layer transform/opacity written once per element despite overlapping roots.
    h.clock.now = 0;
    h.driver.setState(runningInput);
    expect(h.driver.diagnostics.loopStarts).toBe(1);
    expect(h.pending.size).toBe(1);
    h.stepFrame(0);
    expect(h.fixture.spotlight.style.transform).not.toBe('');
    expect(h.fixture.spotlight.style.opacity).not.toBe('');
    // Only one pending rAF callback from the single driver loop.
    expect(h.pending.size).toBe(1);
  });

  it('removes all listeners, cancels rAF, clears refs/canvas on destroy, and is idempotent', () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    pretendToBeVisual: true,
  });
    const win = dom.window as unknown as Window & typeof globalThis & Record<string, unknown>;
    const doc = dom.window.document;
    const pending = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    let cancelCalls = 0;
    win.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      const id = nextId++;
      pending.set(id, cb);
      return id;
    }) as unknown as typeof win.requestAnimationFrame;
    win.cancelAnimationFrame = ((id: number) => {
      cancelCalls++;
      pending.delete(id);
    }) as unknown as typeof win.cancelAnimationFrame;
    const mock = installMockCanvas(doc);
    const winAdd = vi.spyOn(win, 'addEventListener');
    const winRemove = vi.spyOn(win, 'removeEventListener');
    const docAdd = vi.spyOn(doc, 'addEventListener');
    const docRemove = vi.spyOn(doc, 'removeEventListener');

    const driver = createLiveMotion({ win: win as unknown as Window, doc, reducedMotion: false, now: () => 0 });
    const fixture = makeFixture(doc);
    driver.attach({ badge: fixture.badge, popover: fixture.popover, dock: fixture.dock, keystone: fixture.keystone });
    driver.setState(runningInput);
    expect(pending.size).toBe(1);

    driver.destroy();
    expect(pending.size).toBe(0);
    expect(cancelCalls).toBe(1);
    expect(winRemove).toHaveBeenCalledWith('blur', expect.any(Function));
    expect(winRemove).toHaveBeenCalledWith('focus', expect.any(Function));
    expect(docRemove).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
    expect(winAdd.mock.calls.some((c) => c[0] === 'blur')).toBe(true);
    expect(winAdd.mock.calls.some((c) => c[0] === 'focus')).toBe(true);
    expect(docAdd.mock.calls.some((c) => c[0] === 'visibilitychange')).toBe(true);
    expect(driver.diagnostics.destroyed).toBe(true);
    expect(driver.diagnostics.attached).toBe(false);
    expect(driver.diagnostics.pausedReason).toBe('destroyed');
    expect(driver.diagnostics.loopRunning).toBe(false);
    expect(fixture.badge.getAttribute('data-live-motion')).toBeNull();
    expect(fixture.rainbow.getAttribute('style')).toBeNull();
    expect(fixture.spotlight.style.transform).toBe('');
    expect(fixture.bloom.style.opacity).toBe('');
    expect(mock.created[0].width).toBe(0);
    expect(mock.created[0].height).toBe(0);

    // Idempotent and inert after destroy.
    expect(() => driver.destroy()).not.toThrow();
    expect(() => driver.setState(runningInput)).not.toThrow();
    expect(() => driver.setHidden(true)).not.toThrow();
    expect(() => driver.setFocused(false)).not.toThrow();
    expect(pending.size).toBe(0);
    expect(driver.diagnostics.attachCount).toBe(1);

    try {
      dom.window.close();
    } catch {
      /* ignore */
    }
  });
});

/* -------------------------------------------------------------------------- */
/* CSS invariants                                                             */
/* -------------------------------------------------------------------------- */

describe('HUD CSS live-motion integration', () => {
  it('removes active blur/backdrop filters while keeping static GPU gating and reduced-motion rules', () => {
    expect(HUD_BASE_CSS).not.toMatch(/\bblur\s*\(/i);
    expect(HUD_CSS).not.toMatch(/\bblur\s*\(/i);
    expect(HUD_BASE_CSS).not.toMatch(/backdrop-filter/i);
    expect(HUD_CSS).not.toMatch(/backdrop-filter/i);

    // Driver-controlled mode hooks + pre-baked sprite background sizing.
    expect(HUD_BASE_CSS).toContain('[data-live-motion]');
    expect(HUD_BASE_CSS).toContain('--agy-lm-sprite');
    expect(HUD_BASE_CSS).not.toContain('--agy-lm-angle');
    expect(HUD_BASE_CSS).toContain('--agy-lm-pulse');
    expect(HUD_BASE_CSS).toContain('background-size:100% 100%');
    expect(HUD_BASE_CSS).toContain('animation:none !important');
    expect(HUD_BASE_CSS).toContain('@media (prefers-reduced-motion: reduce)');

    // Existing gating preserved.
    expect(HUD_BASE_CSS).toContain('#agy-deepseek-popover:not(.agy-ds-pop-open){display:none;}');
    expect(HUD_BASE_CSS).toContain('.ag-cap-rainbow::before{animation:none;}');
    expect(HUD_BASE_CSS).toContain(
      '.ag-capsule[data-state="running"] .ag-cap-rainbow::before,.ag-capsule[data-state="parallel"] .ag-cap-rainbow::before{animation:ag-cap-rainbow-spin 3s linear infinite;}',
    );
    expect(HUD_BASE_CSS).toContain('.orb-glow-spotlight,.orb-glow-rainbow{animation:none;}');
    expect(HUD_BASE_CSS).toContain(
      '.agy-hub-keystone[data-running="true"] .orb-glow-spotlight{animation:orb-spin-cw 2s linear infinite;}',
    );
    expect(HUD_BASE_CSS).toContain(
      '.agy-hub-keystone[data-running="true"]:not([data-anomaly]) .orb-glow-bloom{display:block;will-change:opacity;}',
    );

    // P0: rainbow border is pure CSS compositor animation, no opacity transition storm.
    expect(HUD_BASE_CSS).toMatch(/\.ag-cap-rainbow\{[^}]*overflow:hidden/);
    const baseCapRainbow = /\.ag-cap-rainbow\{([^}]*)\}/.exec(HUD_BASE_CSS)?.[1] ?? '';
    expect(baseCapRainbow).not.toBe('');
    expect(baseCapRainbow).not.toMatch(/transition\s*:/);
    expect(HUD_BASE_CSS).toMatch(/\[data-live-motion\] \.ag-cap-rainbow\{[^}]*transition:none/);
    expect(HUD_BASE_CSS).toContain(
      '[data-live-motion="active"] .ag-cap-rainbow::before{animation:ag-cap-rainbow-spin 3s linear infinite !important;}',
    );
    expect(HUD_BASE_CSS).toContain(
      '[data-live-motion="paused"] .ag-cap-rainbow::before{animation:none !important;}',
    );
    expect(HUD_BASE_CSS).toContain('@media (prefers-reduced-motion: reduce)');
    const liveMotionBefore = HUD_BASE_CSS.slice(
      HUD_BASE_CSS.indexOf('[data-live-motion] .ag-cap-rainbow::before{'),
      HUD_BASE_CSS.indexOf('[data-live-motion] .orb-glow-bloom,'),
    );
    expect(liveMotionBefore).not.toContain('animation:none !important');
    expect(liveMotionBefore).not.toContain('--agy-lm-angle');
  });
});

/* -------------------------------------------------------------------------- */
/* P0 regression: 180Hz storm + rainbow isolation                             */
/* -------------------------------------------------------------------------- */

describe('liveMotion P0 cadence and rainbow isolation', () => {
  it('bounds rendered frames under 180Hz rAF with setState every tick for >=600ms', () => {
    const h = setup();
    h.driver.attach({
      badge: h.fixture.badge,
      popover: h.fixture.popover,
      dock: h.fixture.dock,
      keystone: h.fixture.keystone,
    });

    const tickMs = 1000 / 180;
    const durationMs = 650;
    h.clock.now = 0;
    h.driver.setState(runningInput);
    expect(h.pending.size).toBe(1);

    const phases = ['running', 'parallel', 'waiting', 'degraded', 'anomaly_low', 'anomaly_high'];
    let ticks = 0;
    let ts = 0;
    let renderedOnSkippedTick = 0;
    let ticksWithWrites = 0;
    const attrAfterWake = h.driver.diagnostics.attrWrites;
    while (ts < durationMs) {
      const input: LiveMotionInput = {
        phase: phases[ticks % phases.length],
        activeCount: (ticks % 4) + 1,
        anomalyLevel: ticks % 3,
        routingLocked: ticks % 2 === 0,
        hasPendingTodo: ticks % 5 === 0,
        tokensPerSec: 40 + (ticks % 7) * 5,
      };
      h.driver.setState(input);
      const r0 = h.driver.diagnostics.framesRendered;
      const w0 = h.driver.diagnostics.domWrites;
      h.stepFrame(ts);
      const dr = h.driver.diagnostics.framesRendered - r0;
      const dw = h.driver.diagnostics.domWrites - w0;
      if (dr > 0 && dw > 0) ticksWithWrites++;
      if (dr === 0 && dw !== 0) renderedOnSkippedTick++;
      ticks++;
      ts += tickMs;
    }

    const d = h.driver.diagnostics;
    const maxFrames = Math.ceil(durationMs / (1000 / 24)) + 2;
    expect(ticks).toBeGreaterThanOrEqual(108);
    expect(d.framesRendered).toBeLessThanOrEqual(maxFrames);
    expect(d.framesRendered).toBeGreaterThan(0);
    expect(d.framesSkipped).toBeGreaterThan(0);
    expect(renderedOnSkippedTick).toBe(0);
    expect(ticksWithWrites).toBeLessThanOrEqual(d.framesRendered);
    expect(ticksWithWrites).toBeLessThan(ticks / 2);
    // Active attribute is written once; repeated setState does not thrash attributes.
    expect(d.attrWrites).toBe(attrAfterWake);
    expect(d.targetChanges).toBeGreaterThan(0);
    expect(d.loopStarts).toBe(1);
  });

  it('never mutates .ag-cap-rainbow from the driver across active and idle lifecycles', () => {
    const h = setup();
    h.driver.attach({
      badge: h.fixture.badge,
      popover: h.fixture.popover,
      dock: h.fixture.dock,
      keystone: h.fixture.keystone,
    });
    const rainbow = h.fixture.rainbow;
    const style = rainbow.style;
    const setPropertySpy = vi.spyOn(style, 'setProperty');
    const removePropertySpy = vi.spyOn(style, 'removeProperty');
    const setAttributeSpy = vi.spyOn(rainbow, 'setAttribute');
    const removeAttributeSpy = vi.spyOn(rainbow, 'removeAttribute');

    const tick = (ts: number) => h.stepFrame(ts);
    const dt = 1000 / 60;
    h.clock.now = 0;
    h.driver.setState(runningInput);
    let ts = 0;
    for (let i = 0; i < 40; i++) {
      tick(ts);
      ts += dt;
    }
    h.driver.setState({
      phase: 'anomaly_low',
      activeCount: 2,
      anomalyLevel: 2,
      anomalyCount: 1,
      routingLocked: true,
      hasPendingTodo: true,
      tokensPerSec: 80,
    });
    for (let i = 0; i < 40; i++) {
      tick(ts);
      ts += dt;
    }
    h.driver.setState(idleInput);
    let guard = 0;
    while (h.pending.size > 0 && guard < 120) {
      tick(ts);
      ts += dt;
      guard++;
    }
    h.driver.destroy();

    expect(h.driver.diagnostics.framesRendered).toBeGreaterThan(0);
    expect(setPropertySpy).not.toHaveBeenCalled();
    expect(removePropertySpy).not.toHaveBeenCalled();
    expect(setAttributeSpy).not.toHaveBeenCalled();
    expect(removeAttributeSpy).not.toHaveBeenCalled();
    expect(rainbow.getAttribute('style')).toBeNull();
    expect(style.opacity).toBe('');
    expect(style.transform).toBe('');
    expect(style.getPropertyValue('--agy-lm-angle')).toBe('');
    expect(style.getPropertyValue('--agy-lm-opacity')).toBe('');
  });
});
