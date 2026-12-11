/* Full-screen plot (mockup WT.openChart): channel picker, the chart, statistics of the visible
   range, export of the visible range. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import { Icon } from '../lib/icons';
import { chanUnit, fmt } from '../lib/format';
import { seriesStore } from '../store/series';
import { useLive } from '../store/live';
import { Modal } from '../ui/Modal';
import { openOverlay, type Close } from '../ui/overlay-store';
import { ChartPanel } from './ChartPanel';
import type { TimeChart } from './TimeChart';
import { openExport } from '../views/ExportDialog';

interface ExactStats {
  n: number;
  mean: number | null;
  sd: number | null;
  min: number | null;
  max: number | null;
}

export function openPlot(keys: string[], range?: [number, number] | null, span?: number): void {
  openOverlay((close) => <PlotDialog close={close} keys={keys} range={range ?? null} span={span ?? 120} />);
}

const GROUP_ORDER = ['Flow', 'Control', 'Forces', 'Coefficients', 'Raw'];

function PlotDialog({ close, keys, range, span }: { close: Close; keys: string[]; range: [number, number] | null; span: number }) {
  const channels = useLive((s) => s.channels);
  const order = useLive((s) => s.channelOrder);
  const [sel, setSel] = useState<string[]>(keys);
  // "Plot only": the channel list, the statistics and the hint are hidden, the chart gets all of it
  const [focus, setFocus] = useState(false);
  const chart = useRef<TimeChart | null>(null);
  const [, setTick] = useState(0);

  const groups = useMemo(() => {
    const g = new Map<string, string[]>();
    for (const k of order) {
      const grp = channels[k]?.group ?? 'Raw';
      if (!g.has(grp)) g.set(grp, []);
      g.get(grp)!.push(k);
    }
    return [...g.entries()].sort((a, b) => {
      const ia = GROUP_ORDER.indexOf(a[0]);
      const ib = GROUP_ORDER.indexOf(b[0]);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
  }, [channels, order]);

  // statistics: on every view change, and once a second while live
  useEffect(() => {
    const iv = window.setInterval(() => {
      if (chart.current?.live) setTick((x) => x + 1);
    }, 1000);
    const iv2 = window.setInterval(() => setTick((x) => x + 1), 3000);
    return () => {
      window.clearInterval(iv);
      window.clearInterval(iv2);
    };
  }, []);
  const lastView = useRef(0);
  const onView = (c: TimeChart) => {
    chart.current = c;
    if (performance.now() - lastView.current > 150) {
      lastView.current = performance.now();
      setTick((x) => x + 1);
    }
  };

  const c = chart.current;
  const t1 = c ? c.end() : 0;
  const t0 = c ? c.start() : 0;

  // Older data is held as bucket means, whose spread is far smaller than the samples' own: for
  // channels whose visible range includes such buckets the statistics come from the tunnel
  // computer, over every stored sample (at most every 5 s while the view moves). Results are
  // shown only for the range they were computed for (within 2 % of the span, so a live view that
  // moves on keeps them between requests); otherwise "…".
  const approxKeys = c ? sel.filter((k) => seriesStore.get(k).stats(t0, t1).approx) : [];
  const us0 = Math.round(t0 * 1e6);
  const us1 = Math.round(t1 * 1e6);
  const want = approxKeys.length ? `${approxKeys.join(',')}|${us0}|${us1}` : '';
  const [exact, setExact] = useState<{ t0: number; t1: number; stats: Record<string, ExactStats> | null } | null>(null);
  const lastFetch = useRef(0);
  const seq = useRef(0);
  useEffect(() => {
    if (!want) return;
    const [ch, a, b] = want.split('|');
    const wait = Math.max(400, lastFetch.current + 5000 - Date.now());
    const tm = window.setTimeout(() => {
      lastFetch.current = Date.now();
      const mine = ++seq.current;
      void api
        .get('/api/stats', { query: { ch, t0: Number(a), t1: Number(b) } })
        .then((r) => {
          // an older request that answers late must not replace a newer result
          if (mine === seq.current) setExact({ t0: Number(a), t1: Number(b), stats: (r as { stats: Record<string, ExactStats> }).stats });
        })
        .catch(() => {
          if (mine === seq.current) setExact({ t0: Number(a), t1: Number(b), stats: null }); // shown as "—"
        });
    }, wait);
    return () => window.clearTimeout(tm);
  }, [want]);
  // A live view moves on by up to one refresh (5 s at each end) before the next result arrives.
  const tolerance = 0.02 * Math.max(1, us1 - us0) + (c?.live ? 12e6 : 0);
  const exactFits = !!exact && Math.abs(exact.t0 - us0) + Math.abs(exact.t1 - us1) <= tolerance;

  return (
    <Modal
      title="Plot"
      help="measuring/plots#dialog"
      close={close}
      className="plotdlg"
      bodyStyle={{ flex: 1, minHeight: 0 }}
      footer={
        <>
          <button
            className="btn"
            onClick={() => {
              const ch = chart.current;
              close();
              if (ch) openExport({ range: [ch.start(), ch.end()] });
            }}
          >
            <Icon name="export" /> Export visible range
          </button>
          <button className="btn pri" onClick={close}>
            Close
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, flex: focus ? '1 1 0' : '1 0 auto', minHeight: 0 }}>
        <div className="series-pick" hidden={focus}>
          {groups.map(([, ks]) =>
            ks.map((k) => {
              const ch = channels[k];
              return (
                <label key={k}>
                  <input
                    type="checkbox"
                    checked={sel.includes(k)}
                    onChange={(e) => setSel((s) => (e.target.checked ? [...s, k] : s.filter((x) => x !== k)))}
                  />
                  <span style={{ width: 10, height: 10, borderRadius: '50%', background: `var(${ch?.color || '--muted'})` }} />
                  {ch?.label ?? k}
                </label>
              );
            }),
          )}
        </div>
        <div style={{ flex: 1, display: 'flex', minHeight: focus ? 0 : 'max(340px, 55vh)' }}>
          <ChartPanel
            title="Live data"
            keys={sel}
            span={span}
            range={range}
            noExpand
            onView={onView}
            extra={
              <button className={`btn sm ${focus ? 'pri' : ''}`} aria-pressed={focus} onClick={() => setFocus((f) => !f)}>
                <Icon name="expand" /> {focus ? 'Channels and statistics' : 'Plot only'}
              </button>
            }
            style={{ flex: 1, boxShadow: 'none' }}
          />
        </div>
        <div className="tw" hidden={focus}>
          <table className="t">
            <thead>
              <tr>
                <th>Channel</th>
                <th className="r">Mean</th>
                <th className="r">Std. dev.</th>
                <th className="r">Min</th>
                <th className="r">Max</th>
                <th className="r">Samples</th>
              </tr>
            </thead>
            <tbody>
              {sel.map((k) => {
                const ch = channels[k];
                const { unit, factor } = chanUnit(ch);
                const dig = ch?.digits ?? 2;
                const local = c ? seriesStore.get(k).stats(t0, t1) : null;
                const failed = !!local?.approx && exactFits && exact?.stats === null;
                const ex = local?.approx && exactFits ? exact?.stats?.[k] : undefined;
                // exact numbers, or "…" while they are computed (never the buckets' spread)
                const x = local && !local.approx ? local : ex && ex.n ? { ...ex, mean: ex.mean!, sd: ex.sd!, min: ex.min!, max: ex.max! } : null;
                const waiting = !!local?.approx && !ex && !failed;
                return (
                  <tr key={k}>
                    <td>
                      <span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: '50%', background: `var(${ch?.color || '--muted'})`, marginRight: 8 }} />
                      {ch?.label ?? k} <span className="muted">{unit}</span>
                    </td>
                    <td className="r num">{x && x.n ? fmt(x.mean * factor, dig) : waiting ? '…' : '—'}</td>
                    <td className="r num">{x && x.n ? fmt(x.sd * factor, dig + 1) : waiting ? '…' : '—'}</td>
                    <td className="r num">{x && x.n ? fmt(x.min * factor, dig) : waiting ? '…' : '—'}</td>
                    <td className="r num">{x && x.n ? fmt(x.max * factor, dig) : waiting ? '…' : '—'}</td>
                    <td className="r num">{x ? x.n : waiting ? '…' : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="muted" style={{ fontSize: 14 }} hidden={focus}>
          Drag to move through time · pinch or mouse wheel to zoom · tap for values · double-tap to return to live. Statistics are for every sample in the
          visible time range.
        </div>
      </div>
    </Modal>
  );
}
