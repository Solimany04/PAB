// Builds the API client the app uses: the real backend, or the in-browser
// mock for the demo mode (NEXT_PUBLIC_PAB_MOCK=all, npm run dev:mock).
// Pages import `api` from here and nothing else.

import type { PabApi, TokenStore } from './client';
import { createHttpApi } from './http';
import { createMockApi, memoryStorage, type KeyValueStorage } from './mock';

export type MockMode = 'none' | 'all';

export const API_URL = process.env.NEXT_PUBLIC_PAB_API_URL || 'http://localhost:8000/api/v1';

export function mockModeFrom(value: string | undefined): MockMode {
  return value === 'all' ? 'all' : 'none';
}

export const MOCK_MODE: MockMode = mockModeFrom(process.env.NEXT_PUBLIC_PAB_MOCK);

const TOKEN_KEY = 'pab.token';

function browserStorage(): KeyValueStorage {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
  } catch {
    // blocked storage (private mode, sandboxed frame)
  }
  return memoryStorage();
}

export function storageTokens(storage: KeyValueStorage & { removeItem?(key: string): void }): TokenStore {
  return {
    get: () => storage.getItem(TOKEN_KEY),
    set: (token) => {
      if (token) storage.setItem(TOKEN_KEY, token);
      else if (storage.removeItem) storage.removeItem(TOKEN_KEY);
      else storage.setItem(TOKEN_KEY, '');
    },
  };
}

/**
 * Image URLs are absolute in REST answers, but pushed events carry a path
 * when the backend has no PAB_WEB_PUBLIC_URL. Resolve against the API origin.
 */
export function resolveApiUrl(url: string, base = API_URL): string {
  if (!url || /^(data|blob):/.test(url)) return url;
  try {
    return new URL(url, base).toString();
  } catch {
    return url;
  }
}

export interface BuildOptions {
  mode: MockMode;
  baseUrl: string;
  storage: KeyValueStorage;
  fetch?: typeof fetch;
  onUnauthorized?: () => void;
  latency?: number;
}

export function buildApi(options: BuildOptions): PabApi & { tokens: TokenStore; mode: MockMode } {
  const tokens = storageTokens(options.storage);
  if (options.mode === 'all') {
    return { ...createMockApi({ storage: options.storage, tokens, latency: options.latency }), tokens, mode: options.mode };
  }
  const http = createHttpApi({ baseUrl: options.baseUrl, tokens, fetch: options.fetch, onUnauthorized: options.onUnauthorized });
  return { ...http, tokens, mode: options.mode };
}

const unauthorizedListeners = new Set<() => void>();
export function onUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => unauthorizedListeners.delete(listener);
}

export const api = buildApi({
  mode: MOCK_MODE,
  baseUrl: API_URL,
  storage: browserStorage(),
  onUnauthorized: () => unauthorizedListeners.forEach((l) => l()),
  latency: MOCK_MODE === 'all' ? 250 : 0,
});

export * from './types';
export * from './errors';
export type { PabApi } from './client';
