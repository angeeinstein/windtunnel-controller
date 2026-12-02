import { useCallback, useEffect, useState } from 'react';
import { useLive } from '../store/live';

/** Re-render every `ms` milliseconds; returns Date.now(). */
export function useNow(ms = 1000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const iv = window.setInterval(() => setNow(Date.now()), ms);
    return () => window.clearInterval(iv);
  }, [ms]);
  return now;
}

/** True while the admin PIN unlock is valid; re-renders when it runs out. */
export function useAdmin(): boolean {
  const until = useLive((s) => s.adminUntil);
  const [, force] = useState(0);
  const admin = until > Date.now();
  useEffect(() => {
    if (!admin) return;
    const tm = window.setTimeout(() => force((x) => x + 1), until - Date.now() + 50);
    return () => window.clearTimeout(tm);
  }, [admin, until]);
  return admin;
}

/** Current route from the location hash (#tunnel, #data, …). */
export function useHashRoute(def: string): string {
  const get = () => (location.hash || `#${def}`).slice(1).split('?')[0];
  const [r, setR] = useState(get);
  useEffect(() => {
    const f = () => setR(get());
    window.addEventListener('hashchange', f);
    return () => window.removeEventListener('hashchange', f);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return r;
}

/** Load something once (and again when `deps` change); returns [data, reload]. */
export function useLoad<T>(fn: () => Promise<T>, deps: unknown[] = []): [T | null, () => void, string] {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState('');
  const [n, setN] = useState(0);
  useEffect(() => {
    let alive = true;
    fn()
      .then((d) => {
        if (alive) {
          setData(d);
          setErr('');
        }
      })
      .catch((e: unknown) => alive && setErr(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [n, ...deps]);
  const reload = useCallback(() => setN((x) => x + 1), []);
  return [data, reload, err];
}
