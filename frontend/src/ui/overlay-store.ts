/* Overlay stack (modals) and toasts. Screens open dialogs imperatively, like the mockup's
   WT.modal / WT.keypad / WT.toast. */
import type { ReactNode } from 'react';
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

/** Open a dialog. `render` gets the close function. Returns close. */
export function openOverlay(render: (close: Close) => ReactNode, onClose?: () => void): Close {
  const id = nextId++;
  const close = () => {
    const st = useOverlays.getState();
    if (!st.stack.some((e) => e.id === id)) return;
    useOverlays.setState({ stack: st.stack.filter((e) => e.id !== id) });
    onClose?.();
  };
  useOverlays.setState((s) => ({ stack: [...s.stack, { id, render, onClose }] }));
  return close;
}

export function closeTop(): void {
  const st = useOverlays.getState().stack;
  const top = st[st.length - 1];
  if (!top) return;
  useOverlays.setState({ stack: st.slice(0, -1) });
  top.onClose?.();
}

export function toast(msg: string, kind: 'info' | 'err' = 'info'): void {
  const id = nextId++;
  useOverlays.setState((s) => ({ toasts: [...s.toasts, { id, msg, kind }].slice(-5) }));
  window.setTimeout(
    () => useOverlays.setState((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
    kind === 'err' ? 6000 : 3200,
  );
}
