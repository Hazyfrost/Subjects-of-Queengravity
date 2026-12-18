import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HubStateStore } from '../hub/stateStore';
import { createHubRuntime } from '../hub/index';
import {
  reconcileWorkbuddyAuthForProfile,
  getWorkbuddyProfileAuthPath,
} from '../hub/workbuddyProfiles';

const CN = 'workbuddy-cn';

const tmpDirs: string[] = [];
const runtimes: Array<{ stop(): Promise<void> }> = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-wb-p0-auth-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const rt of runtimes.splice(0)) {
    await rt.stop();
  }
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function profileDir(dataDir: string): string {
  return path.join(dataDir, 'hub', 'profiles', 'wb-cn');
}

function mainAuthPath(dataDir: string): string {
  return getWorkbuddyProfileAuthPath(profileDir(dataDir));
}

function writeMainAuth(dataDir: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(mainAuthPath(dataDir)), { recursive: true });
  fs.writeFileSync(mainAuthPath(dataDir), JSON.stringify(payload), 'utf8');
}

function iso(deltaMs: number): string {
  return new Date(Date.now() + deltaMs).toISOString();
}

type AuthView = { state?: string; verifiedAt?: string | number | null };
type WbView = {
  loggedIn?: boolean;
  auth?: AuthView;
  credentialHealth?: { status?: string };
};

function authStateOf(result: unknown): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const value = result as { state?: string; auth?: AuthView };
  return value.state ?? value.auth?.state;
}

function wbView(store: HubStateStore): WbView {
  const state = store.getState() as unknown as {
    workbuddy?: WbView;
    workbuddySources?: Record<string, WbView>;
  };
  const wb = (state.workbuddy ?? {}) as WbView;
  const src = (state.workbuddySources?.[CN] ?? {}) as WbView;
  return {
    loggedIn: wb.loggedIn ?? src.loggedIn,
    auth: wb.auth ?? src.auth,
    credentialHealth: wb.credentialHealth ?? src.credentialHealth,
  };
}

describe('setWorkbuddyConfig auth invariants', () => {
  it('bare loggedIn:true derives unverified_local', () => {
    const store = new HubStateStore({
      dataDir: makeTempDir(),
      watch: false,
      cliReady: false,
      env: {},
    });
    store.setWorkbuddyConfig({ loggedIn: true });
    const wb = wbView(store);
    expect(wb.auth?.state).toBe('unverified_local');
    expect(wb.loggedIn).toBe(true);
  });

  it('connected_verified auth patch is retained with loggedIn true', () => {
    const store = new HubStateStore({
      dataDir: makeTempDir(),
      watch: false,
      cliReady: false,
      env: {},
    });
    store.setWorkbuddyConfig({ loggedIn: true });
    store.setWorkbuddyConfig({
      auth: { state: 'connected_verified', verifiedAt: iso(0) },
    });
    const wb = wbView(store);
    expect(wb.auth?.state).toBe('connected_verified');
    expect(wb.loggedIn).toBe(true);
  });

  it('loggedIn:false on an active account disconnects it', () => {
    const store = new HubStateStore({
      dataDir: makeTempDir(),
      watch: false,
      cliReady: false,
      env: {},
    });
    store.setWorkbuddyConfig({ loggedIn: true });
    store.setWorkbuddyConfig({
      auth: { state: 'connected_verified', verifiedAt: iso(0) },
    });
    store.setWorkbuddyConfig({ loggedIn: false });
    const wb = wbView(store);
    expect(wb.auth?.state).toBe('disconnected');
    expect(wb.loggedIn).toBe(false);
  });

  it('loggedIn:false preserves an explicit auth_expired state', () => {
    const store = new HubStateStore({
      dataDir: makeTempDir(),
      watch: false,
      cliReady: false,
      env: {},
    });
    store.setWorkbuddyConfig({ loggedIn: true });
    store.setWorkbuddyConfig({ auth: { state: 'auth_expired', verifiedAt: null } });
    store.setWorkbuddyConfig({ loggedIn: false });
    const wb = wbView(store);
    expect(wb.auth?.state).toBe('auth_expired');
    expect(wb.loggedIn).toBe(false);
  });

  it('simultaneous loggedIn:false + auth patch lets the auth patch win', () => {
    const store = new HubStateStore({
      dataDir: makeTempDir(),
      watch: false,
      cliReady: false,
      env: {},
    });
    store.setWorkbuddyConfig({ loggedIn: true });
    store.setWorkbuddyConfig({
      loggedIn: false,
      auth: { state: 'unverified_local', verifiedAt: null },
    });
    const wb = wbView(store);
    expect(wb.auth?.state).toBe('unverified_local');
    expect(wb.loggedIn).toBe(true);
  });
});

describe('reconcileWorkbuddyAuthForProfile', () => {
  it('valid main .info yields unverified_local', () => {
    const dir = makeTempDir();
    writeMainAuth(dir, { accessToken: 'tok', expiresAt: iso(3_600_000) });
    expect(authStateOf(reconcileWorkbuddyAuthForProfile(profileDir(dir)))).toBe(
      'unverified_local',
    );
  });

  it('no main .info yields disconnected', () => {
    const dir = makeTempDir();
    expect(authStateOf(reconcileWorkbuddyAuthForProfile(profileDir(dir)))).toBe(
      'disconnected',
    );
  });

  it('rotated-only credentials yield disconnected', () => {
    const dir = makeTempDir();
    fs.mkdirSync(path.dirname(mainAuthPath(dir)), { recursive: true });
    fs.writeFileSync(
      `${mainAuthPath(dir)}.rotated`,
      JSON.stringify({ accessToken: 'tok', expiresAt: iso(3_600_000) }),
      'utf8',
    );
    expect(authStateOf(reconcileWorkbuddyAuthForProfile(profileDir(dir)))).toBe(
      'disconnected',
    );
  });

  it('expired main .info yields auth_expired', () => {
    const dir = makeTempDir();
    writeMainAuth(dir, { accessToken: 'tok', expiresAt: iso(-3_600_000) });
    expect(authStateOf(reconcileWorkbuddyAuthForProfile(profileDir(dir)))).toBe(
      'auth_expired',
    );
  });

  it('a newer logout-origin file disconnects an otherwise valid main', () => {
    const dir = makeTempDir();
    writeMainAuth(dir, { accessToken: 'tok', expiresAt: iso(3_600_000) });
    fs.writeFileSync(
      path.join(path.dirname(mainAuthPath(dir)), 'Tencent-Cloud.coding-copilot.logout-origin.json'),
      JSON.stringify({ source: 'logout-origin' }),
      'utf8',
    );
    const older = new Date(Date.now() - 60_000);
    fs.utimesSync(mainAuthPath(dir), older, older);
    expect(authStateOf(reconcileWorkbuddyAuthForProfile(profileDir(dir)))).toBe(
      'disconnected',
    );
  });

  it('explicit disconnected stays disconnected with a valid main', () => {
    const dir = makeTempDir();
    writeMainAuth(dir, { accessToken: 'tok', expiresAt: iso(3_600_000) });
    expect(
      authStateOf(
        reconcileWorkbuddyAuthForProfile(profileDir(dir), {
          state: 'disconnected',
          verifiedAt: null,
        }),
      ),
    ).toBe('disconnected');
  });

  it('undefined legacy auth with a valid main never becomes connected_verified', () => {
    const dir = makeTempDir();
    writeMainAuth(dir, { accessToken: 'tok', expiresAt: iso(3_600_000) });
    const state = authStateOf(reconcileWorkbuddyAuthForProfile(profileDir(dir), undefined));
    expect(state).not.toBe('connected_verified');
    expect(state).toBe('unverified_local');
  });
});

describe('runtime migration of legacy workbuddy auth', () => {
  function writeLegacyState(dataDir: string): void {
    fs.mkdirSync(path.join(dataDir, 'hub'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'hub', 'hub-state.json'),
      JSON.stringify({
        version: 1,
        workbuddy: {
          enabled: true,
          loggedIn: true,
          selectedModel: 'Hy4 flash',
          quotaSource: 'cli_frame',
          officialCredits: null,
          activeTaskSpentCredits: 0,
          expiringSoon: [],
          credentialHealth: {
            status: 'healthy',
            cliInstalled: true,
            consecutiveFailures: 0,
          },
        },
        workbuddySources: {
          [CN]: {
            enabled: true,
            loggedIn: true,
            credentialHealth: {
              status: 'healthy',
              cliInstalled: true,
              consecutiveFailures: 0,
            },
          },
        },
      }),
      'utf8',
    );
    fs.mkdirSync(profileDir(dataDir), { recursive: true });
    fs.writeFileSync(
      path.join(profileDir(dataDir), '.legacy-migration.json'),
      JSON.stringify({ authCopied: true }),
      'utf8',
    );
  }

  it('migrates a valid main .info to unverified_local and sanitizes health', async () => {
    const dir = makeTempDir();
    writeLegacyState(dir);
    writeMainAuth(dir, { accessToken: 'tok', expiresAt: iso(3_600_000) });
    const rt = await createHubRuntime({ dataDir: dir, cliReady: true, watch: false });
    try {
      const src = rt.store.getState().workbuddySources?.[CN];
      expect(src?.auth?.state).toBe('unverified_local');
      expect(src?.loggedIn).toBe(true);
      expect(src?.credentialHealth?.status).not.toBe('healthy');
      expect(rt.getPublicSnapshot().workbuddySources?.[CN]?.auth?.state).toBe(
        'unverified_local',
      );
    } finally {
      await rt.stop();
    }
  });

  it('migrates a missing main .info to disconnected', async () => {
    const dir = makeTempDir();
    writeLegacyState(dir);
    const rt = await createHubRuntime({ dataDir: dir, cliReady: true, watch: false });
    try {
      const src = rt.store.getState().workbuddySources?.[CN];
      expect(src?.auth?.state).toBe('disconnected');
      expect(src?.loggedIn).toBe(false);
      expect(rt.getPublicSnapshot().workbuddySources?.[CN]?.auth?.state).toBe(
        'disconnected',
      );
    } finally {
      await rt.stop();
    }
  });

  function writeAggregateLegacyState(dataDir: string): void {
    fs.mkdirSync(path.join(dataDir, 'hub'), { recursive: true });
    fs.writeFileSync(
      path.join(dataDir, 'hub', 'hub-state.json'),
      JSON.stringify({
        version: 1,
        workbuddy: {
          enabled: true,
          loggedIn: true,
          credentialHealth: {
            status: 'healthy',
            cliInstalled: true,
            consecutiveFailures: 0,
          },
        },
      }),
      'utf8',
    );
    for (const slug of ['wb-cn', 'wb-intl']) {
      const dir = path.join(dataDir, 'hub', 'profiles', slug);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, '.legacy-migration.json'),
        JSON.stringify({ authCopied: true }),
        'utf8',
      );
    }
  }

  it('aggregate-only legacy state with no main .info migrates both sources to disconnected', async () => {
    const INTL = 'workbuddy-intl';
    const dir = makeTempDir();
    writeAggregateLegacyState(dir);
    const rt = await createHubRuntime({ dataDir: dir, cliReady: true, watch: false });
    try {
      const state = rt.store.getState();
      const cn = state.workbuddySources?.[CN];
      const intl = state.workbuddySources?.[INTL];
      expect(cn?.auth?.state).toBe('disconnected');
      expect(cn?.loggedIn).toBe(false);
      expect(intl?.auth?.state).toBe('disconnected');
      expect(intl?.loggedIn).toBe(false);
      expect(cn?.credentialHealth?.status).not.toBe('healthy');
      const snap = rt.getPublicSnapshot();
      expect(snap.workbuddySources?.[CN]?.auth?.state).toBe('disconnected');
      expect(snap.workbuddySources?.[INTL]?.auth?.state).toBe('disconnected');
    } finally {
      await rt.stop();
    }
  });

  it('aggregate-only legacy state with valid CN main .info migrates CN only to unverified_local', async () => {
    const INTL = 'workbuddy-intl';
    const dir = makeTempDir();
    writeAggregateLegacyState(dir);
    writeMainAuth(dir, { accessToken: 'tok', expiresAt: iso(3_600_000) });
    const rt = await createHubRuntime({ dataDir: dir, cliReady: true, watch: false });
    try {
      const state = rt.store.getState();
      const cn = state.workbuddySources?.[CN];
      const intl = state.workbuddySources?.[INTL];
      expect(cn?.auth?.state).toBe('unverified_local');
      expect(cn?.loggedIn).toBe(true);
      expect(intl?.auth?.state).toBe('disconnected');
      expect(intl?.loggedIn).toBe(false);
    } finally {
      await rt.stop();
    }
  });
});
