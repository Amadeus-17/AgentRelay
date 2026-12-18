# AgentRelay 0.6.38 Windows 移植与构建验收

## 基线与移植范围

本次基线为用户提供的 `AgentRelay-source-2026-12-04.zip`，Android 原版本为 0.6.37。将此前实现的 Claude CLI 功能增量移植到这份源码，并将本次 Windows 安装器版本设为 0.6.38。

Windows 唯一发生两侧重叠的源码为 `DeskDuoTray.cs`。三方合并保留了新版新增的局域网 HTTPS 状态项、`health.phoneLanReady` 解析及每次刷新显示，再加入 Claude 菜单和完整托盘模块接线。其他 Antigravity 桥接脚本沿用这次用户提供的版本，没有被旧版文件覆盖。

## 本批功能

- Windows 托盘提供 Claude CLI 启用开关、程序路径、允许的项目、可选配置目录，以及 `default`、`acceptEdits`、`plan` 权限选择。
- 初次默认为关闭；配置写入实际网关数据目录的 `claude/config.json`，保留未知字段，原子写入，检测并拒绝覆盖另一编辑者的修改。
- 接受原生 `claude.exe` 或官方 npm 安装的绝对 `cli.js`；不接受 `.cmd`、`.bat`、相对程序路径或混入命令参数。自动查找跳过相对 PATH 项。
- 用户点击登录时直接启动官方 CLI 的固定 `auth login` 参数，不处理 OAuth 凭据，不修改全局环境。
- 统一 Windows 打包包含 Codex 恢复、Antigravity、Claude 与既有自动更新模块；旧 `tools/antigravity/windows-package.ps1` 转交统一构建入口。
- 卸载保留网关用户数据与 Claude 自身配置/历史。

## 已执行验证

| 验证 | 结果 |
| --- | --- |
| `node --test tools/claude/configure.test.mjs windows/tests/codex-desktop-tasks.test.mjs` | 5 项通过：Claude 配置 4 项，原 Codex 任务 1 项 |
| Mono 6.12 编译完整六个托盘源码模块 | 通过；仅原有 `errors` 局部变量未使用警告 |
| 编译并运行 `windows/tests/claude-config.test.cs` | 通过：安全默认值、JSON 读写、原子保存、并发冲突、路径/模式检查、固定登录参数、损坏配置保护 |
| 最新局域网状态修复三方差异复核 | 所有新增字段、解析和显示逻辑保留 |
| NSIS 3.11 生成实际 Windows 安装器 | 成功，按最新锁文件重新安装 176 个生产依赖 |
| 安装载荷复核 | 3,156 个文件；Phone LAN、node-forge、Claude、最新 Antigravity 脚本与本次网关构建一致 |

## 本次成品

- 文件：`AgentRelay-Windows-0.6.38-x64.exe`。
- 大小：35,031,758 字节。
- SHA-256：`ab80bca1621b7330ab82ffe2e3a213744204177bd447148a49834b26cb523946`。
- 旁边的 `.exe.sha256` 与 `.manifest.json` 保存校验信息；网关版本与安装器均为 0.6.38。
- 复核了清单中的网关入口、局域网 HTTPS 模块、Claude 会话/预览模块、Windows Job 脚本、本机配置助手和最新 Antigravity 桥接脚本。未包含用户私钥或网关数据目录。

## 构建与验收边界

本环境为 Linux。Windows 安装器使用 Mono 与 NSIS 交叉编译，运行时采用官方 Windows x64 Node 24.14.0。打包时重新从本次网关构建复制程序资源，按本次锁文件安装生产依赖，并检查 Windows PTY 预编译文件的 PE/x64 架构。

最终安装器及旁边的 `.exe.sha256`、`.manifest.json` 记录实际校验值、载荷哈希、源码哈希及构建边界。清单的 `nativeWindowsRuntimeTested` 和 `authenticodeSigned` 均为 `false`。

交叉编译和配置回归不等于 Windows 实机托盘、安装升级、PowerShell Job Object、官方账号登录和模型执行验收。尚未使用代码签名密钥。

Windows 本机可运行 `windows/tests/check-tray.ps1` 复核 .NET Framework 编译和配置回归，再检查沿用原配对数据升级、局域网 HTTPS 状态、三个 Provider、Claude 审批拒绝/允许、断线不重发，以及停止和关闭网关后的进程回收。
