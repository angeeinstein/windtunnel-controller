/* Canvas time-series chart, ported from the mockup (wt-chart.js): live follow, pan (drag),
   zoom (pinch / wheel / buttons), tap or hover readout, double-tap back to live, min/max
   decimation per pixel column, up to two y axes grouped by unit, and the sequences' marks as
   thin lines (their text in the readout).

   Data comes from the shared series buffers (store/series.ts). Long ranges are drawn from the
   per-chunk min/max summaries, so one hour of a 100 Hz channel stays cheap on a Raspberry Pi. */
import { CHUNK, seriesStore, type Block } from '../store/series';
import { serverNow } from '../store/live';
import { cssVar } from '../lib/format';
import { ensureMarks, marksIn, marksVersion } from './marks';

const STEPS = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600];
const MIN_SPAN = 2;
const MAX_SPAN = 24 * 3600;
/** Live plots end this far before "now", so the newest samples have arrived. */
const LIVE_LAG = 0.25;

const pad2 = (n: number) => String(n).padStart(2, '0');
function tlabel(t: number, step: number): string {
  const d = new Date(t * 1000);
  return step >= 60 ? `${pad2(d.getHours())}:${pad2(d.getMinutes())}` : `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}
function niceStep(range: number, n: number): number {
  const raw = range / n;
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const f = raw / p;
  return (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * p;
}
function fmtY(v: number, step: number, dec: string): string {
  const d = Math.max(0, -Math.floor(Math.log10(step) + 1e-9));
  const s = v.toFixed(Math.min(d, 4));
  return dec === ',' ? s.replace('.', ',') : s;
}
const clamp = (x: number, a: number, b: number) => Math.min(b, Math.max(a, x));

export interface SeriesView {
  key: string;
  label: string;
  unit: string;
  factor: number;
  digits: number;
  color: string;
  dashed?: boolean;
}

export interface ChartOptions {
  series: SeriesView[];
  span?: number;
  decimal?: string;
  onView?: (c: TimeChart) => void;
}

interface Ptr {
  x: number;
  x0: number;
  y0: number;
  t: number;
  touch: boolean;
}

export class TimeChart {
  private cv: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  series: SeriesView[];
  span: number;
  live = true;
  private t1: number | null = null;
  private fixed: Record<string, [number, number]> = { '%': [0, 100] };
  private minSpan: Record<string, number> = { 'm/s': 1, 'km/h': 3.6, N: 0.05, 'N·m': 0.005, '°C': 1, Pa: 5, counts: 20 };
  private L = 52;
  private R = 14;
  private w = 300;
  private h = 150;
  private onView: (c: TimeChart) => void;
  private cursor: number | null = null;
  private ptr = new Map<number, Ptr>();
  private panning = false;
  private panT1 = 0;
  /** The view before the gesture, put back when the browser takes a touch over to scroll the page. */
  private before: { live: boolean; t1: number | null; span: number } = { live: true, t1: null, span: 0 };
  /** The gesture moved or zoomed the view (a pan or a pinch). */
  private moved = false;
  private pinch0: { dist: number; span: number; tMid: number } | null = null;
  private dirty = true;
  private dead = false;
  private ro: ResizeObserver;
  private lastDraw = 0;
  private lastEnsure = 0;
  private seenVersion = -1;
  private seenMarks = -1;
  private ensureTimer: number | undefined;
  private lastTap = 0;
  decimal: string;
  private colors: Record<string, string> = {};
  private release: () => void;

  constructor(canvas: HTMLCanvasElement, opts: ChartOptions) {
    this.cv = canvas;
    this.ctx = canvas.getContext('2d')!;
    this.series = opts.series;
    this.span = opts.span ?? 120;
    this.decimal = opts.decimal ?? '.';
    this.onView = opts.onView ?? (() => undefined);
    this.release = seriesStore.use(this.series.map((s) => s.key));
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(canvas.parentElement!);
    this.bind();
    this.resize();
    this.readColors();
    this.requestData();
    const loop = () => {
      if (this.dead) return;
      if (seriesStore.version !== this.seenVersion || marksVersion !== this.seenMarks) {
        this.seenVersion = seriesStore.version;
        this.seenMarks = marksVersion;
        this.dirty = true;
      }
      if (this.dirty || this.live) this.draw();
      if (this.live && performance.now() - this.lastEnsure > 5000) this.requestData();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  destroy(): void {
    this.dead = true;
    this.ro.disconnect();
    this.release();
    window.clearTimeout(this.ensureTimer);
  }

  /** Theme changed: re-read the CSS colours. */
  readColors(): void {
    const names = ['--fg', '--muted', '--line', '--line-2', '--panel', '--accent', '--accent-soft', ...this.series.map((s) => s.color)];
    for (const n of names) this.colors[n] = cssVar(n);
    this.dirty = true;
  }

  setSeries(s: SeriesView[]): void {
    this.release();
    this.series = s;
    this.release = seriesStore.use(s.map((x) => x.key));
    this.readColors();
    this.requestData();
    this.dirty = true;
    this.onView(this);
  }

  setSpan(s: number): void {
    const c = this.center();
    this.span = s;
    if (!this.live) this.t1 = c + s / 2;
    this.changed();
  }

  goLive(): void {
    this.live = true;
    this.t1 = null;
    this.changed();
  }

  setRange(a: number, b: number): void {
    this.live = false;
    this.span = Math.max(MIN_SPAN, b - a);
    this.t1 = b;
    this.changed();
  }

  end(): number {
    return this.live || this.t1 === null ? serverNow() - LIVE_LAG : this.t1;
  }
  start(): number {
    return this.end() - this.span;
  }
  private center(): number {
    return this.end() - this.span / 2;
  }

  private changed(): void {
    this.clampView();
    this.dirty = true;
    this.requestData();
    this.onView(this);
  }

  private clampView(): void {
    const hi = serverNow() - LIVE_LAG;
    const lo = seriesStore.dataFirst ?? hi - MAX_SPAN;
    this.span = clamp(this.span, MIN_SPAN, MAX_SPAN);
    if (!this.live && this.t1 !== null) {
      this.t1 = clamp(this.t1, lo + this.span * 0.2, hi);
      if (this.t1 >= hi - 0.05) {
        this.live = true;
        this.t1 = null;
      }
    }
  }

  zoom(f: number, atT?: number): void {
    const e = this.end();
    const a = atT ?? e - this.span / 2;
    const ns = this.span * f;
    const frac = (e - a) / this.span;
    if (this.live && atT === undefined) this.span = ns;
    else {
      this.live = false;
      this.t1 = a + frac * ns;
      this.span = ns;
    }
    this.changed();
  }

  /** Load history for the visible range (debounced). Also called by the owner on a timer. */
  requestData(): void {
    window.clearTimeout(this.ensureTimer);
    this.lastEnsure = performance.now();
    this.ensureTimer = window.setTimeout(() => {
      if (this.dead) return;
      const pw = Math.max(100, this.w - this.L - this.R);
      const t1 = this.end();
      const t0 = t1 - this.span;
      seriesStore.ensure(
        this.series.map((s) => s.key),
        t0 - this.span * 0.25,
        t1,
        this.span / pw,
      );
      ensureMarks(t0 - this.span * 0.25, t1);
    }, 150);
  }

  private resize(): void {
    const r = this.cv.parentElement!.getBoundingClientRect();
    const d = window.devicePixelRatio || 1;
    this.w = Math.max(50, r.width);
    this.h = Math.max(50, r.height);
    this.cv.width = Math.round(this.w * d);
    this.cv.height = Math.round(this.h * d);
    this.ctx.setTransform(d, 0, 0, d, 0, 0);
    this.dirty = true;
  }

  private xOf(t: number): number {
    return this.L + ((t - (this.end() - this.span)) / this.span) * (this.w - this.L - this.R);
  }
  private tOf(x: number): number {
    return this.end() - this.span + ((x - this.L) / (this.w - this.L - this.R)) * this.span;
  }

  private bind(): void {
    // Touch: the canvas has touch-action pan-y (styles: .plot canvas). A vertical swipe scrolls
    // the page, as on any page; a horizontal drag moves through time; two fingers zoom and
    // move, as in maps embedded in a page. Time only runs sideways, so a vertical swipe means
    // nothing to the chart, also on the tunnel screen. Mouse: drag, wheel, double-click.
    const cv = this.cv;
    cv.addEventListener('pointerdown', (e) => {
      cv.setPointerCapture(e.pointerId);
      if (this.ptr.size === 0) {
        this.before = { live: this.live, t1: this.t1, span: this.span };
        this.moved = false;
      }
      this.ptr.set(e.pointerId, { x: e.offsetX, x0: e.offsetX, y0: e.offsetY, t: performance.now(), touch: e.pointerType === 'touch' });
      this.panT1 = this.end();
      this.pinch0 = null;
    });
    cv.addEventListener('pointermove', (e) => {
      const p = this.ptr.get(e.pointerId);
      if (!p) {
        if (e.pointerType === 'mouse') {
          this.cursor = this.tOf(e.offsetX);
          this.dirty = true;
        }
        return;
      }
      p.x = e.offsetX;
      if (this.ptr.size === 1) {
        const dx = p.x - p.x0;
        if (!this.panning) {
          // a finger moves the chart only once the drag is clearly sideways: until then the
          // browser may still take it over to scroll the page (pointercancel)
          if (Math.abs(dx) < (p.touch ? 8 : 4)) return;
          if (p.touch && Math.abs(dx) < Math.abs(e.offsetY - p.y0)) return;
        }
        this.panning = true;
        this.moved = true;
        this.live = false;
        this.cursor = null;
        this.t1 = this.panT1 - (dx / (this.w - this.L - this.R)) * this.span;
        this.changed();
      } else if (this.ptr.size === 2) {
        const [a, b] = [...this.ptr.values()];
        const dist = Math.abs(a.x - b.x) + 1;
        const mid = (a.x + b.x) / 2;
        if (!this.pinch0) {
          this.pinch0 = { dist, span: this.span, tMid: this.tOf(mid) };
          return;
        }
        const ns = clamp(this.pinch0.span * (this.pinch0.dist / dist), MIN_SPAN, MAX_SPAN);
        this.live = false;
        this.moved = true;
        const frac = (mid - this.L) / (this.w - this.L - this.R);
        this.span = ns;
        this.t1 = this.pinch0.tMid + (1 - frac) * ns;
        this.changed();
      }
    });
    const up = (e: PointerEvent) => {
      const p = this.ptr.get(e.pointerId);
      this.ptr.delete(e.pointerId);
      if (e.type === 'pointercancel') {
        // The browser took the touch over (the page scrolls): no tap, and a pan or pinch that
        // had started goes back to where it was, zoom included.
        if (this.ptr.size === 0 && this.moved) {
          this.live = this.before.live;
          this.t1 = this.before.t1;
          this.span = this.before.span;
          this.moved = false;
          this.changed();
        }
      } else if (p && !this.panning && this.ptr.size === 0 && performance.now() - p.t < 300 && e.pointerType !== 'mouse') {
        const now = performance.now();
        if (now - this.lastTap < 350) {
          this.cursor = null;
          this.goLive();
        } else {
          this.cursor = this.tOf(p.x);
          this.dirty = true;
        }
        this.lastTap = now;
      }
      if (this.ptr.size === 0) {
        this.panning = false;
        this.pinch0 = null;
      } else if (this.ptr.size === 1) {
        // one finger of a pinch lifted: the other one goes on moving the chart from here
        const rest = [...this.ptr.values()][0];
        rest.x0 = rest.x;
        this.panT1 = this.end();
        this.pinch0 = null;
        this.panning = true;
      }
    };
    cv.addEventListener('pointerup', up);
    cv.addEventListener('pointercancel', up);
    cv.addEventListener('pointerleave', (e) => {
      if (e.pointerType === 'mouse') {
        this.cursor = null;
        this.dirty = true;
      }
    });
    cv.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.zoom(e.deltaY > 0 ? 1.2 : 1 / 1.2, this.tOf(e.offsetX));
      },
      { passive: false },
    );
    cv.addEventListener('dblclick', () => this.goLive());
  }

  private draw(): void {
    const now = performance.now();
    if (this.live && !this.dirty && now - this.lastDraw < 90) return;
    if (this.live) this.clampView();
    this.lastDraw = now;
    this.dirty = false;
    const ctx = this.ctx;
    const { w, h } = this;
    const C = this.colors;
    const muted = C['--muted'];
    const grid = C['--line-2'];
    const line = C['--line'];
    const ser = this.series.map((s) => ({ s, data: seriesStore.get(s.key), col: C[s.color] ?? cssVar(s.color) }));
    const units = [...new Set(ser.map((x) => x.s.unit))];
    this.L = 52;
    // one extra axis (labels + unit) per further unit on the right
    this.R = units.length > 1 ? 52 * (units.length - 1) : 14;
    const T = 10;
    const B = 26;
    const pw = w - this.L - this.R;
    const ph = h - T - B;
    ctx.clearRect(0, 0, w, h);
    const t1 = this.end();
    const t0 = t1 - this.span;
    // y ranges per unit (max two axes; further units share the second)
    const ax: Record<string, { mn: number; mx: number; step: number; side: 'l' | 'r'; y: (v: number) => number }> = {};
    units.forEach((u, i) => {
      let mn = Infinity;
      let mx = -Infinity;
      if (this.fixed[u]) [mn, mx] = this.fixed[u];
      else {
        for (const x of ser) {
          if (x.s.unit !== u) continue;
          const [a, b] = x.data.minMax(t0, t1);
          if (a * x.s.factor < mn) mn = a * x.s.factor;
          if (b * x.s.factor > mx) mx = b * x.s.factor;
        }
        if (!Number.isFinite(mn) || !Number.isFinite(mx)) {
          mn = 0;
          mx = 1;
        }
        const ms = this.minSpan[u] ?? 0.01;
        const c = (mn + mx) / 2;
        if (mx - mn < ms) {
          mn = c - ms / 2;
          mx = c + ms / 2;
        }
        const p = (mx - mn) * 0.08;
        mn -= p;
        mx += p;
        if ((u === 'm/s' || u === 'km/h') && mn > -0.5 && mn < 0.5) mn = Math.min(mn, 0);
      }
      const step = niceStep(mx - mn, Math.max(2, Math.floor(ph / 48)));
      ax[u] = { mn, mx, step, side: i === 0 ? 'l' : 'r', y: (v: number) => T + ph - ((v - mn) / (mx - mn)) * ph };
    });
    // grid + y labels
    ctx.font = '12px Barlow, system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    units.forEach((u, ui) => {
      const rx = w - this.R + 6 + (ui - 1) * 52; // left edge of this right axis
      const A = ax[u];
      ctx.lineWidth = 1;
      for (let v = Math.ceil(A.mn / A.step) * A.step; v <= A.mx + 1e-9; v += A.step) {
        const y = A.y(v);
        if (A.side === 'l') {
          ctx.strokeStyle = grid;
          ctx.beginPath();
          ctx.moveTo(this.L, y);
          ctx.lineTo(w - this.R, y);
          ctx.stroke();
        }
        ctx.fillStyle = muted;
        ctx.textAlign = A.side === 'l' ? 'right' : 'left';
        ctx.fillText(fmtY(v, A.step, this.decimal), A.side === 'l' ? this.L - 6 : rx, y);
      }
      ctx.save();
      ctx.fillStyle = muted;
      ctx.textAlign = 'center';
      ctx.font = '600 11px Barlow, system-ui';
      const x = A.side === 'l' ? 10 : rx + 38;
      ctx.translate(x, T + ph / 2);
      ctx.rotate(-Math.PI / 2);
      ctx.fillText(u || '–', 0, 0);
      ctx.restore();
    });
    // x ticks
    const tstep = STEPS.find((s) => pw / (this.span / s) >= 90) ?? 21600;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    const tz = new Date().getTimezoneOffset() * -60;
    for (let t = Math.ceil((t0 + tz) / tstep) * tstep - tz; t <= t1; t += tstep) {
      const x = this.xOf(t);
      ctx.strokeStyle = grid;
      ctx.beginPath();
      ctx.moveTo(x, T);
      ctx.lineTo(x, T + ph);
      ctx.stroke();
      ctx.fillStyle = muted;
      ctx.fillText(tlabel(t, tstep), x, T + ph + 6);
    }
    ctx.strokeStyle = line;
    ctx.strokeRect(this.L + 0.5, T + 0.5, pw - 1, ph - 1);
    // series: min/max per pixel column
    ctx.save();
    ctx.beginPath();
    ctx.rect(this.L, T, pw, ph);
    ctx.clip();
    const k = pw / this.span;
    const xBase = this.L - t0 * k;
    for (const x of ser) {
      const A = ax[x.s.unit];
      const f = x.s.factor;
      const yS = (ph / (A.mx - A.mn)) * f;
      const yB = T + ph + (A.mn / (A.mx - A.mn)) * ph;
      const Y = (v: number) => yB - v * yS;
      ctx.strokeStyle = x.col;
      ctx.lineWidth = x.s.dashed ? 2 : 1.6;
      ctx.setLineDash(x.s.dashed ? [7, 5] : []);
      ctx.beginPath();
      let pen = false;
      let col = -1;
      let cmin = 0;
      let cmax = 0;
      let last = 0;
      let lastT = -Infinity;
      // Per pixel column: the min..max range as a filled bar (cheap to rasterise, even in
      // software), and one line through the columns. A stroked zig-zag over every column's
      // min and max looks the same but costs ~20x more to rasterise with a 1.6 px pen.
      const lw = ctx.lineWidth;
      let segs = 0;
      ctx.fillStyle = x.col;
      const flush = () => {
        if (col < 0) return;
        const xx = col + 0.5;
        const yl = Y(last);
        if (!pen) {
          ctx.moveTo(xx, yl);
          pen = true;
          segs = 0;
        } else {
          ctx.lineTo(xx, yl);
          // Short sub-paths: a software rasteriser strokes many small paths much faster than
          // one long self-overlapping one.
          if (!x.s.dashed && ++segs >= 24) {
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(xx, yl);
            segs = 0;
          }
        }
        const y0 = Y(cmax);
        const y1 = Y(cmin);
        if (y1 - y0 > 1) ctx.fillRect(xx - lw / 2, y0 - lw / 2, lw, y1 - y0 + lw);
      };
      const pad = this.span * 0.02;
      for (const b of x.data.blocks as Block[]) {
        if (!b.n || b.last < t0 - pad || b.first > t1 + pad) continue;
        const gap = Math.max(b.res * 3, 1.5, (this.span / pw) * 3);
        const i0 = Math.max(0, b.lower(t0 - pad) - 1);
        const i1 = Math.min(b.n, b.lower(t1 + pad) + 1);
        if (b.first - lastT > gap) {
          flush();
          col = -1;
          pen = false;
        }
        if ((i1 - i0) / pw > CHUNK * 2) {
          // level of detail: one chunk summary per step, each chunk is far narrower than a pixel
          const c0 = i0 >> 6;
          const c1 = (i1 - 1) >> 6;
          for (let c = c0; c <= c1; c++) {
            if (!b.sCnt[c]) {
              flush();
              col = -1;
              pen = false;
              continue;
            }
            const xx = Math.floor(xBase + b.t[c << 6] * k);
            const lo = b.sLo[c];
            const hi = b.sHi[c];
            if (xx !== col) {
              flush();
              col = xx;
              cmin = lo;
              cmax = hi;
            } else {
              if (lo < cmin) cmin = lo;
              if (hi > cmax) cmax = hi;
            }
            last = b.sMid[c];
          }
        } else {
          let prevT = lastT;
          for (let i = i0; i < i1; i++) {
            const v = b.mid[i];
            const t = b.t[i];
            if (v !== v || t - prevT > gap) {
              flush();
              col = -1;
              pen = false;
              if (v !== v) {
                prevT = t;
                continue;
              }
            }
            prevT = t;
            const xx = Math.floor(xBase + t * k);
            const lo = b.lo[i];
            const hi = b.hi[i];
            if (xx !== col) {
              flush();
              col = xx;
              cmin = lo;
              cmax = hi;
            } else {
              if (lo < cmin) cmin = lo;
              if (hi > cmax) cmax = hi;
            }
            last = v;
          }
        }
        lastT = b.last;
      }
      flush();
      ctx.stroke();
    }
    ctx.restore();
    // the sequences' marks: a thin dashed line with a small flag at the top
    const marks = marksIn(t0, t1);
    ctx.strokeStyle = C['--accent'];
    ctx.fillStyle = C['--accent'];
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    for (const m of marks) {
      const x = Math.round(this.xOf(m.t)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, T);
      ctx.lineTo(x, T + ph);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(x, T);
      ctx.lineTo(x + 7, T + 4);
      ctx.lineTo(x, T + 8);
      ctx.fill();
    }
    ctx.setLineDash([]);
    // readout
    if (this.cursor !== null && this.cursor > t0 && this.cursor < t1) {
      const x = this.xOf(this.cursor);
      ctx.strokeStyle = C['--fg'];
      ctx.globalAlpha = 0.5;
      ctx.beginPath();
      ctx.moveTo(x, T);
      ctx.lineTo(x, T + ph);
      ctx.stroke();
      ctx.globalAlpha = 1;
      const tol = Math.max(2, (this.span / pw) * 6);
      // a mark within a few pixels of the cursor: its text first
      const near = marks.filter((m) => Math.abs(this.xOf(m.t) - x) <= 6).map((m) => `▸ ${m.text}`);
      const rows = [tlabel(this.cursor, 1), ...near].concat(
        ser.map((s) => {
          const v = s.data.valueAt(this.cursor!, tol);
          const txt = Number.isFinite(v) ? (v * s.s.factor).toFixed(s.s.digits) : '—';
          return `${s.s.label}: ${this.decimal === ',' ? txt.replace('.', ',') : txt} ${s.s.unit}`;
        }),
      );
      ctx.font = '13px Barlow, system-ui';
      const bw = Math.max(...rows.map((r) => ctx.measureText(r).width)) + 20;
      const bh = rows.length * 18 + 10;
      let bx = x + 10;
      if (bx + bw > w - this.R) bx = x - bw - 10;
      ctx.fillStyle = C['--panel'];
      ctx.strokeStyle = line;
      ctx.fillRect(bx, T + 8, bw, bh);
      ctx.strokeRect(bx + 0.5, T + 8.5, bw - 1, bh - 1);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
      rows.forEach((r, i) => {
        ctx.fillStyle = i === 0 ? muted : i <= near.length ? C['--accent'] : ser[i - 1 - near.length].col;
        ctx.fillText(r, bx + 10, T + 14 + i * 18);
      });
    }
  }
}
