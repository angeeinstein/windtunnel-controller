import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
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

/** Current route from the location hash: its first part (#tunnel, #sequences?run=3 → sequences,
    #help/nodes/adding-a-node → help). */
export function useHashRoute(def: string): string {
  const get = () => (location.hash || `#${def}`).slice(1).split(/[?/#]/)[0];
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

/** A log box that follows new lines while the reader is at its end, as terminals and CI logs do:
    scrolled up, it stays where it is (to read or copy); scrolled back to the end, it follows
    again. Pass what is shown (e.g. the number of lines) as `content`. */
export function useFollowLog<T extends HTMLElement>(content: unknown): { ref: RefObject<T | null>; onScroll: () => void } {
  const ref = useRef<T>(null);
  const follow = useRef(true);
  const onScroll = useCallback(() => {
    const el = ref.current;
    if (el) follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [content]);
  return { ref, onScroll };
}

/** Copies text to the clipboard, also on http:// where the Clipboard API is missing. */
export async function copyText(text: string): Promise<void> {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  const area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.position = 'fixed';
  area.style.opacity = '0';
  document.body.appendChild(area);
  area.select();
  try {
    if (!document.execCommand('copy')) throw new Error('The browser did not copy.');
  } finally {
    area.remove();
  }
}
