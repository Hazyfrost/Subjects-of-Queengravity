/**
 * Contract UI v2 §3 — theme-aware online brand icon hydration.
 *
 * Scans the rendered dock for `[data-agy-icon-id]` slots that do not yet have a
 * resolved icon, fetches them via the `hub:get-icon` IPC channel (passing the
 * active theme so monochrome icons are contrast-normalized), caches the
 * resulting `data:` URLs in memory, deduplicates in-flight requests, and swaps
 * the DOM to an `<img>` element (built with `createElement`, never innerHTML)
 * without flicker.
 *
 * v29 adds a 64-entry bounded URL cache, incremental/concurrent-safe slot
 * hydration, cached-theme swap support, and `destroy()` for clean teardown.
 *
 * Only relative `./types` imports are allowed here (HUD bundler constraint).
 */
/** Minimal IPC surface required by the hydrator. */
export interface IconHydratorIpc {
    invoke(channel: string, ...args: unknown[]): Promise<unknown>;
}
export type IconTheme = 'light' | 'dark';
export interface IconHydrator {
    /** In-memory cache of resolved icon data URLs keyed by icon id. */
    urls: Map<string, string>;
    /** Number of cached failed keys (diagnostic). */
    readonly attemptedCount: number;
    /** Number of in-flight icon fetches (diagnostic). */
    readonly inFlightCount: number;
    /** Fetch + swap any unresolved `[data-agy-icon-id]` slots under `root`. */
    hydrate(root: ParentNode): Promise<void>;
    /** Update the active theme; clears caches so icons re-fetch with contrast. */
    setTheme(theme: IconTheme): void;
    /** Current active theme (defaults to `'light'`). */
    getTheme(): IconTheme;
    /** Release caches and make any late in-flight completions inert (safe to call before reuse). */
    destroy(): void;
}
/** Hard caps so long-lived HUD sessions never grow icon caches without bound. */
export declare const ICON_HYDRATOR_MAX_URLS = 64;
export declare const ICON_HYDRATOR_MAX_ATTEMPTED = 128;
export declare const ICON_HYDRATOR_MAX_IN_FLIGHT = 32;
/**
 * Create an icon hydrator bound to the given IPC bridge.
 *
 * The returned `urls` map is shared with the renderer so subsequent renders can
 * inline already-resolved icons synchronously (avoiding a flash of monogram).
 */
export declare function createIconHydrator(ipc: IconHydratorIpc): IconHydrator;
//# sourceMappingURL=iconHydrator.d.ts.map