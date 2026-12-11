/* The marks of sequences (`mark "smoke on"`, D63) on the time plots: loaded for the range a plot
   shows (GET /api/marks), and each new one as it happens (event sequence.mark). Shared by all
   plots; a plot draws them as thin lines with the text in its readout. */
import { api } from '../api/client';
import { onEvent, serverNow } from '../store/live';

export interface Mark {
  /** s since 1970 */
  t: number;
  text: string;
  sequence: string | null;
}

const byTime = new Map<number, Mark>(); // by the mark's time in µs: loaded twice, kept once
let sorted: Mark[] = [];
/** The range in s whose marks are here (its end Infinity: up to now, new ones come as events). */
let loaded: [number, number] | null = null;
let busy = false;
/** Changes when marks come or go: plots draw again. */
export let marksVersion = 0;

/** Adds marks (t in µs): each is kept once, by its time. */
function add(list: { t: number; text: string; sequence: string | null }[]): void {
  for (const m of list) byTime.set(m.t, { t: m.t / 1e6, text: m.text, sequence: m.sequence });
  sorted = [...byTime.values()].sort((a, b) => a.t - b.t);
  marksVersion++;
}

/** The marks between t0 and t1 (s). */
export function marksIn(t0: number, t1: number): Mark[] {
  return sorted.filter((m) => m.t >= t0 && m.t <= t1);
}

/** Loads the marks of [t0, t1] (s) unless they are here already. */
export function ensureMarks(t0: number, t1: number): void {
  if (busy || (loaded && t0 >= loaded[0] && t1 <= loaded[1])) return;
  // one range: what is loaded and what is asked for (marks are few)
  const a = Math.max(0, Math.min(t0, loaded?.[0] ?? t0));
  const now = serverNow();
  const b = Math.min(now, Math.max(t1, loaded && Number.isFinite(loaded[1]) ? loaded[1] : t1));
  busy = true;
  api
    .get('/api/marks', { query: { t0: Math.floor(a * 1e6), t1: Math.ceil(b * 1e6) } })
    .then((r) => {
      add(r.marks as { t: number; text: string; sequence: string | null }[]);
      // only where the list is complete: with too many marks the older ones were left out, and a
      // plot zoomed in there loads them then
      loaded = [Math.max(a, (r as { from: number }).from / 1e6), b >= now - 1 ? Infinity : b];
    })
    .catch(() => undefined)
    .finally(() => {
      busy = false;
    });
}

/** A (new) connection to the Pi: marks made while this screen was away came as no event, so
    the range loaded "up to now" is loaded again when a plot next asks for it. */
export function marksAfterReconnect(): void {
  loaded = null;
}

onEvent('sequence.mark', (d) => {
  if (typeof d.t === 'number' && typeof d.text === 'string') add([{ t: d.t, text: d.text, sequence: typeof d.sequence === 'string' ? d.sequence : null }]);
});
