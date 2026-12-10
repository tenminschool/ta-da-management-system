import { useEffect, useState } from "react";

/**
 * Filters and other screen choices that should survive opening a claim and coming back. They are
 * kept for this browser tab only (sessionStorage), under `filters:` keys that sign-out clears.
 */
export function useSticky<T>(key: string, initial: T) {
  const storageKey = `filters:${key}`;
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = sessionStorage.getItem(storageKey);
      return raw !== null ? (JSON.parse(raw) as T) : initial;
    } catch {
      return initial;
    }
  });
  useEffect(() => {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(value));
    } catch { /* private mode or full: filters just don't stick */ }
  }, [storageKey, value]);
  return [value, setValue] as const;
}

/** Remembers where a list was scrolled to when a claim was opened from it. */
export function rememberScroll(key: string) {
  try { sessionStorage.setItem(`filters:${key}:scroll`, String(window.scrollY)); } catch { /* ignore */ }
}

/** Scrolls back to where the list was, once, after it has loaded. */
export function restoreScroll(key: string) {
  try {
    const y = Number(sessionStorage.getItem(`filters:${key}:scroll`));
    sessionStorage.removeItem(`filters:${key}:scroll`);
    if (y > 0) requestAnimationFrame(() => window.scrollTo({ top: y }));
  } catch { /* ignore */ }
}

/** Forgets every remembered filter, e.g. on sign-out. */
export function clearSticky() {
  try {
    for (const k of Object.keys(sessionStorage)) if (k.startsWith("filters:")) sessionStorage.removeItem(k);
  } catch { /* ignore */ }
}
