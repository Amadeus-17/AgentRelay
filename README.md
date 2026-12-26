# AgentRelay · 接力

在安卓手机上接着用电脑里的 **Codex 桌面版** 和 **Antigravity 桌面版**：看对话、发消息、任务运行中插话、处理审批、看额度和用量。电脑上的智能体照常运行，手机只是另一个入口。

> English summary: AgentRelay lets an Android phone continue conversations that run in Codex Desktop and the Antigravity desktop app on a Windows PC, over Tailscale. It has a Windows gateway (tray app + Node server) and a Capacitor Android app. Status: personal project, Windows + Android only, no prebuilt releases yet. See "Risks" before use.

## 能做什么

| 功能 | Codex | Antigravity |
|---|---|---|
| 对话列表、历史、继续原对话 | ✓ | ✓ |
| 新建对话（选项目） | ✓ | ✓ |
| 运行中排队 / 引导 / 停止 | ✓ | ✓（引导在下一步生效） |
| 选择模型 | ✓ | ✓（新建对话和下一条消息） |
| 审批、回答提问 | ✓ | ✓ |
| 发送图片、查看历史图片和文件 | ✓ | 仅查看 |
| 额度、本机 Token 用量统计 | ✓ | ✓ |
| 后台任务通知 | ✓ | — |

## 工作方式

```
安卓 App ──Tailscale──▶ Windows 网关（托盘 + Node，端口 4545 本机 / 4546 仅 Tailscale）
                          ├─ Codex：通过 Codex 桌面版的本机调试端口，转发它自己的 App Server 请求
                          └─ Antigravity：官方 Sidecar + Hooks，由 Antigravity 授权的扩展进程执行操作
```

- 手机只通过 Tailscale 连接；网关不对公网开放。
- 配对用一次性二维码，手机凭据存在安卓 Keystore。
- 用量统计只读取电脑本地的对话记录，只把汇总数字发给手机，不调用模型。

## 前置条件

- Windows 10/11，已安装 [Tailscale](https://tailscale.com/)，手机也登录同一个 tailnet。
- Codex 桌面版（Microsoft Store 版）。它必须带本机调试端口启动：
  ```powershell
  $pkg = Get-AppxPackage -Name "OpenAI.Codex"
  & (Join-Path $pkg.InstallLocation "app\ChatGPT.exe") --remote-debugging-port=9229 --remote-debugging-address=127.0.0.1
  ```
  网关会自动发现端口。托盘也提供「重启 Codex 并接入」。如果你用账号切换工具重启 Codex，要确认它启动时带上了这两个参数。
- 可选：Antigravity 桌面版 2.37。在托盘中打开「让手机控制 Antigravity」，会写入用户级 Hook 和官方 Sidecar 配置，关闭时会撤销。
- 构建工具：Node.js 24 与 npm；Android 端需要 JDK 21、Android SDK（compileSdk 35）；Windows 安装包需要 NSIS。具体版本见 [mobile/VERSIONS.md](mobile/VERSIONS.md)。

## 构建与运行

### 1. Windows 网关

开发时直接运行：

```powershell
cd gateway
npm ci
npm run build
cd ..
.\Start-DeskDuo.cmd      # 本机 127.0.0.1:4545，Tailscale 地址 :4546
```

打开 `http://127.0.0.1:4545/deskduo`，首次运行在本机设置管理密码，再生成配对二维码。

打包成带托盘和自动启动的安装程序：

```powershell
.\windows\Build-Installer.ps1 -Makensis "C:\Program Files (x86)\NSIS\makensis.exe" -NodeRuntime "<解压后的 Node 24 Windows 目录>"
```

托盘的自动更新会监视一个文件夹，在里面查找 `AgentRelay-Windows-<版本>-x64.exe` 和对应的 `.exe.sha256`。默认文件夹是 `%LOCALAPPDATA%\AgentRelay\Updates`。可以用注册表 `HKCU\Software\AgentRelay` 下的 `UpdateDirectory`，或环境变量 `AGENTRELAY_UPDATE_DIR` 改成别的文件夹。

### 2. 安卓 App

用你自己的签名密钥构建：

```powershell
# 一次性：创建签名密钥（别名必须是 deskduo）
keytool -genkeypair -keystore "$env:LOCALAPPDATA\DeskDuo\AndroidSigning\DeskDuo.jks" -alias deskduo -keyalg RSA -keysize 4096 -validity 10000
Set-Content "$env:LOCALAPPDATA\DeskDuo\AndroidSigning\key-password.txt" "<密钥密码>"

$env:JAVA_HOME = "<JDK 21>"; $env:ANDROID_HOME = "<Android SDK>"
cd mobile
npm ci
.\Build-Release.ps1      # 输出 dist\AgentRelay-Android-<版本>.apk
```

用 `adb install -r` 安装，或者把 APK 传到手机上安装。之后的更新要用同一把密钥签名，否则无法覆盖安装。

### 3. 配对

电脑和手机都连上 Tailscale。在电脑管理页生成二维码，在手机 App 里点「扫码配对」。二维码 10 分钟内有效。

## 风险与限制

- **Antigravity 部分使用未公开的接口。** 切换已有对话的模型、审批、回答提问、立即停止，都是由 Antigravity 授权给官方 Sidecar 的进程调用它内部的 Connect RPC 实现的。部分实现参考了 Multigravity。这些接口没有文档，Antigravity 升级后可能失效，也可能不符合服务条款。功能不可用时，会回退为「在电脑上处理」。
- **Codex 部分依赖桌面版的调试端口。** 端口只绑定 `127.0.0.1`，但本机任何程序都能连上这个端口。不信任本机环境时不要开启。
- **只支持 Windows 电脑和安卓手机**，没有 iOS 版和 macOS 版。网关上游 Codex Remote 本身支持 macOS，但本项目新增的部分只在 Windows 上验证过。
- 这是个人项目，没有提供预编译版本，需要自己构建和签名。

## 目录

| 目录 | 内容 |
|---|---|
| `gateway/` | 网关（基于 Codex Remote 修改，上游说明见 `gateway/UPSTREAM.md`） |
| `mobile/` | 安卓 App（Capacitor + React） |
| `windows/` | 托盘、安装程序、自动更新、Codex 启动辅助 |
| `tools/antigravity/` | Antigravity Sidecar / Hook 桥接 |
| `docs/brand/` | 图标 |
| `Antigravity接口约定.md` | 网关与手机之间的 Antigravity 接口约定 |

## 许可

MIT，见 [LICENSE](LICENSE)。第三方组件及其许可见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。Codex、ChatGPT 是 OpenAI 的商标，Antigravity、Gemini 是 Google 的商标；本项目与 OpenAI、Google 都没有关联。
