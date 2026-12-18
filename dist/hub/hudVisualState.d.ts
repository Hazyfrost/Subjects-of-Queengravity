/**
 * HUD visual state arbitration (Contract UI v3.2 §3).
 *
 * Provides the pure `deriveHudVisualTelemetry(snapshot, nowMs)` formula and a
 * stateful tracker that handles the monotonic `settledSeq`, the 400ms
 * anti-flicker minimum run duration, and the 850ms one-shot `settled` phase.
 *
 * Node stdlib only; no I/O, no timers, no Electron.
 */
import type { HubFlashEvent, HubPublicSnapshot } from './types';
export type CapsuleVisualPhase = 'idle' | 'running' | 'parallel' | 'waiting' | 'degraded' | 'anomaly_low' | 'anomaly_high' | 'settled';
export type HudAnomalyLevel = 0 | 1 | 2 | 3 | 4 | 5 | 6;
export type HudDegradedReason = 'fallback' | 'model_cooldown' | 'multiplier_drift';
export interface HudVisualTelemetry {
    phase: CapsuleVisualPhase;
    activeCount: number;
    anomalyLevel: HudAnomalyLevel;
    anomalyCount: number;
    routingLocked: boolean;
    hasPendingTodo: boolean;
    degradedReason?: HudDegradedReason;
    waitingSinceMs?: number;
    settledSeq?: number;
}
export declare const WAITING_THRESHOLD_MS = 12000;
export declare const SETTLED_DURATION_MS = 850;
export declare const SETTLED_MIN_RUN_MS = 400;
export declare const SETTLED_ANTI_FLICKER_MS = 400;
export declare const FALLBACK_SIGNAL_TTL_MS = 15000;
/** Optional runtime signals that are derived outside `HubState`. */
export interface HudVisualSignals {
    fallbackActive?: boolean;
    fallbackAtMs?: number;
    modelCooldown?: boolean;
    multiplierDrift?: boolean;
    multiplierDriftAtMs?: number;
    credentialPaused?: boolean;
    checkinPending?: boolean;
    expiringSoon?: boolean;
    hasPendingTodo?: boolean;
    cliColdStart?: boolean;
    anomalyLevel?: number;
    anomalyCount?: number;
}
export interface HudWorkbuddyQuadLike {
    credentialHealth?: {
        status?: string;
    };
    checkin?: {
        mode?: 'client_link_only' | 'manual_link' | 'manual_api';
        serverVerified?: boolean;
        localDismissedDate?: string;
        lastAttemptAt?: string;
        blockedUntil?: string;
        lastError?: string;
        claimUrl?: string;
        endpoint?: string;
    };
    modelCooldowns?: Record<string, {
        untilMs?: number;
        reason?: string;
    }>;
    expiringSoonCredits?: number | null;
    actionAlerts?: Array<{
        code?: string;
        severity?: string;
    }>;
    totalRemaining?: number | null;
}
export interface HudWorkbuddyModelsLike {
    models?: Array<{
        driftDetected?: boolean;
        driftReason?: string;
    }>;
}
/** Snapshot shape accepted by `deriveHudVisualTelemetry` (plain `HubPublicSnapshot` is assignable). */
export interface HudVisualSnapshot extends HubPublicSnapshot {
    hudSignals?: HudVisualSignals;
    workbuddyQuad?: HudWorkbuddyQuadLike;
    workbuddyModels?: HudWorkbuddyModelsLike;
    lastFlash?: HubFlashEvent;
}
export interface HudVisualStateTrackerOptions {
    now?: () => number;
    waitingThresholdMs?: number;
    settledDurationMs?: number;
    minRunDurationMs?: number;
}
/**
 * Pure HUD visual-telemetry derivation (Contract UI v3.2 §3).
 * Strict priority: anomaly_high > anomaly_low > degraded > waiting > parallel >
 * running > settled > idle.
 */
export declare function deriveHudVisualTelemetry(snapshot: HubPublicSnapshot | HudVisualSnapshot | null | undefined, nowMs?: number): HudVisualTelemetry;
/**
 * Stateful tracker for HUD visual telemetry.
 *
 * - Tracks monotonic `settledSeq` (increments on >=400ms run end or anomaly clear).
 * - Anti-flicker: sub-400ms runs never trigger `settled`.
 * - `settled` lasts 850ms as a one-shot and is cancelled immediately by any new
 *   task or anomaly.
 */
export declare class HudVisualStateTracker {
    private readonly now;
    private readonly waitingThresholdMs;
    private readonly settledDurationMs;
    private readonly minRunDurationMs;
    private initialized;
    private lastAnomalyCount;
    private lastActiveCount;
    private runStartedAtMs;
    private settledSeq;
    private settledAtMs;
    private handledCompletedEndedAtMs;
    private lastTelemetry?;
    constructor(options?: HudVisualStateTrackerOptions);
    update(snapshot: HubPublicSnapshot | HudVisualSnapshot | null | undefined, nowMs?: number): HudVisualTelemetry;
    /** Returns the most recent telemetry snapshot, if `update()` has been called. */
    getTelemetry(): HudVisualTelemetry | undefined;
    /** Alias for `getTelemetry()`. */
    getState(): HudVisualTelemetry | undefined;
    /** Current monotonic settled sequence counter. */
    getSettledSeq(): number;
    reset(): void;
}
export declare function createHudVisualStateTracker(options?: HudVisualStateTrackerOptions): HudVisualStateTracker;
/** Short alias for `createHudVisualStateTracker`. */
export declare function createHudVisualTracker(options?: HudVisualStateTrackerOptions): HudVisualStateTracker;
//# sourceMappingURL=hudVisualState.d.ts.map