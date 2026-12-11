/* Standard dialogs of the mockup: confirm, numeric keypad, admin PIN, text prompt. */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, ApiError, errorMessage } from '../api/client';
import { fmt, vconv, vunit } from '../lib/format';
import { isAdmin, setLive, useLive } from '../store/live';
import { connection } from '../store/connection';
import { Modal } from './Modal';
import { openOverlay, toast, useDismiss, type Close } from './overlay-store';

export function confirmDialog(title: string, text: ReactNode, okLabel: string, fn: () => void, cls = 'pri'): void {
  openOverlay((close) => (
    <Modal
      title={title}
      close={close}
      footer={
        <>
          <button className="btn" onClick={close}>
            Cancel
          </button>
          <button
            className={`btn ${cls}`}
            onClick={() => {
              close();
              fn();
            }}
          >
            {okLabel}
          </button>
        </>
      }
    >
      <p style={{ margin: 0 }}>{text}</p>
    </Modal>
  ));
}

/** A message that needs no decision, e.g. why something cannot be done now. */
export function infoDialog(title: string, text: ReactNode): void {
  openOverlay((close) => (
    <Modal
      title={title}
      close={close}
      footer={
        <button className="btn pri" onClick={close}>
          OK
        </button>
      }
    >
      <p style={{ margin: 0 }}>{text}</p>
    </Modal>
  ));
}

// ---------------------------------------------------------------- keypad
export interface KeypadOpts {
  title: string;
  unit?: string;
  value?: number | null;
  min?: number;
  max?: number;
  dig?: number;
  hint?: string;
  /** An airspeed: value, min, max and the result are in m/s, and the keypad shows and takes
      them in the selected airspeed unit (the unit defaults to it). */
  speed?: boolean;
  /** a line under the title: what the value is for */
  sub?: string;
  /** a choice of units (s or min): the one chosen comes with the value; `unit` is the first one shown */
  units?: string[];
  /** names that can stand for the number (a loop's values): a tap uses one instead */
  names?: { name: string; hint: string; on?: boolean }[];
  onName?: (name: string) => void;
  /** more choices under the names, e.g. "Write a formula…" (the keypad closes first) */
  actions?: { label: string; fn: () => void }[];
  onOk: (v: number, unit: string) => void;
}

export function keypad(o: KeypadOpts): void {
  if (o.speed) {
    // the unit at opening holds for the whole entry, even if the setting changes meanwhile
    const f = vconv(1);
    const { value, min, max, onOk } = o;
    o = {
      ...o,
      unit: o.unit ?? vunit(),
      value: value === null || value === undefined ? value : value * f,
      min: min === undefined ? undefined : min * f,
      max: max === undefined ? undefined : max * f,
      onOk: (v, u) => onOk(v / f, u),
    };
  }
  openOverlay((close) => <KeypadDialog {...o} close={close} />);
}

function KeypadDialog({ title, unit: unit0 = '', value, min: rawMin = -Infinity, max: rawMax = Infinity, dig = 1, hint, onOk, close, sub, units, names, onName, actions }: KeypadOpts & { close: Close }) {
  const [unit, setUnit] = useState(units?.includes(unit0) ? unit0 : (units?.[0] ?? unit0));
  const dec = useLive((s) => s.display.decimal);
  // The limits as they can be typed with `dig` decimals (a converted limit such as 0.72 km/h
  // becomes 0.8): what the range shows is then exactly what is accepted.
  const p = 10 ** dig;
  const min = Number.isFinite(rawMin) ? Math.ceil(rawMin * p - 1e-6) / p : rawMin;
  const max = Number.isFinite(rawMax) ? Math.floor(rawMax * p + 1e-6) / p : rawMax;
  const [s, setS] = useState(value === null || value === undefined || !Number.isFinite(value) ? '' : String(Number(value.toFixed(dig))));
  const [err, setErr] = useState('');
  const key = (k: string) =>
    setS((cur) => {
      if (k === '⌫') return cur.slice(0, -1);
      if (k === '.') return cur.includes('.') || dig === 0 ? cur : (cur || '0') + '.';
      if (k === '-') return cur.startsWith('-') ? cur.slice(1) : '-' + cur;
      if (cur.replace('-', '').length >= 8) return cur;
      return cur === '0' ? k : cur + k;
    });
  const ref = useRef(key);
  ref.current = key;
  useEffect(() => {
    const kd = (e: KeyboardEvent) => {
      if (/^[0-9]$/.test(e.key)) ref.current(e.key);
      else if (e.key === 'Backspace') ref.current('⌫');
      else if (e.key === '.' || e.key === ',') ref.current('.');
      else if (e.key === '-') ref.current('-');
      else if (e.key === 'Enter') {
        e.preventDefault(); // not also a press of the button behind the pad that opened it
        document.getElementById('kp-set')?.click();
      }
    };
    document.addEventListener('keydown', kd);
    return () => document.removeEventListener('keydown', kd);
  }, []);
  const neg = min < 0;
  const keys = ['7', '8', '9', '4', '5', '6', '1', '2', '3', '.', '0', '⌫'];
  const range = Number.isFinite(min) || Number.isFinite(max) ? `Range ${fmt(min, dig)} – ${fmt(max, dig)} ${unit}` : 'Any number';
  return (
    <Modal
      title={
        sub ? (
          <>
            {title}
            <span className="cs-sub">{sub}</span>
          </>
        ) : (
          title
        )
      }
      close={close}
      footer={
        <>
          {neg ? (
            <button className="btn" onClick={() => key('-')} aria-label="Change sign">
              ±
            </button>
          ) : null}
          <button className="btn" onClick={() => setS('')}>
            Clear
          </button>
          <button className="btn" onClick={close}>
            Cancel
          </button>
          <button
            id="kp-set"
            className="btn pri"
            onClick={() => {
              const v = parseFloat(s || '0');
              if (!(v >= min && v <= max)) {
                setErr(`Enter a value between ${fmt(min, dig)} and ${fmt(max, dig)} ${unit}.`);
                return;
              }
              close();
              onOk(v, unit);
            }}
          >
            Set
          </button>
        </>
      }
    >
      <div className="keypad kpw">
        <div className="kpl">
          <div className="disp">
            <span data-testid="kp-display">{(s || '0').replace('.', dec)}</span>
            {units ? null : <small>{unit}</small>}
          </div>
          {units ? (
            <div className="seg" role="group" aria-label="Unit">
              {units.map((u) => (
                <button key={u} className={u === unit ? 'on' : ''} onClick={() => setUnit(u)}>
                  {u}
                </button>
              ))}
            </div>
          ) : null}
          <div className="muted" style={{ fontSize: 14 }}>
            {err ? <span className="err-text">{err}</span> : hint || range}
          </div>
          {names?.length ? (
            <>
              <div className="label">Or use a name</div>
              <div className="sq-chips">
                {names.map((n) => (
                  <button
                    key={n.name}
                    className={n.on ? 'on' : ''}
                    onClick={() => {
                      close();
                      onName?.(n.name);
                    }}
                  >
                    <span className="mono">{n.name}</span>
                    {n.hint ? <span className="x">{n.hint}</span> : null}
                  </button>
                ))}
              </div>
            </>
          ) : null}
          {actions?.length ? (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {actions.map((a) => (
                <button
                  key={a.label}
                  className="btn sm"
                  onClick={() => {
                    close();
                    a.fn();
                  }}
                >
                  {a.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        <div className="keys">
          {keys.map((k) => (
            <button key={k} className={k === '⌫' ? 'fn' : ''} onClick={() => key(k)} aria-label={k === '⌫' ? 'Delete' : undefined}>
              {k === '.' ? dec : k}
            </button>
          ))}
        </div>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- admin PIN
/** Run fn when admin is unlocked, otherwise ask for the PIN first (D37). */
export function requireAdmin(fn: () => void, why = 'This change needs the admin PIN.'): void {
  if (isAdmin()) {
    fn();
    return;
  }
  openOverlay((close) => <PinDialog close={close} why={why} onOk={fn} />);
}

/** Admin-only request: asks for the PIN if needed, and again if the unlock ran out meanwhile. */
export function adminAction(fn: () => Promise<unknown>, why?: string): void {
  requireAdmin(() => {
    fn().catch((e: unknown) => {
      if (e instanceof ApiError && e.code === 'admin_required') {
        setLive({ adminUntil: 0 });
        requireAdmin(() => void fn().catch((e2: unknown) => toast(errorMessage(e2), 'err')), why);
      } else toast(errorMessage(e), 'err');
    });
  }, why);
}

export async function lockAdmin(): Promise<void> {
  try {
    await api.post('/api/auth/lock');
  } catch (e) {
    toast(errorMessage(e), 'err');
  }
  setLive({ adminUntil: 0 });
  connection.reconnectNow();
  toast('Admin locked');
}

/** The PIN pad shared by unlocking and setting a PIN, like a phone's: dots, a status line,
    digits, delete and one action key; a keyboard's digits, Backspace and Enter work too. With
    a known `length` it shows that many dots and acts on the last digit by itself; without, the
    PIN has 4 to 8 digits and the action key sends it. The digits stay a string, so a PIN may
    start with 0. */
function PinPad({ pin, setPin, length, status, okLabel, onOk, busy }: {
  pin: string;
  setPin: (p: string) => void;
  length: number;
  status: ReactNode;
  okLabel: string;
  onOk: (p: string) => void;
  busy: boolean;
}) {
  const min = length || 4;
  const press = (k: string) => {
    if (busy) return;
    if (k === '⌫') return setPin(pin.slice(0, -1));
    if (k === 'ok') {
      if (pin.length >= min) onOk(pin);
      return;
    }
    if (pin.length >= (length || 8)) return;
    const next = pin + k;
    setPin(next);
    if (length && next.length === length) onOk(next);
  };
  const ref = useRef(press);
  ref.current = press;
  useEffect(() => {
    const kd = (e: KeyboardEvent) => {
      if (/^[0-9]$/.test(e.key)) ref.current(e.key);
      else if (e.key === 'Backspace') ref.current('⌫');
      else if (e.key === 'Enter') {
        e.preventDefault();
        ref.current('ok');
      }
    };
    document.addEventListener('keydown', kd);
    return () => document.removeEventListener('keydown', kd);
  }, []);
  const dots = length || Math.max(4, pin.length);
  return (
    <>
      <div className="pin-dots" aria-label={`${pin.length} digits entered`}>
        {Array.from({ length: dots }, (_, i) => (
          <i key={i} className={i < pin.length ? 'f' : ''} />
        ))}
      </div>
      <div className="muted" style={{ textAlign: 'center', minHeight: 20, fontSize: 14 }} role="status">
        {status}
      </div>
      <div className="keys">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9', '⌫', '0', 'ok'].map((k) => (
          <button
            key={k}
            className={k === '⌫' || k === 'ok' ? 'fn' : ''}
            onClick={() => press(k)}
            disabled={busy || (k === 'ok' && pin.length < min)}
            aria-label={k === '⌫' ? 'Delete' : k === 'ok' ? okLabel : undefined}
          >
            {k === 'ok' ? okLabel : k}
          </button>
        ))}
      </div>
    </>
  );
}

function PinDialog({ close, why, onOk }: { close: Close; why: string; onOk: () => void }) {
  const info = useLive((s) => s.pin);
  // Before the first snapshot the length is unknown: then Unlock (or Enter) sends the PIN.
  const length = info?.length ?? 0;
  const [pin, setPin] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (p: string) => {
    setBusy(true);
    try {
      const r = await api.post('/api/auth/unlock', { body: { pin: p } });
      setLive({ adminUntil: Date.now() + r.remaining * 1000 });
      // The live socket learns about the new session cookie only on connect.
      connection.reconnectNow();
      close();
      toast(`Admin unlocked for ${Math.round(r.remaining / 60)} minutes`);
      onOk();
    } catch (e) {
      setErr(errorMessage(e));
      setPin('');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="Admin PIN" help="system/pin-and-access#unlock" close={close}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <p style={{ margin: 0 }}>{why} Ask the person responsible for the tunnel if you need it.</p>
        <PinPad
          pin={pin}
          setPin={(p) => {
            setErr('');
            setPin(p);
          }}
          length={length}
          okLabel="Unlock"
          onOk={(p) => void submit(p)}
          busy={busy}
          status={err ? <span className="err-text">{err}</span> : busy ? 'Checking…' : info?.demo_pin ? `Demo PIN: ${info.demo_pin}` : length ? `${length} digits` : '4 to 8 digits'}
        />
      </div>
    </Modal>
  );
}

/** Set a new admin PIN: entered twice on the PIN pad, as on a phone (D46). */
export function changePin(): void {
  requireAdmin(() => openOverlay((close) => <ChangePinDialog close={close} />), 'Changing the PIN needs the admin PIN.');
}

function ChangePinDialog({ close }: { close: Close }) {
  const [first, setFirst] = useState(''); // '' while the new PIN is entered, then the PIN to repeat
  const [pin, setPin] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const save = async (p: string) => {
    if (p !== first) {
      setFirst('');
      setPin('');
      setErr('The two entries differ. Enter the new PIN again.');
      return;
    }
    setBusy(true);
    try {
      await api.put('/api/auth/pin', { body: { pin: p } });
      close();
      toast('PIN changed. ./windtunnel info on the Pi shows it.');
    } catch (e) {
      if (e instanceof ApiError && e.code === 'admin_required') {
        setLive({ adminUntil: 0 });
        close();
        toast('The admin unlock ran out. Unlock and change the PIN again.', 'err');
      } else {
        setErr(errorMessage(e));
        setFirst('');
        setPin('');
      }
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="New admin PIN" help="system/pin-and-access#change" close={close}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <p style={{ margin: 0 }}>
          {first ? 'Enter the new PIN again.' : 'Enter the new PIN: 4 to 8 digits. Tell it to the person responsible for the tunnel.'}
        </p>
        <PinPad
          // a new pad for each step, so the dots and the keyboard start fresh
          key={first ? 'repeat' : 'new'}
          pin={pin}
          setPin={(p) => {
            setErr('');
            setPin(p);
          }}
          length={first.length}
          okLabel={first ? 'Save' : 'Next'}
          onOk={(p) => {
            if (first) void save(p);
            else {
              setFirst(p);
              setPin('');
            }
          }}
          busy={busy}
          status={err ? <span className="err-text">{err}</span> : busy ? 'Saving…' : first ? `${first.length} digits` : '4 to 8 digits'}
        />
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- text prompt
export function promptText(title: string, label: string, value: string, onOk: (v: string) => void, hint?: string): void {
  openOverlay((close) => <PromptDialog close={close} title={title} label={label} value={value} onOk={onOk} hint={hint} />);
}

function PromptDialog({ close, title, label, value, onOk, hint }: { close: Close; title: string; label: string; value: string; onOk: (v: string) => void; hint?: string }) {
  const [v, setV] = useState(value);
  const dismiss = useDismiss(close);
  return (
    <Modal
      title={title}
      close={close}
      unsaved={v.trim() !== value.trim() ? 'Discard the text you typed?' : null}
      footer={
        <>
          <button className="btn" onClick={dismiss}>
            Cancel
          </button>
          <button
            className="btn pri"
            disabled={!v.trim()}
            onClick={() => {
              close();
              onOk(v.trim());
            }}
          >
            Save
          </button>
        </>
      }
    >
      <div className="field">
        <label className="label" htmlFor="prompt-v">
          {label}
        </label>
        <input id="prompt-v" value={v} autoFocus onChange={(e) => setV(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && v.trim() && (close(), onOk(v.trim()))} />
      </div>
      {hint ? <div className="muted" style={{ fontSize: 14 }}>{hint}</div> : null}
    </Modal>
  );
}
