/* The model in the test section as a drawing (D50): the section to scale with the rod it is
   mounted on, dimension lines like a CAD drawing, and the numbers on them. With onEdit the
   numbers are buttons: tap one to change it. The calibration wizard adds its weights (marks). */
import type { KeyboardEvent } from 'react';
import { fmt } from '../lib/format';
import { camberAt, outline, upperAt } from '../lib/naca';

export type Dimension = 'chord' | 'pivot' | 'span';

export interface Mark {
  /** along the chord from the rod, mm (behind the rod positive) */
  pos_mm: number;
  kind: 'mass' | 'pull';
  label: string;
  /** the weight being set up now (drawn highlighted) */
  current?: boolean;
}

interface Props {
  name: string;
  chord: number;
  span: number;
  pivot: number;
  onEdit?: (d: Dimension) => void;
  marks?: Mark[];
}

const W = 360;
const XL = 34; // leading edge
const CP = 262; // chord in pixels
const YC = 96; // chord line
const mm = (m: number) => `${fmt(m * 1000, m * 1000 < 100 ? 1 : 0)} mm`;

export function AirfoilDrawing({ name, chord, span, pivot, onEdit, marks = [] }: Props) {
  const pts = outline(name);
  const path = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${(XL + x * CP).toFixed(1)},${(YC - y * CP).toFixed(1)}`).join(' ') + 'Z';
  const f = chord > 0 ? Math.min(1, Math.max(0, pivot / chord)) : 0.25;
  const rx = XL + f * CP;
  const ry = YC - camberAt(name, f) * CP;
  const te = XL + CP;
  const pxPerMm = chord > 0 ? CP / (chord * 1000) : 0;
  const pyTop = 184;
  const pyH = 46;
  const rodLabelRight = rx - XL < 110;
  return (
    <svg className="airfoil" viewBox={`0 0 ${W} ${pyTop + pyH + 8}`} role={onEdit ? 'group' : 'img'} aria-label={`${name}: chord ${mm(chord)}, rod ${mm(pivot)} from the leading edge, span ${mm(span)}`}>
      {/* rod position: leading edge → rod */}
      <path className="ext" d={`M${XL},${YC - 6} V22 M${rx},${ry - 6} V22`} />
      <DimLine x1={XL} x2={rx} y={28} />
      <Dim
        x={rodLabelRight ? rx + 8 : (XL + rx) / 2}
        y={28}
        anchor={rodLabelRight ? 'start' : 'middle'}
        text={`Rod ${mm(pivot)}`}
        title="Rod: distance from the leading edge"
        onEdit={onEdit && (() => onEdit('pivot'))}
      />
      {/* the section, its chord line and the rod */}
      <path className="chordline" d={`M${XL - 8},${YC} H${te + 8}`} />
      <path className="section" d={path} />
      {marks.map((m, i) => (
        <MarkShape key={i} m={m} x={rx + m.pos_mm * pxPerMm} name={name} ry={ry} te={te} />
      ))}
      <circle className="rod" cx={rx} cy={ry} r={4.5} />
      {/* chord: leading edge → trailing edge */}
      <path className="ext" d={`M${XL},${YC + 8} V${YC + 50} M${te},${YC + 4} V${YC + 50}`} />
      <DimLine x1={XL} x2={te} y={YC + 44} />
      <Dim x={(XL + te) / 2} y={YC + 44} text={`Chord ${mm(chord)}`} title="Chord" onEdit={onEdit && (() => onEdit('chord'))} />
      {/* seen from above: the span, the rod along it */}
      <text className="cap" x={XL} y={pyTop - 7}>
        seen from above (span not to scale)
      </text>
      <rect className="plan" x={XL} y={pyTop} width={CP} height={pyH} rx={3} />
      <path className="rodline" d={`M${rx},${pyTop - 3} V${pyTop + pyH + 3}`} />
      <Dim x={XL + CP * 0.62} y={pyTop + pyH / 2} text={`Span ${mm(span)}`} title="Span" onEdit={onEdit && (() => onEdit('span'))} />
      <path className="flow" d={`M4,${YC} H${XL - 12}`} markerEnd="url(#af-arrow)" />
      <defs>
        <marker id="af-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
          <path d="M0,0 L10,5 L0,10 z" />
        </marker>
      </defs>
    </svg>
  );
}

function DimLine({ x1, x2, y }: { x1: number; x2: number; y: number }) {
  return <path className="dimline" d={`M${x1},${y} H${x2} M${x1},${y - 5} V${y + 5} M${x2},${y - 5} V${y + 5}`} />;
}

/** A number on a dimension line; a button when it can be changed. */
function Dim({ x, y, text, title, onEdit, anchor = 'middle' }: { x: number; y: number; text: string; title: string; onEdit?: () => void; anchor?: 'middle' | 'start' }) {
  const w = text.length * 8.4 + 20;
  const x0 = anchor === 'middle' ? x - w / 2 : x;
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

function MarkShape({ m, x, name, ry, te }: { m: Mark; x: number; name: string; ry: number; te: number }) {
  const cls = `mark ${m.kind}${m.current ? ' current' : ''}`;
  if (m.kind === 'pull') {
    // the string, tied at the rod's height, led downstream over the pulley
    return (
      <g className={cls}>
        <path d={`M${te + 4},${ry} H${W - 6}`} markerEnd="url(#af-arrow)" />
        <text x={W - 6} y={ry - 8} textAnchor="end">
          {m.label}
        </text>
      </g>
    );
  }
  const xc = Math.min(te - 6, Math.max(XL + 6, x));
  const top = YC - upperAt(name, (xc - XL) / CP) * CP;
  return (
    <g className={cls}>
      <rect x={xc - 9} y={top - 13} width={18} height={12} rx={2} />
      <text x={xc} y={top - 18} textAnchor="middle">
        {m.label}
      </text>
    </g>
  );
}
