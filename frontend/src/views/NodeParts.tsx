// Parts of the node setup dialog (Nodes.tsx): an output's failsafe and adding a component.
import { useState } from 'react';
import type { DriverDesc } from '../api/models';
import { fmt } from '../lib/format';
import { Icon } from '../lib/icons';
import { Modal } from '../ui/Modal';
import { openOverlay, type Close } from '../ui/overlay-store';

// ---------------------------------------------------------------- failsafe
/* What an output does on its own when no command arrives from the tunnel computer for a while
   (the connection dropped, or the computer stopped): the node's lease (firmware core/actuator).
   The node keeps it; the tunnel computer repeats its commands well within the wait. */

export type FailsafeAction = 'hold' | 'value' | 'disable';
export interface Failsafe {
  timeout_ms: number;
  action: FailsafeAction;
  value?: number;
}

/** The node's own default, used when a configuration gives none. */
const DEFAULT: Failsafe = { timeout_ms: 1000, action: 'hold' };
/** What the node accepts (firmware core/config.cpp). */
const MIN_MS = 50;
const MAX_MS = 600_000;

/** Drivers that drive something, as the node card knows them without the driver list. */
const OUTPUT_DRIVERS = new Set(['servo_pwm', 'gpio_out', 'pwm_out', 'gp8403', 'rgb_led']);

export const hasOutputs = (desc: DriverDesc | undefined): boolean => !!desc?.channels.some((c) => c.dir === 'out');

/** A component's failsafe as the node runs it: its own, or the node's default. */
export function failsafeOf(c: { failsafe?: Record<string, unknown> }): Failsafe {
  const f = c.failsafe ?? {};
  const t = typeof f.timeout_ms === 'number' ? f.timeout_ms : DEFAULT.timeout_ms;
  if (f.action === 'value') return { timeout_ms: t, action: 'value', value: typeof f.value === 'number' ? f.value : 0 };
  return { timeout_ms: t, action: f.action === 'disable' ? 'disable' : 'hold' };
}

/** A number parameter as the node runs it: the configured one, or the driver's default (a stored
    configuration may leave it out). */
function paramNum(params: Record<string, unknown>, desc: DriverDesc | undefined, name: string): number | null {
  const v = params[name] ?? desc?.params.find((p) => p.name === name)?.default;
  return typeof v === 'number' ? v : null;
}

/** What the failsafe's value means for a driver. desc: the driver's description, for the defaults
    of what the configuration leaves out (without it, the range is not known). */
function valueSpec(driver: string, params: Record<string, unknown>, desc?: DriverDesc): { unit: string; min: number; max: number; onOff: boolean } {
  if (driver === 'gpio_out') return { unit: '', min: 0, max: 1, onOff: true };
  if (driver === 'servo_pwm') {
    const lo = paramNum(params, desc, 'min_deg') ?? -Infinity;
    const hi = paramNum(params, desc, 'max_deg') ?? Infinity;
    return { unit: '°', min: lo, max: hi, onOff: false };
  }
  return { unit: '%', min: 0, max: 100, onOff: false }; // pwm_out duty, gp8403 level, rgb_led brightness
}

/** "switches off", in what that means for each driver. */
const OFF: Record<string, string> = {
  servo_pwm: 'no pulses: most servos go limp, and a motor controller (ESC) stops',
  pwm_out: 'no signal: the pin is let go, and its pull resistor decides',
  gpio_out: 'the pin is let go (high impedance), and its pull resistor decides',
  rgb_led: 'the LEDs go dark',
  gp8403: 'the output goes to 0 V',
};

function valueText(driver: string, params: Record<string, unknown>, v: number | undefined): string {
  const s = valueSpec(driver, params);
  if (s.onOff) return v ? 'on' : 'off';
  return `${fmt(v ?? 0, s.unit === '°' ? 1 : 0)} ${s.unit}`;
}

const secs = (ms: number) => `${fmt(ms / 1000, ms % 1000 ? (ms % 100 ? 2 : 1) : 0)} s`;

/** One line for the node card: "No command for 1 s: keeps its last value". Null for components
    without outputs. */
export function failsafeText(c: { driver: string; params?: Record<string, unknown>; failsafe?: Record<string, unknown> }): string | null {
  if (!c.failsafe && !OUTPUT_DRIVERS.has(c.driver)) return null;
  const f = failsafeOf(c);
  const what =
    f.action === 'hold'
      ? 'keeps its last value'
      : f.action === 'value'
        ? `goes to ${valueText(c.driver, c.params ?? {}, f.value)}`
        : c.driver === 'gpio_out' || c.driver === 'pwm_out'
          ? 'lets the pin go'
          : 'switches off';
  return `No command for ${secs(f.timeout_ms)}: ${what}`;
}

/** What is wrong with a failsafe, and in which field, or null. */
function problemOf(
  c: { driver: string; params: Record<string, unknown>; failsafe?: Record<string, unknown> },
  desc: DriverDesc | undefined,
): { field: 'wait' | 'value'; text: string } | null {
  const f = failsafeOf(c);
  if (!Number.isFinite(f.timeout_ms) || f.timeout_ms < MIN_MS || f.timeout_ms > MAX_MS)
    return { field: 'wait', text: `The wait must be between ${secs(MIN_MS)} and ${MAX_MS / 60000} min.` };
  if (f.action === 'value') {
    const s = valueSpec(c.driver, c.params, desc);
    if (!Number.isFinite(f.value) || (f.value ?? 0) < s.min || (f.value ?? 0) > s.max)
      return { field: 'value', text: `The value must be between ${fmt(s.min, 0)} and ${fmt(s.max, 0)}${s.unit ? ` ${s.unit}` : ''}.` };
  }
  return null;
}

/** What is wrong with a failsafe, in words, or null. */
export const failsafeProblem = (
  c: { driver: string; params: Record<string, unknown>; failsafe?: Record<string, unknown> },
  desc: DriverDesc | undefined,
): string | null => problemOf(c, desc)?.text ?? null;

/** The failsafe of one output component, in the setup dialog. */
export function FailsafeEdit({
  c,
  desc,
  onChange,
}: {
  c: { id: string; driver: string; params: Record<string, unknown>; failsafe?: Record<string, unknown> };
  desc: DriverDesc | undefined;
  onChange: (f: Failsafe) => void;
}) {
  const f = failsafeOf(c);
  const bad = problemOf(c, desc);
  const problem = bad?.text;
  const spec = valueSpec(c.driver, c.params, desc);
  // While typing, what was typed: "-" or "1." are no number yet, and must not be replaced by one.
  const [waitText, setWaitText] = useState<string | null>(null);
  const [valText, setValText] = useState<string | null>(null);
  const set = (x: Partial<Failsafe>) => {
    const next = { ...f, ...x };
    if (next.action !== 'value') delete next.value;
    else if (next.value === undefined) next.value = Math.max(spec.min, Math.min(spec.max, 0));
    onChange(next);
  };
  const ids = { wait: `fs-wait-${c.id}`, act: `fs-act-${c.id}`, val: `fs-val-${c.id}` };
  return (
    <div className="fsedit">
      <div className="fs-title">
        <Icon name="shield" />
        <b>If no command arrives</b>
      </div>
      <p className="hint muted" style={{ margin: 0 }}>
        What this output does on its own when the tunnel computer cannot be reached, for example when the Wi-Fi drops. It goes back to normal with the
        next command.
      </p>
      <div className="fs-row">
        <div className={`field ${bad?.field === 'wait' ? 'bad' : ''}`}>
          <label className="label" htmlFor={ids.wait}>
            After
          </label>
          <span className="fs-unit">
            <input
              id={ids.wait}
              aria-invalid={bad?.field === 'wait'}
              type="number"
              inputMode="decimal"
              min={MIN_MS / 1000}
              max={MAX_MS / 1000}
              step={0.1}
              value={waitText ?? String(f.timeout_ms / 1000)}
              onChange={(e) => {
                setWaitText(e.target.value);
                const s = parseFloat(e.target.value);
                if (Number.isFinite(s)) set({ timeout_ms: Math.round(s * 1000) });
              }}
              onBlur={() => setWaitText(null)}
            />
            <span>s</span>
          </span>
        </div>
        <div className="field">
          <label className="label" htmlFor={ids.act}>
            The output
          </label>
          <select id={ids.act} value={f.action} onChange={(e) => set({ action: e.target.value as FailsafeAction })}>
            <option value="hold">keeps its last value</option>
            <option value="value">goes to a set value</option>
            <option value="disable">switches off</option>
          </select>
        </div>
        {f.action === 'value' ? (
          <div className={`field ${bad?.field === 'value' ? 'bad' : ''}`}>
            <label className="label" htmlFor={ids.val}>
              Value
            </label>
            {spec.onOff ? (
              <select id={ids.val} value={f.value ? '1' : '0'} onChange={(e) => set({ value: Number(e.target.value) })}>
                <option value="0">off</option>
                <option value="1">on</option>
              </select>
            ) : (
              <span className="fs-unit">
                <input
                  id={ids.val}
                  aria-invalid={bad?.field === 'value'}
                  type="number"
                  inputMode="decimal"
                  min={Number.isFinite(spec.min) ? spec.min : undefined}
                  max={Number.isFinite(spec.max) ? spec.max : undefined}
                  step="any"
                  value={valText ?? String(f.value ?? 0)}
                  onChange={(e) => {
                    setValText(e.target.value);
                    const v = parseFloat(e.target.value);
                    if (Number.isFinite(v)) set({ value: v });
                  }}
                  onBlur={() => setValText(null)}
                />
                <span>{spec.unit}</span>
              </span>
            )}
          </div>
        ) : null}
      </div>
      {problem ? (
        <span className="hint err-text">{problem}</span>
      ) : f.action === 'disable' ? (
        <span className="hint muted">Switched off: {OFF[c.driver] ?? 'the output stops'}.</span>
      ) : f.action === 'hold' ? (
        <span className="hint muted">It stays where it was last set{c.driver === 'servo_pwm' ? ', and a servo keeps holding its angle' : ''}.</span>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------- a servo used as a motor
/** A motor must stop soon when the commands stop: its wait is at most this. */
export const MOTOR_MAX_MS = 1000;

/** The failsafe of a servo output used as a motor (ESC): fixed to 0 % throttle (the servo's
    lowest angle, which the configuration sends); only the wait can be chosen, up to 1 s. */
export function MotorFailsafe({ c, onChange }: { c: { id: string; failsafe?: Record<string, unknown> }; onChange: (f: Failsafe) => void }) {
  const f = failsafeOf(c);
  const [waitText, setWaitText] = useState<string | null>(null);
  const bad = !Number.isFinite(f.timeout_ms) || f.timeout_ms < MIN_MS || f.timeout_ms > MOTOR_MAX_MS;
  const id = `fs-wait-${c.id}`;
  return (
    <div className="fsedit">
      <div className="fs-title">
        <Icon name="shield" />
        <b>If no command arrives</b>
      </div>
      <p className="hint muted" style={{ margin: 0 }}>
        A motor stops on its own when the tunnel computer cannot be reached, for example when the Wi-Fi drops. After a lost connection, a restart or a
        change of the node's setup it stays at 0 % until someone sets it again.
      </p>
      <div className="fs-row">
        <div className={`field ${bad ? 'bad' : ''}`}>
          <label className="label" htmlFor={id}>
            After
          </label>
          <span className="fs-unit">
            <input
              id={id}
              aria-invalid={bad}
              type="number"
              inputMode="decimal"
              min={MIN_MS / 1000}
              max={MOTOR_MAX_MS / 1000}
              step={0.1}
              value={waitText ?? String(f.timeout_ms / 1000)}
              onChange={(e) => {
                setWaitText(e.target.value);
                const v = parseFloat(e.target.value);
                if (Number.isFinite(v)) onChange({ ...f, timeout_ms: Math.round(v * 1000) });
              }}
              onBlur={() => setWaitText(null)}
            />
            <span>s</span>
          </span>
        </div>
        <div className="field">
          <span className="label">The motor</span>
          <span style={{ minHeight: 44, display: 'flex', alignItems: 'center', fontWeight: 600 }}>goes to 0 % throttle (it stops)</span>
        </div>
      </div>
      {bad ? <span className="hint err-text">A motor must stop within {secs(MIN_MS)} to 1 s.</span> : null}
    </div>
  );
}

/** A motor's failsafe problem, or null. */
export const motorFailsafeProblem = (c: { failsafe?: Record<string, unknown> }): string | null => {
  const t = failsafeOf(c).timeout_ms;
  return !Number.isFinite(t) || t < MIN_MS || t > MOTOR_MAX_MS ? `A motor must stop within ${secs(MIN_MS)} to 1 s.` : null;
};

/** The failsafe a motor sends: 0 % throttle, the servo's lowest angle. */
export function motorFailsafe(c: { params: Record<string, unknown>; failsafe?: Record<string, unknown> }, desc: DriverDesc | undefined): Failsafe {
  return { timeout_ms: failsafeOf(c).timeout_ms, action: 'value', value: paramNum(c.params, desc, 'min_deg') ?? 0 };
}

/** "0 % = −45° (1000 µs) … 100 % = 45° (2000 µs)": how the throttle maps on the servo signal. */
export function motorMapping(params: Record<string, unknown>, desc: DriverDesc | undefined): string {
  const n = (k: string) => paramNum(params, desc, k);
  return `0 % = ${fmt(n('min_deg') ?? 0, 0)}° (${n('min_us') ?? '?'} µs) … 100 % = ${fmt(n('max_deg') ?? 0, 0)}° (${n('max_us') ?? '?'} µs)`;
}

// ---------------------------------------------------------------- add a component
/** A name for a new component: the driver's short name, numbered when taken. */
function suggestName(driver: string, taken: string[]): string {
  const base = (driver.split('_')[0] || 'comp').toLowerCase();
  if (!taken.includes(base)) return base;
  for (let i = 2; ; i++) if (!taken.includes(`${base}${i}`)) return `${base}${i}`;
}

export function openAddComponent(drivers: DriverDesc[], taken: string[], onAdd: (driver: string, id: string) => void): void {
  openOverlay((close) => <AddComponent close={close} drivers={drivers} taken={taken} onAdd={onAdd} />);
}

function AddComponent({ close, drivers, taken, onAdd }: { close: Close; drivers: DriverDesc[]; taken: string[]; onAdd: (driver: string, id: string) => void }) {
  const [driver, setDriver] = useState('');
  const [id, setId] = useState('');
  const [named, setNamed] = useState(false); // typed by hand: a driver chosen later keeps it
  const choose = (d: string) => {
    setDriver(d);
    if (!named) setId(suggestName(d, taken));
  };
  const clash = taken.includes(id);
  // As the node and the server check it (COMPONENT_ID in nodes.py, valid_id in config.cpp):
  // the name becomes part of channel names in formulas.
  const problem = clash
    ? 'This node already has a component with this name.'
    : id && !/^[a-z]/.test(id)
      ? 'The name must start with a letter.'
      : id.length > 32
        ? 'At most 32 characters.'
        : '';
  const ok = !!driver && !!id && !problem;
  const groups: [string, DriverDesc[]][] = [
    ['Measures', drivers.filter((d) => !hasOutputs(d))],
    ['Drives an output', drivers.filter((d) => hasOutputs(d))],
  ];
  const add = () => {
    if (!ok) return;
    onAdd(driver, id);
    close();
  };
  return (
    <Modal
      title="Add a component"
      help="nodes/drivers"
      close={close}
      footer={
        <>
          <button className="btn" onClick={close}>
            Cancel
          </button>
          <button className="btn pri" disabled={!ok} onClick={add}>
            <Icon name="plus" />
            Add
          </button>
        </>
      }
    >
      <p style={{ margin: 0 }}>A component is one sensor or output wired to the node. Choose what it is; its pins and settings come next.</p>
      {groups.map(([title, list]) =>
        list.length ? (
          <div key={title} className="addcomp">
            <h3 className="tsub">{title}</h3>
            <div className="addcomp-list" role="radiogroup" aria-label={title}>
              {list.map((d) => (
                <button key={d.driver} role="radio" aria-checked={driver === d.driver} className={driver === d.driver ? 'on' : ''} onClick={() => choose(d.driver)}>
                  <b>{d.title}</b>
                  <span className="mono muted">{d.driver}</span>
                </button>
              ))}
            </div>
          </div>
        ) : null,
      )}
      <div className={`field ${problem ? 'bad' : ''}`}>
        <label className="label" htmlFor="ac-id">
          Name
        </label>
        <input
          id="ac-id"
          className="mono"
          value={id}
          placeholder="e.g. aoa"
          onChange={(e) => {
            setNamed(true);
            setId(e.target.value.replace(/[^a-z0-9_]/gi, '').toLowerCase());
          }}
          onKeyDown={(e) => e.key === 'Enter' && add()}
        />
        <span className={`hint ${problem ? 'err-text' : 'muted'}`}>
          {problem || 'A letter first, then lower-case letters, digits and _. It names the channels, e.g. aoa → node.aoa.angle.'}
        </span>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- the fan's output (D70)
/* The fan's setpoint comes from a node output wired to the drive cabinet's 0–10 V input: a PWM
   output into a PWM-to-0–10 V module, or a 0–10 V DAC. The server lets the fan run only while that
   output starts at 0 %, follows at once and goes to 0 % within 1 s without commands
   (outputs.py, _fan_not_safe); the dialog sets this when the output is chosen, and says what is off. */

export const FAN_DRIVERS = ['pwm_out', 'gp8403'];
export const FAN_FAILSAFE_MS = 500;

/** Why this output's setup can't drive the fan, or null. */
export function fanSetupProblem(c: { params: Record<string, unknown>; failsafe?: Record<string, unknown> }, desc: DriverDesc | undefined): string | null {
  const f = failsafeOf(c);
  if (f.action !== 'value' || f.value !== 0 || f.timeout_ms > 1000 || f.timeout_ms < 300)
    return 'The fan needs: if no command arrives, the value 0 % after 0.3 to 1 s (the failsafe below). A shorter wait would stop the fan on a small Wi-Fi delay.';
  if ((paramNum(c.params, desc, 'initial') ?? 0) !== 0) return 'The fan needs initial at 0 %: the value after start, before the first command.';
  if ((paramNum(c.params, desc, 'max_rate_pct_s') ?? 0) !== 0) return 'The fan needs max rate pct s at 0 (no fade): the drive ramps by itself.';
  return null;
}

/** "Drives the fan" for an output that can (Configure). other: what drives it now instead, in
    words, or null. locked: the fan runs, so its output can't change now. */
export function FanChoice({
  on,
  other,
  locked,
  problem,
  onChange,
}: {
  on: boolean;
  other: string | null;
  locked: boolean;
  problem: string | undefined;
  onChange: (on: boolean) => void;
}) {
  return (
    <div className="fsedit" style={{ gridColumn: '1/-1' }}>
      <label style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 15 }}>
        <input type="checkbox" style={{ width: 20, height: 20 }} checked={on} disabled={locked} onChange={(e) => onChange(e.target.checked)} /> Drives the fan:
        wired to the drive cabinet's 0–10 V setpoint input
      </label>
      {on ? (
        <span className="hint muted">
          The fan's power goes here. It starts at 0 %, follows at once, and goes to 0 % when no command arrives within its failsafe wait (a
          dropped Wi-Fi link, a stopped computer). It has no slider: the fan is run from the Tunnel screen.
        </span>
      ) : other ? (
        <span className="hint muted">{other}</span>
      ) : null}
      {locked ? <span className="hint muted">Stop the fan first to change which output drives it.</span> : null}
      {problem ? <span className="hint err-text">{problem}</span> : null}
    </div>
  );
}
