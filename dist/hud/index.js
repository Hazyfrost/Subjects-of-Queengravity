"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
/**
 * HUD preload entry point (Contract v1 §7).
 *
 * `scripts/bundle-hud.mjs` folds `dist/hud/*.js` into ONE self-contained IIFE
 * whose only external `require()` is `require('electron')`.
 */
const electron_1 = require("electron");
const floatingHub_1 = require("./floatingHub");
function boot() {
    if (window.__agyHubHud)
        return;
    window.__agyHubHud = (0, floatingHub_1.createFloatingHub)({
        ipc: electron_1.ipcRenderer,
        document,
        window,
    });
}
if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', boot, { once: true });
}
else {
    boot();
}
//# sourceMappingURL=index.js.map