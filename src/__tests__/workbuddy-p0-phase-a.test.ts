/**
 * WorkBuddy P0 Phase A fixtures (Contract P0 v1 §R6 — R1/R2 subset).
 *
 * Locks env separation (INTL deletes both internet env vars, CN internal),
 * edition->env / ACP method mapping, strict main-file-only local auth, and
 * CLI auth/account-restriction error classification.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  WORKBUDDY_CLI_AUTH_FILENAME,
  buildWorkbuddyProfileEnv,
  getWorkbuddyProfileAuthDir,
  getWorkbuddyProfileAuthPath,
  inspectWorkbuddyLocalAuth,
  profileHasWorkbuddyAuth,
} from '../hub/workbuddyProfiles';
import {
  CliSubagentError,
  WORKBUDDY_EDITION_TO_ENV,
  classifyCliError,
} from '../hub/drivers/cliSubagent';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'agy-wb-p0a-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function makeProfileDir(): string {
  return path.join(makeTempDir(), 'profiles', 'wb-cn');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore cleanup errors */
    }
  }
});

describe('WorkBuddy P0 R1 — env separation + edition mapping', () => {
  it('buildWorkbuddyProfileEnv: CN sets both internet env vars to internal', () => {
    const profileDir = makeProfileDir();
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      CODEBUDDY_INTERNET_ENVIRONMENT: 'external',
      CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: 'external',
    };
    const cnEnv = buildWorkbuddyProfileEnv(profileDir, 'cn', baseEnv);
    expect(cnEnv.CODEBUDDY_INTERNET_ENVIRONMENT).toBe('internal');
    expect(cnEnv.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBe('internal');
    expect(baseEnv.CODEBUDDY_INTERNET_ENVIRONMENT).toBe('external');
    expect(baseEnv.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBe('external');
  });

  it('buildWorkbuddyProfileEnv: INTL deletes both internet env vars even when baseEnv has them', () => {
    const profileDir = makeProfileDir();
    const baseEnv: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      CODEBUDDY_INTERNET_ENVIRONMENT: 'internal',
      CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: 'internal',
    };
    const intlEnv = buildWorkbuddyProfileEnv(profileDir, 'intl', baseEnv);
    expect(intlEnv.CODEBUDDY_INTERNET_ENVIRONMENT).toBeUndefined();
    expect(intlEnv.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBeUndefined();
    expect('CODEBUDDY_INTERNET_ENVIRONMENT' in intlEnv).toBe(false);
    expect('CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT' in intlEnv).toBe(false);
    expect(intlEnv.PATH).toBe('/usr/bin');
    expect(intlEnv.USERPROFILE).toBe(profileDir);
    // baseEnv is not mutated.
    expect(baseEnv.CODEBUDDY_INTERNET_ENVIRONMENT).toBe('internal');
    expect(baseEnv.CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT).toBe('internal');
  });

  it('WORKBUDDY_EDITION_TO_ENV maps intl=external and cn=internal (ACP authenticate methodId)', () => {
    expect(WORKBUDDY_EDITION_TO_ENV.intl).toBe('external');
    expect(WORKBUDDY_EDITION_TO_ENV.cn).toBe('internal');
  });
});

describe('WorkBuddy P0 R1 — strict main-file-only local auth', () => {
  it('rotated-only *.info files never count', () => {
    const profileDir = makeProfileDir();
    const authDir = getWorkbuddyProfileAuthDir(profileDir);
    writeFile(
      path.join(authDir, 'Tencent-Cloud.coding-copilot.backup.info'),
      JSON.stringify({ auth: { accessToken: 'rotated-token' } }),
    );
    expect(fs.existsSync(getWorkbuddyProfileAuthPath(profileDir))).toBe(false);
    expect(profileHasWorkbuddyAuth(profileDir)).toBe(false);
    expect(inspectWorkbuddyLocalAuth(profileDir)).toEqual({ valid: false, reason: 'missing' });
  });

  it('local_storage-only credentials never count', () => {
    const profileDir = makeProfileDir();
    writeFile(
      path.join(profileDir, '.codebuddy', 'local_storage', 'leveldb', 'token.json'),
      JSON.stringify({ accessToken: 'local-storage-token', expiresAt: Date.now() + 86_400_000 }),
    );
    expect(profileHasWorkbuddyAuth(profileDir)).toBe(false);
  });

  it('newer *.logout-origin.json invalidates auth; older marker does not', () => {
    const profileDir = makeProfileDir();
    const mainPath = getWorkbuddyProfileAuthPath(profileDir);
    writeFile(
      mainPath,
      JSON.stringify({
        auth: { accessToken: 'main-token', expiresAt: Date.now() + 86_400_000 },
      }),
    );
    expect(profileHasWorkbuddyAuth(profileDir)).toBe(true);

    const markerPath = path.join(path.dirname(mainPath), 'default.logout-origin.json');
    writeFile(markerPath, '{}');
    const baseSec = Math.floor(Date.now() / 1000);

    fs.utimesSync(mainPath, baseSec, baseSec);
    fs.utimesSync(markerPath, baseSec + 10, baseSec + 10);
    expect(profileHasWorkbuddyAuth(profileDir)).toBe(false);
    expect(inspectWorkbuddyLocalAuth(profileDir)).toEqual({ valid: false, reason: 'logout_marker' });

    fs.utimesSync(markerPath, baseSec - 10, baseSec - 10);
    expect(profileHasWorkbuddyAuth(profileDir)).toBe(true);
  });

  it('expired auth.expiresAt is rejected', () => {
    const profileDir = makeProfileDir();
    writeFile(
      getWorkbuddyProfileAuthPath(profileDir),
      JSON.stringify({
        auth: { accessToken: 'expired-token', expiresAt: Date.now() - 60_000 },
      }),
    );
    expect(profileHasWorkbuddyAuth(profileDir)).toBe(false);
    expect(inspectWorkbuddyLocalAuth(profileDir)).toEqual({ valid: false, reason: 'expired' });
  });

  it('valid main .info with future expiry counts', () => {
    const profileDir = makeProfileDir();
    writeFile(
      getWorkbuddyProfileAuthPath(profileDir),
      JSON.stringify({
        auth: {
          accessToken: 'valid-token',
          refreshToken: 'valid-refresh',
          expiresAt: Date.now() + 24 * 60 * 60 * 1000,
        },
      }),
    );
    expect(path.basename(getWorkbuddyProfileAuthPath(profileDir))).toBe(WORKBUDDY_CLI_AUTH_FILENAME);
    expect(profileHasWorkbuddyAuth(profileDir)).toBe(true);
    expect(inspectWorkbuddyLocalAuth(profileDir)).toEqual({ valid: true, reason: 'ok' });
  });
});

describe('WorkBuddy P0 R2 — CLI error classification', () => {
  it('maps "Authentication required. Please use /login" to auth_expired', () => {
    expect(classifyCliError(1, 'Authentication required. Please use /login command')).toBe(
      'auth_expired',
    );
  });

  it('maps "not logged in" to auth_expired', () => {
    expect(classifyCliError(1, 'Error: not logged in')).toBe('auth_expired');
  });

  it('maps 11140 in text or structured frame code to account_restricted', () => {
    expect(classifyCliError(1, 'API error code 11140: account restricted')).toBe(
      'account_restricted',
    );
    expect(
      classifyCliError(1, '', { kind: 'cli_error', code: 11140, message: 'restricted' }),
    ).toBe('account_restricted');
    expect(classifyCliError(1, 'error 11140')).not.toBe('auth_expired');
  });

  it('CliSubagentError accepts ACCOUNT_RESTRICTED code', () => {
    const err = new CliSubagentError('ACCOUNT_RESTRICTED', 'account restricted');
    expect(err.code).toBe('ACCOUNT_RESTRICTED');
  });

  it('benign copilot.tencent.com session-domain warning alone is NOT auth_expired', () => {
    const warning =
      'endpoint https://copilot.tencent.com mismatches session domain www.codebuddy.cn; pin refresh to https://www.codebuddy.cn';
    const category = classifyCliError(1, `Warning: ${warning}`);
    expect(category).not.toBe('auth_expired');
    expect(category).toBe('cli_error');

    // Genuine auth error on another line still classifies as auth_expired.
    expect(classifyCliError(1, `Warning: ${warning}\nAuthentication required`)).toBe(
      'auth_expired',
    );
  });
});
