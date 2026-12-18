"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.install = install;
/** Custom-model integration installed alongside the current vendor desktop runtime. */
const electron_1 = require("electron");
const path = __importStar(require("node:path"));
const customIpc_1 = require("./customIpc");
const proxy_1 = require("./proxy");
const deepseekMonitor_1 = require("./proxy/deepseekMonitor");
const index_1 = require("./hub/index");
const nativeSubagentRouter_1 = require("./hub/nativeSubagentRouter");
const policyGuard_1 = require("./hub/policyGuard");
let installed = false;
function install(getLanguageServerPort) {
    if (installed)
        return;
    installed = true;
    (0, proxy_1.setLanguageServerPortResolver)(getLanguageServerPort);
    const broadcast = (channel, payload) => {
        for (const win of electron_1.BrowserWindow.getAllWindows()) {
            if (!win.isDestroyed())
                win.webContents.send(channel, payload);
        }
    };
    const dirtyWindows = new WeakSet();
    const hookedWindows = new WeakSet();
    let latestSnapshot;
    const isWindowActive = (win) => {
        try {
            if (typeof win.isDestroyed === 'function' && win.isDestroyed())
                return false;
            if (typeof win.isVisible === 'function' && !win.isVisible())
                return false;
            if (typeof win.isFocused === 'function')
                return Boolean(win.isFocused());
            return true;
        }
        catch {
            return true;
        }
    };
    const sendStateToWindow = (win, snapshot) => {
        try {
            if (typeof win.isDestroyed === 'function' && win.isDestroyed())
                return;
            if (typeof win.webContents?.isDestroyed === 'function' && win.webContents.isDestroyed())
                return;
            win.webContents?.send?.('hub:state', snapshot);
        }
        catch {
            /* a closing window must not break broadcasts */
        }
    };
    const sendDeltaToWindow = (win, delta) => {
        try {
            if (typeof win.isDestroyed === 'function' && win.isDestroyed())
                return;
            if (typeof win.webContents?.isDestroyed === 'function' && win.webContents.isDestroyed())
                return;
            win.webContents?.send?.('hub:live-delta', delta);
        }
        catch {
            /* a closing window must not break broadcasts */
        }
    };
    const hookWindowFocusFlush = (win) => {
        if (!win || hookedWindows.has(win) || typeof win.on !== 'function')
            return;
        hookedWindows.add(win);
        try {
            win.on('focus', () => {
                if (!dirtyWindows.has(win))
                    return;
                dirtyWindows.delete(win);
                if (latestSnapshot !== undefined)
                    sendStateToWindow(win, latestSnapshot);
            });
        }
        catch {
            /* optional window event support */
        }
    };
    const broadcastHubState = (snapshot) => {
        latestSnapshot = snapshot;
        for (const win of electron_1.BrowserWindow.getAllWindows()) {
            if (typeof win.isDestroyed === 'function' && win.isDestroyed())
                continue;
            hookWindowFocusFlush(win);
            if (isWindowActive(win)) {
                dirtyWindows.delete(win);
                sendStateToWindow(win, snapshot);
            }
            else {
                dirtyWindows.add(win);
            }
        }
    };
    const broadcastHubLiveDelta = (delta) => {
        for (const win of electron_1.BrowserWindow.getAllWindows()) {
            if (typeof win.isDestroyed === 'function' && win.isDestroyed())
                continue;
            hookWindowFocusFlush(win);
            if (isWindowActive(win)) {
                dirtyWindows.delete(win);
                sendDeltaToWindow(win, delta);
            }
            else {
                dirtyWindows.add(win);
            }
        }
    };
    let pendingPort = 0;
    void (0, index_1.initHubRuntime)({
        dataDir: path.join(electron_1.app.getPath('home'), '.gemini', 'antigravity'),
        loadCustomModels: proxy_1.loadCustomModels,
        getDeepseekStats: deepseekMonitor_1.getDeepseekStats,
        onDeepseekUsage: deepseekMonitor_1.recordExternalDeepseekUsage,
        attachToExternalServer: true,
        onStateBroadcast: (snapshot) => broadcastHubState(snapshot),
        onLiveDeltaBroadcast: (delta) => broadcastHubLiveDelta(delta),
        onFlashBroadcast: (event) => broadcast('hub:flash', event),
        openExternal: (url) => electron_1.shell
            .openExternal(url)
            .then(() => true)
            .catch(() => false),
    })
        .then((hub) => {
        if (pendingPort)
            hub.bindRuntimePort(pendingPort);
    })
        .catch((err) => console.error('[Hub] init failed:', err));
    (0, proxy_1.setHubHooks)?.({
        handleHttpRequest: (req, res) => {
            const hub = (0, index_1.getHubRuntime)();
            if (!hub) {
                res.writeHead(503, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: false, error: 'hub_unavailable' }));
                return false;
            }
            return hub.handleHttpRequest(req, res);
        },
        onPortBound: (port) => {
            pendingPort = port;
            const hub = (0, index_1.getHubRuntime)();
            if (hub)
                hub.bindRuntimePort(port);
        },
        onProxyStop: () => {
            void (0, index_1.stopHubRuntime)();
        },
        evaluateNativeSubagent: (selector, meta) => {
            const hub = (0, index_1.getHubRuntime)();
            if (!hub)
                return { allowed: true };
            // The proxy passes the loaded custom models: resolve the full Hub routing
            // chain (policy, lock, overrides, Hub targets) into one enabled model.
            if (meta?.customModels)
                return (0, nativeSubagentRouter_1.resolveNativeSubagentToCustomModel)({
                    state: hub.store.getState(),
                    configs: hub.store.getConfigs(),
                    customModels: meta.customModels,
                    selector,
                    typeName: meta.typeName,
                    role: meta.role,
                    preferredDeepseek: meta.preferredDeepseek,
                    ...(hub.workbuddyModels
                        ? { workbuddyModels: hub.workbuddyModels.getSnapshot(Date.now()).models }
                        : {}),
                });
            return (0, policyGuard_1.evaluateNativeSubagentPolicy)(hub.store.getState(), meta?.typeName || selector);
        },
        reportProxyActivity: (ev) => {
            (0, index_1.getHubRuntime)()?.reportProxyActivity(ev);
        },
        onSubagentActivity: (ev) => {
            (0, index_1.getHubRuntime)()?.reportProxyActivity(ev);
        },
    });
    // Balance/usage updates from deepseekMonitor push fresh state to the HUD (throttled in Hub).
    (0, deepseekMonitor_1.setDeepseekMonitorHooks)({
        onUpdate: () => {
            (0, index_1.getHubRuntime)()?.broadcastState();
        },
    });
    (0, customIpc_1.registerCustomModelHandlers)(() => (0, index_1.getHubRuntime)());
    // Registered before the vendor's ready callback, without replacing its startup,
    // updater, WSL integration, certificate policy, or window configuration.
    void electron_1.app.whenReady().then(() => {
        electron_1.session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
            const proxyPort = (0, proxy_1.getProxyPort)();
            const lsPort = getLanguageServerPort();
            if (!proxyPort || !lsPort)
                return callback({});
            const url = new URL(details.url);
            if (!['http:', 'https:'].includes(url.protocol) ||
                !['127.0.0.1', 'localhost'].includes(url.hostname) ||
                Number(url.port) !== lsPort) {
                return callback({});
            }
            if (/(?:\/|\.)LanguageServerService\/SetCloudCodeURL$/.test(url.pathname)) {
                callback({ cancel: true });
            }
            else if (/(?:\/|\.)LanguageServerService\/GetAvailableModels$/.test(url.pathname)) {
                callback({
                    redirectURL: `http://127.0.0.1:${proxyPort}/GetAvailableModels?ls=${encodeURIComponent(details.url)}`,
                });
            }
            else
                callback({});
        });
    });
    electron_1.app.on('browser-window-created', (_event, win) => {
        win.webContents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
            if (!isMainFrame || code === -3 || win.isDestroyed())
                return;
            console.error('[Model Patch] Desktop page failed to load:', code, description);
            electron_1.dialog.showErrorBox('Antigravity could not load', `${description} (${code})\n\nCheck the Electron and language-server logs. ` +
                'If this began after an update, reinstall a clean vendor build and run the patch preflight again.');
        });
        win.webContents.on('preload-error', (_event, _preload, error) => {
            console.error('[Model Patch] Preload failed:', error);
        });
    });
    electron_1.app.on('will-quit', () => {
        (0, deepseekMonitor_1.setDeepseekMonitorHooks)(undefined);
        void (0, index_1.stopHubRuntime)();
        void (0, proxy_1.stopProxy)();
    });
}
//# sourceMappingURL=desktop.js.map