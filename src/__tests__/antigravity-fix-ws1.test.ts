import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { createHubRuntime, type HubRuntime } from '../hub/index';
import { OAuthCreditsQuota, projectPublicWorkbuddyQuad } from '../hub/quota/oauthCredits';
import type { HubPublicSnapshot } from '../hub/types';

const tempDirs: string[] = [];
const runtimes: HubRuntime[] = [];

function makeTempDir(prefix = 'agy-ws1-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (runtimes.length) {
    const runtime = runtimes.pop()!;
    try {
      await runtime.stop();
    } catch {
      /* ignore */
    }
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('WS1 hub free-quota probe and snapshot projection fixes', () => {
  it('does not re-probe local free quota on read-only getQuadState calls after the cache TTL', () => {
    const dir = makeTempDir();
    let nowMs = Date.parse('2026-12-18T00:00:00Z');
    let probeCalls = 0;
    let probeValue: ReturnType<() => { remainingPercent: number; source: 'local_cache' }> = {
      remainingPercent: 50,
      source: 'local_cache' as const,
    };

    const quota = new OAuthCreditsQuota(dir, () => nowMs, undefined, {
      freeQuotaProbe: () => {
        probeCalls += 1;
        return probeValue;
      },
    });
    expect(probeCalls).toBe(1);
    expect(quota.getFreeQuota()).toEqual(probeValue);

    nowMs += 60_000;
    expect(quota.getQuadState(nowMs).freeQuota).toEqual(probeValue);
    nowMs += 60_000;
    expect(quota.getQuadState(nowMs).freeQuota).toEqual(probeValue);
    expect(probeCalls).toBe(1);

    probeValue = { remainingPercent: 42, source: 'local_cache' as const };
    const refreshed = quota.refreshFreeQuotaFromCache();
    expect(probeCalls).toBe(2);
    expect(refreshed).toEqual(probeValue);
    expect(quota.getFreeQuota()).toEqual(probeValue);
  });

  it('omits internal ledgerSeen from public quad projections and public snapshots', async () => {
    const raw = { totalRemaining: 12, ledgerSeen: { 'k-1': { atMs: 1 } }, packages: [] };
    const projected = projectPublicWorkbuddyQuad(raw);
    expect(projected).toEqual({ totalRemaining: 12, packages: [] });
    expect('ledgerSeen' in projected).toBe(false);
    expect(raw.ledgerSeen).toBeDefined();

    const dir = makeTempDir();
    const quota = new OAuthCreditsQuota(path.join(dir, 'q'), () => 1_800_000_000_000, undefined, {
      freeQuotaProbe: () => ({ remainingPercent: null, source: 'unavailable' }),
    });
    expect('ledgerSeen' in quota.getQuadState()).toBe(true);
    expect(
      'ledgerSeen' in quota.getQuadState(1_800_000_000_000, { includeLedgerSeen: false }),
    ).toBe(false);

    const runtime = await createHubRuntime({
      dataDir: makeTempDir(),
      port: 0,
      host: '127.0.0.1',
      cliReady: false,
      watch: false,
      env: {} as NodeJS.ProcessEnv,
      loadCustomModels: () => [],
    });
    runtimes.push(runtime);
    const snap: HubPublicSnapshot = runtime.getPublicSnapshot();
    const sources = snap.workbuddySources ?? {};
    for (const source of Object.values(sources)) {
      const quad = source?.quad as Record<string, unknown> | undefined;
      if (quad) expect('ledgerSeen' in quad).toBe(false);
    }
    const topQuad = snap.workbuddyQuad as Record<string, unknown> | undefined;
    if (topQuad) expect('ledgerSeen' in topQuad).toBe(false);
  });
});
