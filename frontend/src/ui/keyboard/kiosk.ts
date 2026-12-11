/* The app's own keyboard (D49): every text field opens it, every number field the number pad,
   on every device: the kiosk's touchscreen, a laptop or a phone. A plugged-in keyboard types into
   them as well. The kiosk can choose otherwise with ?keyboard=system (the desktop's Squeekboard)
   or ?keyboard=none (ansible: wt_kiosk_keyboard); the layout with ?layout=qwertz|qwerty
   (wt_kiosk_keyboard_layout). */
import { createElement } from 'react';
import { keypad } from '../dialogs';
import { openOverlay } from '../overlay-store';
import { DEFAULT_LAYOUT, LAYOUTS } from './layouts';
import { TextEntry, type EntryKind } from './TextEntry';

const params = new URLSearchParams(location.search);
const choice = params.get('keyboard');
export const appKeyboard = choice !== 'system' && choice !== 'none';
const layout = LAYOUTS[params.get('layout') ?? DEFAULT_LAYOUT] ?? LAYOUTS[DEFAULT_LAYOUT];

const TEXT_TYPES = new Set(['text', 'password', 'search', 'email', 'url', 'tel', 'number', '']);
// Dates and times have the browser's own picker (a calendar and lists to tap); without a
// keyboard a tap anywhere on the field opens it, not only on its small calendar icon.
const PICKER_TYPES = new Set(['date', 'time', 'datetime-local', 'month', 'week']);

type Field = HTMLInputElement | HTMLTextAreaElement;

function editable(t: EventTarget | null): Field | null {
  const el = t instanceof Element ? t.closest('input, textarea') : null;
  if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) return null;
  if (el.disabled || el.readOnly || el.hasAttribute('data-own-keyboard')) return null;
  if (el instanceof HTMLInputElement && !TEXT_TYPES.has(el.type)) return null;
  return el;
}

/** The field's own name: its label (linked, or the one in the same .field), else aria-label
    or placeholder. */
function title(el: Field): string {
  const label = el.labels?.[0]?.textContent?.trim() || el.closest('.field')?.querySelector('label')?.textContent?.trim();
  return label || el.getAttribute('aria-label') || el.placeholder || 'Text';
}

/** Puts a value into a field the way typing would, so React (onChange) sees it. */
function setValue(el: Field, v: string): void {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

/** The decimals a number written as text needs (also for "1e-7"), at most 8. */
function decimals(text: string): number {
  const n = Number(text);
  if (!text || !Number.isFinite(n)) return 0;
  const fixed = n.toFixed(8).replace(/0+$/, '');
  return Math.min(8, fixed.length - fixed.indexOf('.') - 1);
}

function open(el: Field): void {
  if (el instanceof HTMLInputElement && el.type === 'number') {
    // Decimals: as many as the step has; with step "any" at least 3, and never fewer than the
    // value has now (0.0004 must not show as 0 and be written back so).
    const step = el.step && el.step !== 'any' ? el.step : '';
    const dig = step.includes('.') ? step.split('.')[1].length : step ? 0 : Math.max(3, decimals(el.value));
    keypad({
      title: title(el),
      value: el.value === '' ? null : Number(el.value),
      min: el.min === '' ? undefined : Number(el.min),
      max: el.max === '' ? undefined : Number(el.max),
      dig,
      onOk: (n) => setValue(el, String(n)),
    });
    return;
  }
  const kind: EntryKind =
    el instanceof HTMLTextAreaElement ? 'multiline' : el.type === 'password' ? 'password' : el.dataset.keyboard === 'formula' ? 'formula' : 'text';
  openOverlay((close) =>
    createElement(TextEntry, {
      title: title(el),
      kind,
      value: el.value,
      maxLength: el.maxLength > 0 ? el.maxLength : undefined,
      layout,
      onOk: (v: string) => setValue(el, v),
      close,
    }),
  );
}

/** With keyboard=app: a tap on a field opens the keyboard instead of focusing the field. A tap
    only, not the start of a scroll (that ends without a click). */
export function installAppKeyboard(): void {
  if (!appKeyboard) return;
  // A text area marked data-keyboard="code" (the sequence editor) is edited in place with a
  // mouse and a real keyboard; touched, it opens the app's keyboard like any field.
  let mouse = false;
  const inPlace = (el: Field | null): boolean => !!el && el.dataset.keyboard === 'code' && mouse;
  document.addEventListener(
    'pointerdown',
    (e) => {
      mouse = e.pointerType === 'mouse';
      const el = editable(e.target);
      if (el && !inPlace(el)) e.preventDefault(); // no focus, no caret, no system keyboard
    },
    true,
  );
  document.addEventListener(
    'click',
    (e) => {
      const t = e.target instanceof Element ? e.target.closest('input') : null;
      if (t instanceof HTMLInputElement && PICKER_TYPES.has(t.type) && !t.disabled && !t.readOnly) {
        try {
          t.showPicker();
        } catch {
          // not allowed here (the browser decides): its calendar icon still opens it
        }
        return;
      }
      const el = editable(e.target);
      if (!el || inPlace(el)) return;
      e.preventDefault();
      open(el);
    },
    true,
  );
}
