// Real deployment freshness check: compares the installed app.asar's
// patched preload files against the project build by SHA256.
// Prints "MATCH" or "MISMATCH" plus hashes. Exit 0 either way;
// exit 2 on unexpected errors. Temporary helper for one-shot deploys.
// Note: extractFile fails on this asar's doubled-backslash entry names,
// so we use extractAll and read the extracted files.
import * as asar from '@electron/asar';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { REQUIRED_BUILD_FILES } from './deploy.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ASAR =
  process.env.AGY_APP_ASAR ||
  path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    'Programs',
    'antigravity',
    'resources',
    'app.asar',
  );
const PROJECT_DIST = process.env.AGY_PROJECT_DIST || path.resolve(__dirname, '..', 'dist');
const REL_PREFIX = ['dist', 'modelPatch'];

const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const startCwd = process.cwd();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-chk-'));
let exitCode = 0;
try {
  asar.extractAll(APP_ASAR, tmp);
  const mismatched = [];
  let checked = 0;
  let installedPreloadSha = '';
  let builtPreloadSha = '';
  for (const file of REQUIRED_BUILD_FILES) {
    checked += 1;
    const installedPath = path.join(tmp, ...REL_PREFIX, file);
    const builtPath = path.join(PROJECT_DIST, file);
    let installedSha = '';
    let builtSha = '';
    try {
      installedSha = sha(fs.readFileSync(installedPath));
    } catch {
      installedSha = '';
    }
    try {
      builtSha = sha(fs.readFileSync(builtPath));
    } catch {
      builtSha = '';
    }
    if (file === 'deepseekHudPreload.js') {
      installedPreloadSha = installedSha;
      builtPreloadSha = builtSha;
    }
    if (!installedSha || !builtSha || installedSha !== builtSha) mismatched.push(file);
  }
  console.log(mismatched.length === 0 ? 'MATCH' : 'MISMATCH');
  console.log(`checked=${checked} mismatched=${mismatched.length}`);
  console.log(`installed=${installedPreloadSha}`);
  console.log(`built    =${builtPreloadSha}`);
  for (const file of mismatched) console.log(`mismatched_file=${file}`);
} catch (e) {
  console.log(`ERROR ${e.message}`);
  exitCode = 2;
} finally {
  try {
    process.chdir(startCwd);
  } catch {
    /* ignore */
  }
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}
process.exitCode = exitCode;

