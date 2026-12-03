/* Model outlines for drawings (D50, D51). An airfoil is drawn from its section shape: a NACA 4- or
   5-digit code (the NACA formulas) or coordinates from a .dat file; without one, a 12 % symmetric
   stand-in. Another model is drawn as a plain outline that only shows the idea. Points are in
   fractions of the drawn length: x from the front (0) to the back (1), y up. */
import type { ModelDims, SectionShape } from '../api/models';

type Pt = [number, number];

function camber4(x: number, m: number, p: number): Pt {
  if (m <= 0 || p <= 0) return [0, 0];
  if (x < p) return [(m / p ** 2) * (2 * p * x - x * x), ((2 * m) / p ** 2) * (p - x)];
  return [(m / (1 - p) ** 2) * (1 - 2 * p + 2 * p * x - x * x), ((2 * m) / (1 - p) ** 2) * (p - x)];
}

// NACA 5-digit mean lines (non-reflexed 210…250): r and k1 for a design lift coefficient of 0.3.
const FIVE: Record<string, [number, number]> = { '210': [0.058, 361.4], '220': [0.126, 51.64], '230': [0.2025, 15.957], '240': [0.29, 6.643], '250': [0.391, 3.23] };

function camber5(x: number, code: string): Pt {
  const [r, k1] = FIVE[`2${code[1]}0`] ?? FIVE['230'];
  const k = (k1 * (Number(code[0]) * 0.15)) / 0.3; // the first digit scales the design lift coefficient
  if (x < r) return [(k / 6) * (x ** 3 - 3 * r * x * x + r * r * (3 - r) * x), (k / 6) * (3 * x * x - 6 * r * x + r * r * (3 - r))];
  return [((k * r ** 3) / 6) * (1 - x), (-k * r ** 3) / 6];
}

/** The 4 or 5 digits a name like "NACA 2412" or "naca23015 rough" starts with, or null. */
export function nacaIn(name: string): string | null {
  const m = /^\s*NACA\s*-?\s*(\d{4,5})(?!\d)/i.exec(name);
  return m ? m[1] : null;
}

/** Whether a NACA code can be drawn (4 digits, or a 5-digit 210…250 family member). */
export function validNaca(code: string): boolean {
  return (/^\d{4}$/.test(code) || /^[1-6][1-5]0\d\d$/.test(code)) && Number(code.slice(-2)) > 0;
}

function naca(code: string, n = 48): Pt[] {
  const five = code.length === 5;
  const t = Number(code.slice(-2)) / 100;
  const cam = (x: number) => (five ? camber5(x, code) : camber4(x, Number(code[0]) / 100, Number(code[1]) / 10));
  const up: Pt[] = [];
  const lo: Pt[] = [];
  for (let i = 0; i <= n; i++) {
    const x = (1 - Math.cos((Math.PI * i) / n)) / 2; // denser near the edges
    const yt = 5 * t * (0.2969 * Math.sqrt(x) - 0.126 * x - 0.3516 * x ** 2 + 0.2843 * x ** 3 - 0.1036 * x ** 4);
    const [yc, dy] = cam(x);
    const th = Math.atan(dy);
    up.push([x - yt * Math.sin(th), yc + yt * Math.cos(th)]);
    lo.push([x + yt * Math.sin(th), yc - yt * Math.cos(th)]);
  }
  return [...up.reverse(), ...lo.slice(1)];
}

/** An airfoil section's outline (a closed polygon in chord fractions). */
export function section(shape: SectionShape): Pt[] {
  if ('kind' in shape && shape.kind === 'points' && shape.points.length >= 3) return shape.points;
  if ('kind' in shape && shape.kind === 'naca' && validNaca(shape.code)) return naca(shape.code);
  return naca('0012');
}

/** A plain side outline for "other" models: a body with a fin. Not to scale, on purpose. */
const OTHER: Pt[] = [[0, 0], [0.06, 0.05], [0.25, 0.07], [0.7, 0.05], [0.9, 0.03], [0.97, 0.2], [1, 0.2], [1, -0.01], [0.75, -0.04], [0.3, -0.05], [0.06, -0.04]];
const OTHER_MOUNT = 0.42;
const OTHER_LENGTHS = 4.5; // the outline is drawn about this many reference lengths long

export interface Geometry {
  /** outline, in fractions of the drawn length */
  pts: Pt[];
  /** the rod or mount and the moment reference point, as fractions along the drawn length */
  mount: number;
  ref: number;
  /** the drawn length in m (an airfoil's chord) */
  length: number;
  /** false for the "other" outline, which only shows the idea */
  toScale: boolean;
}

export function geometry(m: Pick<ModelDims, 'kind' | 'shape' | 'chord' | 'pivot' | 'ref_offset'>): Geometry {
  if (m.kind === 'airfoil') {
    const mount = m.chord > 0 ? Math.min(1, Math.max(0, m.pivot / m.chord)) : 0.25;
    return { pts: section(m.shape), mount, ref: 0.25, length: m.chord, toScale: true };
  }
  const length = Math.max(1e-6, m.chord * OTHER_LENGTHS);
  return { pts: OTHER, mount: OTHER_MOUNT, ref: Math.min(0.98, Math.max(0.02, OTHER_MOUNT + m.ref_offset / length)), length, toScale: false };
}

/** The outline's top at x (fractions of the drawn length), for placing calibration weights. */
export function topAt(pts: Pt[], x: number): number {
  let best = -Infinity;
  for (let i = 0; i < pts.length; i++) {
    const [x0, y0] = pts[i];
    const [x1, y1] = pts[(i + 1) % pts.length];
    if ((x0 <= x && x <= x1) || (x1 <= x && x <= x0)) {
      const y = x1 === x0 ? Math.max(y0, y1) : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
      best = Math.max(best, y);
    }
  }
  return Number.isFinite(best) ? best : 0;
}

/** Coordinates in the usual .dat form: a name line, then "x y" per line (Selig order, as on
    airfoiltools.com and in the UIUC database). Lednicer files (two halves with a count line) are
    read too: the count line is skipped and the lower half reversed. Null when unreadable. */
export function parseDat(text: string): { name: string; points: Pt[] } | null {
  // Decimal commas (as a German spreadsheet writes them) when the numbers are split by blanks.
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => (/^-?\d+,\d+[\s;]+-?\d+,\d+/.test(l) ? l.replace(/(\d),(\d)/g, '$1.$2') : l));
  if (lines.length < 9) return null;
  const nums = (l: string) => l.split(/[\s,;]+/).filter(Boolean).map(Number);
  const first = nums(lines[0]);
  const hasName = !(first.length >= 2 && Number.isFinite(first[0]) && Number.isFinite(first[1]));
  // a column header ("x y", "x,y") is not a name
  const name = hasName && !/^x[\s,;]+y$/i.test(lines[0]) ? lines[0].slice(0, 60) : '';
  let rows = (hasName ? lines.slice(1) : lines).map(nums).filter((p) => p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]));
  // Lednicer: "61. 61." first (point counts), then upper LE→TE, then lower LE→TE.
  if (rows.length && rows[0][0] > 1.5 && rows[0][1] > 1.5) {
    const nu = Math.round(rows[0][0]);
    rows = rows.slice(1);
    const upper = rows.slice(0, nu);
    const lower = rows.slice(nu);
    rows = [...upper.reverse(), ...lower.slice(1)];
  }
  const points = rows.map((p) => [p[0], p[1]] as Pt);
  if (points.length < 8 || points.length > 400) return null;
  if (points.some(([x, y]) => x < -0.05 || x > 1.05 || Math.abs(y) > 0.5)) return null;
  return { name, points };
}
