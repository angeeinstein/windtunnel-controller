/* Full-screen plot (mockup WT.openChart): channel picker, the chart, statistics of the visible
   range, export of the visible range. */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from '../lib/icons';
import { chanUnit, fmt } from '../lib/format';
import { seriesStore } from '../store/series';
import { useLive } from '../store/live';
import { Modal } from '../ui/Modal';
import { openOverlay, type Close } from '../ui/overlay-store';
import { ChartPanel } from './ChartPanel';
import type { TimeChart } from './TimeChart';
import { openExport } from '../views/ExportDialog';

export function openPlot(keys: string[], range?: [number, number] | null, span?: number): void {
  openOverlay((close) => <PlotDialog close={close} keys={keys} range={range ?? null} span={span ?? 120} />);
}

const GROUP_ORDER = ['Flow', 'Control', 'Forces', 'Coefficients', 'Raw'];

function PlotDialog({ close, keys, range, span }: { close: Close; keys: string[]; range: [number, number] | null; span: number }) {
  const channels = useLive((s) => s.channels);
  const order = useLive((s) => s.channelOrder);
  const [sel, setSel] = useState<string[]>(keys);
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

  return (
    <Modal
      title="Plot"
      close={close}
      wide
      bodyStyle={{ flex: 1 }}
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
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, height: '100%', minHeight: 0 }}>
        <div className="series-pick">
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
        <div style={{ flex: 1, minHeight: 320, display: 'flex' }}>
          <ChartPanel title="Live data" keys={sel} span={span} range={range} noExpand onView={onView} style={{ flex: 1, boxShadow: 'none' }} />
        </div>
        <div className="tw">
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
                const x = c ? seriesStore.get(k).stats(t0, t1) : null;
                const ap = x?.approx ? '≈ ' : '';
                return (
                  <tr key={k}>
                    <td>
                      <span style={{ display: 'inline-block', width: 10, height: 10, borderRadius: '50%', background: `var(${ch?.color || '--muted'})`, marginRight: 8 }} />
                      {ch?.label ?? k} <span className="muted">{unit}</span>
                    </td>
                    <td className="r num">{x && x.n ? ap + fmt(x.mean * factor, dig) : '—'}</td>
                    <td className="r num">{x && x.n ? ap + fmt(x.sd * factor, dig + 1) : '—'}</td>
                    <td className="r num">{x && x.n ? fmt(x.min * factor, dig) : '—'}</td>
                    <td className="r num">{x && x.n ? fmt(x.max * factor, dig) : '—'}</td>
                    <td className="r num">{x ? (x.approx ? `${x.n} bins` : x.n) : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="muted" style={{ fontSize: 14 }}>
          Drag to move through time · pinch or mouse wheel to zoom · tap for values · double-tap to return to live. Statistics are for the visible time range
          {sel.some((k) => c && seriesStore.get(k).stats(t0, t1).approx) ? '; ≈ marks values computed from stored averages (older data)' : ''}.
        </div>
      </div>
    </Modal>
  );
}
