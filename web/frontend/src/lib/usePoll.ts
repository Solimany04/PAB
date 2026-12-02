'use client';

import { useEffect, useRef } from 'react';

/**
 * Calls `fn` every `ms` while `active` and the tab is visible. Stands in for
 * the planned /ws/events/ stream until the backend ships it.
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
