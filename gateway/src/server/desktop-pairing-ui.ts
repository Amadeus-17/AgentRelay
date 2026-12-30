export const managerPage: string = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AgentRelay · 接力</title>
<style>
:root {
  color-scheme: light dark;
  --bg: #f4f6f9;
  --bg-accent: rgba(37, 99, 235, 0.05);
  --surface: #ffffff;
  --surface-subtle: #f8fafc;
  --surface-hover: #f1f5f9;
  --border: rgba(15, 23, 42, 0.09);
  --border-strong: rgba(15, 23, 42, 0.16);
  --text: #0f172a;
  --text-secondary: #334155;
  --text-muted: #64748b;
  --primary: #2563eb;
  --primary-hover: #1d4ed8;
  --primary-fg: #ffffff;
  --primary-soft: rgba(37, 99, 235, 0.09);
  --primary-border: rgba(37, 99, 235, 0.24);
  --ok-dot: #10b981;
  --ok-fg: #047857;
  --ok-bg: rgba(16, 185, 129, 0.10);
  --ok-border: rgba(16, 185, 129, 0.25);
  --warn-dot: #f59e0b;
  --warn-fg: #b45309;
  --warn-bg: rgba(245, 158, 11, 0.11);
  --warn-border: rgba(245, 158, 11, 0.28);
  --err-dot: #ef4444;
  --err-fg: #b91c1c;
  --err-bg: rgba(239, 68, 68, 0.10);
  --err-border: rgba(239, 68, 68, 0.25);
  --muted-dot: #94a3b8;
  --muted-fg: #475569;
  --muted-bg: rgba(148, 163, 184, 0.12);
  --muted-border: rgba(148, 163, 184, 0.24);
  --shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.04), 0 1px 3px rgba(15, 23, 42, 0.03);
  --shadow-toast: 0 10px 28px rgba(15, 23, 42, 0.16);
  --font-sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, "Cascadia Code", "JetBrains Mono", Consolas, monospace;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0b0f17;
    --bg-accent: rgba(59, 130, 246, 0.08);
    --surface: #111827;
    --surface-subtle: #161f30;
    --surface-hover: #1e293b;
    --border: rgba(148, 163, 184, 0.14);
    --border-strong: rgba(148, 163, 184, 0.25);
    --text: #f1f5f9;
    --text-secondary: #cbd5e1;
    --text-muted: #94a3b8;
    --primary: #3b82f6;
    --primary-hover: #2563eb;
    --primary-fg: #ffffff;
    --primary-soft: rgba(59, 130, 246, 0.15);
    --primary-border: rgba(96, 165, 250, 0.32);
    --ok-dot: #34d399;
    --ok-fg: #6ee7b7;
    --ok-bg: rgba(16, 185, 129, 0.14);
    --ok-border: rgba(52, 211, 153, 0.28);
    --warn-dot: #fbbf24;
    --warn-fg: #fcd34d;
    --warn-bg: rgba(245, 158, 11, 0.14);
    --warn-border: rgba(251, 191, 36, 0.28);
    --err-dot: #f87171;
    --err-fg: #fca5a5;
    --err-bg: rgba(239, 68, 68, 0.14);
    --err-border: rgba(248, 113, 113, 0.28);
    --muted-dot: #64748b;
    --muted-fg: #94a3b8;
    --muted-bg: rgba(148, 163, 184, 0.10);
    --muted-border: rgba(148, 163, 184, 0.20);
    --shadow-sm: 0 1px 3px rgba(0, 0, 0, 0.28);
    --shadow-toast: 0 12px 32px rgba(0, 0, 0, 0.48);
  }
}

*, *::before, *::after {
  box-sizing: border-box;
}

[hidden] {
  display: none !important;
}

body {
  margin: 0;
  min-height: 100vh;
  background-color: var(--bg);
  background-image: radial-gradient(ellipse 68rem 24rem at 50% -6rem, var(--bg-accent), transparent);
  color: var(--text);
  font: 14px/1.55 var(--font-sans);
  -webkit-font-smoothing: antialiased;
}

.shell {
  max-width: 64rem;
  margin: 0 auto;
  padding: 1.75rem 1.25rem 3.5rem;
  display: flex;
  flex-direction: column;
  gap: 1.15rem;
}

.tabular {
  font-variant-numeric: tabular-nums;
}

.mono-inline {
  font-family: var(--font-mono);
  font-size: 0.8125rem;
}

/* Header Bar */
.topbar {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 1rem;
  flex-wrap: wrap;
  padding: 1.15rem 1.3rem;
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 0.9rem;
  box-shadow: var(--shadow-sm);
}

.brand-block {
  display: flex;
  align-items: center;
  gap: 0.9rem;
  min-width: 0;
}

.brand-emblem {
  width: 2.5rem;
  height: 2.5rem;
  border-radius: 0.7rem;
  background: linear-gradient(135deg, var(--primary), #0ea5e9);
  display: grid;
  place-items: center;
  flex-shrink: 0;
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.28);
}

.brand-emblem::after {
  content: "";
  width: 0.95rem;
  height: 0.95rem;
  border-radius: 999px;
  border: 2.5px solid #ffffff;
  box-shadow: 0 0 0 3px rgba(255, 255, 255, 0.22);
}

.brand-copy {
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
  min-width: 0;
}

.title-row {
  display: flex;
  align-items: baseline;
  gap: 0.65rem;
  flex-wrap: wrap;
}

h1 {
  margin: 0;
  font-size: 1.32rem;
  font-weight: 700;
  letter-spacing: -0.02em;
  line-height: 1.2;
}

.subtitle {
  color: var(--text-muted);
  font-size: 0.875rem;
  font-weight: 500;
}

.meta-pills {
  display: flex;
  align-items: center;
  gap: 0.45rem;
  flex-wrap: wrap;
}

.meta-pill {
  display: inline-flex;
  align-items: center;
  padding: 0.14rem 0.55rem;
  border-radius: 999px;
  font-size: 0.75rem;
  font-weight: 500;
  color: var(--text-secondary);
  background: var(--surface-subtle);
  border: 1px solid var(--border);
}

.top-actions {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  flex-wrap: wrap;
  align-self: center;
}

/* Login Banner */
.login-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  flex-wrap: wrap;
  padding: 0.9rem 1.15rem;
  border-radius: 0.8rem;
  background: var(--warn-bg);
  border: 1px solid var(--warn-border);
  color: var(--text);
}

.login-copy {
  display: flex;
  flex-direction: column;
  gap: 0.15rem;
}

.login-copy strong {
  font-size: 0.9rem;
  color: var(--warn-fg);
}

.login-copy span {
  font-size: 0.82rem;
  color: var(--text-secondary);
}

/* Buttons */
button, .btn-link {
  font: inherit;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.35rem;
  padding: 0.45rem 0.85rem;
  border-radius: 0.55rem;
  border: 1px solid var(--border-strong);
  background: var(--surface);
  color: var(--text);
  font-size: 0.825rem;
  font-weight: 500;
  text-decoration: none;
  cursor: pointer;
  transition: background-color 0.14s ease, border-color 0.14s ease, opacity 0.14s ease;
  white-space: nowrap;
}

.btn:hover:not(:disabled) {
  background: var(--surface-hover);
}

.btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

.btn-sm {
  padding: 0.28rem 0.62rem;
  font-size: 0.775rem;
  border-radius: 0.45rem;
}

.btn-primary {
  background: var(--primary);
  border-color: var(--primary);
  color: var(--primary-fg);
}

.btn-primary:hover:not(:disabled) {
  background: var(--primary-hover);
  border-color: var(--primary-hover);
}

.btn-accent {
  background: var(--primary-soft);
  border-color: var(--primary-border);
  color: var(--primary);
}

.btn-accent:hover:not(:disabled) {
  background: var(--primary);
  border-color: var(--primary);
  color: var(--primary-fg);
}

.btn-danger {
  background: transparent;
  border-color: var(--err-border);
  color: var(--err-fg);
}

.btn-danger:hover:not(:disabled) {
  background: var(--err-bg);
}

/* Section & Grids */
.section-head {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.75rem;
  margin-bottom: 0.6rem;
  padding: 0 0.15rem;
}

.section-title {
  margin: 0;
  font-size: 0.82rem;
  font-weight: 600;
  letter-spacing: 0.02em;
  color: var(--text-muted);
  text-transform: uppercase;
}

.section-note {
  font-size: 0.775rem;
  color: var(--text-muted);
}

.grid-3 {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.95rem;
}

.grid-2 {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.95rem;
}

@media (max-width: 54rem) {
  .grid-3, .grid-2 {
    grid-template-columns: 1fr;
  }
}

/* Cards */
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 0.85rem;
  padding: 1.05rem 1.15rem;
  box-shadow: var(--shadow-sm);
  display: flex;
  flex-direction: column;
  gap: 0.85rem;
  min-width: 0;
}

.card-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 0.65rem;
}

.card-title-wrap {
  display: flex;
  flex-direction: column;
  gap: 0.12rem;
  min-width: 0;
}

.card h2, .card h3 {
  margin: 0;
  font-size: 0.98rem;
  font-weight: 650;
  line-height: 1.3;
}

.card-sub {
  font-size: 0.75rem;
  color: var(--text-muted);
}

/* Status Pills */
.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 0.38rem;
  padding: 0.2rem 0.6rem;
  border-radius: 999px;
  font-size: 0.76rem;
  font-weight: 600;
  border: 1px solid var(--muted-border);
  background: var(--muted-bg);
  color: var(--muted-fg);
  white-space: nowrap;
  flex-shrink: 0;
}

.status-pill .dot {
  width: 0.46rem;
  height: 0.46rem;
  border-radius: 999px;
  background: var(--muted-dot);
  flex-shrink: 0;
}

.status-pill[data-state="ok"] {
  background: var(--ok-bg);
  border-color: var(--ok-border);
  color: var(--ok-fg);
}

.status-pill[data-state="ok"] .dot {
  background: var(--ok-dot);
  box-shadow: 0 0 0 2px var(--ok-bg);
}

.status-pill[data-state="warn"] {
  background: var(--warn-bg);
  border-color: var(--warn-border);
  color: var(--warn-fg);
}

.status-pill[data-state="warn"] .dot {
  background: var(--warn-dot);
}

.status-pill[data-state="err"] {
  background: var(--err-bg);
  border-color: var(--err-border);
  color: var(--err-fg);
}

.status-pill[data-state="err"] .dot {
  background: var(--err-dot);
}

/* Agent Card Body */
.kv-list {
  display: flex;
  flex-direction: column;
  gap: 0.48rem;
  padding: 0.65rem 0.75rem;
  border-radius: 0.6rem;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  flex: 1;
}

.kv-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.6rem;
  font-size: 0.8125rem;
}

.kv-key {
  color: var(--text-muted);
  flex-shrink: 0;
}

.kv-val {
  color: var(--text-secondary);
  font-weight: 500;
  text-align: right;
  word-break: break-word;
}

.agent-note {
  font-size: 0.78rem;
  color: var(--text-muted);
  line-height: 1.45;
  border-top: 1px dashed var(--border);
  padding-top: 0.45rem;
  margin-top: 0.1rem;
}

.cap-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.38rem;
  margin-top: auto;
}

.cap-tag {
  display: inline-flex;
  align-items: center;
  padding: 0.14rem 0.5rem;
  border-radius: 0.38rem;
  font-size: 0.73rem;
  font-weight: 500;
  background: var(--primary-soft);
  border: 1px solid var(--primary-border);
  color: var(--primary);
}

.cap-tag[data-active="false"] {
  background: var(--surface-subtle);
  border-color: var(--border);
  color: var(--text-muted);
  opacity: 0.72;
}

/* Connections KPI */
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.65rem;
  flex: 1;
}

.kpi-box {
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  border-radius: 0.65rem;
  padding: 0.75rem 0.8rem;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 0.2rem;
}

.kpi-value {
  font-size: 1.65rem;
  font-weight: 700;
  line-height: 1.15;
  letter-spacing: -0.02em;
  color: var(--text);
}

.kpi-box.highlight .kpi-value {
  color: var(--primary);
}

.kpi-label {
  font-size: 0.76rem;
  color: var(--text-muted);
  font-weight: 500;
}

.card-footnote {
  font-size: 0.775rem;
  color: var(--text-muted);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.5rem;
  flex-wrap: wrap;
}

/* Network Endpoints */
.endpoint-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.65rem;
}

@media (max-width: 34rem) {
  .endpoint-grid, .kpi-grid {
    grid-template-columns: 1fr;
  }
}

.endpoint-col {
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  border-radius: 0.65rem;
  padding: 0.65rem 0.75rem;
  display: flex;
  flex-direction: column;
  gap: 0.42rem;
  min-width: 0;
}

.endpoint-title {
  font-size: 0.75rem;
  font-weight: 600;
  color: var(--text-muted);
}

.endpoint-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.35rem;
}

.endpoint-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.4rem;
  min-width: 0;
}

.endpoint-url {
  font-family: var(--font-mono);
  font-size: 0.76rem;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.endpoint-empty {
  font-size: 0.775rem;
  color: var(--text-muted);
}

.fp-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.6rem;
  flex-wrap: wrap;
  padding: 0.55rem 0.75rem;
  border-radius: 0.6rem;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  margin-top: auto;
}

.fp-meta {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  flex-wrap: wrap;
  min-width: 0;
}

.fp-label {
  font-size: 0.775rem;
  color: var(--text-muted);
}

.fp-code {
  font-family: var(--font-mono);
  font-size: 0.78rem;
  padding: 0.1rem 0.45rem;
  border-radius: 0.35rem;
  background: var(--surface);
  border: 1px solid var(--border);
  color: var(--text-secondary);
}

/* Phone Pairing & Devices */
.pair-actions {
  display: flex;
  align-items: center;
  gap: 0.55rem;
  flex-wrap: wrap;
}

.qr-stage {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  min-height: 11rem;
  padding: 1rem;
  border-radius: 0.7rem;
  background: var(--surface-subtle);
  border: 1px dashed var(--border-strong);
  text-align: center;
  flex: 1;
}

.qr-hint {
  margin: 0;
  max-width: 21rem;
  font-size: 0.8125rem;
  color: var(--text-muted);
  line-height: 1.55;
}

.qr-frame {
  padding: 0.65rem;
  background: #ffffff;
  border-radius: 0.75rem;
  border: 1px solid rgba(15, 23, 42, 0.12);
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.08);
}

#qr {
  display: block;
  width: 13.5rem;
  height: 13.5rem;
}

.expires-text {
  display: block;
  margin: 0;
  min-height: 1.25rem;
  font-size: 0.8rem;
  color: var(--text-secondary);
  font-weight: 500;
}

.device-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 0.55rem;
  flex: 1;
}

.device-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.85rem;
  padding: 0.7rem 0.85rem;
  border-radius: 0.65rem;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
}

.device-info {
  display: flex;
  flex-direction: column;
  gap: 0.18rem;
  min-width: 0;
}

.device-name {
  font-size: 0.86rem;
  font-weight: 600;
  color: var(--text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.device-seen {
  font-size: 0.76rem;
  color: var(--text-muted);
}

.device-empty {
  display: flex;
  align-items: center;
  justify-content: center;
  text-align: center;
  min-height: 8.5rem;
  padding: 1rem;
  border-radius: 0.65rem;
  background: var(--surface-subtle);
  border: 1px dashed var(--border);
  color: var(--text-muted);
  font-size: 0.8125rem;
}

/* Logs Details Panel */
.logs-card {
  padding: 0;
  overflow: hidden;
  gap: 0;
}

.logs-summary {
  list-style: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 1rem;
  padding: 0.95rem 1.15rem;
  cursor: pointer;
  user-select: none;
}

.logs-summary::-webkit-details-marker {
  display: none;
}

.logs-summary:hover {
  background: var(--surface-subtle);
}

.logs-head-left {
  display: flex;
  align-items: baseline;
  gap: 0.65rem;
  flex-wrap: wrap;
}

.logs-title {
  font-size: 0.95rem;
  font-weight: 650;
}

.logs-meta {
  font-size: 0.775rem;
  color: var(--text-muted);
}

.chevron {
  width: 0.55rem;
  height: 0.55rem;
  border-right: 2px solid var(--text-muted);
  border-bottom: 2px solid var(--text-muted);
  transform: rotate(45deg);
  transition: transform 0.16s ease;
  margin-right: 0.25rem;
  flex-shrink: 0;
}

details[open] .chevron {
  transform: rotate(225deg);
}

.logs-body {
  border-top: 1px solid var(--border);
  padding: 0.85rem 1.15rem 1.1rem;
  display: flex;
  flex-direction: column;
  gap: 0.65rem;
}

.logs-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  flex-wrap: wrap;
}

.logs-files {
  color: var(--text-muted);
  font-size: 0.76rem;
}

.logs-pre {
  margin: 0;
  padding: 0.85rem 1rem;
  max-height: 19rem;
  overflow: auto;
  border-radius: 0.6rem;
  background: #090d16;
  color: #e2e8f0;
  border: 1px solid rgba(148, 163, 184, 0.18);
  font: 0.775rem/1.55 var(--font-mono);
  white-space: pre-wrap;
  word-break: break-word;
}

/* Floating Non-Intrusive Toast */
.toast {
  position: fixed;
  right: 1.25rem;
  bottom: 1.25rem;
  z-index: 40;
  max-width: min(26rem, calc(100vw - 2.5rem));
  padding: 0.6rem 0.95rem;
  border-radius: 0.65rem;
  background: var(--surface);
  color: var(--text);
  border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-toast);
  font-size: 0.825rem;
  font-weight: 500;
  transition: opacity 0.18s ease, transform 0.18s ease;
}

.toast:empty {
  opacity: 0;
  pointer-events: none;
  transform: translateY(0.4rem);
}

.toast[data-state="err"] {
  border-color: var(--err-border);
  color: var(--err-fg);
}

.toast[data-state="ok"] {
  border-color: var(--ok-border);
}
</style>
</head>
<body>
<main class="shell">
  <header class="topbar">
    <div class="brand-block">
      <div class="brand-emblem" aria-hidden="true"></div>
      <div class="brand-copy">
        <div class="title-row">
          <h1>AgentRelay</h1>
          <span class="subtitle">本机多 Agent 网关总控台</span>
        </div>
        <div class="meta-pills">
          <span id="badge-version" class="meta-pill mono-inline tabular">v0.6.56</span>
          <span id="badge-host" class="meta-pill">本机主机</span>
          <span id="badge-uptime" class="meta-pill tabular">正在读取状态…</span>
        </div>
      </div>
    </div>
    <div class="top-actions">
      <button id="refresh-btn" type="button" class="btn">立即刷新</button>
      <button id="copy-diag" type="button" class="btn btn-accent">复制诊断摘要</button>
    </div>
  </header>

  <div id="login" class="login-banner" hidden>
    <div class="login-copy">
      <strong>请登录 AgentRelay 管理页</strong>
      <span>使用这台电脑设置的 AgentRelay 访问密码登录，无需 Windows 管理员权限。登录后返回本页即可管理配对设备。</span>
    </div>
    <a href="/" class="btn btn-primary btn-link">打开登录页</a>
  </div>

  <section aria-label="三端 Agent 实时状态">
    <div class="section-head">
      <h2 class="section-title">三端 Agent 实时状态</h2>
      <span class="section-note">Codex · Antigravity · Claude Code CLI</span>
    </div>
    <div class="grid-3">
      <article class="card">
        <div class="card-head">
          <div class="card-title-wrap">
            <h3>Codex</h3>
            <span class="card-sub">Desktop App 桥接通道</span>
          </div>
          <span id="codex-pill" class="status-pill" data-state="muted">
            <span class="dot"></span>
            <span id="codex-status">读取中</span>
          </span>
        </div>
        <div class="kv-list">
          <div class="kv-row">
            <span class="kv-key">通道</span>
            <span id="codex-channel" class="kv-val">Desktop App · 统一 /ws</span>
          </div>
          <div id="codex-detail" class="agent-note">正在读取 Codex 桌面连接状态…</div>
        </div>
        <div id="codex-caps" class="cap-row"></div>
      </article>

      <article class="card">
        <div class="card-head">
          <div class="card-title-wrap">
            <h3>Antigravity</h3>
            <span class="card-sub">桌面 Sidecar 适配器</span>
          </div>
          <span id="ag-pill" class="status-pill" data-state="muted">
            <span class="dot"></span>
            <span id="ag-status">读取中</span>
          </span>
        </div>
        <div class="kv-list">
          <div class="kv-row">
            <span class="kv-key">模式</span>
            <span id="ag-mode" class="kv-val">全局 Sidecar</span>
          </div>
          <div class="kv-row">
            <span class="kv-key">实时统计</span>
            <span id="ag-stats" class="kv-val tabular">—</span>
          </div>
        </div>
        <div id="ag-caps" class="cap-row"></div>
      </article>

      <article class="card">
        <div class="card-head">
          <div class="card-title-wrap">
            <h3>Claude Code CLI</h3>
            <span class="card-sub">受管终端运行时</span>
          </div>
          <span id="claude-pill" class="status-pill" data-state="muted">
            <span class="dot"></span>
            <span id="claude-status">读取中</span>
          </span>
        </div>
        <div class="kv-list">
          <div class="kv-row">
            <span class="kv-key">运行环境</span>
            <span id="claude-runtime" class="kv-val mono-inline">—</span>
          </div>
          <div id="claude-message" class="agent-note">正在读取 Claude CLI 运行状态…</div>
        </div>
        <div id="claude-caps" class="cap-row"></div>
      </article>
    </div>
  </section>

  <section aria-label="实时连接与网络通道">
    <div class="section-head">
      <h2 class="section-title">实时连接与网络通道</h2>
      <span class="section-note">WebSocket 控制面与加密手机监听入口</span>
    </div>
    <div class="grid-2">
      <article class="card">
        <div class="card-head">
          <div class="card-title-wrap">
            <h2>在线连接</h2>
            <span class="card-sub">实时会话并发监控</span>
          </div>
          <span id="ws-rpc-badge" class="status-pill" data-state="ok">
            <span class="dot"></span>
            <span id="ws-rpc-text">统一 WS 控制面：已启用</span>
          </span>
        </div>
        <div class="kpi-grid">
          <div class="kpi-box highlight">
            <span id="conn-mobile" class="kpi-value tabular">—</span>
            <span class="kpi-label">手机 WS 在线</span>
          </div>
          <div class="kpi-box">
            <span id="conn-total" class="kpi-value tabular">—</span>
            <span class="kpi-label">总连接数</span>
          </div>
          <div class="kpi-box">
            <span id="conn-foreground" class="kpi-value tabular">—</span>
            <span class="kpi-label">前台活跃数</span>
          </div>
        </div>
        <div id="conn-web" class="card-footnote tabular">正在同步实时连接计数…</div>
      </article>

      <article class="card">
        <div class="card-head">
          <div class="card-title-wrap">
            <h2>本机监听入口</h2>
            <span class="card-sub">手机端安全接入地址与证书指纹</span>
          </div>
          <span id="entry-pill" class="status-pill" data-state="muted">
            <span class="dot"></span>
            <span id="entry-status">检测中</span>
          </span>
        </div>
        <div class="endpoint-grid">
          <div class="endpoint-col">
            <span class="endpoint-title">Tailscale HTTPS</span>
            <ul id="entry-tailscale" class="endpoint-list">
              <li class="endpoint-empty">正在读取…</li>
            </ul>
          </div>
          <div class="endpoint-col">
            <span class="endpoint-title">局域网 HTTPS</span>
            <ul id="entry-lan" class="endpoint-list">
              <li class="endpoint-empty">正在读取…</li>
            </ul>
          </div>
        </div>
        <div class="fp-bar">
          <div class="fp-meta">
            <span class="fp-label">证书 SHA-256 指纹</span>
            <code id="fp-short" class="fp-code">暂未就绪</code>
          </div>
          <button id="copy-fp" type="button" class="btn btn-sm" disabled>复制完整指纹</button>
        </div>
      </article>
    </div>
  </section>

  <section aria-label="手机配对与已授权设备">
    <div class="section-head">
      <h2 class="section-title">手机配对与设备授权</h2>
      <span class="section-note">扫码绑定新手机或随时撤销设备访问权限</span>
    </div>
    <div class="grid-2">
      <article class="card">
        <div class="card-head">
          <div class="card-title-wrap">
            <h2>快速配对新手机</h2>
            <span class="card-sub">单次兑换 · 10 分钟自动失效</span>
          </div>
        </div>
        <div class="pair-actions">
          <button id="pair" type="button" class="btn btn-primary" disabled>显示配对二维码</button>
          <button id="copy" type="button" class="btn" hidden>复制配对信息</button>
        </div>
        <div class="qr-stage">
          <p id="qr-placeholder" class="qr-hint">正在检测本机 HTTPS 监听入口…</p>
          <div id="qr-frame" class="qr-frame" hidden>
            <img id="qr" alt="用 AgentRelay 安卓 App 扫描此配对二维码" hidden>
          </div>
        </div>
        <output id="expires" class="expires-text tabular"></output>
      </article>

      <article class="card">
        <div class="card-head">
          <div class="card-title-wrap">
            <h2>已授权手机设备</h2>
            <span class="card-sub">撤销后立即断开该设备的实时连接</span>
          </div>
          <span id="device-count" class="meta-pill tabular">0 台设备</span>
        </div>
        <ul id="devices" class="device-list">
          <li class="device-empty">正在读取已授权手机列表…</li>
        </ul>
      </article>
    </div>
  </section>

  <details id="logs-panel" class="card logs-card">
    <summary class="logs-summary">
      <div class="logs-head-left">
        <span class="logs-title">本机网关日志摘要</span>
        <span id="logs-meta" class="logs-meta">展开查看最近脱敏运行日志</span>
      </div>
      <span class="chevron" aria-hidden="true"></span>
    </summary>
    <div class="logs-body">
      <div class="logs-toolbar">
        <span id="logs-files" class="logs-files mono-inline">服务端已自动脱敏凭据与敏感字段</span>
        <button id="refresh-logs" type="button" class="btn btn-sm">刷新日志</button>
      </div>
      <pre id="logs-output" class="logs-pre">展开面板后自动加载最近日志…</pre>
    </div>
  </details>

  <output id="message" class="toast" aria-live="polite"></output>
</main>
<script src="/deskduo/manage.js" defer></script>
</body>
</html>`;

export const managerClient: string = String.raw`(() => {
  'use strict';

  const el = id => document.getElementById(id);
  const statusToast = el('message');

  let latestState = null;
  let startedAtMs = 0;
  let fullFingerprint = '';
  let pairingText = '';
  let offerExpiresAt = 0;
  let offerCountdownTimer = 0;
  let toastClearTimer = 0;
  let refreshingState = false;
  let loadingOffer = false;
  let loadingLogs = false;

  function notify(text, state, persist) {
    clearTimeout(toastClearTimer);
    statusToast.dataset.state = state || 'info';
    statusToast.textContent = text || '';
    if (text && !persist) {
      toastClearTimer = setTimeout(() => {
        statusToast.textContent = '';
        delete statusToast.dataset.state;
      }, 4200);
    }
  }

  async function writeClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text);
      return;
    }
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const copied = document.execCommand('copy');
    document.body.removeChild(area);
    if (!copied) throw new Error('clipboard_unavailable');
  }

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function formatClock(date) {
    return pad2(date.getHours()) + ':' + pad2(date.getMinutes()) + ':' + pad2(date.getSeconds());
  }

  function formatDateTime(value) {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) return '时间未知';
    const d = new Date(ms);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + formatClock(d);
  }

  function formatRelativeTime(value) {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) return '未知';
    const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 45) return '刚刚';
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return mins + ' 分钟前';
    const hours = Math.floor(mins / 60);
    if (hours < 24) return hours + ' 小时前';
    const days = Math.floor(hours / 24);
    return days + ' 天前';
  }

  function formatUptime(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return '运行中';
    const totalSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
    if (totalSec < 60) return '已运行 < 1 分钟';
    const mins = Math.floor(totalSec / 60);
    if (mins < 60) return '已运行 ' + mins + ' 分钟';
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    if (hours < 24) {
      return remMins > 0 ? ('已运行 ' + hours + ' 小时 ' + remMins + ' 分钟') : ('已运行 ' + hours + ' 小时');
    }
    const days = Math.floor(hours / 24);
    const remHours = hours % 24;
    return remHours > 0 ? ('已运行 ' + days + ' 天 ' + remHours + ' 小时') : ('已运行 ' + days + ' 天');
  }

  function updateUptimeBadge() {
    el('badge-uptime').textContent = startedAtMs > 0 ? formatUptime(startedAtMs) : '运行中';
  }

  function statusTone(rawStatus) {
    const s = String(rawStatus || '').toLowerCase();
    if (s === 'ready' || s === 'online' || s === 'connected') return 'ok';
    if (s === 'starting' || s === 'restarting' || s === 'connecting' || s === 'indexing' || s === 'waiting') return 'warn';
    if (s === 'offline' || s === 'error' || s === 'failed') return 'err';
    return 'muted';
  }

  function setPill(pillNode, labelNode, tone, text) {
    pillNode.dataset.state = tone;
    labelNode.textContent = text;
  }

  function renderCapabilities(containerNode, items) {
    const nodes = items.map(item => {
      const span = document.createElement('span');
      span.className = 'cap-tag';
      span.dataset.active = item.active ? 'true' : 'false';
      span.textContent = item.label;
      return span;
    });
    containerNode.replaceChildren(...nodes);
  }

  function hideOffer() {
    clearInterval(offerCountdownTimer);
    offerCountdownTimer = 0;
    offerExpiresAt = 0;
    pairingText = '';
    const qr = el('qr');
    qr.removeAttribute('src');
    qr.hidden = true;
    el('qr-frame').hidden = true;
    el('qr-placeholder').hidden = false;
    el('copy').hidden = true;
    el('pair').textContent = '显示配对二维码';
  }

  function updateOfferCountdown() {
    if (!offerExpiresAt) return;
    const remainingMs = offerExpiresAt - Date.now();
    if (remainingMs <= 0) {
      hideOffer();
      el('expires').textContent = '配对二维码已过期，请重新点击上方按钮生成。';
      return;
    }
    const totalSec = Math.ceil(remainingMs / 1000);
    const mins = pad2(Math.floor(totalSec / 60));
    const secs = pad2(totalSec % 60);
    el('expires').textContent = '剩余有效期 ' + mins + ':' + secs + '（将于 ' + formatClock(new Date(offerExpiresAt)) + ' 过期）';
  }

  async function request(suffix, body) {
    const response = await fetch('/deskduo/' + suffix, body === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (response.status === 401) {
      el('login').hidden = false;
      throw new Error('请先使用 AgentRelay 访问密码登录，无需 Windows 管理员权限。');
    }
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || ('请求失败 (' + response.status + ')'));
    }
    el('login').hidden = true;
    return data;
  }

  function renderEndpoints(listNode, urls, emptyText) {
    const list = Array.isArray(urls) ? urls.filter(Boolean) : [];
    if (!list.length) {
      const empty = document.createElement('li');
      empty.className = 'endpoint-empty';
      empty.textContent = emptyText;
      listNode.replaceChildren(empty);
      return;
    }
    const items = list.map(url => {
      const li = document.createElement('li');
      li.className = 'endpoint-item';
      const code = document.createElement('span');
      code.className = 'endpoint-url';
      code.title = url;
      code.textContent = url;
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn-sm';
      copyBtn.textContent = '复制';
      copyBtn.addEventListener('click', async () => {
        try {
          await writeClipboard(url);
          notify('已复制监听地址', 'ok');
        } catch {
          notify('剪贴板不可用，请手动选择复制。', 'err');
        }
      });
      li.append(code, copyBtn);
      return li;
    });
    listNode.replaceChildren(...items);
  }

  function describeCodex(data) {
    const prov = (data.providers && data.providers.codex) || {};
    const status = prov.status || data.codex || 'offline';
    const label = prov.label || (
      status === 'ready' ? '已连接'
        : status === 'starting' ? '启动中'
          : status === 'restarting' ? '重连中'
            : '等待桌面连接'
    );
    const transportRaw = prov.transport || 'desktop';
    const transportName = transportRaw === 'desktop' ? 'Desktop App' : String(transportRaw);
    const unifiedWs = !prov.capabilities || prov.capabilities.unifiedWs !== false;
    const channel = unifiedWs ? (transportName + ' · 统一 /ws') : transportName;
    const detail = prov.message || (
      status === 'ready'
        ? '本机 Codex 桌面端实时双向流、审批与终端通道正常'
        : '请打开 Codex 桌面应用以建立本机桥接连接'
    );
    const active = status === 'ready';
    return {
      status,
      tone: statusTone(status),
      label,
      channel,
      detail,
      caps: [
        { label: '统一 /ws', active: Boolean(unifiedWs && active) },
        { label: '桌面桥接', active: Boolean(transportRaw === 'desktop' && active) },
        { label: '实时流与审批', active },
      ],
    };
  }

  function describeAntigravity(data, rpcEnabled) {
    const prov = (data.providers && data.providers.antigravity) || null;
    const status = (prov && prov.status) || 'unconfigured';
    const label = (prov && prov.label) || (
      status === 'ready' ? '已连接'
        : status === 'offline' ? '桌面离线'
          : '未启用'
    );
    let mode = '在托盘配置接入';
    if (prov) {
      const baseScope = prov.scope === 'global'
        ? '全局 Sidecar'
        : prov.scope
          ? (String(prov.scope) + ' Sidecar')
          : (status === 'unconfigured' ? '未启用 Sidecar' : 'Sidecar');
      mode = prov.indexing ? (prov.scope ? (baseScope + ' · 索引中') : '索引中') : baseScope;
    }
    let stats = '在托盘启用后同步会话统计';
    if (prov && (typeof prov.conversationCount === 'number' || typeof prov.runningCount === 'number')) {
      const total = typeof prov.conversationCount === 'number' ? prov.conversationCount : 0;
      const running = typeof prov.runningCount === 'number' ? prov.runningCount : 0;
      stats = total + ' 条会话 · ' + running + ' 个运行中';
    } else if (prov && prov.message) {
      stats = prov.message;
    } else if (status === 'ready') {
      stats = '0 条会话 · 0 个运行中';
    }
    const caps = (prov && prov.capabilities) || {};
    const tone = prov && prov.indexing && status !== 'ready' ? 'warn' : statusTone(status);
    return {
      status,
      tone,
      label,
      mode,
      stats,
      caps: [
        { label: '统一 /ws', active: Boolean(prov && rpcEnabled && (caps.send || caps.unifiedWs)) },
        { label: '独立图片上传', active: Boolean(caps.images) },
        { label: '模型切换', active: Boolean(caps.setModel) },
        { label: '审批', active: Boolean(caps.approve) },
      ],
    };
  }

  function describeClaude(data, rpcEnabled) {
    const prov = (data.providers && data.providers.claude) || null;
    const status = (prov && prov.status) || 'unconfigured';
    const label = (prov && prov.label) || (
      status === 'ready' ? '已就绪'
        : status === 'offline' ? 'CLI 离线'
          : '未启用'
    );
    const runtimeLabel = (prov && (prov.runtimeLabel || (prov.runtime && prov.runtime.label))) || '未配置运行环境';
    const message = (prov && prov.message) || (
      status === 'ready'
        ? 'Claude Code CLI 会话管理与工具权限审批已就绪'
        : '可在 Windows 托盘配置 WSL 或本机 Claude Code CLI'
    );
    const caps = (prov && prov.capabilities) || {};
    return {
      status,
      tone: statusTone(status),
      label,
      runtimeLabel,
      message,
      caps: [
        { label: '统一 /ws', active: Boolean(prov && rpcEnabled && (caps.send || caps.unifiedWs)) },
        { label: '会话列表', active: Boolean(caps.list) },
        { label: '审批', active: Boolean(caps.approve) },
      ],
    };
  }

  function renderDevices(devices) {
    const list = Array.isArray(devices) ? devices : [];
    el('device-count').textContent = list.length + ' 台设备';
    if (!list.length) {
      const empty = document.createElement('li');
      empty.className = 'device-empty';
      empty.textContent = '目前没有已授权手机设备。点击左侧「显示配对二维码」扫码即可绑定。';
      el('devices').replaceChildren(empty);
      return;
    }
    const items = list.map(device => {
      const li = document.createElement('li');
      li.className = 'device-item';

      const info = document.createElement('div');
      info.className = 'device-info';

      const name = document.createElement('span');
      name.className = 'device-name';
      name.textContent = device.name || '已授权手机';

      const seen = document.createElement('span');
      seen.className = 'device-seen tabular';
      seen.textContent = '最后活跃：' + formatRelativeTime(device.lastSeenAt) + ' · ' + formatDateTime(device.lastSeenAt);

      info.append(name, seen);

      const revokeBtn = document.createElement('button');
      revokeBtn.type = 'button';
      revokeBtn.className = 'btn btn-sm btn-danger';
      revokeBtn.textContent = '撤销';
      revokeBtn.addEventListener('click', async () => {
        const displayName = device.name || '此手机设备';
        if (!window.confirm('确定要撤销「' + displayName + '」的访问权限吗？撤销后该设备将立即断开连接。')) return;
        revokeBtn.disabled = true;
        try {
          await request('revoke', { id: device.id });
          notify('已撤销设备：' + displayName, 'ok');
          await refresh();
        } catch (error) {
          notify(error.message || '撤销设备失败', 'err');
          revokeBtn.disabled = false;
        }
      });

      li.append(info, revokeBtn);
      return li;
    });
    el('devices').replaceChildren(...items);
  }

  function renderState(data) {
    latestState = data;

    const rawVersion = data.version ? String(data.version).replace(/^v/i, '') : '0.6.56';
    el('badge-version').textContent = 'v' + rawVersion;
    el('badge-host').textContent = data.hostname ? ('主机 · ' + data.hostname) : '本机主机';
    const parsedStart = data.startedAt ? Date.parse(data.startedAt) : NaN;
    startedAtMs = Number.isFinite(parsedStart) ? parsedStart : 0;
    updateUptimeBadge();

    const conn = data.connections || null;
    const rpcEnabled = !conn || conn.providerRpc !== false;

    const codex = describeCodex(data);
    setPill(el('codex-pill'), el('codex-status'), codex.tone, codex.label);
    el('codex-channel').textContent = codex.channel;
    el('codex-detail').textContent = codex.detail;
    renderCapabilities(el('codex-caps'), codex.caps);

    const ag = describeAntigravity(data, rpcEnabled);
    setPill(el('ag-pill'), el('ag-status'), ag.tone, ag.label);
    el('ag-mode').textContent = ag.mode;
    el('ag-stats').textContent = ag.stats;
    renderCapabilities(el('ag-caps'), ag.caps);

    const claude = describeClaude(data, rpcEnabled);
    setPill(el('claude-pill'), el('claude-status'), claude.tone, claude.label);
    el('claude-runtime').textContent = claude.runtimeLabel;
    el('claude-message').textContent = claude.message;
    renderCapabilities(el('claude-caps'), claude.caps);

    el('conn-mobile').textContent = conn && typeof conn.mobile === 'number' ? String(conn.mobile) : '—';
    el('conn-total').textContent = conn && typeof conn.total === 'number' ? String(conn.total) : '—';
    el('conn-foreground').textContent = conn && typeof conn.foreground === 'number' ? String(conn.foreground) : '—';
    setPill(
      el('ws-rpc-badge'),
      el('ws-rpc-text'),
      rpcEnabled ? 'ok' : 'muted',
      rpcEnabled ? '统一 WS 控制面：已启用' : '统一 WS 控制面：未启用'
    );
    const webCount = conn && typeof conn.web === 'number' ? String(conn.web) : '—';
    el('conn-web').textContent = '本机网页端会话：' + webCount + ' · 最近同步 ' + formatClock(new Date());

    const entry = data.entry || { ready: false, urls: [], lanUrls: [], label: '等待局域网或 Tailscale 地址' };
    const entryReady = Boolean(entry.ready);
    setPill(
      el('entry-pill'),
      el('entry-status'),
      entryReady ? 'ok' : 'warn',
      entryReady ? '入口已就绪' : (entry.label || '等待网络地址')
    );
    renderEndpoints(el('entry-tailscale'), entry.urls, '暂未检测到 Tailscale 地址');
    renderEndpoints(el('entry-lan'), entry.lanUrls, '暂未启用局域网 HTTPS');

    fullFingerprint = typeof entry.fingerprint === 'string' ? entry.fingerprint : '';
    el('fp-short').textContent = fullFingerprint ? (fullFingerprint.slice(0, 16) + '…') : '未生成证书指纹';
    el('copy-fp').disabled = !fullFingerprint;

    el('pair').disabled = !entryReady || loadingOffer;
    if (!pairingText) {
      el('qr-placeholder').textContent = entryReady
        ? '点击上方「显示配对二维码」生成一次性配对码，使用 AgentRelay 安卓 App 扫码即可完成安全绑定。'
        : (entry.label || '等待局域网或 Tailscale 地址就绪后即可生成配对二维码。');
    }
    if (!data.offerActive && pairingText) {
      hideOffer();
      el('expires').textContent = '扫码已完成或配对二维码已过期。';
    }

    renderDevices(data.devices);
  }

  function buildDiagnosticSummary() {
    if (!latestState) {
      return 'AgentRelay 本机网关诊断摘要\n状态: 尚未获取到本机网关实时数据';
    }
    const data = latestState;
    const ver = 'v' + (data.version ? String(data.version).replace(/^v/i, '') : '0.6.56');
    const host = data.hostname || '未知主机';
    const uptime = startedAtMs > 0 ? formatUptime(startedAtMs) : '运行中';
    const conn = data.connections || {};
    const rpcEnabled = !data.connections || conn.providerRpc !== false;
    const codex = describeCodex(data);
    const ag = describeAntigravity(data, rpcEnabled);
    const claude = describeClaude(data, rpcEnabled);
    const entry = data.entry || {};
    const tsCount = Array.isArray(entry.urls) ? entry.urls.length : 0;
    const lanCount = Array.isArray(entry.lanUrls) ? entry.lanUrls.length : 0;
    const fpHint = typeof entry.fingerprint === 'string' && entry.fingerprint
      ? (entry.fingerprint.slice(0, 16) + '…')
      : '无';

    return [
      'AgentRelay 本机网关诊断摘要',
      '版本: ' + ver + ' | 主机: ' + host + ' | 运行状态: ' + uptime,
      '监听入口: ' + (entry.ready ? '已就绪' : (entry.label || '未就绪'))
        + ' (Tailscale HTTPS ' + tsCount + ' · 局域网 HTTPS ' + lanCount + ' · 指纹前16位 ' + fpHint + ')',
      '在线连接: 手机 WS ' + (conn.mobile ?? 0)
        + ' · 总连接 ' + (conn.total ?? 0)
        + ' · 前台活跃 ' + (conn.foreground ?? 0)
        + ' · 网页端 ' + (conn.web ?? 0)
        + ' · 统一 WS 控制面 ' + (rpcEnabled ? '已启用' : '未启用'),
      'Codex: ' + codex.label + ' (' + codex.channel + ')',
      'Antigravity: ' + ag.label + ' (' + ag.mode + ' · ' + ag.stats + ')',
      'Claude Code CLI: ' + claude.label + ' (' + claude.runtimeLabel + ')',
      '已授权手机数: ' + (Array.isArray(data.devices) ? data.devices.length : 0),
    ].join('\n');
  }

  async function refresh(manual) {
    if (refreshingState) return;
    refreshingState = true;
    const btn = el('refresh-btn');
    if (manual) btn.disabled = true;
    try {
      const data = await request('state');
      renderState(data);
      if (manual) notify('已同步最新网关状态', 'ok');
    } catch (error) {
      notify(error.message || '读取网关状态失败', 'err', true);
    } finally {
      refreshingState = false;
      if (manual) btn.disabled = false;
    }
  }

  async function loadLogs() {
    if (loadingLogs) return;
    loadingLogs = true;
    const refreshLogsBtn = el('refresh-logs');
    refreshLogsBtn.disabled = true;
    try {
      const data = await request('logs');
      const lines = Array.isArray(data.lines) ? data.lines : [];
      const files = Array.isArray(data.files) ? data.files : [];
      el('logs-meta').textContent = lines.length
        ? ('最近 ' + lines.length + ' 行脱敏日志 · 更新于 ' + formatClock(new Date()))
        : ('暂无最近日志 · 更新于 ' + formatClock(new Date()));
      el('logs-files').textContent = files.length
        ? ('日志文件：' + files.join(' · '))
        : '服务端已自动脱敏凭据与敏感字段';
      const pre = el('logs-output');
      pre.textContent = lines.length ? lines.join('\n') : '暂无最近日志';
      pre.scrollTop = pre.scrollHeight;
    } catch (error) {
      el('logs-output').textContent = '读取日志失败：' + (error.message || '未知错误');
      notify(error.message || '读取日志失败', 'err');
    } finally {
      loadingLogs = false;
      refreshLogsBtn.disabled = false;
    }
  }

  el('refresh-btn').addEventListener('click', () => {
    void refresh(true);
    if (el('logs-panel').open) void loadLogs();
  });

  el('copy-diag').addEventListener('click', async () => {
    try {
      await writeClipboard(buildDiagnosticSummary());
      notify('已复制非敏感诊断摘要到剪贴板', 'ok');
    } catch {
      notify('剪贴板不可用，无法复制诊断摘要。', 'err');
    }
  });

  el('copy-fp').addEventListener('click', async () => {
    if (!fullFingerprint) return;
    try {
      await writeClipboard(fullFingerprint);
      notify('已复制完整 SHA-256 证书指纹', 'ok');
    } catch {
      notify('剪贴板不可用，无法复制证书指纹。', 'err');
    }
  });

  el('pair').addEventListener('click', async () => {
    if (loadingOffer) return;
    loadingOffer = true;
    el('pair').disabled = true;
    hideOffer();
    el('expires').textContent = '正在生成安全配对二维码…';
    try {
      const data = await request('offer', {});
      const qr = el('qr');
      qr.src = data.image;
      qr.hidden = false;
      el('qr-frame').hidden = false;
      el('qr-placeholder').hidden = true;
      pairingText = data.pairingText || '';
      el('copy').hidden = !pairingText;
      el('pair').textContent = '重新生成二维码';
      offerExpiresAt = typeof data.expiresAt === 'number' ? data.expiresAt : (Date.now() + 600000);
      updateOfferCountdown();
      offerCountdownTimer = setInterval(updateOfferCountdown, 1000);
    } catch (error) {
      el('expires').textContent = '';
      notify(error.message || '生成配对码失败', 'err');
    } finally {
      loadingOffer = false;
      await refresh(false);
    }
  });

  el('copy').addEventListener('click', async () => {
    if (!pairingText) return;
    try {
      await writeClipboard(pairingText);
      notify('已复制配对信息', 'ok');
    } catch {
      notify('剪贴板不可用，请使用安卓 App 扫描二维码。', 'err');
    }
  });

  el('logs-panel').addEventListener('toggle', () => {
    if (el('logs-panel').open) {
      void loadLogs();
    }
  });

  el('refresh-logs').addEventListener('click', () => {
    void loadLogs();
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      void refresh(false);
    }
  });

  setInterval(() => {
    if (!document.hidden) {
      void refresh(false);
    }
  }, 8000);

  setInterval(() => {
    if (!document.hidden && startedAtMs > 0) {
      updateUptimeBadge();
    }
  }, 15000);

  void refresh(false);
})();
`;
