import { describe, expect, it } from 'vitest';
import type { TokenStore } from '@/lib/api/client';
import { ApiError } from '@/lib/api/errors';
import { MOCK_TIMELINE, createMockApi, memoryStorage, placeholderImage } from '@/lib/api/mock';
import { buildApi, mockModeFrom } from '@/lib/api';

function setup(storage = memoryStorage()) {
  let token: string | null = null;
  let clock = Date.parse('2026-12-02T12:00:00Z');
  const tokens: TokenStore = { get: () => token, set: (t) => void (token = t) };
  const api = createMockApi({ storage, tokens, now: () => clock });
  return {
    api,
    tokens,
    storage,
    tick: (ms: number) => void (clock += ms),
    signOut: () => void (token = null),
  };
}

describe('mock auth', () => {
  it('registers, validates and logs in by username or email', async () => {
    const t = setup();
    const bad = await t.api.auth.register({ username: '', email: 'nope', password: 'short' }).catch((e) => e);
    expect(bad).toBeInstanceOf(ApiError);
    expect(Object.keys(bad.fieldErrors).sort()).toEqual(['email', 'password', 'username']);

    const { user } = await t.api.auth.register({ username: 'abd', email: 'a@example.com', password: 'longenough' });
    expect(user).not.toHaveProperty('password');
    await t.api.auth.logout();
    await expect(t.api.auth.me()).rejects.toMatchObject({ status: 401 });

    await expect(t.api.auth.login({ username: 'abd', password: 'wrong' })).rejects.toMatchObject({ status: 400 });
    await t.api.auth.login({ username: 'A@example.com', password: 'longenough' });
    expect((await t.api.auth.me()).username).toBe('abd');
  });

  it('signs out other sessions on password change', async () => {
    const t = setup();
    await t.api.auth.register({ username: 'abd', email: 'a@example.com', password: 'longenough' });
    const old = t.tokens.get();
    await t.api.auth.changePassword({ current_password: 'longenough', new_password: 'evenlonger' });
    expect(t.tokens.get()).not.toBe(old);
    t.tokens.set(old);
    await expect(t.api.auth.me()).rejects.toMatchObject({ status: 401 });
  });
});

describe('mock devices', () => {
  it('shows a token once, rotates it, and scopes devices to their owner', async () => {
    const t = setup();
    await t.api.auth.register({ username: 'one', email: 'one@example.com', password: 'longenough' });
    const created = await t.api.devices.create('Home PC');
    expect(created.token).toMatch(/^pabd_[A-Za-z0-9_-]{43}$/);
    expect(created.device.token_prefix).toBe(created.token.slice(0, 12));
    expect(created.device).not.toHaveProperty('token');
    expect(created.device.online).toBe(true); // first device plays an online PC

    const rotated = await t.api.devices.rotateToken(created.device.id);
    expect(rotated.token).not.toBe(created.token);

    await t.api.auth.register({ username: 'two', email: 'two@example.com', password: 'longenough' });
    expect(await t.api.devices.list()).toEqual([]);
    await expect(t.api.devices.get(created.device.id)).rejects.toMatchObject({ status: 404 });
  });
});

describe('mock generations', () => {
  async function withDevice() {
    const t = setup();
    await t.api.auth.register({ username: 'abd', email: 'a@example.com', password: 'longenough' });
    const { device } = await t.api.devices.create('Home PC');
    return { ...t, device };
  }

  it('seeds sample history once a device exists, newest first', async () => {
    const t = await withDevice();
    const page = await t.api.generations.list();
    expect(page.count).toBe(5);
    const dates = page.results.map((g) => g.created_at);
    expect([...dates].sort().reverse()).toEqual(dates);
    expect((await t.api.generations.list({ status: 'failed' })).count).toBe(1);
    expect((await t.api.generations.list({ provider: 'gemini', source: 'local' })).count).toBe(1);
    expect((await t.api.generations.list({ search: 'MUG' })).count).toBe(1);
  });

  it('moves a web job through queued, sent, running and succeeded', async () => {
    const t = await withDevice();
    const job = await t.api.generations.create({ device: t.device.id, provider: 'gemini', prompt: 'a cat', aspect_ratio: '4:5' });
    expect(job).toMatchObject({ status: 'queued', source: 'web', images: [] });

    t.tick(MOCK_TIMELINE.sent);
    expect((await t.api.generations.get(job.id)).status).toBe('sent');
    t.tick(MOCK_TIMELINE.running - MOCK_TIMELINE.sent);
    expect((await t.api.generations.get(job.id)).status).toBe('running');
    t.tick(MOCK_TIMELINE.done);
    const done = await t.api.generations.get(job.id);
    expect(done.status).toBe('succeeded');
    expect(done.images).toHaveLength(1);
    expect(done.images[0]).toMatchObject({ width: 1638, height: 2048, method: 'download' });
    expect(done.finished_at).not.toBeNull();
  });

  it('keeps a job for an offline device queued', async () => {
    const t = await withDevice();
    const offline = (await t.api.devices.create('Laptop')).device;
    expect(offline.online).toBe(false);
    const job = await t.api.generations.create({ device: offline.id, provider: 'chatgpt', prompt: 'x' });
    t.tick(MOCK_TIMELINE.done * 2);
    expect((await t.api.generations.get(job.id)).status).toBe('queued');
  });

  it('validates input, cancels running jobs and refuses to cancel finished ones', async () => {
    const t = await withDevice();
    const bad = await t.api.generations.create({ device: 999, provider: 'gemini', prompt: ' ' }).catch((e) => e);
    expect(Object.keys(bad.fieldErrors).sort()).toEqual(['device', 'prompt']);

    const job = await t.api.generations.create({ device: t.device.id, provider: 'grok', prompt: 'x' });
    expect((await t.api.generations.cancel(job.id)).status).toBe('cancelled');
    t.tick(MOCK_TIMELINE.done);
    expect((await t.api.generations.get(job.id)).status).toBe('cancelled');
    await expect(t.api.generations.cancel(job.id)).rejects.toMatchObject({ status: 400 });

    await t.api.generations.remove(job.id);
    await expect(t.api.generations.get(job.id)).rejects.toMatchObject({ status: 404 });
  });

  it('paginates 25 per page', async () => {
    const t = await withDevice();
    for (let i = 0; i < 25; i++) await t.api.generations.create({ device: t.device.id, provider: 'gemini', prompt: `p${i}` });
    const first = await t.api.generations.list();
    expect(first.count).toBe(30);
    expect(first.results).toHaveLength(25);
    expect(first.next).not.toBeNull();
    const second = await t.api.generations.list({ page: 2 });
    expect(second.results).toHaveLength(5);
    expect(second.next).toBeNull();
    await expect(t.api.generations.list({ page: 3 })).rejects.toMatchObject({ status: 404 });
  });

  it('survives a reload through storage', async () => {
    const t = await withDevice();
    await t.api.generations.create({ device: t.device.id, provider: 'gemini', prompt: 'persisted' });
    const again = createMockApi({ storage: t.storage, tokens: t.tokens });
    expect((await again.generations.list({ search: 'persisted' })).count).toBe(1);
  });
});

describe('mock prompts', () => {
  it('creates, updates, lists and deletes per user', async () => {
    const t = setup();
    await t.api.auth.register({ username: 'abd', email: 'a@example.com', password: 'longenough' });
    await expect(t.api.prompts.create({ title: '', text: '', provider: '', tags: [] })).rejects.toBeInstanceOf(ApiError);
    const p = await t.api.prompts.create({ title: 'Mug', text: 'A mug', provider: 'chatgpt', tags: ['product', ' product ', ''] });
    expect(p.tags).toEqual(['product']);
    t.tick(1000);
    const updated = await t.api.prompts.update(p.id, { title: 'Mug shot' });
    expect(updated).toMatchObject({ title: 'Mug shot', text: 'A mug' });
    expect(updated.updated_at > p.updated_at).toBe(true);
    expect(await t.api.prompts.list()).toHaveLength(1);

    await t.api.auth.register({ username: 'other', email: 'o@example.com', password: 'longenough' });
    expect(await t.api.prompts.list()).toEqual([]);
    await expect(t.api.prompts.remove(p.id)).rejects.toMatchObject({ status: 404 });
  });
});

describe('buildApi', () => {
  it('reads the mock mode with "planned" as the default', () => {
    expect(mockModeFrom(undefined)).toBe('planned');
    expect(mockModeFrom('all')).toBe('all');
    expect(mockModeFrom('none')).toBe('none');
    expect(mockModeFrom('bogus')).toBe('planned');
  });

  it('in planned mode uses the backend for auth and devices, the mock for the rest', async () => {
    const urls: string[] = [];
    const fetch = (async (url: string) => {
      urls.push(new URL(url).pathname);
      return new Response(JSON.stringify([{ id: 4, name: 'PC', online: true, providers: [] }]), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    const api = buildApi({ mode: 'planned', baseUrl: 'http://x/api/v1', storage: memoryStorage(), fetch });
    api.tokens.set('real-token');
    const job = await api.generations.create({ device: 4, provider: 'gemini', prompt: 'x' });
    expect(job.device).toBe(4);
    expect(urls).toEqual(['/api/v1/devices/']);
    await api.prompts.create({ title: 't', text: 'x', provider: '', tags: [] });
    expect(urls).toHaveLength(1);
  });
});

describe('placeholderImage', () => {
  it('sizes the long side to 2048 and escapes the prompt', () => {
    expect(placeholderImage('x', 'gemini', '16:9', 1)).toMatchObject({ width: 2048, height: 1152 });
    expect(placeholderImage('x', 'gemini', '', 1)).toMatchObject({ width: 2048, height: 2048 });
    expect(decodeURIComponent(placeholderImage('<script>', 'grok', '1:1', 1).url)).not.toContain('<script>');
  });
});
