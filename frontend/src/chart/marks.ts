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
/** The ranges in s whose marks are all here, sorted, not overlapping (the last one may end at
    Infinity: up to now, new ones come as events). */
let loaded: [number, number][] = [];
/** Ranges asked for without margins that held more marks than one answer carries (the newest
    came): [start, end (Infinity: up to now), width when asked]. Asked again only when a plot
    zooms in further, where fewer marks are in view. */
let crowded: [number, number, number][] = [];
let busy = false;
/** The latest range asked for while a request was on its way: asked for when that one ends
    (a plot that stopped moving does not ask again by itself). */
let waiting: [number, number] | null = null;
/** Counts the connections to the Pi: an answer from before a reconnect is not used. */
let generation = 0;
/** Changes when marks come or go: plots draw again. */
export let marksVersion = 0;

/** Adds marks (t in µs): each is kept once, by its time. */
function add(list: { t: number; text: string; sequence: string | null }[]): void {
  for (const m of list) byTime.set(m.t, { t: m.t / 1e6, text: m.text, sequence: m.sequence });
  sorted = [...byTime.values()].sort((a, b) => a.t - b.t);
  marksVersion++;
}

/** Adds [a, b] to the loaded ranges, joining those that touch. */
function cover(a: number, b: number): void {
  const all = [...loaded, [a, b] as [number, number]].sort((x, y) => x[0] - y[0]);
  const out: [number, number][] = [];
  for (const r of all) {
    const last = out[out.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else out.push([r[0], r[1]]);
  }
  loaded = out;
}

/** The marks between t0 and t1 (s). */
export function marksIn(t0: number, t1: number): Mark[] {
  return sorted.filter((m) => m.t >= t0 && m.t <= t1);
}

/** Loads the marks of [t0, t1] (s) unless they are here already: the range in view and half of
    it on either side, so a little panning needs no new request. */
export function ensureMarks(t0: number, t1: number): void {
  if (loaded.some(([a, b]) => t0 >= a && t1 <= b)) return;
  if (busy) {
    waiting = [t0, t1];
    return;
  }
  const span = Math.max(t1 - t0, 1);
  if (crowded.some(([a, b, width]) => t0 >= a && t1 <= b && width <= 3 * span)) return;
  request(t0, t1, span / 2);
}

/** Asks the Pi for the marks of [t0, t1] and `margin` s on either side (false: nothing to ask). */
function request(t0: number, t1: number, margin: number): boolean {
  const now = serverNow();
  const a = Math.max(0, t0 - margin);
  const b = Math.min(now, t1 + margin);
  if (b <= a) return false;
  const gen = generation;
  let again = false;
  busy = true;
  api
    .get('/api/marks', { query: { t0: Math.floor(a * 1e6), t1: Math.ceil(b * 1e6) } })
    .then((r) => {
      if (gen !== generation) return; // asked before a reconnect: it may lack the newest marks
      add(r.marks as { t: number; text: string; sequence: string | null }[]);
      // complete only from `from` on: with too many marks the older ones were left out
      const from = Math.max(a, (r as { from: number }).from / 1e6);
      const end = b >= now - 1 ? Infinity : b;
      if (from > a) {
        // Crowded within the margins: the range in view is asked for alone. Crowded in view: it
        // stays as it is until the plot zooms in (one entry for any overlapping range).
        if (margin > 0 && from > t0) again = true;
        else crowded = [...crowded.filter(([x, y]) => y <= a || x >= end), [a, end, b - a]];
      }
      cover(from, end);
    })
    .catch(() => undefined)
    .finally(() => {
      busy = false;
      if (again && request(t0, t1, 0)) return;
      const next = waiting;
      waiting = null;
      if (next) ensureMarks(next[0], next[1]);
    });
  return true;
}

/** A (new) connection to the Pi: marks made while this screen was away came as no event, so
    what was loaded is loaded again when a plot next asks for it. */
export function marksAfterReconnect(): void {
  loaded = [];
  crowded = [];
  generation++;
}

onEvent('sequence.mark', (d) => {
  if (typeof d.t === 'number' && typeof d.text === 'string') add([{ t: d.t, text: d.text, sequence: typeof d.sequence === 'string' ? d.sequence : null }]);
});
