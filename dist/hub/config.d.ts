import type { ProviderConfig, ProvidersConfigFile, TiersConfigFile, VisibleProviderSummary } from './types';
import { type ContextCompactionConfig } from './contextCompactor';
export { createDefaultCompactionConfig, normalizeCompactionConfig } from './contextCompactor';
export interface CustomModelLike {
    name: string;
    provider?: string;
    apiUrl?: string;
    apiKey?: string;
    enabled?: boolean;
}
export interface ResolveDeps {
    env?: NodeJS.ProcessEnv;
    loadCustomModels?: () => CustomModelLike[];
}
export interface UpdateProviderConfigInput {
    apiKey?: string;
    baseUrl?: string;
}
export interface AddProviderInput {
    id?: string;
    label: string;
    kind: 'api' | 'local';
    baseUrl: string;
    apiKey?: string;
    defaultModel?: string;
}
export declare class HubConfigError extends Error {
    readonly code: string;
    readonly status: number;
    constructor(code: string, message: string, status?: number);
}
export interface DpapiSafeStorageLike {
    isEncryptionAvailable(): boolean;
    encryptString(plainText: string): Buffer;
    decryptString(encrypted: Buffer): string;
}
/** Override the Electron safeStorage adapter for headless tests (pass null to restore auto-detection). */
export declare function setSafeStorageProvider(provider: DpapiSafeStorageLike | null): void;
/** True when Electron's OS-backed safeStorage (Windows DPAPI) is usable. */
export declare function isSafeStorageAvailable(): boolean;
/** Encrypt an API key into the persisted `apiKeyEnc` format (`dpapi:<base64>`). */
export declare function encryptApiKey(plainText: string): string | undefined;
/** Decrypt a persisted `apiKeyEnc` value (`dpapi:<base64>`) via OS safeStorage. */
export declare function decryptApiKey(encryptedValue: string): string | undefined;
export declare function createDefaultProvidersConfig(): ProvidersConfigFile;
export declare function createDefaultTiersConfig(): TiersConfigFile;
export declare function ensureHubConfigFiles(hubDir: string): {
    providersPath: string;
    tiersPath: string;
};
export declare function loadHubConfigs(hubDir: string): {
    providers: ProvidersConfigFile;
    tiers: TiersConfigFile;
    compaction: ContextCompactionConfig;
};
/**
 * Resolve a provider's API key. Supports `env:<NAME>`, `custom_model:auto:<providerId>`
 * and `custom_model:<exactName>`. Fail-closed: returns undefined when missing/disabled.
 */
export declare function resolveProviderApiKey(provider: ProviderConfig, deps?: ResolveDeps): string | undefined;
export declare function getVisibleProviders(config: ProvidersConfigFile, deps?: ResolveDeps & {
    cliReady?: boolean;
}): VisibleProviderSummary[];
export declare function updateProviderConfigInFile(hubDir: string, providerId: string, patch: UpdateProviderConfigInput): {
    providers: ProvidersConfigFile;
    provider: ProviderConfig;
};
export declare function addProviderToConfigFile(hubDir: string, input: AddProviderInput): {
    providers: ProvidersConfigFile;
    provider: ProviderConfig;
};
export declare function watchHubConfigs(hubDir: string, onReload: () => void, debounceMs?: number): {
    close(): void;
};
//# sourceMappingURL=config.d.ts.map