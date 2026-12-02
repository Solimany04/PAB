'use client';

// Live updates from /ws/events/ (docs/DASHBOARD.md, "Browser events").
// Browsers can't set WebSocket headers, so each connection first asks for a
// one-time ticket (valid 60 s) and passes it in the query string.
// Pages still poll as a fallback, so a missing stream only costs freshness.

import { useEffect, useRef } from 'react';
import { API_URL, api, resolveApiUrl, type Device, type Generation } from './api';

export type DashboardEvent =
  | { type: 'device.updated'; device: Device }
  | { type: 'generation.updated'; generation: Generation };

/** ws(s)://<host>/ws/events/?ticket=..., from the REST base URL. */
export function eventsUrl(apiUrl: string, ticket: string): string {
  const url = new URL(apiUrl);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = '/ws/events/';
  url.search = `?ticket=${encodeURIComponent(ticket)}`;
  return url.toString();
}

/** Makes image URLs in a pushed generation absolute (they can be paths in events). */
export function normalizeEvent(event: DashboardEvent, base = API_URL): DashboardEvent {
  if (event.type !== 'generation.updated' || !event.generation?.images) return event;
  return {
    ...event,
    generation: { ...event.generation, images: event.generation.images.map((i) => ({ ...i, url: resolveApiUrl(i.url, base) })) },
  };
}

/** Backoff for reconnects: 1 s, 2 s, 4 s ... up to 60 s, with jitter. */
export function backoff(attempt: number, random = Math.random): number {
  const base = Math.min(60_000, 1000 * 2 ** attempt);
  return Math.round(base * (0.75 + random() * 0.5));
}

export function useDashboardEvents(onEvent: (event: DashboardEvent) => void, enabled = true) {
  const handler = useRef(onEvent);
  useEffect(() => {
    handler.current = onEvent;
  }, [onEvent]);

  useEffect(() => {
    // The mock has no event stream; polling covers it.
    if (!enabled || api.mode === 'all' || typeof WebSocket === 'undefined') return;
    let socket: WebSocket | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let stopped = false;

    const schedule = () => {
      if (!stopped) timer = setTimeout(connect, backoff(attempt++));
    };

    async function connect() {
      let ticket: string;
      try {
        ticket = await api.auth.wsTicket();
      } catch {
        schedule();
        return;
      }
      if (stopped) return;
      socket = new WebSocket(eventsUrl(API_URL, ticket));
      socket.onopen = () => {
        attempt = 0;
      };
      socket.onmessage = (message) => {
        try {
          const event = JSON.parse(String(message.data)) as DashboardEvent;
          if (event && typeof event.type === 'string') handler.current(normalizeEvent(event));
        } catch {
          // ignore malformed frames
        }
      };
      socket.onclose = () => {
        socket = null;
        schedule();
      };
    }

    void connect();
    return () => {
      stopped = true;
      clearTimeout(timer);
      socket?.close();
    };
  }, [enabled]);
}
