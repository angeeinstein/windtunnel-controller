/* A plot panel as in the mockup: title, window buttons (30 s … 1 h), LIVE / PAUSED badge,
   zoom buttons, expand button, legend and the canvas chart. */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Icon } from '../lib/icons';
import { chanUnit } from '../lib/format';
import { useLive } from '../store/live';
import { TimeChart, type SeriesView } from './TimeChart';

const WINDOWS: [number, string][] = [
  [30, '30 s'],
  [120, '2 min'],
  [600, '10 min'],
  [3600, '1 h'],
];

export interface ChartPanelProps {
  title: string;
  keys: string[];
  span?: number;
  /** Show this range (s) instead of following live. */
  range?: [number, number] | null;
  noExpand?: boolean;
  onExpand?: (keys: string[], range: [number, number] | null, span: number) => void;
  onView?: (c: TimeChart) => void;
  /** More buttons in the header, before the zoom buttons (the plot dialog's "Plot only"). */
  extra?: ReactNode;
  style?: CSSProperties;
  className?: string;
}

export function useSeriesViews(keys: string[]): SeriesView[] {
  const channels = useLive((s) => s.channels);
  const vunit = useLive((s) => s.display.vunit);
  const keyStr = keys.join(',');
  return useMemo(
    () =>
      (keyStr ? keyStr.split(',') : []).map((k) => {
        const c = channels[k];
        const { unit, factor } = chanUnit(c);
        return {
          key: k,
          label: c?.label ?? k,
          unit,
          factor,
          digits: c?.digits ?? 2,
          color: c?.color || '--muted',
          dashed: k === 'control.setpoint',
        };
      }),
    // vunit is read inside chanUnit
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [keyStr, channels, vunit],
  );
}

export function ChartPanel({ title, keys, span = 120, range, noExpand, onExpand, onView, extra, style, className }: ChartPanelProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const chartRef = useRef<TimeChart | null>(null);
  const [live, setLiveFlag] = useState(!range);
  const [curSpan, setCurSpan] = useState(span);
  const views = useSeriesViews(keys);
  const decimal = useLive((s) => s.display.decimal);
  const theme = useLive((s) => s.display.theme);
  const onViewRef = useRef(onView);
  onViewRef.current = onView;

  useEffect(() => {
    const c = new TimeChart(canvas.current!, {
      series: views,
      span,
      decimal,
      onView: (ch) => {
        setLiveFlag(ch.live);
        setCurSpan(ch.span);
        onViewRef.current?.(ch);
      },
    });
    chartRef.current = c;
    if (range) c.setRange(range[0], range[1]);
    onViewRef.current?.(c);
    return () => {
      c.destroy();
      chartRef.current = null;
    };
    // created once; series and settings are pushed below
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    chartRef.current?.setSeries(views);
  }, [views]);

  useEffect(() => {
    const c = chartRef.current;
    if (!c) return;
    c.decimal = decimal;
    c.readColors();
  }, [decimal, theme]);

  // follow the system colour scheme when the theme is automatic
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const f = () => chartRef.current?.readColors();
    mq.addEventListener('change', f);
    return () => mq.removeEventListener('change', f);
  }, []);

  const c = () => chartRef.current;
  return (
    <section className={`panel plot ${className ?? ''}`} style={style}>
      <div className="ph">
        <h2>{title}</h2>
        <span className="sp" />
        <div className="seg sm" role="group" aria-label="Time window">
          {WINDOWS.map(([s, l]) => (
            <button key={s} className={Math.abs(s - curSpan) < 1 ? 'on' : ''} onClick={() => c()?.setSpan(s)}>
              {l}
            </button>
          ))}
        </div>
        <button className={`live-badge ${live ? '' : 'paused'}`} onClick={() => c()?.goLive()}>
          {live ? 'LIVE' : 'PAUSED · back to live'}
        </button>
        {extra}
        <button className="iconbtn" aria-label="Zoom out" onClick={() => c()?.zoom(1.5)}>
          <Icon name="zout" />
        </button>
        <button className="iconbtn" aria-label="Zoom in" onClick={() => c()?.zoom(1 / 1.5)}>
          <Icon name="zin" />
        </button>
        {noExpand ? null : (
          <button
            className="iconbtn"
            aria-label="Expand"
            onClick={() => {
              const ch = c();
              if (!ch) return;
              onExpand?.(keys, ch.live ? null : [ch.start(), ch.end()], ch.span);
            }}
          >
            <Icon name="expand" />
          </button>
        )}
      </div>
      <div className="legend">
        {views.map((v) => (
          <span key={v.key}>
            <i
              style={
                v.dashed
                  ? { background: `repeating-linear-gradient(90deg,var(${v.color}) 0 5px,transparent 5px 8px)` }
                  : { background: `var(${v.color})` }
              }
            />
            {v.label}
            {v.unit ? ` (${v.unit})` : ''}
          </span>
        ))}
      </div>
      <div className="cv">
        <canvas ref={canvas} />
      </div>
    </section>
  );
}
