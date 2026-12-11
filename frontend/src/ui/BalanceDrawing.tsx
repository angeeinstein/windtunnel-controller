/* The force balance drawn from its setup (D65), like its datasheet: the top view (flow from the
   left, x downstream, y up the page, z out of it) with the cells that measure along z as numbered
   dots and those along x or y as numbered squares with an arrow on their line of action; and a
   side view (x–z) with the cells' heights and the model's point. Drawn in the balance's own
   frame, from O (the platform balance: the centre of the platform's top surface). The calibration wizard adds its loads. */
import type { BalanceCell, LoadDir, Point3 } from '../api/models';
import { axisOf, signOf } from '../lib/balance';
import { fmt } from '../lib/format';

/** A calibration load to draw: where it acts and which way. */
export interface LoadMark {
  point: Point3;
  dir: LoadDir;
  /** the one being set up now (highlighted) */
  current?: boolean;
}

interface Props {
  cells: BalanceCell[];
  modelPoint: Point3;
  /** a cell to highlight (its place in the list) */
  hi?: number | null;
  loads?: LoadMark[];
  /** how it stands during a calibration: "down" (a weight) then points along +z when platform down */
  standing?: 'up' | 'down';
}

const GRID = 50; // mm
const R = 11; // a cell's dot, px

/** Half the drawn width in mm: the cells, the model point and the loads fit, at least 100 mm, in
    whole grid steps. */
function extent(cells: BalanceCell[], extra: Point3[], axes: (0 | 1 | 2)[]): number {
  let e = 100;
  for (const c of cells) for (const a of axes) if (a !== 'xyz'.indexOf(axisOf(c.dir))) e = Math.max(e, Math.abs(c.point[a]));
  for (const p of extra) for (const a of axes) e = Math.max(e, Math.abs(p[a]));
  return Math.ceil((e + 10) / GRID) * GRID;
}

function Defs({ id }: { id: string }) {
  return (
    <defs>
      {['cell', 'flow', 'load', 'cur', 'axis'].map((k) => (
        <marker key={k} id={`${id}-${k}`} viewBox="0 0 10 10" refX="8" refY="5" markerUnits="userSpaceOnUse" markerWidth="11" markerHeight="11" orient="auto">
          <path d="M0,0L10,5L0,10z" className={`mk-${k}`} />
        </marker>
      ))}
    </defs>
  );
}

const loadArrow = (dir: LoadDir, standing: 'up' | 'down'): Point3 => {
  if (dir === 'down') return [0, 0, standing === 'up' ? -1 : 1];
  const v: Point3 = [0, 0, 0];
  v['xyz'.indexOf(dir[1])] = dir[0] === '-' ? -1 : 1;
  return v;
};

// ---------------------------------------------------------------- top view
export function BalanceTop({ cells, modelPoint, hi = null, loads = [], standing = 'up' }: Props) {
  const E = extent(cells, [modelPoint, ...loads.map((l) => l.point)], [0, 1]);
  const S = 300; // the grid's side, px
  const s = S / (2 * E);
  const L = 74; // left: the flow arrow
  const T = 44; // top: the y cells
  const W = L + S + 64;
  const H = T + S + 52;
  const X = (x: number) => L + S / 2 + x * s;
  const Y = (y: number) => T + S / 2 - y * s;
  const lines: number[] = [];
  for (let v = -E; v <= E + 0.1; v += GRID) lines.push(v);
  const z = cells.map((c, i) => [c, i] as const).filter(([c]) => axisOf(c.dir) === 'z');
  return (
    <svg className="bdraw" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="The balance from above">
      <Defs id="bt" />
      {lines.map((v) => (
        <g key={v} className={v === 0 ? 'axisline' : 'grid'}>
          <line x1={X(v)} y1={Y(-E)} x2={X(v)} y2={Y(E)} />
          <line x1={X(-E)} y1={Y(v)} x2={X(E)} y2={Y(v)} />
        </g>
      ))}
      <path className="flow" d={`M10,${Y(0)}H${L - 18}`} markerEnd="url(#bt-flow)" />
      <text className="cap" x={10} y={Y(0) - 10}>
        Flow
      </text>
      {z.length >= 3 ? <path className="tri" d={z.map(([c], k) => `${k ? 'L' : 'M'}${X(c.point[0])},${Y(c.point[1])}`).join('') + 'Z'} /> : null}
      {/* the model's point, seen from above */}
      <g className="mpt" transform={`translate(${X(modelPoint[0])},${Y(modelPoint[1])})`}>
        <circle r={7} />
        <path d="M-10,0H10M0,-10V10" />
      </g>
      <circle className="origin" cx={X(0)} cy={Y(0)} r={3.5} />
      <text className="o" x={X(0) + 6} y={Y(0) + 17}>
        O
      </text>
      {cells.map((c, i) => {
        const a = axisOf(c.dir);
        const n = String(i + 1);
        const cls = `bcell ${i === hi ? 'hi' : ''}`;
        if (a === 'z') {
          return (
            <g key={c.id} className={`${cls} zc`}>
              <circle cx={X(c.point[0])} cy={Y(c.point[1])} r={R} />
              <text x={X(c.point[0])} y={Y(c.point[1]) + 4.5} textAnchor="middle">
                {n}
              </text>
            </g>
          );
        }
        // a cell along x or y: its line of action across the grid, the cell at the grid's edge
        // (downstream for x, the +y side for y) with an arrow its way
        const sg = signOf(c.dir);
        if (a === 'x') {
          const y = Y(c.point[1]);
          const bx = X(E) + 24;
          return (
            <g key={c.id} className={`${cls} xc`}>
              <line className="loa" x1={X(-E)} y1={y} x2={X(E)} y2={y} />
              <line className="arr" x1={bx - sg * 22} y1={y} x2={bx + sg * 22} y2={y} markerEnd="url(#bt-cell)" />
              <rect x={bx - R} y={y - R} width={2 * R} height={2 * R} rx={3} />
              <text x={bx} y={y + 4.5} textAnchor="middle">
                {n}
              </text>
            </g>
          );
        }
        const x = X(c.point[0]);
        const by = T - 22;
        return (
          <g key={c.id} className={`${cls} xc`}>
            <line className="loa" x1={x} y1={Y(-E)} x2={x} y2={Y(E)} />
            <line className="arr" x1={x} y1={by + sg * 20} x2={x} y2={by - sg * 20} markerEnd="url(#bt-cell)" />
            <rect x={x - R} y={by - R} width={2 * R} height={2 * R} rx={3} />
            <text x={x} y={by + 4.5} textAnchor="middle">
              {n}
            </text>
          </g>
        );
      })}
      {loads.map((l, i) => {
        const v = loadArrow(l.dir, standing);
        const x = X(l.point[0]);
        const y = Y(l.point[1]);
        const k = l.current ? 'cur' : 'load';
        return (
          <g key={i} className={`lmark ${k}`}>
            {v[2] !== 0 ? (
              // a weight: along z, into or out of the page
              <>
                <circle cx={x} cy={y} r={8} />
                {v[2] < 0 ? <path d={`M${x - 5},${y - 5}L${x + 5},${y + 5}M${x + 5},${y - 5}L${x - 5},${y + 5}`} /> : <circle cx={x} cy={y} r={2.2} className="dot" />}
              </>
            ) : (
              <line x1={x} y1={y} x2={x + v[0] * 34} y2={y - v[1] * 34} markerEnd={`url(#bt-${k})`} />
            )}
          </g>
        );
      })}
      {/* axes, as on the datasheet: beside the grid's corner */}
      <g className="axes" transform={`translate(${X(E) + 14},${H - 8})`}>
        <path d="M0,0H28" markerEnd="url(#bt-axis)" />
        <path d="M0,0V-28" markerEnd="url(#bt-axis)" />
        <text x={33} y={5}>
          x
        </text>
        <text x={-4} y={-33}>
          y
        </text>
      </g>
      <text className="cap" x={X(-E)} y={Y(-E) + 18}>
        grid {GRID} mm · z out of the page
      </text>
    </svg>
  );
}

// ---------------------------------------------------------------- side view
export function BalanceSide({ cells, modelPoint, hi = null, loads = [], standing = 'up' }: Props) {
  const pts = [modelPoint, ...loads.map((l) => l.point)];
  const E = extent(cells, pts, [0]);
  let z0 = -40;
  let z1 = 40;
  for (const c of cells) if (axisOf(c.dir) !== 'z') z0 = Math.min(z0, c.point[2] - 20);
  for (const p of pts) {
    z0 = Math.min(z0, p[2] - 30);
    z1 = Math.max(z1, p[2] + 30);
  }
  const Wd = 300;
  const L = 74;
  const W = L + Wd + 64;
  const s = Math.min(Wd / (2 * E), 220 / (z1 - z0));
  const H = (z1 - z0) * s + 40;
  const X = (x: number) => L + Wd / 2 + x * s;
  const Z = (z: number) => 20 + (z1 - z) * s;
  const mp = modelPoint;
  const zs = cells.map((c, i) => (axisOf(c.dir) === 'z' ? i : -1)).filter((i) => i >= 0);
  return (
    <svg className="bdraw" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="The balance from the side">
      <Defs id="bs" />
      {/* the flow at the top left, clear of the cells' heights */}
      <path className="flow" d={`M10,${Z(z1) + 22}H${L - 18}`} markerEnd="url(#bs-flow)" />
      <text className="cap" x={10} y={Z(z1) + 12}>
        Flow
      </text>
      <line className="axisline" x1={X(-E)} y1={Z(0)} x2={X(E)} y2={Z(0)} />
      {/* the holder up to the model's point */}
      <line className="rodline" x1={X(mp[0])} y1={Z(0)} x2={X(mp[0])} y2={Z(mp[2])} />
      <g className="mpt" transform={`translate(${X(mp[0])},${Z(mp[2])})`}>
        <circle r={7} />
        <path d="M-10,0H10M0,-10V10" />
      </g>
      <text className="lab" x={X(mp[0]) + 14} y={Z(mp[2]) + 5}>
        model {fmt(mp[2], 0)} mm
      </text>
      <circle className="origin" cx={X(0)} cy={Z(0)} r={3.5} />
      <text className="o" x={X(0) + 6} y={Z(0) + 17}>
        O
      </text>
      {cells.map((c, i) => {
        const a = axisOf(c.dir);
        const n = String(i + 1);
        const cls = `bcell ${i === hi ? 'hi' : ''}`;
        const sg = signOf(c.dir);
        if (a === 'z') {
          // its height does not matter: drawn on z = 0, with its arrow; cells at the same x (one
          // behind the other, seen from the side) side by side
          const same = zs.filter((j) => Math.abs(cells[j].point[0] - c.point[0]) < 0.5);
          const x = X(c.point[0]) + (same.indexOf(i) - (same.length - 1) / 2) * (2 * R - 2);
          const y = Z(0);
          return (
            <g key={c.id} className={`${cls} zc`}>
              <line className="arr" x1={x} y1={y} x2={x} y2={y - sg * 30} markerEnd="url(#bs-cell)" />
              <circle cx={x} cy={y} r={R - 2} />
              <text x={x} y={y + 4} textAnchor="middle" className="sm">
                {n}
              </text>
            </g>
          );
        }
        const y = Z(c.point[2]);
        if (a === 'x') {
          const bx = X(E) + 24;
          return (
            <g key={c.id} className={`${cls} xc`}>
              <line className="loa" x1={X(-E)} y1={y} x2={X(E)} y2={y} />
              <line className="arr" x1={bx - sg * 22} y1={y} x2={bx + sg * 22} y2={y} markerEnd="url(#bs-cell)" />
              <rect x={bx - R} y={y - R} width={2 * R} height={2 * R} rx={3} />
              <text x={bx} y={y + 4.5} textAnchor="middle">
                {n}
              </text>
            </g>
          );
        }
        // along y: seen end on (+y points into the page in this view)
        const x = X(c.point[0]);
        return (
          <g key={c.id} className={`${cls} xc`}>
            <rect x={x - R} y={y - R} width={2 * R} height={2 * R} rx={3} />
            <text x={x} y={y + 4.5} textAnchor="middle">
              {n}
            </text>
          </g>
        );
      })}
      {/* the height of the cells along x and y, as the datasheet gives it */}
      {[...new Set(cells.filter((c) => axisOf(c.dir) !== 'z').map((c) => c.point[2]))].map((h) => (
        <text key={h} className="cap" x={L - 6} y={Z(h) + (Math.abs(h) < 12 ? 18 : 4)} textAnchor="end">
          z {fmt(h, 1)}
        </text>
      ))}
      {loads.map((l, i) => {
        const v = loadArrow(l.dir, standing);
        const x = X(l.point[0]);
        const y = Z(l.point[2]);
        const k = l.current ? 'cur' : 'load';
        if (v[1] !== 0) return <circle key={i} className={`lmark ${k}`} cx={x} cy={y} r={6} />;
        return (
          <g key={i} className={`lmark ${k}`}>
            <circle cx={x} cy={y} r={3} className="dot" />
            <line x1={x} y1={y} x2={x + v[0] * 34} y2={y - v[2] * 34} markerEnd={`url(#bs-${k})`} />
          </g>
        );
      })}
      <g className="axes" transform={`translate(${W - 44},${Z(z1) + 36})`}>
        <path d="M0,0H28" markerEnd="url(#bs-axis)" />
        <path d="M0,0V-28" markerEnd="url(#bs-axis)" />
        <text x={33} y={5}>
          x
        </text>
        <text x={-4} y={-33}>
          z
        </text>
      </g>
    </svg>
  );
}
