import type { ProviderConfig, ProviderQuotaSnapshot } from '../types';
export type FetchLike = (url: string, init: {
    method: string;
    headers: Record<string, string>;
    timeoutMs: number;
}) => Promise<{
    status: number;
    body: string;
}>;
/** Default fetch over Node stdlib; never echoes the key in errors. */
export declare const nodeFetch: FetchLike;
export declare function refreshDeepseekQuota(provider: ProviderConfig, apiKey: string | undefined, fetchImpl?: FetchLike): Promise<ProviderQuotaSnapshot>;
export declare function refreshOpenRouterQuota(provider: ProviderConfig, apiKey: string | undefined, fetchImpl?: FetchLike): Promise<ProviderQuotaSnapshot>;
export declare function refreshBalanceApiQuota(provider: ProviderConfig, apiKey: string | undefined, fetchImpl?: FetchLike): Promise<ProviderQuotaSnapshot>;
//# sourceMappingURL=balanceApi.d.ts.map