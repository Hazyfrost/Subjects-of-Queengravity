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
export declare const LIVE_MOTION_TRANSITION_MS = 420;
export declare const LIVE_MOTION_STEADY_FPS = 24;
export declare const LIVE_MOTION_LOW_POWER_FPS = 20;
export declare const LIVE_MOTION_SPRITE_SIZE = 64;
/** Precomputed string tables: the frame loop only indexes these, never builds strings. */
export declare const LIVE_MOTION_TABLES: Readonly<{
    degrees: readonly string[];
    rotateCw: readonly string[];
    rotateCcw: readonly string[];
    hue: readonly string[];
    unit: readonly string[];
}>;
export declare function clampLiveMotion(value: number, min: number, max: number): number;
/** Pure exponential smoothing: cur += (target - cur) * (1 - exp(-dt / tau)). */
export declare function interpolateLiveMotion(current: number, target: number, dtMs: number, tauMs: number): number;
/** Shortest-path exponential hue interpolation in degrees. */
export declare function interpolateLiveMotionHue(current: number, target: number, dtMs: number, tauMs: number): number;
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
/**
 * Deterministically maps HUD visual telemetry + live activity into numeric
 * animation targets. When `out` is provided it is filled in place (no alloc).
 */
export declare function mapLiveMotionTargets(input: LiveMotionInput | null | undefined, out?: LiveMotionTargets): LiveMotionTargets;
export type LiveMotionPausedReason = 'none' | 'idle' | 'hidden' | 'reduced-motion' | 'battery' | 'no-raf' | 'destroyed';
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
export declare function createLiveMotion(options?: CreateLiveMotionOptions): LiveMotionController;
//# sourceMappingURL=liveMotion.d.ts.map