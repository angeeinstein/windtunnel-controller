/* Controls for the outputs on the nodes (D57, D58): a switch, a slider for a dimmable output
   (0-100 %), a light for RGB LEDs (brightness on a slider, colour on a wheel), or an angle for a
   servo, entered on the keypad. The backend keeps the value and repeats it to the node; "now" is
   what the node reports it drives. Used on the node cards and, for outputs chosen in Configure,
   as cards on the Tunnel screen. */
import { useRef, useState } from 'react';
import { api, errorMessage } from '../api/client';
import type { OutputInfo } from '../api/models';
import { fmt } from '../lib/format';
import { Icon } from '../lib/icons';
import { controlsOf, type Control, type LightInfo, useOutputs } from '../lib/outputs';
import { stopsSoFar, useLive } from '../store/live';
import { keypad } from './dialogs';
import { Modal } from './Modal';
import { openOverlay, toast } from './overlay-store';

/** Sends values (key -> value); false (and a message) when refused or they did not arrive. */
const sendAll = (values: Record<string, number>): Promise<boolean> =>
  api.put('/api/outputs', { body: { values } }).then(
    () => true,
    (e: unknown) => {
      toast(errorMessage(e), 'err');
      return false;
    },
  );
const send = (o: OutputInfo, value: number) => sendAll({ [o.key]: value });

/** What the node reports it drives now (its `<key>_cmd` channel), or null. */
function useReported(o: OutputInfo): number | null {
  return useLive((s) => {
    const v = s.values[`${o.key}_cmd`];
    return v?.fresh ? v.v : null;
  });
}

export function OutputControl({ o }: { o: Control }) {
  return o.kind === 'light' ? <LightControl l={o} /> : <SingleControl o={o} />;
}

function SingleControl({ o }: { o: OutputInfo }) {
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
  if (o.kind === 'motor') return <MotorControl o={o} now={now} />;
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

/** A value that is dragged (a slider, the colour wheel): it is sent while it moves (at most
    every 150 ms, the last position always), and the dragged position is shown until the server's
    value catches up, or, when it was refused or lost, the server's value again. `now` sends a
    value at once (a button, the keypad) and drops a position still waiting to be sent, so Stop
    is never followed by the slider's last position. */
function useDragged<T>(server: T | null, fallback: T, sendFn: (v: T) => Promise<boolean>, same: (a: T, b: T) => boolean) {
  const [local, setLocal] = useState<T | null>(null);
  const [settled, setSettled] = useState(false); // the last position was accepted: show the server's next value
  const lastSent = useRef(0);
  const latest = useRef(0);
  const trailing = useRef<number | null>(null);
  const [seen, setSeen] = useState(server);
  const eq = (a: T | null, b: T | null) => (a === null || b === null ? a === b : same(a, b));
  if (!eq(seen, server)) {
    setSeen(server);
    if (settled || (local !== null && eq(server, local))) {
      setLocal(null);
      setSettled(false);
    }
  }
  const push = (v: T, atOnce: boolean) => {
    setLocal(v);
    setSettled(false);
    if (trailing.current) window.clearTimeout(trailing.current);
    trailing.current = null;
    const wait = atOnce ? 0 : 150 - (performance.now() - lastSent.current);
    const id = ++latest.current; // from now on, answers to earlier positions are ignored
    const stops = stopsSoFar();
    const go = () => {
      if (stopsSoFar() !== stops) {
        // STOP was pressed on this page since it was dragged: never after it (a motor stays stopped)
        setLocal(null);
        return;
      }
      lastSent.current = performance.now();
      trailing.current = null;
      void sendFn(v).then((ok) => {
        if (id !== latest.current) return; // a later position is on its way
        if (ok) setSettled(true);
        else setLocal(null);
      });
    };
    if (wait <= 0) go();
    else trailing.current = window.setTimeout(go, wait);
  };
  const move = (v: T) => push(v, false);
  return [local ?? server ?? fallback, move, (v: T) => push(v, true)] as const;
}

/** A slider for a dimmable output or a light's brightness (0-100 %). */
function LevelControl({ o, now, track }: { o: OutputInfo; now: number | null; track?: string }) {
  const [shown, move] = useDragged<number>(o.value, now ?? 0, (v) => send(o, v), (a, b) => a === b);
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
        style={track ? { accentColor: track } : undefined}
        onChange={(e) => move(Number(e.target.value))}
      />
      <span className="num">{fmt(shown, 0)} %</span>
      {!o.online ? <span className="muted">node offline</span> : null}
    </div>
  );
}

/** A motor: the servo signal to a motor controller (ESC), as throttle in % up to the highest
    throttle set for it (Nodes → Configure). It runs above 0 % only while its failsafe brings it
    to 0 % (the server refuses more otherwise); 0 % and Stop always work. */
function MotorControl({ o, now: deg }: { o: OutputInfo; now: number | null }) {
  const max = o.motor?.max ?? o.max ?? 100;
  const ok = o.failsafe_ok !== false;
  const top = ok ? max : 0;
  // the node reports the servo angle it drives: as throttle, its angle range is 0 to 100 %
  const m = o.motor;
  const now = deg === null || !m || m.max_deg === m.min_deg ? null : ((deg - m.min_deg) / (m.max_deg - m.min_deg)) * 100;
  const [shown, move, setNow] = useDragged<number>(o.value, now ?? 0, (v) => send(o, v), (a, b) => a === b);
  const off = !o.online;
  return (
    <div className="outctl level motor" onClick={(e) => e.stopPropagation()}>
      <span className="pill acc" title="A servo output that drives a motor controller (ESC), set as throttle">
        Motor (ESC)
      </span>
      {ok ? null : (
        // why, in the server's words: its failsafe, its rate limit, or the node offline or not yet
        // running its setup
        <span className="motor-why">Can't run: {o.failsafe_note ?? 'see Nodes → Configure.'}</span>
      )}
      <input
        type="range"
        min={0}
        max={top || 1}
        step={1}
        value={Math.min(shown, top)}
        disabled={off || !ok}
        aria-label={`${o.component} throttle`}
        onChange={(e) => move(Number(e.target.value))}
      />
      <button
        className="btn sm num"
        disabled={off}
        title="Type the throttle"
        onClick={() =>
          keypad({
            title: `${o.component}: throttle`,
            unit: '%',
            value: shown,
            min: 0,
            max: top,
            dig: 0,
            hint: ok ? `From 0 to ${fmt(max, 0)} % (its highest throttle).` : 'Only 0 %: its failsafe does not bring it to 0 % yet.',
            onOk: setNow,
          })
        }
      >
        {fmt(shown, 0)} %
      </button>
      <button className="btn sm" disabled={off || shown === 0} onClick={() => setNow(0)}>
        <Icon name="stop" />
        Stop
      </button>
      {off ? <span className="muted">node offline</span> : now !== null && Math.abs(now - shown) >= 1 ? <span className="muted">now {fmt(now, 0)} %</span> : null}
    </div>
  );
}

// ---------------------------------------------------------------- lights (RGB LEDs, D58)
/** The colour of hue (degrees) and saturation (%) at full brightness, as CSS. */
function lightColour(hue: number, sat: number): string {
  const s = Math.min(Math.max(sat, 0), 100) / 100;
  const f = (n: number) => {
    const k = (n + hue / 60) % 6;
    return Math.round(255 * (1 - s * Math.max(0, Math.min(k, 4 - k, 1))));
  };
  return `rgb(${f(5)}, ${f(3)}, ${f(1)})`;
}

/** Colours to pick with one tap, like the favourites of Home Assistant's light dialog. */
const PRESETS: { name: string; hue: number; sat: number }[] = [
  { name: 'White', hue: 0, sat: 0 },
  { name: 'Warm white', hue: 32, sat: 45 },
  { name: 'Red', hue: 0, sat: 100 },
  { name: 'Orange', hue: 28, sat: 100 },
  { name: 'Yellow', hue: 55, sat: 100 },
  { name: 'Green', hue: 120, sat: 100 },
  { name: 'Cyan', hue: 185, sat: 100 },
  { name: 'Blue', hue: 230, sat: 100 },
  { name: 'Purple', hue: 275, sat: 100 },
  { name: 'Pink', hue: 320, sat: 70 },
];

type Hs = { hue: number; sat: number };

/** The light as it is set (or, before anything was set here, as the node reports it). */
function useLight(l: LightInfo) {
  const rl = useReported(l.level);
  const rh = useReported(l.hue);
  const rs = useReported(l.sat);
  return {
    level: l.level.value ?? rl ?? 0,
    levelNow: rl,
    hs: { hue: l.hue.value ?? rh ?? 0, sat: l.sat.value ?? rs ?? 0 },
    hsSet: l.hue.value !== null || l.sat.value !== null ? { hue: l.hue.value ?? rh ?? 0, sat: l.sat.value ?? rs ?? 0 } : null,
  };
}

/** On a node card or the Tunnel screen: a swatch in the light's colour (opens the colour
    dialog) and its brightness on a slider. */
function LightControl({ l }: { l: LightInfo }) {
  const { level, levelNow, hs } = useLight(l);
  const colour = lightColour(hs.hue, hs.sat);
  return (
    <div className="outctl light" onClick={(e) => e.stopPropagation()}>
      <button
        className={`swatch ${level > 0 ? '' : 'off'}`}
        style={{ ['--c' as string]: colour }}
        disabled={!l.online}
        aria-label={`Colour of ${l.component}`}
        title="Choose the colour"
        onClick={() => lightDialog(l)}
      />
      <LevelControl o={l.level} now={levelNow} track={hs.sat > 5 ? colour : undefined} />
    </div>
  );
}

function lightDialog(l: LightInfo): void {
  openOverlay((close) => <LightDialog initial={l} close={close} />);
}

/** The colour dialog, after Home Assistant's: a colour wheel (hue around, saturation outwards),
    favourite colours, and the brightness with an on/off switch. */
function LightDialog({ initial, close }: { initial: LightInfo; close: () => void }) {
  const { outputs } = useOutputs();
  // as the card showed it until the dialog has loaded the outputs itself
  const l = outputs ? controlsOf(outputs).find((c): c is LightInfo => c.kind === 'light' && c.key === initial.key) : initial;
  return (
    <Modal title={l ? `${l.component} on ${l.node_name}` : 'Light'} close={close} help="nodes/outputs#light" bodyStyle={{ display: 'grid', gap: 18, justifyItems: 'center' }}>
      {l ? <LightBody l={l} /> : <p className="muted">This light is no longer configured.</p>}
    </Modal>
  );
}

const lastLevel = new Map<string, number>(); // what "on" goes back to, per light (this screen)

function LightBody({ l }: { l: LightInfo }) {
  const { level, levelNow, hs, hsSet } = useLight(l);
  const [shown, move] = useDragged<Hs>(
    hsSet,
    hs,
    (v) => sendAll({ [l.hue.key]: v.hue, [l.sat.key]: v.sat }),
    (a, b) => a.hue === b.hue && a.sat === b.sat,
  );
  if (level > 0) lastLevel.set(l.key, level);
  const on = level > 0;
  const off = !l.online;
  return (
    <>
      <ColourWheel hs={shown} disabled={off} onPick={move} />
      <div className="presets" role="group" aria-label="Favourite colours">
        {PRESETS.map((p) => (
          <button
            key={p.name}
            className={`swatch ${Math.abs(p.hue - shown.hue) < 1 && Math.abs(p.sat - shown.sat) < 1 ? 'sel' : ''}`}
            style={{ ['--c' as string]: lightColour(p.hue, p.sat) }}
            title={p.name}
            aria-label={p.name}
            disabled={off}
            onClick={() => move({ hue: p.hue, sat: p.sat })}
          />
        ))}
      </div>
      <div style={{ display: 'flex', gap: 12, alignItems: 'center', width: '100%', maxWidth: 360 }}>
        <button
          className={`toggle ${on ? 'on' : ''}`}
          role="switch"
          aria-checked={on}
          aria-label={`${l.component} ${on ? 'on' : 'off'}`}
          disabled={off}
          onClick={() => void send(l.level, on ? 0 : (lastLevel.get(l.key) ?? 100))}
        >
          <i />
        </button>
        <div style={{ flex: 1 }}>
          <LevelControl o={l.level} now={levelNow} track={shown.sat > 5 ? lightColour(shown.hue, shown.sat) : undefined} />
        </div>
      </div>
      {off ? <p className="muted" style={{ margin: 0 }}>The node is offline.</p> : null}
    </>
  );
}

/** Hue around the circle (red at the right, then counter-clockwise through yellow, green and
    blue, like a colour wheel), saturation from white in the middle to full at the edge. */
const WHEEL = `radial-gradient(closest-side, #fff, rgba(255,255,255,0)), conic-gradient(from 90deg, ${Array.from(
  { length: 13 },
  (_, i) => lightColour((360 - i * 30) % 360, 100),
).join(', ')})`;

function ColourWheel({ hs, disabled, onPick }: { hs: Hs; disabled: boolean; onPick: (v: Hs) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const pick = (e: React.PointerEvent) => {
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    const dx = e.clientX - (r.left + r.width / 2);
    const dy = e.clientY - (r.top + r.height / 2);
    const hue = Math.round((Math.atan2(-dy, dx) * 180) / Math.PI + 360) % 360;
    const sat = Math.round(Math.min(1, Math.hypot(dx, dy) / (r.width / 2)) * 100);
    onPick({ hue, sat });
  };
  const a = (hs.hue * Math.PI) / 180;
  const rad = Math.min(hs.sat, 100) / 2; // % of the wheel's width from the centre
  return (
    <div
      ref={ref}
      className={`wheel ${disabled ? 'off' : ''}`}
      style={{ background: WHEEL }}
      role="slider"
      aria-label="Colour"
      aria-valuetext={`hue ${Math.round(hs.hue)}°, saturation ${Math.round(hs.sat)} %`}
      onPointerDown={(e) => {
        if (disabled) return;
        dragging.current = true;
        e.currentTarget.setPointerCapture(e.pointerId);
        pick(e);
      }}
      onPointerMove={(e) => dragging.current && pick(e)}
      onPointerUp={() => (dragging.current = false)}
      onPointerCancel={() => (dragging.current = false)}
    >
      <i style={{ left: `${50 + rad * Math.cos(a)}%`, top: `${50 - rad * Math.sin(a)}%`, background: lightColour(hs.hue, hs.sat) }} />
    </div>
  );
}

/** The cards for the outputs chosen for the Tunnel screen, beside the value cards. */
export function OutputCards() {
  const { outputs } = useOutputs();
  return (
    <>
      {controlsOf(outputs ?? [])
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
