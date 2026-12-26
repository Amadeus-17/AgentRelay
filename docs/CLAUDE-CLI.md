# AgentRelay 0.6.82 · Claude 与 WSL 接入说明

Android 为 **versionCode 91**。Claude Desktop 在 WSL 内运行时，AgentRelay 可在同一 Linux 用户下用原 Session ID 接续，随后释放会话并交还桌面版。Windows 原生 Claude CLI 方式继续可用。手机连接使用扫码固定证书指纹的 HTTPS/WSS，旧明文配对需重新扫码。

## 0.6.82 订阅额度

在工作台查看 Claude 卡片，或在对话页点额度圆环。两处显示剩余百分比，默认圆环优先显示 5 小时额度。只有每周数据时，圆环会标为「周额度」。切换「桌面直连」和「WSL CLI」不会切换额度来源。

- WSL 网关读取本地 Claude Desktop 的 `plan-usage-history.json`，用桌面会话登记和会话元数据确认组织归属。多账号有冲突时留空。没有运行的会话时只采用唯一的本地桌面资料，仍以匹配的组织采样为准。
- 额度来自桌面定期保存的记录，有一定延迟。手机标注采样时间，距采样达到 30 分钟或断开连接后标为缓存。采样超过相应窗口长度后不再展示。文件不提供重置时刻，手机不会推算倒计时。
- 没有桌面用量文件时，使用本环境仍在有效期内的 CLI 上报记录。仅该来源有准确的重置时间。不会用其他账号、旧组织或上次的另一条记录填补桌面缺失的窗口。
- 读取桌面额度不会启动新任务、调用模型或读取登录凭证。手机仅收到来源、额度窗口、比例和时间。该文件格式属于桌面本地实现，版本或存储位置变化可能导致暂时无数据。

## 0.6.81 运行中显示桌面进度

Claude Desktop 有时先在计划和阶段小结中给出可见文字，稍后才保存普通回复。网关会把计划说明、小结、问题和可选回复的文字显示在时间线中。没有新文字的状态变更和原始工具结果仍放在折叠步骤里。小结中的选项只用于展示，实际的交互式选择题由问答卡片处理。

在桌面输入、并在两个工具步骤之间送达的补充消息也会显示。跨会话输入仍需与本机发送记录匹配。手机会在桌面写入会话记录后刷新，桌面尚未保存的流式文字不能逐字同步。

## 0.6.80 跟随桌面权限模式

选择「桌面直连」，在会话空闲时发送第一条消息，网关会为当前会话自动尝试接入审批、问答和停止。只浏览历史、追加指令和使用 WSL CLI 不会安装控制钩子。想在第一条消息前准备好控制，可在新版手机的「会话与交接」点「立即接入」。可以在同一处关闭自动接入，关闭状态按会话保存，重启网关后仍有效。

桌面原来使用 Auto 就保持 Auto。网关不替 Claude 放行或拒绝命令，也不把自动执行的命令改成手动。只在 Claude 发出 [PermissionRequest](https://code.claude.com/docs/en/hooks#permissionrequest) 时核对并转发 Bash 请求。模型自行拒绝的命令、其他工具和不能匹配的请求仍交给桌面。选择题和停止单独处理。

旧手机连接新网关也采用上述命令策略。旧应用可能仍显示过去的说明，建议更新手机以查看当前接入状态。

## 0.6.79 在手机上回答桌面选择题

桌面收到的普通消息带有跨会话来源。接收方可以在自身权限内工作，另一条会话的文字无法代替用户批准待处理的权限请求。模型也可能针对业务决定单独提问。[Claude 跨会话通信说明](https://code.claude.com/docs/en/cross-session-messaging)

1. 桌面已经弹出的问题要在桌面完成。等本轮空闲后，使用桌面直连自动接入，或在「会话与交接」中手动接入。
2. 发送一条普通消息，核对接入状态。如果仍显示加载中，保持开关开启，重新打开这条桌面会话并发一条新消息。实际测试中，关闭开关后再开启可能需要这一步。已有项目本地配置时不会覆盖。
3. 对之后出现并核实的 AskUserQuestion，手机显示题目和选项。可以单选、多选或自定义，填完全部问题再点「提交回答」。未提交时不生成答案。超时约五分钟、网关断开或无法核实请求时，由桌面继续处理。

网关通过 [Claude Code 的 PreToolUse 接口](https://code.claude.com/docs/en/hooks#pretooluse)把答案交回对应问题。它不会去掉消息来源标记、替用户选择推荐项或授予命令权限。收到同一工具调用的原生结果后才确认提交成功。

## 0.6.78 项目子目录与桌面直连

网关会对照原生会话存放位置和该会话主分支记录的工作目录。工具进入项目的真实子目录后，项目名和直连目标保持在已核实的项目根目录。历史记录中的工作目录不会被改写。会话实际迁移到其他项目时，继续按新目录识别。直连仍要求原会话 ID、进程、收件接口和项目目录一致。这个修复只需要更新网关，Android 继续使用 0.6.77。

## 0.6.77 历史翻页

打开时先显示最近的消息，上滑可以继续加载更早的记录。当前分支通过父记录和原生压缩边界向前追溯，其他分支、内部摘要和隐藏思考不会拼进历史。找不到可信的上一条记录时，读取停在当前分支的起点。

新手机端先取工具名称和状态，点开步骤再读具体内容。授权和历史位置会重新核对。旧手机端可以继续用原来的方式接收工具摘要。历史文件本身不会被改写。

## 0.6.76 在桌面任务运行时追加指令

两端升级后，选择「桌面直连」，在运行中的对话里输入补充，点「追加指令」或发送箭头。不用开启「审批与停止」。显示「已交给桌面，等待读取」时无需再发。Claude 通常在工具返回后读取补充，连续输出文字时可能等到该段回复结束。等审批时请先处理审批。

追加只发往当前桌面原会话。任务已经切换或会话重新打开时，核对草稿和最新状态后再发送。旧网关或暂时无法识别运行中任务时，手机仍然允许先写草稿。切到 WSL CLI 不会带走桌面队列。

## 0.6.72 手动选择连接方式

同时更新手机和网关，并使用运行 Claude Desktop 的那一套 WSL 发行版和账号。进入 Claude 原有对话，点击顶部两个按钮之一。每条会话分别记住选择，不会因暂时断开自动改用另一种方式。

- **桌面直连** 保持 Claude Desktop 的 Code 页原会话打开。手机沿用桌面当前模型，通过桌面的跨会话收件接口提交文字。图片在 WSL 的 AgentRelay 私有状态目录保存副本，再由 Claude 按当前权限读取。Claude Desktop 会自动附加跨会话来源提示，该提示不能替用户批准工具。
- **WSL CLI** 由 AgentRelay 启动独立的 Claude Code 进程。适用于新建任务、使用 CLI 模型选项或接续已释放的会话。如果桌面进程仍持有这条会话，先在桌面释放它，随后在手机确认交接。同一条会话只能有一个写入进程。

### 在桌面直连中启用控制

接入时在当前项目创建临时 `.claude/settings.local.json`，只为已核对的桌面会话提供控制。已有同名配置时保留原文件，普通发消息仍可用，控制不会强行接管。不会改写用户级 Claude 设置。需要同一 WSL 用户可执行 `/usr/bin/python3`。

启用后要等一次新输入验证钩子。如果一直显示加载中，重新打开这条桌面会话后发送一条普通消息。手机核对原生收件和实际工具调用。没有验证通过的请求请在桌面处理。手机超时不会自动同意。停止仅针对这一轮，已经发生的副作用不会撤销。关闭控制或正常退出网关时清理本次生成且未被手动改过的设置文件。

## CLI 交接方式

1. 在 WSL 里的 Desktop 完成当前工作，退出或释放要交接的这条会话。仅停止当前回复并不等于退出会话。
2. 手机进入 Claude，打开原有会话，核对「会话与交接」里的 WSL 发行版、Linux 用户、实际项目目录及 Session ID。
3. 勾选已退出桌面版 / 其他终端的确认，发送真正需要 Claude 处理的消息。网关使用原 ID 的 `--resume`，不创建同名副本，不向原 GUI 注入键盘。
4. 手机上的本轮任务完成或停止后，打开「会话与交接」，点击 **交还桌面版**。只有收到 CLI 已退出的确认才显示成功。
5. 在 WSL 中重开 Desktop 的原会话继续。若再回到手机，重新释放 Desktop 会话并确认交接。

共享的是原生落盘会话和同一项目文件。运行中的工具、进程、未回答审批不会迁移。AgentRelay 在启动和继续复用 CLI 前核对本机会话记录和进程。发现同一会话已打开，或无法确认时，会返回 409 并保留草稿。桌面版仍需手动退出该会话。AgentRelay 的会话锁用于防止多个网关写入，桌面版使用自己的进程。 [Claude 会话文档](https://code.claude.com/docs/en/sessions)

## Windows 配置

升级 Windows 网关与 Android App，沿用原安装和数据目录。在 Windows 托盘打开 **Claude CLI → 设置 Claude CLI 与允许的项目**：

| 设置 | WSL 模式的填写方式 |
| --- | --- |
| 运行环境 | `WSL 内 Claude Desktop / CLI` |
| WSL 发行版 | Desktop 实际所在的发行版，例如 `Ubuntu-24.04`；不是 Windows 用户名 |
| Linux 用户 | 运行 Desktop 和 CLI 的同一个 Linux 用户，必须明确填写 |
| Linux Node | 本次完整安装包可留空，优先使用随包 Linux Node；也可填写已有 Node 22.19 或更新版的绝对路径 |
| Claude 程序路径 | 可留空。`~/.local/bin/claude` 必须解析到该用户的 `~/.local/libexec/claude-monocloud-netns`。填写时也须解析到同一个包装 |
| Claude 配置目录 | WSL 固定使用该 Linux 用户的 `~/.claude`。WSL 模式下不接受自定义 `claudeHome` |
| 代理 | 本地 HTTP 代理，默认 `http://127.0.0.1:7890`。WSL 中需与网络隔离包装使用的地址一致 |
| 允许的项目 | 可留空，自动发现 `~/.claude/projects` 中会话的实际 Linux 工作目录。手动填写时，只显示所填项目 |
| 默认权限 | 默认保留 `default`，工具需要时在手机确认 |

项目路径区分大小写，使用 `/home/...` 或实际 `/mnt/...` 路径，不填 `C:\...`、`\\wsl.localhost\...`、`~` 或带参数的命令字符串。允许一个目录不会自动包含它下面所有工作副本；Desktop 在独立 worktree 中运行时，要添加该 worktree 的真实目录。

发行版可以在普通 Windows PowerShell 中用 `wsl --list --verbose` 查看。用户名与 CLI 路径可以在该发行版的普通 Linux shell 中分别用 `whoami`、`command -v claude` 查看。这些是本机命令，不应粘到 Claude 的消息输入框。Microsoft 的 [WSL 命令说明](https://learn.microsoft.com/en-us/windows/wsl/basic-commands) 介绍了显式选择发行版和用户的方式。

保存并启用以后，点击 **检查已保存的 WSL 环境（不发送消息）**。检查验证运行环境和隔离包装的 `--network-check`，不调用模型。代理不可用、隔离检查失败，或 Claude 更新后把 `~/.local/bin/claude` 链接改回原始二进制，网关都拒绝启动 CLI 并保留手机草稿。托盘的「打开 Claude CLI 登录」也经过同样的检查。

helper 使用 `wsl --exec`，由隔离包装建立独立网络和 PID 命名空间，并使用包装自己的干净环境。终端配置中的代理和临时变量不会影响它。本机包装还设置 `DISABLE_AUTOUPDATER=1`。随包 Linux Node 用于桥接和 CLI 启动。

配置仍保存在实际 Windows `DATA_DIR/claude/config.json`，安装版通常是 `%LOCALAPPDATA%\DeskDuo\GatewayData\claude\config.json`。Linux helper 的操作回执与有限会话缓存保存在该 Linux 用户的 `~/.local/state/agentrelay/wsl/<安装标识>/`，原生会话仍由 Claude CLI 在自己的配置目录中管理。

## 运行架构与消息隔离

Windows 网关继续负责原有 HTTPS / Tailscale、配对、设备认证和事件通道；通过 `wsl.exe` 的独立 argv 选择发行版和用户，再启动 Linux helper。helper 使用 Linux 文件系统和进程组处理历史、文件预览、CLI、审批及释放。不另开 WSL 网络端口。

三类动作使用不同的接口：

- **环境检查**：独立本机脚本和 `status` 请求；不启动模型会话。
- **用户消息**：只有用户输入的文本进入 Claude 的 `stream-json` 用户消息。
- **停止、审批、交还**：独立类型化操作。会话 ID、运行环境身份和操作 ID 都是协议字段，不拼进提示词。

不会再出现把本机校验命令（例如此前误发的 `printf`）自动附在用户消息中的情况。代码测试检查了诊断不调用 Claude、消息文本不含额外脚本，以及 `release` 不携带消息正文。

## 手机功能

| 功能 | 行为 |
| --- | --- |
| 列表与历史 | 默认发现 WSL 会话的实际项目，优先显示原生自定义标题或摘要，保留原 Session ID |
| 新建 / 接续 | 选择项目创建，或确认外部会话已退出后恢复；已由网关持有的会话支持多轮发送 |
| 流式文本与工具 | 显示增量回复、工具输入和结果；不显示隐藏思考内容 |
| 文件预览 | Linux 侧校验真实路径和项目范围；代码、文本与受限图片，HTML 当纯文本显示 |
| 权限与提问 | `default`、`acceptEdits`、`plan`；逐项允许 / 拒绝；回答单选、多选、自定义问题 |
| 停止 | 对本条网关任务发送一次 interrupt；不按进程名称终止其他 Claude |
| 交还桌面版 | 仅在空闲且有网关持有的 CLI 时可用；等待退出、释放占用，保留手机草稿 |
| 原会话信息 | 显示运行环境、项目和可复制 Session ID |
| 模型与用量 | 默认 / Sonnet / Opus / Haiku。优先显示桌面订阅额度，没有桌面用量文件时使用 CLI 上报。Token 用量独立展示 |
| CLI 暂未支持 | 运行中追加、发送图片、迁移正在运行的工具或审批 |

## 断线、配置变化和权限

写操作在派发前持久保存不确定状态和指纹。手机、Windows 与 WSL 之间丢失回执时只查询原操作，不自动重放发送、审批、停止或交还。每次写入同时携带独立运行环境身份，环境变化后旧界面的操作会被拒绝，并要求刷新后重新确认。

正常手机断网不会关闭电脑上已有的 Claude 任务。网关关闭或正常断开 WSL helper 时会关闭自己持有的 CLI；再次接续使用原会话历史。网关不是常驻于 WSL 的独立任务守护进程，不保证 Windows 休眠、WSL 关闭或网关重启期间任务继续运行。

如果 helper 被强行终止，遗留 CLI / 工具进程的状态可能不明。程序不会仅因 helper PID 消失就删除会话锁并启动第二个 writer；会提示在电脑检查占用。应先确认对应 CLI 和工具已经结束，再处理该会话的遗留锁。不要直接批量删除所有锁或终止整个 WSL 发行版。

项目列表限定此 Provider 的历史和文件接口，不是操作系统沙箱。Claude 仍遵循该 Linux 用户原有的权限、hooks、MCP 和认证配置。手机审批保留原工具输入，只决定当前请求是否允许；不会通过审批接口新增永久放行规则。工具请求十分钟未处理会拒绝。

历史按页读取，单页消息预算约 1 MiB，不再按整个文件的大小截断历史。超长正文和工具详情保留预览。文件预览仍会检查真实路径及符号链接边界，文本上限 1 MiB，图片上限 8 MiB。同一网关同时最多持有四条 Claude CLI，会优先回收空闲连接，不挤掉运行中的任务。

## Windows 原生模式

选择 `Windows 本机 Claude CLI`，设置 Windows 项目、代理和官方 `claude.exe`；旧 npm 安装也可指定官方 `cli.js`。AgentRelay 在启动和登录前检查本地代理端口，并显式设置 CLI 的代理。Windows 原生模式没有 WSL 的独立网络命名空间。外部终端会话需要先退出再接续，手机通过「交还电脑」关闭本条网关 CLI。

## 从源码构建

网关：

```powershell
cd gateway
npm ci
npm run typecheck
npm test
npm run build
cd ..
```

Windows 安装器（Node 压缩包应先按 Node 官方 SHA-256 校验并解压）：

```powershell
.\windows\Build-Installer.ps1 `
  -Makensis "C:\Program Files (x86)\NSIS\makensis.exe" `
  -NodeRuntime "C:\BuildTools\node-v24.22.3-win-x64" `
  -WslNodeRuntime "C:\BuildTools\node-v24.22.3-linux-x64"
```

省略 `-WslNodeRuntime` 的自建安装器不包含 Linux Node，需要在设置中选已有的 Linux Node，或由 `/usr/bin/node` 提供。本次交付的完整 Windows 安装器包含 Windows / Linux x64 Node；不包含 Claude CLI 本体和任何用户登录数据。WSL 必须能读取 Windows 安装目录。若 Windows 盘禁止 Linux 二进制执行，可以指定已装在 Linux 文件系统中的 Node。

Android（JDK 21、Android SDK 35）：

```powershell
cd mobile
npm ci
npm test
npm run sync:android
cd android
.\gradlew.bat :app:testDebugUnitTest :app:assembleDebug :app:assembleRelease
```

Debug 是测试签名，Release 默认未签名。覆盖原正式 App 时请使用你原来的发布密钥；可使用 `mobile/Sign-Release.ps1` 签署已编译的 Release APK，或 `mobile/Build-Release.ps1` 从源码重建。无需上传密钥，也无需卸载原 App。

## 验证范围

源码测试包括持久回执、运行环境切换、Linux 路径、真实 Linux helper + 模拟 Claude 协议进程、原 Session ID 接续和交还，以及 Android 协议与合成界面。Windows 安装器在 Linux 上交叉编译。用户之前完成的 Desktop ↔ CLI 手动双向接续验证属于实际使用环境证据；本次自动测试没有替代 Windows / WSLg / 实体 Android 的完整账号联调。具体构建产物、数量和哈希见 `docs/DELIVERY-REPORT-0.6.40.md`。
