/* Controls for the outputs on the nodes (D57): a switch, a slider for a dimmable output (0-100 %),
   or an angle for a servo, entered on the keypad. The backend keeps the value and repeats it to
   the node; "now" is what the node reports it drives. Used on the node cards and, for outputs
   chosen in Configure, as cards on the Tunnel screen. */
import { useRef, useState } from 'react';
import { api, errorMessage } from '../api/client';
import type { OutputInfo } from '../api/models';
import { fmt } from '../lib/format';
import { useOutputs } from '../lib/outputs';
import { useLive } from '../store/live';
import { keypad } from './dialogs';
import { toast } from './overlay-store';

const send = (o: OutputInfo, value: number) =>
  api.put('/api/outputs/{key}', { path: { key: o.key }, body: { value } }).catch((e: unknown) => toast(errorMessage(e), 'err'));

/** What the node reports it drives now (its `<key>_cmd` channel), or null. */
function useReported(o: OutputInfo): number | null {
  return useLive((s) => {
    const v = s.values[`${o.key}_cmd`];
    return v?.fresh ? v.v : null;
  });
}

export function OutputControl({ o }: { o: OutputInfo }) {
  const now = useReported(o);
  const off = !o.online;
  if (o.kind === 'switch') {
    const on = (o.value ?? now ?? 0) >= 0.5;
    return (
      <div className="outctl">
        <button
          className={`toggle ${on ? 'on' : ''}`}
          role="switch"
          aria-checked={on}
          aria-label={`${o.component} ${on ? 'on' : 'off'}`}
          disabled={off}
          onClick={(e) => {
            e.stopPropagation();
            void send(o, on ? 0 : 1);
          }}
        >
          <i />
        </button>
        <span className="muted">{off ? 'node offline' : on ? 'On' : 'Off'}</span>
      </div>
    );
  }
  if (o.kind === 'level') return <LevelControl o={o} now={now} />;
  const lo = o.min ?? undefined;
  const hi = o.max ?? undefined;
  return (
    <div className="outctl">
      <button
        className="btn"
        disabled={off}
        onClick={(e) => {
          e.stopPropagation();
          keypad({
            title: `${o.component} on ${o.node_name}`,
            unit: o.unit,
            value: o.value ?? now ?? 0,
            min: lo,
            max: hi,
            dig: 1,
            hint: lo !== undefined && hi !== undefined ? `From ${fmt(lo, 1)}${o.unit} to ${fmt(hi, 1)}${o.unit}.` : undefined,
            onOk: (v) => void send(o, v),
          });
        }}
      >
        <span className="num">{o.value === null ? '—' : fmt(o.value, 1)}</span>
        {o.unit}
      </button>
      <span className="muted">{off ? 'node offline' : now === null ? '' : `now ${fmt(now, 1)}${o.unit}`}</span>
    </div>
  );
}

/** A slider for a dimmable output: it sends while it is dragged (at most every 150 ms) and on release. */
function LevelControl({ o, now }: { o: OutputInfo; now: number | null }) {
  const [drag, setDrag] = useState<number | null>(null);
  const timer = useRef<number | null>(null);
  const shown = drag ?? o.value ?? now ?? 0;
  const push = (v: number, at_once: boolean) => {
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = null;
    if (at_once) void send(o, v);
    else timer.current = window.setTimeout(() => void send(o, v), 150);
  };
  return (
    <div className="outctl level" onClick={(e) => e.stopPropagation()}>
      <input
        type="range"
        min={0}
        max={100}
        step={1}
        value={shown}
        disabled={!o.online}
        aria-label={`${o.component} level`}
        onChange={(e) => {
          const v = Number(e.target.value);
          setDrag(v);
          push(v, false);
        }}
        onPointerUp={() => {
          if (drag !== null) push(drag, true);
          setDrag(null);
        }}
        onKeyUp={() => {
          if (drag !== null) push(drag, true);
          setDrag(null);
        }}
      />
      <span className="num">{fmt(shown, 0)} %</span>
      {!o.online ? <span className="muted">node offline</span> : null}
    </div>
  );
}

/** The cards for the outputs chosen for the Tunnel screen, beside the value cards. */
export function OutputCards() {
  const { outputs } = useOutputs();
  return (
    <>
      {(outputs ?? [])
        .filter((o) => o.dashboard)
        .map((o) => (
          <div key={o.key} className="panel val outcard" data-output={o.key}>
            <div className="n">
              {o.component}
              <span className="faint" style={{ fontWeight: 400 }}>
                {o.node_name}
              </span>
            </div>
            <OutputControl o={o} />
          </div>
        ))}
    </>
  );
}
