/* The model in the tunnel at its angle (D51): the outline turned about its rod or mount, the flow
   coming from the left, and the measured lift and drag as arrows at the moment reference point
   (drag drawn 10× longer). Drag the model (anywhere but the rod) to turn it; onAngle gets the
   angle while dragging and once more, rounded to 0.5°, when it is let go. The moment is not
   drawn: the balance measures it only roughly so far (see docs/hardware/force-balance.md). */
import { useRef, type PointerEvent as RPointerEvent } from 'react';
import type { ModelDims } from '../api/models';
import { fmt } from '../lib/format';
import { geometry } from '../lib/shapes';

const W = 760;
const H = 280;
const MX = 330; // the rod or mount on screen
const MY = 140;
const PX = 430; // drawn length in pixels
const N_PX = 40; // pixels per newton (lift; drag 10× that)
const MIN_A = -20;
const MAX_A = 25;

interface Props {
  m: ModelDims;
  aoa: number;
  lift: number | null;
  drag: number | null;
  onAngle?: (deg: number, done: boolean) => void;
}

export function ModelStage({ m, aoa, lift, drag, onAngle }: Props) {
  const g = geometry(m);
  const svg = useRef<SVGSVGElement>(null);
  const drag0 = useRef<{ a: number; base: number } | null>(null);
  const r = (aoa * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  // model coordinates (fractions of the drawn length) → screen, turned nose-up by aoa about the mount
  const place = (x: number, y: number): [number, number] => {
    const X = (x - g.mount) * PX;
    const Y = y * PX;
    return [MX + X * c + Y * s, MY - (-X * s + Y * c)];
  };
  const outline = g.pts.map(([x, y], i) => `${i ? 'L' : 'M'}${place(x, y).map((v) => v.toFixed(1)).join(',')}`).join('') + 'Z';
  const [lx, ly] = place(-0.04, 0);
  const [tx, ty] = place(1.04, 0);
  const [rx, ry] = place(g.ref, 0);
  const [gx, gy] = place(1, 0);
  const on = lift !== null && drag !== null;
  const L = Math.max(-110, Math.min(125, (lift ?? 0) * N_PX));
  const D = Math.max(0, Math.min(300, (drag ?? 0) * N_PX * 10));

  const pt = (e: RPointerEvent): [number, number] => {
    const b = svg.current!.getBoundingClientRect();
    return [((e.clientX - b.left) / b.width) * W, ((e.clientY - b.top) / b.height) * H];
  };
  // Angle of the pointer seen from the mount: behind the mount (the trailing edge) down is nose-up.
  const angleAt = ([x, y]: [number, number]) => {
    const dx = x - MX;
    const dy = y - MY;
    return dx >= 0 ? (Math.atan2(dy, dx) * 180) / Math.PI : (Math.atan2(-dy, -dx) * 180) / Math.PI;
  };
  const clamp = (a: number) => Math.max(MIN_A, Math.min(MAX_A, a));
  const down = (e: RPointerEvent<SVGSVGElement>) => {
    if (!onAngle) return;
    const p = pt(e);
    if (Math.hypot(p[0] - MX, p[1] - MY) < 34) return; // too close to the mount to tell an angle
    drag0.current = { a: angleAt(p), base: aoa };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const move = (e: RPointerEvent<SVGSVGElement>) => {
    const d = drag0.current;
    if (d && onAngle) onAngle(clamp(d.base + angleAt(pt(e)) - d.a), false);
  };
  const up = (e: RPointerEvent<SVGSVGElement>) => {
    const d = drag0.current;
    drag0.current = null;
    if (d && onAngle) onAngle(Math.round(clamp(d.base + angleAt(pt(e)) - d.a) * 2) / 2, true);
  };

  return (
    <svg
      ref={svg}
      className={`mstage ${onAngle ? 'turnable' : ''}`}
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label={`${m.name} at ${fmt(aoa, 1)}°${on ? `: lift ${fmt(lift, 2)} N, drag ${fmt(drag, 3)} N` : ''}`}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
    >
      <defs>
        <marker id="ms-l" viewBox="0 0 10 10" refX="8" refY="5" markerUnits="userSpaceOnUse" markerWidth="16" markerHeight="16" orient="auto">
          <path d="M0,0L10,5L0,10z" className="lift" />
        </marker>
        <marker id="ms-d" viewBox="0 0 10 10" refX="8" refY="5" markerUnits="userSpaceOnUse" markerWidth="16" markerHeight="16" orient="auto">
          <path d="M0,0L10,5L0,10z" className="drag" />
        </marker>
        <marker id="ms-f" viewBox="0 0 10 10" refX="8" refY="5" markerUnits="userSpaceOnUse" markerWidth="10" markerHeight="10" orient="auto">
          <path d="M0,0L10,5L0,10z" className="flowhead" />
        </marker>
      </defs>
      {[55, 110, 165, 220].map((y) => (
        <path key={y} className="flow" d={`M14,${y} H70`} markerEnd="url(#ms-f)" />
      ))}
      <path className="section" d={outline} />
      <line className="chordline" x1={lx} y1={ly} x2={tx} y2={ty} />
      {on && Math.abs(L) >= 1 ? <line className="vl" x1={rx} y1={ry} x2={rx} y2={ry - L} markerEnd="url(#ms-l)" /> : null}
      {on && D >= 1 ? <line className="vd" x1={rx} y1={ry} x2={rx + D} y2={ry} markerEnd="url(#ms-d)" /> : null}
      <circle className="rod" cx={MX} cy={MY} r={6.5} />
      <g className="refpt" transform={`translate(${rx},${ry})`}>
        <circle r={7} />
        <path d="M-11,0H11M0,-11V11" />
      </g>
      {onAngle ? <circle className="grip" cx={gx} cy={gy} r={18} /> : null}
      {/* labels only with their arrows: with no flow both would sit on the reference point */}
      {on && Math.abs(L) >= 1 ? (
        <text className="tl" x={rx + 12} y={ry - L + (L < 0 ? 20 : 6)}>
          L {fmt(lift, 2)} N
        </text>
      ) : null}
      {on && D >= 1 ? (
        <text className="td" x={rx + D + 12} y={ry + 24}>
          D {fmt(drag, 3)} N
        </text>
      ) : null}
    </svg>
  );
}
