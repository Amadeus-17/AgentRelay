# Claude CLI 接入依据与验证边界

本次实现使用用户本机的官方 Claude CLI 子进程，通过标准输入/输出传递 JSONL。
没有访问 Desktop 调试接口，没有读取、复制或发送 OAuth 凭据；登录仍由官方 CLI 处理。
本机配置目录通过子进程的 `CLAUDE_CONFIG_DIR` 传入，不修改用户全局环境或已有 CLI 启动器。

## 官方依据

- [CLI 参数参考](https://code.claude.com/docs/en/cli-reference)：`-p`、`--input-format stream-json`、`--output-format stream-json`、`--verbose`、`--include-partial-messages`、`--replay-user-messages`、`--resume`、`--session-id`、`--model`。
- [程序化运行 Claude Code](https://code.claude.com/docs/en/headless)：非交互式运行、标准输出错误与会话继续。
- [流式输入](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode)：多轮消息复用同一进程，`result` 是一轮结束，后续消息仍可发送。
- [权限与用户提问](https://code.claude.com/docs/en/agent-sdk/user-input)：工具审批及 `AskUserQuestion` 返回原始 questions 和按问题文本索引的 answers。
- [会话存储](https://code.claude.com/docs/en/agent-sdk/sessions)：`~/.claude/projects/<目录编码>/<UUID>.jsonl`，以及自定义 `CLAUDE_CONFIG_DIR`。
- [TypeScript SDK 参考](https://code.claude.com/docs/en/agent-sdk/typescript)：初始化结果、消息 UUID、权限取消、interrupt、能力协商和历史读取。
- [认证说明](https://code.claude.com/docs/en/authentication)：CLI 自行管理登录凭据及不同认证方式的优先级。

双向控制帧与历史主链的实现参考 Anthropic 官方 Python SDK；核对版本为提交
`4a6e2d9bed109c3ecfa589e3df98e3bffc9f12ad`：

- [query.py](https://github.com/anthropics/claude-agent-sdk-python/blob/4a6e2d9bed109c3ecfa589e3df98e3bffc9f12ad/src/claude_agent_sdk/_internal/query.py)：initialize、control_request、control_response、can_use_tool、interrupt、control_cancel_request。
- [subprocess_cli.py](https://github.com/anthropics/claude-agent-sdk-python/blob/4a6e2d9bed109c3ecfa589e3df98e3bffc9f12ad/src/claude_agent_sdk/_internal/transport/subprocess_cli.py)：启动参数、Windows batch shim 风险和 stdin 生命周期。
- [sessions.py](https://github.com/anthropics/claude-agent-sdk-python/blob/4a6e2d9bed109c3ecfa589e3df98e3bffc9f12ad/src/claude_agent_sdk/_internal/sessions.py)：parentUuid 主链、元数据/sidechain 过滤、并行工具结果。

## 实现边界

- `default` 是初始权限模式；另外支持用户明确选择的 `acceptEdits` 和 `plan`。不提供 `bypassPermissions`。
- 只向本宿主启动的 CLI 发送消息、审批和停止请求。已有终端会话需要先退出，再由用户确认接续历史；读取 JSONL 不代表接管另一个运行中进程。
- Windows 使用已有 Job Object 辅助程序，在初始化握手和用户消息发送前附加进程；POSIX 使用自有进程组。启动到 Job 附加之间仍有窗口，因此不把它描述成完整的操作系统沙箱。
- Windows `.cmd`/`.bat` shim 不作为带动态参数的 shell 命令执行；优先原生 `claude.exe`，兼容 npm 时由上层解析到 Node.js 与已知 CLI 入口。
- 输入/输出单帧上限 8 MiB；初始化握手 30 秒、控制请求 15 秒；超时不自动重发写操作。标准错误最多保留 16 KiB，不通过手机 API 或日志公开。
- 只扫描本机明确允许的项目；拒绝重定向目录、符号链接和多硬链接的历史文件，不改写原生历史。元数据缓存最多 10,000 项，每次仍校验文件路径和 inode 信息。
- 单次历史读取最多最近 64 MiB；更早内容被截断时显式返回 `truncated`。分页游标固定文件快照并校验哈希，追加新消息不会把旧分页移位。该策略支持读取 80 MiB 会话的最近部分，不声称读取了全文件。
- 历史及实时消息共用 ID 投影，普通 reasoning/thinking 不展示。对话压缩后展示当前主链及压缩摘要，不沿 logicalParentUuid 重复还原压缩前内容。
- 合成数据与模拟 CLI 子进程测试覆盖协议分帧、审批、取消、超时、退出、历史主链、并行工具、分页与不安全文件拒绝。
- 另外下载并校验 npm 官方 `@anthropic-ai/claude-code-linux-x64@2.1.336` 的 SHA-512 integrity，使用本实现的生产启动参数，在独立空配置目录、空项目及不含认证凭据的环境中实测：`--version`、initialize 握手、interrupt 回执及正常关闭均成功。没有发送 user 消息，没有真实推理或工具执行。该测试二进制不随项目分发。
- 这些测试不构成 Windows 真机、Claude 登录账户、真实工具调用或手机网络的验收。

## 认证与分发说明

[Agent SDK 概述](https://code.claude.com/docs/en/agent-sdk/overview) 明确限制未经批准的第三方产品提供 claude.ai 登录或订阅额度。
本适配器没有实现第三方登录，也没有处理或转发凭据；其技术可运行性不等于 Anthropic 对分发方式或订阅用法的许可。
如将此方案公开提供给他人或商业化，需要按届时官方要求选择认证和计费方式；不能宣称零封号风险。
