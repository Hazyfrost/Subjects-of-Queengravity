import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInContext } from 'node:vm';
import { JSDOM } from 'jsdom';
import ts from 'typescript';

const compile = (path: string) =>
  ts.transpileModule(readFileSync(resolve(path), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
const contextPreload = compile('src/contextUsagePreload.ts');
const customPreload = compile('src/customPreload.ts');
const ignoredSelector =
  '#agy-deepseek-hud, #agy-deepseek-popover, #agy-hub-analytics-popover, [data-agy-context-ring], #agy-custom-models-section, #agy-modal-overlay';
const idA = 'aaaaaaaa-1111-2222-3333-444444444444';
const settle = () => new Promise<void>((done) => setImmediate(done));
const openWindows: JSDOM[] = [];
afterEach(() => {
  for (const dom of openWindows.splice(0)) {
    dom.window.dispatchEvent(new dom.window.Event('pagehide'));
    dom.window.close();
  }
});

type Observation = { target: Node; options: MutationObserverInit };
type TimerEntry = { fn: (...args: unknown[]) => void; ms: number };

function instrumentWindow(dom: JSDOM) {
  const observations: Observation[] = [];
  const NativeMutationObserver = dom.window.MutationObserver;
  class RecordingMutationObserver {
    private readonly inner: MutationObserver;
    constructor(callback: MutationCallback) {
      this.inner = new NativeMutationObserver(callback);
    }
    observe(target: Node, options?: MutationObserverInit) {
      observations.push({ target, options: { ...(options || {}) } });
      this.inner.observe(target, options);
    }
    disconnect() {
      this.inner.disconnect();
    }
    takeRecords() {
      return this.inner.takeRecords();
    }
  }
  Object.defineProperty(dom.window, 'MutationObserver', {
    value: RecordingMutationObserver,
    configurable: true,
    writable: true,
  });

  let rafId = 0;
  const rafCallbacks = new Map<number, FrameRequestCallback>();
  const requestAnimationFrame = vi.fn((callback: FrameRequestCallback) => {
    const id = ++rafId;
    rafCallbacks.set(id, callback);
    return id;
  });
  const cancelAnimationFrame = vi.fn((id: number) => {
    rafCallbacks.delete(id);
  });
  let intervalId = 0;
  const intervals = new Map<number, TimerEntry>();
  const setIntervalMock = vi.fn((fn: (...args: unknown[]) => void, ms: number) => {
    const id = ++intervalId;
    intervals.set(id, { fn, ms });
    return id;
  });
  const clearIntervalMock = vi.fn((id: number) => {
    intervals.delete(id);
  });
  Object.defineProperty(dom.window, 'requestAnimationFrame', {
    value: requestAnimationFrame,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(dom.window, 'cancelAnimationFrame', {
    value: cancelAnimationFrame,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(dom.window, 'setInterval', {
    value: setIntervalMock,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(dom.window, 'clearInterval', {
    value: clearIntervalMock,
    configurable: true,
    writable: true,
  });

  let hidden = false;
  Object.defineProperty(dom.window.document, 'hidden', {
    configurable: true,
    get: () => hidden,
  });

  const flushRaf = () => {
    const pending = [...rafCallbacks.values()];
    rafCallbacks.clear();
    for (const callback of pending) callback(0);
  };
  const drainRaf = async () => {
    for (let guard = 0; guard < 10 && rafCallbacks.size > 0; guard++) {
      flushRaf();
      await settle();
    }
    await settle();
  };
  const resetScheduling = () => {
    rafCallbacks.clear();
    requestAnimationFrame.mockClear();
    cancelAnimationFrame.mockClear();
    clearIntervalMock.mockClear();
  };
  const setHidden = (value: boolean) => {
    hidden = value;
    dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));
  };
  return {
    observations,
    rafCallbacks,
    requestAnimationFrame,
    cancelAnimationFrame,
    intervals,
    setIntervalMock,
    clearIntervalMock,
    flushRaf,
    drainRaf,
    resetScheduling,
    setHidden,
  };
}

const conversationContentSelector =
  '[data-testid="conversation-view"], [role="article"], [role="log"], [contenteditable="true"]';
const isHandledMutationObserver = (item: Observation) =>
  item.options.childList === true || item.options.attributes === true;

function assertTargetedObservers(observations: Observation[], document: Document) {
  expect(observations.some((item) => item.options.characterData === true)).toBe(false);
  let targetedChildList = 0;
  for (const item of observations) {
    if (item.options.attributes) {
      expect(item.options.subtree).not.toBe(true);
      expect(item.options.characterData).not.toBe(true);
      expect(Array.isArray(item.options.attributeFilter)).toBe(true);
      expect((item.target as Element).closest(ignoredSelector)).toBeNull();
      continue;
    }
    if (!item.options.childList) continue;
    const target = item.target as Element;
    expect(item.options.attributes).not.toBe(true);
    expect(item.options.characterData).not.toBe(true);
    expect(target.closest(ignoredSelector)).toBeNull();
    if (item.target === document.body) {
      expect(item.options.subtree).toBe(false);
      continue;
    }
    expect(target.matches(conversationContentSelector)).toBe(false);
    if (item.options.subtree === true) {
      expect(target.querySelector(conversationContentSelector)).toBeNull();
    }
    targetedChildList++;
  }
  expect(observations.filter(isHandledMutationObserver).length).toBeGreaterThan(0);
  expect(observations.filter((item) => item.target === document.body && item.options.childList).length).toBe(1);
  expect(targetedChildList).toBeGreaterThan(0);
}

async function contextFixture(
  html = '<div data-testid="agent-input-box"><textarea></textarea><button data-testid="model-selector-trigger">Exact model</button></div>',
  route = `/c/${idA}`,
) {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
    url: `https://app.example${route}`,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  openWindows.push(dom);
  await new Promise<void>((done) => dom.window.addEventListener('DOMContentLoaded', () => done(), { once: true }));
  const control = instrumentWindow(dom);
  const requests: { payload: any; resolve: (value: any) => void }[] = [];
  const invoke = vi.fn((channel: string, payload?: unknown) => {
    if (channel === 'storage:get-custom-models') return Promise.resolve([]);
    if (channel === 'storage:get-chat-context-usage') {
      return new Promise((resolve) => requests.push({ payload, resolve }));
    }
    throw new Error(`Unexpected IPC ${channel}`);
  });
  Object.assign(dom.getInternalVMContext(), {
    exports: {},
    require: (name: string) => {
      if (name !== 'electron') throw new Error(`Sandbox dependency ${name}`);
      return { ipcRenderer: { invoke } };
    },
  });
  runInContext(contextPreload, dom.getInternalVMContext());
  dom.window.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
  await settle();
  control.flushRaf();
  await settle();
  control.resetScheduling();
  const document = dom.window.document;
  return {
    dom,
    document,
    invoke,
    requests,
    control,
    ring: () => document.querySelector<HTMLButtonElement>('[data-agy-context-ring]'),
    composer: () => document.querySelector<HTMLElement>('[data-testid="agent-input-box"]')!,
    trigger: () => document.querySelector<HTMLButtonElement>('[data-testid="model-selector-trigger"]')!,
  };
}

describe('v28 preload observer governance', () => {
  describe('contextUsagePreload', () => {
    it('observes body childList only and targets attributes instead of subtree attributes', async () => {
      const f = await contextFixture();
      const bodyObservation = f.control.observations.find(
        (item) => item.target === f.document.body && item.options.childList,
      );
      expect(bodyObservation?.options).toMatchObject({ childList: true, subtree: false });
      expect(bodyObservation?.options.characterData).toBeUndefined();
      expect(bodyObservation?.options.attributes).toBeUndefined();
      assertTargetedObservers(f.control.observations, f.document);
      const attributeTargets = f.control.observations
        .filter((item) => item.options.attributes)
        .map((item) => item.target as Element);
      expect(attributeTargets.length).toBeGreaterThan(0);
      expect(attributeTargets.every((target) => !target.closest(ignoredSelector))).toBe(true);
    });

    it('does not wake on editor typing mutations but still reacts to model trigger changes', async () => {
      const f = await contextFixture(
        '<div data-testid="agent-input-box"><textarea></textarea><div contenteditable="true" data-lexical-editor="true"><p>hello</p></div><button data-testid="model-selector-trigger">Exact model</button></div>',
      );
      const editor = f.document.querySelector<HTMLElement>('[contenteditable="true"]')!;
      const paragraph = editor.querySelector('p')!;
      paragraph.append(f.document.createElement('span'));
      paragraph.firstChild!.textContent = 'hello world';
      paragraph.remove();
      editor.append(f.document.createElement('p'));
      await settle();
      expect(f.control.requestAnimationFrame).not.toHaveBeenCalled();

      f.trigger().textContent = 'Typed model';
      await settle();
      expect(f.control.requestAnimationFrame).toHaveBeenCalledTimes(1);
    });

    it('ignores HUD/injected and unrelated chat mutations, and drops characterData observation', async () => {
      const f = await contextFixture();
      const hud = f.document.createElement('div');
      hud.id = 'agy-deepseek-hud';
      hud.innerHTML = '<span>HUD</span>';
      f.document.body.append(hud);
      hud.firstElementChild!.textContent = 'HUD updated';
      hud.setAttribute('class', 'active');
      for (const selector of [
        ['id', 'agy-deepseek-popover'],
        ['id', 'agy-hub-analytics-popover'],
        ['id', 'agy-custom-models-section'],
        ['id', 'agy-modal-overlay'],
        ['data-agy-context-ring', ''],
      ]) {
        const node = f.document.createElement('div');
        node.setAttribute(selector[0], selector[1]);
        node.textContent = 'injected';
        f.document.body.append(node);
      }
      const chat = f.document.createElement('div');
      chat.setAttribute('role', 'article');
      chat.textContent = 'streaming text';
      f.document.body.append(chat);
      chat.append(f.document.createElement('span'));
      chat.firstChild!.textContent = 'changed text node';

      const triggerText = f.trigger().firstChild!;
      triggerText.textContent = 'Text only change';
      f.document.body.setAttribute('class', 'unrelated');
      chat.setAttribute('data-state', 'open');
      chat.style.color = 'red';
      await settle();

      expect(f.control.requestAnimationFrame).not.toHaveBeenCalled();

      f.trigger().textContent = 'New model';
      await settle();
      expect(f.control.requestAnimationFrame).toHaveBeenCalledTimes(1);
    });

    it('coalesces relevant mutations into one animation frame', async () => {
      const f = await contextFixture();
      f.requests[0].resolve({ conversationId: idA, source: 'estimated', currentTokens: 100 });
      await settle();
      const composer = f.composer();
      composer.setAttribute('class', 'one');
      composer.setAttribute('aria-hidden', 'false');
      f.trigger().textContent = 'Changed model';
      f.trigger().setAttribute('data-state', 'open');
      await settle();
      expect(f.control.requestAnimationFrame).toHaveBeenCalledTimes(1);
      await f.control.drainRaf();
      expect(f.requests.at(-1)!.payload.modelName).toBe('Changed model');
    });

    it('remounts after targeted composer visibility attribute changes without focus', async () => {
      const f = await contextFixture();
      const initial = f.requests[0];
      initial.resolve({ conversationId: idA, source: 'estimated', currentTokens: 100 });
      await settle();
      expect(f.ring()).toBeTruthy();

      f.composer().hidden = true;
      await settle();
      expect(f.control.requestAnimationFrame).toHaveBeenCalledTimes(1);
      f.control.flushRaf();
      await settle();
      expect(f.ring()).toBeNull();

      f.control.resetScheduling();
      f.composer().hidden = false;
      await settle();
      expect(f.control.requestAnimationFrame).toHaveBeenCalledTimes(1);
      f.control.flushRaf();
      await settle();
      expect(f.ring()).toBeTruthy();
    });

    it('pauses polling and mutations while hidden, then refreshes once on visibilitychange', async () => {
      const f = await contextFixture();
      const initialRequest = f.requests[0];
      initialRequest.resolve({ conversationId: idA, source: 'estimated', currentTokens: 100 });
      await settle();
      expect(f.control.intervals.size).toBe(1);
      const pollEntry = [...f.control.intervals.values()][0];
      expect(pollEntry.ms).toBe(5000);
      const initialCalls = f.requests.length;

      f.control.setHidden(true);
      expect(f.control.clearIntervalMock).toHaveBeenCalled();
      expect(f.control.intervals.size).toBe(0);
      expect(f.control.observations.length).toBeGreaterThan(0);

      f.control.resetScheduling();
      f.trigger().textContent = 'Hidden model change';
      await settle();
      expect(f.control.requestAnimationFrame).not.toHaveBeenCalled();
      pollEntry.fn();
      await settle();
      expect(f.requests.length).toBe(initialCalls);

      f.control.resetScheduling();
      f.control.setHidden(false);
      await settle();
      expect(f.control.intervals.size).toBe(1);
      expect([...f.control.intervals.values()][0].ms).toBe(5000);
      expect(f.requests.length).toBe(initialCalls + 1);
      expect(f.requests.at(-1)!.payload.modelName).toBe('Hidden model change');
    });
  });

  describe('customPreload', () => {
    const baseModel = {
      name: 'models/primary',
      displayName: 'Primary',
      provider: 'openai',
      apiFormat: 'openai',
      apiUrl: 'https://provider.example/v1',
      apiKey: '********',
      externalModelName: 'model-a',
      enabled: true,
    };

    async function customFixture(options: {
      html?: string;
      models?: Record<string, unknown>[];
      url?: string;
    } = {}) {
      const html =
        options.html ??
        '<section id="settings"><h2>Models &amp; Usage</h2></section>' +
          '<main data-testid="conversation-view"><div role="article" id="chat"></div></main>';
      const dom = new JSDOM(`<!doctype html><html><head></head><body>${html}</body></html>`, {
        url: options.url ?? 'http://127.0.0.1:54321/settings',
        runScripts: 'outside-only',
        pretendToBeVisual: true,
      });
      openWindows.push(dom);
      await new Promise<void>((done) => dom.window.addEventListener('DOMContentLoaded', () => done(), { once: true }));
      const control = instrumentWindow(dom);
      let models = structuredClone(options.models ?? [baseModel]);
      const testAccount = vi.fn(() => ({ success: true, message: 'Quota checked', quota: { remaining: 50 } }));
      const handlers: Record<string, (...args: any[]) => unknown> = {
        'storage:get-custom-models': () => structuredClone(models),
        'storage:get-provider-presets': () => [],
        'storage:google-test-account': testAccount,
      };
      const invoke = vi.fn(async (channel: string, ...args: unknown[]) => {
        if (!handlers[channel]) throw new Error(`Unexpected IPC: ${channel}`);
        return handlers[channel](...args);
      });
      const context = dom.getInternalVMContext();
      Object.assign(context, {
        exports: {},
        require: (id: string) => {
          if (id !== 'electron') throw new Error(`Sandbox dependency: ${id}`);
          return { ipcRenderer: { invoke } };
        },
        Response,
        Request,
      });
      Object.assign(dom.window, {
        nativeStorage: Object.freeze({ getItems: vi.fn(), updateItems: vi.fn() }),
        fetch: vi.fn(async () => new Response('{"models":{}}', { headers: { 'content-type': 'application/json' } })),
      });
      const realNow = dom.window.Date.now;
      let timeOffset = 0;
      vi.spyOn(dom.window.Date, 'now').mockImplementation(() => realNow() + timeOffset);
      runInContext(customPreload, context);
      dom.window.dispatchEvent(new dom.window.Event('DOMContentLoaded'));
      await settle();
      await settle();
      control.flushRaf();
      await settle();
      control.resetScheduling();
      const document = dom.window.document;
      return {
        dom,
        document,
        invoke,
        testAccount,
        control,
        handlers,
        baseModel,
        advanceTime: (ms: number) => {
          timeOffset += ms;
        },
        section: () => document.getElementById('agy-custom-models-section'),
      };
    }

    it('observes body childList only and targets attributes for settings and picker surfaces', async () => {
      const f = await customFixture();
      const bodyObservation = f.control.observations.find(
        (item) => item.target === f.document.body && item.options.childList,
      );
      expect(bodyObservation?.options).toMatchObject({ childList: true, subtree: false });
      expect(bodyObservation?.options.characterData).toBeUndefined();
      expect(bodyObservation?.options.attributes).toBeUndefined();
      assertTargetedObservers(f.control.observations, f.document);
      const attributeObservations = f.control.observations.filter((item) => item.options.attributes);
      expect(attributeObservations.length).toBeGreaterThan(0);
      expect(attributeObservations.every((item) => item.target !== f.document.body)).toBe(true);
    });

    it('ignores mutations inside conversation and contenteditable editors', async () => {
      const f = await customFixture();
      const chat = f.document.getElementById('chat')!;
      const editor = f.document.createElement('div');
      editor.setAttribute('contenteditable', 'true');
      editor.setAttribute('data-lexical-editor', 'true');
      const paragraph = f.document.createElement('p');
      paragraph.textContent = 'draft';
      editor.append(paragraph);
      chat.append(editor);
      await settle();
      for (let index = 0; index < 6; index++) editor.append(f.document.createElement('p'));
      paragraph.append(f.document.createElement('span'));
      paragraph.firstChild!.textContent = 'draft updated';
      await settle();
      expect(f.control.requestAnimationFrame).not.toHaveBeenCalled();

      const settings = f.document.getElementById('settings')!;
      settings.append(f.document.createElement('div'));
      await settle();
      expect(f.control.requestAnimationFrame).toHaveBeenCalledTimes(1);
    });

    it('ignores HUD/injected and chat mutations, then coalesces relevant settings work', async () => {
      const f = await customFixture();
      const hud = f.document.createElement('div');
      hud.id = 'agy-deepseek-hud';
      hud.innerHTML = '<span>HUD</span>';
      f.document.body.append(hud);
      hud.setAttribute('class', 'active');
      hud.firstElementChild!.textContent = 'changed';
      for (const selector of [
        ['id', 'agy-deepseek-popover'],
        ['id', 'agy-hub-analytics-popover'],
        ['id', 'agy-modal-overlay'],
        ['data-agy-context-ring', ''],
      ]) {
        const node = f.document.createElement('div');
        node.setAttribute(selector[0], selector[1]);
        node.textContent = 'injected';
        f.document.body.append(node);
      }
      const chat = f.document.getElementById('chat')!;
      for (let index = 0; index < 10; index++) chat.append(f.document.createElement('p'));
      chat.firstChild!.textContent = 'streaming text';
      chat.setAttribute('class', 'streaming');
      chat.style.color = 'red';
      chat.setAttribute('data-state', 'open');
      const injectedContent = f.document.getElementById('agy-custom-models-content')!;
      for (let index = 0; index < 10; index++) injectedContent.append(f.document.createElement('span'));
      await settle();
      expect(f.control.requestAnimationFrame).not.toHaveBeenCalled();

      const settings = f.document.getElementById('settings')!;
      for (let index = 0; index < 5; index++) settings.append(f.document.createElement('div'));
      await settle();
      expect(f.control.requestAnimationFrame).toHaveBeenCalledTimes(1);
      f.control.flushRaf();
      await settle();
      expect(f.section()?.parentElement).toBe(settings);
    });

    it('reuses a valid mounted settings surface without full-document selector scans', async () => {
      const f = await customFixture();
      const scans = vi.fn((selector: string) =>
        f.dom.window.document.querySelectorAll(selector),
      );
      f.dom.window.document.querySelectorAll = scans as unknown as typeof f.dom.window.document.querySelectorAll;

      const settings = f.document.getElementById('settings')!;
      settings.append(f.document.createElement('div'));
      await settle();
      expect(f.control.requestAnimationFrame).toHaveBeenCalledTimes(1);
      f.control.flushRaf();
      await settle();
      expect(scans).not.toHaveBeenCalled();
      expect(f.section()?.parentElement).toBe(settings);
    });

    it('tracks settings dialog visibility with targeted attribute observation', async () => {
      const f = await customFixture({
        html:
          '<div role="dialog" aria-label="Settings"><section><h2>Models &amp; Usage</h2></section></div>' +
          '<main data-testid="conversation-view"></main>',
        url: 'http://127.0.0.1:54321/c/conversation',
      });
      const dialog = f.document.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(dialog.querySelector('#agy-custom-models-section')).toBeTruthy();

      dialog.style.display = 'none';
      await settle();
      expect(f.control.requestAnimationFrame).toHaveBeenCalledTimes(1);
      await f.control.drainRaf();
      expect(f.document.getElementById('agy-custom-models-section')).toBeNull();

      f.control.resetScheduling();
      dialog.style.display = '';
      await settle();
      expect(f.control.requestAnimationFrame).toHaveBeenCalledTimes(1);
      await f.control.drainRaf();
      expect(dialog.querySelector('#agy-custom-models-section')).toBeTruthy();
    });

    it('follows picker data-state changes without repeated document-wide queries', async () => {
      const f = await customFixture();
      const scans = vi.fn((selector: string) =>
        f.dom.window.document.querySelectorAll(selector),
      );
      f.dom.window.document.querySelectorAll = scans as unknown as typeof f.dom.window.document.querySelectorAll;
      const menu = f.document.createElement('div');
      menu.setAttribute('role', 'menu');
      menu.setAttribute('data-state', 'open');
      menu.innerHTML =
        '<div>Model</div><button role="menuitem" data-model="gemini">Gemini</button>' +
        '<button role="menuitem" data-model="claude">Claude</button><button role="menuitem">View Usage</button>';
      f.document.body.append(menu);
      await settle();
      expect(f.control.requestAnimationFrame).toHaveBeenCalledTimes(1);
      await f.control.drainRaf();
      expect(menu.querySelector('.agy-model-search-input')).toBeTruthy();

      f.control.resetScheduling();
      menu.setAttribute('data-state', 'closed');
      await settle();
      expect(f.control.requestAnimationFrame).toHaveBeenCalledTimes(1);
      await f.control.drainRaf();
      expect(menu.querySelector('.agy-model-search-input')).toBeNull();

      f.control.resetScheduling();
      menu.setAttribute('data-state', 'open');
      await settle();
      expect(f.control.requestAnimationFrame).toHaveBeenCalledTimes(1);
      await f.control.drainRaf();
      expect(menu.querySelector<HTMLInputElement>('.agy-model-search-input')?.value).toBe('');
      expect(scans).not.toHaveBeenCalled();
    });

    it('pauses the fleet timer while hidden and refreshes once on visibilitychange', async () => {
      const poolModel = {
        ...baseModel,
        provider: 'google-cloudcode',
        apiFormat: 'google',
        googleAccounts: [{ id: 'account-one', email: 'one@example.com', authMode: 'antigravity' }],
      };
      const f = await customFixture({ models: [poolModel] });
      await vi.waitFor(() => expect(f.testAccount).toHaveBeenCalled());
      expect(f.control.intervals.size).toBe(1);
      const entry = [...f.control.intervals.values()][0];
      expect(entry.ms).toBe(30_000);
      const fleetTimerId = [...f.control.intervals.keys()][0];
      f.testAccount.mockClear();

      f.control.setHidden(true);
      expect(f.control.clearIntervalMock).toHaveBeenCalledWith(fleetTimerId);
      expect(f.control.intervals.size).toBe(0);
      entry.fn();
      await settle();
      expect(f.testAccount).not.toHaveBeenCalled();

      f.advanceTime(130_000);
      f.control.setHidden(false);
      await vi.waitFor(() => expect(f.testAccount).toHaveBeenCalledTimes(1));
      expect(f.control.intervals.size).toBe(1);
      expect([...f.control.intervals.values()][0].ms).toBe(30_000);
    });

    it('skips fleet refreshes when there are no Google fleet members', async () => {
      const f = await customFixture();
      const entry = [...f.control.intervals.values()][0];
      expect(entry?.ms).toBe(30_000);
      f.testAccount.mockClear();
      entry.fn();
      await settle();
      expect(f.testAccount).not.toHaveBeenCalled();
    });
  });
});
