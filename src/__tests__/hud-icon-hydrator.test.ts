import { describe, expect, it, vi } from 'vitest';
import { JSDOM } from 'jsdom';
import {
  createIconHydrator,
  ICON_HYDRATOR_MAX_ATTEMPTED,
  ICON_HYDRATOR_MAX_IN_FLIGHT,
  ICON_HYDRATOR_MAX_URLS,
} from '../hud/iconHydrator';

function makeRoot(ids: string[]) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>');
  const doc = dom.window.document;
  const root = doc.createElement('div');
  root.innerHTML = ids.map((id) => `<span data-agy-icon-id="${id}"></span>`).join('');
  doc.body.appendChild(root);
  return { dom, doc, root };
}

describe('iconHydrator bounded caches', () => {
  it('caps the resolved urls map and evicts oldest entries', async () => {
    const total = ICON_HYDRATOR_MAX_URLS + 12;
    const ids = Array.from({ length: total }, (_, i) => `icon-${i}`);
    const ipc = {
      invoke: vi.fn(async (_channel: string, iconId: string) => ({
        success: true,
        providerId: iconId,
        dataUrl: `data:image/png;base64,${iconId}`,
      })),
    };
    const hydrator = createIconHydrator(ipc);
    const { root, dom } = makeRoot(ids);

    await hydrator.hydrate(root);
    expect(ipc.invoke).toHaveBeenCalledTimes(total);
    expect(hydrator.urls.size).toBe(ICON_HYDRATOR_MAX_URLS);
    expect(hydrator.urls.has('icon-0')).toBe(false);
    expect(hydrator.urls.has(`icon-${total - 1}`)).toBe(true);
    expect(hydrator.inFlightCount).toBe(0);

    hydrator.setTheme('dark');
    expect(hydrator.urls.size).toBe(0);
    expect(hydrator.attemptedCount).toBe(0);
    expect(hydrator.inFlightCount).toBe(0);
    dom.window.close();
  });

  it('caps failed attempts and retries only evicted keys', async () => {
    const total = ICON_HYDRATOR_MAX_ATTEMPTED + 10;
    const ids = Array.from({ length: total }, (_, i) => `bad-${i}`);
    const ipc = {
      invoke: vi.fn(async (_channel: string, iconId: string) => ({
        success: false,
        providerId: iconId,
        dataUrl: null,
      })),
    };
    const hydrator = createIconHydrator(ipc);
    const { root, dom } = makeRoot(ids);

    await hydrator.hydrate(root);
    expect(ipc.invoke).toHaveBeenCalledTimes(total);
    expect(hydrator.attemptedCount).toBe(ICON_HYDRATOR_MAX_ATTEMPTED);
    expect(hydrator.inFlightCount).toBe(0);

    await hydrator.hydrate(root);
    // Only the 10 evicted oldest failures are attempted again.
    expect(ipc.invoke).toHaveBeenCalledTimes(total + 10);
    expect(hydrator.attemptedCount).toBe(ICON_HYDRATOR_MAX_ATTEMPTED);
    dom.window.close();
  });

  it('clears in-flight entries on rejection and does not spam repeat failures', async () => {
    const ipc = {
      invoke: vi.fn(async () => {
        throw new Error('network down');
      }),
    };
    const hydrator = createIconHydrator(ipc);
    const { root, dom } = makeRoot(['reject-1']);

    await hydrator.hydrate(root);
    expect(hydrator.inFlightCount).toBe(0);
    expect(hydrator.attemptedCount).toBe(1);

    await hydrator.hydrate(root);
    expect(ipc.invoke).toHaveBeenCalledTimes(1);
    dom.window.close();
  });

  it('bounds the in-flight map for many concurrent icon fetches', async () => {
    const total = ICON_HYDRATOR_MAX_IN_FLIGHT + 8;
    const ids = Array.from({ length: total }, (_, i) => `slow-${i}`);
    const pending = new Map<string, (value: unknown) => void>();
    const ipc = {
      invoke: vi.fn(
        (_channel: string, iconId: string) =>
          new Promise((resolve) => {
            pending.set(iconId, resolve);
          }),
      ),
    };
    const hydrator = createIconHydrator(ipc);
    const { root, dom } = makeRoot(ids);

    const hydration = hydrator.hydrate(root);
    expect(ipc.invoke).toHaveBeenCalledTimes(total);
    expect(hydrator.inFlightCount).toBe(ICON_HYDRATOR_MAX_IN_FLIGHT);

    for (const [id, resolve] of pending) {
      resolve({ success: true, providerId: id, dataUrl: 'data:image/png;base64,AAAA' });
    }
    await hydration;
    expect(hydrator.inFlightCount).toBe(0);
    expect(hydrator.urls.size).toBe(total);
    expect(hydrator.urls.size).toBeLessThanOrEqual(ICON_HYDRATOR_MAX_URLS);
    dom.window.close();
  });
});
