/* The model in the tunnel at its angle (D51): the outline turned about its rod or mount, the flow
   coming from the left, and the measured lift and drag as arrows at the moment reference point
   (drag drawn 10× longer). Drag the model's outline (or the grip at its back) to turn it: onTurn
   gets the angle while dragging, and once more, rounded to 0.5°, with done when it is let go
   after a real move; a tap, or a cancelled touch, gives null (no change). The moment is not
   drawn: the balance measures it only roughly so far (see docs/hardware/force-balance.md). */
import { useEffect, useRef, type PointerEvent as RPointerEvent } from 'react';
import type { ModelDims } from '../api/models';
import { fmt } from '../lib/format';
import { HAND_AOA } from '../lib/outputs';
import { geometry } from '../lib/shapes';

const W = 760;
const H = 280;
const PAD = 26;
const FLOW_X = 92; // the flow arrows on the left
const MAX_PX = 430; // drawn length in pixels at most
const N_PX = 40; // pixels per newton (lift; drag 10× that)
// the angles drawn: those a model set by hand can have (a servo's range may be wider)
const { min: MIN_A, max: MAX_A } = HAND_AOA;
const DEAD = 34; // pixels around the mount where the angle cannot be told
const MOVED = 5; // pixels a pointer must move before it turns the model

interface Props {
  m: ModelDims;
  aoa: number;
  lift: number | null;
  drag: number | null;
  /** the angle while turning; done: let go after a real move; null: ended without a change */
  onTurn?: (deg: number | null, done: boolean) => void;
}

/** Scale and place of the drawing so the model stays inside it at every angle from MIN_A to MAX_A. */
function fit(pts: [number, number][], mount: number): { px: number; mx: number; my: number } {
  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  for (let a = MIN_A; a <= MAX_A; a += 5) {
    const c = Math.cos((a * Math.PI) / 180);
    const s = Math.sin((a * Math.PI) / 180);
    for (const [x, y] of pts) {
      const X = x - mount;
      const px = X * c + y * s;
      const py = -(-X * s + y * c);
      x0 = Math.min(x0, px);
      x1 = Math.max(x1, px);
      y0 = Math.min(y0, py);
      y1 = Math.max(y1, py);
    }
  }
  const px = Math.min(MAX_PX, (W - FLOW_X - 2 * PAD) / (x1 - x0), (H - 2 * PAD) / (y1 - y0));
  return { px, mx: FLOW_X + PAD - x0 * px + (W - FLOW_X - 2 * PAD - (x1 - x0) * px) / 2, my: PAD - y0 * px + (H - 2 * PAD - (y1 - y0) * px) / 2 };
}

export function ModelStage({ m, aoa, lift, drag, onTurn }: Props) {
  const g = geometry(m);
  const { px: PX, mx: MX, my: MY } = fit(g.pts, g.mount);
  const svg = useRef<SVGSVGElement>(null);
  const turn = useRef<{ base: number; delta: number; last: number | null; x: number; y: number; moved: boolean } | null>(null);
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

  // A touch on the model turns it, not the page. CSS touch-action does not apply to the shapes
  // inside an SVG in Chromium (the drawing's own pan-y would win: a vertical move scrolled the page
  // and cancelled the turn), so a touch that starts on them is kept from scrolling here (a
  // listener that may cancel, which React's are not). Elsewhere the drawing scrolls the page.
  useEffect(() => {
    const el = svg.current;
    if (!el || !onTurn) return;
    const keep = (e: TouchEvent) => {
      if ((e.target as Element).closest?.('.section, .grip')) e.preventDefault();
    };
    el.addEventListener('touchstart', keep, { passive: false });
    return () => el.removeEventListener('touchstart', keep);
  }, [onTurn]);

  const pt = (e: RPointerEvent): [number, number] => {
    const b = svg.current!.getBoundingClientRect();
    return [((e.clientX - b.left) / b.width) * W, ((e.clientY - b.top) / b.height) * H];
  };
  // Direction of the pointer seen from the mount, as a line through it (behind the mount, down is
  // nose-up), or null inside the dead zone where it cannot be told.
  const angleAt = ([x, y]: [number, number]): number | null => {
    const dx = x - MX;
    const dy = y - MY;
    if (Math.hypot(dx, dy) < DEAD) return null;
    return (Math.atan2(dy, dx) * 180) / Math.PI;
  };
  const clamp = (a: number) => Math.max(MIN_A, Math.min(MAX_A, a));
  const down = (e: RPointerEvent<SVGSVGElement>) => {
    if (!onTurn) return;
    const t = e.target as Element;
    if (!t.closest('.section, .grip')) return; // the rest of the drawing scrolls the page as usual
    const p = pt(e);
    turn.current = { base: aoa, delta: 0, last: angleAt(p), x: p[0], y: p[1], moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const move = (e: RPointerEvent<SVGSVGElement>) => {
    const d = turn.current;
    if (!d || !onTurn) return;
    const p = pt(e);
    if (!d.moved && Math.hypot(p[0] - d.x, p[1] - d.y) < MOVED) return;
    d.moved = true;
    const a = angleAt(p);
    if (a !== null && d.last !== null) {
      // the change since the last move, as a line (±90°): no jump when the pointer passes the mount
      let step = a - d.last;
      step = ((((step + 90) % 180) + 180) % 180) - 90;
      d.delta += step;
    }
    if (a !== null) d.last = a;
    onTurn(clamp(d.base + d.delta), false);
  };
  const up = () => {
    const d = turn.current;
    turn.current = null;
    if (!d || !onTurn) return;
    if (d.moved) onTurn(Math.round(clamp(d.base + d.delta) * 2) / 2, true);
    else onTurn(null, false);
  };
  const cancel = () => {
    turn.current = null;
    onTurn?.(null, false);
  };

  return (
    <svg
      ref={svg}
      className={`mstage ${onTurn ? 'turnable' : ''}`}
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label={`${m.name} at ${fmt(aoa, 1)}°${on ? `: lift ${fmt(lift, 2)} N, drag ${fmt(drag, 3)} N` : ''}`}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={cancel}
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
        <path key={y} className="flow" d={`M14,${y} H${FLOW_X - 22}`} markerEnd="url(#ms-f)" />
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
      {onTurn ? <circle className="grip" cx={gx} cy={gy} r={18} /> : null}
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
