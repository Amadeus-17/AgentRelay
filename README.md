<div align="center">

<img src="docs/assets/hero_banner.jpg" alt="AgentRelay Hero Banner" width="100%" />

# AgentRelay · 接力

**Mobile Command Center for Your Desktop AI Coding Agents**

*Pick up your **Codex Desktop**, **Antigravity Desktop**, and **Claude Desktop / Claude Code CLI** sessions right from your Android phone — live streaming, mid-run steering, `∞` Continuous Mode, interactive approvals, native PDF & Markdown preview, optional RelayButler companion, quota telemetry, and encrypted LAN / Tailscale direct handoff.*

[![Release](https://img.shields.io/badge/Release-v0.7.5-6D5BD0?style=for-the-badge&logo=github)](https://github.com/QianLei31/AgentRelay/releases/tag/v0.7.5)
[![Platform](https://img.shields.io/badge/Windows%20%E2%86%94%20Android-Direct%20HTTPS-2563EB?style=for-the-badge)](#architecture--security)
[![Agents](https://img.shields.io/badge/Codex%20%7C%20Antigravity%20%7C%20Claude-Unified-10B981?style=for-the-badge)](#multi-agent-capability-matrix)
[![License: MIT](https://img.shields.io/badge/License-MIT-F59E0B?style=for-the-badge)](LICENSE)

[**English**](README.md) · [**简体中文**](README_CN.md) · [**Download Android and Windows 0.7.5**](https://github.com/QianLei31/AgentRelay/releases/tag/v0.7.5) · [**Claude CLI Guide**](docs/CLAUDE-CLI.md)

</div>

---

## Why AgentRelay?

Long-running AI coding agents don't finish in 10 seconds—they run builds, execute tests, refactor modules, and pause for shell approvals while you step away from your desk.

**AgentRelay** turns your Android phone into a **zero-cloud, end-to-end encrypted pocket cockpit** for all three major desktop coding agents running on your Windows workstation:

- **Zero Third-Party Cloud Relay** — Direct encrypted HTTPS/WSS over your local Wi-Fi (`TCP 4547`) or your private [Tailscale](https://tailscale.com/) Tailnet (`TCP 4546`), with one-time QR pairing, **SHA-256 TLS certificate pinning**, and **Android Keystore** credential storage.
- **One App, Three Frontier Agents** — Manage **OpenAI Codex Desktop**, **Google Antigravity Desktop**, and **Anthropic Claude Desktop / Claude Code CLI** (Desktop Direct & Windows/WSL CLI) from a unified glassmorphic workbench with live quota bars, a 17-week local token usage heatmap, and an optional **RelayButler** pocket companion.
- **Act Without Returning to Your Desk** — Approve or reject shell commands & file writes, answer interactive single/multi-choice prompts, steer running turns mid-flight, trigger **Codex `∞` Continuous Mode**, attach screenshots, inspect diffs, Markdown & native PDF files with resumable transfer, and receive background completion notifications.

---

## Live Mobile Interface Showcase

<table>
  <tr>
    <td width="25%" align="center">
      <img src="docs/assets/01_mobile_workbench.png" alt="Unified Multi-Agent Workbench & Usage Heatmap" width="100%" />
      <br /><b>Multi-Agent Workbench</b><br /><sub>17-week token heatmap, Codex / Antigravity / Claude status &amp; live quotas</sub>
    </td>
    <td width="25%" align="center">
      <img src="docs/assets/02_mobile_chat.png" alt="Live Streaming Chat with Markdown Tables & Continuous Mode" width="100%" />
      <br /><b>Live Chat &amp; ∞ Continuous</b><br /><sub>Tool steps, diffs, Markdown/KaTeX, mid-run steering &amp; stop</sub>
    </td>
    <td width="25%" align="center">
      <img src="docs/assets/03_mobile_approval.png" alt="Mobile Command Approval Sheet" width="100%" />
      <br /><b>One-Tap Approvals</b><br /><sub>Review shell commands &amp; permission requests securely on mobile</sub>
    </td>
    <td width="25%" align="center">
      <img src="docs/assets/04_mobile_pairing.png" alt="Zero-Cloud QR Pairing Onboarding" width="100%" />
      <br /><b>10-Second QR Pairing</b><br /><sub>One-time QR with SHA-256 TLS cert pinning over LAN / Tailscale</sub>
    </td>
  </tr>
</table>

---

## Android and Windows 0.7.5

Update the Windows gateway first, then install the Android app over the previous version.

- **Computer webpages** open inside Android when you tap a loopback link in a reply. Opt in using the Windows tray menu **手机网页预览**. Only enable trusted read-only pages. [Setup and limitations](gateway/docs/guide.md#computer-webpages).
- **RelayButler V2** remains accessible during tasks. It checks thread selections, tracks delivery receipts, and revalidates the destination when an offline message is ready to send.
- **Codex speed** is available in the model picker. Follow the desktop, or choose Standard or Fast for new turns. Fast requires a supported model and increases usage.
- **Optional external models** process your questions, selected images and relevant conversation excerpts. Review sensitive content before sending.

[0.7.5 validation notes](docs/validation/0.7.5.md)

### Earlier changes in 0.7.3

- **Codex messages appear immediately.** In an existing chat, the phone shows your message while it sends, then marks it as queued or received. The desktop copy replaces the local bubble when it arrives. An unconfirmed receipt prompts you to check the conversation before sending again.
- **Background connection diagnostics.** This build includes the 0.7.2 changes to check idle connections and report delayed checks when Android pauses background work.

[Android 0.7.3 validation](docs/validation/0.7.3.md) · [Connection checks in 0.7.2](docs/validation/0.7.2.md)

## Previous releases (v0.6.65 – v0.7.1)

- **v0.7.1 / v0.7.0 — Flagship Mobile UI, Reliable Media & Antigravity Precision**:
  - **Glassmorphism UI Refresh**: Split top chrome, single-row composer capsule, 7-swatch theme picker, and luminous breathing-glass active cards.
  - **Android 15/16 Edge-to-Edge Soft-Keyboard Fix**: Accurate `ImeInsets` handling so the composer and messages stay cleanly anchored above the keyboard.
  - **Safe Markdown Preview & Resumable Media Transfer**: Isolated-NUL safe Markdown preview with structured error taxonomy, plus resumable PDF & image downloads (`HTTP Range 206`) with stage diagnostics and stall watchdogs.
  - **Antigravity Foreground / Background Separation**: Accurate session state separation via `activityVersion` sync, legacy gateway compatibility, and stale-session stop/approval guards.
- **v0.6.83 – v0.6.86 — RelayButler Companion & Native PDF Viewer**:
  - **Optional RelayButler Pocket Companion**: Cross-session progress queries over your existing paired gateway, offline voice transcription, confirmation-before-relay forwarding, and customizable companion skins.
  - **Native Android PDF Viewer**: Open desktop PDFs directly from Codex and Antigravity chats with smooth zoom, page jump, and `#page=N` deep links.
- **v0.6.65 – v0.6.82 — Claude Desktop Direct, Unified History & Resilient Reconnect**:
  - **Claude Desktop Direct + WSL CLI Mode Switcher**: Seamlessly switch between live Claude Desktop direct connect and WSL/Windows CLI with shared 5-hour / weekly subscription quota tracking, mid-run steering, interactive approvals, and choice prompts.
  - **Unified Multi-Agent History & Orchestrator Flow**: Consistent multi-agent history pagination, Antigravity follow-desktop / orchestrator mode with background send queue, and resilient LAN / Tailscale reconnection across network transitions.

---

## Multi-Agent Capability Matrix

| Capability | OpenAI Codex Desktop | Google Antigravity Desktop | Anthropic Claude (Desktop Direct & CLI) |
| :--- | :---: | :---: | :---: |
| **Thread List, Unified History & Resume** | ✓ | ✓ | ✓ *(Desktop Direct in-place + WSL/Windows CLI handoff)* |
| **Start New Conversation (Project Picker)** | ✓ | ✓ | ✓ *(explicitly allow-listed projects)* |
| **Mid-Run Queue / Steer / Instant Stop** | ✓ *(+ `∞` Continuous Mode)* | ✓ *(follow-desktop, background queue, next-step steer & instant stop)* | ✓ *(Desktop Direct steer/stop; CLI stop with safe busy lock)* |
| **Model & Reasoning Switcher** | ✓ | ✓ *(new thread & next turn)* | ✓ *(new thread or idle next turn)* |
| **Command Approvals & Interactive Prompts** | ✓ | ✓ *(+ stale-session guard)* | ✓ *(allow/deny, single/multi-choice, custom)* |
| **Images, Markdown & Native PDF Preview** | ✓ *(resumable PDF/image + safe Markdown)* | ✓ *(resumable PDF/image + gateway-gated send)* | ✓ *(Desktop Direct images, diffs, tool details & project files)* |
| **Quota Bars & Local Token Heatmap** | ✓ | ✓ | ✓ *(shared Desktop 5h/weekly quotas + CLI turn usage)* |
| **Background Tracking & Notifications** | ✓ | ✓ *(foreground/background separation)* | ✓ *(gateway-managed sessions)* |
| **RelayButler Pocket Companion** | ✓ *(optional cross-session status & voice)* | ✓ *(optional cross-session status & voice)* | ✓ *(optional cross-session status & voice)* |

---

## Architecture & Security

```mermaid
flowchart LR
    Phone["Android App<br/>(Capacitor + React 19)<br/>Android Keystore + SHA-256 Pin"]
    -->|"LAN HTTPS :4547<br/>or Tailscale HTTPS/WSS :4546"| GW["Windows Gateway & Tray<br/>(Node.js 24 · Local Admin 127.0.0.1:4545)"]

    GW -->|"Local CDP :9229"| Codex["Codex Desktop Bridge"]
    GW -->|"Official Sidecar / Hooks"| AG["Antigravity Sidecar Bridge"]
    GW -->|"Desktop Direct / Native & WSL PTY"| Claude["Claude Desktop & CLI<br/>(Windows / WSL)"]
```

- **Strict Network Separation**: LAN (`TCP 4547`) and Tailscale (`TCP 4546`) listeners expose **only** authenticated mobile APIs; pairing QR generation and device management are strictly bound to `127.0.0.1:4545` with a local admin password.
- **Cryptographic Identity Pinning**: Auto-generated self-signed TLS certificates are pinned via SHA-256 fingerprint during 10-minute one-time QR pairing. Subsequent LAN/Tailnet route auto-discovery can update verified host addresses but can **never** replace the pinned certificate fingerprint.
- **Zero-LLM Usage Telemetry**: Local token statistics and the 17-week activity heatmap are computed purely from local desktop conversation logs—only aggregated numbers are sent to your phone.
- **Audit Trail**: Release verification reports and security validation artifacts are documented under [`docs/validation/`](docs/validation/).

---

## Quick Start (Prebuilt Installers)

### 1. Prerequisites
- **Windows 10/11** workstation + **Android** phone on the same Wi-Fi LAN (or in the same [Tailscale](https://tailscale.com/) network for remote access anywhere).
- **Codex Desktop** *(optional, Microsoft Store)*: Launch with the local-only debug port enabled (or use the AgentRelay tray action **"Restart Codex & Attach"**):
  ```powershell
  $pkg = Get-AppxPackage -Name "OpenAI.Codex"
  & (Join-Path $pkg.InstallLocation "app\ChatGPT.exe") --remote-debugging-port=9229 --remote-debugging-address=127.0.0.1
  ```
- **Antigravity Desktop** *(optional)*: Toggle **"Allow mobile control of Antigravity"** in the Windows tray—installs user-level hooks & official Sidecar config cleanly and reverts when disabled.
- **Claude Desktop / Claude Code CLI** *(optional)*: Supports Claude Desktop direct connect as well as Windows native or WSL CLI mode (bundled Linux Node runtime; uses your existing CLI login). See [`docs/CLAUDE-CLI.md`](docs/CLAUDE-CLI.md).

### 2. Install & Pair in 60 Seconds
1. Download both installers from [**GitHub Releases (v0.7.5)**](https://github.com/QianLei31/AgentRelay/releases/tag/v0.7.5):
   - Windows Gateway & Tray: `AgentRelay-Windows-0.7.5-x64.exe`
   - Android Client: `AgentRelay-Android-0.7.5.apk`
2. Run the Windows installer. Open `http://127.0.0.1:4545/deskduo`, set your local admin password, and click **Generate Pairing QR**.
3. Open **AgentRelay** on Android → tap **Scan QR Code** → done! Your phone remembers both LAN and Tailscale routes and switches seamlessly as you move between Wi-Fi and cellular VPN.

> **Firewall note**: If LAN direct connection fails on the same Wi-Fi, allow inbound **TCP 4547** for your local subnet in Windows Defender Firewall (Private profile) and ensure router AP/client isolation is off.

---

## Building from Source

### Requirements
- **Node.js 24** & `npm`
- **Android build**: JDK 21 + Android SDK (`compileSdk 35`, Build-Tools ≥ 34.0.0) — exact versions in [`mobile/VERSIONS.md`](mobile/VERSIONS.md)
- **Windows installer**: NSIS (`makensis.exe`)

### 1. Run Windows Gateway in Dev Mode

```powershell
git clone https://github.com/QianLei31/AgentRelay.git
cd AgentRelay

cd gateway
npm ci
npm run build
cd ..
.\Start-DeskDuo.cmd    # Local :4545 · Tailscale :4546 · LAN HTTPS :4547
```

Package a full Windows installer with system tray & verified auto-updater:

```powershell
.\windows\Build-Installer.ps1 `
  -Makensis "C:\Program Files (x86)\NSIS\makensis.exe" `
  -NodeRuntime "<path-to-node24-win-x64>" `
  -WslNodeRuntime "<path-to-node24-linux-x64>"
```

### 2. Build & Sign Android APK

```powershell
# First-time build only: create your own release signing keystore
keytool -genkeypair `
  -keystore "$env:LOCALAPPDATA\DeskDuo\AndroidSigning\DeskDuo.jks" `
  -alias deskduo -keyalg RSA -keysize 4096 -validity 10000

$env:JAVA_HOME = "<path-to-jdk-21>"
$env:ANDROID_HOME = "<path-to-android-sdk>"
cd mobile
npm ci
.\Build-Release.ps1    # Outputs dist\AgentRelay-Android-<version>.apk
```

---

## Repository Layout

```text
AgentRelay/
├── gateway/               # HTTPS/WSS Gateway, Codex/Antigravity/Claude bridges & local admin UI
├── mobile/                # Capacitor + React 19 Android client & native Kotlin network/Keystore engine
├── windows/               # Windows tray app, NSIS installer, verified updater & Codex launcher
├── tools/
│   ├── antigravity/       # Antigravity Sidecar & user-level Hook bridge
│   └── claude/            # Claude Code CLI Windows / WSL configuration helper
├── docs/                  # Architecture, Claude CLI guide, brand SVGs, security reviews & assets
└── Start-DeskDuo.cmd      # Quick development launcher
```

---

## Risks & Limitations

- **Antigravity Internal Interfaces**: Model switching on existing threads, interactive approvals, and instant cancel call undocumented Connect RPCs via the Antigravity-authorized Sidecar process. Upstream Antigravity updates may break these endpoints; unavailable actions safely fall back to handling on desktop.
- **Codex Local Debug Port**: Codex integration relies on `--remote-debugging-port=9229` bound strictly to `127.0.0.1`. Any local process on your Windows host can access localhost ports—do not enable this on untrusted machines.
- **Platform Scope**: Built for **Windows 10/11 + Android** (no iOS/macOS installer packages at this time).
- **File Preview Scope**: Mobile file preview reads regular files on Windows fixed drives while blocking credentials and gateway private state (HTML renders as plain text). Set `AGENTRELAY_PREVIEW_PROJECTS_ONLY=1` to restrict preview strictly to configured project directories.

---

## License & Trademarks

Released under the [**MIT License**](LICENSE). Third-party components and licenses are listed in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).

*Codex and ChatGPT are trademarks of OpenAI; Antigravity and Gemini are trademarks of Google; Claude is a trademark of Anthropic. This project is an independent open-source tool and is not affiliated with OpenAI, Google, or Anthropic.*
