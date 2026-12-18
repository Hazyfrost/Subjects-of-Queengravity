/**
 * Balance-API quota driver (Contract v1 §2, §3).
 * DeepSeek: reuse the in-process monitor (getDeepseekStats / refreshDeepseekBalance)
 * and fall back to a direct GET /user/balance. OpenRouter: GET /api/v1/credits and
 * /api/v1/key. Keys are never logged or serialized.
 */
import * as https from 'node:https';
import * as http from 'node:http';
import type { ProviderConfig, ProviderQuotaSnapshot } from '../types';
import { getDeepseekStats, refreshDeepseekBalance } from '../../proxy/deepseekMonitor';

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; timeoutMs: number }) => Promise<{ status: number; body: string }>;

const TIMEOUT_MS = 10_000;

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function num(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

/** Default fetch over Node stdlib; never echoes the key in errors. */
export const nodeFetch: FetchLike = (url, init) =>
  new Promise((resolve, reject) => {
    const target = new URL(url);
    const lib = target.protocol === 'https:' ? https : http;
    const request = lib.request(
      target,
      { method: init.method, headers: init.headers, timeout: init.timeoutMs },
      (response) => {
        let data = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => {
          data += chunk;
          if (data.length > 256 * 1024) request.destroy();
        });
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body: data }));
      },
    );
    request.on('timeout', () => request.destroy(new Error('quota request timeout')));
    request.on('error', (error) => reject(new Error(`quota request failed: ${(error as Error).message}`)));
    request.end();
  });

function snapshot(providerId: string, driver: string, patch: Partial<ProviderQuotaSnapshot>): ProviderQuotaSnapshot {
  return {
    providerId,
    driver,
    status: 'ok',
    source: driver,
    updatedAt: new Date().toISOString(),
    ...patch,
  };
}

// ───────────────────────────── DeepSeek ─────────────────────────────

async function deepseekDirect(apiKey: string, fetchImpl: FetchLike): Promise<ProviderQuotaSnapshot> {
  const response = await fetchImpl('https://api.deepseek.com/user/balance', {
    method: 'GET',
    headers: { Accept: 'application/json', Authorization: `Bearer ${apiKey}` },
    timeoutMs: TIMEOUT_MS,
  });
  if (response.status !== 200) return snapshot('deepseek', 'balance_api', { status: 'warn', source: 'balance_api' });
  const root = asObject(JSON.parse(response.body));
  const infos = Array.isArray(root.balance_infos) ? root.balance_infos : [];
  const primary = asObject(infos[0]);
  const balance = num(primary.total_balance);
  return snapshot('deepseek', 'balance_api', {
    status: root.is_available === true ? 'ok' : 'warn',
    source: 'balance_api',
    ...(balance !== undefined ? { balance } : {}),
    ...(typeof primary.currency === 'string' ? { currency: primary.currency } : {}),
  });
}

export async function refreshDeepseekQuota(
  provider: ProviderConfig,
  apiKey: string | undefined,
  fetchImpl: FetchLike = nodeFetch,
): Promise<ProviderQuotaSnapshot> {
  // Prefer the in-process monitor so HUD and hub agree on the same balance.
  try {
    const stats = getDeepseekStats();
    if (stats.configured) {
      await refreshDeepseekBalance({ force: true });
      const summary = getDeepseekStats().balance;
      if (summary) {
        const balance = num(summary.totalBalance);
        return snapshot(provider.id, 'balance_api', {
          status: summary.isAvailable ? 'ok' : 'warn',
          source: 'deepseek_monitor',
          ...(balance !== undefined ? { balance } : {}),
          ...(summary.currency ? { currency: summary.currency } : {}),
        });
      }
    }
  } catch {
    /* fall through to direct call */
  }
  if (!apiKey) return snapshot(provider.id, 'balance_api', { status: 'unconfigured', source: 'balance_api' });
  try {
    return await deepseekDirect(apiKey, fetchImpl);
  } catch {
    return snapshot(provider.id, 'balance_api', { status: 'warn', source: 'balance_api' });
  }
}

// ───────────────────────────── OpenRouter ─────────────────────────────

export async function refreshOpenRouterQuota(
  provider: ProviderConfig,
  apiKey: string | undefined,
  fetchImpl: FetchLike = nodeFetch,
): Promise<ProviderQuotaSnapshot> {
  if (!apiKey) return snapshot(provider.id, 'rate_limit', { status: 'unconfigured', source: 'openrouter' });
  const headers = { Accept: 'application/json', Authorization: `Bearer ${apiKey}` };
  let balance: number | undefined;
  let currency = 'USD';
  try {
    const credits = await fetchImpl('https://openrouter.ai/api/v1/credits', {
      method: 'GET',
      headers,
      timeoutMs: TIMEOUT_MS,
    });
    if (credits.status === 200) {
      const data = asObject(asObject(JSON.parse(credits.body)).data);
      const total = num(data.total_credits);
      const used = num(data.total_usage);
      if (total !== undefined) balance = Math.max(0, total - (used ?? 0));
    }
  } catch {
    /* key endpoint below may still succeed */
  }
  try {
    const key = await fetchImpl('https://openrouter.ai/api/v1/key', { method: 'GET', headers, timeoutMs: TIMEOUT_MS });
    if (key.status === 200) {
      const data = asObject(asObject(JSON.parse(key.body)).data);
      const remaining = num(data.limit_remaining);
      if (remaining !== undefined) balance = remaining;
      if (typeof data.currency === 'string') currency = data.currency;
    }
  } catch {
    /* keep whatever credits gave us */
  }
  return snapshot(provider.id, 'rate_limit', {
    status: balance === undefined ? 'warn' : 'ok',
    source: 'openrouter',
    ...(balance !== undefined ? { balance } : {}),
    currency,
  });
}

export async function refreshBalanceApiQuota(
  provider: ProviderConfig,
  apiKey: string | undefined,
  fetchImpl: FetchLike = nodeFetch,
): Promise<ProviderQuotaSnapshot> {
  if (provider.id === 'deepseek') return refreshDeepseekQuota(provider, apiKey, fetchImpl);
  if (provider.id === 'openrouter_free') return refreshOpenRouterQuota(provider, apiKey, fetchImpl);
  // Generic balance providers: no public balance endpoint, report configured state.
  return snapshot(provider.id, 'balance_api', {
    status: apiKey ? 'ok' : 'unconfigured',
    source: 'balance_api',
  });
}
