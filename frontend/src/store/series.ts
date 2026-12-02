/* Time-series buffers for the plots.

   Every channel a plot shows has one Series, shared by all plots. A Series is a sorted list of
   non-overlapping blocks:
   * raw blocks hold live samples from the WebSocket subscription (one point per sample);
   * history blocks hold min/mean/max buckets from GET /api/history (seeding, panning back,
     filling gaps after a reconnect).
   Each block keeps a min/max summary per CHUNK entries, so a plot of one hour of a 100 Hz
   channel draws from ~5 600 summaries instead of 360 000 samples (level of detail). */
import { api } from '../api/client';
import type { Bucket } from '../api/models';
import type { WsSample } from '../api/ws';
import { serverNow } from './live';

export const CHUNK = 64;
const SHIFT = 6; // log2(CHUNK)
const RAW_MAX = 1 << 19; // ~87 min at 100 Hz per raw block
const MAX_TOTAL = 1_500_000; // entries per series before the oldest blocks are dropped

export class Block {
  readonly raw: boolean;
  /** bucket width in s (0 for raw samples) */
  readonly res: number;
  t: Float64Array;
  lo: Float32Array;
  hi: Float32Array;
  mid: Float32Array;
  n = 0;
  sLo: Float32Array;
  sHi: Float32Array;
  sMid: Float32Array;
  sCnt: Uint8Array;

  constructor(raw: boolean, res: number, cap: number) {
    this.raw = raw;
    this.res = res;
    this.t = new Float64Array(cap);
    this.lo = new Float32Array(cap);
    this.hi = new Float32Array(cap);
    this.mid = new Float32Array(cap);
    const c = (cap >> SHIFT) + 1;
    this.sLo = new Float32Array(c);
    this.sHi = new Float32Array(c);
    this.sMid = new Float32Array(c);
    this.sCnt = new Uint8Array(c);
  }

  get cap(): number {
    return this.t.length;
  }
  get first(): number {
    return this.t[0];
  }
  get last(): number {
    return this.t[this.n - 1];
  }

  private grow(cap: number): void {
    const cp = <T extends Float64Array | Float32Array | Uint8Array>(a: T, len: number): T => {
      const b = new (a.constructor as { new (n: number): T })(len);
      b.set(a.subarray(0, Math.min(a.length, len)));
      return b;
    };
    this.t = cp(this.t, cap);
    this.lo = cp(this.lo, cap);
    this.hi = cp(this.hi, cap);
    this.mid = cp(this.mid, cap);
    const c = (cap >> SHIFT) + 1;
    this.sLo = cp(this.sLo, c);
    this.sHi = cp(this.sHi, c);
    this.sMid = cp(this.sMid, c);
    this.sCnt = cp(this.sCnt, c);
  }

  push(t: number, lo: number, hi: number, mid: number): void {
    if (this.n === this.cap) this.grow(Math.max(16, this.cap * 2));
    const i = this.n++;
    this.t[i] = t;
    this.lo[i] = lo;
    this.hi[i] = hi;
    this.mid[i] = mid;
    const c = i >> SHIFT;
    if ((i & (CHUNK - 1)) === 0) {
      this.sLo[c] = Infinity;
      this.sHi[c] = -Infinity;
      this.sMid[c] = NaN;
      this.sCnt[c] = 0;
    }
    if (mid === mid) {
      if (lo < this.sLo[c]) this.sLo[c] = lo;
      if (hi > this.sHi[c]) this.sHi[c] = hi;
      this.sMid[c] = mid;
      this.sCnt[c]++;
    }
  }

  /** First index with t >= x. */
  lower(x: number): number {
    let a = 0;
    let b = this.n;
    while (a < b) {
      const m = (a + b) >> 1;
      if (this.t[m] < x) a = m + 1;
      else b = m;
    }
    return a;
  }

  /** Copy of entries [i, j). */
  slice(i: number, j: number): Block {
    const b = new Block(this.raw, this.res, Math.max(16, j - i));
    for (let k = i; k < j; k++) b.push(this.t[k], this.lo[k], this.hi[k], this.mid[k]);
    return b;
  }
}

export interface SeriesStats {
  n: number;
  mean: number;
  sd: number;
  min: number;
  max: number;
  /** true when part of the range comes from history buckets (values are then approximate) */
  approx: boolean;
}

interface Interval {
  a: number;
  b: number;
  res: number;
}

export class Series {
  readonly key: string;
  blocks: Block[] = [];
  live: Block | null = null;
  cover: Interval[] = [];
  pending: Interval[] = [];
  retryAfter = 0;

  constructor(key: string) {
    this.key = key;
  }

  appendLive(rows: WsSample[]): boolean {
    let changed = false;
    for (const r of rows) {
      const t = r[0] / 1e6;
      const st = r[2];
      const v = r[1] === null || (st !== 0 && st !== 1) ? NaN : r[1];
      let L = this.live;
      if (!L) {
        this.trimHistFrom(t);
        L = this.live = new Block(true, 0, 1024);
        this.blocks.push(L);
      } else if (L.n && t <= L.last) continue;
      else if (L.n >= RAW_MAX) {
        this.cover.push({ a: L.first, b: L.last, res: 0 });
        L = this.live = new Block(true, 0, 1024);
        this.blocks.push(L);
        this.evict();
      }
      L.push(t, v, v, v);
      changed = true;
    }
    return changed;
  }

  /** The live subscription ended (unsubscribed or connection lost). */
  sealLive(): void {
    const L = this.live;
    if (L) {
      if (L.n) this.cover.push({ a: L.first, b: L.last, res: 0 });
      else this.blocks = this.blocks.filter((b) => b !== L);
      this.live = null;
    }
  }

  private trimHistFrom(t: number): void {
    const out: Block[] = [];
    for (const b of this.blocks) {
      if (b.raw || b.n === 0 || b.last < t) out.push(b);
      else {
        const i = b.lower(t);
        if (i > 0) out.push(b.slice(0, i));
      }
    }
    this.blocks = out;
  }

  private inRaw(t: number): boolean {
    for (const b of this.blocks) {
      if (!b.raw || !b.n) continue;
      if (t >= b.first && (b === this.live || t <= b.last)) return true;
    }
    return false;
  }

  insertHist(a: number, b: number, res: number, rows: Bucket[]): void {
    const out: Block[] = [];
    for (const blk of this.blocks) {
      if (blk.raw || blk.n === 0 || blk.last < a || blk.first > b) {
        if (blk.n || blk === this.live) out.push(blk);
        continue;
      }
      const i = blk.lower(a);
      let j = blk.lower(b);
      while (j < blk.n && blk.t[j] <= b) j++;
      if (i > 0) out.push(blk.slice(0, i));
      if (j < blk.n) out.push(blk.slice(j, blk.n));
    }
    const nb = new Block(false, res, Math.max(16, rows.length));
    for (const r of rows) {
      const t = r[0] / 1e6;
      if (t < a || t > b || this.inRaw(t)) continue;
      if (nb.n && t <= nb.last) continue;
      const mid = r[2] ?? NaN;
      nb.push(t, r[1] ?? mid, r[3] ?? mid, mid);
    }
    if (nb.n) out.push(nb);
    out.sort((x, y) => (x.n ? x.first : Infinity) - (y.n ? y.first : Infinity));
    this.blocks = out;
    // Finer history in [a, b] was replaced by this coarser block: it is no longer loaded there, so a
    // later zoom-in fetches the detail again. (Raw blocks are never replaced: res 0 stays.)
    this.cover = this.cover.flatMap((c) => {
      if (c.res === 0 || c.res >= res || c.b < a || c.a > b) return [c];
      const parts: Interval[] = [];
      if (c.a < a) parts.push({ a: c.a, b: a, res: c.res });
      if (c.b > b) parts.push({ a: b, b: c.b, res: c.res });
      return parts;
    });
    this.cover.push({ a, b, res });
    if (this.cover.length > 300) this.cover.splice(0, this.cover.length - 300);
    this.evict();
  }

  private evict(): void {
    let total = this.blocks.reduce((s, b) => s + b.n, 0);
    while (total > MAX_TOTAL && this.blocks.length > 1 && this.blocks[0] !== this.live) {
      const b = this.blocks.shift()!;
      total -= b.n;
      const cut = this.blocks[0]?.n ? this.blocks[0].first : Infinity;
      this.cover = this.cover.filter((c) => c.b >= cut).map((c) => ({ ...c, a: Math.max(c.a, cut) }));
    }
  }

  /** Parts of [a, b] not yet loaded at resolution maxRes or better. */
  uncovered(a: number, b: number, maxRes: number, tol: number): [number, number][] {
    const iv: { a: number; b: number }[] = [];
    for (const c of this.cover) if (c.res <= maxRes) iv.push(c);
    for (const c of this.pending) if (c.res <= maxRes) iv.push(c);
    for (const blk of this.blocks) if (blk.raw && blk.n) iv.push({ a: blk.first, b: blk === this.live ? Infinity : blk.last });
    iv.sort((x, y) => x.a - y.a);
    const gaps: [number, number][] = [];
    let cur = a;
    for (const x of iv) {
      if (x.b < cur) continue;
      if (x.a > cur + tol) gaps.push([cur, Math.min(x.a, b)]);
      cur = Math.max(cur, x.b);
      if (cur >= b) break;
    }
    if (cur < b - tol) gaps.push([cur, b]);
    return gaps.filter(([x, y]) => y - x > tol);
  }

  firstTime(): number | null {
    for (const b of this.blocks) if (b.n) return b.first;
    return null;
  }

  /** Nearest value (bucket mean) to t within tol seconds. */
  valueAt(t: number, tol: number): number {
    let best = NaN;
    let bd = tol;
    for (const b of this.blocks) {
      if (!b.n || b.last < t - tol || b.first > t + tol) continue;
      const i = b.lower(t);
      for (const j of [i - 1, i]) {
        if (j < 0 || j >= b.n) continue;
        const d = Math.abs(b.t[j] - t);
        if (d <= bd) {
          bd = d;
          best = b.mid[j];
        }
      }
    }
    return best;
  }

  /** min/max of the values in [t0, t1] (uses the chunk summaries for long ranges). */
  minMax(t0: number, t1: number): [number, number] {
    let mn = Infinity;
    let mx = -Infinity;
    for (const b of this.blocks) {
      if (!b.n || b.last < t0 || b.first > t1) continue;
      const i0 = b.lower(t0);
      const i1 = b.lower(t1 + 1e-9);
      if (i1 - i0 > CHUNK * 8) {
        const c0 = (i0 >> SHIFT) + 1;
        const c1 = (i1 >> SHIFT) - 1;
        for (let i = i0; i < Math.min(i1, c0 << SHIFT); i++) {
          const lo = b.lo[i];
          const hi = b.hi[i];
          if (lo === lo && lo < mn) mn = lo;
          if (hi === hi && hi > mx) mx = hi;
        }
        for (let c = c0; c <= c1; c++) {
          if (!b.sCnt[c]) continue;
          if (b.sLo[c] < mn) mn = b.sLo[c];
          if (b.sHi[c] > mx) mx = b.sHi[c];
        }
        for (let i = Math.max(i0, (c1 + 1) << SHIFT); i < i1; i++) {
          const lo = b.lo[i];
          const hi = b.hi[i];
          if (lo === lo && lo < mn) mn = lo;
          if (hi === hi && hi > mx) mx = hi;
        }
      } else {
        for (let i = i0; i < i1; i++) {
          const lo = b.lo[i];
          const hi = b.hi[i];
          if (lo === lo && lo < mn) mn = lo;
          if (hi === hi && hi > mx) mx = hi;
        }
      }
    }
    return [mn, mx];
  }

  stats(t0: number, t1: number): SeriesStats {
    let n = 0;
    let s = 0;
    let s2 = 0;
    let mn = Infinity;
    let mx = -Infinity;
    let approx = false;
    for (const b of this.blocks) {
      if (!b.n || b.last < t0 || b.first > t1) continue;
      const i0 = b.lower(t0);
      const i1 = b.lower(t1 + 1e-9);
      for (let i = i0; i < i1; i++) {
        const v = b.mid[i];
        if (v !== v) continue;
        n++;
        s += v;
        s2 += v * v;
        if (b.lo[i] < mn) mn = b.lo[i];
        if (b.hi[i] > mx) mx = b.hi[i];
      }
      if (!b.raw && i1 > i0) approx = true;
    }
    if (!n) return { n: 0, mean: NaN, sd: NaN, min: NaN, max: NaN, approx };
    const m = s / n;
    return { n, mean: m, sd: Math.sqrt(Math.max(0, s2 / n - m * m)), min: mn, max: mx, approx };
  }
}

const MAX_SUBSCRIPTIONS = 32;
/** Channels per GET /api/history request (the backend's MAX_HISTORY_CHANNELS). */
const HISTORY_BATCH = 32;

class SeriesStore {
  private map = new Map<string, Series>();
  private refs = new Map<string, number>();
  private subTimer: number | undefined;
  private subscribed = new Set<string>();
  /** Start of the recorded data (s), from GET /api/storage; plots cannot pan before it. */
  dataFirst: number | null = null;
  /** Bumped on every change; plots redraw when it moves. */
  version = 0;
  onSubscriptions: (keys: string[]) => void = () => undefined;

  get(key: string): Series {
    let s = this.map.get(key);
    if (!s) this.map.set(key, (s = new Series(key)));
    return s;
  }

  /** Keep the keys subscribed while a plot shows them. Returns the release function. */
  use(keys: string[]): () => void {
    for (const k of keys) this.refs.set(k, (this.refs.get(k) ?? 0) + 1);
    this.scheduleSubs();
    return () => {
      for (const k of keys) {
        const n = (this.refs.get(k) ?? 1) - 1;
        if (n <= 0) this.refs.delete(k);
        else this.refs.set(k, n);
      }
      this.scheduleSubs();
    };
  }

  private scheduleSubs(): void {
    window.clearTimeout(this.subTimer);
    this.subTimer = window.setTimeout(() => {
      const keys = [...this.refs.keys()].slice(0, MAX_SUBSCRIPTIONS);
      const next = new Set(keys);
      for (const k of this.subscribed) if (!next.has(k)) this.map.get(k)?.sealLive();
      this.subscribed = next;
      this.onSubscriptions(keys);
    }, 30);
  }

  subscribedKeys(): string[] {
    return [...this.subscribed];
  }

  appendLive(ch: Record<string, WsSample[]>): void {
    let changed = false;
    for (const [k, rows] of Object.entries(ch)) {
      if (!this.subscribed.has(k)) continue;
      changed = this.get(k).appendLive(rows) || changed;
    }
    if (changed) this.version++;
  }

  connectionLost(): void {
    for (const s of this.map.values()) s.sealLive();
  }

  connectionOpened(): void {
    void this.refreshSpan();
  }

  /** The Pi's clock stepped back: live data no longer lines up in time. Plots reload from storage. */
  clockChanged(): void {
    this.map.clear();
    this.version++;
    void this.refreshSpan();
  }

  async refreshSpan(): Promise<void> {
    try {
      const st = await api.get('/api/storage');
      if (st.first) this.dataFirst = st.first / 1e6;
    } catch {
      /* keep the old value */
    }
  }

  /** Load history so that [a, b] is covered at about `res` seconds per point for the keys. */
  ensure(keys: string[], a: number, b: number, res: number): void {
    const now = serverNow();
    b = Math.min(b, now);
    if (this.dataFirst !== null) a = Math.max(a, this.dataFirst);
    if (b - a < 0.5) return;
    res = Math.max(res, 0.01);
    const tol = Math.max(res * 3, 1);
    let lo = Infinity;
    let hi = -Infinity;
    const need: Series[] = [];
    for (const k of keys) {
      const s = this.get(k);
      if (Date.now() < s.retryAfter) continue;
      const gaps = s.uncovered(a, b, res * 2, tol);
      if (!gaps.length) continue;
      need.push(s);
      lo = Math.min(lo, gaps[0][0]);
      hi = Math.max(hi, gaps[gaps.length - 1][1]);
    }
    if (!need.length) return;
    // a little extra on both sides, so small pans do not trigger another request
    const pad = Math.min((hi - lo) * 0.1, 600);
    lo = Math.max(this.dataFirst ?? -Infinity, lo - pad);
    hi = Math.min(now, hi + pad);
    const points = Math.max(10, Math.min(10000, Math.ceil((hi - lo) / res)));
    for (let i = 0; i < need.length; i += HISTORY_BATCH) this.loadHistory(need.slice(i, i + HISTORY_BATCH), lo, hi, points);
  }

  private loadHistory(batch: Series[], lo: number, hi: number, points: number): void {
    const bres = (hi - lo) / points;
    const iv = { a: lo, b: hi, res: bres };
    for (const s of batch) s.pending.push(iv);
    const drop = () => batch.forEach((s) => (s.pending = s.pending.filter((p) => p !== iv)));
    api
      .get('/api/history', {
        query: { ch: batch.map((s) => s.key).join(','), t0: Math.floor(lo * 1e6), t1: Math.ceil(hi * 1e6), points },
      })
      .then((r) => {
        drop();
        for (const s of batch) {
          const rows = r.series[s.key];
          // A channel missing from the answer is not loaded: try again later rather than show a gap.
          if (rows) s.insertHist(lo, hi, bres, rows);
          else s.retryAfter = Date.now() + 5000;
        }
        this.version++;
      })
      .catch(() => {
        drop();
        for (const s of batch) s.retryAfter = Date.now() + 5000;
      });
  }
}

export const seriesStore = new SeriesStore();
