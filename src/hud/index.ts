/**
 * HUD preload entry point (Contract v1 §7).
 *
 * `scripts/bundle-hud.mjs` folds `dist/hud/*.js` into ONE self-contained IIFE
 * whose only external `require()` is `require('electron')`.
 */
import { ipcRenderer } from 'electron';
import { createFloatingHub, FloatingHub } from './floatingHub';

declare global {
  interface Window {
    __agyHubHud?: FloatingHub;
  }
}

function boot(): void {
  if (window.__agyHubHud) return;
  window.__agyHubHud = createFloatingHub({
    ipc: ipcRenderer as unknown as Parameters<typeof createFloatingHub>[0]['ipc'],
    document,
    window,
  });
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}
