// Builds the API client the app uses. Per area, either the real backend or
// the in-browser mock (see NEXT_PUBLIC_PAB_MOCK in .env.example). Pages
// import `api` from here and nothing else.

import type { PabApi, TokenStore } from './client';
import { createHttpApi } from './http';
import { createMockApi, memoryStorage, type KeyValueStorage } from './mock';

export type MockMode = 'none' | 'planned' | 'all';

export const API_URL = process.env.NEXT_PUBLIC_PAB_API_URL || 'http://localhost:8000/api/v1';

export function mockModeFrom(value: string | undefined): MockMode {
  return value === 'none' || value === 'all' ? value : 'planned';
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
  const http = createHttpApi({ baseUrl: options.baseUrl, tokens, fetch: options.fetch, onUnauthorized: options.onUnauthorized });
  if (options.mode === 'none') return { ...http, tokens, mode: options.mode };
  if (options.mode === 'all') {
    return { ...createMockApi({ storage: options.storage, tokens, latency: options.latency }), tokens, mode: options.mode };
  }
  // planned: auth and devices are real (day 1), generations and prompts are mocked.
  const mock = createMockApi({ storage: options.storage, tokens, latency: options.latency }, http.devices);
  return { auth: http.auth, devices: http.devices, generations: mock.generations, prompts: mock.prompts, tokens, mode: options.mode };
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
  latency: MOCK_MODE === 'none' ? 0 : 250,
});

export * from './types';
export * from './errors';
export type { PabApi } from './client';
