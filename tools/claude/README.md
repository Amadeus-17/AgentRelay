# Claude CLI 与 WSL 桌面会话接入

AgentRelay 支持两种运行环境：Windows 本机 Claude Code CLI，以及 WSL 内的 Claude Code CLI。WSL 模式用于接续运行在同一 WSL 发行版、同一 Linux 用户下的 Claude Desktop 本地会话。Windows 网关继续承担手机配对与鉴权，Claude 的历史读取、文件访问和任务执行在 Linux 中完成。

## 0.6.72 手动选择连接方式

同时更新手机和网关，并使用运行 Claude Desktop 的那一套 WSL 发行版和账号。进入 Claude 原有对话，点击顶部两个按钮之一。每条会话分别记住选择，不会因暂时断开自动改用另一种方式。

- **桌面直连** 保持 Claude Desktop 的 Code 页原会话打开。手机沿用桌面当前模型，通过桌面的跨会话收件接口提交文字。图片在 WSL 的 AgentRelay 私有状态目录保存副本，再由 Claude 按当前权限读取。Claude Desktop 会自动附加跨会话来源提示，该提示不能替用户批准工具。
- **WSL CLI** 由 AgentRelay 启动独立的 Claude Code 进程。适用于新建任务、使用 CLI 模型选项或接续已释放的会话。如果桌面进程仍持有这条会话，先在桌面释放它，随后在手机确认交接。同一条会话只能有一个写入进程。

### 在桌面直连中启用控制

默认直连只读写消息，不改项目配置。如需控制，打开「会话与交接」并选择「开启审批与停止」。它会为当前项目创建临时 `.claude/settings.local.json`，将 Bash 请求改为逐次询问。已经有该文件时会保留原配置，不开启这项控制。不会改写用户级 Claude 设置。需要同一 WSL 用户可执行 `/usr/bin/python3`。

启用后要等一次新输入验证钩子。如果一直显示加载中，重新打开这条桌面会话后发送一条普通消息。手机核对原生收件和实际工具调用。没有验证通过的请求请在桌面处理。手机超时不会自动同意。停止仅针对这一轮，已经发生的副作用不会撤销。关闭控制或正常退出网关时清理本次生成且未被手动改过的设置文件。

## WSL CLI 的交接流程

1. 在 Windows 托盘打开「Claude CLI → 设置 Claude CLI 与允许的项目」，选择「WSL 内 Claude Desktop / CLI」。
2. 填写运行 Desktop 的 **WSL 发行版名称和 Linux 用户名**。这两个字段必须明确填写。可以在 Windows 终端用 `wsl --list --verbose` 确认发行版；Linux 用户名以启动 Desktop 的实际用户为准。
3. 项目列表可留空，自动发现 `~/.claude/projects` 中会话使用的目录。只想开放指定项目时，填写会话实际使用的 Linux 项目目录或 worktree，例如 `/home/me/projects/demo`。
4. Claude 程序路径可留空，`~/.local/bin/claude` 必须解析到同一个用户的 `~/.local/libexec/claude-monocloud-netns`。WSL 只使用该用户的 `~/.claude`，不支持自定义配置目录。代理填写 `http://127.0.0.1:7890`，与隔离包装一致。安装包内包含 Linux Node，Node 路径可留空。源码运行若没有随包运行时，默认 `/usr/bin/node`，要求 Node 22.19 或更新。
5. 启用并保存，再点击「检查已保存的 WSL 环境」。检查会运行隔离包装的 `--network-check`，不调用模型。代理不可用、包装缺失或 `~/.local/bin/claude` 被更新成指向原始二进制时，发消息和登录都拒绝启动 Claude。
6. 在桌面版释放要接续的会话，确保原桌面进程不再持有该会话。仅等待当前一轮回答结束，不等于已经交出会话。手机打开 Claude 列表中的原会话，核对项目和 Session ID，在交接确认后发送。AgentRelay 用原 Session ID 续聊。
7. 回到桌面版前，在手机点「交还桌面版」。如果任务还在运行，先停止并等待停止完成。收到交还成功后，重新打开 Desktop 的同一会话，读取已落盘的新消息。

一个会话同时只能由一个写入端控制。AgentRelay 不会操纵 Desktop 私有数据库，也不会假定桌面版会在打开状态实时刷新 CLI 的消息。交接保留同一条会话的持久历史和项目文件；正在执行的进程、尚未处理的工具审批不是通过历史文件迁移的。

手机断线不会重发已经发出的消息。收不到执行确认时，应先核对原会话或操作回执，避免产生重复消息。结束任务只作用于 AgentRelay 持有的 Claude 进程，不会执行 `wsl --shutdown` 或终止整个发行版。

### 登录

AgentRelay 先核对指定发行版的隔离包装和代理，再通过包装运行 `claude auth login`。已有登录可直接沿用。检查失败时，登录窗口保留错误信息。

路径检查、WSL 启动参数、账号登录和 Claude 用户消息使用各自的调用通道。环境检查脚本不会被拼进 `text`，也不会产生一条包含 `printf`、检查命令或配置参数的 Claude 对话。

### 常见问题

| 情况 | 检查方式 |
| --- | --- |
| 找不到原桌面会话 | 核对发行版、Linux 用户、Claude 配置目录，以及会话的实际 cwd / worktree 是否列入允许项目；不要只填写其父目录。 |
| 报 Node 缺失或启动失败 | 安装版检查 WSL 是否能访问 Windows 安装目录；或者在设置中填写已有 Linux Node 的绝对路径。Linux Node 不能指向 Windows `node.exe`。 |
| 报 CLI 缺失 | 在同一 Linux 用户下确认原生 `claude` 路径，并填入设置；不能填命令参数、`claude.exe` 或 shell 包装命令。 |
| 桌面版未看到手机消息 | 先确认手机已收到发送结果并成功交还会话，然后重开 Desktop 中的同一 Session ID。 |
| WSL 关闭、电脑休眠 | 该环境不可继续运行任务；重新连接后先核对原会话，未知结果不会自动重发。 |

## Windows 本机模式

选择「Windows 本机 Claude CLI」，设置官方 CLI 和允许手机使用的本机项目目录，勾选启用后保存。旧配置没有 `runtime` 字段时继续按 Windows 本机模式处理。默认关闭，默认权限是 `default`。

支持 native `claude.exe`；旧 npm 安装可选择官方包里的绝对 `cli.js`，由 AgentRelay 自带的 Windows Node 运行。不能填 `.cmd`、`.bat` 或包含参数的命令字符串。留空时在用户 `.local/bin`、绝对 PATH 项、新版 npm 包的 `%APPDATA%/npm/node_modules/@anthropic-ai/claude-code/bin/claude.exe` 和旧版 `cli.js` 查找。

切换运行环境后，需要相应更换 CLI、Claude 配置目录和项目路径。Windows 路径不会自动转换成另一套 WSL 会话环境。

## 配置与权限

配置位于实际网关数据目录的 `claude/config.json`。安装版默认是 `%LOCALAPPDATA%\DeskDuo\GatewayData`，以安装时选择的数据目录为准。设置不改变管理密码、配对设备或已有 Claude 会话文件。修改运行环境、程序或配置目录、移除正在使用的项目，会停止相应的网关任务；保存前应让任务完成或停止。

WSL 配置示例中的路径和用户名均为占位示例：

```json
{
  "enabled": true,
  "runtime": "wsl",
  "wsl": {
    "distribution": "Ubuntu-24.04",
    "user": "me"
  },
  "executable": "/home/me/.local/bin/claude",
  "claudeHome": "/home/me/.claude",
  "defaultPermissionMode": "default",
  "projects": [
    { "id": "demo", "name": "Demo", "cwd": "/home/me/projects/demo" }
  ]
}
```

配置只能从电脑端修改，手机不能任意选择发行版、Linux 用户或可执行程序。`default` 遵循 CLI 的工具权限；`acceptEdits` 自动允许编辑；`plan` 使用计划模式。均不启用 `bypassPermissions`。工具授权和问题回答仍由手机确认。

AgentRelay 的项目文件预览会在 Linux 内解析真实路径并检查允许范围，保持 Linux 路径大小写语义。配置中的相对路径、`~`、`.` / `..` 路径段、Windows 可执行文件和无效的发行版或用户值会被拒绝。

## 从源码启动时配置

先编译 gateway，再给出实际使用的绝对数据目录：

```powershell
node .\tools\claude\configure.mjs --data-dir "C:\AgentRelay\gateway\data" --runtime wsl --wsl-distribution "Ubuntu-24.04" --wsl-user "me" --project "/home/me/projects/demo" --executable "/home/me/.local/bin/claude" --enable
node .\tools\claude\check-wsl.mjs --data-dir "C:\AgentRelay\gateway\data"
```

如果 Linux Node 不在默认位置，可加 `--wsl-node "/home/me/.nvm/versions/node/v24.x.x/bin/node"`，将例子替换为实际路径。若正在从旧的 Windows 本机配置切换，使用 `--clear-projects` 清空旧的项目允许列表，再添加 Linux 路径；这个选项不会删除项目文件或会话历史。

Windows 本机配置示例：

```powershell
node .\tools\claude\configure.mjs --data-dir "C:\AgentRelay\gateway\data" --runtime native --project "C:\Work\MyProject" --executable "$env:USERPROFILE\.local\bin\claude.exe" --enable
```

再次指定 `--project` 会追加目录，重复目录不新增。仅传 `--data-dir` 输出配置摘要；WSL 摘要明确标记尚未检查实际环境。`--disable` 关闭接入。文件写入保留未知设置，并在检测到另一处修改时拒绝覆盖。

## 构建与验证

统一 Windows 打包入口包含 Codex 恢复、Antigravity、Claude 配置、WSL 检查脚本及原有自动更新模块：

```powershell
.\windows\Build-Installer.ps1 -Makensis "C:\Program Files (x86)\NSIS\makensis.exe" -NodeRuntime "C:\BuildTools\node-win-x64" -WslNodeRuntime "C:\BuildTools\node-linux-x64"
```

`-WslNodeRuntime` 指向官方 Linux x64 Node 分发包解压目录，其中应有 `bin/node` 和 `LICENSE`。省略此选项生成的安装包要求用户提供已有 Linux Node；本次完整交付包包含该运行时。运行时版本以交付报告为准。打包不包含 Claude CLI 本体和用户登录数据。旧 `tools\antigravity\windows-package.ps1` 会转交统一入口。

- `node --test tools/claude/configure.test.mjs`：本机和 WSL 配置、明确身份、路径大小写、错误参数、原子保存与独立诊断通道。
- `windows/tests/claude-config.test.cs`：实际 C# 配置模型、未知字段保留、Linux 路径、WSL 登录 argv。
- `node --test windows/tests/claude-wsl-login.test.mjs`：在 Linux 运行生产代码中的登录程序，验证只有固定的 `auth login` 参数进入模拟 CLI，配置值不进入对话，并拒绝 Windows 程序字节。
- `windows/tests/check-tray.ps1`：在 Windows 编译完整托盘并运行配置回归。

构建和合成测试通过不代表已在你的 Windows / WSLg / Claude 账号中完成实机验收；使用上面的 Desktop → 手机 → Desktop 顺序确认实际安装环境。
