/* The planned timeline (Sequences mockup): one lane per output the sequence sets, from the
   server's plan (a dry run with the tunnel's model, `plan.spans`): ramps, steps, holds, and the
   waits until steady as estimates (hatched). A playhead while it runs. */
import { useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import type { Plan, PlanSpan } from '../../api/models';
import { clock, findOutput, num, withUnit, type SeqOutput } from '../../lib/sequences';

const ORDER = ['airspeed', 'fan', 'aoa'];

/** The lanes in the order the mockup shows them: the tunnel's first. */
function lanesOf(plan: Plan): string[] {
  const keys = Object.keys(plan.spans).filter((k) => plan.spans[k]?.length);
  return keys.sort((a, b) => (ORDER.indexOf(a) + 1 || 99) - (ORDER.indexOf(b) + 1 || 99) || a.localeCompare(b));
}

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

export function Timeline({ plan, outs, at }: { plan: Plan; outs: SeqOutput[]; at?: number | null }) {
  const [ref, W] = useWidth();
  const hatch = `h${useId().replace(/[^A-Za-z0-9]/g, '')}`;
  const keys = lanesOf(plan);
  const lanes = keys.map((k) => {
    const o = findOutput(outs, k);
    const bar = o?.kind === 'switch' || o?.kind === 'light';
    return { k, o, bar, h: bar ? 34 : 62 };
  });
  const marks = plan.marks ?? [];
  const H = lanes.reduce((a, l) => a + l.h, 0) + (marks.length ? 30 : 0) + 26;
  const tot = Math.max(1, plan.duration_s * 1.02);
  const x0 = 8;
  const x1 = W - 8;
  const X = (t: number) => x0 + ((x1 - x0) * t) / tot;
  const parts: ReactNode[] = [];
  let y = 0;
  lanes.forEach((l, li) => {
    const top = y;
    const bot = y + l.h;
    const spans: PlanSpan[] = plan.spans[l.k] ?? [];
    parts.push(<line key={`b${li}`} x1={0} x2={W} y1={bot} y2={bot} stroke="var(--line-2)" />);
    if (l.bar) {
      spans.forEach((s, i) => {
        const v = s.to ?? s.from ?? 0;
        if (!(v > 0) || s.t1 <= s.t0) return;
        parts.push(
          <rect
            key={`r${li}-${i}`}
            x={X(s.t0)}
            y={top + 16}
            width={Math.max(1, X(s.t1) - X(s.t0))}
            height={l.h - 22}
            rx={2}
            fill="var(--set)"
            fillOpacity={l.o?.kind === 'light' ? 0.35 + (0.6 * Math.min(100, v)) / 100 : 0.8}
            stroke="var(--line)"
          />,
        );
      });
      parts.push(
        <text key={`t${li}`} x={x0} y={top + 12} className="lb">
          {l.k}
        </text>,
      );
    } else {
      const vs = spans.flatMap((s) => [s.from, s.to]).filter((v): v is number => v !== null && Number.isFinite(v));
      let lo = Math.min(0, ...vs);
      let hi = Math.max(...vs, lo + 1e-6);
      if (hi - lo < 1e-6) hi = lo + 1;
      const Y = (v: number) => bot - 6 - ((l.h - 24) * (v - lo)) / (hi - lo);
      let d = '';
      let pen = false;
      let last: number | null = null;
      for (const s of spans) {
        if (s.kind === 'estimate')
          parts.push(
            <rect
              key={`e${li}-${s.t0}`}
              x={X(s.t0)}
              y={top + 16}
              width={Math.max(2, X(s.t1) - X(s.t0))}
              height={l.h - 20}
              fill={`url(#${hatch})`}
              stroke="var(--q)"
              strokeOpacity={0.5}
            />,
          );
        const a: number | null = s.from ?? last;
        const b: number | null = s.to ?? a;
        if (a === null || b === null) continue;
        if (!pen || last === null || Math.abs(last - a) > 1e-9 || s.kind === 'step') d += `${pen ? 'L' : 'M'}${X(s.t0).toFixed(1)} ${Y(pen && last !== null && s.kind === 'step' ? last : a).toFixed(1)}`;
        if (s.kind === 'step') d += `L${X(s.t0).toFixed(1)} ${Y(b).toFixed(1)}`;
        d += `L${X(s.t1).toFixed(1)} ${Y(b).toFixed(1)}`;
        pen = true;
        last = b;
      }
      if (lo < 0) parts.push(<line key={`z${li}`} x1={x0} x2={x1} y1={Y(0)} y2={Y(0)} stroke="var(--line)" strokeDasharray="3 3" />);
      parts.push(<path key={`p${li}`} d={d} fill="none" stroke="var(--set)" strokeWidth={2.2} strokeLinejoin="round" />);
      lo = Math.min(...vs);
      hi = Math.max(...vs);
      parts.push(
        <text key={`t${li}`} x={x0} y={top + 12} className="lb">
          {l.k}
        </text>,
        <text key={`u${li}`} x={x1} y={top + 12} textAnchor="end">
          {vs.length ? `${num(lo)} to ${withUnit(num(hi), l.o?.unit)}` : ''}
        </text>,
      );
    }
    y = bot;
  });
  if (marks.length) {
    // the marks: a triangle at each, its text on hover
    parts.push(
      <text key="ml" x={x0} y={y + 12} className="lb">
        marks
      </text>,
    );
    marks.forEach((m, i) =>
      parts.push(
        <path key={`m${i}`} d={`M${X(m.t)} ${y + 16}l5 9h-10z`} fill="var(--fan)">
          <title>{m.text}</title>
        </path>,
      ),
    );
    y += 30;
    parts.push(<line key="mb" x1={0} x2={W} y1={y} y2={y} stroke="var(--line-2)" />);
  }
  const steps = [10, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200];
  const stp = steps.find((s) => tot / s <= (W - 16) / 64) ?? 14400;
  for (let t = 0; t <= tot; t += stp) {
    const x = X(t);
    parts.push(
      <line key={`g${t}`} x1={x} x2={x} y1={0} y2={y} stroke="var(--line-2)" strokeDasharray="2 4" />,
      <text key={`gl${t}`} x={x} y={y + 17} textAnchor={t ? 'middle' : 'start'}>
        {clock(t)}
      </text>,
    );
  }
  parts.push(<line key="end" x1={X(plan.duration_s)} x2={X(plan.duration_s)} y1={0} y2={y} stroke="var(--muted)" strokeWidth={1.5} />);
  if (at !== null && at !== undefined) parts.push(<line key="now" x1={X(Math.min(at, plan.duration_s))} x2={X(Math.min(at, plan.duration_s))} y1={0} y2={y + 4} stroke="var(--fg)" strokeWidth={2} />);
  return (
    <div className="sq-fig" ref={ref} style={{ height: H }}>
      {W && lanes.length ? (
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Planned timeline">
          <defs>
            <pattern id={hatch} width={6} height={6} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
              <rect width={2.2} height={6} fill="var(--q)" opacity={0.45} />
            </pattern>
          </defs>
          {parts}
        </svg>
      ) : lanes.length ? null : (
        <p className="muted" style={{ margin: 0 }}>
          The sequence sets no output.
        </p>
      )}
    </div>
  );
}

/** The lanes' legend. */
export function TimelineLegend({ plan }: { plan: Plan }) {
  const est = Object.values(plan.spans).some((ss) => ss.some((s) => s.kind === 'estimate'));
  return est || plan.marks?.length ? (
    <div className="sq-legend">
      {est ? (
        <span>
          <i style={{ background: 'repeating-linear-gradient(45deg,var(--q) 0 2px,transparent 2px 5px)', border: '1px solid var(--q)' }} />
          waiting (estimated)
        </span>
      ) : null}
      {plan.marks?.length ? (
        <span>
          <i style={{ background: 'var(--fan)', width: 10, clipPath: 'polygon(50% 0,100% 100%,0 100%)' }} />
          mark
        </span>
      ) : null}
    </div>
  ) : null;
}
