/**
 * Contract v1 (§A–§E) — multi-profile WorkBuddy integration tests.
 *
 * Covers:
 *  - dual runtime WorkBuddyModelsManager + QuotaManager per source (cn/intl)
 *  - per-source profile dirs / auth sync / snapshot fields + legacy mirrors
 *  - HTTP routes + customIpc source selectors and isolated login
 *  - TaskManager source-aware CLI/API routing, cross-source relay + credit isolation
 *  - analytics / hudVisualState / iconResolver / hub-mcp-schema dual-source support
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { PassThrough } from 'node:stream';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import type * as cp from 'node:child_process';

import { createHubRuntime, type HubRuntime } from '../hub/index';
import {
  getWorkbuddyProfileAuthPath,
  isWorkbuddyAuthLoggedIn,
  reconcileWorkbuddyAuthForProfile,
} from '../hub/workbuddyProfiles';
import { TaskManager } from '../hub/taskManager';
import {
  CliSubagentError,
  cancelActiveWorkbuddySilentLogin,
  launchWorkbuddySilentLogin,
  type ResolvedCliBinary,
} from '../hub/drivers/cliSubagent';
import { resolveProviderSpendUnit } from '../hub/analytics';
import { deriveHudVisualTelemetry, type HudVisualSnapshot } from '../hub/hudVisualState';
import {
  PRESET_DOCK_PROVIDER_IDS,
  WORKBUDDY_ICON_SLUGS,
  WORKBUDDY_LOGIN_URLS,
  createIconResolver,
  getProviderLoginUrl,
} from '../hub/iconResolver';
import {
  buildHubInstructions,
  buildHubTools,
  formatHubRoutingStatus,
} from '../../scripts/hub-mcp-schema.mjs';
import type {
  HubPublicSnapshot,
  ProviderConfig,
  TiersConfigFile,
} from '../hub/types';

const CN = 'workbuddy-cn';
const INTL = 'workbuddy-intl';
const NOW = Date.parse('2026-12-15T12:00:00Z');

const tempDirs: string[] = [];
const runtimes: HubRuntime[] = [];

function makeTempDir(prefix = 'agy-wb-mp-int-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  cancelActiveWorkbuddySilentLogin();
  for (const rt of runtimes.splice(0)) {
    try {
      await rt.stop();
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks();
});

function wbProvider(sourceId: 'workbuddy-cn' | 'workbuddy-intl'): ProviderConfig {
  const source = sourceId === INTL ? 'intl' : 'cn';
  return {
    id: sourceId,
    label: sourceId === INTL ? 'WorkBuddy INTL' : 'WorkBuddy CN',
    driver: 'cli_subagent',
    quota_driver: 'oauth_credits',
    cli_command: 'workbuddy',
    workbuddySource: source,
    resetTimezone: source === 'intl' ? 'UTC' : 'Asia/Shanghai',
    models: [
      { id: 'workbuddy-default', context_window: 200000 },
      { id: 'Fast', context_window: 128000 },
      { id: 'Hy4 flash', context_window: 200000 },
      { id: 'Deepseek-V4.1-Flash', context_window: 200000 },
    ],
  };
}

function deepseekProvider(): ProviderConfig {
  return {
    id: 'deepseek',
    label: 'DeepSeek',
    driver: 'api_agent',
    quota_driver: 'balance_api',
    api_format: 'openai',
    base_url: 'https://api.deepseek.com',
    api_key_ref: 'env:DEEPSEEK_API_KEY',
    models: [
      { id: 'deepseek-chat', context_window: 65536, price_per_1m_in: 0.27, price_per_1m_out: 1.1 },
    ],
  };
}

function makeTiers(
  freeFirstChain?: string[],
  cheapWorkhorseChain?: string[],
): TiersConfigFile['tiers'] {
  const chain =
    freeFirstChain ??
    [
      `${CN}:free`,
      `${INTL}:free`,
      `${CN}:lowcost`,
      `${INTL}:lowcost`,
      'deepseek',
    ];
  const fallback_on = ['rate_limit', 'quota', 'error', 'timeout', 'context'];
  return {
    free_first: { label: 'Free First', chain, fallback_on },
    free_then_cheap: { label: 'Free Then Cheap', chain, fallback_on },
    cheap_workhorse: {
      label: 'Cheap Workhorse',
      chain: cheapWorkhorseChain ?? [`${CN}:lowcost`, `${INTL}:lowcost`, 'deepseek'],
      fallback_on,
    },
    workbuddy_cli: { label: 'Legacy WorkBuddy', chain: ['workbuddy:active'], fallback_on: ['error'] },
  };
}

function seedConfigs(
  dataDir: string,
  options: {
    freeFirstChain?: string[];
    cheapWorkhorseChain?: string[];
    providers?: ProviderConfig[];
  } = {},
): void {
  const hubDir = path.join(dataDir, 'hub');
  fs.mkdirSync(hubDir, { recursive: true });
  const providers = options.providers ?? [wbProvider(CN), wbProvider(INTL), deepseekProvider()];
  fs.writeFileSync(
    path.join(hubDir, 'providers.json'),
    JSON.stringify({ version: 1, providers }, null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(hubDir, 'tiers.json'),
    JSON.stringify(
      { version: 1, tiers: makeTiers(options.freeFirstChain, options.cheapWorkhorseChain) },
      null,
      2,
    ),
    'utf8',
  );
}

async function startRuntime(
  options: {
    freeFirstChain?: string[];
    cheapWorkhorseChain?: string[];
    providers?: ProviderConfig[];
  } = {},
): Promise<{ rt: HubRuntime; dataDir: string }> {
  const dataDir = makeTempDir();
  seedConfigs(dataDir, options);
  const rt = await createHubRuntime({
    dataDir,
    cliReady: true,
    watch: false,
    env: { DEEPSEEK_API_KEY: 'sk-test' } as NodeJS.ProcessEnv,
  });
  runtimes.push(rt);
  rt.store.setWorkbuddyConfig({ enabled: true, loggedIn: true }, CN);
  rt.store.setWorkbuddyConfig({ enabled: true, loggedIn: true }, INTL);
  return { rt, dataDir };
}

function makeTasks(
  rt: HubRuntime,
  runCliTask?: (opts: any) => Promise<any>,
  fetchImpl?: typeof fetch,
  env?: NodeJS.ProcessEnv,
): TaskManager {
  return new TaskManager({
    store: rt.store,
    quota: rt.quota,
    workbuddyModels: rt.workbuddyModels,
    workbuddyModelsBySource: rt.workbuddyModelsBySource,
    hubDir: rt.hubDir,
    cliReady: true,
    now: () => NOW,
    telemetry: rt.telemetry,
    analytics: rt.analytics,
    ...(runCliTask ? { runCliTask: runCliTask as any } : {}),
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
    resolveDeps: {
      env: env ?? ({ DEEPSEEK_API_KEY: 'sk-test' } as NodeJS.ProcessEnv),
    },
  });
}

const FREE_MODELS = ['Hy4 flash', 'Deepseek-V4.1-Flash'] as const;

function exhaustSourceFreeModels(rt: HubRuntime, sourceId: string, nowMs?: number): void {
  const now = nowMs ?? Date.now();
  const resetAt = new Date(now + 24 * 3600_000).toISOString();
  const driver = rt.quota.getOAuthCredits(sourceId);
  for (const modelId of FREE_MODELS) {
    driver.recordFreeQuotaHardLimit(
      modelId,
      `WorkBuddy free quota exhausted: reset at ${resetAt}`,
      { nowMs: now },
    );
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function hubFetch(
  port: number,
  token: string,
  method: string,
  pathname: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: pathname,
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(payload !== undefined
            ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) });
          } catch {
            resolve({ status: res.statusCode ?? 0, json: text });
          }
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function makeFakeChild(pid = 7100) {
  return Object.assign(new EventEmitter(), {
    pid,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    stdin: new PassThrough(),
    kill: vi.fn(),
    unref: vi.fn(),
  });
}

// ───────────────────────────────────────────────────────────────────────
// 1. Runtime dual managers / snapshot / isolation
// ───────────────────────────────────────────────────────────────────────

describe('multi-profile runtime snapshot & per-source isolation', () => {
  it('creates isolated managers/drivers, detects per-profile CLI auth, and exposes workbuddySources + legacy mirrors', async () => {
    const dataDir = makeTempDir();
    seedConfigs(dataDir);
    const hubDir = path.join(dataDir, 'hub');
    const cnProfileDir = path.join(hubDir, 'profiles', 'wb-cn');
    const intlProfileDir = path.join(hubDir, 'profiles', 'wb-intl');
    // Only CN profile has valid strict main auth file before runtime start.
    const cnAuthPath = getWorkbuddyProfileAuthPath(cnProfileDir);
    fs.mkdirSync(path.dirname(cnAuthPath), { recursive: true });
    fs.writeFileSync(
      cnAuthPath,
      JSON.stringify({
        accessToken: 'cn-test-token',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
      'utf8',
    );

    const rt = await createHubRuntime({
      dataDir,
      cliReady: true,
      watch: false,
      env: { DEEPSEEK_API_KEY: 'sk-test' } as NodeJS.ProcessEnv,
    });
    runtimes.push(rt);

    expect(rt.hubDir).toBe(hubDir);
    expect(rt.workbuddyModelsBySource[CN]).toBeTruthy();
    expect(rt.workbuddyModelsBySource[INTL]).toBeTruthy();
    expect(rt.workbuddyModelsBySource[CN]).not.toBe(rt.workbuddyModelsBySource[INTL]);
    expect(rt.workbuddyModels).toBe(rt.workbuddyModelsBySource[CN]);
    expect(rt.quota.getOAuthCredits(CN)).not.toBe(rt.quota.getOAuthCredits(INTL));
    expect(rt.quota.oauthCredits).toBe(rt.quota.getOAuthCredits(CN));
    expect(fs.existsSync(cnProfileDir)).toBe(true);
    expect(fs.existsSync(intlProfileDir)).toBe(true);

    const snap = rt.getPublicSnapshot();
    expect(snap.workbuddyActiveSource).toBe(CN);
    const sources = snap.workbuddySources!;
    expect(sources[CN]).toBeTruthy();
    expect(sources[INTL]).toBeTruthy();

    const cnSnap = sources[CN];
    expect(cnSnap.providerId).toBe(CN);
    expect(cnSnap.edition).toBe('cn');
    expect(cnSnap.loggedIn).toBe(true);
    expect(cnSnap.auth?.state).toBe('unverified_local');
    expect(cnSnap.profileDir).toBe(cnProfileDir);
    expect(cnSnap.profileIsolated).toBe(true);
    expect(cnSnap.resetTimezone).toBe('Asia/Shanghai');
    expect(cnSnap.selectedModel).toBeTruthy();
    expect(cnSnap.config).toBeTruthy();
    expect(cnSnap.quad).toBeTruthy();
    expect((cnSnap.models as any).models.length).toBeGreaterThanOrEqual(9);
    expect(cnSnap.freeQuota).toBeTruthy();
    expect(cnSnap.credentialHealth).toBeTruthy();

    const intlSnap = sources[INTL];
    expect(intlSnap.providerId).toBe(INTL);
    expect(intlSnap.edition).toBe('intl');
    expect(intlSnap.loggedIn).toBe(false);
    expect(intlSnap.profileDir).toBe(intlProfileDir);
    expect(intlSnap.profileIsolated).toBe(true);
    expect(intlSnap.resetTimezone).toBe('UTC');
    expect(intlSnap.selectedModel).toBeTruthy();
    expect(intlSnap.config).toBeTruthy();
    expect(intlSnap.quad).toBeTruthy();
    expect((intlSnap.models as any).models.length).toBeGreaterThanOrEqual(9);
    expect(intlSnap.freeQuota).toBeTruthy();
    expect(intlSnap.credentialHealth).toBeTruthy();

    // Initial local-auth sync persisted CN loggedIn while INTL was not marked logged in.
    expect(rt.store.getWorkbuddySourceState(CN).loggedIn).toBe(true);
    expect(rt.store.getWorkbuddySourceState(INTL).loggedIn ?? false).toBe(false);

    // Legacy mirrors track active source (default CN).
    expect(snap.workbuddyQuad).toEqual(cnSnap.quad);
    expect(snap.workbuddyModels).toEqual(cnSnap.models);

    // Switch active source -> legacy mirrors follow INTL, HTTP /_hub/state enriches both.
    rt.store.setWorkbuddyActiveSource(INTL);
    const snapIntl = rt.getPublicSnapshot();
    expect(snapIntl.workbuddyActiveSource).toBe(INTL);
    expect(snapIntl.workbuddyQuad).toEqual(snapIntl.workbuddySources![INTL].quad);
    expect(snapIntl.workbuddyModels).toEqual(snapIntl.workbuddySources![INTL].models);

    const httpState = await hubFetch(rt.port, rt.token, 'GET', '/_hub/state');
    expect(httpState.status).toBe(200);
    expect(httpState.json.workbuddyActiveSource).toBe(INTL);
    expect(httpState.json.workbuddySources[CN].quad).toBeTruthy();
    expect(httpState.json.workbuddySources[INTL].models.models.length).toBeGreaterThanOrEqual(9);
    expect(httpState.json.workbuddyQuad).toEqual(httpState.json.workbuddySources[INTL].quad);
  });

  it('persists credits/state in isolated per-source files and reconciles each source independently', async () => {
    const { rt } = await startRuntime();
    rt.quota.reconcileWorkbuddyCredits({ remainingCredits: 88 }, CN);
    rt.quota.reconcileWorkbuddyCredits({ remainingCredits: 77 }, INTL);

    const cnDriver = rt.quota.getOAuthCredits(CN);
    const intlDriver = rt.quota.getOAuthCredits(INTL);
    expect(cnDriver.getData().remainingCredits).toBe(88);
    expect(intlDriver.getData().remainingCredits).toBe(77);

    const state = rt.store.getState();
    expect(state.quotas[CN]?.balance).toBe(88);
    expect(state.quotas[INTL]?.balance).toBe(77);
    expect(state.workbuddySources?.[CN]?.officialCredits).toBe(88);
    expect(state.workbuddySources?.[INTL]?.officialCredits).toBe(77);
    expect(state.workbuddy.officialCredits).toBe(88);

    expect(fs.existsSync(path.join(rt.hubDir, 'workbuddy-cn-credits.json'))).toBe(true);
    expect(fs.existsSync(path.join(rt.hubDir, 'workbuddy-intl-credits.json'))).toBe(true);
  });
});

// ───────────────────────────────────────────────────────────────────────
// 2. HTTP routes source selectors
// ───────────────────────────────────────────────────────────────────────

describe('per-source HTTP routes', () => {
  it('resolves source/sourceId/providerId selectors and isolates model, quota, checkin, health, reconcile, disabled operations', async () => {
    const { rt } = await startRuntime();

    // GET snapshot selectors (default active = CN, legacy workbuddy -> CN, explicit INTL).
    const snapIntl = await hubFetch(
      rt.port,
      rt.token,
      'GET',
      `/_hub/workbuddy/snapshot?sourceId=${INTL}`,
    );
    expect(snapIntl.status).toBe(200);
    expect(snapIntl.json.ok).toBe(true);
    expect(snapIntl.json.sourceId).toBe(INTL);
    expect(snapIntl.json.source).toBe(INTL);
    expect(snapIntl.json.edition).toBe('intl');
    expect(snapIntl.json.activeSource).toBe(CN);
    expect(snapIntl.json.sources[CN]).toBeTruthy();
    expect(snapIntl.json.sources[INTL]).toBeTruthy();
    expect(snapIntl.json.sources[INTL].sourceId).toBe(INTL);

    const snapAlias = await hubFetch(
      rt.port,
      rt.token,
      'GET',
      '/_hub/workbuddy/snapshot?providerId=wb-cn',
    );
    expect(snapAlias.status).toBe(200);
    expect(snapAlias.json.sourceId).toBe(CN);
    expect(snapAlias.json.edition).toBe('cn');

    const snapLegacy = await hubFetch(
      rt.port,
      rt.token,
      'GET',
      '/_hub/workbuddy/snapshot?source=workbuddy',
    );
    expect(snapLegacy.status).toBe(200);
    expect(snapLegacy.json.sourceId).toBe(CN);

    // POST models/select -> only INTL changes.
    const selectRes = await hubFetch(rt.port, rt.token, 'POST', '/_hub/workbuddy/models/select', {
      sourceId: INTL,
      modelId: 'Hy4 flash',
    });
    expect(selectRes.status).toBe(200);
    expect(selectRes.json.ok).toBe(true);
    expect(selectRes.json.sourceId).toBe(INTL);
    expect(selectRes.json.edition).toBe('intl');
    expect(selectRes.json.snapshot.selectedModelId).toBe('Hy4 flash');
    expect(rt.store.getWorkbuddySourceState(INTL).selectedModel).toBe('Hy4 flash');
    expect(rt.store.getWorkbuddySourceState(CN).selectedModel).toBe('workbuddy-default');

    // PUT/DELETE models/override -> INTL override isolated, CN untouched.
    const putOverride = await hubFetch(
      rt.port,
      rt.token,
      'PUT',
      '/_hub/workbuddy/models/override',
      { sourceId: INTL, modelId: 'Fast', override: { multiplier: 0.25 } },
    );
    expect(putOverride.status).toBe(200);
    expect(putOverride.json.sourceId).toBe(INTL);
    const intlFast = putOverride.json.snapshot.models.find((m: any) => m.id === 'Fast');
    expect(intlFast.multiplier).toBe(0.25);
    expect(intlFast.overridden).toBe(true);
    const cnFastBefore = rt.workbuddyModelsBySource[CN]
      .getSnapshot()
      .models.find((m) => m.id === 'Fast');
    expect(cnFastBefore?.multiplier).toBe(0.15);
    expect(cnFastBefore?.overridden).not.toBe(true);

    const delOverride = await hubFetch(
      rt.port,
      rt.token,
      'DELETE',
      `/_hub/workbuddy/models/override?modelId=Fast&sourceId=${INTL}`,
    );
    expect(delOverride.status).toBe(200);
    const intlFastReset = delOverride.json.snapshot.models.find((m: any) => m.id === 'Fast');
    expect(intlFastReset.multiplier).toBe(0.15);
    expect(intlFastReset.overridden).not.toBe(true);

    // free-quota reset-day -> only selected source/model reset.
    exhaustSourceFreeModels(rt, CN);
    exhaustSourceFreeModels(rt, INTL);
    expect(
      rt.quota.getOAuthCredits(CN).getFreeQuotas()['Hy4 flash'].exhaustedToday,
    ).toBe(true);
    expect(
      rt.quota.getOAuthCredits(INTL).getFreeQuotas()['Hy4 flash'].exhaustedToday,
    ).toBe(true);
    const resetDay = await hubFetch(
      rt.port,
      rt.token,
      'POST',
      '/_hub/workbuddy/free-quota/reset-day',
      { sourceId: CN, modelId: 'Hy4 flash' },
    );
    expect(resetDay.status).toBe(200);
    expect(resetDay.json.ok).toBe(true);
    expect(resetDay.json.sourceId).toBe(CN);
    expect(resetDay.json.edition).toBe('cn');
    expect(resetDay.json.modelId).toBe('Hy4 flash');
    expect(resetDay.json.freeQuotas['Hy4 flash'].exhaustedToday).toBe(false);
    expect(resetDay.json.freeQuotas['Deepseek-V4.1-Flash'].exhaustedToday).toBe(true);
    expect(
      rt.quota.getOAuthCredits(CN).getFreeQuotas()['Hy4 flash'].exhaustedToday,
    ).toBe(false);
    expect(
      rt.quota.getOAuthCredits(INTL).getFreeQuotas()['Hy4 flash'].exhaustedToday,
    ).toBe(true);

    // checkin/mark -> only INTL.
    const checkin = await hubFetch(rt.port, rt.token, 'POST', '/_hub/workbuddy/checkin/mark', {
      providerId: INTL,
      claimSource: 'intl-manual',
    });
    expect(checkin.status).toBe(200);
    expect(checkin.json.sourceId).toBe(INTL);
    expect(checkin.json.edition).toBe('intl');
    expect(checkin.json.checkin.mode).toBe('client_link_only');
    expect(checkin.json.checkin.serverVerified).toBe(false);
    expect(checkin.json.checkin.localDismissedDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(
      rt.quota.getOAuthCredits(CN).getQuadState().checkin.localDismissedDate,
    ).toBeUndefined();

    // health/reset -> only CN; paused INTL remains paused.
    rt.quota.getOAuthCredits(INTL).pauseCredentialHealth('token expired', 401);
    expect(
      rt.quota.getOAuthCredits(INTL).getQuadState().credentialHealth.status,
    ).toBe('paused');
    const health = await hubFetch(rt.port, rt.token, 'POST', '/_hub/workbuddy/health/reset', {
      sourceId: CN,
      cliInstalled: true,
      cliVersion: '9.9.9',
    });
    expect(health.status).toBe(200);
    expect(health.json.sourceId).toBe(CN);
    expect(health.json.credentialHealth.status).toBe('unknown');
    expect(health.json.credentialHealth.cliVersion).toBe('9.9.9');
    expect(
      rt.quota.getOAuthCredits(INTL).getQuadState().credentialHealth.status,
    ).toBe('paused');

    // reconcile -> only INTL.
    const rec = await hubFetch(rt.port, rt.token, 'POST', '/_hub/workbuddy/reconcile', {
      source: INTL,
      remainingCredits: 77,
    });
    expect(rec.status).toBe(200);
    expect(rec.json.ok).toBe(true);
    expect(rec.json.sourceId).toBe(INTL);
    expect(rec.json.source).toBe(INTL);
    expect(rec.json.edition).toBe('intl');
    expect(rec.json.quad.totalRemaining).toBe(77);
    expect(rec.json.data.remainingCredits).toBe(77);
    expect(rt.store.getWorkbuddySourceState(INTL).officialCredits).toBe(77);
    expect(rt.store.getState().quotas[INTL]?.balance).toBe(77);
    expect(rt.quota.getOAuthCredits(CN).getData().remainingCredits).not.toBe(77);

    // provider/disabled normalizes aliases to canonical and isolates sources.
    const disIntl = await hubFetch(rt.port, rt.token, 'POST', '/_hub/provider/disabled', {
      sourceId: 'wb-intl',
      disabled: true,
    });
    expect(disIntl.status).toBe(200);
    expect(disIntl.json.ok).toBe(true);
    expect(disIntl.json.providerId).toBe(INTL);
    expect(disIntl.json.sourceId).toBe(INTL);
    expect(disIntl.json.edition).toBe('intl');
    expect(disIntl.json.state.disabledProviders).toContain(INTL);
    expect(disIntl.json.state.disabledProviders).not.toContain(CN);

    const disCn = await hubFetch(rt.port, rt.token, 'POST', '/_hub/provider/disabled', {
      sourceId: 'wb-cn',
      disabled: true,
    });
    expect(disCn.status).toBe(200);
    expect(disCn.json.providerId).toBe(CN);
    expect(disCn.json.sourceId).toBe(CN);
    expect(disCn.json.state.disabledProviders).toContain(INTL);
    expect(disCn.json.state.disabledProviders).toContain(CN);
  });
});

// ───────────────────────────────────────────────────────────────────────
// 3. customIpc source-aware handlers
// ───────────────────────────────────────────────────────────────────────

function loadCustomIpc(options: {
  hub: any;
  spawnImpl?: (...args: any[]) => any;
  openExternal?: (url: string) => Promise<unknown>;
  resolveBinary?: () => ResolvedCliBinary;
  homeDir?: string;
}) {
  const customIpcSource = fs.readFileSync(path.resolve('src', 'customIpc.ts'), 'utf8');
  const transpiled = ts.transpileModule(customIpcSource, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
  }).outputText;

  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const openExternal = options.openExternal ?? vi.fn(async () => undefined);
  const spawn = options.spawnImpl ?? vi.fn();
  const resolveBinary = options.resolveBinary ?? (() => ({ available: false }) as ResolvedCliBinary);

  const deps: Record<string, unknown> = {
    electron: {
      app: { getPath: () => options.homeDir ?? os.tmpdir(), getFileIcon: undefined },
      ipcMain: {
        handle: (ch: string, fn: (...args: unknown[]) => unknown) => handlers.set(ch, fn),
        on: () => undefined,
      },
      shell: { openExternal },
    },
    path,
    'node:path': path,
    'node:child_process': { spawn },
    './cryptoStore': { encryptString: (v: string) => v, decryptString: (v: string) => v },
    './hub/workbuddyProfiles': {
      getWorkbuddyProfileAuthPath,
      isWorkbuddyAuthLoggedIn,
      reconcileWorkbuddyAuthForProfile,
    },
    './modelManagement': { createModelManager: () => ({ store: { list: () => [] }, get: () => [] }) },
    './modelActions': { createModelActions: () => ({}) },
    './hub/iconResolver': {
      createIconResolver: () => ({ resolve: async () => null, clearCache: () => undefined }),
      getProviderLoginUrl,
    },
    './hub/drivers/cliSubagent': {
      launchWorkbuddySilentLogin,
      resolveCliBinary: resolveBinary,
    },
    './proxy/deepseekMonitor': {
      getDeepseekStats: () => ({ balance: null }),
      getReasoningEffort: () => ({}),
      getSubagentModel: () => null,
      isDeepseekModel: () => false,
      refreshDeepseekBalance: async () => ({ isAvailable: true, balances: [], fetchedAt: 1 }),
      resetDeepseekSession: () => undefined,
      setReasoningEffort: () => undefined,
      setSessionReasoningEffort: () => undefined,
      setSubagentModel: () => undefined,
      consumeOverlayDumpRequest: () => false,
      recordOverlayDump: () => undefined,
    },
  };

  const moduleObj = { exports: {} as Record<string, any> };
  runInNewContext(transpiled, {
    module: moduleObj,
    exports: moduleObj.exports,
    require: (id: string) => {
      if (!Object.prototype.hasOwnProperty.call(deps, id)) {
        throw new Error(`Unexpected dependency: ${id}`);
      }
      return deps[id];
    },
    process,
    console,
    URL,
  });
  moduleObj.exports.registerCustomModelHandlers(() => options.hub);

  return {
    handlers,
    spawn,
    openExternal,
    invoke: (channel: string, ...args: unknown[]) => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`missing handler ${channel}`);
      return handler({}, ...args) as Promise<any>;
    },
  };
}

describe('customIpc per-source handlers', () => {
  it('routes snapshot/action/reconcile/set-workbuddy to the selected WorkBuddy source with CN legacy aliases', async () => {
    const makeModels = (sourceId: string, selected: string) => {
      let current = selected;
      const snap = () => ({
        sourceId,
        selectedModelId: current,
        syncSource: 'preset',
        models: [{ id: 'Fast', multiplier: 0.15 }],
      });
      const manager = {
        getSnapshot: vi.fn(() => snap()),
        selectModel: vi.fn((modelId: string) => {
          current = modelId;
          return snap();
        }),
        refresh: vi.fn(async () => snap()),
      };
      return manager;
    };
    const makeDriver = (remaining: number) => ({
      getQuadState: vi.fn(() => ({
        version: 2,
        totalRemaining: remaining,
        credentialHealth: { status: 'healthy' },
      })),
      getData: vi.fn(() => ({ remainingCredits: remaining })),
      getFreeQuota: vi.fn(() => ({ remainingPercent: remaining, source: 'local_cache' })),
      getFreeQuotas: vi.fn(() => ({ 'Hy4 flash': { exhaustedToday: false } })),
      getFreeQuotaAlerts: vi.fn(() => []),
      resetFreeQuotaDay: vi.fn((modelId?: string) => ({
        'Hy4 flash': { exhaustedToday: false, modelId: modelId ?? '*' },
      })),
      markCheckinClaimed: vi.fn((claimSource: string) => ({
        lastClaimSource: claimSource,
        lastClaimedDate: '2026-12-15',
      })),
      dismissCheckinToday: vi.fn(() => ({
        mode: 'client_link_only',
        serverVerified: false,
      })),
      resetCredentialHealth: vi.fn((installed: boolean, version?: string) => ({
        status: 'healthy',
        cliInstalled: installed,
        cliVersion: version,
      })),
      healCredentialHealth: vi.fn(() => ({ status: 'healthy' })),
      setPackages: vi.fn(),
      setFreeQuotaOverride: vi.fn(() => ({})),
      clearFreeQuotaOverride: vi.fn(() => ({})),
    });

    const cnModels = makeModels(CN, 'Fast');
    const intlModels = makeModels(INTL, 'Hy4 flash');
    const cnDriver = makeDriver(11);
    const intlDriver = makeDriver(22);
    const reconcileWorkbuddyCredits = vi.fn((_input: any, sourceId: string) => ({
      data: { remainingCredits: 42 },
      snapshot: { providerId: sourceId },
    }));
    const emitFlash = vi.fn();
    const broadcastState = vi.fn();
    let mockActive = INTL;
    const setWorkbuddyConfig = vi.fn(
      (patch: Record<string, unknown>, selector?: string | { sourceId?: string }) => {
        const selected =
          typeof selector === 'string'
            ? selector
            : selector?.sourceId ?? mockActive;
        if (selector !== undefined) mockActive = selected;
        return {
          ...patch,
          workbuddyActiveSource: mockActive,
        };
      },
    );
    const store = {
      setWorkbuddyConfig,
      emitFlash,
      getWorkbuddyActiveSource: vi.fn(() => INTL),
      getPublicSnapshot: vi.fn(() => ({ cliReady: true, workbuddyActiveSource: INTL })),
    };
    const hub = {
      hubDir: makeTempDir('agy-wb-ipc-hub-'),
      store,
      quota: {
        getOAuthCredits: vi.fn((sourceId: string) =>
          sourceId === INTL ? intlDriver : cnDriver,
        ),
        reconcileWorkbuddyCredits,
      },
      workbuddyModels: cnModels,
      workbuddyModelsBySource: { [CN]: cnModels, [INTL]: intlModels },
      broadcastState,
    };
    const vm = loadCustomIpc({ hub });

    // Snapshot default -> active INTL; legacy string -> CN; explicit INTL -> INTL models.
    const snapActive = await vm.invoke('hub:workbuddy-snapshot');
    expect(snapActive.success).toBe(true);
    expect(snapActive.sourceId).toBe(INTL);
    expect(snapActive.source).toBe(INTL);
    expect(snapActive.edition).toBe('intl');
    expect(snapActive.activeSource).toBe(INTL);
    expect(snapActive.sources[CN].sourceId).toBe(CN);
    expect(snapActive.sources[INTL].sourceId).toBe(INTL);
    expect(snapActive.models.selectedModelId).toBe('Hy4 flash');

    const snapLegacy = await vm.invoke('hub:workbuddy-snapshot', 'workbuddy');
    expect(snapLegacy.sourceId).toBe(CN);
    expect(snapLegacy.source).toBe(CN);
    expect(snapLegacy.edition).toBe('cn');
    expect(snapLegacy.models.selectedModelId).toBe('Fast');

    const snapAlias = await vm.invoke('hub:workbuddy-snapshot', { providerId: 'wb-cn' });
    expect(snapAlias.sourceId).toBe(CN);

    // models-select on INTL.
    const selectRes = await vm.invoke('hub:workbuddy-action', 'models-select', {
      sourceId: INTL,
      modelId: 'Deepseek-V4.1-Flash',
    });
    expect(selectRes.success).toBe(true);
    expect(selectRes.sourceId).toBe(INTL);
    expect(selectRes.edition).toBe('intl');
    expect(selectRes.models.selectedModelId).toBe('Deepseek-V4.1-Flash');
    expect(intlModels.selectModel).toHaveBeenCalledWith('Deepseek-V4.1-Flash');
    expect(cnModels.selectModel).not.toHaveBeenCalled();
    expect(setWorkbuddyConfig).toHaveBeenCalledWith(
      { selectedModel: 'Deepseek-V4.1-Flash' },
      INTL,
    );

    // free-quota-reset-day on CN via providerId alias.
    const resetRes = await vm.invoke('hub:workbuddy-action', 'free-quota-reset-day', {
      providerId: 'wb-cn',
      modelId: 'Hy4 flash',
    });
    expect(resetRes.success).toBe(true);
    expect(resetRes.sourceId).toBe(CN);
    expect(resetRes.modelId).toBe('Hy4 flash');
    expect(resetRes.freeQuotas['Hy4 flash'].exhaustedToday).toBe(false);
    expect(cnDriver.resetFreeQuotaDay).toHaveBeenCalledWith('Hy4 flash');
    expect(intlDriver.resetFreeQuotaDay).not.toHaveBeenCalled();

    // checkin-mark on INTL.
    const markRes = await vm.invoke('hub:workbuddy-action', 'checkin-mark', {
      sourceId: INTL,
      claimSource: 'intl-manual',
    });
    expect(markRes.success).toBe(true);
    expect(markRes.sourceId).toBe(INTL);
    expect(markRes.quad.totalRemaining).toBe(22);
    expect(intlDriver.dismissCheckinToday).toHaveBeenCalled();
    expect(cnDriver.dismissCheckinToday).not.toHaveBeenCalled();

    // health-reset on CN.
    const healthRes = await vm.invoke('hub:workbuddy-action', 'health-reset', {
      sourceId: CN,
      cliInstalled: true,
      cliVersion: '3.0.0',
    });
    expect(healthRes.success).toBe(true);
    expect(healthRes.sourceId).toBe(CN);
    expect(cnDriver.resetCredentialHealth).toHaveBeenCalledWith(true, '3.0.0');
    expect(intlDriver.resetCredentialHealth).not.toHaveBeenCalled();

    // reconcile-workbuddy-credits explicit INTL.
    const recRes = await vm.invoke('hub:reconcile-workbuddy-credits', {
      sourceId: INTL,
      remainingCredits: 42,
    });
    expect(recRes.success).toBe(true);
    expect(recRes.sourceId).toBe(INTL);
    expect(recRes.source).toBe(INTL);
    expect(recRes.edition).toBe('intl');
    expect(recRes.freeQuota.remainingPercent).toBe(22);
    expect(reconcileWorkbuddyCredits).toHaveBeenCalledTimes(1);
    expect(reconcileWorkbuddyCredits.mock.calls[0][1]).toBe(INTL);

    // set-workbuddy explicit source switches active + writes per-source config.
    const setRes = await vm.invoke('hub:set-workbuddy', {
      sourceId: INTL,
      selectedModel: 'Hy4 flash',
    });
    expect(setRes.success).toBe(true);
    expect(setRes.workbuddyActiveSource).toBe(INTL);
    expect(setWorkbuddyConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sourceId: INTL,
        selectedModel: 'Hy4 flash',
        edition: 'intl',
      }),
      { sourceId: INTL, setActive: true },
    );
    expect(broadcastState).toHaveBeenCalledWith(true);

    // edition selector maps to source without explicit sourceId.
    const setEdition = await vm.invoke('hub:set-workbuddy', { edition: 'intl', enabled: true });
    expect(setEdition.success).toBe(true);
    expect(setWorkbuddyConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({ edition: 'intl', enabled: true }),
      { sourceId: INTL, setActive: true },
    );

    // Legacy payload without source/edition keeps single-arg legacy store call.
    setWorkbuddyConfig.mockClear();
    const setLegacy = await vm.invoke('hub:set-workbuddy', { selectedModel: 'Fast' });
    expect(setLegacy.success).toBe(true);
    expect(setLegacy.workbuddyActiveSource).toBe(INTL);
    expect(setWorkbuddyConfig).toHaveBeenCalledTimes(1);
    expect(setWorkbuddyConfig.mock.calls[0][0]).toEqual({ selectedModel: 'Fast' });
    expect(setWorkbuddyConfig.mock.calls[0][1]).toBeUndefined();
  });

  it('open-provider-login launches isolated per-source profiles, keeps pending slots independent, and updates only the completed source', async () => {
    const hubDir = makeTempDir('agy-wb-ipc-login-');
    const profileIntl = path.join(hubDir, 'profiles', 'wb-intl');
    const profileCn = path.join(hubDir, 'profiles', 'wb-cn');

    const spawnedChildren: ReturnType<typeof makeFakeChild>[] = [];
    const spawn = vi.fn(() => {
      const child = makeFakeChild(7200 + spawnedChildren.length);
      spawnedChildren.push(child);
      return child;
    });
    const sampleBin: ResolvedCliBinary = {
      available: true,
      command: process.execPath,
      version: '1.0.0',
      entryJs: path.join(os.tmpdir(), 'fake-codebuddy.js'),
    };
    const makeHealth = () => ({
      resetCredentialHealth: vi.fn(),
      healCredentialHealth: vi.fn(),
    });
    const cnHealth = makeHealth();
    const intlHealth = makeHealth();
    const emitFlash = vi.fn();
    const broadcastState = vi.fn();
    const setWorkbuddyConfig = vi.fn();
    const hub = {
      hubDir,
      store: {
        setWorkbuddyConfig,
        emitFlash,
        getState: () => ({ workbuddy: { edition: 'cn' } }),
        getPublicSnapshot: () => ({ cliReady: true }),
      },
      quota: {
        getOAuthCredits: vi.fn((sourceId: string) =>
          sourceId === INTL ? intlHealth : cnHealth,
        ),
        oauthCredits: cnHealth,
      },
      workbuddyModelsBySource: {},
      broadcastState,
    };
    const vm = loadCustomIpc({
      hub,
      spawnImpl: spawn,
      resolveBinary: () => sampleBin,
    });

    // Launch INTL first.
    const resIntl = await vm.invoke('hub:open-provider-login', { providerId: INTL });
    expect(resIntl).toMatchObject({
      ok: true,
      mode: 'cli_silent',
      edition: 'intl',
      sourceId: INTL,
      profileDir: profileIntl,
    });
    expect(spawn).toHaveBeenCalledTimes(1);
    const envIntl = (spawn.mock.calls[0][2] as unknown as { env: NodeJS.ProcessEnv }).env;
    expect(envIntl.USERPROFILE).toBe(profileIntl);
    expect(envIntl.CODEBUDDY_INTERNET_ENVIRONMENT).toBeUndefined();
    expect(envIntl.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBeUndefined();
    expect(setWorkbuddyConfig).toHaveBeenCalledWith({ edition: 'intl' }, INTL);

    // Launch CN while INTL is pending; per-source slot keeps INTL child alive.
    const resCn = await vm.invoke('hub:open-provider-login', { providerId: CN });
    expect(resCn).toMatchObject({
      ok: true,
      mode: 'cli_silent',
      edition: 'cn',
      sourceId: CN,
      profileDir: profileCn,
    });
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(spawnedChildren[0].kill).not.toHaveBeenCalled();
    const envCn = (spawn.mock.calls[1][2] as unknown as { env: NodeJS.ProcessEnv }).env;
    expect(envCn.USERPROFILE).toBe(profileCn);
    expect(envCn.CODEBUDDY_INTERNET_ENVIRONMENT).toBe('internal');
    expect(envCn.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBe('internal');
    expect(setWorkbuddyConfig).toHaveBeenCalledWith({ edition: 'cn' }, CN);

    // Complete INTL only: write auth file in INTL profile then clean close.
    const intlAuthPath = getWorkbuddyProfileAuthPath(profileIntl);
    fs.mkdirSync(path.dirname(intlAuthPath), { recursive: true });
    fs.writeFileSync(
      intlAuthPath,
      JSON.stringify({
        accessToken: 'intl-test-token',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
      'utf8',
    );
    spawnedChildren[0].emit('close', 0);

    expect(intlHealth.resetCredentialHealth).toHaveBeenCalledWith(true, '1.0.0');
    expect(intlHealth.healCredentialHealth).not.toHaveBeenCalled();
    expect(cnHealth.resetCredentialHealth).not.toHaveBeenCalled();
    expect(cnHealth.healCredentialHealth).not.toHaveBeenCalled();
    expect(setWorkbuddyConfig).toHaveBeenCalledWith(
      { edition: 'intl', auth: expect.objectContaining({ state: 'unverified_local' }) },
      INTL,
    );
    expect(broadcastState).toHaveBeenCalledWith(true);
    expect(emitFlash).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'login_success',
        provider: 'workbuddy',
        providerId: INTL,
        sourceId: INTL,
        edition: 'intl',
        status: 'success',
      }),
    );
    // CN still pending / untouched.
    expect(
      setWorkbuddyConfig.mock.calls.some(
        ([patch, sel]) => sel === CN && patch?.auth?.state === 'unverified_local',
      ),
    ).toBe(false);

    // Complete CN only: write auth into CN profile then clean close.
    const cnAuthPath = getWorkbuddyProfileAuthPath(profileCn);
    fs.mkdirSync(path.dirname(cnAuthPath), { recursive: true });
    fs.writeFileSync(
      cnAuthPath,
      JSON.stringify({
        accessToken: 'cn-test-token',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      }),
      'utf8',
    );
    spawnedChildren[1].emit('close', 0);

    expect(cnHealth.resetCredentialHealth).toHaveBeenCalledWith(true, '1.0.0');
    expect(cnHealth.healCredentialHealth).not.toHaveBeenCalled();
    expect(setWorkbuddyConfig).toHaveBeenCalledWith(
      { edition: 'cn', auth: expect.objectContaining({ state: 'unverified_local' }) },
      CN,
    );
    expect(emitFlash).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'login_success',
        provider: 'workbuddy',
        providerId: CN,
        sourceId: CN,
        edition: 'cn',
        status: 'success',
      }),
    );
    expect(broadcastState).toHaveBeenCalledTimes(2);
  });

  it('reports an error flash and disconnected auth when INTL isolated login completes without a valid local auth file', async () => {
    const hubDir = makeTempDir('agy-wb-ipc-login-noinfo-');
    const profileIntl = path.join(hubDir, 'profiles', 'wb-intl');

    const spawnedChildren: ReturnType<typeof makeFakeChild>[] = [];
    const spawn = vi.fn(() => {
      const child = makeFakeChild(7300 + spawnedChildren.length);
      spawnedChildren.push(child);
      return child;
    });
    const sampleBin: ResolvedCliBinary = {
      available: true,
      command: process.execPath,
      version: '1.0.0',
      entryJs: path.join(os.tmpdir(), 'fake-codebuddy.js'),
    };
    const intlHealth = {
      resetCredentialHealth: vi.fn(),
      healCredentialHealth: vi.fn(),
    };
    const emitFlash = vi.fn();
    const broadcastState = vi.fn();
    const setWorkbuddyConfig = vi.fn();
    const hub = {
      hubDir,
      store: {
        setWorkbuddyConfig,
        emitFlash,
        getState: () => ({ workbuddy: { edition: 'intl' } }),
        getPublicSnapshot: () => ({ cliReady: true }),
      },
      quota: {
        getOAuthCredits: vi.fn(() => intlHealth),
        oauthCredits: intlHealth,
      },
      workbuddyModelsBySource: {},
      broadcastState,
    };
    const vm = loadCustomIpc({
      hub,
      spawnImpl: spawn,
      resolveBinary: () => sampleBin,
    });

    const res = await vm.invoke('hub:open-provider-login', { providerId: INTL });
    expect(res).toMatchObject({
      ok: true,
      mode: 'cli_silent',
      edition: 'intl',
      sourceId: INTL,
      profileDir: profileIntl,
    });

    // No valid main auth file is written in the INTL profile.
    spawnedChildren[0].stdout.write('Login successful\n');
    spawnedChildren[0].emit('close', 0);

    expect(intlHealth.resetCredentialHealth).toHaveBeenCalledWith(true, '1.0.0');
    expect(intlHealth.healCredentialHealth).not.toHaveBeenCalled();
    expect(setWorkbuddyConfig).toHaveBeenCalledWith(
      { edition: 'intl', auth: expect.objectContaining({ state: 'disconnected' }) },
      INTL,
    );
    expect(broadcastState).toHaveBeenCalledWith(true);
    expect(emitFlash).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'login_status',
        status: 'error',
        message: '登录未完成：未检测到有效的本地凭据',
      }),
    );
  });
});

// ───────────────────────────────────────────────────────────────────────
// 4. TaskManager multi-source CLI/API relay
// ───────────────────────────────────────────────────────────────────────

describe('TaskManager multi-source WorkBuddy relay', () => {
  it('routes free_first to INTL free model with isolated profile options when CN free pool is exhausted', async () => {
    const { rt } = await startRuntime();
    exhaustSourceFreeModels(rt, CN, NOW);

    const calls: any[] = [];
    const runCliTask = vi.fn(async (opts: any) => {
      calls.push(opts);
      return {
        text: 'intl-free',
        model: opts.model,
        sessionId: 'sess-intl',
        usage: { input: 500, output: 100, cached: 0, reasoning: 0, creditsUsed: 0, costUsd: 0 },
        durationMs: 10,
        exitCode: 0,
      };
    });
    const tm = makeTasks(rt, runCliTask);

    const res = await tm.runDelegate({ prompt: 'free relay', tier: 'free_first' });
    expect(calls).toHaveLength(1);
    const opts = calls[0];
    expect(opts.sourceId).toBe(INTL);
    expect(opts.edition).toBe('intl');
    expect(opts.resetTimezone).toBe('UTC');
    expect(opts.profileDir).toBe(path.join(rt.hubDir, 'profiles', 'wb-intl'));
    expect(opts.hubDir).toBe(rt.hubDir);
    expect(FREE_MODELS).toContain(opts.model);
    expect(res.provider).toBe(INTL);
    expect(res.model).toBe(opts.model);
    expect(res.text).toBe('intl-free');

    const task = rt.store.getState().tasks.find((t) => t.taskId === res.taskId);
    expect(task?.provider).toBe(INTL);
    expect(rt.store.getState().quotas[INTL]?.providerId).toBe(INTL);
    expect(
      rt.quota.getOAuthCredits(CN).getFreeQuotas(NOW)['Hy4 flash'].exhaustedToday,
    ).toBe(true);
    expect(
      rt.quota.getOAuthCredits(INTL).getFreeQuotas(NOW)[opts.model].exhaustedToday,
    ).not.toBe(true);
  });

  it('relays CN -> INTL on quota exhaustion and records credits only on the serving source', async () => {
    const { rt } = await startRuntime();
    rt.quota.reconcileWorkbuddyCredits({ remainingCredits: 100 }, CN);
    rt.quota.reconcileWorkbuddyCredits({ remainingCredits: 50 }, INTL);

    const seen: Array<{ sourceId: string; model?: string }> = [];
    const runCliTask = vi.fn(async (opts: any) => {
      seen.push({ sourceId: opts.sourceId, model: opts.model });
      if (opts.sourceId === CN) {
        throw new CliSubagentError(
          'QUOTA_EXHAUSTED',
          'WorkBuddy free quota exhausted: reset at 2026-12-16T12:00:00.000Z',
          {
            errorCategory: 'quota_exhausted',
            usage: { input: 100, output: 20, cached: 0, reasoning: 0, creditsUsed: 0, costUsd: 0 },
          },
        );
      }
      return {
        text: 'intl-free',
        model: opts.model,
        sessionId: 'sess-intl',
        usage: { input: 500, output: 100, cached: 0, reasoning: 0, creditsUsed: 1, costUsd: 0 },
        durationMs: 10,
        exitCode: 0,
      };
    });
    const tm = makeTasks(rt, runCliTask);

    const res = await tm.runDelegate({ prompt: 'fail relay', tier: 'free_first' });
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.slice(0, -1).every((c) => c.sourceId === CN)).toBe(true);
    expect(seen[seen.length - 1].sourceId).toBe(INTL);
    expect(res.provider).toBe(INTL);
    expect(res.text).toBe('intl-free');

    const cnDriver = rt.quota.getOAuthCredits(CN);
    const intlDriver = rt.quota.getOAuthCredits(INTL);
    expect(cnDriver.getData().remainingCredits).toBe(100);
    expect(cnDriver.getData().spentTodayCredits).toBe(0);
    expect(intlDriver.getData().remainingCredits).toBe(49);
    expect(intlDriver.getData().spentTodayCredits).toBe(1);
    expect(rt.store.getState().quotas[INTL]?.balance).toBe(49);
    expect(rt.store.getState().quotas[CN]?.balance).toBe(100);
    expect(cnDriver.getFreeQuotas(NOW)['Hy4 flash'].exhaustedToday).toBe(true);
  });

  it('relays INTL -> CN free model and applies CN profile/timezone/credits', async () => {
    const { rt } = await startRuntime({
      // `cheap_workhorse` preserves chain order (free_first applies CN-first priority).
      cheapWorkhorseChain: [`${INTL}:free`, `${CN}:free`],
    });
    rt.quota.reconcileWorkbuddyCredits({ remainingCredits: 30 }, CN);
    rt.quota.reconcileWorkbuddyCredits({ remainingCredits: 40 }, INTL);

    const seen: Array<{ sourceId: string; model?: string; opts: any }> = [];
    const runCliTask = vi.fn(async (opts: any) => {
      seen.push({ sourceId: opts.sourceId, model: opts.model, opts });
      if (opts.sourceId === INTL) {
        throw new CliSubagentError(
          'QUOTA_EXHAUSTED',
          'WorkBuddy free quota exhausted: reset at 2026-12-16T12:00:00.000Z',
          {
            errorCategory: 'quota_exhausted',
            usage: { input: 50, output: 10, cached: 0, reasoning: 0, creditsUsed: 0, costUsd: 0 },
          },
        );
      }
      return {
        text: 'cn-free',
        model: opts.model,
        sessionId: 'sess-cn',
        usage: { input: 400, output: 80, cached: 0, reasoning: 0, creditsUsed: 2, costUsd: 0 },
        durationMs: 10,
        exitCode: 0,
      };
    });
    const tm = makeTasks(rt, runCliTask);

    const res = await tm.runDelegate({ prompt: 'reverse relay', tier: 'cheap_workhorse' });
    expect(seen.some((c) => c.sourceId === INTL)).toBe(true);
    const last = seen[seen.length - 1];
    expect(last.sourceId).toBe(CN);
    expect(last.opts.edition).toBe('cn');
    expect(last.opts.resetTimezone).toBe('Asia/Shanghai');
    expect(last.opts.profileDir).toBe(path.join(rt.hubDir, 'profiles', 'wb-cn'));
    expect(res.provider).toBe(CN);
    expect(res.text).toBe('cn-free');

    const cnData = rt.quota.getOAuthCredits(CN).getData();
    const intlData = rt.quota.getOAuthCredits(INTL).getData();
    expect(cnData.remainingCredits).toBe(28);
    expect(cnData.spentTodayCredits).toBe(2);
    expect(intlData.remainingCredits).toBe(40);
    expect(intlData.spentTodayCredits).toBe(0);
    expect(rt.store.getState().quotas[CN]?.balance).toBe(28);
    expect(rt.store.getState().quotas[INTL]?.balance).toBe(40);
  });

  it('after both free pools are exhausted routes lowcost CLI attempts and falls back to DeepSeek API', async () => {
    const { rt } = await startRuntime();
    exhaustSourceFreeModels(rt, CN, NOW);
    exhaustSourceFreeModels(rt, INTL, NOW);

    const cliCalls: Array<{ sourceId: string; model?: string }> = [];
    const runCliTask = vi.fn(async (opts: any) => {
      cliCalls.push({ sourceId: opts.sourceId, model: opts.model });
      throw new CliSubagentError('CLI_ERROR', 'lowcost unavailable', {
        errorCategory: 'cli_error',
        usage: { input: 10, output: 5, cached: 0, reasoning: 0, creditsUsed: 0, costUsd: 0 },
      });
    });
    const fetchCalls: string[] = [];
    const fetchMock = vi.fn(async (url: any) => {
      fetchCalls.push(String(url));
      return jsonResponse({
        choices: [{ message: { content: 'deepseek-answer' } }],
        usage: { prompt_tokens: 5, completion_tokens: 2 },
      });
    });
    const tm = makeTasks(
      rt,
      runCliTask,
      fetchMock as unknown as typeof fetch,
      { DEEPSEEK_API_KEY: 'sk-test' } as NodeJS.ProcessEnv,
    );

    const res = await tm.runDelegate({ prompt: 'exhausted free', tier: 'free_first' });
    expect(cliCalls.length).toBeGreaterThanOrEqual(1);
    expect(cliCalls.every((c) => c.sourceId === CN || c.sourceId === INTL)).toBe(true);
    expect(cliCalls.every((c) => !FREE_MODELS.includes(c.model as (typeof FREE_MODELS)[number]))).toBe(
      true,
    );
    expect(new Set(cliCalls.map((c) => c.sourceId))).toEqual(new Set([CN, INTL]));
    expect(cliCalls[0]).toEqual({ sourceId: CN, model: 'Fast' });
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]).toContain('api.deepseek.com');
    expect(res.provider).toBe('deepseek');
    expect(res.text).toBe('deepseek-answer');
  });

  it('enforces per-source provider disablement and legacy workbuddy alias disablement', async () => {
    const chain = [`${CN}:free`, `${INTL}:free`, 'deepseek'];
    const { rt } = await startRuntime({ freeFirstChain: chain });
    exhaustSourceFreeModels(rt, CN, NOW);
    rt.store.setProviderDisabled(INTL, true);

    const runCliTask = vi.fn(async () => {
      throw new Error('should not be called');
    });
    const fetchMock = vi.fn(async () =>
      jsonResponse({
        choices: [{ message: { content: 'deepseek-fallback' } }],
        usage: { prompt_tokens: 5, completion_tokens: 2 },
      }),
    );
    const tm = makeTasks(
      rt,
      runCliTask,
      fetchMock as unknown as typeof fetch,
      { DEEPSEEK_API_KEY: 'sk-test' } as NodeJS.ProcessEnv,
    );
    const res = await tm.runDelegate({ prompt: 'disabled intl', tier: 'free_first' });
    expect(runCliTask).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(res.provider).toBe('deepseek');
    expect(res.text).toBe('deepseek-fallback');

    // Legacy `workbuddy` disable alias also disables canonical workbuddy-cn.
    const { rt: rt2 } = await startRuntime({ freeFirstChain: chain });
    rt2.store.setProviderDisabled('workbuddy', true);
    const seen: Array<{ sourceId: string; opts: any }> = [];
    const runCliTask2 = vi.fn(async (opts: any) => {
      seen.push({ sourceId: opts.sourceId, opts });
      return {
        text: 'intl-only',
        model: opts.model,
        sessionId: 'sess-intl',
        usage: { input: 100, output: 20, cached: 0, reasoning: 0, creditsUsed: 0, costUsd: 0 },
        durationMs: 10,
        exitCode: 0,
      };
    });
    const tm2 = makeTasks(rt2, runCliTask2);
    const res2 = await tm2.runDelegate({ prompt: 'legacy disable', tier: 'free_first' });
    expect(seen).toHaveLength(1);
    expect(seen[0].sourceId).toBe(INTL);
    expect(seen[0].opts.edition).toBe('intl');
    expect(res2.provider).toBe(INTL);
    expect(res2.text).toBe('intl-only');
  });

  it('preserves explicit single WorkBuddy model lock behavior with warning even when CN free pool is exhausted', async () => {
    const { rt } = await startRuntime();
    rt.store.setWorkbuddyConfig({ selectedModel: 'Hy4 flash' }, CN);
    exhaustSourceFreeModels(rt, CN, NOW);

    const calls: any[] = [];
    const runCliTask = vi.fn(async (opts: any) => {
      calls.push(opts);
      return {
        text: 'locked-ok',
        model: opts.model,
        sessionId: 'sess-locked',
        usage: { input: 500, output: 100, cached: 0, reasoning: 0, creditsUsed: 0, costUsd: 0 },
        durationMs: 10,
        exitCode: 0,
      };
    });
    const tm = makeTasks(rt, runCliTask);
    const res = await tm.runDelegate({ prompt: 'locked', workbuddy_model: 'Hy4 flash' });
    expect(calls).toHaveLength(1);
    expect(calls[0].sourceId).toBe(CN);
    expect(calls[0].edition).toBe('cn');
    expect(calls[0].resetTimezone).toBe('Asia/Shanghai');
    expect(calls[0].profileDir).toBe(path.join(rt.hubDir, 'profiles', 'wb-cn'));
    expect(calls[0].model).toBe('Hy4 flash');
    expect(res.provider).toBe(CN);
    expect(res.model).toBe('Hy4 flash');
    expect(res.warning).toBe('free_quota_exhausted_override');
    const task = rt.store.getState().tasks.find((t) => t.taskId === res.taskId);
    expect(task?.logs.some((line) => line.includes('free_quota_exhausted_override'))).toBe(true);
  });
});

// ───────────────────────────────────────────────────────────────────────
// 5. Analytics / HUD visual state / icon resolver / MCP schema helpers
// ───────────────────────────────────────────────────────────────────────

describe('analytics / hudVisualState / iconResolver / hub-mcp-schema dual-source support', () => {
  it('resolves WorkBuddy spend units across canonical sources and legacy aliases', () => {
    for (const id of [
      'workbuddy',
      'workbuddy_cli',
      'workbuddy:active',
      'workbuddy-cn',
      'workbuddy-intl',
      'wb-cn',
      'wb-intl',
      'workbuddy-cn:free',
      'workbuddy-intl:lowcost',
      'wb-cn:fast',
      'wb-intl:fast',
    ]) {
      expect(resolveProviderSpendUnit(id)).toBe('credits');
    }
    expect(resolveProviderSpendUnit('deepseek')).toBe('cny');
  });

  function baseVisualSnapshot(options: {
    creditsCn?: number;
    creditsIntl?: number;
    quotaCn?: any;
    quotaIntl?: any;
  } = {}): HudVisualSnapshot {
    const creditsCn = options.creditsCn ?? 500;
    const creditsIntl = options.creditsIntl ?? 500;
    const wbState = (credits: number) => ({
      enabled: true,
      selectedModel: 'Hy4 flash',
      allowAutoModelSwitch: true,
      autoSwitchScope: 'per_task' as const,
      allowedAutoModels: ['Hy4 flash'],
      maxTurns: 15,
      creditFuseLimit: 0,
      officialCredits: credits,
      activeTaskSpentCredits: 0,
      expiringSoon: [],
      quotaSource: 'local_ledger' as const,
      lastSyncAt: null,
      resetTimezone: 'Asia/Shanghai',
    });
    const wbQuad = (credits: number) => ({
      version: 2,
      totalRemaining: credits,
      credentialHealth: { status: 'healthy' },
      actionAlerts: [],
      checkin: {},
      modelCooldowns: {},
      freeQuotas: {},
      expiringSoonCredits: 0,
    });
    const cnQuad = wbQuad(creditsCn);
    const intlQuad = wbQuad(creditsIntl);
    const cnModels = {
      selectedModelId: 'Hy4 flash',
      syncSource: 'preset',
      models: [{ id: 'Hy4 flash', multiplier: 0, badge: 'free_now' }],
    };
    const intlModels = {
      selectedModelId: 'Hy4 flash',
      syncSource: 'preset',
      models: [{ id: 'Hy4 flash', multiplier: 0, badge: 'free_now' }],
    };
    return {
      version: 1,
      cliReady: true,
      tiers: {},
      providers: [
        {
          id: CN,
          label: 'WorkBuddy CN',
          driver: 'cli_subagent',
          quota_driver: 'oauth_credits',
          configured: true,
          thinkingKinds: 'none',
          hasApiKey: false,
          models: [{ id: 'Hy4 flash', context_window: 200000 }],
        },
        {
          id: INTL,
          label: 'WorkBuddy INTL',
          driver: 'cli_subagent',
          quota_driver: 'oauth_credits',
          configured: true,
          thinkingKinds: 'none',
          hasApiKey: false,
          models: [{ id: 'Hy4 flash', context_window: 200000 }],
        },
      ],
      state: {
        version: 1,
        updatedAt: '2026-12-15T12:00:00.000Z',
        routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
        deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
        workbuddy: wbState(creditsCn),
        workbuddySources: {
          [CN]: wbState(creditsCn),
          [INTL]: wbState(creditsIntl),
        },
        providerSettings: {},
        cooldowns: {},
        quotas: {
          [CN]: options.quotaCn ?? { status: 'ok', balance: creditsCn, currency: 'credits' },
          [INTL]: options.quotaIntl ?? { status: 'ok', balance: creditsIntl, currency: 'credits' },
        },
        tasks: [],
        ui: { pinnedSlots: [] },
        subagentOverrides: {},
        disabledProviders: [],
      },
      workbuddyActiveSource: CN,
      workbuddyQuad: cnQuad,
      workbuddyModels: cnModels,
      workbuddySources: {
        [CN]: {
          providerId: CN,
          label: 'WorkBuddy CN',
          edition: 'cn',
          loggedIn: true,
          profileDir: '',
          profileIsolated: true,
          resetTimezone: 'Asia/Shanghai',
          selectedModel: 'Hy4 flash',
          quad: cnQuad,
          models: cnModels,
          credentialHealth: { status: 'healthy' } as any,
        },
        [INTL]: {
          providerId: INTL,
          label: 'WorkBuddy INTL',
          edition: 'intl',
          loggedIn: true,
          profileDir: '',
          profileIsolated: true,
          resetTimezone: 'UTC',
          selectedModel: 'Hy4 flash',
          quad: intlQuad,
          models: intlModels,
          credentialHealth: { status: 'healthy' } as any,
        },
      },
    } as unknown as HudVisualSnapshot;
  }

  it('aggregates low-credit issues per canonical source and preserves legacy workbuddy snapshot behavior', () => {
    const lowBoth = baseVisualSnapshot({ creditsCn: 5, creditsIntl: 2 });
    const tele = deriveHudVisualTelemetry(lowBoth, NOW);
    expect(tele.anomalyLevel).toBe(2);
    expect(tele.anomalyCount).toBe(2);

    // Only INTL low -> single issue; CN high does not mask it.
    const lowIntl = baseVisualSnapshot({ creditsCn: 500, creditsIntl: 2 });
    const teleIntl = deriveHudVisualTelemetry(lowIntl, NOW);
    expect(teleIntl.anomalyCount).toBe(1);
    expect(teleIntl.anomalyLevel).toBe(2);

    // Legacy single-source snapshot (no workbuddySources) still counts once.
    const legacy: any = {
      version: 1,
      cliReady: true,
      tiers: {},
      providers: [
        {
          id: 'workbuddy',
          driver: 'cli_subagent',
          quota_driver: 'oauth_credits',
          configured: true,
          thinkingKinds: 'none',
          hasApiKey: false,
          models: [{ id: 'Hy4 flash', context_window: 200000 }],
        },
      ],
      state: {
        version: 1,
        updatedAt: '2026-12-15T12:00:00.000Z',
        routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
        deepseek: { selectedModel: 'deepseek-chat', thinkingLevel: 'medium', balanceCny: null },
        workbuddy: {
          enabled: true,
          selectedModel: 'Hy4 flash',
          allowAutoModelSwitch: true,
          autoSwitchScope: 'per_task',
          allowedAutoModels: [],
          maxTurns: 15,
          creditFuseLimit: 0,
          officialCredits: 5,
          activeTaskSpentCredits: 0,
          expiringSoon: [],
          quotaSource: 'local_ledger',
          lastSyncAt: null,
        },
        providerSettings: {},
        cooldowns: {},
        quotas: {
          workbuddy: { status: 'ok', balance: 5, currency: 'credits' },
        },
        tasks: [],
        ui: { pinnedSlots: [] },
        subagentOverrides: {},
        disabledProviders: [],
      },
      workbuddyQuad: {
        totalRemaining: 5,
        credentialHealth: { status: 'healthy' },
        actionAlerts: [],
        checkin: {},
        modelCooldowns: {},
        freeQuotas: {},
        expiringSoonCredits: 0,
      },
    };
    const legacyTele = deriveHudVisualTelemetry(legacy, NOW);
    expect(legacyTele.anomalyCount).toBe(1);
    expect(legacyTele.anomalyLevel).toBe(2);
  });

  it('detects per-source credential pause, multiplier drift, model cooldown, and pending todo', () => {
    const paused = baseVisualSnapshot();
    (paused.workbuddySources as any)[INTL].quad.credentialHealth = { status: 'paused' };
    const pausedTele = deriveHudVisualTelemetry(paused, NOW);
    expect(pausedTele.anomalyLevel).toBe(5);
    expect(pausedTele.anomalyCount).toBe(1);

    const drift = baseVisualSnapshot();
    (drift.workbuddySources as any)[INTL].models.models[0].driftDetected = true;
    const driftTele = deriveHudVisualTelemetry(drift, NOW);
    expect(driftTele.degradedReason).toBe('multiplier_drift');
    expect(driftTele.anomalyCount).toBe(1);

    const cooldown = baseVisualSnapshot();
    (cooldown.workbuddySources as any)[INTL].quad.modelCooldowns = {
      Fast: { untilMs: NOW + 60_000, reason: 'rate_limit' },
    };
    const cooldownTele = deriveHudVisualTelemetry(cooldown, NOW);
    expect(cooldownTele.degradedReason).toBe('model_cooldown');

    const checkinTodo = baseVisualSnapshot();
    (checkinTodo.workbuddySources as any)[INTL].quad.actionAlerts = [
      { code: 'checkin_unclaimed', severity: 'info' },
    ];
    expect(deriveHudVisualTelemetry(checkinTodo, NOW).hasPendingTodo).toBe(true);

    const expiringTodo = baseVisualSnapshot();
    (expiringTodo.workbuddySources as any)[INTL].quad.expiringSoonCredits = 12;
    expect(deriveHudVisualTelemetry(expiringTodo, NOW).hasPendingTodo).toBe(true);

    const legacyTodo = baseVisualSnapshot();
    delete (legacyTodo as any).workbuddySources;
    delete (legacyTodo.state as any).workbuddySources;
    (legacyTodo.state.workbuddy as any).expiringSoon = [{ amount: 8, daysLeft: 1 }];
    expect(deriveHudVisualTelemetry(legacyTodo, NOW).hasPendingTodo).toBe(true);
  });

  it('supports canonical WorkBuddy source ids and legacy aliases in icon resolver', async () => {
    expect(PRESET_DOCK_PROVIDER_IDS).toContain(CN);
    expect(PRESET_DOCK_PROVIDER_IDS).toContain(INTL);
    expect(PRESET_DOCK_PROVIDER_IDS).toContain('workbuddy');
    expect(Array.isArray(WORKBUDDY_ICON_SLUGS)).toBe(true);
    expect(WORKBUDDY_ICON_SLUGS).toContain('workbuddy-color');

    expect(getProviderLoginUrl(CN)).toBe(WORKBUDDY_LOGIN_URLS.cn);
    expect(getProviderLoginUrl(INTL)).toBe(WORKBUDDY_LOGIN_URLS.intl);
    expect(getProviderLoginUrl('wb-cn')).toBe(WORKBUDDY_LOGIN_URLS.cn);
    expect(getProviderLoginUrl('wb-intl')).toBe(WORKBUDDY_LOGIN_URLS.intl);
    expect(getProviderLoginUrl('cn')).toBe(WORKBUDDY_LOGIN_URLS.cn);
    expect(getProviderLoginUrl('intl')).toBe(WORKBUDDY_LOGIN_URLS.intl);
    expect(getProviderLoginUrl('workbuddy')).toBe(WORKBUDDY_LOGIN_URLS.cn);
    expect(getProviderLoginUrl('workbuddy', 'intl')).toBe(WORKBUDDY_LOGIN_URLS.intl);

    const urls: string[] = [];
    const fetchMock = vi.fn(async (url: any) => {
      urls.push(String(url));
      return new Response(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#06b6d4" d="M0 0h24v24H0z"/></svg>',
        { status: 200, headers: { 'content-type': 'image/svg+xml' } },
      );
    });
    const resolver = createIconResolver({ fetchFn: fetchMock as unknown as typeof fetch });
    const cnIcon = await resolver.resolve(CN);
    expect(cnIcon).toBeTruthy();
    expect(cnIcon?.startsWith('data:image/svg+xml')).toBe(true);
    expect(urls[0]).toContain('workbuddy-color');
    const intlIcon = await resolver.resolve('wb-intl');
    expect(intlIcon).toBeTruthy();
  });

  it('keeps workbuddy_model static across dual-source lock states and reports live model lock status', () => {
    const snapshotWith = (state: any) => ({
      version: 1,
      state,
      providers: [],
      tiers: {},
      cliReady: true,
    });

    const staticInstructions = buildHubInstructions(null);
    const expectStatic = (snap: any) => {
      const delegate: any = buildHubTools(snap).find(
        (t: any) => t.name === 'delegate_heavy_subagent',
      );
      expect(delegate.inputSchema.properties.workbuddy_model).toBeDefined();
      expect(delegate.inputSchema.properties.workbuddy_model.enum).toBeUndefined();
      expect(delegate.description).not.toContain('[WORKBUDDY MODEL LOCKED]');
      expect(buildHubInstructions(snap)).toBe(staticInstructions);
      expect(buildHubInstructions(snap)).not.toContain('[WORKBUDDY MODEL LOCKED]');
      return delegate;
    };

    const bothAuto = snapshotWith({
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      workbuddy: {
        enabled: true,
        allowAutoModelSwitch: true,
        allowedAutoModels: ['wb-cn-a', 'wb-cn-b'],
      },
      workbuddySources: {
        [CN]: { allowAutoModelSwitch: true, allowedAutoModels: ['wb-cn-a', 'wb-cn-b'] },
        [INTL]: { allowAutoModelSwitch: true, allowedAutoModels: ['wb-b', 'wb-intl-c'] },
      },
    });
    expectStatic(bothAuto);
    expect(formatHubRoutingStatus(bothAuto, { provider: 'workbuddy-cn', model: 'm' })).not.toContain(
      'WorkBuddy model locked',
    );

    // One locked source + one auto source -> model switching is still possible.
    const oneAuto = snapshotWith({
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      workbuddy: { allowAutoModelSwitch: false, allowedAutoModels: ['ignored'] },
      workbuddySources: {
        [CN]: { allowAutoModelSwitch: false, allowedAutoModels: ['ignored'] },
        [INTL]: { allowAutoModelSwitch: true, allowedAutoModels: ['wb-intl-a'] },
      },
    });
    expectStatic(oneAuto);
    expect(formatHubRoutingStatus(oneAuto, { provider: 'workbuddy-intl', model: 'wb-intl-a' })).not.toContain(
      'WorkBuddy model locked',
    );

    // Both locked -> schema stays static but the live routing line reports the model lock.
    const allLocked = snapshotWith({
      routing: { allowAgentPickEngine: true, lockedTarget: 'auto' },
      workbuddy: { allowAutoModelSwitch: false, allowedAutoModels: [] },
      workbuddySources: {
        [CN]: { allowAutoModelSwitch: false, allowedAutoModels: [] },
        [INTL]: { allowAutoModelSwitch: false, allowedAutoModels: [] },
      },
    });
    expectStatic(allLocked);
    expect(formatHubRoutingStatus(allLocked, { provider: 'workbuddy-cn', model: 'm' })).toContain(
      'WorkBuddy model locked',
    );

    // Legacy single-state snapshots keep the same static contract.
    const legacyAuto = snapshotWith({
      routing: { allowAgentPickEngine: true, lockedTarget: 'free_first' },
      workbuddy: {
        allowAutoModelSwitch: true,
        allowedAutoModels: ['wb-a', 'wb-b'],
      },
    });
    expectStatic(legacyAuto);

    const legacyLocked = snapshotWith({
      routing: { allowAgentPickEngine: true, lockedTarget: 'free_first' },
      workbuddy: { allowAutoModelSwitch: false, allowedAutoModels: [] },
    });
    expectStatic(legacyLocked);
    expect(formatHubRoutingStatus(legacyLocked, { provider: 'workbuddy-cn', model: 'm' })).toContain(
      'WorkBuddy model locked',
    );
  });
});
