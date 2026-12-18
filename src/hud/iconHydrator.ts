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

import { hubIpcChannel } from './types';

/** Minimal IPC surface required by the hydrator. */
export interface IconHydratorIpc {
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
}

/** Result shape returned by the `hub:get-icon` IPC handler. */
interface GetIconResult {
  success?: boolean;
  providerId?: string;
  dataUrl?: string | null;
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

const ICON_CHANNEL = hubIpcChannel('get-icon');

/** Hard caps so long-lived HUD sessions never grow icon caches without bound. */
export const ICON_HYDRATOR_MAX_URLS = 64;
export const ICON_HYDRATOR_MAX_ATTEMPTED = 128;
export const ICON_HYDRATOR_MAX_IN_FLIGHT = 32;

function readEndpoint(el: Element): string | undefined {
  const raw = el.getAttribute('data-agy-icon-endpoint');
  return raw ? raw : undefined;
}

function requestKey(iconId: string, endpoint: string | undefined, theme: IconTheme): string {
  const base = endpoint ? `${iconId}\u0000${endpoint}` : iconId;
  return `${base}\u0000${theme}`;
}

function buildImg(doc: Document, dataUrl: string, label: string): HTMLImageElement {
  const img = doc.createElement('img');
  img.className = 'agy-hub-icon-img';
  img.src = dataUrl;
  img.alt = label;
  img.draggable = false;
  img.setAttribute('decoding', 'async');
  return img;
}

/**
 * Create an icon hydrator bound to the given IPC bridge.
 *
 * The returned `urls` map is shared with the renderer so subsequent renders can
 * inline already-resolved icons synchronously (avoiding a flash of monogram).
 */
export function createIconHydrator(ipc: IconHydratorIpc): IconHydrator {
  const urls = new Map<string, string>();
  const inFlight = new Map<string, Promise<string | null>>();
  // Keys (iconId/endpoint/theme) whose fetch already resolved to `null`; never
  // retried on subsequent live render ticks so offline/missing icons don't spam IPC.
  const attempted = new Set<string>();
  // Slots currently being hydrated so overlapping live ticks don't duplicate work.
  const activeSlots = new WeakSet<Element>();
  // Theme that produced the current `<img>` in a slot (enables idle theme swaps).
  const slotTheme = new WeakMap<Element, IconTheme>();
  let currentTheme: IconTheme = 'light';
  let generation = 0;

  function rememberUrl(iconId: string, dataUrl: string): void {
    if (urls.has(iconId)) urls.delete(iconId);
    urls.set(iconId, dataUrl);
    while (urls.size > ICON_HYDRATOR_MAX_URLS) {
      const oldest = urls.keys().next().value;
      if (oldest === undefined) break;
      urls.delete(oldest);
    }
  }

  function rememberFailedKey(key: string): void {
    if (attempted.has(key)) attempted.delete(key);
    attempted.add(key);
    while (attempted.size > ICON_HYDRATOR_MAX_ATTEMPTED) {
      const oldest = attempted.values().next().value;
      if (oldest === undefined) break;
      attempted.delete(oldest);
    }
  }

  function fetchIcon(iconId: string, endpoint?: string): Promise<string | null> {
    const cached = urls.get(iconId);
    if (cached) return Promise.resolve(cached);
    const theme = currentTheme;
    const gen = generation;
    const key = requestKey(iconId, endpoint, theme);
    if (attempted.has(key)) return Promise.resolve(null);
    const pending = inFlight.get(key);
    if (pending) return pending;

    const promise = (async (): Promise<string | null> => {
      try {
        const result = (await ipc.invoke(ICON_CHANNEL, iconId, endpoint, theme)) as GetIconResult | null;
        const dataUrl = result && result.success && typeof result.dataUrl === 'string' ? result.dataUrl : null;
        if (dataUrl) {
          // Only cache if the theme has not changed (or hydrator been destroyed) while awaiting.
          if (gen === generation && theme === currentTheme) rememberUrl(iconId, dataUrl);
        } else if (gen === generation) {
          rememberFailedKey(key);
        }
        return dataUrl;
      } catch {
        // Clear the in-flight slot explicitly on failure and remember a bounded
        // negative cache entry instead of retaining rejected promises.
        if (gen === generation) inFlight.delete(key);
        if (gen === generation) rememberFailedKey(key);
        return null;
      } finally {
        if (gen === generation) inFlight.delete(key);
      }
    })();

    if (inFlight.size < ICON_HYDRATOR_MAX_IN_FLIGHT) {
      inFlight.set(key, promise);
    }
    return promise;
  }

  function slotNeedsHydration(slot: HTMLElement): boolean {
    const hasImg = !!slot.querySelector('img.agy-hub-icon-img');
    if (!hasImg) return true;
    const hydratedFor = slotTheme.get(slot);
    return hydratedFor !== undefined && hydratedFor !== currentTheme;
  }

  async function hydrateSlot(slot: HTMLElement, iconId: string): Promise<void> {
    const themeAtStart = currentTheme;
    const genAtStart = generation;
    const endpoint = readEndpoint(slot);
    try {
      const dataUrl = await fetchIcon(iconId, endpoint);
      if (!dataUrl) return;
      // The slot may have been re-rendered/removed, or the theme/destroy state
      // may have changed while awaiting.
      if (genAtStart !== generation) return;
      if (themeAtStart !== currentTheme) return;
      if (!slot.isConnected) return;
      if (!slotNeedsHydration(slot)) return;

      const label = slot.getAttribute('aria-label') || iconId;
      const doc = slot.ownerDocument;
      const img = buildImg(doc, dataUrl, label);
      slot.classList.remove('agy-hub-icon-slot--mono');
      slot.classList.add('agy-hub-icon-slot--img');
      slot.replaceChildren(img);
      slotTheme.set(slot, themeAtStart);
    } finally {
      activeSlots.delete(slot);
    }
  }

  async function hydrate(root: ParentNode): Promise<void> {
    if (!root) return;
    const slots = Array.from(root.querySelectorAll<HTMLElement>('[data-agy-icon-id]'));
    if (slots.length === 0) return;

    const tasks: Promise<void>[] = [];
    for (const slot of slots) {
      if (activeSlots.has(slot)) continue;
      const iconId = slot.getAttribute('data-agy-icon-id');
      if (!iconId) continue;
      if (!slotNeedsHydration(slot)) continue;
      activeSlots.add(slot);
      tasks.push(hydrateSlot(slot, iconId));
    }
    if (tasks.length === 0) return;
    await Promise.all(tasks);
  }

  function setTheme(theme: IconTheme): void {
    if (theme === currentTheme) return;
    currentTheme = theme;
    generation += 1;
    // Monochrome icons are contrast-normalized per theme, so drop caches.
    urls.clear();
    attempted.clear();
    inFlight.clear();
  }

  function getTheme(): IconTheme {
    return currentTheme;
  }

  function destroy(): void {
    generation += 1;
    urls.clear();
    attempted.clear();
    inFlight.clear();
  }

  return {
    urls,
    get attemptedCount() {
      return attempted.size;
    },
    get inFlightCount() {
      return inFlight.size;
    },
    hydrate,
    setTheme,
    getTheme,
    destroy,
  };
}
