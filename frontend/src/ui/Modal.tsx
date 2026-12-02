import type { CSSProperties, ReactNode } from 'react';
import { Icon } from '../lib/icons';
import type { Close } from './overlay-store';

export interface ModalProps {
  title: ReactNode;
  close: Close;
  wide?: boolean;
  footer?: ReactNode;
  children?: ReactNode;
  bodyStyle?: CSSProperties;
}

/** The mockup's modal: header with title and close button, scrolling body, footer actions. */
export function Modal({ title, close, wide, footer, children, bodyStyle }: ModalProps) {
  return (
    <div
      className="scrim"
      role="dialog"
      aria-modal="true"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className={`modal ${wide ? 'wide' : ''}`}>
        <div className="mh">
          <h2>{title}</h2>
          <span style={{ flex: 1 }} />
          <button className="iconbtn" aria-label="Close" onClick={close}>
            <Icon name="x" />
          </button>
        </div>
        <div className="mb" style={bodyStyle}>
          {children}
        </div>
        {footer ? <div className="mf">{footer}</div> : null}
      </div>
    </div>
  );
}
