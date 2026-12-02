// In-browser mock of the PAB Dashboard API, shaped exactly like the contract.
// Used for the demo mode (NEXT_PUBLIC_PAB_MOCK=all, npm run dev:mock), so the
// dashboard runs with no backend. State lives in a
// Storage-like object (localStorage in the browser) so it survives reloads.
//
// Jobs advance with time instead of timers: queued -> sent -> running ->
// succeeded, computed from created_at whenever they are read. A job for an
// offline device stays queued, as the real backend does.

import type { AuthApi, DevicesApi, GenerationsApi, PabApi, PromptsApi, TokenStore } from './client';
import { ApiError } from './errors';
import {
  PAGE_SIZE,
  PROVIDERS,
  PROVIDER_LABELS,
  TERMINAL_STATUSES,
  type Device,
  type Generation,
  type GenerationFilters,
  type PromptTemplate,
  type ProviderId,
  type User,
} from './types';

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function memoryStorage(): KeyValueStorage {
  const map = new Map<string, string>();
  return { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v) };
}

export interface MockOptions {
  storage?: KeyValueStorage;
  tokens: TokenStore;
  now?: () => number;
  /** Simulated network delay in ms, so loading states are visible in the browser. */
  latency?: number;
}

/** Durations of the simulated job stages, in ms after created_at. */
export const MOCK_TIMELINE = { sent: 800, running: 1800, done: 6000 } as const;

interface MockUser extends User {
  password: string;
}
interface MockDevice extends Device {
  owner: number;
  token: string;
}
interface MockGeneration extends Generation {
  owner: string;
}
interface MockPrompt extends PromptTemplate {
  owner: string;
}
interface State {
  seq: number;
  users: MockUser[];
  sessions: Record<string, number>;
  devices: MockDevice[];
  generations: MockGeneration[];
  prompts: MockPrompt[];
  seeded: string[];
}

const STORAGE_KEY = 'pab.mock.v1';

function emptyState(): State {
  return { seq: 100, users: [], sessions: {}, devices: [], generations: [], prompts: [], seeded: [] };
}

function randomToken(prefix: string, length: number): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return prefix + Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

const strip = <T extends object, K extends keyof T>(obj: T, ...keys: K[]): Omit<T, K> => {
  const copy = { ...obj };
  for (const key of keys) delete copy[key];
  return copy;
};

/** A placeholder "generated image": an SVG gradient sized to the aspect ratio. */
export function placeholderImage(prompt: string, provider: ProviderId, ratio: string, seed: number) {
  const [w, h] = (ratio || '1:1').split(':').map(Number);
  const long = 2048;
  const width = w >= h ? long : Math.round((long * w) / h);
  const height = h >= w ? long : Math.round((long * h) / w);
  const hue = (seed * 67) % 360;
  const label = prompt.length > 48 ? `${prompt.slice(0, 47)}...` : prompt;
  const escape = (s: string) => s.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0" stop-color="hsl(${hue},70%,55%)"/><stop offset="1" stop-color="hsl(${(hue + 80) % 360},65%,30%)"/>` +
    `</linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/>` +
    `<text x="50%" y="50%" fill="white" font-family="sans-serif" font-size="${Math.round(long / 28)}" text-anchor="middle">${escape(label)}</text>` +
    `<text x="50%" y="58%" fill="white" fill-opacity="0.7" font-family="sans-serif" font-size="${Math.round(long / 40)}" text-anchor="middle">${PROVIDER_LABELS[provider]} (mock)</text></svg>`;
  return { url: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`, width, height, size: svg.length };
}

export function createMockApi(options: MockOptions): PabApi {
  const storage = options.storage ?? memoryStorage();
  const now = options.now ?? Date.now;
  const latency = options.latency ?? 0;
  const iso = (ms = now()) => new Date(ms).toISOString();

  let cache: State | null = null;
  const load = (): State => {
    if (cache) return cache;
    try {
      const raw = storage.getItem(STORAGE_KEY);
      cache = raw ? { ...emptyState(), ...(JSON.parse(raw) as State) } : emptyState();
    } catch {
      cache = emptyState();
    }
    return cache;
  };
  const save = () => {
    try {
      storage.setItem(STORAGE_KEY, JSON.stringify(load()));
    } catch {
      // storage full or blocked: the mock keeps working in memory
    }
  };
  const nextId = () => ++load().seq;
  const wait = () => (latency ? new Promise((r) => setTimeout(r, latency)) : Promise.resolve());

  async function call<T>(fn: () => T): Promise<T> {
    await wait();
    const result = fn();
    save();
    // Hand out copies so callers can't mutate the store.
    return result === undefined ? result : (JSON.parse(JSON.stringify(result)) as T);
  }

  const mockUser = (): MockUser => {
    const token = options.tokens.get();
    const id = token ? load().sessions[token] : undefined;
    const user = load().users.find((u) => u.id === id);
    if (!user) throw new ApiError(401, 'Authentication credentials were not provided.');
    return user;
  };
  const namespace = (): string => `user-${mockUser().id}`;

  // ---------------------------------------------------------------- auth
  const auth: AuthApi = {
    register: (input) =>
      call(() => {
        const state = load();
        const errors: Record<string, string[]> = {};
        if (!input.username.trim()) errors.username = ['This field may not be blank.'];
        else if (state.users.some((u) => u.username.toLowerCase() === input.username.trim().toLowerCase()))
          errors.username = ['A user with that username already exists.'];
        if (!/^\S+@\S+\.\S+$/.test(input.email)) errors.email = ['Enter a valid email address.'];
        if (input.password.length < 8) errors.password = ['This password is too short. It must contain at least 8 characters.'];
        if (Object.keys(errors).length) throw new ApiError(400, 'Please check the form.', errors);
        const user: MockUser = {
          id: nextId(),
          username: input.username.trim(),
          email: input.email.trim(),
          display_name: '',
          date_joined: iso(),
          password: input.password,
        };
        state.users.push(user);
        const token = randomToken('', 40);
        state.sessions[token] = user.id;
        options.tokens.set(token);
        return { token, user: strip(user, 'password') };
      }),
    login: (input) =>
      call(() => {
        const state = load();
        const name = input.username.trim().toLowerCase();
        const user = state.users.find(
          (u) => (u.username.toLowerCase() === name || u.email.toLowerCase() === name) && u.password === input.password,
        );
        if (!user) throw new ApiError(400, 'Unable to log in with provided credentials.', { non_field_errors: ['Unable to log in with provided credentials.'] });
        const token = randomToken('', 40);
        state.sessions[token] = user.id;
        options.tokens.set(token);
        return { token, user: strip(user, 'password') };
      }),
    logout: () =>
      call(() => {
        const token = options.tokens.get();
        if (token) delete load().sessions[token];
        options.tokens.set(null);
      }),
    me: () => call(() => strip(mockUser(), 'password')),
    updateMe: (input) =>
      call(() => {
        const user = mockUser();
        if (input.email !== undefined) {
          if (!/^\S+@\S+\.\S+$/.test(input.email)) throw new ApiError(400, 'Please check the form.', { email: ['Enter a valid email address.'] });
          user.email = input.email;
        }
        if (input.display_name !== undefined) user.display_name = input.display_name;
        return strip(user, 'password');
      }),
    changePassword: (input) =>
      call(() => {
        const user = mockUser();
        if (user.password !== input.current_password)
          throw new ApiError(400, 'Please check the form.', { current_password: ['Wrong password.'] });
        if (input.new_password.length < 8)
          throw new ApiError(400, 'Please check the form.', { new_password: ['This password is too short. It must contain at least 8 characters.'] });
        user.password = input.new_password;
        const state = load();
        for (const [token, id] of Object.entries(state.sessions)) if (id === user.id) delete state.sessions[token];
        const token = randomToken('', 40);
        state.sessions[token] = user.id;
        options.tokens.set(token);
        return { token };
      }),
    wsTicket: () =>
      call(() => {
        mockUser();
        return randomToken('mock_', 32);
      }),
  };

  // ------------------------------------------------------------- devices
  const ownDevice = (id: number): MockDevice => {
    const device = load().devices.find((d) => d.id === id && d.owner === mockUser().id);
    if (!device) throw new ApiError(404, 'Not found.');
    return device;
  };
  const publicDevice = (d: MockDevice): Device => strip(d, 'owner', 'token');
  const newDeviceToken = (device: MockDevice) => {
    device.token = randomToken('pabd_', 43);
    device.token_prefix = device.token.slice(0, 12);
    return device.token;
  };

  const mockDevices: DevicesApi = {
    list: () => call(() => load().devices.filter((d) => d.owner === mockUser().id).map(publicDevice)),
    create: (name) =>
      call(() => {
        if (!name.trim()) throw new ApiError(400, 'Please check the form.', { name: ['This field may not be blank.'] });
        const state = load();
        const owner = mockUser().id;
        // The first device of a mock account plays a PC that is online, so the submit form has something to send to.
        const first = !state.devices.some((d) => d.owner === owner);
        const device: MockDevice = {
          id: nextId(),
          owner,
          name: name.trim(),
          token: '',
          token_prefix: '',
          created_at: iso(),
          last_seen_at: first ? iso() : null,
          online: first,
          client_version: first ? '2.3.0' : '',
          providers: first
            ? PROVIDERS.map((provider) => ({
                provider,
                state: provider === 'grok' ? 'signed_out' : 'ready',
                detail: provider === 'grok' ? 'Sign in to Grok' : '',
                updated_at: iso(),
              }))
            : [],
        };
        const token = newDeviceToken(device);
        state.devices.push(device);
        return { device: publicDevice(device), token };
      }),
    get: (id) => call(() => publicDevice(ownDevice(id))),
    rename: (id, name) =>
      call(() => {
        if (!name.trim()) throw new ApiError(400, 'Please check the form.', { name: ['This field may not be blank.'] });
        const device = ownDevice(id);
        device.name = name.trim();
        return publicDevice(device);
      }),
    remove: (id) =>
      call(() => {
        ownDevice(id);
        const state = load();
        state.devices = state.devices.filter((d) => d.id !== id);
        // History stays, without its device, as on the backend.
        for (const g of state.generations) {
          if (g.device !== id) continue;
          g.device = null;
          if (!TERMINAL_STATUSES.has(g.status)) {
            Object.assign(g, { status: 'failed', error_code: 'DEVICE_OFFLINE', error_message: 'The device was removed.', finished_at: iso() });
          }
        }
      }),
    rotateToken: (id) =>
      call(() => {
        const device = ownDevice(id);
        const token = newDeviceToken(device);
        return { device: publicDevice(device), token };
      }),
  };

  const devices = mockDevices;

  // --------------------------------------------------------- generations
  /** Moves a job along the simulated timeline. Pure function of the clock. */
  const advance = (g: MockGeneration, online: boolean | undefined) => {
    if (TERMINAL_STATUSES.has(g.status) || g.source === 'local') return;
    if (g.status === 'queued' && online === false) return; // waits for the device, like the backend
    const elapsed = now() - Date.parse(g.created_at);
    if (elapsed >= MOCK_TIMELINE.done) {
      const image = placeholderImage(g.prompt, g.provider, g.aspect_ratio, g.id);
      g.status = 'succeeded';
      g.started_at ??= iso(Date.parse(g.created_at) + MOCK_TIMELINE.running);
      g.finished_at = iso(Date.parse(g.created_at) + MOCK_TIMELINE.done);
      g.reply_text = `Here is your image, generated with ${PROVIDER_LABELS[g.provider]}.`;
      g.images = [
        {
          id: nextId(),
          url: image.url,
          width: image.width,
          height: image.height,
          mime_type: 'image/svg+xml',
          size_bytes: image.size,
          method: g.provider === 'gemini' || g.provider === 'copilot' ? 'download' : 'original',
          created_at: g.finished_at,
        },
      ];
    } else if (elapsed >= MOCK_TIMELINE.running) {
      g.status = 'running';
      g.started_at ??= iso(Date.parse(g.created_at) + MOCK_TIMELINE.running);
    } else if (elapsed >= MOCK_TIMELINE.sent) {
      g.status = 'sent';
    }
  };

  const deviceOnline = async (): Promise<Map<number, boolean>> => {
    try {
      return new Map((await devices.list()).map((d) => [d.id, d.online]));
    } catch {
      return new Map();
    }
  };

  const seed = async (ns: string) => {
    if (load().seeded.includes(ns)) return;
    const list = await devices.list().catch(() => [] as Device[]);
    if (!list.length) return; // seed once there is a device to own the history
    const examples: [ProviderId, string, string, string?][] = [
      ['gemini', 'A cozy reading nook with a rain-streaked window, warm lamp light', '4:5'],
      ['chatgpt', 'Product shot of a ceramic coffee mug on a linen tablecloth', '1:1'],
      ['copilot', 'Isometric illustration of a tiny solar-powered workshop', '16:9'],
      ['gemini', 'Watercolor map of an imaginary coastal town', '3:2'],
      ['grok', 'Neon street market at night, cinematic', '9:16', 'NOT_SIGNED_IN'],
    ];
    const state = load();
    const base = now() - 1000 * 60 * 60 * 30;
    examples.forEach(([provider, prompt, ratio, error], i) => {
      const created = base + i * 1000 * 60 * 47;
      const id = nextId();
      const g: MockGeneration = {
        id,
        owner: ns,
        device: list[0].id,
        provider,
        prompt,
        aspect_ratio: ratio,
        source: i % 2 ? 'web' : 'local',
        status: error ? 'failed' : 'succeeded',
        error_code: error ?? '',
        error_message: error ? 'Grok is signed out. Sign in to grok.com in the PAB browser tab.' : '',
        reply_text: '',
        created_at: iso(created),
        started_at: iso(created + 2000),
        finished_at: iso(created + 25000),
        images: [],
      };
      if (!error) {
        const image = placeholderImage(prompt, provider, ratio, id);
        g.images.push({
          id: nextId(),
          url: image.url,
          width: image.width,
          height: image.height,
          mime_type: 'image/svg+xml',
          size_bytes: image.size,
          method: provider === 'chatgpt' ? 'original' : 'download',
          created_at: g.finished_at!,
        });
      }
      state.generations.push(g);
    });
    state.seeded.push(ns);
  };

  const ownGeneration = (id: number, ns: string): MockGeneration => {
    const g = load().generations.find((x) => x.id === id && x.owner === ns);
    if (!g) throw new ApiError(404, 'Not found.');
    return g;
  };
  const publicGeneration = (g: MockGeneration): Generation => strip(g, 'owner');

  const generations: GenerationsApi = {
    async list(filters: GenerationFilters = {}) {
      const ns = namespace();
      await seed(ns);
      const online = await deviceOnline();
      return call(() => {
        const search = filters.search?.trim().toLowerCase();
        const all = load()
          .generations.filter((g) => g.owner === ns)
          .map((g) => (advance(g, g.device === null ? false : online.get(g.device)), g))
          .filter(
            (g) =>
              (!filters.provider || g.provider === filters.provider) &&
              (!filters.status || g.status === filters.status) &&
              (!filters.device || g.device === Number(filters.device)) &&
              (!filters.source || g.source === filters.source) &&
              (!search || g.prompt.toLowerCase().includes(search)),
          )
          .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id - a.id);
        const page = Math.max(1, filters.page ?? 1);
        const results = all.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map(publicGeneration);
        if (page > 1 && !results.length) throw new ApiError(404, 'Invalid page.');
        const link = (p: number) => `mock://generations/?page=${p}`;
        return {
          count: all.length,
          next: page * PAGE_SIZE < all.length ? link(page + 1) : null,
          previous: page > 1 ? link(page - 1) : null,
          results,
        };
      });
    },
    async create(input) {
      const ns = namespace();
      const list = await devices.list();
      return call(() => {
        const errors: Record<string, string[]> = {};
        if (!list.some((d) => d.id === Number(input.device))) errors.device = ['Choose one of your devices.'];
        if (!PROVIDERS.includes(input.provider)) errors.provider = [`"${input.provider}" is not a valid choice.`];
        if (!input.prompt?.trim()) errors.prompt = ['This field may not be blank.'];
        if (Object.keys(errors).length) throw new ApiError(400, 'Please check the form.', errors);
        const g: MockGeneration = {
          id: nextId(),
          owner: ns,
          device: Number(input.device),
          provider: input.provider,
          prompt: input.prompt.trim(),
          aspect_ratio: input.aspect_ratio ?? '',
          source: 'web',
          // Like the backend: sent straight away to an online PC, else queued until it connects.
          status: list.find((d) => d.id === Number(input.device))?.online ? 'sent' : 'queued',
          error_code: '',
          error_message: '',
          reply_text: '',
          created_at: iso(),
          started_at: null,
          finished_at: null,
          images: [],
        };
        load().generations.push(g);
        return publicGeneration(g);
      });
    },
    async get(id) {
      const ns = namespace();
      const online = await deviceOnline();
      return call(() => {
        const g = ownGeneration(id, ns);
        advance(g, g.device === null ? false : online.get(g.device));
        return publicGeneration(g);
      });
    },
    async cancel(id) {
      const ns = namespace();
      const online = await deviceOnline();
      return call(() => {
        const g = ownGeneration(id, ns);
        advance(g, g.device === null ? false : online.get(g.device));
        if (TERMINAL_STATUSES.has(g.status)) throw new ApiError(409, 'This job has already ended.');
        g.status = 'cancelled';
        g.finished_at = iso();
        return publicGeneration(g);
      });
    },
    async remove(id) {
      const ns = namespace();
      return call(() => {
        ownGeneration(id, ns);
        const state = load();
        state.generations = state.generations.filter((g) => g.id !== id);
      });
    },
  };

  // -------------------------------------------------------------- prompts
  const ownPrompt = (id: number, ns: string) => {
    const p = load().prompts.find((x) => x.id === id && x.owner === ns);
    if (!p) throw new ApiError(404, 'Not found.');
    return p;
  };
  const validatePrompt = (input: Partial<PromptTemplate>, partial: boolean) => {
    const errors: Record<string, string[]> = {};
    if ((!partial || input.title !== undefined) && !input.title?.trim()) errors.title = ['This field may not be blank.'];
    if ((!partial || input.text !== undefined) && !input.text?.trim()) errors.text = ['This field may not be blank.'];
    if (input.provider && !PROVIDERS.includes(input.provider)) errors.provider = [`"${input.provider}" is not a valid choice.`];
    if (Object.keys(errors).length) throw new ApiError(400, 'Please check the form.', errors);
  };
  /** Trimmed, de-duplicated ignoring case, like the backend. */
  const cleanTags = (tags: string[] | undefined) => {
    const seen = new Set<string>();
    return (tags ?? [])
      .map((t) => t.trim())
      .filter((t) => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase()));
  };

  const prompts: PromptsApi = {
    list: async (filters = {}) => {
      const ns = namespace();
      const search = filters.search?.trim().toLowerCase();
      return call(() =>
        load()
          .prompts.filter(
            (p) =>
              p.owner === ns &&
              (!search || p.title.toLowerCase().includes(search) || p.text.toLowerCase().includes(search)) &&
              (!filters.tag || p.tags.some((t) => t.toLowerCase() === filters.tag!.toLowerCase())) &&
              (!filters.provider || p.provider === filters.provider),
          )
          .sort((a, b) => b.updated_at.localeCompare(a.updated_at) || b.id - a.id)
          .map((p) => strip(p, 'owner')),
      );
    },
    create: async (input) => {
      const ns = namespace();
      return call(() => {
        validatePrompt(input, false);
        const p: MockPrompt = {
          id: nextId(),
          owner: ns,
          title: input.title.trim(),
          text: input.text.trim(),
          provider: input.provider ?? '',
          tags: cleanTags(input.tags),
          created_at: iso(),
          updated_at: iso(),
        };
        load().prompts.push(p);
        return strip(p, 'owner');
      });
    },
    update: async (id, input) => {
      const ns = namespace();
      return call(() => {
        const p = ownPrompt(id, ns);
        validatePrompt(input, true);
        if (input.title !== undefined) p.title = input.title.trim();
        if (input.text !== undefined) p.text = input.text.trim();
        if (input.provider !== undefined) p.provider = input.provider;
        if (input.tags !== undefined) p.tags = cleanTags(input.tags);
        p.updated_at = iso();
        return strip(p, 'owner');
      });
    },
    remove: async (id) => {
      const ns = namespace();
      return call(() => {
        ownPrompt(id, ns);
        const state = load();
        state.prompts = state.prompts.filter((p) => p.id !== id);
      });
    },
  };

  return { auth, devices, generations, prompts };
}
