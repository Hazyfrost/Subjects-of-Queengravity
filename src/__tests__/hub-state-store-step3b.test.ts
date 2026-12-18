import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { HubStateStore } from '../hub/stateStore';
import type { HubState } from '../hub/types';

const NOW = Date.parse('2026-12-17T00:00:00.000Z');

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hub-state-step3b-'));
}

function statePath(dir: string): string {
  return path.join(dir, 'hub', 'hub-state.json');
}

function writePersisted(dir: string, state: unknown): void {
  fs.mkdirSync(path.join(dir, 'hub'), { recursive: true });
  fs.writeFileSync(statePath(dir), JSON.stringify(state), 'utf8');
}

function readPersisted(dir: string): HubState {
  return JSON.parse(fs.readFileSync(statePath(dir), 'utf8')) as HubState;
}

function persistedBase(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    updatedAt: new Date(NOW).toISOString(),
    routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
    ui: { pinnedSlots: [] },
    ...extra,
  };
}

const dirs: string[] = [];
const stores: HubStateStore[] = [];

function trackDir(): string {
  const dir = makeTempDir();
  dirs.push(dir);
  return dir;
}

function openStore(dir: string): HubStateStore {
  const store = new HubStateStore({ dataDir: dir, now: () => NOW, watch: false });
  stores.push(store);
  return store;
}

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.dispose();
    } catch {
      /* ignore */
    }
  }
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Step 3b-1 state migration: overrides -> defaults/lock', () => {
  it('migrates free_then_cheap to subagentDefaults and fixed to lock for MCP and native keys', () => {
    const dir = trackDir();
    writePersisted(
      dir,
      persistedBase({
        subagentOverrides: {
          delegate_heavy_subagent: { mode: 'free_then_cheap', thinkingLevel: 'high' },
          offload_fast_task: {
            mode: 'fixed',
            target: 'cheap:cheap-model',
            thinkingLevel: 'low',
          },
          research: { mode: 'free_then_cheap', thinkingLevel: 'medium' },
          explore: { mode: 'fixed', target: 'zhipu:glm-4.5', thinkingLevel: 'off' },
          self: {
            mode: 'lock',
            target: 'openrouter:openai/gpt-4o-mini',
            thinkingLevel: 'high',
          },
          bogus: { mode: 'not_a_mode' },
        },
        subagentDefaults: {
          custom: { strategy: 'cheap_workhorse', thinkingLevel: 'low' },
          bad: { strategy: 'not_a_strategy', thinkingLevel: 'low' },
        },
      }),
    );

    const store = openStore(dir);
    const state = store.getState();

    expect(state.subagentDefaults).toEqual({
      delegate_heavy_subagent: { strategy: 'free_then_cheap', thinkingLevel: 'high' },
      research: { strategy: 'free_then_cheap', thinkingLevel: 'medium' },
      custom: { strategy: 'cheap_workhorse', thinkingLevel: 'low' },
    });
    expect(state.subagentOverrides).toEqual({
      offload_fast_task: { mode: 'lock', target: 'cheap:cheap-model', thinkingLevel: 'low' },
      explore: { mode: 'lock', target: 'zhipu:glm-4.5', thinkingLevel: 'off' },
      self: {
        mode: 'lock',
        target: 'openrouter:openai/gpt-4o-mini',
        thinkingLevel: 'high',
      },
    });
    expect(state.subagentOverrides?.delegate_heavy_subagent).toBeUndefined();
    expect(state.subagentOverrides?.research).toBeUndefined();
    expect(state.subagentOverrides?.bogus).toBeUndefined();
    expect(state.subagentDefaults?.bad).toBeUndefined();

    const persisted = readPersisted(dir);
    expect(persisted.subagentDefaults).toEqual(state.subagentDefaults);
    expect(persisted.subagentOverrides).toEqual(state.subagentOverrides);
  });

  it('preserves absence of subagentDefaults when empty and drops invalid thinkingLevel', () => {
    const dir = trackDir();
    writePersisted(
      dir,
      persistedBase({
        subagentOverrides: {
          explore: { mode: 'fixed', target: 'cheap:x', thinkingLevel: 'ultra' },
        },
      }),
    );

    const store = openStore(dir);
    const state = store.getState();
    expect(state.subagentOverrides).toEqual({ explore: { mode: 'lock', target: 'cheap:x' } });
    expect(state.subagentDefaults).toBeUndefined();

    const persistedRaw = JSON.parse(fs.readFileSync(statePath(dir), 'utf8')) as Record<
      string,
      unknown
    >;
    expect('subagentDefaults' in persistedRaw).toBe(false);
  });

  it('sanitizes subagentDefaults values on load', () => {
    const dir = trackDir();
    writePersisted(
      dir,
      persistedBase({
        subagentDefaults: {
          ok: { strategy: 'free_first', thinkingLevel: 'medium' },
          invalidLevel: { strategy: 'workbuddy_or_workhorse', thinkingLevel: 'max' },
          invalidStrategy: { strategy: 'free_lunch' },
          notObject: 'nope',
        },
      }),
    );

    const state = openStore(dir).getState();
    expect(state.subagentDefaults).toEqual({
      ok: { strategy: 'free_first', thinkingLevel: 'medium' },
      invalidLevel: { strategy: 'workbuddy_or_workhorse' },
    });
  });
});

describe('Step 3b-1 routing optional fields', () => {
  it('preserves paidFamilyOrder and nativeTierFallbackMode on load and via setRouting', () => {
    const dir = trackDir();
    writePersisted(
      dir,
      persistedBase({
        routing: {
          allowAgentPickEngine: false,
          lockedTarget: 'auto',
          paidFamilyOrder: 'api_first',
          nativeTierFallbackMode: 'block',
        },
      }),
    );

    const store = openStore(dir);
    expect(store.getState().routing).toEqual({
      allowAgentPickEngine: false,
      lockedTarget: 'auto',
      paidFamilyOrder: 'api_first',
      nativeTierFallbackMode: 'block',
    });
    expect(readPersisted(dir).routing).toEqual(store.getState().routing);

    store.setRouting({
      paidFamilyOrder: 'workbuddy_first',
      nativeTierFallbackMode: 'passthrough_with_warning',
    });
    expect(store.getState().routing).toMatchObject({
      paidFamilyOrder: 'workbuddy_first',
      nativeTierFallbackMode: 'passthrough_with_warning',
    });
    expect(readPersisted(dir).routing).toMatchObject({
      paidFamilyOrder: 'workbuddy_first',
      nativeTierFallbackMode: 'passthrough_with_warning',
    });
  });

  it('drops invalid routing optional values and preserves absence', () => {
    const dir = trackDir();
    writePersisted(
      dir,
      persistedBase({
        routing: {
          allowAgentPickEngine: true,
          lockedTarget: 'auto',
          paidFamilyOrder: 'bogus',
          nativeTierFallbackMode: 'warn',
        },
      }),
    );

    const store = openStore(dir);
    expect(store.getState().routing.paidFamilyOrder).toBeUndefined();
    expect(store.getState().routing.nativeTierFallbackMode).toBeUndefined();
    expect('paidFamilyOrder' in readPersisted(dir).routing).toBe(false);
    expect('nativeTierFallbackMode' in readPersisted(dir).routing).toBe(false);
  });
});

describe('Step 3b-1 setSubagentOverride / setSubagentDefault', () => {
  it('writes free_then_cheap to subagentDefaults and clears the override', () => {
    const dir = trackDir();
    const store = openStore(dir);

    store.setSubagentOverride('research', { mode: 'lock', target: 'cheap:cheap-model' });
    store.setSubagentOverride('research', { mode: 'free_then_cheap', thinkingLevel: 'high' });

    expect(store.getState().subagentOverrides?.research).toBeUndefined();
    expect(store.getState().subagentDefaults?.research).toEqual({
      strategy: 'free_then_cheap',
      thinkingLevel: 'high',
    });
    expect(readPersisted(dir).subagentDefaults?.research).toEqual({
      strategy: 'free_then_cheap',
      thinkingLevel: 'high',
    });
  });

  it('normalizes lock/fixed to lock and clears any default', () => {
    const dir = trackDir();
    const store = openStore(dir);

    store.setSubagentOverride('explore', { mode: 'free_then_cheap', thinkingLevel: 'low' });
    store.setSubagentOverride('explore', {
      mode: 'fixed',
      target: 'cheap:cheap-model',
      thinkingLevel: 'medium',
    });

    expect(store.getState().subagentDefaults).toBeUndefined();
    expect(store.getState().subagentOverrides?.explore).toEqual({
      mode: 'lock',
      target: 'cheap:cheap-model',
      thinkingLevel: 'medium',
    });

    store.setSubagentOverride('explore', { mode: 'lock', target: 'zhipu:glm-4.5' });
    expect(store.getState().subagentOverrides?.explore).toEqual({
      mode: 'lock',
      target: 'zhipu:glm-4.5',
    });
    expect(readPersisted(dir).subagentOverrides?.explore).toEqual({
      mode: 'lock',
      target: 'zhipu:glm-4.5',
    });
  });

  it('clears both override and default on inherit/null and removes empty defaults', () => {
    const dir = trackDir();
    const store = openStore(dir);

    store.setSubagentOverride('explore', { mode: 'free_then_cheap' });
    store.setSubagentOverride('explore', { mode: 'inherit' });
    expect(store.getState().subagentOverrides?.explore).toBeUndefined();
    expect(store.getState().subagentDefaults).toBeUndefined();

    store.setSubagentOverride('explore', { mode: 'fixed', target: 'cheap:x' });
    store.setSubagentOverride('explore', null);
    expect(store.getState().subagentOverrides?.explore).toBeUndefined();
    expect(store.getState().subagentDefaults).toBeUndefined();
    expect('subagentDefaults' in (readPersisted(dir) as unknown as Record<string, unknown>)).toBe(
      false,
    );
  });

  it('setSubagentDefault writes, sanitizes, and clears defaults', () => {
    const dir = trackDir();
    const store = openStore(dir);

    store.setSubagentDefault('delegate_heavy_subagent', {
      strategy: 'workbuddy_or_workhorse',
      thinkingLevel: 'high',
    });
    expect(store.getState().subagentDefaults?.delegate_heavy_subagent).toEqual({
      strategy: 'workbuddy_or_workhorse',
      thinkingLevel: 'high',
    });

    store.setSubagentDefault('delegate_heavy_subagent', null);
    expect(store.getState().subagentDefaults).toBeUndefined();
    expect('subagentDefaults' in (readPersisted(dir) as unknown as Record<string, unknown>)).toBe(
      false,
    );
  });
});

describe('Step 3b-1 schemaFingerprint includes defaults and override values', () => {
  it('emits schema-dirty when override or default values change on the same key', () => {
    const dir = trackDir();
    const store = openStore(dir);
    let dirty = 0;
    store.onSchemaDirty(() => {
      dirty += 1;
    });

    store.setSubagentOverride('explore', { mode: 'lock', target: 'cheap:a' });
    expect(dirty).toBe(1);
    store.setSubagentOverride('explore', { mode: 'lock', target: 'cheap:b' });
    expect(dirty).toBe(2);
    store.setSubagentOverride('explore', {
      mode: 'lock',
      target: 'cheap:b',
      thinkingLevel: 'high',
    });
    expect(dirty).toBe(3);
    store.setSubagentOverride('explore', { mode: 'lock', target: 'cheap:b' });
    expect(dirty).toBe(4);

    store.setSubagentDefault('research', { strategy: 'free_then_cheap' });
    expect(dirty).toBe(5);
    store.setSubagentDefault('research', {
      strategy: 'free_then_cheap',
      thinkingLevel: 'low',
    });
    expect(dirty).toBe(6);
    store.setSubagentDefault('research', { strategy: 'cheap_workhorse', thinkingLevel: 'low' });
    expect(dirty).toBe(7);
  });
});
