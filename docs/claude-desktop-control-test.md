# 从手机审批和停止 Claude Desktop 原会话

2026-12-23，Windows、WSL 2、Claude Desktop 的 Code 页、桌面内置 Claude Code 2.1.354、荣耀安卓真机。沿用之前的 AgentRelay desktop loopback test，无项目临时会话。测试过程没有接管 Claude 进程、恢复会话副本或替换线上网关。

**结果**　手机在“桌面原会话”页可以批准或拒绝指定测试图的读取，可以在等待审批时停止，也可以打断手机在该原会话中发起的文字生成。手机、桌面一直使用同一条会话。独立 CLI 的回执没有计入这些结果。

## 逐项验证

| 从手机进行的操作 | 对照证据 |
|---|---|
| 点“测审批”，再点“允许本次” | 桌面从空闲进入等待，手机显示真实 Read 请求。原生工具结果包含图像。Opus 5.6 依次答出绿、黄、红、黑、蓝、洋红，与六个色块的像素顺序相符。 |
| 对新图点“拒绝” | 原生工具结果为错误，未返回图像。Claude 回复 DENIED。 |
| 等待另一张图审批时点“停止” | 只拒绝此次请求，触发原会话 Interrupt 事件，未返回图像，回到空闲。 |
| 在文字生成中点“停止” | 第一轮点晚了，180 行已全部输出，未记作成功。第二轮在输出正文前被打断。第三轮已写出 106 行，被打断后没有 ALL-DONE 结束标记。后两次均收到 stopped_by_hook，停止信号后到下一次人工发送前均未触发新模型请求。 |
| 停止后发测试文字 | 原会话回复 PHONE-OK。 |
| 反例 | 上轮拒绝并停止后，模型曾主动拒绝一张新图，没有发出 Read 请求。没有把它记为审批成功。桌面另发测试说明，要求每张新色卡单独申请，未重试被拒绝的图片。 |

## 三个项目分别帮了什么

1. [claude-code-socket-transport 的消息优先级](https://github.com/PeterSR/claude-code-socket-transport/blob/main/message.go#L13-L28)提供了最有用的线索。普通消息使用 `next`。本机测试中，`now` 能在生成途中抢先送入另一条消息。单独这样做会触发新回答。[它的 held、denied 回执](https://github.com/PeterSR/claude-code-socket-transport/blob/main/inbox.go#L19-L35)表示跨会话消息是否获准进入，不等同于工具权限。
2. [claude-code-feishu 的生命周期钩子](https://github.com/ruodou233/claude-code-feishu/blob/main/bridge.mjs#L285-L307)用于对齐提示和回复。它的 Stop 在一轮结束时触发。这里用 [UserPromptSubmit](https://code.claude.com/docs/en/hooks#userpromptsubmit) 识别已登记、一次有效的高优先级停止标记，阻止该标记再调用模型。没有借用飞书、改全局权限或模拟桌面键盘操作来停止任务。
3. [agent-chat-bridge 的本地进程核实](https://github.com/shalalababa/agent-chat-bridge/blob/main/slack_bridge/adapters.py#L104-L125)和[收件与执行分开确认](https://github.com/shalalababa/agent-chat-bridge/blob/main/slack_bridge/README.md#L90-L116)用于区分写入、收件和真正执行。AgentRelay 进一步核对了命名空间、内部进程号、启动时间、当前轮次与原生停止记录。

测试没有安装或运行这三个项目。[Claude Code 的 PermissionRequest](https://code.claude.com/docs/en/hooks#permissionrequest) 可把决策交回原会话。等待审批时的停止使用单次 deny 和 interrupt。试验中用 PreToolUse 让自动模式对指定色卡发起询问，避免自动读取让测试失去意义。没有向模型发送“你已被允许”来代替审批。

## 运行范围与回退

- 手机选择“桌面原会话”。点“测审批”会生成新的测试色卡。点“启动长回复”，出现运行中后点“停止”。普通图片发送不会被强制变为审批测试。
- 只对指定临时会话生效。审批只开放本次手机生成并登记过的 PNG 的 Read，核对会话、路径、文件内容和请求编号。没有验证任意命令批准、其他项目、桌面手动发起的任务、模型切换或正在执行的外部程序。已产生的副作用不会因停止而撤销。
- 此次停止组合是实测行为，尚无跨版本保证。桌面历史可能显示中断标记。没有匹配的活动轮次、会话已切换、审批过期或结果不明确时，不自动重放。
- [独立联调说明](claude-desktop-phone-lab.md)中的服务启动命令末尾显式加 `--controls` 才启用这条路径。测试服务在专用临时会话的空白目录里新建 `.claude/settings.local.json`，使用 [Claude Code 的设置重载](https://code.claude.com/docs/en/settings) 机制，无须重启桌面。已有 .claude 目录会阻止本次安装，避免覆盖。正式安装目录和用户级设置均未改动。
- 约 30 分钟没有有效请求后测试服务会退出，前台轮询也算请求。正常退出移除本次创建且未被手改的钩子配置。若服务崩溃，心跳失效后不再接管决定，可能仍留有临时配置。拔线后若服务还在，重新执行 [USB 连接脚本](../tools/claude/Connect-DesktopPhoneLab.ps1)。结束测试可使用同一脚本的 `-Stop`。
- [手机入口](../mobile/src/desktop-lab.tsx) · [控制器](../tools/claude/desktop-control.mjs) · [项目钩子](../tools/claude/desktop-control-hook.py) · [控制测试](../tools/claude/desktop-control.test.mjs)

## 回归结果

WSL 直连及控制测试 25 项通过，Claude 网关 103 项通过，手机自动化 155 项通过。覆盖审批超时、重复决定、错误请求或轮次、作用域变化、进程身份变化、图片被替换、停止标记单次消费、保留用户修改。独立 APK 的签名校验通过，文件与手机安装的包逐字节哈希一致。原版 App 仍在，线上网关继续运行 0.6.71。

