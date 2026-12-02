/* Standard dialogs of the mockup: confirm, numeric keypad, admin PIN, text prompt. */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { api, ApiError, errorMessage } from '../api/client';
import { fmt } from '../lib/format';
import { isAdmin, setLive, useLive } from '../store/live';
import { connection } from '../store/connection';
import { Modal } from './Modal';
import { openOverlay, toast, type Close } from './overlay-store';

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

// ---------------------------------------------------------------- keypad
export interface KeypadOpts {
  title: string;
  unit?: string;
  value?: number | null;
  min?: number;
  max?: number;
  dig?: number;
  hint?: string;
  onOk: (v: number) => void;
}

export function keypad(o: KeypadOpts): void {
  openOverlay((close) => <KeypadDialog {...o} close={close} />);
}

function KeypadDialog({ title, unit = '', value, min = -Infinity, max = Infinity, dig = 1, hint, onOk, close }: KeypadOpts & { close: Close }) {
  const dec = useLive((s) => s.display.decimal);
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
      else if (e.key === 'Enter') document.getElementById('kp-set')?.click();
    };
    document.addEventListener('keydown', kd);
    return () => document.removeEventListener('keydown', kd);
  }, []);
  const neg = min < 0;
  const keys = ['7', '8', '9', '4', '5', '6', '1', '2', '3', '.', '0', '⌫'];
  const range = `Range ${fmt(min, dig)} – ${fmt(max, dig)} ${unit}`;
  return (
    <Modal
      title={title}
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
              onOk(v);
            }}
          >
            Set
          </button>
        </>
      }
    >
      <div className="keypad" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="disp">
          <span data-testid="kp-display">{(s || '0').replace('.', dec)}</span>
          <small>{unit}</small>
        </div>
        <div className="muted" style={{ fontSize: 14 }}>
          {err ? <span className="err-text">{err}</span> : hint || range}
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

function PinDialog({ close, why, onOk }: { close: Close; why: string; onOk: () => void }) {
  const info = useLive((s) => s.pin);
  // The dialog shows as many dots as the PIN has and unlocks on the last digit, like a phone.
  // Before the first snapshot the length is unknown: then Unlock (or Enter) sends it.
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
  const press = (k: string) => {
    if (busy) return;
    setErr('');
    if (k === '⌫') return setPin((p) => p.slice(0, -1));
    if (k === 'ok') {
      if (pin.length >= 4) void submit(pin);
      return;
    }
    const next = pin.length < (length || 8) ? pin + k : pin;
    setPin(next);
    if (length && next.length === length && next !== pin) void submit(next);
  };
  const ref = useRef(press);
  ref.current = press;
  useEffect(() => {
    const kd = (e: KeyboardEvent) => {
      if (/^[0-9]$/.test(e.key)) ref.current(e.key);
      else if (e.key === 'Backspace') ref.current('⌫');
      else if (e.key === 'Enter') ref.current('ok');
    };
    document.addEventListener('keydown', kd);
    return () => document.removeEventListener('keydown', kd);
  }, []);
  const dots = length || Math.max(4, pin.length);
  return (
    <Modal title="Admin PIN" close={close}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <p style={{ margin: 0 }}>{why} Ask the person responsible for the tunnel if you need it.</p>
        <div className="pin-dots" aria-label={`${pin.length} digits entered`}>
          {Array.from({ length: dots }, (_, i) => (
            <i key={i} className={i < pin.length ? 'f' : ''} />
          ))}
        </div>
        <div className="muted" style={{ textAlign: 'center', minHeight: 20, fontSize: 14 }} role="status">
          {err ? <span className="err-text">{err}</span> : busy ? 'Checking…' : info?.demo_pin ? `Demo PIN: ${info.demo_pin}` : length ? `${length} digits` : '4 to 8 digits'}
        </div>
        <div className="keys">
          {['1', '2', '3', '4', '5', '6', '7', '8', '9', '⌫', '0', 'ok'].map((k) => (
            <button
              key={k}
              className={k === '⌫' || k === 'ok' ? 'fn' : ''}
              onClick={() => press(k)}
              disabled={k === 'ok' && pin.length < 4}
              aria-label={k === '⌫' ? 'Delete' : k === 'ok' ? 'Unlock' : undefined}
            >
              {k === 'ok' ? 'Unlock' : k}
            </button>
          ))}
        </div>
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
  return (
    <Modal
      title={title}
      close={close}
      footer={
        <>
          <button className="btn" onClick={close}>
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
