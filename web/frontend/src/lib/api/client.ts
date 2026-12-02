// The one interface every page talks to. `index.ts` picks, per area, the real
// HTTP implementation or the in-browser mock, so pages never know which.

import type {
  AuthResponse,
  Device,
  DeviceWithToken,
  Generation,
  GenerationFilters,
  NewGeneration,
  Paginated,
  PromptFilters,
  PromptInput,
  PromptTemplate,
  User,
} from './types';

export interface AuthApi {
  register(input: { username: string; email: string; password: string }): Promise<AuthResponse>;
  login(input: { username: string; password: string }): Promise<AuthResponse>;
  logout(): Promise<void>;
  me(): Promise<User>;
  updateMe(input: { email?: string; display_name?: string }): Promise<User>;
  changePassword(input: { current_password: string; new_password: string }): Promise<{ token: string }>;
  /** One-time ticket for /ws/events/, valid 60 s. */
  wsTicket(): Promise<string>;
}

export interface DevicesApi {
  list(): Promise<Device[]>;
  create(name: string): Promise<DeviceWithToken>;
  get(id: number): Promise<Device>;
  rename(id: number, name: string): Promise<Device>;
  remove(id: number): Promise<void>;
  rotateToken(id: number): Promise<DeviceWithToken>;
}

export interface GenerationsApi {
  list(filters?: GenerationFilters): Promise<Paginated<Generation>>;
  create(input: NewGeneration): Promise<Generation>;
  get(id: number): Promise<Generation>;
  cancel(id: number): Promise<Generation>;
  remove(id: number): Promise<void>;
}

export interface PromptsApi {
  /** Every page, most recently updated first. */
  list(filters?: PromptFilters): Promise<PromptTemplate[]>;
  create(input: PromptInput): Promise<PromptTemplate>;
  update(id: number, input: Partial<PromptInput>): Promise<PromptTemplate>;
  remove(id: number): Promise<void>;
}

export interface PabApi {
  auth: AuthApi;
  devices: DevicesApi;
  generations: GenerationsApi;
  prompts: PromptsApi;
}

/** Where the client keeps the signed-in user's token. Injected so tests can use a plain object. */
export interface TokenStore {
  get(): string | null;
  set(token: string | null): void;
}
