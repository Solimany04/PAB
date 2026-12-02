// Real implementation over fetch. Follows docs/DASHBOARD.md: base path
// /api/v1/, trailing slashes, `Authorization: Token <key>`, DRF error shapes.

import type { AuthApi, DevicesApi, GenerationsApi, PabApi, PromptsApi, TokenStore } from './client';
import { errorFromBody } from './errors';
import type { AuthResponse, Device, Generation, GenerationFilters, Paginated, PromptFilters, PromptTemplate } from './types';

export interface HttpOptions {
  baseUrl: string;
  tokens: TokenStore;
  fetch?: typeof fetch;
  /** Called on any 401 so the app can drop the session and go to the login page. */
  onUnauthorized?: () => void;
}

type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

export function createHttpTransport(options: HttpOptions) {
  const base = options.baseUrl.replace(/\/+$/, '');
  const doFetch = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));

  return async function request<T>(method: Method, path: string, body?: unknown, query?: Record<string, unknown>): Promise<T> {
    const url = new URL(`${base}/${path.replace(/^\/+/, '')}`);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
    }
    const headers: Record<string, string> = { Accept: 'application/json' };
    const token = options.tokens.get();
    if (token) headers.Authorization = `Token ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const response = await doFetch(url.toString(), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'omit',
    });

    if (response.status === 204) return undefined as T;
    const text = await response.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    if (!response.ok) {
      if (response.status === 401) options.onUnauthorized?.();
      throw errorFromBody(response.status, parsed);
    }
    return parsed as T;
  };
}

export type Request = ReturnType<typeof createHttpTransport>;

export function httpAuth(request: Request, tokens: TokenStore): AuthApi {
  return {
    async register(input) {
      const answer = await request<AuthResponse>('POST', 'auth/register/', input);
      tokens.set(answer.token);
      return answer;
    },
    async login(input) {
      const answer = await request<AuthResponse>('POST', 'auth/login/', input);
      tokens.set(answer.token);
      return answer;
    },
    async logout() {
      try {
        await request<void>('POST', 'auth/logout/');
      } finally {
        tokens.set(null);
      }
    },
    me: () => request('GET', 'auth/me/'),
    updateMe: (input) => request('PATCH', 'auth/me/', input),
    async changePassword(input) {
      const answer = await request<{ token: string }>('POST', 'auth/password/', input);
      tokens.set(answer.token);
      return answer;
    },
    wsTicket: async () => (await request<{ ticket: string; expires_in: number }>('POST', 'auth/ws-ticket/')).ticket,
  };
}

/** The contract says lists are paginated; accept a bare array too in case a small list isn't. */
function unpage<T>(answer: T[] | Paginated<T>): T[] {
  return Array.isArray(answer) ? answer : answer.results;
}

export function httpDevices(request: Request): DevicesApi {
  return {
    list: async () => unpage(await request<Device[] | Paginated<Device>>('GET', 'devices/')),
    create: (name) => request('POST', 'devices/', { name }),
    get: (id) => request('GET', `devices/${id}/`),
    rename: (id, name) => request('PATCH', `devices/${id}/`, { name }),
    remove: (id) => request('DELETE', `devices/${id}/`),
    rotateToken: (id) => request('POST', `devices/${id}/rotate-token/`),
  };
}

export function httpGenerations(request: Request): GenerationsApi {
  return {
    list: (filters: GenerationFilters = {}) =>
      request<Paginated<Generation>>('GET', 'generations/', undefined, { ...filters }),
    create: (input) => request('POST', 'generations/', input),
    get: (id) => request('GET', `generations/${id}/`),
    cancel: (id) => request('POST', `generations/${id}/cancel/`),
    remove: (id) => request('DELETE', `generations/${id}/`),
  };
}

/** Most libraries fit in one page; stop at 40 pages (1000 prompts) so a bad `next` can't loop. */
const MAX_PAGES = 40;

export function httpPrompts(request: Request): PromptsApi {
  return {
    async list(filters: PromptFilters = {}) {
      const all: PromptTemplate[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const answer = await request<PromptTemplate[] | Paginated<PromptTemplate>>('GET', 'prompts/', undefined, {
          ...filters,
          page: page > 1 ? page : undefined,
        });
        all.push(...unpage(answer));
        if (Array.isArray(answer) || !answer.next) break;
      }
      return all;
    },
    create: (input) => request('POST', 'prompts/', input),
    update: (id, input) => request('PATCH', `prompts/${id}/`, input),
    remove: (id) => request('DELETE', `prompts/${id}/`),
  };
}

export function createHttpApi(options: HttpOptions): PabApi {
  const request = createHttpTransport(options);
  return {
    auth: httpAuth(request, options.tokens),
    devices: httpDevices(request),
    generations: httpGenerations(request),
    prompts: httpPrompts(request),
  };
}
