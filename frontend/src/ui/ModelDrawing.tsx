/* The model as a drawing with its dimensions (D50, D51), like a CAD drawing: an airfoil's section
   to scale with the rod, chord and span; another model as a plain outline with its mount, its
   moment reference point and its reference values. With onEdit the numbers are buttons: tap one
   to change it. The calibration wizard adds its weights (marks). ModelIcon is the small picture
   in the library list. */
import type { KeyboardEvent } from 'react';
import type { ModelDims } from '../api/models';
import { fmt } from '../lib/format';
import { geometry, topAt } from '../lib/shapes';

export type Dimension = 'chord' | 'pivot' | 'span' | 'area' | 'ref_offset';

export interface Mark {
  /** along the model from the rod or mount, mm (behind it positive) */
  pos_mm: number;
  kind: 'mass' | 'pull';
  label: string;
  /** the weight being set up now (drawn highlighted) */
  current?: boolean;
}

interface Props {
  m: ModelDims;
  onEdit?: (d: Dimension) => void;
  marks?: Mark[];
}

const W = 360;
const XL = 34; // front of the model
const CP = 262; // drawn length in pixels
const YC = 96; // reference line
const mm = (m: number) => `${fmt(m * 1000, Math.abs(m * 1000) < 100 ? 1 : 0)} mm`;
const pathOf = (pts: [number, number][], x0: number, y0: number, s: number) =>
  pts.map(([x, y], i) => `${i ? 'L' : 'M'}${(x0 + x * s).toFixed(1)},${(y0 - y * s).toFixed(1)}`).join(' ') + 'Z';

export function ModelDrawing({ m, onEdit, marks = [] }: Props) {
  const g = geometry(m);
  const air = m.kind === 'airfoil';
  const rx = XL + g.mount * CP;
  const fx = XL + g.ref * CP;
  const te = XL + CP;
  const pxPerMm = g.length > 0 ? CP / (g.length * 1000) : 0;
  const pyTop = 184;
  const pyH = 46;
  const edit = (d: Dimension) => onEdit && (() => onEdit(d));
  const label = air
    ? `${m.name}: chord ${mm(m.chord)}, rod ${mm(m.pivot)} from the leading edge, span ${mm(m.span)}`
    : `${m.name}: reference area ${fmt(m.area, 4)} m², reference length ${mm(m.chord)}, reference point ${mm(m.ref_offset)} behind the mount`;
  return (
    <svg className="mdraw" viewBox={`0 0 ${W} ${air ? pyTop + pyH + 8 : YC + 100}`} role={onEdit ? 'group' : 'img'} aria-label={label}>
      <defs>
        <marker id="md-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0,0 L10,5 L0,10 z" />
        </marker>
      </defs>
      <path className="flow" d={`M4,${YC} H${XL - 12}`} markerEnd="url(#md-arrow)" />
      {air ? (
        <>
          {/* rod position: leading edge → rod */}
          <path className="ext" d={`M${XL},${YC - 6} V22 M${rx},${YC - 6} V22`} />
          <DimLine x1={XL} x2={rx} y={28} />
          <Dim x={rx - XL < 110 ? rx + 8 : (XL + rx) / 2} y={28} anchor={rx - XL < 110 ? 'start' : 'middle'} text={`Rod ${mm(m.pivot)}`} title="Rod: distance from the leading edge" onEdit={edit('pivot')} />
        </>
      ) : (
        <>
          <Dim x={XL + CP * 0.25} y={24} text={`Area ${fmt(m.area, 4)} m²`} title="Reference area" onEdit={edit('area')} />
          <Dim x={XL + CP * 0.74} y={24} text={`Ref. length ${mm(m.chord)}`} title="Reference length" onEdit={edit('chord')} />
        </>
      )}
      <path className="chordline" d={`M${XL - 8},${YC} H${te + 8}`} />
      <path className="section" d={pathOf(g.pts, XL, YC, CP)} />
      {marks.map((k, i) => (
        <MarkShape key={i} k={k} x={rx + k.pos_mm * pxPerMm} pts={g.pts} te={te} />
      ))}
      <circle className="rod" cx={rx} cy={YC} r={4.5} />
      <g className="refpt" transform={`translate(${fx},${YC})`}>
        <circle r={5} />
        <path d="M-8,0H8M0,-8V8" />
      </g>
      {air ? (
        <>
          {/* chord: leading edge → trailing edge */}
          <path className="ext" d={`M${XL},${YC + 8} V${YC + 50} M${te},${YC + 4} V${YC + 50}`} />
          <DimLine x1={XL} x2={te} y={YC + 44} />
          <Dim x={(XL + te) / 2} y={YC + 44} text={`Chord ${mm(m.chord)}`} title="Chord" onEdit={edit('chord')} />
          {/* seen from above: the span, the rod along it */}
          <text className="cap" x={XL} y={pyTop - 7}>
            seen from above (span not to scale)
          </text>
          <rect className="plan" x={XL} y={pyTop} width={CP} height={pyH} rx={3} />
          <path className="rodline" d={`M${rx},${pyTop - 3} V${pyTop + pyH + 3}`} />
          <Dim x={XL + CP * 0.62} y={pyTop + pyH / 2} text={`Span ${mm(m.span)}`} title="Span" onEdit={edit('span')} />
        </>
      ) : (
        <>
          {/* moment reference point: mount → point */}
          <path className="ext" d={`M${rx},${YC + 8} V${YC + 50} M${fx},${YC + 8} V${YC + 50}`} />
          <DimLine x1={Math.min(rx, fx)} x2={Math.max(rx, fx)} y={YC + 44} />
          <Dim
            x={Math.max(rx, fx) + 8}
            y={YC + 44}
            anchor="start"
            text={`Ref. point ${mm(Math.abs(m.ref_offset))} ${m.ref_offset >= 0 ? 'behind' : 'in front'}`}
            title="Moment reference point: distance behind the mount (in front: negative)"
            onEdit={edit('ref_offset')}
          />
          <text className="cap" x={XL} y={YC + 86}>
            Outline only shows the idea: dot = mount, cross = moment reference point.
          </text>
        </>
      )}
    </svg>
  );
}

function DimLine({ x1, x2, y }: { x1: number; x2: number; y: number }) {
  return <path className="dimline" d={`M${x1},${y} H${x2} M${x1},${y - 5} V${y + 5} M${x2},${y - 5} V${y + 5}`} />;
}

/** A number on a dimension line; a button when it can be changed. */
function Dim({ x, y, text, title, onEdit, anchor = 'middle' }: { x: number; y: number; text: string; title: string; onEdit?: () => void; anchor?: 'middle' | 'start' }) {
  const w = text.length * 8.4 + 20;
  const x0 = Math.min(W - w - 2, anchor === 'middle' ? x - w / 2 : x);
  const key = (e: KeyboardEvent) => {
    if (onEdit && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      // The number pad it opens listens for Enter on the document: this Enter must not reach it.
      e.stopPropagation();
      if (!e.repeat) onEdit();
    }
  };
  return (
    <g
      className={onEdit ? 'dim edit' : 'dim'}
      onClick={onEdit}
      onKeyDown={key}
      role={onEdit ? 'button' : undefined}
      tabIndex={onEdit ? 0 : undefined}
      aria-label={onEdit ? `${title}: ${text}. Change` : undefined}
    >
      {onEdit ? <rect className="hit" x={x0 - 6} y={y - 22} width={w + 12} height={44} /> : null}
      <rect x={x0} y={y - 15} width={w} height={30} rx={15} />
      <text x={x0 + w / 2} y={y + 5.5} textAnchor="middle">
        {text}
      </text>
    </g>
  );
}

function MarkShape({ k, x, pts, te }: { k: Mark; x: number; pts: [number, number][]; te: number }) {
  const cls = `mark ${k.kind}${k.current ? ' current' : ''}`;
  if (k.kind === 'pull') {
    // the string, tied at the rod's height, led downstream over the pulley
    return (
      <g className={cls}>
        <path d={`M${te + 4},${YC} H${W - 6}`} markerEnd="url(#md-arrow)" />
        <text x={W - 6} y={YC - 8} textAnchor="end">
          {k.label}
        </text>
      </g>
    );
  }
  const xc = Math.min(te - 6, Math.max(XL + 6, x));
  const top = YC - topAt(pts, (xc - XL) / CP) * CP;
  return (
    <g className={cls}>
      <rect x={xc - 9} y={top - 13} width={18} height={12} rx={2} />
      <text x={xc} y={top - 18} textAnchor="middle">
        {k.label}
      </text>
    </g>
  );
}

/** The model's outline, small, for lists. */
export function ModelIcon({ m }: { m: ModelDims }) {
  const g = geometry(m);
  const xs = g.pts.map((p) => p[0]);
  const ys = g.pts.map((p) => p[1]);
  const x0 = Math.min(...xs);
  const y0 = Math.min(...ys);
  const y1 = Math.max(...ys);
  const s = Math.min(76 / Math.max(1e-3, Math.max(...xs) - x0), 26 / Math.max(0.05, y1 - y0));
  const d = g.pts.map(([x, y], i) => `${i ? 'L' : 'M'}${(2 + (x - x0) * s).toFixed(1)},${(15 - (y - (y0 + y1) / 2) * s).toFixed(1)}`).join('') + 'Z';
  return (
    <svg className="micon" viewBox="0 0 80 30" width={80} height={30} aria-hidden="true">
      <path d={d} />
    </svg>
  );
}
