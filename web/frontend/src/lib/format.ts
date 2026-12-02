import { PROVIDER_LABELS, type ProviderId } from './api/types';

export function providerLabel(id: string): string {
  return PROVIDER_LABELS[id as ProviderId] ?? id;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '';
  return new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

/** "just now", "5 min ago", "3 h ago", then a date. */
export function timeAgo(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return 'never';
  const seconds = Math.round((now - Date.parse(iso)) / 1000);
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return new Date(iso).toLocaleDateString(undefined, { dateStyle: 'medium' });
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function durationBetween(start: string | null, end: string | null): string {
  if (!start || !end) return '';
  const seconds = Math.max(0, Math.round((Date.parse(end) - Date.parse(start)) / 1000));
  return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min ${seconds % 60} s`;
}

export const STATUS_LABELS: Record<string, string> = {
  queued: 'Queued',
  sent: 'Sent to PC',
  running: 'Generating',
  succeeded: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

export const PROVIDER_STATE_LABELS: Record<string, string> = {
  ready: 'Ready',
  signed_out: 'Signed out',
  no_tab: 'No tab',
  busy: 'Busy',
  error: 'Error',
  unknown: 'Unknown',
};

export const METHOD_LABELS: Record<string, string> = {
  download: 'Full size (site download)',
  original: 'Full size (original file)',
  'url-upgrade': 'Full size (URL upgrade)',
  displayed: 'Displayed copy',
  '': 'Capture method not reported',
};

/** "product, studio ,product" -> ["product", "studio"] */
export function parseTags(value: string): string[] {
  return [...new Set(value.split(',').map((t) => t.trim()).filter(Boolean))];
}
