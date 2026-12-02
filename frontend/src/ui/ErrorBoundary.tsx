import { Component, type ErrorInfo, type ReactNode } from 'react';

/** Keeps the header (with STOP) usable when a screen fails to render. */
export class ErrorBoundary extends Component<{ children: ReactNode; fallback?: (e: Error) => ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Screen failed', error, info.componentStack);
  }

  render() {
    if (!this.state.error) return this.props.children;
    if (this.props.fallback) return this.props.fallback(this.state.error);
    return (
      <div className="page">
        <div className="note warn">
          <b>This screen ran into a problem and cannot be shown.</b> The tunnel keeps running and STOP still works. Reload the page to try again.
          <div className="mono" style={{ marginTop: 8 }}>
            {this.state.error.message}
          </div>
        </div>
        <button className="btn" style={{ alignSelf: 'flex-start' }} onClick={() => location.reload()}>
          Reload
        </button>
      </div>
    );
  }
}
