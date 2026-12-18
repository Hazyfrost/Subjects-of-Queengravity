/** Custom-model integration installed alongside the current vendor desktop runtime. */
import { app, BrowserWindow, dialog, session, shell } from 'electron';
import * as path from 'node:path';
import { registerCustomModelHandlers } from './customIpc';
import { getProxyPort, loadCustomModels, setHubHooks, setLanguageServerPortResolver, stopProxy } from './proxy';
import {
  getDeepseekStats,
  recordExternalDeepseekUsage,
  setDeepseekMonitorHooks,
} from './proxy/deepseekMonitor';
import { getHubRuntime, initHubRuntime, stopHubRuntime, type ProxyActivityEvent } from './hub/index';
import type { HubLiveDelta } from './hub/types';
import { resolveNativeSubagentToCustomModel } from './hub/nativeSubagentRouter';
import { evaluateNativeSubagentPolicy } from './hub/policyGuard';

let installed = false;

export function install(getLanguageServerPort: () => number): void {
  if (installed) return;
  installed = true;
  setLanguageServerPortResolver(getLanguageServerPort);

  const broadcast = (channel: string, payload: unknown): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(channel, payload);
    }
  };

  // v28 T2 — state pushes go only to visible/focused windows; background windows
  // are marked dirty and receive one fresh snapshot when focused again.
  type BroadcastWindow = {
    isDestroyed?: () => boolean;
    isVisible?: () => boolean;
    isFocused?: () => boolean;
    webContents?: {
      isDestroyed?: () => boolean;
      send?: (channel: string, payload: unknown) => void;
    };
    on?: (event: 'focus', listener: () => void) => unknown;
  };
  const dirtyWindows = new WeakSet<object>();
  const hookedWindows = new WeakSet<object>();
  let latestSnapshot: unknown;
  const isWindowActive = (win: BroadcastWindow): boolean => {
    try {
      if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return false;
      if (typeof win.isVisible === 'function' && !win.isVisible()) return false;
      if (typeof win.isFocused === 'function') return Boolean(win.isFocused());
      return true;
    } catch {
      return true;
    }
  };
  const sendStateToWindow = (win: BroadcastWindow, snapshot: unknown): void => {
    try {
      if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return;
      if (typeof win.webContents?.isDestroyed === 'function' && win.webContents.isDestroyed()) return;
      win.webContents?.send?.('hub:state', snapshot);
    } catch {
      /* a closing window must not break broadcasts */
    }
  };
  const sendDeltaToWindow = (win: BroadcastWindow, delta: HubLiveDelta): void => {
    try {
      if (typeof win.isDestroyed === 'function' && win.isDestroyed()) return;
      if (typeof win.webContents?.isDestroyed === 'function' && win.webContents.isDestroyed()) return;
      win.webContents?.send?.('hub:live-delta', delta);
    } catch {
      /* a closing window must not break broadcasts */
    }
  };
  const hookWindowFocusFlush = (win: BroadcastWindow): void => {
    if (!win || hookedWindows.has(win) || typeof win.on !== 'function') return;
    hookedWindows.add(win);
    try {
      win.on('focus', () => {
        if (!dirtyWindows.has(win)) return;
        dirtyWindows.delete(win);
        if (latestSnapshot !== undefined) sendStateToWindow(win, latestSnapshot);
      });
    } catch {
      /* optional window event support */
    }
  };
  const broadcastHubState = (snapshot: unknown): void => {
    latestSnapshot = snapshot;
    for (const win of BrowserWindow.getAllWindows()) {
      if (typeof win.isDestroyed === 'function' && win.isDestroyed()) continue;
      hookWindowFocusFlush(win);
      if (isWindowActive(win)) {
        dirtyWindows.delete(win);
        sendStateToWindow(win, snapshot);
      } else {
        dirtyWindows.add(win);
      }
    }
  };
  const broadcastHubLiveDelta = (delta: HubLiveDelta): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (typeof win.isDestroyed === 'function' && win.isDestroyed()) continue;
      hookWindowFocusFlush(win);
      if (isWindowActive(win)) {
        dirtyWindows.delete(win);
        sendDeltaToWindow(win, delta);
      } else {
        dirtyWindows.add(win);
      }
    }
  };

  let pendingPort = 0;

  void initHubRuntime({
    dataDir: path.join(app.getPath('home'), '.gemini', 'antigravity'),
    loadCustomModels,
    getDeepseekStats,
    onDeepseekUsage: recordExternalDeepseekUsage,
    attachToExternalServer: true,
    onStateBroadcast: (snapshot) => broadcastHubState(snapshot),
    onLiveDeltaBroadcast: (delta) => broadcastHubLiveDelta(delta),
    onFlashBroadcast: (event) => broadcast('hub:flash', event),
    openExternal: (url: string) =>
      shell
        .openExternal(url)
        .then(() => true)
        .catch(() => false),
  })
    .then((hub) => {
      if (pendingPort) hub.bindRuntimePort(pendingPort);
    })
    .catch((err) => console.error('[Hub] init failed:', err));

  setHubHooks?.({
    handleHttpRequest: (req, res) => {
      const hub = getHubRuntime();
      if (!hub) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'hub_unavailable' }));
        return false;
      }
      return hub.handleHttpRequest(req, res);
    },
    onPortBound: (port) => {
      pendingPort = port;
      const hub = getHubRuntime();
      if (hub) hub.bindRuntimePort(port);
    },
    onProxyStop: () => {
      void stopHubRuntime();
    },
    evaluateNativeSubagent: (selector, meta) => {
      const hub = getHubRuntime();
      if (!hub) return { allowed: true };
      // The proxy passes the loaded custom models: resolve the full Hub routing
      // chain (policy, lock, overrides, Hub targets) into one enabled model.
      if (meta?.customModels)
        return resolveNativeSubagentToCustomModel({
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
      return evaluateNativeSubagentPolicy(hub.store.getState(), meta?.typeName || selector);
    },
    reportProxyActivity: (ev) => {
      getHubRuntime()?.reportProxyActivity(ev as unknown as ProxyActivityEvent);
    },
    onSubagentActivity: (ev) => {
      getHubRuntime()?.reportProxyActivity(ev as unknown as ProxyActivityEvent);
    },
  });

  // Balance/usage updates from deepseekMonitor push fresh state to the HUD (throttled in Hub).
  setDeepseekMonitorHooks({
    onUpdate: () => {
      getHubRuntime()?.broadcastState();
    },
  });

  registerCustomModelHandlers(() => getHubRuntime());

  // Registered before the vendor's ready callback, without replacing its startup,
  // updater, WSL integration, certificate policy, or window configuration.
  void app.whenReady().then(() => {
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      const proxyPort = getProxyPort();
      const lsPort = getLanguageServerPort();
      if (!proxyPort || !lsPort) return callback({});
      const url = new URL(details.url);
      if (
        !['http:', 'https:'].includes(url.protocol) ||
        !['127.0.0.1', 'localhost'].includes(url.hostname) ||
        Number(url.port) !== lsPort
      ) {
        return callback({});
      }
      if (/(?:\/|\.)LanguageServerService\/SetCloudCodeURL$/.test(url.pathname)) {
        callback({ cancel: true });
      } else if (/(?:\/|\.)LanguageServerService\/GetAvailableModels$/.test(url.pathname)) {
        (callback as (value: { redirectURL: string }) => void)({
          redirectURL: `http://127.0.0.1:${proxyPort}/GetAvailableModels?ls=${encodeURIComponent(details.url)}`,
        });
      } else callback({});
    });
  });

  app.on('browser-window-created', (_event, win) => {
    win.webContents.on('did-fail-load', (_event, code, description, _url, isMainFrame) => {
      if (!isMainFrame || code === -3 || win.isDestroyed()) return;
      console.error('[Model Patch] Desktop page failed to load:', code, description);
      dialog.showErrorBox(
        'Antigravity could not load',
        `${description} (${code})\n\nCheck the Electron and language-server logs. ` +
          'If this began after an update, reinstall a clean vendor build and run the patch preflight again.',
      );
    });
    win.webContents.on('preload-error', (_event, _preload, error) => {
      console.error('[Model Patch] Preload failed:', error);
    });
  });
  app.on('will-quit', () => {
    setDeepseekMonitorHooks(undefined);
    void stopHubRuntime();
    void stopProxy();
  });
}
