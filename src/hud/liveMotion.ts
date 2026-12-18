/**
 * Contract v1 §C — single-instance, parameter-driven, adaptive-FPS HUD motion
 * driver with zero per-frame allocation and a single pre-baked low-res glow
 * sprite (canvas once, disposed on destroy).
 *
 * Pure helpers and the controller factory have no dependency on
 * `floatingHub.ts`; Worker B attaches the controller once per HUD mount and
 * feeds lightweight numeric state from `HudVisualTelemetry` + live activity.
 */
import type { CapsuleVisualPhase, HudVisualTelemetry } from './types';

/* -------------------------------------------------------------------------- */
/* Public constants & precomputed lookup tables (built once at module load)   */
/* -------------------------------------------------------------------------- */

export const LIVE_MOTION_TRANSITION_MS = 420;
export const LIVE_MOTION_STEADY_FPS = 24;
export const LIVE_MOTION_LOW_POWER_FPS = 20;
export const LIVE_MOTION_SPRITE_SIZE = 64;

const STEADY_INTERVAL_MS = 1000 / LIVE_MOTION_STEADY_FPS;
const LOW_POWER_INTERVAL_MS = 1000 / LIVE_MOTION_LOW_POWER_FPS;
const NOMINAL_DT_MS = 1000 / 60;
const MAX_DT_MS = 100;
const TWO_PI = Math.PI * 2;

const ROTATION_STEPS = 180; // 2 degrees per step (covers 0..358deg)
const HUE_STEPS = 90; // 4 degrees per step (covers 0..356deg)
const UNIT_STEPS = 100; // 1% steps (covers 0.00..1.00)

function buildDegreeTable(): readonly string[] {
  const out: string[] = new Array(ROTATION_STEPS);
  for (let i = 0; i < ROTATION_STEPS; i++) {
    out[i] = `${i * 2}deg`;
  }
  return out;
}

const DEGREE_TABLE = buildDegreeTable();

function buildRotateTable(clockwise: boolean): readonly string[] {
  const out: string[] = new Array(ROTATION_STEPS);
  for (let i = 0; i < ROTATION_STEPS; i++) {
    const deg = DEGREE_TABLE[i];
    if (clockwise) {
      out[i] = `rotate(${deg})`;
    } else {
      out[i] = i === 0 ? 'rotate(0deg)' : `rotate(-${deg})`;
    }
  }
  return out;
}

function buildHueTable(): readonly string[] {
  const out: string[] = new Array(HUE_STEPS);
  for (let i = 0; i < HUE_STEPS; i++) {
    out[i] = `${i * 4}deg`;
  }
  return out;
}

function buildUnitTable(): readonly string[] {
  const out: string[] = new Array(UNIT_STEPS + 1);
  for (let i = 0; i <= UNIT_STEPS; i++) {
    out[i] = (i / UNIT_STEPS).toFixed(2);
  }
  return out;
}

/** Precomputed string tables: the frame loop only indexes these, never builds strings. */
export const LIVE_MOTION_TABLES = Object.freeze({
  degrees: Object.freeze(DEGREE_TABLE),
  rotateCw: Object.freeze(buildRotateTable(true)),
  rotateCcw: Object.freeze(buildRotateTable(false)),
  hue: Object.freeze(buildHueTable()),
  unit: Object.freeze(buildUnitTable()),
});

/* CSS custom property names (constant strings, hoisted). */
const PROP_SPRITE = '--agy-lm-sprite';
const PROP_HUE = '--agy-lm-hue';
const PROP_GLOW = '--agy-lm-glow';
const PROP_PULSE = '--agy-lm-pulse';
const PROP_OPACITY = '--agy-lm-opacity';

const DATA_ATTR = 'data-live-motion';
const ATTR_ACTIVE = 'active';
const ATTR_PAUSED = 'paused';

const LAYER_SELECTOR = [
  '.orb-glow-bloom',
  '.orb-glow-spotlight',
  '.orb-glow-rainbow',
  '.orb-rainbow-ring',
  '.orb-anomaly-ring',
  '.orb-anomaly-orbit-glow',
].join(',');

/* Interpolation time constants (ms) — small taus converge inside the 420ms window. */
const TAU_HUE_MS = 60;
const TAU_FLOW_MS = 65;
const TAU_GLOW_MS = 55;
const TAU_PULSE_MS = 60;
const TAU_OPACITY_MS = 55;

const EPS_HUE = 0.6;
const EPS_FLOW = 1.0;
const EPS_GLOW = 0.006;
const EPS_PULSE_AMP = 0.004;
const EPS_PULSE_HZ = 0.03;
const EPS_OPACITY = 0.005;

/* -------------------------------------------------------------------------- */
/* Pure math helpers                                                          */
/* -------------------------------------------------------------------------- */

export function clampLiveMotion(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/** Pure exponential smoothing: cur += (target - cur) * (1 - exp(-dt / tau)). */
export function interpolateLiveMotion(
  current: number,
  target: number,
  dtMs: number,
  tauMs: number,
): number {
  if (!Number.isFinite(current)) return target;
  if (!Number.isFinite(target)) return current;
  if (!(dtMs > 0) || !(tauMs > 0)) return current;
  const factor = 1 - Math.exp(-dtMs / tauMs);
  return current + (target - current) * factor;
}

/** Shortest-path exponential hue interpolation in degrees. */
export function interpolateLiveMotionHue(
  current: number,
  target: number,
  dtMs: number,
  tauMs: number,
): number {
  if (!Number.isFinite(current)) return ((target % 360) + 360) % 360;
  if (!Number.isFinite(target)) return current;
  if (!(dtMs > 0) || !(tauMs > 0)) return current;
  const delta = ((target - current + 540) % 360) - 180;
  const factor = 1 - Math.exp(-dtMs / tauMs);
  let next = current + delta * factor;
  if (next < 0) next += 360;
  else if (next >= 360) next -= 360;
  return next;
}

/* -------------------------------------------------------------------------- */
/* Target mapping (deterministic, pure)                                       */
/* -------------------------------------------------------------------------- */

export interface LiveMotionInput {
  phase?: CapsuleVisualPhase | string | null;
  activeCount?: number;
  anomalyLevel?: number;
  anomalyCount?: number;
  routingLocked?: boolean;
  hasPendingTodo?: boolean;
  tokensPerSec?: number;
  activity?: number;
  /** Optional convenience: pass a HudVisualTelemetry object under this key. */
  visualState?: Partial<HudVisualTelemetry> | null;
}

export interface LiveMotionTargets {
  /** Target hue in degrees [0, 360). */
  hue: number;
  /** Flow rotation speed in degrees/second (0 = static). */
  flowSpeed: number;
  /** Glow intensity target [0, 1]. */
  glow: number;
  /** Pulse amplitude target [0, 0.55]. */
  pulseAmp: number;
  /** Pulse frequency target in Hz [0, 3]. */
  pulseHz: number;
  /** Base layer opacity target [0, 1]. */
  opacity: number;
  /** True when the phase requests continuous flow/pulse motion. */
  active: boolean;
  /** Normalized visual phase. */
  phase: CapsuleVisualPhase;
}

function normalizePhase(value: unknown): CapsuleVisualPhase {
  switch (value) {
    case 'idle':
    case 'running':
    case 'parallel':
    case 'waiting':
    case 'degraded':
    case 'anomaly_low':
    case 'anomaly_high':
    case 'settled':
      return value;
    default:
      return 'idle';
  }
}

function createIdleTargets(): LiveMotionTargets {
  return {
    hue: 210,
    flowSpeed: 0,
    glow: 0,
    pulseAmp: 0,
    pulseHz: 0,
    opacity: 0,
    active: false,
    phase: 'idle',
  };
}

/**
 * Deterministically maps HUD visual telemetry + live activity into numeric
 * animation targets. When `out` is provided it is filled in place (no alloc).
 */
export function mapLiveMotionTargets(
  input: LiveMotionInput | null | undefined,
  out?: LiveMotionTargets,
): LiveMotionTargets {
  const target = out ?? createIdleTargets();
  const src: LiveMotionInput = input ?? {};
  const vs = src.visualState ?? undefined;

  const phase = normalizePhase(
    src.phase !== undefined && src.phase !== null
      ? src.phase
      : vs && vs.phase !== undefined
        ? vs.phase
        : 'idle',
  );

  const activeRaw =
    src.activeCount !== undefined ? src.activeCount : vs && vs.activeCount !== undefined ? vs.activeCount : 0;
  const anomalyRaw =
    src.anomalyLevel !== undefined
      ? src.anomalyLevel
      : vs && vs.anomalyLevel !== undefined
        ? vs.anomalyLevel
        : 0;
  const routingLocked = Boolean(
    src.routingLocked !== undefined
      ? src.routingLocked
      : vs && vs.routingLocked !== undefined
        ? vs.routingLocked
        : false,
  );
  const hasPendingTodo = Boolean(
    src.hasPendingTodo !== undefined
      ? src.hasPendingTodo
      : vs && vs.hasPendingTodo !== undefined
        ? vs.hasPendingTodo
        : false,
  );
  const tpsRaw = src.tokensPerSec !== undefined ? src.tokensPerSec : 0;
  const activityRaw = src.activity !== undefined ? src.activity : 0;

  const activeCount = Math.floor(clampLiveMotion(activeRaw, 0, 8));
  const anomalyLevel = Math.floor(clampLiveMotion(anomalyRaw, 0, 6));
  // Quantize tokens/sec in 5 tok/s steps so micro-jitter does not thrash targets.
  const tps = Math.floor(clampLiveMotion(tpsRaw, 0, 2000) / 5) * 5;
  const activity = clampLiveMotion(activityRaw, 0, 1);
  const anomalyNorm = anomalyLevel / 6;
  const countNorm = Math.min(activeCount, 4);

  let hue = 210;
  let flowSpeed = 0;
  let glow = 0;
  let pulseAmp = 0;
  let pulseHz = 0;
  let opacity = 0;
  let active = false;

  switch (phase) {
    case 'idle':
      hue = 210;
      glow = 0;
      break;
    case 'settled':
      hue = 152;
      glow = 0.12;
      break;
    case 'running': {
      active = true;
      // Cool cyan -> cyan-violet as token speed/activity rises.
      hue = 202 + clampLiveMotion((tps / 200) * 42 + activity * 8, 0, 50);
      flowSpeed = 70 + tps * 0.9 + activity * 35;
      glow = 0.62 + clampLiveMotion(tps / 400, 0, 0.18) + countNorm * 0.045 + anomalyNorm * 0.12;
      pulseAmp = 0.12 + countNorm * 0.012 + anomalyNorm * 0.08;
      pulseHz = 0.9 + anomalyNorm * 0.25;
      opacity = 0.92;
      break;
    }
    case 'parallel': {
      active = true;
      // Deeper violet + faster flow than running.
      hue = 248 + clampLiveMotion((tps / 250) * 32 + countNorm * 3, 0, 46);
      flowSpeed = 150 + tps * 1.15 + countNorm * 18 + activity * 45;
      glow = 0.78 + clampLiveMotion(tps / 350, 0, 0.12) + countNorm * 0.045 + anomalyNorm * 0.12;
      pulseAmp = 0.16 + countNorm * 0.012 + anomalyNorm * 0.08;
      pulseHz = 1.1 + anomalyNorm * 0.25;
      opacity = 0.98;
      break;
    }
    case 'waiting': {
      active = true;
      hue = 38; // amber
      flowSpeed = 22 + clampLiveMotion(tps, 0, 30) * 0.2; // slow flow
      glow = 0.42 + countNorm * 0.03 + anomalyNorm * 0.1;
      pulseAmp = 0.1 + countNorm * 0.01 + anomalyNorm * 0.06;
      pulseHz = 0.55 + anomalyNorm * 0.15;
      opacity = 0.82;
      break;
    }
    case 'degraded': {
      active = true;
      hue = 28; // orange
      flowSpeed = 18 + clampLiveMotion(tps, 0, 30) * 0.15;
      glow = 0.52 + countNorm * 0.035 + anomalyNorm * 0.12;
      pulseAmp = 0.3 + countNorm * 0.012 + anomalyNorm * 0.06;
      pulseHz = 1.15 + anomalyNorm * 0.2;
      opacity = 0.86;
      break;
    }
    case 'anomaly_low': {
      active = true;
      hue = 20; // orange-red
      flowSpeed = 32 + clampLiveMotion(tps, 0, 40) * 0.2;
      glow = 0.62 + countNorm * 0.035 + anomalyNorm * 0.12;
      pulseAmp = 0.34 + countNorm * 0.012 + anomalyNorm * 0.06;
      pulseHz = 1.45 + anomalyNorm * 0.25;
      opacity = 0.9;
      break;
    }
    case 'anomaly_high': {
      active = true;
      hue = 2; // urgent red
      flowSpeed = 60 + clampLiveMotion(tps, 0, 60) * 0.3;
      glow = 0.88 + countNorm * 0.03 + anomalyNorm * 0.12;
      pulseAmp = 0.42 + countNorm * 0.01 + anomalyNorm * 0.08;
      pulseHz = 2.2 + anomalyNorm * 0.35;
      opacity = 1;
      break;
    }
  }

  if (phase === 'idle' || phase === 'settled') {
    // Static phases are always bounded to zero motion so rAF can stay off.
    flowSpeed = 0;
    pulseAmp = 0;
    pulseHz = 0;
    opacity = 0;
    glow = phase === 'settled' ? 0.12 : 0;
    active = false;
  } else {
    if (routingLocked) {
      glow += 0.04;
      pulseAmp += 0.025;
    }
    if (hasPendingTodo) {
      pulseAmp += 0.07;
      pulseHz += 0.15;
      glow += 0.02;
    }
    hue = ((hue % 360) + 360) % 360;
    flowSpeed = clampLiveMotion(flowSpeed, 0, 360);
    glow = clampLiveMotion(glow, 0, 1);
    pulseAmp = clampLiveMotion(pulseAmp, 0, 0.55);
    pulseHz = clampLiveMotion(pulseHz, 0, 3);
    opacity = clampLiveMotion(opacity, 0, 1);
  }

  target.hue = hue;
  target.flowSpeed = flowSpeed;
  target.glow = glow;
  target.pulseAmp = pulseAmp;
  target.pulseHz = pulseHz;
  target.opacity = opacity;
  target.active = active;
  target.phase = phase;
  return target;
}

function targetsDiffer(a: LiveMotionTargets, b: LiveMotionTargets): boolean {
  return (
    a.phase !== b.phase ||
    a.active !== b.active ||
    a.hue !== b.hue ||
    a.flowSpeed !== b.flowSpeed ||
    a.glow !== b.glow ||
    a.pulseAmp !== b.pulseAmp ||
    a.pulseHz !== b.pulseHz ||
    a.opacity !== b.opacity
  );
}

/* -------------------------------------------------------------------------- */
/* Pre-baked low-resolution glow sprite (canvas once, disposed on destroy)    */
/* -------------------------------------------------------------------------- */

interface MutableDiagnostics {
  attached: boolean;
  attachCount: number;
  stateChanges: number;
  targetChanges: number;
  wakeCount: number;
  pauseCount: number;
  pausedReason: LiveMotionPausedReason;
  loopRunning: boolean;
  loopStarts: number;
  loopStops: number;
  framesRequested: number;
  framesRendered: number;
  framesSkipped: number;
  transitionFrames: number;
  steadyFrames: number;
  domWrites: number;
  transformWrites: number;
  opacityWrites: number;
  cssVarWrites: number;
  attrWrites: number;
  styleRuleAdditions: number;
  spriteMode: 'canvas' | 'css-fallback';
  spriteCreations: number;
  spriteDisposals: number;
  batteryLowPower: boolean;
  reducedMotion: boolean;
  lastPhase: CapsuleVisualPhase;
  lastFpsPhase: 'idle' | 'transition' | 'steady';
  destroyed: boolean;
}

function disposeCanvasElement(canvas: HTMLCanvasElement | null | undefined): boolean {
  if (!canvas) return false;
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch {
    /* ignore disposal failures */
  }
  return true;
}

function paintGlowSprite(ctx: CanvasRenderingContext2D): void {
  const size = LIVE_MOTION_SPRITE_SIZE;
  const cx = size / 2;
  const cy = size / 2;

  ctx.clearRect(0, 0, size, size);

  // Soft radial core glow.
  const glow = ctx.createRadialGradient(cx, cy, 1, cx, cy, size / 2);
  glow.addColorStop(0, 'rgba(255,255,255,0.95)');
  glow.addColorStop(0.28, 'rgba(255,255,255,0.55)');
  glow.addColorStop(0.55, 'rgba(160,200,255,0.30)');
  glow.addColorStop(0.8, 'rgba(120,160,255,0.10)');
  glow.addColorStop(1, 'rgba(120,160,255,0)');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, size, size);

  // Rainbow ring/band painted once (static pixel data; rotated/scaled by GPU).
  const colors = ['#4285F4', '#EA4335', '#FBBC05', '#34A853'];
  const segments = 24;
  const outerR = size * 0.36;
  const bandWidth = size * 0.12;
  ctx.globalCompositeOperation = 'lighter';
  ctx.globalAlpha = 0.34;
  ctx.lineWidth = bandWidth;
  for (let i = 0; i < segments; i++) {
    const start = (i / segments) * TWO_PI - Math.PI / 2;
    const end = ((i + 1.15) / segments) * TWO_PI - Math.PI / 2;
    ctx.beginPath();
    ctx.strokeStyle = colors[i % 4];
    ctx.arc(cx, cy, outerR, start, end);
    ctx.stroke();
  }
  ctx.globalAlpha = 0.2;
  ctx.lineWidth = bandWidth * 0.55;
  const innerR = outerR * 0.8;
  for (let i = 0; i < segments; i++) {
    const start = (i / segments) * TWO_PI - Math.PI / 2;
    const end = ((i + 1.15) / segments) * TWO_PI - Math.PI / 2;
    ctx.beginPath();
    ctx.strokeStyle = colors[(i + 1) % 4];
    ctx.arc(cx, cy, innerR, start, end);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = 'source-over';
}

function paintGlowSpriteSafe(ctx: CanvasRenderingContext2D): boolean {
  if (
    typeof ctx.createRadialGradient !== 'function' ||
    typeof ctx.fillRect !== 'function' ||
    typeof ctx.clearRect !== 'function' ||
    typeof ctx.beginPath !== 'function' ||
    typeof ctx.arc !== 'function' ||
    typeof ctx.stroke !== 'function'
  ) {
    return false;
  }
  paintGlowSprite(ctx);
  return true;
}

interface BakedSprite {
  canvas: HTMLCanvasElement | null;
  cssValue: string;
  mode: 'canvas' | 'css-fallback';
}

function bakeGlowSprite(doc: Document | null, diag: MutableDiagnostics): BakedSprite {
  if (!doc || typeof doc.createElement !== 'function') {
    return { canvas: null, cssValue: '', mode: 'css-fallback' };
  }
  let canvas: HTMLCanvasElement | null = null;
  try {
    canvas = doc.createElement('canvas');
  } catch {
    return { canvas: null, cssValue: '', mode: 'css-fallback' };
  }
  if (!canvas) {
    return { canvas: null, cssValue: '', mode: 'css-fallback' };
  }
  diag.spriteCreations++;
  try {
    canvas.width = LIVE_MOTION_SPRITE_SIZE;
    canvas.height = LIVE_MOTION_SPRITE_SIZE;
  } catch {
    /* ignore dimension assignment failures and fall through */
  }
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
  } catch {
    ctx = null;
  }
  if (!ctx) {
    if (disposeCanvasElement(canvas)) diag.spriteDisposals++;
    return { canvas: null, cssValue: '', mode: 'css-fallback' };
  }
  try {
    if (!paintGlowSpriteSafe(ctx)) {
      if (disposeCanvasElement(canvas)) diag.spriteDisposals++;
      return { canvas: null, cssValue: '', mode: 'css-fallback' };
    }
    const url = typeof canvas.toDataURL === 'function' ? canvas.toDataURL('image/png') : '';
    if (typeof url !== 'string' || url.length === 0) {
      if (disposeCanvasElement(canvas)) diag.spriteDisposals++;
      return { canvas: null, cssValue: '', mode: 'css-fallback' };
    }
    const cssValue = `url("${url.replace(/"/g, '%22')}")`;
    return { canvas, cssValue, mode: 'canvas' };
  } catch {
    if (disposeCanvasElement(canvas)) diag.spriteDisposals++;
    return { canvas: null, cssValue: '', mode: 'css-fallback' };
  }
}

/* -------------------------------------------------------------------------- */
/* Controller                                                                 */
/* -------------------------------------------------------------------------- */

export type LiveMotionPausedReason =
  | 'none'
  | 'idle'
  | 'hidden'
  | 'reduced-motion'
  | 'battery'
  | 'no-raf'
  | 'destroyed';

export interface LiveMotionDiagnostics {
  attached: boolean;
  attachCount: number;
  stateChanges: number;
  targetChanges: number;
  wakeCount: number;
  pauseCount: number;
  pausedReason: LiveMotionPausedReason;
  loopRunning: boolean;
  loopStarts: number;
  loopStops: number;
  framesRequested: number;
  framesRendered: number;
  framesSkipped: number;
  transitionFrames: number;
  steadyFrames: number;
  domWrites: number;
  transformWrites: number;
  opacityWrites: number;
  cssVarWrites: number;
  attrWrites: number;
  styleRuleAdditions: number;
  spriteMode: 'canvas' | 'css-fallback';
  spriteCreations: number;
  spriteDisposals: number;
  batteryLowPower: boolean;
  reducedMotion: boolean;
  lastPhase: CapsuleVisualPhase;
  lastFpsPhase: 'idle' | 'transition' | 'steady';
  destroyed: boolean;
}

export interface LiveMotionAttachTargets {
  badge?: HTMLElement | null;
  popover?: HTMLElement | null;
  dock?: HTMLElement | null;
  keystone?: HTMLElement | null;
}

export interface CreateLiveMotionOptions {
  win?: Window | null;
  doc?: Document | null;
  reducedMotion?: boolean;
  /** Optional deterministic clock for tests; defaults to win.performance.now / Date.now. */
  now?: () => number;
}

export interface LiveMotionController {
  attach(targets: LiveMotionAttachTargets): void;
  setState(inputs: LiveMotionInput | null | undefined): void;
  setHidden(hidden: boolean): void;
  setFocused(focused: boolean): void;
  setReducedMotion(reduced: boolean): void;
  destroy(): void;
  readonly diagnostics: LiveMotionDiagnostics;
}

interface BatteryLike {
  charging?: boolean;
  level?: number;
  addEventListener?: (type: string, listener: () => void) => void;
  removeEventListener?: (type: string, listener: () => void) => void;
}

interface LegacyMediaQueryList {
  matches: boolean;
  addEventListener?: (type: string, listener: (event: MediaQueryListEvent) => void) => void;
  removeEventListener?: (type: string, listener: (event: MediaQueryListEvent) => void) => void;
  addListener?: (listener: (event: MediaQueryListEvent) => void) => void;
  removeListener?: (listener: (event: MediaQueryListEvent) => void) => void;
}

export function createLiveMotion(options: CreateLiveMotionOptions = {}): LiveMotionController {
  let win: Window | null =
    options.win !== undefined
      ? options.win
      : typeof window !== 'undefined'
        ? window
        : null;
  let doc: Document | null =
    options.doc !== undefined
      ? options.doc
      : win && win.document
        ? win.document
        : typeof document !== 'undefined'
          ? document
          : null;
  let optsNow: (() => number) | null = typeof options.now === 'function' ? options.now : null;

  const diagnostics: MutableDiagnostics = {
    attached: false,
    attachCount: 0,
    stateChanges: 0,
    targetChanges: 0,
    wakeCount: 0,
    pauseCount: 0,
    pausedReason: 'idle',
    loopRunning: false,
    loopStarts: 0,
    loopStops: 0,
    framesRequested: 0,
    framesRendered: 0,
    framesSkipped: 0,
    transitionFrames: 0,
    steadyFrames: 0,
    domWrites: 0,
    transformWrites: 0,
    opacityWrites: 0,
    cssVarWrites: 0,
    attrWrites: 0,
    styleRuleAdditions: 0,
    spriteMode: 'css-fallback',
    spriteCreations: 0,
    spriteDisposals: 0,
    batteryLowPower: false,
    reducedMotion: false,
    lastPhase: 'idle',
    lastFpsPhase: 'idle',
    destroyed: false,
  };

  /* Pre-baked sprite (created once at init; canvas zeroed/disposed on destroy). */
  const baked = bakeGlowSprite(doc, diagnostics);
  let spriteCanvas: HTMLCanvasElement | null = baked.canvas;
  let spriteCssValue = baked.cssValue;
  diagnostics.spriteMode = baked.mode;

  /* Attached roots & classified effect layers (cached once per attach; fixed arrays). */
  const rootList: HTMLElement[] = [];
  const cwLayers: HTMLElement[] = [];
  const ccwLayers: HTMLElement[] = [];
  const opacityLayers: HTMLElement[] = [];

  /* Numeric state (primitives only inside the frame loop). */
  const target: LiveMotionTargets = createIdleTargets();
  const nextTargets: LiveMotionTargets = createIdleTargets();

  let curHue = target.hue;
  let curFlowSpeed = target.flowSpeed;
  let curGlow = target.glow;
  let curPulseAmp = target.pulseAmp;
  let curPulseHz = target.pulseHz;
  let curOpacity = target.opacity;
  let flowAngle = 0; // degrees [0, 360)
  let pulsePhase = 0; // cycles [0, 1)

  /* Loop / scheduling state. */
  let destroyed = false;
  let attached = false;
  let rafScheduled = false;
  let rafId = -1;
  let lastFrameTs = NaN;
  let transitionUntil = 0;
  let nextSteadyAt = 0;

  /* Quantized write guards (only touch DOM when a bucket changes). */
  let lastAttrValue = '';
  let lastHueBucket = -1;
  let lastGlowBucket = -1;
  let lastPulseBucket = -1;
  let lastOpacityBucket = -1;
  let lastCwBucket = -1;
  let lastCcwBucket = -1;

  /* Visibility / focus / reduced motion / battery inputs. */
  let inputHidden = false;
  let inputFocused = true;
  let docHidden = Boolean(doc && (doc.hidden || doc.visibilityState === 'hidden'));
  let reducedMotionExplicit = options.reducedMotion !== undefined;
  let reducedMotion = options.reducedMotion !== undefined ? Boolean(options.reducedMotion) : false;
  diagnostics.reducedMotion = reducedMotion;
  let mediaQuery: LegacyMediaQueryList | null = null;
  let lowPower = false;
  let lowPowerStatic = false;
  let battery: BatteryLike | null = null;
  let batteryListenersAttached = false;

  function nowMs(): number {
    if (optsNow) {
      const v = optsNow();
      if (Number.isFinite(v)) return v;
    }
    if (win && win.performance && typeof win.performance.now === 'function') {
      return win.performance.now();
    }
    return Date.now();
  }

  /* ----------------------------- state comparison ------------------------- */

  function isConverged(): boolean {
    const hueDelta = Math.abs(((target.hue - curHue + 540) % 360) - 180);
    return (
      hueDelta <= EPS_HUE &&
      Math.abs(target.flowSpeed - curFlowSpeed) <= EPS_FLOW &&
      Math.abs(target.glow - curGlow) <= EPS_GLOW &&
      Math.abs(target.pulseAmp - curPulseAmp) <= EPS_PULSE_AMP &&
      Math.abs(target.pulseHz - curPulseHz) <= EPS_PULSE_HZ &&
      Math.abs(target.opacity - curOpacity) <= EPS_OPACITY
    );
  }

  function snapCurrentsToTarget(): void {
    curHue = target.hue;
    curFlowSpeed = target.flowSpeed;
    curGlow = target.glow;
    curPulseAmp = target.pulseAmp;
    curPulseHz = target.pulseHz;
    curOpacity = target.opacity;
  }

  function computeBlockReason(): LiveMotionPausedReason {
    if (destroyed) return 'destroyed';
    if (inputHidden || docHidden) return 'hidden';
    if (reducedMotion) return 'reduced-motion';
    if (lowPowerStatic) return 'battery';
    return 'none';
  }

  /* ------------------------------ DOM writes ------------------------------ */

  function setLiveMotionAttr(value: string): void {
    if (!attached || lastAttrValue === value) return;
    lastAttrValue = value;
    for (let i = 0; i < rootList.length; i++) {
      rootList[i].setAttribute(DATA_ATTR, value);
      diagnostics.attrWrites++;
    }
  }

  function setPausedReason(reason: LiveMotionPausedReason): void {
    if (diagnostics.pausedReason === reason) return;
    const wasRunning = diagnostics.pausedReason === 'none';
    diagnostics.pausedReason = reason;
    if (reason !== 'none' && wasRunning) diagnostics.pauseCount++;
    if (attached) setLiveMotionAttr(reason === 'none' ? ATTR_ACTIVE : ATTR_PAUSED);
  }

  function cleanupRootElement(el: HTMLElement): void {
    try {
      el.removeAttribute(DATA_ATTR);
      const style = el.style;
      if (style && typeof style.removeProperty === 'function') {
        style.removeProperty(PROP_SPRITE);
        style.removeProperty(PROP_HUE);
        style.removeProperty(PROP_GLOW);
        style.removeProperty(PROP_PULSE);
        style.removeProperty(PROP_OPACITY);
      }
    } catch {
      /* ignore detached nodes */
    }
  }

  function pushUnique(list: HTMLElement[], el: HTMLElement | null | undefined): void {
    if (!el || typeof el.setAttribute !== 'function') return;
    if (list.indexOf(el) !== -1) return;
    list.push(el);
  }

  function classifyLayer(el: HTMLElement): void {
    const cls = el.classList;
    if (!cls) return;
    if (
      cls.contains('orb-glow-spotlight') ||
      cls.contains('orb-rainbow-ring') ||
      cls.contains('orb-anomaly-orbit-glow')
    ) {
      pushUnique(cwLayers, el);
    }
    if (cls.contains('orb-glow-rainbow')) pushUnique(ccwLayers, el);
    if (
      cls.contains('orb-glow-bloom') ||
      cls.contains('orb-glow-spotlight') ||
      cls.contains('orb-glow-rainbow') ||
      cls.contains('orb-anomaly-ring') ||
      cls.contains('orb-anomaly-orbit-glow')
    ) {
      pushUnique(opacityLayers, el);
    }
  }

  function collectLayersFromRoot(root: HTMLElement): void {
    try {
      if (typeof root.matches === 'function' && root.matches(LAYER_SELECTOR)) {
        classifyLayer(root);
      }
      if (typeof root.querySelectorAll !== 'function') return;
      const found = root.querySelectorAll(LAYER_SELECTOR);
      for (let i = 0; i < found.length; i++) {
        const el = found[i] as HTMLElement;
        if (el) classifyLayer(el);
      }
    } catch {
      /* ignore malformed roots */
    }
  }

  /**
   * Applies the current interpolated state to pre-attached layers. Only DOM
   * properties whose quantized bucket changed are touched; no allocations.
   */
  function applyFrame(): void {
    let pulseWave = 1;
    if (curPulseAmp > 0.0001) {
      pulseWave = 0.5 + 0.5 * Math.sin(pulsePhase * TWO_PI);
    }
    let pulseFactor = 1 - curPulseAmp * (1 - pulseWave);
    if (pulseFactor < 0) pulseFactor = 0;
    else if (pulseFactor > 1) pulseFactor = 1;

    let glowOut = curGlow * pulseFactor;
    if (glowOut < 0) glowOut = 0;
    else if (glowOut > 1) glowOut = 1;

    let opacityOut = curOpacity * pulseFactor;
    if (opacityOut < 0) opacityOut = 0;
    else if (opacityOut > 1) opacityOut = 1;

    let pulseOut = curPulseAmp * pulseWave;
    if (pulseOut < 0) pulseOut = 0;
    else if (pulseOut > 1) pulseOut = 1;

    let hueNorm = curHue % 360;
    if (hueNorm < 0) hueNorm += 360;
    let angleNorm = flowAngle % 360;
    if (angleNorm < 0) angleNorm += 360;

    const hueBucket = Math.floor(hueNorm / 4) % HUE_STEPS;
    const glowBucket = Math.round(glowOut * UNIT_STEPS);
    const pulseBucket = Math.round(pulseOut * UNIT_STEPS);
    const opacityBucket = Math.round(opacityOut * UNIT_STEPS);
    const rotBucket = Math.floor(angleNorm / 2) % ROTATION_STEPS;

    /* Root custom properties (quantized, only on bucket change). */
    if (hueBucket !== lastHueBucket) {
      lastHueBucket = hueBucket;
      const val = LIVE_MOTION_TABLES.hue[hueBucket];
      for (let i = 0; i < rootList.length; i++) {
        rootList[i].style.setProperty(PROP_HUE, val);
        diagnostics.domWrites++;
        diagnostics.cssVarWrites++;
      }
    }
    if (glowBucket !== lastGlowBucket) {
      lastGlowBucket = glowBucket;
      const val = LIVE_MOTION_TABLES.unit[glowBucket];
      for (let i = 0; i < rootList.length; i++) {
        rootList[i].style.setProperty(PROP_GLOW, val);
        diagnostics.domWrites++;
        diagnostics.cssVarWrites++;
      }
    }
    if (pulseBucket !== lastPulseBucket) {
      lastPulseBucket = pulseBucket;
      const val = LIVE_MOTION_TABLES.unit[pulseBucket];
      for (let i = 0; i < rootList.length; i++) {
        rootList[i].style.setProperty(PROP_PULSE, val);
        diagnostics.domWrites++;
        diagnostics.cssVarWrites++;
      }
    }
    if (opacityBucket !== lastOpacityBucket) {
      lastOpacityBucket = opacityBucket;
      const val = LIVE_MOTION_TABLES.unit[opacityBucket];
      for (let i = 0; i < rootList.length; i++) {
        rootList[i].style.setProperty(PROP_OPACITY, val);
        diagnostics.domWrites++;
        diagnostics.cssVarWrites++;
      }
      for (let i = 0; i < opacityLayers.length; i++) {
        opacityLayers[i].style.opacity = val;
        diagnostics.domWrites++;
        diagnostics.opacityWrites++;
      }
    }

    /* Clockwise / counter-clockwise layer transforms from precomputed tables. */
    if (rotBucket !== lastCwBucket) {
      lastCwBucket = rotBucket;
      const transform = LIVE_MOTION_TABLES.rotateCw[rotBucket];
      for (let i = 0; i < cwLayers.length; i++) {
        cwLayers[i].style.transform = transform;
        diagnostics.domWrites++;
        diagnostics.transformWrites++;
      }
    }
    if (rotBucket !== lastCcwBucket) {
      lastCcwBucket = rotBucket;
      const transform = LIVE_MOTION_TABLES.rotateCcw[rotBucket];
      for (let i = 0; i < ccwLayers.length; i++) {
        ccwLayers[i].style.transform = transform;
        diagnostics.domWrites++;
        diagnostics.transformWrites++;
      }
    }
  }

  function resetQuantizedGuards(): void {
    lastAttrValue = '';
    lastHueBucket = -1;
    lastGlowBucket = -1;
    lastPulseBucket = -1;
    lastOpacityBucket = -1;
    lastCwBucket = -1;
    lastCcwBucket = -1;
  }

  /* --------------------------- scheduling / loop -------------------------- */

  function cancelScheduledFrame(): void {
    let stopped = false;
    if (rafScheduled) {
      if (win && rafId >= 0 && typeof win.cancelAnimationFrame === 'function') {
        try {
          win.cancelAnimationFrame(rafId);
        } catch {
          /* ignore cancel failures */
        }
      }
      rafScheduled = false;
      rafId = -1;
      stopped = true;
    } else if (diagnostics.loopRunning) {
      stopped = true;
    }
    if (stopped) diagnostics.loopStops++;
    diagnostics.loopRunning = false;
  }

  function scheduleFrame(): void {
    if (destroyed || rafScheduled) return;
    if (!win || typeof win.requestAnimationFrame !== 'function') return;
    rafScheduled = true;
    diagnostics.loopRunning = true;
    diagnostics.framesRequested++;
    try {
      rafId = win.requestAnimationFrame(onFrame);
    } catch {
      rafScheduled = false;
      rafId = -1;
      diagnostics.loopRunning = false;
      setPausedReason('no-raf');
    }
  }

  function pauseLoop(reason: LiveMotionPausedReason): void {
    cancelScheduledFrame();
    diagnostics.lastFpsPhase = 'idle';
    setPausedReason(reason);
    if (attached) setLiveMotionAttr(ATTR_PAUSED);
  }

  function wakeLoop(): void {
    if (destroyed) return;
    const block = computeBlockReason();
    if (block !== 'none') {
      pauseLoop(block);
      return;
    }
    if (rafScheduled) return;
    if (!target.active && isConverged()) {
      setPausedReason('idle');
      return;
    }
    const now = nowMs();
    transitionUntil = now + LIVE_MOTION_TRANSITION_MS;
    nextSteadyAt = 0;
    lastFrameTs = NaN;
    diagnostics.wakeCount++;
    diagnostics.loopStarts++;
    diagnostics.loopRunning = true;
    diagnostics.lastFpsPhase = 'transition';
    setPausedReason('none');

    if (!win || typeof win.requestAnimationFrame !== 'function') {
      diagnostics.loopRunning = false;
      diagnostics.lastFpsPhase = 'idle';
      diagnostics.pausedReason = 'no-raf';
      diagnostics.pauseCount++;
      if (attached) setLiveMotionAttr(ATTR_PAUSED);
      snapCurrentsToTarget();
      applyFrame();
      return;
    }
    if (attached) setLiveMotionAttr(ATTR_ACTIVE);
    scheduleFrame();
  }

  function updateCurrent(dtMs: number): void {
    if (!(dtMs > 0)) return;
    curHue = interpolateLiveMotionHue(curHue, target.hue, dtMs, TAU_HUE_MS);
    curFlowSpeed = interpolateLiveMotion(curFlowSpeed, target.flowSpeed, dtMs, TAU_FLOW_MS);
    curGlow = interpolateLiveMotion(curGlow, target.glow, dtMs, TAU_GLOW_MS);
    curPulseAmp = interpolateLiveMotion(curPulseAmp, target.pulseAmp, dtMs, TAU_PULSE_MS);
    curPulseHz = interpolateLiveMotion(curPulseHz, target.pulseHz, dtMs, TAU_PULSE_MS);
    curOpacity = interpolateLiveMotion(curOpacity, target.opacity, dtMs, TAU_OPACITY_MS);

    const dtSec = dtMs / 1000;
    flowAngle = (flowAngle + curFlowSpeed * dtSec) % 360;
    if (flowAngle < 0) flowAngle += 360;
    pulsePhase += curPulseHz * dtSec;
    if (pulsePhase >= 1) pulsePhase -= Math.floor(pulsePhase);
  }

  function advanceCadence(now: number, interval: number): boolean {
    if (nextSteadyAt > 0 && now + 0.5 < nextSteadyAt) {
      diagnostics.framesSkipped++;
      return false;
    }
    if (nextSteadyAt <= 0) {
      nextSteadyAt = now + interval;
    } else {
      const next = nextSteadyAt + interval;
      nextSteadyAt = next <= now ? now + interval : next;
    }
    return true;
  }

  function onFrame(ts: number): void {
    rafScheduled = false;
    rafId = -1;
    if (destroyed) return;

    const block = computeBlockReason();
    if (block !== 'none') {
      pauseLoop(block);
      return;
    }

    const now = typeof ts === 'number' && Number.isFinite(ts) ? ts : nowMs();
    const dt = lastFrameTs === lastFrameTs ? clampLiveMotion(now - lastFrameTs, 0, MAX_DT_MS) : NOMINAL_DT_MS;
    const transition = now < transitionUntil || !isConverged();

    if (!transition && !target.active) {
      snapCurrentsToTarget();
      lastFrameTs = now;
      applyFrame();
      pauseLoop('idle');
      return;
    }
    const interval = lowPower ? LOW_POWER_INTERVAL_MS : STEADY_INTERVAL_MS;
    if (!advanceCadence(now, interval)) {
      scheduleFrame();
      return;
    }

    updateCurrent(dt);
    lastFrameTs = now;
    applyFrame();
    diagnostics.framesRendered++;
    if (transition) {
      diagnostics.transitionFrames++;
      diagnostics.lastFpsPhase = 'transition';
    } else {
      diagnostics.steadyFrames++;
      diagnostics.lastFpsPhase = 'steady';
    }

    if (!target.active && isConverged()) {
      snapCurrentsToTarget();
      applyFrame();
      pauseLoop('idle');
      return;
    }
    scheduleFrame();
  }

  /* ------------------------- blocking input transitions ------------------- */

  function afterBlockingInputsChanged(): void {
    if (destroyed) return;
    const block = computeBlockReason();
    if (block !== 'none') {
      if (rafScheduled || diagnostics.loopRunning) pauseLoop(block);
      else setPausedReason(block);
      return;
    }
    if (rafScheduled) return;
    if (!target.active && isConverged()) {
      setPausedReason('idle');
      return;
    }
    wakeLoop();
  }

  /* ------------------------------- battery -------------------------------- */

  function applyBatteryState(): void {
    if (destroyed || !battery) return;
    const discharging = battery.charging === false;
    const level =
      typeof battery.level === 'number' && Number.isFinite(battery.level) ? battery.level : 1;
    lowPower = discharging && level <= 0.2;
    lowPowerStatic = discharging && level <= 0.05;
    diagnostics.batteryLowPower = lowPower;
    if (lowPowerStatic) {
      if (rafScheduled || diagnostics.loopRunning) pauseLoop('battery');
      else if (computeBlockReason() === 'battery') setPausedReason('battery');
    } else if (diagnostics.pausedReason === 'battery') {
      afterBlockingInputsChanged();
    }
  }

  function onBatteryChange(): void {
    applyBatteryState();
  }

  function initBattery(): void {
    const nav = win
      ? (win.navigator as (Navigator & { getBattery?: () => Promise<BatteryLike> }) | undefined)
      : undefined;
    if (!nav || typeof nav.getBattery !== 'function') return;
    try {
      const promise = nav.getBattery();
      if (!promise || typeof promise.then !== 'function') return;
      promise
        .then((b: BatteryLike) => {
          if (destroyed || !b) return;
          battery = b;
          if (typeof b.addEventListener === 'function') {
            b.addEventListener('levelchange', onBatteryChange);
            b.addEventListener('chargingchange', onBatteryChange);
            batteryListenersAttached = true;
          }
          applyBatteryState();
        })
        .catch(() => {
          /* optional battery API: ignore rejection */
        });
    } catch {
      /* ignore unsupported battery implementations */
    }
  }

  function cleanupBattery(): void {
    if (battery && batteryListenersAttached) {
      try {
        if (typeof battery.removeEventListener === 'function') {
          battery.removeEventListener('levelchange', onBatteryChange);
          battery.removeEventListener('chargingchange', onBatteryChange);
        }
      } catch {
        /* ignore */
      }
    }
    battery = null;
    batteryListenersAttached = false;
  }

  /* ------------------------------- listeners ------------------------------ */

  function onVisibilityChange(): void {
    if (destroyed) return;
    docHidden = Boolean(doc && (doc.hidden || doc.visibilityState === 'hidden'));
    afterBlockingInputsChanged();
  }

  function onWindowBlur(): void {
    if (destroyed) return;
    inputFocused = false;
    afterBlockingInputsChanged();
  }

  function onWindowFocus(): void {
    if (destroyed) return;
    inputFocused = true;
    afterBlockingInputsChanged();
  }

  function onMediaChange(event: MediaQueryListEvent): void {
    if (destroyed || reducedMotionExplicit) return;
    reducedMotion = Boolean(event && event.matches);
    diagnostics.reducedMotion = reducedMotion;
    if (reducedMotion) {
      pauseLoop('reduced-motion');
    } else {
      afterBlockingInputsChanged();
    }
  }

  function initReducedMotion(): void {
    if (!reducedMotionExplicit && win && typeof win.matchMedia === 'function') {
      try {
        const mql = win.matchMedia('(prefers-reduced-motion: reduce)') as LegacyMediaQueryList | null;
        if (mql) {
          mediaQuery = mql;
          reducedMotion = Boolean(mql.matches);
          if (typeof mql.addEventListener === 'function') {
            mql.addEventListener('change', onMediaChange);
          } else if (typeof mql.addListener === 'function') {
            mql.addListener(onMediaChange);
          }
        }
      } catch {
        /* ignore matchMedia failures (jsdom fallback) */
      }
    }
    diagnostics.reducedMotion = reducedMotion;
  }

  /* Initial state sync. */
  initReducedMotion();
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', onVisibilityChange);
  }
  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('blur', onWindowBlur);
    win.addEventListener('focus', onWindowFocus);
  }
  initBattery();

  if (reducedMotion) diagnostics.pausedReason = 'reduced-motion';
  else if (inputHidden || docHidden) diagnostics.pausedReason = 'hidden';

  /* ------------------------------- public API ----------------------------- */

  function attach(targets: LiveMotionAttachTargets = {}): void {
    if (destroyed) return;
    const prevRoots = rootList.slice();
    rootList.length = 0;
    cwLayers.length = 0;
    ccwLayers.length = 0;
    opacityLayers.length = 0;

    pushUnique(rootList, targets.badge);
    pushUnique(rootList, targets.popover);
    pushUnique(rootList, targets.dock);
    pushUnique(rootList, targets.keystone);

    for (let i = 0; i < rootList.length; i++) collectLayersFromRoot(rootList[i]);
    for (let i = 0; i < prevRoots.length; i++) {
      const oldRoot = prevRoots[i];
      if (rootList.indexOf(oldRoot) === -1) cleanupRootElement(oldRoot);
    }

    attached = rootList.length > 0;
    diagnostics.attached = attached;
    diagnostics.attachCount++;
    resetQuantizedGuards();

    if (attached) {
      for (let i = 0; i < rootList.length; i++) {
        if (spriteCssValue) {
          rootList[i].style.setProperty(PROP_SPRITE, spriteCssValue);
          diagnostics.domWrites++;
          diagnostics.cssVarWrites++;
        }
      }
    }

    applyFrame();
    const isActive = (rafScheduled || diagnostics.loopRunning) && diagnostics.pausedReason === 'none';
    setLiveMotionAttr(isActive ? ATTR_ACTIVE : ATTR_PAUSED);

    if (!destroyed && !rafScheduled && computeBlockReason() === 'none' && (target.active || !isConverged())) {
      wakeLoop();
    }
  }

  function setState(inputs: LiveMotionInput | null | undefined): void {
    if (destroyed) return;
    diagnostics.stateChanges++;
    mapLiveMotionTargets(inputs, nextTargets);
    if (!targetsDiffer(nextTargets, target)) return;

    target.hue = nextTargets.hue;
    target.flowSpeed = nextTargets.flowSpeed;
    target.glow = nextTargets.glow;
    target.pulseAmp = nextTargets.pulseAmp;
    target.pulseHz = nextTargets.pulseHz;
    target.opacity = nextTargets.opacity;
    target.active = nextTargets.active;
    target.phase = nextTargets.phase;
    diagnostics.targetChanges++;
    diagnostics.lastPhase = target.phase;

    const block = computeBlockReason();
    if (block !== 'none') {
      if (rafScheduled || diagnostics.loopRunning) pauseLoop(block);
      else setPausedReason(block);
      return;
    }

    const now = nowMs();
    if (rafScheduled) {
      // Same single loop: extend the transition window without bypassing cadence.
      transitionUntil = now + LIVE_MOTION_TRANSITION_MS;
      diagnostics.wakeCount++;
      diagnostics.lastFpsPhase = 'transition';
      if (attached) setLiveMotionAttr(ATTR_ACTIVE);
      return;
    }

    if (!target.active && isConverged()) {
      setPausedReason('idle');
      return;
    }
    wakeLoop();
  }

  function setHidden(hidden: boolean): void {
    const next = Boolean(hidden);
    if (inputHidden === next) return;
    inputHidden = next;
    afterBlockingInputsChanged();
  }

  function setFocused(focused: boolean): void {
    const next = Boolean(focused);
    if (inputFocused === next) return;
    inputFocused = next;
    afterBlockingInputsChanged();
  }

  function setReducedMotion(reduced: boolean): void {
    if (destroyed) return;
    const next = Boolean(reduced);
    reducedMotionExplicit = true;
    if (reducedMotion === next) return;
    reducedMotion = next;
    diagnostics.reducedMotion = reducedMotion;
    if (reducedMotion) {
      pauseLoop('reduced-motion');
    } else {
      afterBlockingInputsChanged();
    }
  }

  function destroy(): void {
    if (destroyed) return;
    destroyed = true;
    cancelScheduledFrame();
    try {
      if (doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('visibilitychange', onVisibilityChange);
      }
    } catch {
      /* ignore */
    }
    try {
      if (win && typeof win.removeEventListener === 'function') {
        win.removeEventListener('blur', onWindowBlur);
        win.removeEventListener('focus', onWindowFocus);
      }
    } catch {
      /* ignore */
    }
    if (mediaQuery) {
      try {
        if (typeof mediaQuery.removeEventListener === 'function') {
          mediaQuery.removeEventListener('change', onMediaChange);
        } else if (typeof mediaQuery.removeListener === 'function') {
          mediaQuery.removeListener(onMediaChange);
        }
      } catch {
        /* ignore */
      }
      mediaQuery = null;
    }
    cleanupBattery();

    for (let i = 0; i < rootList.length; i++) cleanupRootElement(rootList[i]);
    for (let i = 0; i < cwLayers.length; i++) {
      try {
        cwLayers[i].style.removeProperty('transform');
      } catch {
        /* ignore */
      }
    }
    for (let i = 0; i < ccwLayers.length; i++) {
      try {
        ccwLayers[i].style.removeProperty('transform');
      } catch {
        /* ignore */
      }
    }
    for (let i = 0; i < opacityLayers.length; i++) {
      try {
        opacityLayers[i].style.removeProperty('opacity');
      } catch {
        /* ignore */
      }
    }
    rootList.length = 0;
    cwLayers.length = 0;
    ccwLayers.length = 0;
    opacityLayers.length = 0;

    if (spriteCanvas) {
      if (disposeCanvasElement(spriteCanvas)) diagnostics.spriteDisposals++;
      spriteCanvas = null;
    }
    spriteCssValue = '';

    diagnostics.attached = false;
    diagnostics.loopRunning = false;
    diagnostics.pausedReason = 'destroyed';
    diagnostics.lastFpsPhase = 'idle';
    diagnostics.destroyed = true;
    optsNow = null;
    win = null;
    doc = null;
  }

  return {
    attach,
    setState,
    setHidden,
    setFocused,
    setReducedMotion,
    destroy,
    diagnostics: diagnostics as LiveMotionDiagnostics,
  };
}
