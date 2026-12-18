/**
 * WorkBuddy multi-profile foundation tests (Contract v1 §A + §B).
 *
 * Covers profiles/env isolation, legacy profile/state-file migration, cache
 * snapshotting, credential-manager conflict detection, timezone helpers,
 * dual-source config/state migration, and HUD helper ids.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  WORKBUDDY_SOURCE_CN,
  WORKBUDDY_SOURCE_INTL,
  WORKBUDDY_SOURCE_IDS,
  normalizeWorkbuddySourceId,
  isWorkbuddySourceId,
  isWorkbuddyProviderId,
  sourceIdForEdition,
  editionForSourceId,
  labelForWorkbuddySource,
  getWorkbuddyProfileDir,
  ensureWorkbuddyProfileDirs,
  buildWorkbuddyProfileEnv,
  profileHasWorkbuddyAuth,
  getWorkbuddyProfileAuthPath,
  WORKBUDDY_CLI_AUTH_FILENAME,
  migrateLegacyWorkbuddyProfile,
  snapshotWorkbuddyProfileCache,
  detectWorkbuddyCredentialManagerConflict,
  workbuddySourceJsonPath,
  migrateLegacyWorkbuddyStateFiles,
} from '../hub/workbuddyProfiles';
import {
  DEFAULT_RESET_TIMEZONE_CN,
  DEFAULT_RESET_TIMEZONE_INTL,
  normalizeResetTimezone,
  getDateKeyInTimezone,
  getNextMidnightInTimezone,
  getTimezoneOffsetMs,
  formatHHmmInTimezone,
} from '../hub/timezone';
import { getShanghaiDate } from '../hub/atomicJson';
import {
  createDefaultProvidersConfig,
  createDefaultTiersConfig,
  ensureHubConfigFiles,
  loadHubConfigs,
  getVisibleProviders,
  updateProviderConfigInFile,
} from '../hub/config';
import { HubStateStore, getWorkbuddySourceState } from '../hub/stateStore';
import { isProviderDisabled, type HubState } from '../hub/types';
import {
  PRESET_DOCK_PROVIDER_IDS,
  PROVIDER_LOGIN_IDS,
  providerIcon,
  providerShortLabel,
  providerMonogram,
  providerAccentColor,
} from '../hud/types';

vi.setConfig({ testTimeout: 20000, hookTimeout: 20000 });

const tempDirs: string[] = [];

function makeTempDir(prefix = 'agy-wb-foundation-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks();
});

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

describe('workbuddyProfiles — source ids, dirs, env', () => {
  it('exports canonical source ids and normalizes aliases', () => {
    expect(WORKBUDDY_SOURCE_CN).toBe('workbuddy-cn');
    expect(WORKBUDDY_SOURCE_INTL).toBe('workbuddy-intl');
    expect(WORKBUDDY_SOURCE_IDS).toEqual(['workbuddy-cn', 'workbuddy-intl']);

    expect(normalizeWorkbuddySourceId('workbuddy-cn')).toBe('workbuddy-cn');
    expect(normalizeWorkbuddySourceId('workbuddy-intl')).toBe('workbuddy-intl');
    expect(normalizeWorkbuddySourceId('wb-cn')).toBe('workbuddy-cn');
    expect(normalizeWorkbuddySourceId('wb-intl')).toBe('workbuddy-intl');
    expect(normalizeWorkbuddySourceId('cn')).toBe('workbuddy-cn');
    expect(normalizeWorkbuddySourceId('intl')).toBe('workbuddy-intl');
    expect(normalizeWorkbuddySourceId('workbuddy')).toBe('workbuddy-cn');
    expect(normalizeWorkbuddySourceId('workbuddy_cli')).toBe('workbuddy-cn');
    expect(normalizeWorkbuddySourceId('workbuddy:active')).toBe('workbuddy-cn');
    expect(normalizeWorkbuddySourceId('  WB-INTL  ')).toBe('workbuddy-intl');
    expect(normalizeWorkbuddySourceId('unknown')).toBeNull();
    expect(normalizeWorkbuddySourceId('')).toBeNull();
    expect(normalizeWorkbuddySourceId(undefined)).toBeNull();
    expect(normalizeWorkbuddySourceId(123)).toBeNull();

    expect(isWorkbuddySourceId('workbuddy-cn')).toBe(true);
    expect(isWorkbuddySourceId('workbuddy-intl')).toBe(true);
    expect(isWorkbuddySourceId('workbuddy')).toBe(false);
    expect(isWorkbuddySourceId(null)).toBe(false);

    expect(isWorkbuddyProviderId('workbuddy-cn')).toBe(true);
    expect(isWorkbuddyProviderId('workbuddy-intl')).toBe(true);
    expect(isWorkbuddyProviderId('workbuddy')).toBe(true);
    expect(isWorkbuddyProviderId('workbuddy_cli')).toBe(true);
    expect(isWorkbuddyProviderId('workbuddy:active')).toBe(true);
    expect(isWorkbuddyProviderId('deepseek')).toBe(false);
    expect(isWorkbuddyProviderId(undefined)).toBe(false);
  });

  it('maps editions <-> source ids and labels', () => {
    expect(sourceIdForEdition('cn')).toBe('workbuddy-cn');
    expect(sourceIdForEdition('intl')).toBe('workbuddy-intl');
    expect(sourceIdForEdition('external')).toBe('workbuddy-intl');
    expect(sourceIdForEdition('cloudhosted')).toBe('workbuddy-cn');
    expect(sourceIdForEdition(undefined)).toBe('workbuddy-cn');
    expect(sourceIdForEdition('workbuddy-intl')).toBe('workbuddy-intl');

    expect(editionForSourceId('workbuddy-cn')).toBe('cn');
    expect(editionForSourceId('workbuddy-intl')).toBe('intl');
    expect(editionForSourceId('intl')).toBe('intl');
    expect(editionForSourceId('workbuddy')).toBe('cn');

    expect(labelForWorkbuddySource('workbuddy-cn')).toBe('WorkBuddy CN');
    expect(labelForWorkbuddySource('workbuddy-intl')).toBe('WorkBuddy INTL');
    expect(labelForWorkbuddySource('workbuddy')).toBe('WorkBuddy CN');
  });

  it('resolves isolated profile dirs and creates the directory tree', () => {
    const hubDir = makeTempDir();
    expect(getWorkbuddyProfileDir(hubDir, 'workbuddy-cn')).toBe(path.join(hubDir, 'profiles', 'wb-cn'));
    expect(getWorkbuddyProfileDir(hubDir, 'workbuddy-intl')).toBe(path.join(hubDir, 'profiles', 'wb-intl'));
    expect(getWorkbuddyProfileDir(hubDir, 'wb-intl')).toBe(path.join(hubDir, 'profiles', 'wb-intl'));
    expect(getWorkbuddyProfileDir(hubDir)).toBe(path.join(hubDir, 'profiles', 'wb-cn'));

    const dirs = ensureWorkbuddyProfileDirs(hubDir, 'workbuddy-intl');
    const profileDir = path.join(hubDir, 'profiles', 'wb-intl');
    expect(dirs.profileDir).toBe(profileDir);
    expect(fs.existsSync(profileDir)).toBe(true);
    expect(fs.existsSync(path.join(profileDir, 'AppData', 'Roaming'))).toBe(true);
    expect(fs.existsSync(path.join(profileDir, 'AppData', 'Local'))).toBe(true);
    expect(fs.existsSync(path.join(profileDir, '.codebuddy'))).toBe(true);
  });

  it('builds an isolated env without mutating baseEnv (CN internal / INTL deletes env vars)', () => {
    const profileDir = path.join(makeTempDir(), 'profiles', 'wb-cn');
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      CODEBUDDY_INTERNET_ENVIRONMENT: 'keep',
      CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: 'keep-copilot',
    };
    const cnEnv = buildWorkbuddyProfileEnv(profileDir, 'cn', baseEnv);
    expect(cnEnv).not.toBe(baseEnv);
    expect(baseEnv.USERPROFILE).toBeUndefined();
    expect(baseEnv.APPDATA).toBeUndefined();
    expect(baseEnv.CODEBUDDY_INTERNET_ENVIRONMENT).toBe('keep');
    expect(baseEnv.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBe('keep-copilot');
    expect(cnEnv.PATH).toBe('/usr/bin');
    expect(cnEnv.USERPROFILE).toBe(profileDir);
    expect(cnEnv.HOME).toBe(profileDir);
    expect(cnEnv.APPDATA).toBe(path.join(profileDir, 'AppData', 'Roaming'));
    expect(cnEnv.LOCALAPPDATA).toBe(path.join(profileDir, 'AppData', 'Local'));
    expect(cnEnv.CODEBUDDY_INTERNET_ENVIRONMENT).toBe('internal');
    expect(cnEnv.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBe('internal');

    const intlEnv = buildWorkbuddyProfileEnv(profileDir, 'intl', baseEnv);
    expect(intlEnv.CODEBUDDY_INTERNET_ENVIRONMENT).toBeUndefined();
    expect(intlEnv.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBeUndefined();
    expect('CODEBUDDY_INTERNET_ENVIRONMENT' in intlEnv).toBe(false);
    expect('CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT' in intlEnv).toBe(false);
    expect(intlEnv.USERPROFILE).toBe(profileDir);
    expect(baseEnv.CODEBUDDY_INTERNET_ENVIRONMENT).toBe('keep');
    expect(baseEnv.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBe('keep-copilot');
  });
});

describe('workbuddyProfiles — auth detection, migration, snapshots', () => {
  it('profileHasWorkbuddyAuth requires a valid unexpired main .info file (ignores local_storage and rotated .info)', () => {
    const hubDir = makeTempDir();
    const profileDir = getWorkbuddyProfileDir(hubDir, 'workbuddy-cn');
    expect(profileHasWorkbuddyAuth(profileDir)).toBe(false);

    // Empty auth file does not count.
    writeFile(path.join(profileDir, '.codebuddy', 'local_storage', 'empty.json'), '');
    expect(profileHasWorkbuddyAuth(profileDir)).toBe(false);

    // Generic cache/flag files without real credentials must NOT count (false-positive fix).
    writeFile(path.join(profileDir, '.codebuddy', 'local_storage', 'leveldb', 'auth.json'), '{"auth":true}');
    writeFile(path.join(profileDir, '.codebuddy', 'local_storage', 'flags.json'), '{"loggedIn":true}');
    expect(profileHasWorkbuddyAuth(profileDir)).toBe(false);

    const profileDirCache = getWorkbuddyProfileDir(hubDir, 'workbuddy-intl');
    writeFile(
      path.join(profileDirCache, 'AppData', 'Roaming', 'WorkBuddy AI', 'cache.json'),
      '{"productFeatures":{"enabled":true}}',
    );
    writeFile(path.join(profileDirCache, 'AppData', 'Local', 'CodeBuddyExtension', 'state.json'), '{}');
    expect(profileHasWorkbuddyAuth(profileDirCache)).toBe(false);

    // Token-bearing .codebuddy/local_storage files must NOT count under strict main-file-only auth.
    writeFile(
      path.join(profileDir, '.codebuddy', 'local_storage', 'leveldb', 'token.json'),
      '{"accessToken":"test-token"}',
    );
    expect(profileHasWorkbuddyAuth(profileDir)).toBe(false);

    const profileDirRefresh = path.join(hubDir, 'profiles', 'other-refresh');
    writeFile(
      path.join(profileDirRefresh, '.codebuddy', 'local_storage', 'entry_0.info'),
      '{"refresh_token":"test-refresh"}',
    );
    expect(profileHasWorkbuddyAuth(profileDirRefresh)).toBe(false);

    const profileDirCamel = path.join(hubDir, 'profiles', 'other-camel');
    writeFile(
      path.join(profileDirCamel, '.codebuddy', 'local_storage', 'entry_1.info'),
      '{"REFRESHTOKEN":"test-camel"}',
    );
    expect(profileHasWorkbuddyAuth(profileDirCamel)).toBe(false);

    const profileDirEmptyTok = path.join(hubDir, 'profiles', 'other-empty-token');
    writeFile(
      path.join(profileDirEmptyTok, '.codebuddy', 'local_storage', 'entry_2.info'),
      '{"accessToken":"   "}',
    );
    expect(profileHasWorkbuddyAuth(profileDirEmptyTok)).toBe(false);

    // Valid unexpired main .info with real token evidence counts.
    const profileDirAppData = path.join(hubDir, 'profiles', 'other-appdata');
    writeFile(
      getWorkbuddyProfileAuthPath(profileDirAppData),
      JSON.stringify({
        auth: {
          accessToken: 'test-token',
          refreshToken: 'test-refresh',
          expiresAt: Date.now() + 24 * 60 * 60 * 1000,
        },
      }),
    );
    expect(profileHasWorkbuddyAuth(profileDirAppData)).toBe(true);

    // Rotated/backup .info files in the auth dir do not count (exact main filename only).
    const profileDirAccounts = path.join(hubDir, 'profiles', 'other-accounts');
    writeFile(
      path.join(
        profileDirAccounts,
        'AppData',
        'Local',
        'CodeBuddyExtension',
        'Data',
        'Public',
        'auth',
        'Other.info',
      ),
      JSON.stringify({ auth: { accessToken: 'rotated-token' } }),
    );
    expect(profileHasWorkbuddyAuth(profileDirAccounts)).toBe(false);

    // Main .info with accounts metadata alone (no non-empty credential token) does not count.
    const profileDirNoCreds = path.join(hubDir, 'profiles', 'other-no-creds');
    writeFile(
      getWorkbuddyProfileAuthPath(profileDirNoCreds),
      JSON.stringify({ auth: { accessToken: '' }, accounts: [{ uid: 'test-user' }] }),
    );
    expect(profileHasWorkbuddyAuth(profileDirNoCreds)).toBe(false);

    // Expired main .info does not count.
    const profileDirExpired = path.join(hubDir, 'profiles', 'other-expired');
    writeFile(
      getWorkbuddyProfileAuthPath(profileDirExpired),
      JSON.stringify({
        auth: { accessToken: 'expired-token', expiresAt: Date.now() - 60_000 },
      }),
    );
    expect(profileHasWorkbuddyAuth(profileDirExpired)).toBe(false);

    // Newer logout-origin marker invalidates auth; an older marker does not.
    const profileDirLogout = path.join(hubDir, 'profiles', 'other-logout');
    const mainAuthPath = getWorkbuddyProfileAuthPath(profileDirLogout);
    writeFile(mainAuthPath, JSON.stringify({ auth: { accessToken: 'logout-token' } }));
    const markerPath = path.join(path.dirname(mainAuthPath), 'default.logout-origin.json');
    writeFile(markerPath, '{}');
    const baseSec = Math.floor(Date.now() / 1000);
    fs.utimesSync(mainAuthPath, baseSec, baseSec);
    fs.utimesSync(markerPath, baseSec + 10, baseSec + 10);
    expect(profileHasWorkbuddyAuth(profileDirLogout)).toBe(false);
    fs.utimesSync(markerPath, baseSec - 10, baseSec - 10);
    expect(profileHasWorkbuddyAuth(profileDirLogout)).toBe(true);
  });

  it('migrateLegacyWorkbuddyProfile copies (never moves) matching-edition legacy auth and writes a marker', () => {
    const hubDir = makeTempDir();
    const legacyHome = makeTempDir('agy-wb-legacy-home-');
    const legacyFile = path.join(legacyHome, '.codebuddy', 'local_storage', 'auth.json');
    writeFile(legacyFile, '{"legacy":true}');
    const legacyCliAuthFile = path.join(
      legacyHome,
      'AppData',
      'Local',
      'CodeBuddyExtension',
      'Data',
      'Public',
      'auth',
      WORKBUDDY_CLI_AUTH_FILENAME,
    );
    const legacyCliAuthJson = JSON.stringify({ auth: { accessToken: 'legacy-token', refreshToken: 'legacy-refresh' } });
    writeFile(legacyCliAuthFile, legacyCliAuthJson);

    // Mismatched edition -> no migration.
    const mismatch = migrateLegacyWorkbuddyProfile({
      hubDir,
      sourceId: 'workbuddy-intl',
      edition: 'cn',
      legacyHome,
    });
    expect(mismatch.migrated).toBe(false);
    expect(mismatch.reason).toBe('edition_mismatch');
    expect(fs.existsSync(path.join(getWorkbuddyProfileDir(hubDir, 'workbuddy-intl'), '.codebuddy'))).toBe(false);

    const nowMs = Date.UTC(2026, 0, 1, 0, 0, 0);
    const result = migrateLegacyWorkbuddyProfile({
      hubDir,
      sourceId: 'workbuddy-cn',
      edition: 'cn',
      legacyHome,
      now: () => nowMs,
    });
    expect(result.migrated).toBe(true);
    expect(result.reason).toBe('copied');
    expect(result.sourceId).toBe('workbuddy-cn');
    expect(result.profileDir).toBe(getWorkbuddyProfileDir(hubDir, 'workbuddy-cn'));
    const copiedFile = path.join(result.profileDir, '.codebuddy', 'local_storage', 'auth.json');
    expect(fs.readFileSync(copiedFile, 'utf8')).toBe('{"legacy":true}');
    // Never move/delete the legacy source.
    expect(fs.readFileSync(legacyFile, 'utf8')).toBe('{"legacy":true}');
    // Legacy CLI auth copied into profile-local AppData auth path; source preserved.
    const targetCliAuthFile = getWorkbuddyProfileAuthPath(result.profileDir);
    expect(fs.readFileSync(targetCliAuthFile, 'utf8')).toBe(legacyCliAuthJson);
    expect(fs.readFileSync(legacyCliAuthFile, 'utf8')).toBe(legacyCliAuthJson);
    expect(profileHasWorkbuddyAuth(result.profileDir)).toBe(true);
    // CN migration must not touch wb-intl.
    expect(fs.existsSync(getWorkbuddyProfileDir(hubDir, 'workbuddy-intl'))).toBe(false);
    const marker = JSON.parse(
      fs.readFileSync(path.join(result.profileDir, '.legacy-migration.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(marker.sourceId).toBe('workbuddy-cn');
    expect(marker.legacyEdition).toBe('cn');
    expect(marker.migratedAt).toBe(new Date(nowMs).toISOString());
    expect(marker.version).toBe(2);
    expect(marker.authCopied).toBe(true);
    expect(marker.authFrom).toBe(legacyCliAuthFile);
    expect(marker.authTo).toBe(targetCliAuthFile);

    // Second run is a no-op because the marker exists with authCopied:true.
    const again = migrateLegacyWorkbuddyProfile({ hubDir, sourceId: 'workbuddy-cn', edition: 'cn', legacyHome });
    expect(again.migrated).toBe(false);
    expect(again.reason).toBe('already_migrated');
  });

  it('migrateLegacyWorkbuddyProfile skips when the profile already has auth or legacy auth is missing', () => {
    const hubDirA = makeTempDir();
    const legacyHomeA = makeTempDir();
    writeFile(path.join(legacyHomeA, '.codebuddy', 'local_storage', 'auth.json'), 'legacy');
    const profileDirA = getWorkbuddyProfileDir(hubDirA, 'workbuddy-cn');
    const existingAuth = JSON.stringify({ auth: { accessToken: 'profile-token' } });
    writeFile(getWorkbuddyProfileAuthPath(profileDirA), existingAuth);
    const hasAuth = migrateLegacyWorkbuddyProfile({ hubDir: hubDirA, sourceId: 'workbuddy-cn', edition: 'cn', legacyHome: legacyHomeA });
    expect(hasAuth.migrated).toBe(false);
    expect(hasAuth.reason).toBe('profile_has_auth');
    expect(fs.readFileSync(getWorkbuddyProfileAuthPath(profileDirA), 'utf8')).toBe(existingAuth);
    expect(fs.existsSync(path.join(profileDirA, '.codebuddy', 'local_storage', 'auth.json'))).toBe(false);

    const hubDirB = makeTempDir();
    const legacyHomeB = makeTempDir();
    const missing = migrateLegacyWorkbuddyProfile({ hubDir: hubDirB, sourceId: 'workbuddy-cn', edition: 'cn', legacyHome: legacyHomeB });
    expect(missing.migrated).toBe(false);
    expect(missing.reason).toBe('legacy_missing');
  });

  it('migrateLegacyWorkbuddyProfile upgrades an existing marker once to copy legacy CLI auth', () => {
    const hubDir = makeTempDir();
    const legacyHome = makeTempDir('agy-wb-legacy-home-');
    const legacyCliAuthFile = path.join(
      legacyHome,
      'AppData',
      'Local',
      'CodeBuddyExtension',
      'Data',
      'Public',
      'auth',
      WORKBUDDY_CLI_AUTH_FILENAME,
    );
    const legacyTokenJson = JSON.stringify({
      auth: { accessToken: 'upgrade-token', refreshToken: 'upgrade-refresh' },
    });
    writeFile(legacyCliAuthFile, legacyTokenJson);
    writeFile(path.join(legacyHome, '.codebuddy', 'local_storage', 'cache.json'), '{"cache":true}');

    const profileDir = getWorkbuddyProfileDir(hubDir, 'workbuddy-cn');
    writeFile(path.join(profileDir, '.codebuddy', 'local_storage', 'cache.json'), '{"cache":true}');
    const markerPath = path.join(profileDir, '.legacy-migration.json');
    writeFile(
      markerPath,
      JSON.stringify({
        migratedAt: '2026-01-01T00:00:00.000Z',
        sourceId: 'workbuddy-cn',
        legacyEdition: 'cn',
        copiedFiles: 1,
      }),
    );
    expect(profileHasWorkbuddyAuth(profileDir)).toBe(false);

    const upgraded = migrateLegacyWorkbuddyProfile({
      hubDir,
      sourceId: 'workbuddy-cn',
      edition: 'cn',
      legacyHome,
      now: () => Date.UTC(2026, 0, 2),
    });
    expect(upgraded.migrated).toBe(true);
    expect(upgraded.reason).toBe('copied');
    const targetCliAuthFile = getWorkbuddyProfileAuthPath(profileDir);
    expect(fs.readFileSync(targetCliAuthFile, 'utf8')).toBe(legacyTokenJson);
    expect(fs.readFileSync(legacyCliAuthFile, 'utf8')).toBe(legacyTokenJson);
    expect(profileHasWorkbuddyAuth(profileDir)).toBe(true);
    // wb-intl must not be touched by the CN upgrade.
    expect(fs.existsSync(getWorkbuddyProfileDir(hubDir, 'workbuddy-intl'))).toBe(false);
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as Record<string, unknown>;
    expect(marker).toMatchObject({
      version: 2,
      authCopied: true,
      authFrom: legacyCliAuthFile,
      authTo: targetCliAuthFile,
      sourceId: 'workbuddy-cn',
      migratedAt: '2026-01-01T00:00:00.000Z',
    });

    const again = migrateLegacyWorkbuddyProfile({ hubDir, sourceId: 'workbuddy-cn', edition: 'cn', legacyHome });
    expect(again.migrated).toBe(false);
    expect(again.reason).toBe('already_migrated');
  });

  it('migrateLegacyWorkbuddyProfile keeps already_migrated when marker lacks authCopied but profile already has real auth', () => {
    const hubDir = makeTempDir();
    const legacyHome = makeTempDir('agy-wb-legacy-home-');
    const legacyCliAuthFile = path.join(
      legacyHome,
      'AppData',
      'Local',
      'CodeBuddyExtension',
      'Data',
      'Public',
      'auth',
      WORKBUDDY_CLI_AUTH_FILENAME,
    );
    writeFile(legacyCliAuthFile, JSON.stringify({ auth: { accessToken: 'legacy-token' } }));
    const profileDir = getWorkbuddyProfileDir(hubDir, 'workbuddy-cn');
    const existingAuth = JSON.stringify({ auth: { accessToken: 'existing-token' } });
    writeFile(getWorkbuddyProfileAuthPath(profileDir), existingAuth);
    const markerPath = path.join(profileDir, '.legacy-migration.json');
    const markerRaw = JSON.stringify({ migratedAt: '2026-01-01T00:00:00.000Z', sourceId: 'workbuddy-cn' });
    writeFile(markerPath, markerRaw);

    const res = migrateLegacyWorkbuddyProfile({ hubDir, sourceId: 'workbuddy-cn', edition: 'cn', legacyHome });
    expect(res.migrated).toBe(false);
    expect(res.reason).toBe('already_migrated');
    expect(fs.readFileSync(getWorkbuddyProfileAuthPath(profileDir), 'utf8')).toBe(existingAuth);
    expect(fs.readFileSync(markerPath, 'utf8')).toBe(markerRaw);
  });

  it('migrateLegacyWorkbuddyProfile copies legacy CLI auth when local_storage is absent and honors legacyAppDataLocal', () => {
    const hubDir = makeTempDir();
    const legacyHome = makeTempDir('agy-wb-legacy-home-');
    const legacyAuthRoot = path.join(legacyHome, 'AppData', 'Local');
    const legacyCliAuthFile = path.join(
      legacyAuthRoot,
      'CodeBuddyExtension',
      'Data',
      'Public',
      'auth',
      WORKBUDDY_CLI_AUTH_FILENAME,
    );
    const authJson = JSON.stringify({ auth: { accessToken: 'auth-only-token' } });
    writeFile(legacyCliAuthFile, authJson);

    const res = migrateLegacyWorkbuddyProfile({
      hubDir,
      sourceId: 'workbuddy-cn',
      edition: 'cn',
      legacyHome,
      legacyAppDataLocal: legacyAuthRoot,
    });
    expect(res.migrated).toBe(true);
    expect(res.reason).toBe('copied');
    expect(fs.readFileSync(getWorkbuddyProfileAuthPath(res.profileDir), 'utf8')).toBe(authJson);
    expect(profileHasWorkbuddyAuth(res.profileDir)).toBe(true);
    const marker = JSON.parse(fs.readFileSync(path.join(res.profileDir, '.legacy-migration.json'), 'utf8'));
    expect(marker).toMatchObject({ version: 2, authCopied: true });
  });

  it('migrateLegacyWorkbuddyProfile never reads process LOCALAPPDATA when legacyHome is provided', () => {
    const hubDir = makeTempDir();
    const legacyHome = makeTempDir('agy-wb-legacy-home-');
    const fakeAppData = makeTempDir('agy-wb-fake-appdata-');
    writeFile(
      path.join(
        fakeAppData,
        'CodeBuddyExtension',
        'Data',
        'Public',
        'auth',
        WORKBUDDY_CLI_AUTH_FILENAME,
      ),
      JSON.stringify({ auth: { accessToken: 'env-token' } }),
    );
    const prevLocalAppData = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = fakeAppData;
    try {
      const res = migrateLegacyWorkbuddyProfile({
        hubDir,
        sourceId: 'workbuddy-cn',
        edition: 'cn',
        legacyHome,
      });
      expect(res.migrated).toBe(false);
      expect(res.reason).toBe('legacy_missing');
      expect(fs.existsSync(getWorkbuddyProfileAuthPath(getWorkbuddyProfileDir(hubDir, 'workbuddy-cn')))).toBe(false);
    } finally {
      if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocalAppData;
    }
  });

  it('snapshotWorkbuddyProfileCache copies small cache/auth files (never moves) and tolerates missing dirs', () => {
    const hubDir = makeTempDir();
    const profileDir = getWorkbuddyProfileDir(hubDir, 'workbuddy-cn');
    ensureWorkbuddyProfileDirs(hubDir, 'workbuddy-cn');

    const authFile = path.join(profileDir, '.codebuddy', 'local_storage', 'auth.dat');
    const settingsFile = path.join(profileDir, '.codebuddy', 'settings.json');
    const bigFile = path.join(profileDir, '.codebuddy', 'big.json');
    const txtFile = path.join(profileDir, '.codebuddy', 'notes.txt');
    const roamingFile = path.join(profileDir, 'AppData', 'Roaming', 'WorkBuddy AI', 'cache.json');
    const roamingIgnore = path.join(profileDir, 'AppData', 'Roaming', 'WorkBuddy AI', 'ignore.log');
    const localFile = path.join(profileDir, 'AppData', 'Local', 'CodeBuddyExtension', 'state.json');

    writeFile(authFile, 'auth-data');
    writeFile(settingsFile, '{"a":1}');
    writeFile(bigFile, 'x'.repeat(2 * 1024 * 1024));
    writeFile(txtFile, 'skip-me');
    writeFile(roamingFile, '{"roaming":true}');
    writeFile(roamingIgnore, 'skip');
    writeFile(localFile, '{"local":true}');

    // Stale file in snapshot dir must be cleared on refresh.
    const staleSnapshotFile = path.join(hubDir, 'profiles', '_snapshots', 'workbuddy-cn', 'stale.json');
    writeFile(staleSnapshotFile, 'stale');

    const snapshotDir = snapshotWorkbuddyProfileCache(hubDir, 'workbuddy-cn');
    expect(snapshotDir).toBe(path.join(hubDir, 'profiles', '_snapshots', 'workbuddy-cn'));
    expect(fs.existsSync(staleSnapshotFile)).toBe(false);
    expect(fs.readFileSync(path.join(snapshotDir, '.codebuddy', 'local_storage', 'auth.dat'), 'utf8')).toBe('auth-data');
    expect(fs.readFileSync(path.join(snapshotDir, '.codebuddy', 'settings.json'), 'utf8')).toBe('{"a":1}');
    expect(fs.readFileSync(path.join(snapshotDir, 'AppData', 'Roaming', 'WorkBuddy AI', 'cache.json'), 'utf8')).toBe(
      '{"roaming":true}',
    );
    expect(
      fs.readFileSync(path.join(snapshotDir, 'AppData', 'Local', 'CodeBuddyExtension', 'state.json'), 'utf8'),
    ).toBe('{"local":true}');
    expect(fs.existsSync(path.join(snapshotDir, '.codebuddy', 'big.json'))).toBe(false);
    expect(fs.existsSync(path.join(snapshotDir, '.codebuddy', 'notes.txt'))).toBe(false);
    expect(fs.existsSync(path.join(snapshotDir, 'AppData', 'Roaming', 'WorkBuddy AI', 'ignore.log'))).toBe(false);
    // Source files are copied, never moved.
    expect(fs.existsSync(authFile)).toBe(true);
    expect(fs.existsSync(settingsFile)).toBe(true);

    // Missing profile dir is tolerated and returns the expected snapshot directory.
    const emptyHub = makeTempDir();
    const emptySnapshot = snapshotWorkbuddyProfileCache(emptyHub, 'workbuddy-intl');
    expect(emptySnapshot).toBe(path.join(emptyHub, 'profiles', '_snapshots', 'workbuddy-intl'));
    expect(fs.readdirSync(emptySnapshot)).toEqual([]);
  });

  it('detectWorkbuddyCredentialManagerConflict scans cmdkey output safely with caching', () => {
    let calls = 0;
    const output = [
      '    Target: LegacyGeneric:target=codebuddy_CN_token',
      '    Target: LegacyGeneric:target=WorkBuddy_shared',
      '    Target: Domain:target=workbuddy_dup',
      '    Target: Domain:target=WorkBuddy_DUP',
      '    Target: Domain:target=other',
    ].join('\r\n');
    const execFn = (file: string, args: readonly string[], options?: Record<string, unknown>) => {
      calls += 1;
      expect(file).toBe('cmdkey');
      expect(args).toEqual(['/list']);
      expect(options?.windowsHide).toBe(true);
      expect(typeof options?.timeout).toBe('number');
      return output;
    };

    let nowMs = 1_000_000;
    const first = detectWorkbuddyCredentialManagerConflict({
      execFileSync: execFn as never,
      cacheMs: 60_000,
      now: () => nowMs,
    });
    expect(first).toEqual({ risk: true, targets: 3 });
    expect(calls).toBe(1);

    // Cached within cacheMs.
    nowMs += 1_000;
    expect(
      detectWorkbuddyCredentialManagerConflict({ execFileSync: execFn as never, cacheMs: 60_000, now: () => nowMs }),
    ).toEqual({ risk: true, targets: 3 });
    expect(calls).toBe(1);

    // Expired cache re-runs.
    nowMs += 60_000;
    detectWorkbuddyCredentialManagerConflict({ execFileSync: execFn as never, cacheMs: 60_000, now: () => nowMs });
    expect(calls).toBe(2);

    // No matching targets -> risk false.
    const cleanExec = () => '    Target: Domain:target=some_other_target\r\n';
    expect(
      detectWorkbuddyCredentialManagerConflict({ execFileSync: cleanExec as never, cacheMs: 0 }),
    ).toEqual({ risk: false, targets: 0 });

    // Throwing exec is swallowed.
    const throwExec = () => {
      throw new Error('cmdkey unavailable');
    };
    expect(
      detectWorkbuddyCredentialManagerConflict({ execFileSync: throwExec as never, cacheMs: 0 }),
    ).toEqual({ risk: false, targets: 0 });
  });
});

describe('timezone helpers', () => {
  it('normalizeResetTimezone validates IANA/UTC and falls back', () => {
    expect(DEFAULT_RESET_TIMEZONE_CN).toBe('Asia/Shanghai');
    expect(DEFAULT_RESET_TIMEZONE_INTL).toBe('UTC');
    expect(normalizeResetTimezone('Asia/Shanghai')).toBe('Asia/Shanghai');
    expect(normalizeResetTimezone('America/New_York')).toBe('America/New_York');
    expect(normalizeResetTimezone('utc')).toBe('UTC');
    expect(normalizeResetTimezone('')).toBe('Asia/Shanghai');
    expect(normalizeResetTimezone(undefined)).toBe('Asia/Shanghai');
    expect(normalizeResetTimezone('Not/A_Zone')).toBe('Asia/Shanghai');
    expect(normalizeResetTimezone('Not/A_Zone', 'UTC')).toBe('UTC');
    expect(normalizeResetTimezone(null, 'UTC')).toBe('UTC');
  });

  it('getDateKeyInTimezone maps UTC 16:00 to the next day in Asia/Shanghai', () => {
    const instant = new Date('2026-01-01T16:00:00.000Z');
    expect(getDateKeyInTimezone(instant, 'Asia/Shanghai')).toBe('2026-01-02');
    expect(getDateKeyInTimezone(instant, 'UTC')).toBe('2026-01-01');
    expect(getDateKeyInTimezone(new Date('2026-01-01T15:59:59.000Z'), 'Asia/Shanghai')).toBe('2026-01-01');
    expect(getShanghaiDate(instant.getTime())).toBe('2026-01-02');
  });

  it('getTimezoneOffsetMs returns positive-east offsets including DST', () => {
    const winter = new Date('2026-01-15T12:00:00.000Z');
    const summer = new Date('2026-07-15T12:00:00.000Z');
    expect(getTimezoneOffsetMs(winter, 'Asia/Shanghai')).toBe(8 * 3600_000);
    expect(getTimezoneOffsetMs(winter, 'UTC')).toBe(0);
    expect(getTimezoneOffsetMs(winter, 'America/New_York')).toBe(-5 * 3600_000);
    expect(getTimezoneOffsetMs(summer, 'America/New_York')).toBe(-4 * 3600_000);
  });

  it('getNextMidnightInTimezone computes correct midnight for Shanghai, UTC, and DST transitions', () => {
    expect(getNextMidnightInTimezone(new Date('2026-01-01T10:00:00.000Z'), 'Asia/Shanghai').toISOString()).toBe(
      '2026-01-01T16:00:00.000Z',
    );
    expect(getNextMidnightInTimezone(new Date('2026-01-01T10:00:00.000Z'), 'UTC').toISOString()).toBe(
      '2026-01-02T00:00:00.000Z',
    );
    // Exactly at Shanghai midnight -> next local midnight.
    expect(getNextMidnightInTimezone(new Date('2026-01-01T16:00:00.000Z'), 'Asia/Shanghai').toISOString()).toBe(
      '2026-01-02T16:00:00.000Z',
    );
    // America/New_York spring forward (DST starts 2026-03-08 02:00 local).
    expect(getNextMidnightInTimezone(new Date('2026-03-07T17:00:00.000Z'), 'America/New_York').toISOString()).toBe(
      '2026-03-08T05:00:00.000Z',
    );
    expect(getNextMidnightInTimezone(new Date('2026-03-08T16:00:00.000Z'), 'America/New_York').toISOString()).toBe(
      '2026-03-09T04:00:00.000Z',
    );
    // America/New_York fall back (DST ends 2026-11-01 02:00 local).
    expect(getNextMidnightInTimezone(new Date('2026-10-31T16:00:00.000Z'), 'America/New_York').toISOString()).toBe(
      '2026-11-01T04:00:00.000Z',
    );
    expect(getNextMidnightInTimezone(new Date('2026-11-01T17:00:00.000Z'), 'America/New_York').toISOString()).toBe(
      '2026-11-02T05:00:00.000Z',
    );
  });

  it('formatHHmmInTimezone formats 24-hour HH:mm per timezone', () => {
    const instant = new Date('2026-01-01T16:05:00.000Z');
    expect(formatHHmmInTimezone(instant, 'Asia/Shanghai')).toBe('00:05');
    expect(formatHHmmInTimezone(instant, 'UTC')).toBe('16:05');
    expect(formatHHmmInTimezone(new Date('2026-01-01T04:07:00.000Z'), 'Asia/Shanghai')).toBe('12:07');
  });
});

describe('config — dual WorkBuddy sources & tier normalization', () => {
  it('ships workbuddy-cn before workbuddy-intl with isolated source metadata, driver, models', () => {
    const cfg = createDefaultProvidersConfig();
    const ids = cfg.providers.map((p) => p.id);
    expect(ids).toContain('workbuddy-cn');
    expect(ids).toContain('workbuddy-intl');
    expect(ids).not.toContain('workbuddy');
    expect(ids.indexOf('workbuddy-cn')).toBeLessThan(ids.indexOf('workbuddy-intl'));
    expect(ids.length).toBe(8);

    const cn = cfg.providers.find((p) => p.id === 'workbuddy-cn')!;
    expect(cn.label).toBe('WorkBuddy CN');
    expect(cn.driver).toBe('cli_subagent');
    expect(cn.quota_driver).toBe('oauth_credits');
    expect(cn.cli_command).toBe('workbuddy');
    expect(cn.workbuddySource).toBe('cn');
    expect(cn.resetTimezone).toBe('Asia/Shanghai');
    expect(cn.models.length).toBeGreaterThan(0);

    const intl = cfg.providers.find((p) => p.id === 'workbuddy-intl')!;
    expect(intl.label).toBe('WorkBuddy INTL');
    expect(intl.driver).toBe('cli_subagent');
    expect(intl.quota_driver).toBe('oauth_credits');
    expect(intl.cli_command).toBe('workbuddy');
    expect(intl.workbuddySource).toBe('intl');
    expect(intl.resetTimezone).toBe('UTC');
    expect(intl.models.map((m) => m.id)).toEqual(cn.models.map((m) => m.id));
  });

  it('default tier chains list workbuddy-cn before workbuddy-intl', () => {
    const tiers = createDefaultTiersConfig();
    const free = tiers.tiers.free_first.chain;
    const cheap = tiers.tiers.cheap_workhorse.chain;
    expect(free).toEqual([
      'workbuddy-cn:free',
      'workbuddy-intl:free',
      'ollama',
      'openrouter_free',
      'google_gemini',
      'deepseek',
    ]);
    expect(free).not.toContain('workbuddy:free');
    expect(cheap).toEqual([
      'workbuddy-cn:lowcost',
      'workbuddy-intl:lowcost',
      'deepseek',
      'zhipu',
      'dashscope',
      'minimax',
    ]);
    expect(cheap).not.toContain('workbuddy:lowcost');
  });

  it('migrates legacy workbuddy provider to workbuddy-cn + workbuddy-intl while preserving settings', () => {
    const dir = makeTempDir();
    const providersPath = path.join(dir, 'providers.json');
    const tiersPath = path.join(dir, 'tiers.json');
    writeFile(
      providersPath,
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: 'workbuddy',
            label: 'WorkBuddy',
            driver: 'cli_subagent',
            quota_driver: 'oauth_credits',
            cli_command: 'my-workbuddy',
            dynamic_models: true,
            models: [{ id: 'custom-wb', context_window: 12345 }],
          },
        ],
      }),
    );
    writeFile(
      tiersPath,
      JSON.stringify({
        version: 1,
        tiers: {
          free_first: {
            label: 'Free First',
            chain: ['openrouter_free', 'google_gemini', 'deepseek'],
            fallback_on: ['rate_limit'],
          },
          cheap_workhorse: {
            label: 'Workhorse',
            chain: ['deepseek', 'workbuddy:lowcost', 'zhipu'],
            fallback_on: ['rate_limit'],
          },
          workbuddy_cli: { label: 'WorkBuddy CLI', chain: ['workbuddy'], fallback_on: ['rate_limit'] },
        },
      }),
    );

    const loaded = loadHubConfigs(dir);
    const ids = loaded.providers.providers.map((p) => p.id);
    expect(ids).toContain('workbuddy-cn');
    expect(ids).toContain('workbuddy-intl');
    expect(ids).not.toContain('workbuddy');

    const cn = loaded.providers.providers.find((p) => p.id === 'workbuddy-cn')!;
    expect(cn.label).toBe('WorkBuddy CN');
    expect(cn.cli_command).toBe('my-workbuddy');
    expect(cn.dynamic_models).toBe(true);
    expect(cn.models.map((m) => m.id)).toEqual(['custom-wb']);
    expect(cn.workbuddySource).toBe('cn');
    expect(cn.resetTimezone).toBe('Asia/Shanghai');

    const intl = loaded.providers.providers.find((p) => p.id === 'workbuddy-intl')!;
    expect(intl.label).toBe('WorkBuddy INTL');
    expect(intl.workbuddySource).toBe('intl');
    expect(intl.resetTimezone).toBe('UTC');
    expect(intl.models.length).toBeGreaterThan(0);

    // Legacy default free_first chain migrates to the WorkBuddy-first ordering; workbuddy_cli tier is removed.
    const free = loaded.tiers.tiers.free_first.chain;
    expect(free).toEqual([
      'workbuddy-cn:free',
      'workbuddy-intl:free',
      'ollama',
      'openrouter_free',
      'google_gemini',
      'deepseek',
    ]);
    expect(loaded.tiers.tiers.workbuddy_cli).toBeUndefined();
    // Custom chain containing legacy sentinel is preserved untouched.
    expect(loaded.tiers.tiers.cheap_workhorse.chain).toEqual(['deepseek', 'workbuddy:lowcost', 'zhipu']);
  });

  it('preserves custom legacy provider label and per-source config metadata fields', () => {
    const dir = makeTempDir();
    const providersPath = path.join(dir, 'providers.json');
    writeFile(
      providersPath,
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: 'workbuddy',
            label: 'My Wrapper',
            driver: 'cli_subagent',
            quota_driver: 'oauth_credits',
            cli_command: 'workbuddy',
            models: [{ id: 'wb-m', context_window: 1000 }],
          },
          {
            id: 'workbuddy-intl',
            label: 'WorkBuddy INTL Custom',
            driver: 'cli_subagent',
            quota_driver: 'oauth_credits',
            cli_command: 'workbuddy-intl-bin',
            workbuddySource: 'intl',
            resetTimezone: 'America/New_York',
            profileDirName: 'custom-intl',
            models: [{ id: 'intl-m', context_window: 2000 }],
          },
        ],
      }),
    );
    const loaded = loadHubConfigs(dir);
    const cn = loaded.providers.providers.find((p) => p.id === 'workbuddy-cn')!;
    expect(cn.label).toBe('My Wrapper');
    const intl = loaded.providers.providers.find((p) => p.id === 'workbuddy-intl')!;
    expect(intl.label).toBe('WorkBuddy INTL Custom');
    expect(intl.workbuddySource).toBe('intl');
    expect(intl.resetTimezone).toBe('America/New_York');
    expect(intl.profileDirName).toBe('custom-intl');
    expect(intl.cli_command).toBe('workbuddy-intl-bin');

    const visible = getVisibleProviders(loaded.providers, { cliReady: true });
    const vCn = visible.find((p) => p.id === 'workbuddy-cn')!;
    const vIntl = visible.find((p) => p.id === 'workbuddy-intl')!;
    expect(vCn.workbuddySource).toBe('cn');
    expect(vCn.resetTimezone).toBe('Asia/Shanghai');
    expect(vIntl.workbuddySource).toBe('intl');
    expect(vIntl.resetTimezone).toBe('America/New_York');
    expect(vIntl.profileDirName).toBe('custom-intl');
  });

  it('invalid resetTimezone on a WorkBuddy source falls back to its edition default', () => {
    const dir = makeTempDir();
    writeFile(
      path.join(dir, 'providers.json'),
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: 'workbuddy-intl',
            label: 'WorkBuddy INTL',
            driver: 'cli_subagent',
            quota_driver: 'oauth_credits',
            cli_command: 'workbuddy',
            workbuddySource: 'intl',
            resetTimezone: 'Invalid/Timezone',
            models: [{ id: 'wb-m', context_window: 1000 }],
          },
        ],
      }),
    );
    const loaded = loadHubConfigs(dir);
    const intl = loaded.providers.providers.find((p) => p.id === 'workbuddy-intl')!;
    expect(intl.resetTimezone).toBe('UTC');
  });

  it('updateProviderConfigInFile maps legacy workbuddy alias to workbuddy-cn', () => {
    const dir = makeTempDir();
    ensureHubConfigFiles(dir);
    writeFile(
      path.join(dir, 'providers.json'),
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: 'workbuddy',
            label: 'WorkBuddy',
            driver: 'cli_subagent',
            quota_driver: 'oauth_credits',
            cli_command: 'workbuddy',
            models: [{ id: 'wb-m', context_window: 1000 }],
          },
        ],
      }),
    );
    const result = updateProviderConfigInFile(dir, 'workbuddy', { baseUrl: 'https://wb.example.invalid' });
    expect(result.provider.id).toBe('workbuddy-cn');
    expect(result.provider.base_url).toBe('https://wb.example.invalid');
    const ids = result.providers.providers.map((p) => p.id);
    expect(ids).toContain('workbuddy-cn');
    expect(ids).toContain('workbuddy-intl');
    expect(ids).not.toContain('workbuddy');
  });
});

describe('stateStore — dual WorkBuddy source state & snapshots', () => {
  function newStore(dataDir: string, options: Record<string, unknown> = {}) {
    return new HubStateStore({ dataDir, watch: false, ...options });
  }

  it('fresh state has CN + INTL sources, active CN, and legacy workbuddy mirrors CN', () => {
    const dir = makeTempDir();
    const store = newStore(dir);
    const state = store.getState();
    expect(state.workbuddySources).toBeDefined();
    const cn = state.workbuddySources!['workbuddy-cn'];
    const intl = state.workbuddySources!['workbuddy-intl'];
    expect(cn).toBeDefined();
    expect(intl).toBeDefined();
    expect(state.workbuddyActiveSource).toBe('workbuddy-cn');
    expect(state.workbuddy).toEqual(cn);
    expect(cn.edition).toBe('cn');
    expect(cn.resetTimezone).toBe('Asia/Shanghai');
    expect(intl.edition).toBe('intl');
    expect(intl.resetTimezone).toBe('UTC');
    expect(store.getWorkbuddyActiveSource()).toBe('workbuddy-cn');
    expect(store.getWorkbuddySourceState('workbuddy')).toEqual(cn);
    expect(store.getWorkbuddySourceState('workbuddy-intl')).toEqual(intl);

    // Legacy helper defaults unknown ids to CN/default and preserves source lookup.
    expect(getWorkbuddySourceState(state, 'wb-intl')).toEqual(intl);
    expect(getWorkbuddySourceState(state)).toEqual(cn);
  });

  it('migrates persisted legacy state.workbuddy into CN while preserving overrides and seeding INTL defaults', () => {
    const dir = makeTempDir();
    const hubDir = path.join(dir, 'hub');
    writeFile(
      path.join(hubDir, 'hub-state.json'),
      JSON.stringify({
        version: 1,
        workbuddy: {
          enabled: true,
          edition: 'cn',
          loggedIn: true,
          selectedModel: 'legacy-model',
          allowAutoModelSwitch: false,
          autoSwitchScope: 'overwrite_default',
          allowedAutoModels: ['legacy-model', 'wb-fast'],
          maxTurns: 7,
          creditFuseLimit: 42,
          officialCredits: 123.45,
          activeTaskSpentCredits: 3,
          expiringSoon: [{ amount: 10, daysLeft: 2 }],
          quotaSource: 'oauth',
          lastSyncAt: '2026-01-01T00:00:00.000Z',
          resetTimezone: 'Asia/Tokyo',
          freeQuota: { remainingPercent: 55, source: 'local_cache' },
          credentialHealth: {
            status: 'healthy',
            cliInstalled: true,
            consecutiveFailures: 0,
          },
        },
        workbuddySources: {
          'workbuddy-intl': {
            enabled: true,
            selectedModel: 'intl-model',
            allowAutoModelSwitch: true,
            autoSwitchScope: 'per_task',
            allowedAutoModels: ['intl-model'],
            maxTurns: 4,
            creditFuseLimit: 9,
            officialCredits: 7,
            activeTaskSpentCredits: 1,
            expiringSoon: [],
            quotaSource: 'oauth',
            lastSyncAt: null,
            resetTimezone: 'America/New_York',
          },
        },
        workbuddyActiveSource: 'intl',
      }),
    );

    const store = newStore(dir);
    const state = store.getState();
    const cn = state.workbuddySources!['workbuddy-cn'];
    const intl = state.workbuddySources!['workbuddy-intl'];
    expect(state.workbuddy).toEqual(cn);
    expect(cn.enabled).toBe(true);
    expect(cn.loggedIn).toBe(true);
    expect(cn.selectedModel).toBe('legacy-model');
    expect(cn.allowAutoModelSwitch).toBe(false);
    expect(cn.autoSwitchScope).toBe('overwrite_default');
    expect(cn.allowedAutoModels).toEqual(['legacy-model', 'wb-fast']);
    expect(cn.maxTurns).toBe(7);
    expect(cn.creditFuseLimit).toBe(42);
    expect(cn.officialCredits).toBe(123.45);
    expect(cn.activeTaskSpentCredits).toBe(3);
    expect(cn.resetTimezone).toBe('Asia/Tokyo');
    expect(cn.freeQuota).toEqual({ remainingPercent: 55, source: 'local_cache' });
    expect(cn.credentialHealth?.status).toBe('healthy');

    expect(intl.enabled).toBe(true);
    expect(intl.edition).toBe('intl');
    expect(intl.selectedModel).toBe('intl-model');
    expect(intl.maxTurns).toBe(4);
    expect(intl.officialCredits).toBe(7);
    expect(intl.resetTimezone).toBe('America/New_York');
    expect(state.workbuddyActiveSource).toBe('workbuddy-intl');
  });

  it('defaults CN/INTL enabled true and re-enables legacy logged-in CN once while preserving disabledProviders', () => {
    const dir = makeTempDir();
    const fresh = newStore(dir);
    expect(fresh.getState().workbuddySources!['workbuddy-cn'].enabled).toBe(true);
    expect(fresh.getState().workbuddySources!['workbuddy-intl'].enabled).toBe(true);

    const dir2 = makeTempDir();
    const hubDir = path.join(dir2, 'hub');
    writeFile(
      path.join(hubDir, 'hub-state.json'),
      JSON.stringify({
        version: 1,
        workbuddy: { enabled: false, edition: 'cn', loggedIn: true, selectedModel: 'legacy-m' },
        disabledProviders: ['workbuddy-intl'],
      }),
    );
    const store = newStore(dir2);
    const state = store.getState();
    expect(state.workbuddySources!['workbuddy-cn'].enabled).toBe(true);
    expect(state.workbuddy.enabled).toBe(true);
    expect(state.disabledProviders).toEqual(['workbuddy-intl']);

    // After migration, an explicit per-source disable stays disabled across reloads.
    store.setWorkbuddyConfig({ enabled: false }, 'workbuddy-cn');
    const reloaded = newStore(dir2);
    expect(reloaded.getState().workbuddySources!['workbuddy-cn'].enabled).toBe(false);

    // Logging in defaults a disabled source back to enabled unless explicitly disabled in the same patch.
    const dir3 = makeTempDir();
    const s3 = newStore(dir3);
    s3.setWorkbuddyConfig({ enabled: false }, 'workbuddy-intl');
    expect(s3.getWorkbuddySourceState('workbuddy-intl').enabled).toBe(false);
    s3.setWorkbuddyConfig({ loggedIn: true }, 'workbuddy-intl');
    expect(s3.getWorkbuddySourceState('workbuddy-intl').enabled).toBe(true);
    s3.setWorkbuddyConfig({ loggedIn: true, enabled: false }, 'workbuddy-intl');
    expect(s3.getWorkbuddySourceState('workbuddy-intl').enabled).toBe(false);
  });

  it('setWorkbuddyConfig isolates per-source updates, mirrors CN, and sets active source', () => {
    const dir = makeTempDir();
    const store = newStore(dir);

    const s1 = store.setWorkbuddyConfig({ selectedModel: 'intl-x', maxTurns: 9 }, 'workbuddy-intl');
    expect(s1.workbuddySources!['workbuddy-intl'].selectedModel).toBe('intl-x');
    expect(s1.workbuddySources!['workbuddy-intl'].maxTurns).toBe(9);
    expect(s1.workbuddy.selectedModel).not.toBe('intl-x');
    expect(s1.workbuddySources!['workbuddy-cn'].selectedModel).toBe(s1.workbuddy.selectedModel);

    // Legacy alias target updates CN and mirrors into state.workbuddy.
    const s2 = store.setWorkbuddyConfig({ selectedModel: 'cn-y' }, 'workbuddy');
    expect(s2.workbuddy.selectedModel).toBe('cn-y');
    expect(s2.workbuddySources!['workbuddy-cn'].selectedModel).toBe('cn-y');
    expect(s2.workbuddySources!['workbuddy-intl'].selectedModel).toBe('intl-x');

    // Options object with setActive switches active source without touching other source.
    const s3 = store.setWorkbuddyConfig(
      { selectedModel: 'intl-z', resetTimezone: 'Not/A_Zone' },
      { sourceId: 'workbuddy-intl', setActive: true },
    );
    expect(s3.workbuddySources!['workbuddy-intl'].selectedModel).toBe('intl-z');
    expect(s3.workbuddySources!['workbuddy-intl'].resetTimezone).toBe('UTC');
    expect(s3.workbuddy.selectedModel).toBe('cn-y');
    expect(s3.workbuddyActiveSource).toBe('workbuddy-intl');

    // Explicit patch.sourceId runs against that source and activates it by default.
    const s4 = store.setWorkbuddyConfig({ sourceId: 'cn', maxTurns: 11 } as never);
    expect(s4.workbuddySources!['workbuddy-cn'].maxTurns).toBe(11);
    expect(s4.workbuddySources!['workbuddy-intl'].maxTurns).toBe(9);
    expect(s4.workbuddyActiveSource).toBe('workbuddy-cn');

    const s5 = store.setWorkbuddyActiveSource('wb-intl');
    expect(s5.workbuddyActiveSource).toBe('workbuddy-intl');
    expect(store.getWorkbuddyActiveSource()).toBe('workbuddy-intl');
  });

  it('getPublicSnapshot exposes per-source WorkBuddy snapshots with sanitized config', () => {
    const dir = makeTempDir();
    const hubDir = path.join(dir, 'hub');
    fs.mkdirSync(hubDir, { recursive: true });
    writeFile(
      path.join(hubDir, 'providers.json'),
      JSON.stringify({
        version: 1,
        providers: [
          {
            id: 'workbuddy-cn',
            label: 'WorkBuddy CN',
            driver: 'cli_subagent',
            quota_driver: 'oauth_credits',
            cli_command: 'workbuddy',
            workbuddySource: 'cn',
            resetTimezone: 'Asia/Shanghai',
            apiKey: 'placeholder-key',
            apiKeyEnc: 'dpapi:placeholder',
            api_key_ref: 'inline:also-placeholder',
            models: [{ id: 'wb-cn-m', context_window: 1000 }],
          },
          {
            id: 'workbuddy-intl',
            label: 'WorkBuddy INTL',
            driver: 'cli_subagent',
            quota_driver: 'oauth_credits',
            cli_command: 'workbuddy',
            workbuddySource: 'intl',
            resetTimezone: 'UTC',
            api_key_ref: 'env:WB_INTL_KEY',
            models: [{ id: 'wb-intl-m', context_window: 1000 }],
          },
        ],
      }),
    );
    const store = newStore(dir);
    store.setWorkbuddyConfig({ loggedIn: true, selectedModel: 'cn-m', freeQuota: { remainingPercent: 80, source: 'cli' } }, 'workbuddy-cn');
    store.setWorkbuddyConfig({ loggedIn: false, selectedModel: 'intl-m' }, 'workbuddy-intl');

    const snap = store.getPublicSnapshot();
    expect(snap.workbuddyActiveSource).toBe('workbuddy-cn');
    expect(snap.workbuddySources).toBeDefined();
    const cnSnap = snap.workbuddySources!['workbuddy-cn'];
    const intlSnap = snap.workbuddySources!['workbuddy-intl'];

    expect(cnSnap.providerId).toBe('workbuddy-cn');
    expect(cnSnap.label).toBe('WorkBuddy CN');
    expect(cnSnap.edition).toBe('cn');
    expect(cnSnap.loggedIn).toBe(true);
    expect(cnSnap.profileDir).toBe(path.join(hubDir, 'profiles', 'wb-cn'));
    expect(cnSnap.profileIsolated).toBe(true);
    expect(cnSnap.resetTimezone).toBe('Asia/Shanghai');
    expect(cnSnap.selectedModel).toBe('cn-m');
    expect(cnSnap.freeQuota).toEqual({ remainingPercent: 80, source: 'cli' });
    const cnConfig = cnSnap.config as Record<string, unknown>;
    expect(cnConfig).toBeDefined();
    expect(cnConfig.apiKey).toBeUndefined();
    expect(cnConfig.apiKeyEnc).toBeUndefined();
    expect(cnConfig.api_key_ref).toBeUndefined();
    expect(cnConfig.workbuddySource).toBe('cn');

    expect(intlSnap.providerId).toBe('workbuddy-intl');
    expect(intlSnap.label).toBe('WorkBuddy INTL');
    expect(intlSnap.edition).toBe('intl');
    expect(intlSnap.loggedIn).toBe(false);
    expect(intlSnap.profileDir).toBe(path.join(hubDir, 'profiles', 'wb-intl'));
    expect(intlSnap.resetTimezone).toBe('UTC');
    expect(intlSnap.selectedModel).toBe('intl-m');
    const intlConfig = intlSnap.config as Record<string, unknown>;
    expect(intlConfig.api_key_ref).toBe('env:WB_INTL_KEY');

    // Config file itself was not mutated by sanitization.
    const persisted = JSON.parse(fs.readFileSync(path.join(hubDir, 'providers.json'), 'utf8')) as {
      providers: Array<Record<string, unknown>>;
    };
    const persistedCn = persisted.providers.find((p) => p.id === 'workbuddy-cn')!;
    expect(persistedCn.api_key_ref).toBe('inline:also-placeholder');
  });

  it('copies legacy workbuddy-*.json state files to workbuddy-cn-* on store construction', () => {
    const dir = makeTempDir();
    const hubDir = path.join(dir, 'hub');
    writeFile(path.join(hubDir, 'workbuddy-credits.json'), '{"legacy":"credits"}');
    writeFile(path.join(hubDir, 'workbuddy-state.json'), '{"legacy":"state"}');
    writeFile(path.join(hubDir, 'workbuddy-models.json'), '{"legacy":"models"}');
    writeFile(path.join(hubDir, 'workbuddy-cn-state.json'), '{"cn":"existing"}');

    newStore(dir);
    expect(fs.readFileSync(path.join(hubDir, 'workbuddy-cn-credits.json'), 'utf8')).toBe('{"legacy":"credits"}');
    expect(fs.readFileSync(path.join(hubDir, 'workbuddy-cn-models.json'), 'utf8')).toBe('{"legacy":"models"}');
    // Existing CN file is not overwritten.
    expect(fs.readFileSync(path.join(hubDir, 'workbuddy-cn-state.json'), 'utf8')).toBe('{"cn":"existing"}');
    // Legacy files remain (copy, not move).
    expect(fs.existsSync(path.join(hubDir, 'workbuddy-credits.json'))).toBe(true);
    expect(fs.existsSync(path.join(hubDir, 'workbuddy-state.json'))).toBe(true);

    // Standalone path helper + migration helper behave the same way.
    expect(workbuddySourceJsonPath('H', 'workbuddy-intl', 'state')).toBe(path.join('H', 'workbuddy-intl-state.json'));
    expect(workbuddySourceJsonPath('H', 'workbuddy', 'credits')).toBe(path.join('H', 'workbuddy-cn-credits.json'));
    const hub2 = makeTempDir();
    writeFile(path.join(hub2, 'workbuddy-credits.json'), '{"x":1}');
    const migrated = migrateLegacyWorkbuddyStateFiles(hub2);
    expect(migrated).toEqual([path.join(hub2, 'workbuddy-cn-credits.json')]);
    expect(migrateLegacyWorkbuddyStateFiles(hub2)).toEqual([]);
  });

  it('isProviderDisabled resolves legacy aliases to workbuddy-cn without affecting workbuddy-intl', () => {
    const dir = makeTempDir();
    const store = newStore(dir);
    const state: HubState = { ...store.getState(), disabledProviders: ['workbuddy'] };
    expect(isProviderDisabled(state, 'workbuddy-cn')).toBe(true);
    expect(isProviderDisabled(state, 'workbuddy')).toBe(true);
    expect(isProviderDisabled(state, 'workbuddy_cli')).toBe(true);
    expect(isProviderDisabled(state, 'workbuddy-intl')).toBe(false);

    const state2: HubState = { ...store.getState(), disabledProviders: ['workbuddy-intl'] };
    expect(isProviderDisabled(state2, 'workbuddy-intl')).toBe(true);
    expect(isProviderDisabled(state2, 'workbuddy-cn')).toBe(false);
  });
});

describe('hud/types — WorkBuddy dual source helper ids', () => {
  it('includes workbuddy-cn and workbuddy-intl in dock/login/icon helpers', () => {
    expect((PRESET_DOCK_PROVIDER_IDS as readonly string[]).includes('workbuddy-cn')).toBe(true);
    expect((PRESET_DOCK_PROVIDER_IDS as readonly string[]).includes('workbuddy-intl')).toBe(true);
    expect(PROVIDER_LOGIN_IDS.has('workbuddy-cn')).toBe(true);
    expect(PROVIDER_LOGIN_IDS.has('workbuddy-intl')).toBe(true);
    expect(PROVIDER_LOGIN_IDS.has('workbuddy')).toBe(true);
    for (const id of ['workbuddy-cn', 'workbuddy-intl']) {
      expect(providerIcon(id)).toBe(providerIcon('workbuddy'));
      expect(providerShortLabel(id)).toBe('WB');
      expect(providerMonogram(id)).toBe('WB');
      expect(providerAccentColor(id)).toBe(providerAccentColor('workbuddy'));
    }
  });
});
