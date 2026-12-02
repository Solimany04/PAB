// Types for the PAB Dashboard API, v1. Source of truth: docs/DASHBOARD.md.

export const PROVIDERS = ['gemini', 'chatgpt', 'copilot', 'grok'] as const;
export type ProviderId = (typeof PROVIDERS)[number];

export const PROVIDER_LABELS: Record<ProviderId, string> = {
  gemini: 'Gemini',
  chatgpt: 'ChatGPT',
  copilot: 'Copilot',
  grok: 'Grok',
};

export const ASPECT_RATIOS = ['1:1', '4:5', '3:4', '2:3', '9:16', '5:4', '4:3', '3:2', '16:9', '21:9'] as const;

export interface User {
  id: number;
  username: string;
  email: string;
  display_name: string;
  date_joined: string;
}

export interface AuthResponse {
  token: string;
  user: User;
}

export type ProviderState = 'ready' | 'signed_out' | 'no_tab' | 'busy' | 'error' | 'unknown';

export interface ProviderStatus {
  provider: ProviderId;
  state: ProviderState;
  detail: string;
  updated_at: string;
}

export interface Device {
  id: number;
  name: string;
  token_prefix: string;
  created_at: string;
  last_seen_at: string | null;
  online: boolean;
  client_version: string;
  providers: ProviderStatus[];
}

/** Answer to create and rotate-token. The token is only ever shown here. */
export interface DeviceWithToken {
  device: Device;
  token: string;
}

export type GenerationStatus = 'queued' | 'sent' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export const GENERATION_STATUSES: GenerationStatus[] = ['queued', 'sent', 'running', 'succeeded', 'failed', 'cancelled'];
export const TERMINAL_STATUSES: ReadonlySet<GenerationStatus> = new Set(['succeeded', 'failed', 'cancelled']);

export type GenerationSource = 'web' | 'local';
/** Empty when the PC reported no known method. */
export type CaptureMethod = 'download' | 'original' | 'url-upgrade' | 'displayed' | '';

export interface GeneratedImage {
  id: number;
  url: string;
  width: number;
  height: number;
  mime_type: string;
  size_bytes: number;
  method: CaptureMethod;
  created_at: string;
}

export interface Generation {
  id: number;
  /** null once the device has been deleted. */
  device: number | null;
  provider: ProviderId;
  prompt: string;
  aspect_ratio: string;
  source: GenerationSource;
  status: GenerationStatus;
  error_code: string;
  error_message: string;
  reply_text: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  images: GeneratedImage[];
}

export interface GenerationFilters {
  provider?: ProviderId | '';
  status?: GenerationStatus | '';
  device?: number | '';
  source?: GenerationSource | '';
  search?: string;
  page?: number;
}

export interface NewGeneration {
  device: number;
  provider: ProviderId;
  prompt: string;
  aspect_ratio?: string;
  prompt_template?: number;
}

export interface PromptFilters {
  search?: string;
  tag?: string;
  provider?: ProviderId | '';
}

export interface PromptTemplate {
  id: number;
  title: string;
  text: string;
  provider: ProviderId | '';
  tags: string[];
  created_at: string;
  updated_at: string;
}

export type PromptInput = Pick<PromptTemplate, 'title' | 'text' | 'provider' | 'tags'>;

export interface Paginated<T> {
  count: number;
  next: string | null;
  previous: string | null;
  results: T[];
}

export const PAGE_SIZE = 25;
