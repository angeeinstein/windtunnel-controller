/* A run's results tables (Sequences mockup): the table filling live while the sequence runs
   (results.changed), a plot of any two columns (presets C_L vs α, C_D vs α, the drag polar and
   lift vs α), one line per value of the outer loop, and Export CSV. */
import { useEffect, useMemo, useState } from 'react';
import { api, errorMessage } from '../../api/client';
import type { ResultRun, ResultTable, ResultsResponse } from '../../api/models';
import { XYPlot, type XYSeries } from '../../chart/XYPlot';
import { dateTime, fmt } from '../../lib/format';
import { Icon } from '../../lib/icons';
import { num } from '../../lib/sequences';
import { onEvent } from '../../store/live';
import { infoDialog } from '../../ui/dialogs';
import { HelpButton } from '../../ui/HelpButton';

/** A row as numbers by column key (the loop values, the settings, each channel's mean), and
    each channel's spread (standard deviation) apart, by the same key: no spread can take the
    place of a column (a loop variable may be called `lift_sd`). */
export interface Flat {
  v: Record<string, number | null>;
  sd: Record<string, number | null>;
}

export interface Col {
  key: string;
  /** as written (a loop variable `airspeed` has the key `airspeed_loop`) */
  name: string;
  unit: string;
  group: 'vars' | 'set' | 'values';
}

export function flatTable(t: ResultTable): { cols: Col[]; rows: Flat[]; vars: string[] } {
  const cols: Col[] = [];
  // loop values first, then the settings, then the channels, as the mockup's table
  const order = { vars: 0, set: 1, values: 2 };
  for (const c of [...t.columns].sort((a, b) => order[a.group] - order[b.group])) {
    cols.push({ key: c.key, name: c.group === 'set' ? `set ${c.name}` : c.name, unit: c.unit, group: c.group });
  }
  const rows = t.rows.map((r) => {
    const f: Flat = { v: {}, sd: {} };
    for (const c of t.columns) {
      if (c.group === 'vars') f.v[c.key] = r.vars?.[c.name] ?? null;
      else if (c.group === 'set') f.v[c.key] = r.set?.[c.name] ?? null;
      else {
        const v = r.values?.[c.name];
        f.v[c.key] = v?.[0] ?? null;
        f.sd[c.key] = v?.[1] ?? null;
      }
    }
    return f;
  });
  return { cols, rows, vars: t.columns.filter((c) => c.group === 'vars').map((c) => c.key) };
}

/** The columns the table shows: not the spreads (the CSV has them), and the raw node channels
    (`balance.drag.raw`) only when asked. */
const shownCols = (cols: Col[], all: boolean) => cols.filter((c) => all || c.group !== 'values' || !c.key.includes('.'));

/** Decimals for a column, from its values' size. */
function digitsFor(rows: Flat[], k: string): number {
  let m = 0;
  for (const r of rows) {
    const v = r.v[k];
    if (v !== null && v !== undefined && Number.isFinite(v)) m = Math.max(m, Math.abs(v));
  }
  if (!m) return 2;
  return Math.max(0, Math.min(5, 3 - Math.floor(Math.log10(m))));
}

export function ResultsTable({ cols, rows, last, fresh, all = false }: { cols: Col[]; rows: Flat[]; last?: number; fresh?: boolean; all?: boolean }) {
  const show = shownCols(cols, all);
  const list = last ? rows.slice(-last) : rows;
  const off = rows.length - list.length;
  const dig = Object.fromEntries(show.map((c) => [c.key, digitsFor(rows, c.key)]));
  return (
    <table className="t">
      <thead>
        <tr>
          <th className="r">#</th>
          {show.map((c) => (
            <th key={c.key} className="r">
              {c.name}
              {c.unit ? <span>{c.unit}</span> : null}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {list.map((r, i) => (
          <tr key={off + i} className={fresh && i === list.length - 1 ? 'sq-newrow' : ''}>
            <td className="r num muted">{off + i + 1}</td>
            {show.map((c) => (
              <td key={c.key} className="r num">
                {r.v[c.key] === null || r.v[c.key] === undefined ? '–' : fmt(r.v[c.key], dig[c.key]).replace('-', '−')}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** A run's results, loaded again when a capture adds a row. */
export function useResults(run: number | null): [ResultsResponse | null, string] {
  const [data, setData] = useState<ResultsResponse | null>(null);
  const [err, setErr] = useState('');
  const [n, setN] = useState(0);
  useEffect(() => {
    if (run === null) return;
    let live = true;
    api.get('/api/sequences/results', { query: { run } }).then(
      (r) => {
        if (!live) return;
        setData(r);
        setErr('');
      },
      (e: unknown) => live && setErr(errorMessage(e)),
    );
    return () => {
      live = false;
    };
  }, [run, n]);
  useEffect(() => onEvent('results.changed', (d) => d.run_id === run && setN((x) => x + 1)), [run]);
  return [run === null ? null : data, err];
}

/** The touchscreen at the tunnel opens the UI on the Pi itself: a download would land on the Pi. */
const onTouchscreen = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);

const PRESETS: [string, string, string][] = [
  ['aoa', 'cl', 'C_L vs α'],
  ['aoa', 'cd', 'C_D vs α'],
  ['cd', 'cl', 'Drag polar'],
  ['aoa', 'lift', 'Lift vs α'],
];

const COLORS = ['--q', '--set', '--lift', '--drag', '--fan', '--c1', '--c4', '--c5', '--c3'];

/** The column for a preset's name (CL, cl, C_L …), preferring the measured one over a setting. */
function colFor(cols: Col[], want: string): string | null {
  const norm = (k: string) => k.toLowerCase().replace(/_/g, '');
  const hit = (pred: (k: string) => boolean) => cols.find((c) => pred(c.key))?.key ?? null;
  return hit((k) => norm(k) === want) ?? hit((k) => norm(k) === `set${want}`) ?? (want === 'aoa' ? hit((k) => norm(k) === 'alpha' || norm(k) === 'a') : null);
}

export function ResultsView({ run, table }: { run: number; table: string | null }) {
  const [data, err] = useResults(run);
  const [all, setAll] = useState(false);
  const [runs, setRuns] = useState<ResultRun[] | null>(null);
  const tables = data?.tables ?? [];
  const t = tables.find((x) => x.name === table) ?? tables[0] ?? null;
  const flat = useMemo(() => (t ? flatTable(t) : null), [t]);
  const seqId = data?.sequence?.id ?? null;
  useEffect(() => {
    if (seqId === null) return;
    let live = true;
    api
      // the query is optional in the schema, which the typed client does not take
      .get('/api/sequences/results/runs', { query: { sequence: seqId } } as never)
      .then((r) => live && setRuns(r.runs))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [seqId, data?.tables.length]);
  if (err)
    return (
      <div className="page">
        <a className="backlink" href="#sequences">
          <Icon name="back" />
          Sequences
        </a>
        <div className="note crit">{err}</div>
      </div>
    );
  if (!data) return <div className="page muted">Loading the results…</div>;
  const live = !!data.run && data.run.t1 === null;
  const t0 = data.run?.t0 ?? t?.rows[0]?.t ?? 0;
  const exportUrl = t ? `/api/sequences/results/export?run=${run}&table=${encodeURIComponent(t.name)}` : undefined;
  const choices = (runs ?? []).flatMap((r) => r.tables.map((x) => ({ run: r.run_id, table: x.name, label: `${x.name} · ${dateTime(r.t0 / 1e6)} · ${x.rows} rows` })));
  if (!choices.some((c) => c.run === run && c.table === t?.name) && t) choices.unshift({ run, table: t.name, label: `${t.name} · ${dateTime(t0 / 1e6)}` });
  return (
    <div className="page">
      <a className="backlink" href="#sequences">
        <Icon name="back" />
        Sequences
      </a>
      <div className="page-h">
        <div>
          <div className="ttl">
            <h1>Results{t ? `: ${t.name}` : ''}</h1>
            <HelpButton topic="sequences/results" about="results tables" />
          </div>
          <p>
            {data.sequence?.name ?? data.run?.name ?? 'A sequence'} · run {dateTime(t0 / 1e6)} · {flat?.rows.length ?? 0} rows
            {live ? ' · filling while the sequence runs' : ''}
          </p>
        </div>
        <span className="sp" />
        {choices.length > 1 ? (
          <select
            aria-label="Results"
            value={`${run}|${t?.name ?? ''}`}
            onChange={(e) => {
              const [r, tb] = e.target.value.split('|');
              location.hash = `sequences?results=${r}&table=${encodeURIComponent(tb)}`;
            }}
          >
            {choices.map((c) => (
              <option key={`${c.run}|${c.table}`} value={`${c.run}|${c.table}`}>
                {c.label}
              </option>
            ))}
          </select>
        ) : null}
        {!t ? null : onTouchscreen ? (
          <button
            className="btn pri"
            onClick={() =>
              infoDialog(
                'Export CSV',
                'A download here would land on the tunnel computer. Open this page on a laptop or phone connected to the tunnel (same address, Sequences → Results) to download the CSV, or save the whole run to a USB stick under Data.',
              )
            }
          >
            <Icon name="export" />
            Export CSV
          </button>
        ) : (
          <a className="btn pri" href={exportUrl} download>
            <Icon name="export" />
            Export CSV
          </a>
        )}
      </div>
      {!t || !flat ? (
        <div className="panel pb muted">{live ? 'No rows yet: they appear as each capture finishes.' : 'This run captured nothing: its sequence ended before a capture finished, or has no capture.'}</div>
      ) : (
        <div className="sq-rescols">
          <PlotPanel key={t.name} cols={flat.cols} rows={flat.rows} vars={flat.vars} />
          <section className="panel">
            <div className="ph">
              <h2>Table</h2>
              <span className="sp" />
              <span className="faint" style={{ fontSize: 14 }}>
                each row: averages over the capture, settings and loop values
              </span>
              {flat.cols.some((c) => c.group === 'values' && c.key.includes('.')) ? (
                <button className="btn sm" onClick={() => setAll(!all)}>
                  {all ? 'Fewer columns' : 'All columns'}
                </button>
              ) : null}
            </div>
            <div className="tw sq-restable">
              <ResultsTable cols={flat.cols} rows={flat.rows} fresh={live} all={all} />
            </div>
            <div className="pb muted" style={{ fontSize: 14 }}>
              Every row also holds each channel's spread (standard deviation) and number of samples. Export CSV has them all, with a line of units, ready for MATLAB's readtable.
            </div>
          </section>
        </div>
      )}
    </div>
  );
}

/** The x range of the points with a margin, so the dots at the ends show whole. */
function padded(series: XYSeries[]): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const s of series)
    for (let i = 0; i < s.x.length; i++) {
      lo = Math.min(lo, s.x[i]);
      hi = Math.max(hi, s.x[i]);
    }
  const pad = (hi - lo) * 0.06 || Math.abs(hi) * 0.1 || 1;
  return [lo - pad, hi + pad];
}

function PlotPanel({ cols, rows, vars }: { cols: Col[]; rows: Flat[]; vars: string[] }) {
  const numeric = cols;
  const presets = PRESETS.map(([x, y, label]) => ({ x: colFor(cols, x), y: colFor(cols, y), label })).filter((p): p is { x: string; y: string; label: string } => !!p.x && !!p.y);
  const [axes, setAxes] = useState<{ x: string; y: string } | null>(null);
  const x = axes?.x ?? presets[0]?.x ?? numeric[0]?.key ?? '';
  const y = axes?.y ?? presets[0]?.y ?? numeric[1]?.key ?? numeric[0]?.key ?? '';
  const group = vars.length > 1 ? vars[0] : null;
  const col = (k: string) => cols.find((c) => c.key === k);
  const axisTitle = (k: string) => {
    const c = col(k);
    return c?.unit ? `${c.name} (${c.unit})` : (c?.name ?? k);
  };
  const series = (() => {
    const groups = new Map<string, Flat[]>();
    for (const r of rows) {
      if (r.v[x] === null || r.v[y] === null || r.v[x] === undefined || r.v[y] === undefined) continue;
      const g = group ? `${col(group)?.name ?? group} = ${num(r.v[group])}` : y;
      groups.set(g, [...(groups.get(g) ?? []), r]);
    }
    return [...groups.entries()].map(
      ([label, rs], i): XYSeries => ({
        label,
        x: rs.map((r) => r.v[x] as number),
        y: rs.map((r) => r.v[y] as number),
        err: col(y)?.group === 'values' ? rs.map((r) => r.sd[y] ?? null) : undefined,
        color: COLORS[i % COLORS.length],
        dots: true,
      }),
    );
  })();
  return (
    <section className="panel">
      <div className="ph">
        <h2>Plot</h2>
        <span className="sp" />
        {group ? (
          <span className="faint" style={{ fontSize: 14 }}>
            one line per {col(group)?.name ?? group}
          </span>
        ) : null}
      </div>
      <div className="pb" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {presets.length ? (
          <div className="seg sm wrap">
            {presets.map((p) => (
              <button key={p.label} className={p.x === x && p.y === y ? 'on' : ''} onClick={() => setAxes({ x: p.x, y: p.y })}>
                {p.label}
              </button>
            ))}
          </div>
        ) : null}
        <div className="sq-axes">
          <label>
            Across
            <select value={x} onChange={(e) => setAxes({ x: e.target.value, y })}>
              {numeric.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Up
            <select value={y} onChange={(e) => setAxes({ x, y: e.target.value })}>
              {numeric.map((c) => (
                <option key={c.key} value={c.key}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        {series.length ? (
          <XYPlot series={series} x={axisTitle(x)} y={axisTitle(y)} height={300} label={`${y} against ${x}`} xRange={padded(series)} />
        ) : (
          <p className="muted" style={{ margin: 0 }}>
            No rows with both values yet.
          </p>
        )}
      </div>
    </section>
  );
}
