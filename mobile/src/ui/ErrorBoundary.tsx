import { Component, type ErrorInfo, type ReactNode } from 'react';

export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(_error: Error, _info: ErrorInfo) { /* Do not log conversation contents or credentials. */ }
  render() {
    if (!this.state.failed) return this.props.children;
    return <main className="dd-app dd-restore" role="alert">
      <section className="dd-card dd-restore-card">
        <span className="dd-restore-badge" aria-hidden="true">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
            <path d="M12 9v4" />
            <path d="M12 17h.01" />
            <path d="M10.3 4.3 2.9 17.2A1.9 1.9 0 0 0 4.5 20h15a1.9 1.9 0 0 0 1.6-2.8L13.7 4.3a1.9 1.9 0 0 0-3.4 0Z" />
          </svg>
        </span>
        <h1>页面暂时无法显示</h1>
        <p>已保存的草稿和待核对操作会保留。重新打开后先核对原会话，未确认的操作不会自动重发。</p>
        <button type="button" className="dd-primary" onClick={() => window.location.reload()}>重新打开</button>
      </section>
    </main>;
  }
}
