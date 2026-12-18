import { HubFlashEvent, HubPublicSnapshot, Stats } from './types';
export interface IpcLike {
    invoke(channel: string, ...args: unknown[]): Promise<any>;
    on(channel: string, listener: (...args: any[]) => void): unknown;
    send(channel: string, ...args: unknown[]): void;
    removeListener?(channel: string, listener: (...args: any[]) => void): void;
}
export interface FloatingHubDeps {
    ipc: IpcLike;
    document: Document;
    window: Window & typeof globalThis;
    now?: () => number;
}
export interface FloatingHubDiagnostics {
    positionBadgeCalls: number;
    renderBadgeCalls: number;
    renderPopoverCalls: number;
    iconUrls: number;
    iconAttempted: number;
    iconInFlight: number;
    liveDeltaApplied: number;
    leafWrites: number;
    popoverHtmlBuilds: number;
    animationFrames: number;
    animationPausedReason: string;
}
export interface FloatingHub {
    setStats(stats: Stats | null): void;
    setSnapshot(snapshot: HubPublicSnapshot | null): void;
    flash(event: HubFlashEvent): void;
    loadSubagentConfig(force?: boolean): Promise<void>;
    poll(): void;
    destroy(): void;
    readonly badge: HTMLDivElement | null;
    readonly popover: HTMLDivElement | null;
    readonly diagnostics: FloatingHubDiagnostics;
}
export declare function createFloatingHub(deps: FloatingHubDeps): FloatingHub;
//# sourceMappingURL=floatingHub.d.ts.map