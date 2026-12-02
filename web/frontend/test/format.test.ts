import { describe, expect, it } from 'vitest';
import { durationBetween, formatBytes, parseTags, timeAgo } from '@/lib/format';
import { safeNext } from '@/lib/auth';
import { backoff, eventsUrl, normalizeEvent } from '@/lib/events';

describe('format helpers', () => {
  it('formats relative times', () => {
    const now = Date.parse('2026-12-02T12:00:00Z');
    expect(timeAgo(null, now)).toBe('never');
    expect(timeAgo('2026-12-02T11:59:50Z', now)).toBe('just now');
    expect(timeAgo('2026-12-02T11:55:00Z', now)).toBe('5 min ago');
    expect(timeAgo('2026-12-02T09:00:00Z', now)).toBe('3 h ago');
  });

  it('formats sizes and durations', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB');
    expect(durationBetween('2026-12-02T12:00:00Z', '2026-12-02T12:01:05Z')).toBe('1 min 5 s');
    expect(durationBetween(null, '2026-12-02T12:00:00Z')).toBe('');
  });

  it('parses comma separated tags', () => {
    expect(parseTags(' a, b ,,a ')).toEqual(['a', 'b']);
  });
});

describe('safeNext', () => {
  it('only allows same-site paths', () => {
    expect(safeNext('/devices')).toBe('/devices');
    expect(safeNext('https://evil.example')).toBe('/gallery');
    expect(safeNext('//evil.example')).toBe('/gallery');
    expect(safeNext('/\\evil.example')).toBe('/gallery');
    expect(safeNext(null)).toBe('/gallery');
  });
});

describe('events', () => {
  it('builds the events URL from the API URL', () => {
    expect(eventsUrl('https://pab.example.com/api/v1', 'a b')).toBe('wss://pab.example.com/ws/events/?ticket=a%20b');
    expect(eventsUrl('http://localhost:8000/api/v1/', 't')).toBe('ws://localhost:8000/ws/events/?ticket=t');
  });

  it('backs off exponentially up to 60 s with jitter', () => {
    expect(backoff(0, () => 0.5)).toBe(1000);
    expect(backoff(3, () => 0.5)).toBe(8000);
    expect(backoff(10, () => 0.5)).toBe(60000);
    expect(backoff(0, () => 0)).toBe(750);
  });

  it('makes image paths in pushed generations absolute', () => {
    const event = normalizeEvent(
      { type: 'generation.updated', generation: { id: 1, images: [{ id: 2, url: '/api/v1/images/2/file/?s=x' }] } as never },
      'http://localhost:8000/api/v1',
    );
    expect(event.type === 'generation.updated' && event.generation.images[0].url).toBe('http://localhost:8000/api/v1/images/2/file/?s=x');
  });
});
