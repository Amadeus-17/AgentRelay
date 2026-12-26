# Claude Desktop 原会话直连实测

后续的[Android 真机联调与桌面控制验证](claude-desktop-phone-lab.md)记录了图片、审批、停止和模型切换的结果。下文保留第一阶段的文字实测。

2026-12-23 · AgentRelay 0.6.71 源码实验 · Windows + WSL 2

在 Claude Desktop 的 **Code** 页新建了一条无项目的临时会话。桌面一直开着，英文和中文两条测试消息都进入了这条会话，原会话都能带着第一轮的编号回答。两次投递均未启动另一个 Claude CLI 接续历史，也没有用键盘粘贴消息。桌面仍由它自己的 Claude Code 进程处理请求。

桌面把这些文字标为来自另一个会话。模型可以理解它们，权限和处理方式仍由桌面决定。本次没有给手机开放发送接口，没有改安装目录、重启服务或替换线上网关。

## 实测记录

环境为 Ubuntu 24.04 同一用户下的 Claude Desktop 19.39161.7，桌面内置 Claude Code 2.1.354。测试会话名为 `AgentRelay desktop loopback test`。以下编号只用于这次合成测试。

| 步骤 | 做了什么 | 原会话的回复 | 收件到回复 |
|---|---|---|---|
| 新建 | 在桌面输入一次性测试标记，要求只回复编号 | `READY-2TQFICID` | 建立上下文 |
| 英文 | 直接向桌面原会话发测试文字，要求复述之前的编号 | `PONG-RXR6SZBCMR READY-2TQFICID` | 937 毫秒 |
| 中文 | 用新适配器发送固定中文测试文字，要求复述第一轮编号 | `PONG-D8A1B48316 READY-2TQFICID` | 1538 毫秒 |

两条后续消息都没有写出第一轮编号。回复的模型为 Opus 5.6。时长来自桌面记录中收件和回复的时间差，不含手机网络。英文轮还在桌面窗口确认了跨会话卡片和回复。中文轮核对了原生消息编号、父子记录、进程身份和 AgentRelay 历史读取结果，没有切换窗口。

## 改动和验证

- [会话占用判断](../gateway/src/server/providers/claude/session-occupancy.ts)保留同一环境中对旧启动记录的过滤。对桌面隔离环境，再核对进程命名空间、内部进程号和启动时间，避免给仍在用的会话另起进程。同一时段，只读工具确认 5 个桌面会话在线，含新建的测试会话。原检查漏掉 5 个，修正后漏掉 0 个。只向专用测试会话投递。
- [消息封装和匹配](../gateway/src/server/providers/claude/desktop-inbox.ts)按目标会话、消息编号、来源和正文核对跨会话记录。[历史读取](../gateway/src/server/providers/claude/history.ts)只在传入本地发件凭据时展示匹配的文字，普通调用仍隐藏其他会话的消息和内部元数据。带发件凭据的历史与普通历史分开缓存、分页。
- 用同一份真实测试历史做对照。原读取结果有一条桌面 SDK 附加的系统提示，缺少中文发件。实验版排除了这条系统提示，有本地凭据时中文发件和回答各一条，移除凭据后重新隐藏发件。没有把系统包装文字送入展示结果。
- [独立实测工具](../tools/claude/desktop-loopback.mjs)只接收测试会话编号和固定格式的标记。发送前检查临时目录、首轮问答、空闲状态、桌面父进程和会话登记。[本地投递](../tools/claude/desktop-loopback-peer.py)在写入前再次核对同一用户、连接对端进程、启动时间、登记和历史文件状态。工具没有监听端口。
- 实验使用专用目录 `~/.cache/agentrelay-desktop-loopback`，保存一次性操作编号、前序回复编号和操作回执，不保存对话正文。通过 [ClaudeOperations](../gateway/src/server/providers/claude/operations.ts)在写入前登记意图。即使中断或结果未知，同一测试会话也不自动重发。
- `accepted` 只表示已写入。看到对应的原生收件记录才算 `received`。沿同一分支找到符合预期的回答才算 `replied`。核对历史时另查发件与回复是否相邻、是否重复。正式聊天内容不应强制带测试标记。

| 验证 | 结果 |
|---|---|
| Windows 类型检查 | 通过 |
| Windows Claude 相关测试 | 78 通过，24 按平台跳过 |
| WSL Claude 相关测试 | 102 通过，包括 Windows 跳过的用例 |
| WSL 识别、消息关联和本地连接测试 | 15 通过 |
| 线上状态复查 | 0.6.71，网关启动时间和托盘进程未变，Claude 和 Codex 均就绪 |

WSL 首轮有一个测试失败。模拟 CLI 将读取设置也当成了中断，造成意外的任务结束事件。修正了[测试模拟程序](../gateway/src/server/providers/claude/process.test.ts)，保留原断言，再运行通过。真实 CLI 没有改动。

## 复查方法

仅供本地实验。使用与桌面相同的 WSL 用户。先将当前网关 TypeScript 编译到单独的输出目录，将 `AGENTRELAY_DESKTOP_LAB_BUILD` 指向包含 `server/` 的 Linux 绝对路径。需要 Linux Node 和 Python 3。以下命令在源码根目录运行。

```sh
node --test tools/claude/desktop-presence.test.mjs tools/claude/desktop-loopback.test.mjs
node tools/claude/desktop-loopback.mjs "$SESSION_ID" "$SEED" --check
```

新测试只使用 Claude Desktop 的 Code 页新建的无项目会话。用新生成的 8 位大写字母数字标记作为 `SEED`。通过以下命令生成第一条提示，手动发到这条空白会话，等桌面回复后，将该会话的 UUID 填入本地变量 `SESSION_ID`。先做上面的只读检查，确认结果为 `ready`。

```sh
node --input-type=module -e 'import {initialPrompt} from "./tools/claude/desktop-loopback-protocol.mjs"; console.log(initialPrompt(process.argv[1]))' "$SEED"
```

只有下列命令会发一条真实测试消息，使用桌面当前模型。之后可用 `--check` 复查。没有清晰回执时保留原记录，不切换到 CLI 补发。

```sh
node tools/claude/desktop-loopback.mjs "$SESSION_ID" "$SEED" --send-once
```

## 仍需单独验证

本次验证了桌面 Code 页空闲、原会话打开时的纯文字往返。手机到网关的直连入口尚未接入。忙碌中追加、权限确认、停止、图片、模型与思考强度切换、桌面重启和普通 Chat 页均未做真机验收。协议背景见[前期对照](claude-desktop-bridge-comparison.md)和 [Anthropic 跨会话消息说明](https://code.claude.com/docs/en/cross-session-messaging)。
