import { useContext, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import type { HelpTopic } from '../help/contents';
import { Icon } from '../lib/icons';
import { HelpButton } from './HelpButton';
import { OverlayId, setDismisser, type Close } from './overlay-store';

export interface ModalProps {
  title: ReactNode;
  close: Close;
  wide?: boolean;
  footer?: ReactNode;
  children?: ReactNode;
  bodyStyle?: CSSProperties;
  /** The dialog holds input: a tap beside it does not close it (the X, Cancel and Escape do). */
  form?: boolean;
  /** What closing would lose, as a question ("Discard 7 captured points?"), or null when
      nothing would be lost. Asked before the X, Cancel or Escape close the dialog. Implies form. */
  unsaved?: string | null;
  /** An extra class for the dialog box (e.g. "kbd": the keyboard's width). */
  className?: string;
  /** The help article about this dialog: a ? button beside the title opens it above the dialog. */
  help?: HelpTopic;
}

/** The mockup's modal: header with title and close button, scrolling body, footer actions. */
export function Modal({ title, close, wide, footer, children, bodyStyle, form, unsaved, className, help }: ModalProps) {
  const id = useContext(OverlayId);
  const [asking, setAsking] = useState(false);
  const holdsInput = form || unsaved !== undefined;
  const dismiss = () => {
    if (asking) setAsking(false);
    else if (unsaved) setAsking(true);
    else close();
  };
  const ref = useRef(dismiss);
  ref.current = dismiss;
  useLayoutEffect(() => {
    if (id === null) return;
    setDismisser(id, () => ref.current());
    return () => setDismisser(id, null);
  }, [id]);
  return (
    <div
      className="scrim"
      role="dialog"
      aria-modal="true"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget && !holdsInput) dismiss();
      }}
    >
      <div className={['modal', wide ? 'wide' : '', className ?? ''].filter(Boolean).join(' ')}>
        <div className="mh">
          <h2>{title}</h2>
          {help ? <HelpButton topic={help} /> : null}
          <span style={{ flex: 1 }} />
          <button className="iconbtn" aria-label="Close" onClick={dismiss}>
            <Icon name="x" />
          </button>
        </div>
        <div className="mb" style={bodyStyle}>
          {children}
        </div>
        {footer ? <div className="mf">{footer}</div> : null}
      </div>
      {asking && unsaved ? (
        <div
          className="scrim"
          role="alertdialog"
          aria-modal="true"
          aria-label={unsaved}
          onPointerDown={(e) => {
            if (e.target === e.currentTarget) setAsking(false);
          }}
        >
          <div className="modal small">
            <div className="mb">
              <p style={{ margin: 0, fontSize: 18 }}>{unsaved}</p>
            </div>
            <div className="mf">
              <button className="btn" autoFocus onClick={() => setAsking(false)}>
                Keep editing
              </button>
              <button className="btn danger" onClick={close}>
                Discard
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
