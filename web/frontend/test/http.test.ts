import { describe, expect, it, vi } from 'vitest';
import { createHttpApi } from '@/lib/api/http';
import { ApiError } from '@/lib/api/errors';
import type { TokenStore } from '@/lib/api/client';

function setup(responses: Array<{ status: number; body?: unknown }>) {
  let token: string | null = null;
  const tokens: TokenStore = { get: () => token, set: (t) => void (token = t) };
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = responses.shift() ?? { status: 200, body: {} };
    const text = next.body === undefined ? '' : typeof next.body === 'string' ? next.body : JSON.stringify(next.body);
    return new Response(next.status === 204 ? null : text, { status: next.status });
  }) as unknown as typeof globalThis.fetch;
  const onUnauthorized = vi.fn();
  const api = createHttpApi({ baseUrl: 'https://pab.example.com/api/v1/', tokens, fetch, onUnauthorized });
  return { api, calls, tokens, onUnauthorized, token: () => token };
}

const user = { id: 1, username: 'abd', email: 'a@example.com', display_name: '', date_joined: '2026-12-02T00:00:00Z' };

describe('http client', () => {
  it('logs in, stores the token and sends it as "Token <key>"', async () => {
    const t = setup([{ status: 200, body: { token: 'k1', user } }, { status: 200, body: user }]);
    await t.api.auth.login({ username: 'abd', password: 'pw' });
    expect(t.calls[0].url).toBe('https://pab.example.com/api/v1/auth/login/');
    expect(t.calls[0].init.method).toBe('POST');
    expect(JSON.parse(String(t.calls[0].init.body))).toEqual({ username: 'abd', password: 'pw' });
    expect(t.token()).toBe('k1');

    await t.api.auth.me();
    expect((t.calls[1].init.headers as Record<string, string>).Authorization).toBe('Token k1');
  });

  it('drops the token on logout even if the server call fails', async () => {
    const t = setup([{ status: 500 }]);
    t.tokens.set('k1');
    await expect(t.api.auth.logout()).rejects.toBeInstanceOf(ApiError);
    expect(t.token()).toBeNull();
  });

  it('keeps the new token after a password change', async () => {
    const t = setup([{ status: 200, body: { token: 'k2' } }]);
    t.tokens.set('k1');
    await t.api.auth.changePassword({ current_password: 'a', new_password: 'b' });
    expect(t.token()).toBe('k2');
  });

  it('maps device endpoints to the contract paths', async () => {
    const device = { id: 7, name: 'PC' };
    const t = setup([
      { status: 200, body: [device] },
      { status: 201, body: { device, token: 'pabd_x' } },
      { status: 200, body: device },
      { status: 200, body: { device, token: 'pabd_y' } },
      { status: 204 },
    ]);
    expect(await t.api.devices.list()).toEqual([device]);
    expect((await t.api.devices.create('PC')).token).toBe('pabd_x');
    await t.api.devices.rename(7, 'Home');
    expect((await t.api.devices.rotateToken(7)).token).toBe('pabd_y');
    expect(await t.api.devices.remove(7)).toBeUndefined();
    expect(t.calls.map((c) => `${c.init.method} ${new URL(c.url).pathname}`)).toEqual([
      'GET /api/v1/devices/',
      'POST /api/v1/devices/',
      'PATCH /api/v1/devices/7/',
      'POST /api/v1/devices/7/rotate-token/',
      'DELETE /api/v1/devices/7/',
    ]);
  });

  it('unwraps a paginated device list', async () => {
    const t = setup([{ status: 200, body: { count: 1, next: null, previous: null, results: [{ id: 1 }] } }]);
    expect(await t.api.devices.list()).toEqual([{ id: 1 }]);
  });

  it('sends generation filters as query parameters and skips empty ones', async () => {
    const t = setup([{ status: 200, body: { count: 0, next: null, previous: null, results: [] } }]);
    await t.api.generations.list({ provider: 'gemini', status: '', device: 3, search: 'cat dog', page: 2 });
    const url = new URL(t.calls[0].url);
    expect(url.pathname).toBe('/api/v1/generations/');
    expect(Object.fromEntries(url.searchParams)).toEqual({ provider: 'gemini', device: '3', search: 'cat dog', page: '2' });
  });

  it('reads every page of the prompt library with its filters', async () => {
    const t = setup([
      { status: 200, body: { count: 2, next: 'http://x/api/v1/prompts/?page=2', previous: null, results: [{ id: 1 }] } },
      { status: 200, body: { count: 2, next: null, previous: 'x', results: [{ id: 2 }] } },
    ]);
    expect(await t.api.prompts.list({ tag: 'product' })).toEqual([{ id: 1 }, { id: 2 }]);
    expect(t.calls.map((c) => new URL(c.url).search)).toEqual(['?tag=product', '?tag=product&page=2']);
  });

  it('turns DRF errors into ApiError and reports 401', async () => {
    const t = setup([
      { status: 400, body: { name: ['This field may not be blank.'] } },
      { status: 401, body: { detail: 'Invalid token.' } },
    ]);
    const bad = await t.api.devices.create('').catch((e) => e);
    expect(bad).toBeInstanceOf(ApiError);
    expect(bad.field('name')).toMatch(/blank/);
    expect(t.onUnauthorized).not.toHaveBeenCalled();

    await expect(t.api.devices.list()).rejects.toMatchObject({ status: 401, message: 'Invalid token.' });
    expect(t.onUnauthorized).toHaveBeenCalledOnce();
  });
});
