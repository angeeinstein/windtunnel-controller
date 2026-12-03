/* Airfoil outlines for drawings (D50). A name with a NACA 4-digit code ("NACA 2412") gives that
   section; any other name a 12 % symmetric one, as a stand-in shape. */

/** The 4 digits of a NACA 4-digit name, or null. */
export function nacaDigits(name: string): string | null {
  const m = /NACA\s*-?\s*(\d{4})(?!\d)/i.exec(name);
  return m ? m[1] : null;
}

/** Outline points in chord fractions (x from the leading edge 0 to the trailing edge 1, y up):
    the upper surface from the trailing to the leading edge, then the lower one back. */
export function outline(name: string, n = 48): [number, number][] {
  const d = nacaDigits(name) ?? '0012';
  const m = Number(d[0]) / 100;
  const p = Number(d[1]) / 10;
  const t = Number(d.slice(2)) / 100;
  const upper: [number, number][] = [];
  const lower: [number, number][] = [];
  for (let i = 0; i <= n; i++) {
    const x = (1 - Math.cos((Math.PI * i) / n)) / 2; // denser near the edges
    const yt = 5 * t * (0.2969 * Math.sqrt(x) - 0.126 * x - 0.3516 * x ** 2 + 0.2843 * x ** 3 - 0.1036 * x ** 4);
    const [yc, dyc] = camber(x, m, p);
    const th = Math.atan(dyc);
    upper.push([x - yt * Math.sin(th), yc + yt * Math.cos(th)]);
    lower.push([x + yt * Math.sin(th), yc - yt * Math.cos(th)]);
  }
  return [...upper.reverse(), ...lower.slice(1)];
}

/** The mean camber line's height and slope at x (chord fractions). */
export function camber(x: number, m: number, p: number): [number, number] {
  if (m <= 0 || p <= 0) return [0, 0];
  if (x < p) return [(m / p ** 2) * (2 * p * x - x * x), ((2 * m) / p ** 2) * (p - x)];
  return [(m / (1 - p) ** 2) * (1 - 2 * p + 2 * p * x - x * x), ((2 * m) / (1 - p) ** 2) * (p - x)];
}

/** The camber line's height at x for a name (0 for symmetric and unknown sections). */
export function camberAt(name: string, x: number): number {
  const d = nacaDigits(name);
  return d ? camber(Math.min(1, Math.max(0, x)), Number(d[0]) / 100, Number(d[1]) / 10)[0] : 0;
}

/** Height of the upper surface above the chord line at x (chord fractions), for placing weights. */
export function upperAt(name: string, x: number): number {
  const pts = outline(name).slice(0, 49).reverse(); // upper surface, leading edge first
  const xc = Math.min(1, Math.max(0, x));
  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1];
    const [x1, y1] = pts[i];
    if (xc <= x1) return x1 === x0 ? y1 : y0 + ((y1 - y0) * (xc - x0)) / (x1 - x0);
  }
  return pts[pts.length - 1][1];
}
