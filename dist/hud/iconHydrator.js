"use strict";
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
Object.defineProperty(exports, "__esModule", { value: true });
exports.ICON_HYDRATOR_MAX_IN_FLIGHT = exports.ICON_HYDRATOR_MAX_ATTEMPTED = exports.ICON_HYDRATOR_MAX_URLS = void 0;
exports.createIconHydrator = createIconHydrator;
const types_1 = require("./types");
const ICON_CHANNEL = (0, types_1.hubIpcChannel)('get-icon');
/** Hard caps so long-lived HUD sessions never grow icon caches without bound. */
exports.ICON_HYDRATOR_MAX_URLS = 64;
exports.ICON_HYDRATOR_MAX_ATTEMPTED = 128;
exports.ICON_HYDRATOR_MAX_IN_FLIGHT = 32;
function readEndpoint(el) {
    const raw = el.getAttribute('data-agy-icon-endpoint');
    return raw ? raw : undefined;
}
function requestKey(iconId, endpoint, theme) {
    const base = endpoint ? `${iconId}\u0000${endpoint}` : iconId;
    return `${base}\u0000${theme}`;
}
function buildImg(doc, dataUrl, label) {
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
function createIconHydrator(ipc) {
    const urls = new Map();
    const inFlight = new Map();
    // Keys (iconId/endpoint/theme) whose fetch already resolved to `null`; never
    // retried on subsequent live render ticks so offline/missing icons don't spam IPC.
    const attempted = new Set();
    // Slots currently being hydrated so overlapping live ticks don't duplicate work.
    const activeSlots = new WeakSet();
    // Theme that produced the current `<img>` in a slot (enables idle theme swaps).
    const slotTheme = new WeakMap();
    let currentTheme = 'light';
    let generation = 0;
    function rememberUrl(iconId, dataUrl) {
        if (urls.has(iconId))
            urls.delete(iconId);
        urls.set(iconId, dataUrl);
        while (urls.size > exports.ICON_HYDRATOR_MAX_URLS) {
            const oldest = urls.keys().next().value;
            if (oldest === undefined)
                break;
            urls.delete(oldest);
        }
    }
    function rememberFailedKey(key) {
        if (attempted.has(key))
            attempted.delete(key);
        attempted.add(key);
        while (attempted.size > exports.ICON_HYDRATOR_MAX_ATTEMPTED) {
            const oldest = attempted.values().next().value;
            if (oldest === undefined)
                break;
            attempted.delete(oldest);
        }
    }
    function fetchIcon(iconId, endpoint) {
        const cached = urls.get(iconId);
        if (cached)
            return Promise.resolve(cached);
        const theme = currentTheme;
        const gen = generation;
        const key = requestKey(iconId, endpoint, theme);
        if (attempted.has(key))
            return Promise.resolve(null);
        const pending = inFlight.get(key);
        if (pending)
            return pending;
        const promise = (async () => {
            try {
                const result = (await ipc.invoke(ICON_CHANNEL, iconId, endpoint, theme));
                const dataUrl = result && result.success && typeof result.dataUrl === 'string' ? result.dataUrl : null;
                if (dataUrl) {
                    // Only cache if the theme has not changed (or hydrator been destroyed) while awaiting.
                    if (gen === generation && theme === currentTheme)
                        rememberUrl(iconId, dataUrl);
                }
                else if (gen === generation) {
                    rememberFailedKey(key);
                }
                return dataUrl;
            }
            catch {
                // Clear the in-flight slot explicitly on failure and remember a bounded
                // negative cache entry instead of retaining rejected promises.
                if (gen === generation)
                    inFlight.delete(key);
                if (gen === generation)
                    rememberFailedKey(key);
                return null;
            }
            finally {
                if (gen === generation)
                    inFlight.delete(key);
            }
        })();
        if (inFlight.size < exports.ICON_HYDRATOR_MAX_IN_FLIGHT) {
            inFlight.set(key, promise);
        }
        return promise;
    }
    function slotNeedsHydration(slot) {
        const hasImg = !!slot.querySelector('img.agy-hub-icon-img');
        if (!hasImg)
            return true;
        const hydratedFor = slotTheme.get(slot);
        return hydratedFor !== undefined && hydratedFor !== currentTheme;
    }
    async function hydrateSlot(slot, iconId) {
        const themeAtStart = currentTheme;
        const genAtStart = generation;
        const endpoint = readEndpoint(slot);
        try {
            const dataUrl = await fetchIcon(iconId, endpoint);
            if (!dataUrl)
                return;
            // The slot may have been re-rendered/removed, or the theme/destroy state
            // may have changed while awaiting.
            if (genAtStart !== generation)
                return;
            if (themeAtStart !== currentTheme)
                return;
            if (!slot.isConnected)
                return;
            if (!slotNeedsHydration(slot))
                return;
            const label = slot.getAttribute('aria-label') || iconId;
            const doc = slot.ownerDocument;
            const img = buildImg(doc, dataUrl, label);
            slot.classList.remove('agy-hub-icon-slot--mono');
            slot.classList.add('agy-hub-icon-slot--img');
            slot.replaceChildren(img);
            slotTheme.set(slot, themeAtStart);
        }
        finally {
            activeSlots.delete(slot);
        }
    }
    async function hydrate(root) {
        if (!root)
            return;
        const slots = Array.from(root.querySelectorAll('[data-agy-icon-id]'));
        if (slots.length === 0)
            return;
        const tasks = [];
        for (const slot of slots) {
            if (activeSlots.has(slot))
                continue;
            const iconId = slot.getAttribute('data-agy-icon-id');
            if (!iconId)
                continue;
            if (!slotNeedsHydration(slot))
                continue;
            activeSlots.add(slot);
            tasks.push(hydrateSlot(slot, iconId));
        }
        if (tasks.length === 0)
            return;
        await Promise.all(tasks);
    }
    function setTheme(theme) {
        if (theme === currentTheme)
            return;
        currentTheme = theme;
        generation += 1;
        // Monochrome icons are contrast-normalized per theme, so drop caches.
        urls.clear();
        attempted.clear();
        inFlight.clear();
    }
    function getTheme() {
        return currentTheme;
    }
    function destroy() {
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
//# sourceMappingURL=iconHydrator.js.map