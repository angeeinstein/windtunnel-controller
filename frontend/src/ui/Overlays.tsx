import { useEffect } from 'react';
import { closeTop, useOverlays } from './overlay-store';
import { ErrorBoundary } from './ErrorBoundary';
import { Modal } from './Modal';

/** Renders the open dialogs and the toasts. */
export function Overlays() {
  const stack = useOverlays((s) => s.stack);
  const toasts = useOverlays((s) => s.toasts);
  useEffect(() => {
    if (!stack.length) return;
    const kd = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeTop();
    };
    document.addEventListener('keydown', kd);
    return () => document.removeEventListener('keydown', kd);
  }, [stack.length]);
  return (
    <>
      <div id="overlay">
        {stack.map((e) => (
          <OverlayEntry key={e.id} id={e.id} />
        ))}
      </div>
      <div className="toasts" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`toast ${t.kind === 'err' ? 'err' : ''}`} role={t.kind === 'err' ? 'alert' : undefined}>
            {t.msg}
          </div>
        ))}
      </div>
    </>
  );
}

function OverlayEntry({ id }: { id: number }) {
  const entry = useOverlays((s) => s.stack.find((e) => e.id === id));
  if (!entry) return null;
  const close = () => {
    const st = useOverlays.getState();
    useOverlays.setState({ stack: st.stack.filter((e) => e.id !== id) });
    entry.onClose?.();
  };
  return (
    <ErrorBoundary
      fallback={(err) => (
        <Modal title="Something went wrong" close={close}>
          <p style={{ margin: 0 }}>This dialog ran into a problem. Close it and try again.</p>
          <div className="mono muted">{err.message}</div>
        </Modal>
      )}
    >
      {entry.render(close)}
    </ErrorBoundary>
  );
}
