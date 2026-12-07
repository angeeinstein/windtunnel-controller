/* A light x–y plot in SVG for results that are measured once (the tuning report): a few series
   as lines or dots, ± whiskers, one or two y axes, a legend above. Not for live data: that is
   TimeChart's (canvas, panning, the shared series buffers). */
import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { fmt } from '../lib/format';

export interface XYSeries {
  label: string;
  x: ArrayLike<number>;
  y: ArrayLike<number | null>;
  /** a CSS colour variable, e.g. "--accent" */
  color: string;
  dashed?: boolean;
  /** a dot at each point */
  dots?: boolean;
  /** false: dots only, no line between them */
  line?: boolean;
  /** held until the next point, as a setpoint is */
  steps?: boolean;
  /** ± this much per point, drawn as a whisker */
  err?: ArrayLike<number | null>;
  /** on the right axis */
  right?: boolean;
  width?: number;
  /** left out of the legend */
  noLegend?: boolean;
}

export interface XYPlotProps {
  series: XYSeries[];
  /** axis titles, with the unit */
  x: string;
  y: string;
  y2?: string;
  height?: number;
  xRange?: [number, number];
  yRange?: [number, number];
  y2Range?: [number, number];
  /** what the plot shows, for screen readers */
  label: string;
  /** a small multiple: fewer ticks, no legend */
  small?: boolean;
}

function niceStep(range: number, n: number): number {
  if (!(range > 0)) return 1;
  const raw = range / n;
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const f = raw / p;
  return (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * p;
}

/** A range that holds the values, widened to whole steps and never empty. */
function extent(vals: number[], fixed?: [number, number]): [number, number] {
  if (fixed) return fixed;
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of vals) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (!Number.isFinite(lo)) return [0, 1];
  if (hi - lo < 1e-9) {
    const d = Math.abs(hi) * 0.1 || 0.5;
    return [lo - d, hi + d];
  }
  const pad = (hi - lo) * 0.05;
  return [lo - pad, hi + pad];
}

function ticks([a, b]: [number, number], n: number): { step: number; list: number[] } {
  const step = niceStep(b - a, n);
  const list: number[] = [];
  for (let v = Math.ceil(a / step - 1e-9) * step; v <= b + step * 1e-9; v += step) list.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return { step, list };
}

const digits = (step: number) => Math.max(0, Math.min(4, -Math.floor(Math.log10(step) + 1e-9)));

/** The width of an element, followed as it changes. */
function useWidth(): [RefObject<HTMLDivElement | null>, number] {
  const ref = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setW(el.clientWidth);
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

/** Points in pixels, at most about two per pixel column (the lowest and highest of each). */
function pathOf(s: XYSeries, X: (x: number) => number, Y: (y: number) => number, width: number): string {
  const n = Math.min(s.x.length, s.y.length);
  const out: string[] = [];
  let pen = false;
  let col = NaN;
  let lo: [number, number] | null = null;
  let hi: [number, number] | null = null;
  let lastY = NaN;
  const flush = () => {
    if (!lo || !hi) return;
    const [a, b] = lo[0] <= hi[0] ? [lo, hi] : [hi, lo];
    out.push(`${pen ? 'L' : 'M'}${a[0].toFixed(1)},${a[1].toFixed(1)}`);
    pen = true;
    if (b !== a) out.push(`L${b[0].toFixed(1)},${b[1].toFixed(1)}`);
    lo = hi = null;
  };
  const many = !s.steps && n > width * 2; // a step line is drawn in full: thinning would reorder its corners
  for (let i = 0; i < n; i++) {
    const yv = s.y[i];
    if (yv === null || !Number.isFinite(yv) || !Number.isFinite(s.x[i])) {
      flush();
      pen = false;
      continue;
    }
    const px = X(s.x[i]);
    const py = Y(yv);
    if (s.steps && pen && Number.isFinite(lastY)) out.push(`L${px.toFixed(1)},${lastY.toFixed(1)}`);
    lastY = py;
    if (!many) {
      out.push(`${pen ? 'L' : 'M'}${px.toFixed(1)},${py.toFixed(1)}`);
      pen = true;
      continue;
    }
    const c = Math.round(px);
    if (c !== col) {
      flush();
      col = c;
    }
    if (!lo || py > lo[1]) lo = [px, py];
    if (!hi || py < hi[1]) hi = [px, py];
  }
  flush();
  return out.join('');
}

export function XYPlot({ series, x, y, y2, height = 240, xRange, yRange, y2Range, label, small }: XYPlotProps) {
  const [ref, w] = useWidth();
  const uid = useId();
  const left = series.filter((s) => !s.right);
  const right = series.filter((s) => s.right);
  const vals = (ss: XYSeries[], err: boolean) => {
    const out: number[] = [];
    for (const s of ss) {
      for (let i = 0; i < Math.min(s.x.length, s.y.length); i++) {
        const v = s.y[i];
        if (v === null || !Number.isFinite(v)) continue;
        const e = err ? (s.err?.[i] ?? 0) : 0;
        out.push(v - (e ?? 0), v + (e ?? 0));
      }
    }
    return out;
  };
  // x is not padded: the lines start and end at the frame
  let x0 = Infinity;
  let x1 = -Infinity;
  for (const s of series)
    for (let i = 0; i < s.x.length; i++) {
      if (s.x[i] < x0) x0 = s.x[i];
      if (s.x[i] > x1) x1 = s.x[i];
    }
  const xr: [number, number] = xRange ?? (x1 > x0 ? [x0, x1] : extent(Number.isFinite(x0) ? [x0] : []));
  const yr = extent(vals(left, true), yRange);
  const y2r = right.length ? extent(vals(right, true), y2Range) : null;

  const font = small ? 11 : 12;
  const L = small ? 40 : 56;
  const R = y2r ? (small ? 40 : 56) : 12;
  const T = 8;
  const B = small ? 30 : 40;
  const pw = Math.max(10, w - L - R);
  const ph = Math.max(10, height - T - B);
  const X = (v: number) => L + ((v - xr[0]) / (xr[1] - xr[0] || 1)) * pw;
  const Y = (v: number) => T + ph - ((v - yr[0]) / (yr[1] - yr[0] || 1)) * ph;
  const Y2 = (v: number) => (y2r ? T + ph - ((v - y2r[0]) / (y2r[1] - y2r[0] || 1)) * ph : 0);
  const nx = Math.max(2, Math.round(pw / (small ? 70 : 90)));
  const ny = Math.max(2, Math.round(ph / (small ? 40 : 45)));
  const xt = ticks(xr, nx);
  const yt = ticks(yr, ny);
  const y2t = y2r ? ticks(y2r, ny) : null;
  const shown = series.filter((s) => !s.noLegend);
  const clip = `xy${uid.replace(/[^A-Za-z0-9_-]/g, '')}`;

  return (
    <div className="xy">
      {!small && shown.length > 1 ? (
        <div className="legend" style={{ padding: '0 0 4px' }}>
          {shown.map((s) => (
            <span key={s.label}>
              {s.line === false ? (
                <i style={{ width: 9, height: 9, borderRadius: '50%', background: `var(${s.color})` }} />
              ) : (
                <i
                  style={{
                    background: s.dashed ? `repeating-linear-gradient(90deg,var(${s.color}) 0 5px,transparent 5px 8px)` : `var(${s.color})`,
                  }}
                />
              )}
              {s.label}
              {s.right && y2 ? <span className="faint"> (right axis)</span> : null}
            </span>
          ))}
        </div>
      ) : null}
      <div ref={ref} style={{ height }}>
        {w ? (
          <svg width={w} height={height} role="img" aria-label={label}>
            <defs>
              <clipPath id={clip}>
                <rect x={L} y={T - 2} width={pw} height={ph + 4} />
              </clipPath>
            </defs>
            <g className="xy-grid">
              {yt.list.map((v) => (
                <line key={`y${v}`} x1={L} x2={L + pw} y1={Y(v)} y2={Y(v)} />
              ))}
              {xt.list.map((v) => (
                <line key={`x${v}`} x1={X(v)} x2={X(v)} y1={T} y2={T + ph} />
              ))}
            </g>
            <rect className="xy-frame" x={L} y={T} width={pw} height={ph} />
            <g className="xy-tick" style={{ fontSize: font }}>
              {yt.list.map((v) => (
                <text key={`y${v}`} x={L - 5} y={Y(v)} textAnchor="end" dominantBaseline="middle">
                  {fmt(v, digits(yt.step))}
                </text>
              ))}
              {y2t
                ? y2t.list.map((v) => (
                    <text key={`r${v}`} x={L + pw + 5} y={Y2(v)} textAnchor="start" dominantBaseline="middle">
                      {fmt(v, digits(y2t.step))}
                    </text>
                  ))
                : null}
              {xt.list.map((v) => (
                <text key={`x${v}`} x={X(v)} y={T + ph + 5} textAnchor="middle" dominantBaseline="hanging">
                  {fmt(v, digits(xt.step))}
                </text>
              ))}
              <text x={L + pw / 2} y={height - 2} textAnchor="middle">
                {x}
              </text>
              <text transform={`translate(${font},${T + ph / 2}) rotate(-90)`} textAnchor="middle" dominantBaseline="middle">
                {y}
              </text>
              {y2 && y2r ? (
                <text transform={`translate(${w - font},${T + ph / 2}) rotate(90)`} textAnchor="middle" dominantBaseline="middle">
                  {y2}
                </text>
              ) : null}
            </g>
            <g clipPath={`url(#${clip})`}>
              {series.map((s, k) => {
                const YY = s.right ? Y2 : Y;
                const n = Math.min(s.x.length, s.y.length);
                const pts: [number, number, number | null][] = [];
                if (s.dots || s.err)
                  for (let i = 0; i < n; i++) {
                    const v = s.y[i];
                    if (v !== null && Number.isFinite(v)) pts.push([s.x[i], v, s.err?.[i] ?? null]);
                  }
                return (
                  <g key={k} style={{ color: `var(${s.color})` }}>
                    {s.line === false ? null : (
                      <path
                        d={pathOf(s, X, YY, pw)}
                        fill="none"
                        stroke="currentColor"
                        strokeWidth={s.width ?? (small ? 1.5 : 2)}
                        strokeDasharray={s.dashed ? '6 4' : undefined}
                        strokeLinejoin="round"
                      />
                    )}
                    {pts.map(([px, py, e], i) => (
                      <g key={i}>
                        {e ? (
                          <path
                            d={`M${X(px)},${YY(py - e)}V${YY(py + e)}M${X(px) - 4},${YY(py - e)}h8M${X(px) - 4},${YY(py + e)}h8`}
                            stroke="currentColor"
                            strokeWidth={1.2}
                            fill="none"
                          />
                        ) : null}
                        {s.dots ? <circle cx={X(px)} cy={YY(py)} r={small ? 2.5 : 3.5} fill="currentColor" /> : null}
                      </g>
                    ))}
                  </g>
                );
              })}
            </g>
          </svg>
        ) : null}
      </div>
    </div>
  );
}
