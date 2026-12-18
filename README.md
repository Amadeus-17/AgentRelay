<div align="center">

<img src="docs/assets/hero_banner.jpg" alt="AgentRelay Hero Banner" width="100%" />

# AgentRelay · 接力

**Mobile Command Center for Your Desktop AI Coding Agents**

*Pick up your **Codex Desktop**, **Antigravity Desktop**, and **Claude Code CLI** sessions right from your Android phone — live streaming, mid-run steering, `∞` Continuous Mode, interactive approvals, quota telemetry, and encrypted LAN / Tailscale direct handoff.*

[![Release](https://img.shields.io/badge/Release-v0.6.64-6D5BD0?style=for-the-badge&logo=github)](https://github.com/QianLei31/AgentRelay/releases/latest)
[![Platform](https://img.shields.io/badge/Windows%20%E2%86%94%20Android-Direct%20HTTPS-2563EB?style=for-the-badge)](#architecture--security)
[![Agents](https://img.shields.io/badge/Codex%20%7C%20Antigravity%20%7C%20Claude-Unified-10B981?style=for-the-badge)](#multi-agent-capability-matrix)
[![License: MIT](https://img.shields.io/badge/License-MIT-F59E0B?style=for-the-badge)](LICENSE)

[**English**](README.md) · [**简体中文**](README_CN.md) · [**Download v0.6.64 (Win + Android)**](https://github.com/QianLei31/AgentRelay/releases/latest) · [**Claude CLI Guide**](docs/CLAUDE-CLI.md)

</div>

---

## Why AgentRelay?

Long-running AI coding agents don't finish in 10 seconds—they run builds, execute tests, refactor modules, and pause for shell approvals while you step away from your desk.

**AgentRelay** turns your Android phone into a **zero-cloud, end-to-end encrypted pocket cockpit** for all three major desktop coding agents running on your Windows workstation:

- **Zero Third-Party Cloud Relay** — Direct encrypted HTTPS/WSS over your local Wi-Fi (`TCP 4547`) or your private [Tailscale](https://tailscale.com/) Tailnet (`TCP 4546`), with one-time QR pairing, **SHA-256 TLS certificate pinning**, and **Android Keystore** credential storage.
- **One App, Three Frontier Agents** — Manage **OpenAI Codex Desktop**, **Google Antigravity Desktop**, and **Anthropic Claude Code CLI** (Windows native & WSL) from a unified workbench with live quota bars and a 17-week local token usage heatmap.
- **Act Without Returning to Your Desk** — Approve or reject shell commands & file writes, answer interactive single/multi-choice prompts, steer running turns mid-flight, trigger **Codex `∞` Continuous Mode**, attach screenshots, inspect diffs/files, and receive background completion notifications.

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

## What's New in v0.6.64 & v0.6.63

- **Codex `∞` Continuous Mode (`v0.6.64`)**: Select a supported model (such as `GPT-6.3 Astra`) in **Model & Reasoning**, tap **`∞ Continuous Mode`**, and send—steer directly while running or switch back to standard reasoning tiers anytime without leaking into newly created threads.
- **Resilient Connection-First Sync (`v0.6.63`)**: Automatic foreground connection & turn-progress verification, safe outbox durability (never blindly replaying uncertain Codex/Claude writes across VPN/route drops), default-on Android foreground keep-alive (toggleable independently from background task notifications), and environment-scoped Claude drafts.

---

## Multi-Agent Capability Matrix

| Capability | OpenAI Codex Desktop | Google Antigravity Desktop | Anthropic Claude Code CLI |
| :--- | :---: | :---: | :---: |
| **Thread List, Full History & Resume** | ✓ | ✓ | ✓ *(clean handoff with WSL / terminal)* |
| **Start New Conversation (Project Picker)** | ✓ | ✓ | ✓ *(explicitly allow-listed projects)* |
| **Mid-Run Queue / Steer / Instant Stop** | ✓ *(+ `∞` Continuous Mode)* | ✓ *(steer on next step + instant stop)* | Instant Stop *(safe lock while busy)* |
| **Model & Reasoning Switcher** | ✓ | ✓ *(new thread & next turn)* | ✓ *(new thread or idle next turn)* |
| **Command Approvals & Interactive Prompts** | ✓ | ✓ | ✓ *(allow/deny, single/multi-choice, custom)* |
| **Image Attachments & Local File Preview** | ✓ | ✓ *(gateway-gated; text-only steer)* | Text send + tool details, diffs & file preview |
| **Quota Bars & Local Token Heatmap** | ✓ | ✓ | Last-turn CLI tokens *(no guessed quotas)* |
| **Background Task Notifications** | ✓ | — | ✓ *(gateway-managed sessions)* |

---

## Architecture & Security

```mermaid
flowchart LR
    Phone["Android App<br/>(Capacitor + React 19)<br/>Android Keystore + SHA-256 Pin"]
    -->|"LAN HTTPS :4547<br/>or Tailscale HTTPS/WSS :4546"| GW["Windows Gateway & Tray<br/>(Node.js 24 · Local Admin 127.0.0.1:4545)"]

    GW -->|"Local CDP :9229"| Codex["Codex Desktop Bridge"]
    GW -->|"Official Sidecar / Hooks"| AG["Antigravity Sidecar Bridge"]
    GW -->|"Native / WSL PTY"| Claude["Claude Code CLI<br/>(Windows / WSL)"]
```

- **Strict Network Separation**: LAN (`TCP 4547`) and Tailscale (`TCP 4546`) listeners expose **only** authenticated mobile APIs; pairing QR generation and device management are strictly bound to `127.0.0.1:4545` with a local admin password.
- **Cryptographic Identity Pinning**: Auto-generated self-signed TLS certificates are pinned via SHA-256 fingerprint during 10-minute one-time QR pairing. Subsequent LAN/Tailnet route auto-discovery can update verified host addresses but can **never** replace the pinned certificate fingerprint.
- **Zero-LLM Usage Telemetry**: Local token statistics and the 17-week activity heatmap are computed purely from local desktop conversation logs—only aggregated numbers are sent to your phone.
- **Audit Trail**: Full security review checklists and verification artifacts are documented under [`docs/security-review-checklist-0.6.40.md`](docs/security-review-checklist-0.6.40.md) and [`docs/validation/`](docs/validation/).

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
- **Claude Code CLI** *(optional)*: Supports Windows native or WSL (bundled Linux Node runtime; uses your existing CLI login). See [`docs/CLAUDE-CLI.md`](docs/CLAUDE-CLI.md).

### 2. Install & Pair in 60 Seconds
1. Download both installers from [**GitHub Releases (v0.6.64)**](https://github.com/QianLei31/AgentRelay/releases/latest):
   - Windows Gateway & Tray: `AgentRelay-Windows-0.6.64-x64.exe`
   - Android Client: `AgentRelay-Android-0.6.64.apk`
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
