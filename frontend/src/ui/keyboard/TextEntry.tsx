/* The touchscreen's own keyboard (D49): a dialog with the text in a real text box on top (tap
   into it to move the cursor) and the keys below, like the number pad. Opened by kiosk.ts for
   every text field on the touchscreen. */
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent as RPointerEvent } from 'react';
import { useLive } from '../../store/live';
import { Modal } from '../Modal';
import type { Close } from '../overlay-store';
import { keyText, type Layout } from './layouts';

export type EntryKind = 'text' | 'password' | 'multiline' | 'formula';

export interface EntryOpts {
  title: string;
  kind: EntryKind;
  value: string;
  maxLength?: number;
  layout: Layout;
  onOk: (v: string) => void;
}

/** Shift: off, for the next character, or locked (Caps, a double tap). */
type Shift = 'off' | 'once' | 'lock';

/** The model constants formulas can use (backend derive.py constant_env). */
const FORMULA_CONSTANTS = ['aoa', 'area', 'chord', 'span', 'pivot', 'ref_offset', 'p_amb'];

const FORMULA_KEYS = ['+', '-', '*', '/', '^', '(', ')', '.', 'sqrt(', 'abs(', 'min(', 'max('];

export function TextEntry({ title, kind, value, maxLength, layout, onOk, close }: EntryOpts & { close: Close }) {
  const [v, setV] = useState(value);
  const [shift, setShift] = useState<Shift>('off');
  const [symbols, setSymbols] = useState(false);
  const [show, setShow] = useState(false);
  const box = useRef<HTMLInputElement & HTMLTextAreaElement>(null);
  const caret = useRef<number | null>(null);
  const lastShift = useRef(0);
  // Formulas are written with channel names (D60), and the model constants by theirs.
  const order = useLive((s) => s.channelOrder);
  const channels = useLive((s) => s.channels);
  const names = [...new Set([...order.map((k) => channels[k]?.name || k), ...FORMULA_CONSTANTS])];

  // The caret goes where the edit left it, once the new text is in the box.
  useLayoutEffect(() => {
    const el = box.current;
    if (el && caret.current !== null) {
      el.setSelectionRange(caret.current, caret.current);
      caret.current = null;
    }
  });
  useEffect(() => box.current?.focus(), []);

  const range = (): [number, number] => {
    const el = box.current;
    return el ? [el.selectionStart ?? v.length, el.selectionEnd ?? v.length] : [v.length, v.length];
  };
  const insert = (text: string) => {
    const [a, b] = range();
    // At the length limit a key adds only what still fits; the text already there stays.
    const t = maxLength && maxLength > 0 ? text.slice(0, Math.max(0, maxLength - (v.length - (b - a)))) : text;
    if (!t && text) return;
    const next = v.slice(0, a) + t + v.slice(b);
    caret.current = a + t.length;
    setV(next);
    if (shift === 'once') setShift('off');
  };
  const backspace = () => {
    const [a, b] = range();
    if (a === b && a === 0) return;
    const from = a === b ? a - 1 : a;
    caret.current = from;
    setV((cur) => cur.slice(0, from) + cur.slice(b));
  };
  const move = (d: number) => {
    const [a, b] = range();
    const to = Math.max(0, Math.min(v.length, (d < 0 ? Math.min(a, b) : Math.max(a, b)) + (a === b ? d : 0)));
    box.current?.setSelectionRange(to, to);
  };
  const tapShift = () => {
    const now = Date.now();
    if (shift === 'once' && now - lastShift.current < 400) setShift('lock');
    else setShift(shift === 'off' ? 'once' : 'off');
    lastShift.current = now;
  };
  const done = () => {
    close();
    onOk(v);
  };

  // Backspace repeats while held, as on a phone.
  const repeat = useRef<number | undefined>(undefined);
  const stopRepeat = () => {
    window.clearTimeout(repeat.current);
    window.clearInterval(repeat.current);
  };
  useEffect(() => stopRepeat, []);
  const bsRef = useRef(backspace);
  bsRef.current = backspace;
  const holdBackspace = (e: RPointerEvent) => {
    keep(e);
    bsRef.current();
    stopRepeat();
    repeat.current = window.setTimeout(() => {
      repeat.current = window.setInterval(() => bsRef.current(), 60);
    }, 450);
  };

  const up = shift !== 'off';
  const rows: { k: string; label?: string }[][] = symbols
    ? layout.symbols.map((r) => r.map((k) => ({ k })))
    : layout.rows.map((r) => r.map((k) => ({ k: keyText(k, up) })));
  const multiline = kind === 'multiline';
  const field = {
    ref: box,
    value: v,
    inputMode: 'none' as const, // no other on-screen keyboard
    spellCheck: false,
    autoComplete: 'off',
    'data-own-keyboard': '',
    maxLength: maxLength && maxLength > 0 ? maxLength : undefined, // also for a plugged-in keyboard and paste
    onChange: (e: { target: { value: string } }) => setV(e.target.value), // a plugged-in keyboard types here too
    'aria-label': title,
  };
  return (
    <Modal
      title={title}
      close={close}
      form
      className="kbd"
      footer={
        <>
          <button className="btn" onClick={() => setV('')}>
            Clear
          </button>
          <span style={{ flex: 1 }} />
          <button className="btn" onClick={close}>
            Cancel
          </button>
          {multiline ? (
            <button className="btn pri" onClick={done}>
              Done
            </button>
          ) : null}
        </>
      }
    >
      <div className="kbd-field">
        {multiline ? (
          <textarea {...field} rows={3} />
        ) : (
          <input
            {...field}
            className={kind === 'formula' ? 'mono' : undefined}
            type={kind === 'password' && !show ? 'password' : 'text'}
            onKeyDown={(e) => {
              if (e.key === 'Enter') done();
            }}
          />
        )}
        {kind === 'password' ? (
          <button className="btn" onPointerDown={keep} onClick={() => setShow(!show)}>
            {show ? 'Hide' : 'Show'}
          </button>
        ) : null}
      </div>
      {kind === 'formula' ? (
        <div className="kbd-extra">
          {FORMULA_KEYS.map((k) => (
            <button key={k} className="mono" onPointerDown={keep} onClick={() => insert(k)}>
              {k}
            </button>
          ))}
          {names.map((k) => (
            <button key={k} className="mono chan" onPointerDown={keep} onClick={() => insert(k)}>
              {k}
            </button>
          ))}
        </div>
      ) : null}
      <div className="kbd-keys" data-testid="keyboard">
        {rows.map((r, i) => (
          <div key={i} className="kbd-row">
            {i === rows.length - 1 && !symbols ? (
              <button className={`fn ${up ? 'on' : ''} ${shift === 'lock' ? 'lock' : ''}`} onPointerDown={keep} onClick={tapShift} aria-label="Shift">
                ⇧
              </button>
            ) : null}
            {r.map(({ k }, j) => (
              <button key={j} onPointerDown={keep} onClick={() => insert(k)}>
                {k}
              </button>
            ))}
            {i === rows.length - 1 ? (
              <button className="fn" onPointerDown={holdBackspace} onPointerUp={stopRepeat} onPointerLeave={stopRepeat} onPointerCancel={stopRepeat} aria-label="Delete">
                ⌫
              </button>
            ) : null}
          </div>
        ))}
        <div className="kbd-row">
          <button className="fn wide" onPointerDown={keep} onClick={() => setSymbols(!symbols)}>
            {symbols ? 'ABC' : '?123'}
          </button>
          <button className="fn" onPointerDown={keep} onClick={() => move(-1)} aria-label="Cursor left">
            ←
          </button>
          <button className="space" onPointerDown={keep} onClick={() => insert(' ')}>
            {layout.name}
          </button>
          <button className="fn" onPointerDown={keep} onClick={() => move(1)} aria-label="Cursor right">
            →
          </button>
          <button className="fn wide pri" onPointerDown={keep} onClick={() => (multiline ? insert('\n') : done())}>
            {multiline ? '↵' : 'Done'}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** A key press must not take the focus from the text box (its caret would go). */
function keep(e: RPointerEvent): void {
  e.preventDefault();
}
