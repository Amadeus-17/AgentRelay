<div align="center">

<img src="docs/assets/hero_banner.jpg" alt="AgentRelay 视觉头图" width="100%" />

# AgentRelay · 接力

**把电脑端的 AI 编程智能体装进口袋——移动端多智能体指挥中心**

*在安卓手机上无缝接力控制电脑里的 **Codex 桌面版**、**Antigravity 桌面版** 与 **Claude Desktop / Claude Code CLI**——实时流式看进度、运行中随时引导、`∞` 持续模式、一键审批命令、原生 PDF 与安全 Markdown 预览、可选 RelayButler 管家、本机 Token 热力图，全程局域网 / Tailscale 点对点 HTTPS 加密直连。*

[![Release](https://img.shields.io/badge/Release-v0.7.5-6D5BD0?style=for-the-badge&logo=github)](https://github.com/QianLei31/AgentRelay/releases/tag/v0.7.5)
[![Platform](https://img.shields.io/badge/Windows%20%E2%86%94%20Android-%E7%82%B9%E5%AF%B9%E7%82%B9%E5%8A%A0%E5%AF%86-2563EB?style=for-the-badge)](#系统架构与安全设计)
[![Agents](https://img.shields.io/badge/Codex%20%7C%20Antigravity%20%7C%20Claude-%E7%BB%9F%E4%B8%80%E6%8E%A5%E5%8A%9B-10B981?style=for-the-badge)](#多智能体能力矩阵)
[![License: MIT](https://img.shields.io/badge/License-MIT-F59E0B?style=for-the-badge)](LICENSE)

[**English**](README.md) · [**简体中文**](README_CN.md) · [**下载安卓和 Windows 0.7.5**](https://github.com/QianLei31/AgentRelay/releases/tag/v0.7.5) · [**Claude CLI 接入说明**](docs/CLAUDE-CLI.md)

</div>

---

## 为什么做 AgentRelay？

长周期的 AI 编程任务动辄需要跑构建、跑回归、改模块、等终端审批。当你离开工位去开会、通勤或休息时，电脑上的智能体往往卡在一条命令审批，或者跑完了一轮却没人下达下一步指令。

**AgentRelay · 接力** 将你的安卓手机变成 **零云端中转、端到端加密的口袋工作台**，把 Windows 电脑上运行的三大主流编程智能体统一收拢到指尖：

- **零第三方云端中转** — 同 Wi-Fi 下优先直连局域网 HTTPS（`TCP 4547`），出门自动切换私有 [Tailscale](https://tailscale.com/) HTTPS/WSS（`TCP 4546`）；一次性二维码配对、**SHA-256 证书指纹强校验**，手机凭据安全存入 **Android Keystore**。
- **一个工作台，统管三大智能体** — 同时接管 **OpenAI Codex 桌面版**、**Google Antigravity 桌面版** 和 **Anthropic Claude Desktop / Claude Code CLI**（支持桌面直连与 Windows 原生 / WSL CLI），在全新液态玻璃工作台中一屏掌握在线状态、剩余额度条、17 周本机 Token 用量热力图与可选 **RelayButler** 口袋管家。
- **不回工位也能推进任务** — 手机端随时审批 Shell 命令与文件写入、回答单选/多选/自定义提问、运行中插话引导、开启 **Codex `∞` 持续模式**、发图提问、断点续传查看图片 / Markdown / 原生 PDF 文档，并支持后台前台服务保活与任务完成提醒。

---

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
      <br /><b>10 秒扫码加密配对</b><br /><sub>一次性二维码 + 证书指纹锁定，支持 LAN 与 Tailscale 自动切换</sub>
    </td>
  </tr>
</table>

---

## 安卓与 Windows 0.7.5

请先更新 Windows 网关，再覆盖安装安卓客户端。

- **电脑网页预览** 支持直接点击历史回复中的本机链接。通过 Windows 托盘的「手机网页预览」添加可信的只读页面。[配置和限制](gateway/docs/guide.zh-CN.md#电脑网页预览)。
- **管家 V2** 支持忙时一键打开、会话列表追问、跨线程拟稿和发送回执。离线待发恢复后会再次核对目标，确认结果丢失时请先查看原会话。
- **Codex 响应速度** 在「模型与推理」中可选择跟随桌面、标准或快速。快速模式需要模型支持，会消耗更多额度。仅对手机新启动的轮次有效。
- **可选的外部模型** 处理用户提问、选中的图片和相关对话片段。发送前请检查图片和输入内容。

[0.7.5 验证说明](docs/validation/0.7.5.md)

### 0.7.3 更新记录

- **Codex 消息立即显示。** 在已有对话中点发送，手机先显示消息气泡。电脑确认后标明「已排队」或「电脑已接收」，正式记录回来后合并。回执丢失时会提醒你先核对原对话，避免重复发送。
- **后台连接诊断。** 本版包含 0.7.2 的改进，能检查空闲连接，并在系统暂停后台任务时显示检查延迟。

[安卓 0.7.3 验证记录](docs/validation/0.7.3.md) · [0.7.2 连接检查](docs/validation/0.7.2.md)

## 历史版本（v0.6.65 – v0.7.1）

- **v0.7.1 / v0.7.0 — 旗舰液态玻璃界面、可靠媒体续传与 Antigravity 前后台精准分离**：
  - **移动端旗舰 UI 焕新**：分离式顶栏、单行胶囊输入框、7 色主题色盘以及带呼吸光效的运行中任务卡片。
  - **Android 15/16 全面屏软键盘（`ImeInsets`）适配**：修复 Edge-to-Edge 模式下键盘弹出时的顶起与遮挡问题。
  - **安全 Markdown 预览与媒体断点续传**：隔离 NUL 字符的安全 Markdown 渲染与清晰错误分类；PDF 与图片支持 `HTTP Range 206` 断点续传、分阶段传输诊断与卡滞看门狗。
  - **Antigravity 前后台会话精准区分**：基于 `activityVersion` 同步前后台状态，兼容旧版网关，并新增过期会话的停止/审批保护。
- **v0.6.83 – v0.6.86 — RelayButler 口袋管家与原生 PDF 阅读器**：
  - **可选 RelayButler 口袋管家**：复用原有配对与电脑网关，支持跨会话查询任务进度、离线语音转写、确认后转达指令及多款管家皮肤。
  - **安卓原生 PDF 预览**：可在 Codex 与 Antigravity 对话中直接打开电脑上的 PDF，支持缩放、跳页与 `#page=N` 定位。
- **v0.6.65 – v0.6.82 — Claude 桌面直连、统一分页历史与稳健重连**：
  - **Claude 桌面直连与 WSL CLI 模式切换**：支持在桌面直连与 WSL/Windows CLI 间无缝切换，共享 5 小时与每周订阅额度统计，支持运行中引导、命令审批与选择题回答。
  - **多智能体统一历史与编排体验**：统一多智能体历史分页加载、Antigravity 跟随桌面/编排模式与后台发送队列，以及跨局域网 / Tailscale 网络切换的稳健自动重连。

---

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

---

## 系统架构与安全设计

```mermaid
flowchart LR
    Phone["Android 客户端<br/>(Capacitor + React 19)<br/>Android Keystore + SHA-256 指纹锁定"]
    -->|"局域网 HTTPS :4547<br/>或 Tailscale HTTPS/WSS :4546"| GW["Windows 网关与托盘<br/>(Node.js 24 · 管理页仅 127.0.0.1:4545)"]

    GW -->|"本机调试端口 :9229"| Codex["Codex Desktop Bridge"]
    GW -->|"官方 Sidecar / Hooks"| AG["Antigravity Sidecar Bridge"]
    GW -->|"桌面直连 / Windows 与 WSL 原生"| Claude["Claude Desktop & CLI"]
```

- **严格入口隔离**：局域网（`TCP 4547`）与 Tailscale（`TCP 4546`）端口**仅**开放手机认证接口；配对二维码生成与设备管理页严格绑定在电脑本机 `127.0.0.1:4545`，并受本机管理密码保护。
- **TLS 证书指纹锁定**：首次运行自动签发本机证书，通过 10 分钟有效的一次性二维码完成配对并钉死 SHA-256 指纹。后续自动发现新局域网 IP 仅更新已认证设备的路由，无法替换扫码指纹。
- **纯本地用量统计**：17 周 Token 用量热力图与汇总指标仅读取电脑本地对话记录计算汇总，绝不额外调用大模型，也不上传任何隐私数据。
- **完整安全核验记录**：各版本验证报告与安全核验记录详见 [`docs/validation/`](docs/validation/) 目录。

---

## 60 秒快速上手（开箱即用安装包）

### 1. 环境准备
- **Windows 10/11** 电脑 + **安卓手机**；同局域网可直连，跨外网只需两台设备登录同一个 [Tailscale](https://tailscale.com/) 账号。
- **Codex 桌面版**（可选，Microsoft Store 版）：需开启仅限本机的调试端口（或直接使用 AgentRelay 托盘菜单中的 **「重启 Codex 并接入」**）：
  ```powershell
  $pkg = Get-AppxPackage -Name "OpenAI.Codex"
  & (Join-Path $pkg.InstallLocation "app\ChatGPT.exe") --remote-debugging-port=9229 --remote-debugging-address=127.0.0.1
  ```
- **Antigravity 桌面版**（可选）：在 Windows 托盘开启 **「让手机控制 Antigravity」**，自动写入用户级 Hook 与官方 Sidecar 配置，关闭时自动撤销还原。
- **Claude Desktop / Claude Code CLI**（可选）：支持 Claude 桌面直连与 Windows 原生 / WSL CLI 模式（安装包已内置 Linux Node 运行时，沿用用户原有 CLI 登录态），详见 [Claude 接入说明](docs/CLAUDE-CLI.md)。

### 2. 安装与配对
1. 前往 [**GitHub Releases (v0.7.5)**](https://github.com/QianLei31/AgentRelay/releases/tag/v0.7.5) 下载：
   - Windows 网关与托盘安装包：`AgentRelay-Windows-0.7.5-x64.exe`
   - Android 手机客户端：`AgentRelay-Android-0.7.5.apk`
2. 在电脑安装并启动后，浏览器打开 `http://127.0.0.1:4545/deskduo`，首次设置管理密码并点击生成配对二维码。
3. 手机打开 **AgentRelay** → 点击 **「扫码配对」** → 配对完成！应用会自动记住局域网与 Tailscale 双路由并在切换网络时无缝重连。

> **局域网排障提示**：若同 Wi-Fi 下手机连不上电脑，请检查路由器是否开启访客/AP 隔离，并在 Windows 防火墙「专用网络」中为本地子网放行 **TCP 4547**。

---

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
