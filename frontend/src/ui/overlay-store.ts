/* Overlay stack (modals) and toasts. Screens open dialogs imperatively, like the mockup's
   WT.modal / WT.keypad / WT.toast. */
import { createContext, useContext, type ReactNode } from 'react';
import { create } from 'zustand';

export type Close = () => void;

interface Entry {
  id: number;
  render: (close: Close) => ReactNode;
  onClose?: () => void;
}

interface Toast {
  id: number;
  msg: string;
  kind: 'info' | 'err';
}

interface OverlayState {
  stack: Entry[];
  toasts: Toast[];
}

export const useOverlays = create<OverlayState>()(() => ({ stack: [], toasts: [] }));

let nextId = 1;

/** Remove a dialog from the stack, without asking. */
export function closeOverlay(id: number): void {
  const st = useOverlays.getState();
  const entry = st.stack.find((e) => e.id === id);
  if (!entry) return;
  useOverlays.setState({ stack: st.stack.filter((e) => e.id !== id) });
  dismissers.delete(id);
  entry.onClose?.();
}

/** Open a dialog. `render` gets the close function, which closes without asking (after a
    save, for example). Returns close. */
export function openOverlay(render: (close: Close) => ReactNode, onClose?: () => void): Close {
  const id = nextId++;
  useOverlays.setState((s) => ({ stack: [...s.stack, { id, render, onClose }] }));
  return () => closeOverlay(id);
}

// ---------------------------------------------------------------- dismissing
/* Dismissing is closing on the person's request without saving: the X, Cancel, Escape, a tap
   beside the dialog. A Modal registers how it is dismissed, so one that holds unsaved input
   asks first (Modal's `unsaved`). */
const dismissers = new Map<number, () => void>();

/** The id of the overlay a component is rendered in (null outside the overlay stack). */
export const OverlayId = createContext<number | null>(null);

export function setDismisser(id: number, fn: (() => void) | null): void {
  if (fn) dismissers.set(id, fn);
  else dismissers.delete(id);
}

export function dismissOverlay(id: number): void {
  const fn = dismissers.get(id);
  if (fn) fn();
  else closeOverlay(id);
}

/** Escape: dismiss the dialog on top. */
export function dismissTop(): void {
  const st = useOverlays.getState().stack;
  const top = st[st.length - 1];
  if (top) dismissOverlay(top.id);
}

/** For a dialog's Cancel button: dismiss the dialog it is in, asking first when its Modal has
    unsaved input. */
export function useDismiss(close: Close): Close {
  const id = useContext(OverlayId);
  return () => (id === null ? close() : dismissOverlay(id));
}

export function toast(msg: string, kind: 'info' | 'err' = 'info'): void {
  const id = nextId++;
  useOverlays.setState((s) => ({ toasts: [...s.toasts, { id, msg, kind }].slice(-5) }));
  window.setTimeout(
    () => useOverlays.setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
    kind === 'err' ? 6000 : 3200,
  );
}
