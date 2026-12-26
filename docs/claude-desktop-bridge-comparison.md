# Claude Desktop 原会话接入调研与只读验证

2026-12-23 · AgentRelay 0.6.71 · Linux / WSL 2

后续已完成[专用测试会话的原会话直连实测](claude-desktop-loopback.md)。本文保留第一阶段只读检查时的结果。

## 结论

可以借鉴已有项目，把“手机为桌面原会话补充文字”和“手机自行接续一条已关闭的会话”分开。前者需要桌面中的原进程继续运行，后者才需要 AgentRelay 启动自己的 Claude Code 进程。本次只检查现有会话和进程的对应关系，未接入投递、未修改线上网关。

## 代码对照

| 项目 | 怎么工作 | 建议取舍 |
|---|---|---|
| [claude-code-socket-transport](https://github.com/PeterSR/claude-code-socket-transport/blob/c8cf4f6395dc71f5a880d8f703d4170fe7f3847e/client.go#L70-L90) | Go 通信库。查找运行中的会话，把目标编号和消息编号带到本机投递中。可选的[回执收件箱](https://github.com/PeterSR/claude-code-socket-transport/blob/c8cf4f6395dc71f5a880d8f703d4170fe7f3847e/inbox.go#L19-L38)区分等待批准、拒绝、过期和放行。 | 参考[进程复用检查](https://github.com/PeterSR/claude-code-socket-transport/blob/c8cf4f6395dc71f5a880d8f703d4170fe7f3847e/session.go#L417-L466)与消息关联。一次写入成功不能证明对方已读取或回答。现有网关不必为了它引入新的 Go 服务。 |
| [claude-code-feishu](https://github.com/ruodou233/claude-code-feishu/blob/755bdc39d4ffb272220298ec82d0b61fb7bfb4dc/bridge.mjs#L267-L305) | 把飞书话题绑定到桌面会话，使用生命周期事件更新登记，回合结束时读取对话记录回传文本。原会话不在线时[提示用户在桌面打开](https://github.com/ruodou233/claude-code-feishu/blob/755bdc39d4ffb272220298ec82d0b61fb7bfb4dc/bridge.mjs#L353-L386)，手机新话题走 CLI。 | 参考会话绑定和桌面退出时的处理。不引入飞书。避免用[正文包含关系和短超时重试](https://github.com/ruodou233/claude-code-feishu/blob/755bdc39d4ffb272220298ec82d0b61fb7bfb4dc/bridge.mjs#L325-L340)判断送达，两条相同的“继续”很容易混淆。 |
| [agent-chat-bridge](https://github.com/shalalababa/agent-chat-bridge/blob/f35576a09fb02372b1cd83f40a2303e223c2caf3/slack_bridge/adapters.py#L64-L119) | Slack 收件后先写 SQLite，再查唯一目标和连接对端。按会话排队，核对[原生记录](https://github.com/shalalababa/agent-chat-bridge/blob/f35576a09fb02372b1cd83f40a2303e223c2caf3/slack_bridge/bridge.py#L288-L302)。发送后结果不明时[单独隔离该条](https://github.com/shalalababa/agent-chat-bridge/blob/f35576a09fb02372b1cd83f40a2303e223c2caf3/slack_bridge/core.py#L119-L141)。 | 复用它的分阶段确认逻辑。不要照搬外层进程号比对、强制要求模型在回复中加入标记，或另外接入 Slack。 |
| AgentRelay 0.6.71 | [管理器](../gateway/src/server/providers/claude/manager.ts)要求确认交接，在同一环境内复用托管子进程，或用[原会话编号恢复历史](../gateway/src/server/providers/claude/process.ts)。[操作回执](../gateway/src/server/providers/claude/operations.ts)已做操作编号去重和结果未知保护。 | 保留现有手机鉴权、WSL 用户隔离、历史、去重和 CLI 交接。补上原会话身份、真正送达的证据和单独的回复状态。 |

三者均有 MIT 许可。对照链接固定到本次所读版本。本次只阅读开源代码，未执行、复制或安装第三方项目。

## 这次在本机发现了什么

在 WSL 外层和桌面应用的隔离环境里，同一个进程可以有不同编号。这里还观察到两个环境的启动标识不同。[现有占用检查](../gateway/src/server/providers/claude/session-occupancy.ts#L79-L90)在启动标识不一致时会提前排除记录，来不及比较内部进程号、命名空间和启动时间。

| 只读观测指标 | 本机结果 |
|---|---:|
| 能匹配到桌面父进程、内部进程号、命名空间和启动时间的独立会话 | 4 |
| 外层进程号与会话记录不同 | 4 |
| 启动标识与 WSL 外层不同 | 4 |
| 找到同用户拥有的本地收件套接字文件 | 4 |
| 直接用登记的进程号在外层查找同名 Claude 进程 | 0 |
| 现有占用检查对上述 4 条返回“未阻止” | 4 |
| 其余未找到完整进程匹配的记录 | 14 |

这说明仍有活跃桌面进程时，交接后的二次保护可能漏判。手机原有的交接确认仍然存在。未匹配的记录不代表可接续，找到收件文件也不代表能投递。检查全程没有向这些文件建立连接。

## 怎样复查

- [只读工具](../tools/claude/desktop-presence.mjs)和[回归用例](../tools/claude/desktop-presence.test.mjs)与在线服务分离。工具仅输出统计，不记录对话正文、账号、会话编号、命令行或收件地址。
- 在目标 Linux 环境内，以运行 Claude Desktop 的同一用户执行。需要已有的网关编译文件和兼容的 Linux Node。命令中的 node 也可以用安装包提供的 Linux Node 绝对路径代替。

```sh
node tools/claude/desktop-presence.mjs
node --test tools/claude/desktop-presence.test.mjs
```

退出码 0 表示未观察到分歧，1 表示环境或读取失败，2 表示证据不完整，3 表示发现桌面进程而现有检查未阻止接续。本机复现的是 3。任何退出码都不能单独授予发送或接续权限。

WSL 中 11 项只读回归通过，含隔离启动标识、进程号复用、同名冲突、目录权限、符号链接、重复登记、检查期间进程及记录变化。原有 Claude 回归在 Windows 上通过 55 项，22 项依平台跳过。没有替换网关、安装钩子、重启桌面端或调用模型。

## 借鉴顺序

1. 先核对环境、项目和会话，再确认桌面进程。匹配到桌面占用或身份有歧义时，建议阻止另起写入进程。启动标识冲突只作为需要复核的信号。
2. 后续只在一次性测试会话验证纯文本。分别检查空闲和运行中收件、相同正文连续发送、网络中断和桌面重启。手机显示“已提交”“原会话已收到”“已回复”“结果待核对”。对可能已经发出的操作不自动重放。
3. 目标退出时保留草稿。用户明确选择交接且再次核实原会话已释放后，才使用原有 CLI 接续。审批、停止、图片、模型和强度需要独立验证，手机界面只展示已确认支持的能力。

[Anthropic 跨会话消息说明](https://code.claude.com/docs/en/cross-session-messaging)说明收件、纯文本、权限和投递时机。[权限请求钩子](https://code.claude.com/docs/en/hooks#permissionrequest)是另一条能力。桌面原会话收到一条跨会话消息，与用户在输入框直接提交指令存在语义差异。
