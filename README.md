<div align="center">

<img src="docs/assets/hero_banner.jpg" alt="AgentRelay Hero Banner" width="100%" />

# AgentRelay · 接力

**Continue your Windows coding sessions from Android.**

Follow Codex, Antigravity and Claude as they work. Open an existing conversation, steer a running task or review an approval. RelayButler V3 brings progress and pending decisions from multiple projects into one view. Connect over your LAN, Tailscale, or your own self-hosted end-to-end encrypted relay (`AR-RELAY/1`) without static client IPs or project-operated servers.

[![Release](https://img.shields.io/badge/Release-v0.8.3-6D5BD0?style=for-the-badge&logo=github)](https://github.com/QianLei31/AgentRelay/releases/tag/v0.8.3)
[![Platform](https://img.shields.io/badge/Windows%20%E2%86%94%20Android-LAN%20%2F%20Tailscale%20%2F%20Self--Hosted%20Relay-2563EB?style=for-the-badge)](#architecture--security)
[![Agents](https://img.shields.io/badge/Codex%20%7C%20Antigravity%20%7C%20Claude-Unified-10B981?style=for-the-badge)](#multi-agent-capability-matrix)
[![Core MIT](https://img.shields.io/badge/Core-MIT-F59E0B?style=for-the-badge)](LICENSE) [![Desktop UI AGPL](https://img.shields.io/badge/Desktop_UI-AGPL_3.0-4064AF?style=for-the-badge)](desktop-ui/LICENSE)

[**English**](README.md) · [**简体中文**](README_CN.md) · [**Download Android and Windows 0.8.3**](https://github.com/QianLei31/AgentRelay/releases/tag/v0.8.3) · [**Self-Hosted Relay Guide**](relay/README.md) · [**Claude CLI Guide**](docs/CLAUDE-CLI.md)

</div>

## What's new in 0.8.3

[Android APK](https://github.com/QianLei31/AgentRelay/releases/download/v0.8.3/AgentRelay-Android-0.8.3.apk) · [Windows x64 installer](https://github.com/QianLei31/AgentRelay/releases/download/v0.8.3/AgentRelay-Windows-0.8.3-x64.exe) · [Checksums](https://github.com/QianLei31/AgentRelay/releases/tag/v0.8.3) · [Validation](docs/validation/0.8.3.md)

**0.8.3** fixes card grid alignment, right-column status alignment, and multi-width line wrapping on the Windows Gateway Overview page. The Android package has no functional changes and bumps version metadata to `0.8.3` (`versionCode 111`) in lockstep with Windows. Existing `0.7.8`–`0.8.2` installations can upgrade in place without uninstalling (`0.8.2` Android installs can also continue connecting normally). Phones may reconnect briefly during the Windows gateway update.

Recent capabilities introduced in `0.8.2` and included in `0.8.3`:

| Goal | Steps |
|---|---|
| Run your own encrypted relay (`AR-RELAY/1`) | Deploy [`relay/server.py`](relay/README.md) (Python 3.11+ standard library only, hardened `systemd` unit in `relay/deploy/`), paste the `arrelay://` enrollment string or JSON in Windows **Network Settings → Self-hosted relay**, and stay connected across Wi-Fi, 5G and dynamic IPs without Tailscale or static IP allowlists. |
| Inspect routes and verify safely | Gateway overview and network settings separate **Allowed routes** (e.g., `Auto · Only self-hosted relay enabled`), **Entry readiness**, and **Phone active route**, with separate metrics for control connect latency, full verification total duration, and latest mobile action receipt (`—` when unmeasured). Relay checks split non-disruptive **Test network** from **Full verification** (double TLS + revocation check without dropping an active control session). |
| Choose a route | Control LAN, discovery, Tailscale and self-hosted relay entries on Windows. Under Android **Settings → Connection & Devices**, choose `Follow computer`, `Automatic`, `LAN only`, `Tailscale only`, `Relay only`, or route preferences per computer. |
| Upgrade and reconnect reliably | Android separates pairing identity/session from route candidates so invalid legacy addresses are quarantined without wiping pairing. Windows uses 3-state relay storage (`healthy` / `degraded_legacy_nodes` / `corrupt_readonly`), RFC 5952 IPv6 canonicalization, and single-owner `CONTROL` arbitration. Android recovers across transient and auth errors via generation-bound `PhoneReconnectCoordinator` without letting one bad route abort healthy routes. |

The Windows installer is not Authenticode-signed. Download it from this repository and check the published SHA-256 digests.
**RelayButler is optional.** Model features such as summaries require DeepSeek Harness (DSH) and a signed-in WorkBuddy plugin on Windows. Review the destination, message and attachments before forwarding. See [how to disable RelayButler](gateway/docs/guide.md#agentrelay-butler).

**Network paths**　On a LAN, devices connect directly. Remote access works over Tailscale or your own self-hosted double-TLS relay (`AR-RELAY/1`). See [how connections and data are handled](#architecture--security).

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
      <img src="docs/assets/04_mobile_pairing.png" alt="Pair a phone with a one-time QR code" width="100%" />
      <br /><b>QR pairing</b><br /><sub>One-time QR with SHA-256 TLS cert pinning over LAN / Tailscale / Relay</sub>
    </td>
  </tr>
</table>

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

## Architecture & Security

```mermaid
flowchart LR
    Phone["Android"] -->|"LAN HTTPS/WSS · 4547"| GW["Your Windows gateway"]
    Phone -->|"Remote HTTPS/WSS · 4546"| TS["Tailscale direct or encrypted relay"]
    TS --> GW
    Phone <-->|"Self-hosted AR-RELAY/1 · 443 (Double TLS)"| Relay["Your self-hosted relay (optional)"]
    Relay <--> GW
    GW -->|"Optional"| AI["RelayButler model provider"]
    GW -->|"Local CDP :9229"| Codex["Codex Desktop Bridge"]
    GW -->|"Official Sidecar / Hooks"| AG["Antigravity Sidecar Bridge"]
    GW -->|"Desktop Direct / Native & WSL PTY"| Claude["Claude Desktop & CLI<br/>(Windows / WSL)"]
```

| Connection or feature | Who can see what |
| --- | --- |
| LAN | Android connects to your Windows gateway over HTTPS/WSS on TCP 4547. No public port forwarding or project-operated message server is required. |
| Tailscale | Tailscale reaches the same gateway on TCP 4546. [Direct links are preferred](https://tailscale.com/docs/reference/connection-types). If needed, a DERP relay forwards [WireGuard-encrypted traffic](https://tailscale.com/docs/reference/derp-servers) and cannot decrypt it. The [coordination service](https://tailscale.com/docs/concepts/control-data-planes) processes device and network metadata. |
| Self-hosted relay (`AR-RELAY/1`) | Both Windows and Android connect outbound to your own [`relay/server.py`](relay/README.md) over outer pinned ECDSA P-256 TLS (`ALPN agentrelay-relay/1`), and run inner end-to-end pinned gateway TLS inside the tunnel. `RecordGate` enforces inner TLS record framing. The relay stores only SHA-256 derived keys (`ar-key-v1\|...`), supports secret rotation and immediate device revocation, sees client IPs, timing and byte counts, and cannot decrypt inner conversations or approvals. |
| Pairing | The [admin interface](windows/DeskDuoTray.cs) listens on `127.0.0.1:4545`. Android uses a [one-time pairing code](gateway/src/server/desktop-pairing.ts) and [verifies the certificate fingerprint](mobile/android/app/src/main/java/local/deskduo/app/PhoneRoutes.kt). A paired phone can read conversations, give instructions and review approvals. Keep the QR code private and revoke lost devices. |
| RelayButler and models | The gateway keeps the conversation index and device memories locally. Android transcribes audio locally. Model requests can include questions, persona, recent context, relevant memories and conversation excerpts. Selected images go to an external vision model. Coding agents still use their own model providers. |
| Computer webpages | The allowlist starts empty. All paired phones can read approved URLs. Grant only needed paths and exclude administration, debug and credential endpoints. [Scope of access](gateway/docs/guide.md#computer-webpages) |

Version 0.7.8 removed the inherited Cloudflare Tunnel and reverse SSH management scripts. Upgrading leaves separately installed proxies, system services and Tailscale settings alone.

## Install and pair

### 1. Prerequisites
- **Windows 10/11 x64 and an Android phone**. Pair on the same LAN or through a configured self-hosted relay. For remote access, either join the same [Tailscale network](https://tailscale.com/) (allowing TCP 4546) or deploy your own `AR-RELAY/1` relay on a Linux host you control.
- **Self-hosted relay** *(optional)*: Run `relay/deploy/install.sh` on a Linux host with Python 3.11+ and `openssl`, then paste the generated `arrelay://` enrollment string (or JSON) into Windows **Network Settings → Self-hosted relay** before or after QR pairing. See [`relay/README.md`](relay/README.md) for hardened `systemd` deployment and rollback instructions.
- **Codex Desktop** *(optional, Microsoft Store)*: Launch with the local-only debug port enabled (or use the AgentRelay tray action **"Restart Codex & Attach"**):
  ```powershell
  $pkg = Get-AppxPackage -Name "OpenAI.Codex"
  & (Join-Path $pkg.InstallLocation "app\ChatGPT.exe") --remote-debugging-port=9229 --remote-debugging-address=127.0.0.1
  ```
- **Antigravity Desktop** *(optional)*: Toggle **"Allow mobile control of Antigravity"** in the Windows tray—installs user-level hooks & official Sidecar config cleanly and reverts when disabled.
- **Claude Desktop / Claude Code CLI** *(optional)*: Supports Claude Desktop direct connect as well as Windows native or WSL CLI mode (bundled Linux Node runtime; uses your existing CLI login). See [`docs/CLAUDE-CLI.md`](docs/CLAUDE-CLI.md).

### 2. Install both apps
1. Download both installers from [**GitHub Releases (v0.8.3)**](https://github.com/QianLei31/AgentRelay/releases/tag/v0.8.3):
   - Windows Gateway & Tray: `AgentRelay-Windows-0.8.3-x64.exe`
   - Android Client: `AgentRelay-Android-0.8.3.apk`
2. In the Windows app, open **Device management → Pair phone**. Follow the first-run prompt to set an AgentRelay password locally. Anyone using your unlocked desktop can manage devices from the installed app. The [local web manager](http://127.0.0.1:4545/deskduo) still requires login.
3. Tap **Scan QR Code** in AgentRelay on Android. The app remembers paired LAN, Tailscale and self-hosted relay routes. A network change may cause a brief reconnection.

> **Firewall note**: If LAN direct connection fails on the same Wi-Fi, allow inbound **TCP 4547** for your local subnet in Windows Defender Firewall (Private profile) and ensure router AP/client isolation is off.

**Verify downloads**　Download both matching `.sha256` files from the release. Run these commands in the download directory and compare each hash with the first field in its checksum file.

```powershell
Get-FileHash -Algorithm SHA256 .\AgentRelay-Android-0.8.3.apk
Get-FileHash -Algorithm SHA256 .\AgentRelay-Windows-0.8.3-x64.exe
```

[Previous changes and validation](docs/validation/) · [All releases](https://github.com/QianLei31/AgentRelay/releases)

## Building from Source

### Requirements
- **Node.js 24** & `npm`
- **Android build**: JDK 21 + Android SDK (`compileSdk 35`, Build-Tools ≥ 34.0.0) — exact versions in [`mobile/VERSIONS.md`](mobile/VERSIONS.md)
- **Windows installer**: NSIS (`makensis.exe`), Flutter SDK with web support and the WebView2 SDK. See [build and validation notes](docs/validation/0.8.3.md).
- **Optional self-hosted relay**: Python 3.11+ standard library only (plus `openssl` for `--init-config`).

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
  -FlutterSdk "<flutter-sdk-root>" `
  -WebView2Sdk "<Microsoft.Web.WebView2-sdk-root>" `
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
├── desktop-ui/            # Flutter gateway dashboard and desktop workspace (AGPL-3.0)
├── relay/                 # Self-hosted double-TLS encrypted relay (Python 3.11+ stdlib & systemd deploy)
├── windows/               # Windows tray app, NSIS installer, verified updater & Codex launcher
├── tools/
│   ├── antigravity/       # Antigravity Sidecar & user-level Hook bridge
│   └── claude/            # Claude Code CLI Windows / WSL configuration helper
├── docs/                  # Architecture, Claude CLI guide, brand SVGs, validation records & assets
└── Start-DeskDuo.cmd      # Quick development launcher
```

---

## Risks & Limitations

- **Route preference vs active connection**: When multiple routes (LAN, Tailscale, self-hosted relay) are enabled simultaneously and an authenticated WebSocket is already healthy, changing the route preference does not immediately tear down the working session. Use a single-route mode (`LAN only`, `Tailscale only`, or `Relay only`) on Android—or temporarily enable only one entry on Windows—when you need an immediate switch or an isolated route test.
- **Antigravity Internal Interfaces**: Model switching on existing threads, interactive approvals, and instant cancel call undocumented Connect RPCs via the Antigravity-authorized Sidecar process. Upstream Antigravity updates may break these endpoints; unavailable actions safely fall back to handling on desktop.
- **Codex Local Debug Port**: Codex integration relies on `--remote-debugging-port=9229` bound strictly to `127.0.0.1`. Any local process on your Windows host can access localhost ports—do not enable this on untrusted machines.
- **Platform Scope**: Built for **Windows 10/11 + Android** (no iOS/macOS installer packages at this time).
- **File Preview Scope**: Mobile file preview reads regular files on Windows fixed drives while blocking credentials and gateway private state (HTML renders as plain text). Set `AGENTRELAY_PREVIEW_PROJECTS_ONLY=1` to restrict preview strictly to configured project directories.

---

## License & Trademarks

The core uses [MIT](LICENSE). The [Flutter desktop UI](desktop-ui/) is licensed under [AGPL-3.0](desktop-ui/LICENSE) and adapts DSH Go. See the [attribution record](desktop-ui/UPSTREAM-ATTRIBUTION.md), [UI notices](desktop-ui/THIRD_PARTY_NOTICES.md) and [project notices](THIRD_PARTY_NOTICES.md).

*Codex and ChatGPT are trademarks of OpenAI; Antigravity and Gemini are trademarks of Google; Claude is a trademark of Anthropic. This project is an independent open-source tool and is not affiliated with OpenAI, Google, or Anthropic.*
