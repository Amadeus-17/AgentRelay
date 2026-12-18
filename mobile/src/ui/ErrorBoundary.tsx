import { Component, type ErrorInfo, type ReactNode } from 'react';

export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch(_error: Error, _info: ErrorInfo) { /* Do not log conversation contents or credentials. */ }
  render() {
    if (!this.state.failed) return this.props.children;
    return <main className="dd-app dd-restore" role="alert">
      <h1>页面暂时无法显示</h1>
      <p>已保存的草稿和待核对操作会保留。重新打开后先核对原会话，未确认的操作不会自动重发。</p>
      <button type="button" className="dd-primary" onClick={() => window.location.reload()}>重新打开</button>
    </main>;
  }
}
