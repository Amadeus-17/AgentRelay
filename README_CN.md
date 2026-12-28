<div align="center">

<img src="docs/assets/hero_banner.jpg" alt="AgentRelay 视觉头图" width="100%" />

# AgentRelay · 接力

**在安卓手机上接着用 Windows 上的 Codex、Antigravity 和 Claude。**

打开电脑上已有的会话，跟进运行进度、补充指令、处理审批。管家 V3 可以跨会话查进展，把需要你决定的事放在一起。电脑和手机通过局域网或 Tailscale 连接，无需租用公网服务器。

[![Release](https://img.shields.io/badge/Release-v0.7.8-6D5BD0?style=for-the-badge&logo=github)](https://github.com/QianLei31/AgentRelay/releases/tag/v0.7.8)
[![Platform](https://img.shields.io/badge/Windows%20%E2%86%94%20Android-LAN%20%2F%20Tailscale-2563EB?style=for-the-badge)](#系统架构与安全设计)
[![Agents](https://img.shields.io/badge/Codex%20%7C%20Antigravity%20%7C%20Claude-%E7%BB%9F%E4%B8%80%E6%8E%A5%E5%8A%9B-10B981?style=for-the-badge)](#多智能体能力矩阵)
[![License: MIT](https://img.shields.io/badge/License-MIT-F59E0B?style=for-the-badge)](LICENSE)

[**English**](README.md) · [**简体中文**](README_CN.md) · [**下载安卓和 Windows 0.7.8**](https://github.com/QianLei31/AgentRelay/releases/tag/v0.7.8) · [**Claude CLI 接入说明**](docs/CLAUDE-CLI.md)

</div>

## 0.7.8 有什么新变化

[安卓 APK](https://github.com/QianLei31/AgentRelay/releases/download/v0.7.8/AgentRelay-Android-0.7.8.apk) · [Windows x64 安装包](https://github.com/QianLei31/AgentRelay/releases/download/v0.7.8/AgentRelay-Windows-0.7.8-x64.exe) · [校验文件](https://github.com/QianLei31/AgentRelay/releases/tag/v0.7.8) · [验证记录](docs/validation/0.7.8.md)

建议手机和电脑一起更新。以下变化涵盖上次公开版 0.7.5 以来的更新。

| 想做什么 | 在手机上怎么用 |
| --- | --- |
| 查一个项目做到哪了 | 打开管家，打字、按住说话或附图提问。管家从相关会话查找依据，你可以点来源回到原对话。 |
| 避免问错线程 | 为常用项目指定主会话，管理这台设备的偏好。多个项目同名时，即使其中一个暂时离线，仍需要你选择。 |
| 盯住长任务 | 在工作雷达看“需要我”“进行中”和“已完成”。可为选定任务开启盯办。排队和接收回执不会算作完成。 |
| 带走一整段回答 | 点回复下方的复制按钮，一次复制整条回复。代码块仍能单独复制。 |
| 在电脑上继续聊 | 同一 Codex 对话收到新的普通输入后，旧选择题留在历史里，不再反复弹出。命令审批仍须明确处理。 |

**管家可选。** 进度总结等模型功能需要电脑上已登录的 DeepSeek Harness（DSH）和 WorkBuddy 插件。转达指令前请核对目标、文字和图片。可在电脑端[停用管家](gateway/docs/guide.zh-CN.md#agentrelay-管家)。

**关于中继**　同一局域网可以直连。异地使用 Tailscale 时，连接可能经过加密中继。详见[连接方式与数据去向](#系统架构与安全设计)。

## 移动端实机界面一览

<table>
  <tr>
    <td width="25%" align="center">
      <img src="docs/assets/01_mobile_workbench.png" alt="多智能体工作台与用量热力图" width="100%" />
      <br /><b>多智能体工作台</b><br /><sub>17 周 Token 热力图、Codex / Antigravity / Claude 状态与实时额度</sub>
    </td>
    <td width="25%" align="center">
      <img src="docs/assets/02_mobile_chat.png" alt="实时流式对话与持续模式" width="100%" />
      <br /><b>实时对话 &amp; ∞ 持续模式</b><br /><sub>折叠步骤、代码 Diff、Markdown/公式、运行中引导与随时停止</sub>
    </td>
    <td width="25%" align="center">
      <img src="docs/assets/03_mobile_approval.png" alt="移动端命令审批弹窗" width="100%" />
      <br /><b>一键命令审批</b><br /><sub>手机端直接审查 Shell 命令与权限请求，安全允许或拒绝</sub>
    </td>
    <td width="25%" align="center">
      <img src="docs/assets/04_mobile_pairing.png" alt="扫码加密配对引导页" width="100%" />
      <br /><b>扫码加密配对</b><br /><sub>一次性二维码 + 证书指纹锁定，支持 LAN 与 Tailscale 自动切换</sub>
    </td>
  </tr>
</table>

## 多智能体能力矩阵

| 核心能力 | OpenAI Codex 桌面版 | Google Antigravity 桌面版 | Anthropic Claude（桌面直连 & CLI） |
| :--- | :---: | :---: | :---: |
| **对话列表、统一历史与续聊** | ✓ | ✓ | ✓ *（桌面直连原会话 + WSL/Windows CLI 交接）* |
| **新建对话（选择本机项目）** | ✓ | ✓ | ✓ *（仅本机明确放行的项目）* |
| **运行中排队 / 引导 / 立即停止** | ✓ *（含 `∞` 持续模式）* | ✓ *（跟随桌面、后台队列、下一步引导与立即停止）* | ✓ *（桌面直连可引导/停止；CLI 停止且忙时安全锁定）* |
| **模型与推理档位切换** | ✓ | ✓ *（新建对话与下一条消息）* | ✓ *（新建或空闲时下一轮）* |
| **命令审批与交互式提问** | ✓ | ✓ *（含过期会话保护）* | ✓ *（允许/拒绝、单选/多选/自定义）* |
| **图片、Markdown 与原生 PDF 预览** | ✓ *（断点续传 PDF/图片 + 安全 Markdown）* | ✓ *（断点续传 PDF/图片 + 按网关能力发图）* | ✓ *（桌面直连发图、工具详情、Diff 与项目文件预览）* |
| **额度条与本机 Token 用量统计** | ✓ | ✓ | ✓ *（共享桌面 5h/每周订阅额度 + CLI 轮次用量）* |
| **后台任务追踪与通知** | ✓ | ✓ *（前后台运行状态分离）* | ✓ *（网关管理的会话）* |
| **RelayButler 口袋管家** | ✓ *（可选跨会话状态查询与语音转写）* | ✓ *（可选跨会话状态查询与语音转写）* | ✓ *（可选跨会话状态查询与语音转写）* |

## 系统架构与安全设计

```mermaid
flowchart LR
    Phone["安卓手机"] -->|"局域网 HTTPS/WSS · 4547"| GW["自己的 Windows 网关"]
    Phone -->|"异地 HTTPS/WSS · 4546"| TS["Tailscale 直连或加密中继"]
    TS --> GW
    GW -->|"按需调用"| AI["管家外部模型"]
    GW -->|"本机调试端口 :9229"| Codex["Codex Desktop Bridge"]
    GW -->|"官方 Sidecar / Hooks"| AG["Antigravity Sidecar Bridge"]
    GW -->|"桌面直连 / Windows 与 WSL 原生"| Claude["Claude Desktop & CLI"]
```

| 连接或功能 | 谁能接触什么数据 |
| --- | --- |
| 局域网 | 手机通过 HTTPS/WSS 连接自己的 Windows 网关（TCP 4547）。无需向路由器申请公网端口，也无需项目方代转聊天。 |
| 异地访问 | 手机通过 Tailscale 访问同一台电脑（TCP 4546）。[能直连时优先直连](https://tailscale.com/docs/reference/connection-types)，必要时可经中继。DERP 转发 [WireGuard 加密数据](https://tailscale.com/docs/reference/derp-servers)，仅凭转发无法解密正文。[协调服务](https://tailscale.com/docs/concepts/control-data-planes)会处理设备、地址等元数据。 |
| 配对和权限 | [本机管理页](windows/DeskDuoTray.cs)仅监听 `127.0.0.1:4545`。手机用[一次性配对码](gateway/src/server/desktop-pairing.ts)建立会话并[核对证书指纹](mobile/android/app/src/main/java/local/deskduo/app/PhoneRoutes.kt)。已配对手机能读取会话、下达指令和处理审批。请勿分享配对二维码，设备丢失后及时撤销。 |
| 管家和模型 | 网关在本机维护会话索引和设备记忆。语音在安卓端转写。使用模型时，提问、角色、近期上下文、相关记忆和对话片段可能发给模型服务。选中的图片交给外部视觉模型。各编程助手仍使用各自的模型服务。 |
| 电脑网页 | 默认没有允许访问的页面。托盘中添加的只读地址可供所有已配对手机查看。请只授权需要的路径，避免添加管理、调试或凭据页面。[授权范围](gateway/docs/guide.zh-CN.md#电脑网页预览) |

0.7.8 移除了上游遗留的 Cloudflare Tunnel 和 SSH 反向隧道管理脚本。升级不会修改你自行安装的代理、系统服务或 Tailscale 设置。

## 安装与配对

### 1. 环境准备
- **Windows 10/11 x64 和安卓手机**。同一局域网可以直接配对。异地访问时，请让电脑和手机加入同一个 [Tailscale 私有网络](https://tailscale.com/)，并允许手机访问电脑的 TCP 4546。
- **Codex 桌面版**（可选，Microsoft Store 版）：需开启仅限本机的调试端口（或直接使用 AgentRelay 托盘菜单中的 **「重启 Codex 并接入」**）：
  ```powershell
  $pkg = Get-AppxPackage -Name "OpenAI.Codex"
  & (Join-Path $pkg.InstallLocation "app\ChatGPT.exe") --remote-debugging-port=9229 --remote-debugging-address=127.0.0.1
  ```
- **Antigravity 桌面版**（可选）：在 Windows 托盘开启 **「让手机控制 Antigravity」**，自动写入用户级 Hook 与官方 Sidecar 配置，关闭时自动撤销还原。
- **Claude Desktop / Claude Code CLI**（可选）：支持 Claude 桌面直连与 Windows 原生 / WSL CLI 模式（安装包已内置 Linux Node 运行时，沿用用户原有 CLI 登录态），详见 [Claude 接入说明](docs/CLAUDE-CLI.md)。

### 2. 下载安装
1. 前往 [**GitHub Releases (v0.7.8)**](https://github.com/QianLei31/AgentRelay/releases/tag/v0.7.8) 下载：
   - Windows 网关与托盘安装包：`AgentRelay-Windows-0.7.8-x64.exe`
   - Android 手机客户端：`AgentRelay-Android-0.7.8.apk`
2. 在电脑安装并启动后，浏览器打开 `http://127.0.0.1:4545/deskduo`，首次设置管理密码并点击生成配对二维码。
3. 手机打开 **AgentRelay**，点击 **「扫码配对」**。手机会记住可用的连接地址。切换网络后可能需要短暂重连。

> **局域网排障提示**：若同 Wi-Fi 下手机连不上电脑，请检查路由器是否开启访客/AP 隔离，并在 Windows 防火墙「专用网络」中为本地子网放行 **TCP 4547**。

**核对下载文件**　从同一版 Release 下载对应的 `.sha256` 文件。在下载目录运行下面的命令，把显示的 SHA-256 与校验文件的首列比对。

```powershell
Get-FileHash -Algorithm SHA256 .\AgentRelay-Android-0.7.8.apk
Get-FileHash -Algorithm SHA256 .\AgentRelay-Windows-0.7.8-x64.exe
```

[历次更新及验证](docs/validation/) · [全部版本](https://github.com/QianLei31/AgentRelay/releases)

## 从源码构建

### 构建依赖
- **Node.js 24** 与 `npm`
- **Android 端**：JDK 21 + Android SDK（`compileSdk 35`，Build-Tools ≥ 34.0.0），详细版本见 [`mobile/VERSIONS.md`](mobile/VERSIONS.md)
- **Windows 安装包**：NSIS（`makensis.exe`）

### 1. 启动 Windows 网关（开发模式）

```powershell
git clone https://github.com/QianLei31/AgentRelay.git
cd AgentRelay

cd gateway
npm ci
npm run build
cd ..
.\Start-DeskDuo.cmd    # 本机 :4545 · Tailscale :4546 · 局域网 HTTPS :4547
```

打包带托盘、开机自启与校验自动更新器的 Windows 安装程序：

```powershell
.\windows\Build-Installer.ps1 `
  -Makensis "C:\Program Files (x86)\NSIS\makensis.exe" `
  -NodeRuntime "<解压后的 Node 24 Windows 目录>" `
  -WslNodeRuntime "<解压后的 Node 24 Linux x64 目录>"
```

### 2. 编译与签名安卓 APK

```powershell
# 仅首次全新编译：生成你自己的签名密钥（后续覆盖安装须沿用同一把密钥）
keytool -genkeypair `
  -keystore "$env:LOCALAPPDATA\DeskDuo\AndroidSigning\DeskDuo.jks" `
  -alias deskduo -keyalg RSA -keysize 4096 -validity 10000

$env:JAVA_HOME = "<JDK 21 目录>"
$env:ANDROID_HOME = "<Android SDK 目录>"
cd mobile
npm ci
.\Build-Release.ps1    # 输出 dist\AgentRelay-Android-<版本>.apk
```

---

## 目录结构

```text
AgentRelay/
├── gateway/               # HTTPS/WSS 网关、Codex/Antigravity/Claude 桥接与本机管理页
├── mobile/                # Capacitor + React 19 安卓客户端与原生 Kotlin 网络/Keystore 引擎
├── windows/               # Windows 托盘程序、NSIS 安装包、自动更新器与 Codex 启动辅助
├── tools/
│   ├── antigravity/       # Antigravity Sidecar 与用户级 Hook 桥接
│   └── claude/            # Claude Code CLI 本机与 WSL 配置工具
├── docs/                  # 架构文档、Claude 接入指南、品牌图标、安全核验报告与展示图集
└── Start-DeskDuo.cmd      # 开发模式一键启动脚本
```

---

## 风险与限制说明

- **Antigravity 部分接口为未公开实现**：切换已有对话模型、审批、回答提问与立即停止由官方 Sidecar 授权进程调用内部 Connect RPC 实现，Antigravity 后续版本升级可能导致失效；不可用时将安全回退为「在电脑上处理」。
- **Codex 本机调试端口**：仅绑定 `127.0.0.1:9229`，但本机任意进程均可连接回环端口，请勿在不信任的多用户主机环境开启。
- **平台支持范围**：当前提供 Windows 10/11 与 Android 成品安装包，暂不提供 iOS / macOS 安装包。
- **文件预览范围**：手机端文件预览默认可读取 Windows 固定磁盘普通文件（已拦截凭据与网关私有目录，HTML 按纯文本展示）；如需严格限制为仅预览配置的项目目录，设置环境变量 `AGENTRELAY_PREVIEW_PROJECTS_ONLY=1`。

---

## 开源许可与商标声明

本项目基于 [**MIT License**](LICENSE) 开源；第三方开源组件及许可声明详见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。

*Codex、ChatGPT 为 OpenAI 商标；Antigravity、Gemini 为 Google 商标；Claude 为 Anthropic 商标。本项目为独立开源工具，与 OpenAI、Google、Anthropic 均无关联。*
