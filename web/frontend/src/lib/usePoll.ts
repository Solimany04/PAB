'use client';

import { useEffect, useRef } from 'react';

/**
 * Calls `fn` every `ms` while `active` and the tab is visible. A fallback for
 * the /ws/events/ stream, and the only update source in demo mode.
 */
export function usePoll(fn: () => void, ms: number, active: boolean) {
  const saved = useRef(fn);
  useEffect(() => {
    saved.current = fn;
  }, [fn]);
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') saved.current();
    }, ms);
    return () => clearInterval(id);
  }, [ms, active]);
}
