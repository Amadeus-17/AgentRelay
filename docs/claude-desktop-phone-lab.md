# Claude Desktop 与手机 USB 联调

**后续进展**　[原会话审批和停止实测](claude-desktop-control-test.md)已验证手机对合成图读取的批准、拒绝和两类停止。以下内容保留第一版 USB 实验的结果，描述未启用 `--controls` 的行为。

2026-12-23 · Windows、Ubuntu 24.04、荣耀 Android 真机 · 基于 0.6.71 的实验版

手机里可以同时保留 AgentRelay 和「AgentRelay 实验版」。实验版使用独立应用编号、独立连接信息和本机临时测试服务。没有更换线上网关，没有修改原有配对、Claude 登录、代理或权限设置。

## 两个入口

| 操作 | 桌面原会话 | 独立测试会话 |
|---|---|---|
| 发文字 | 手机收到原会话的 `PHONE-OK` | 手机收到 `PHONE-OK` |
| 发图 | 手机传到临时会话目录，由 Claude 按当前权限读取 | 图片随消息送入独立 Claude 进程 |
| 确认请求 | 能识别桌面正在等人，仍需回到桌面处理 | 手机展示真实的 Write 请求，可拒绝或允许本次 |
| 停止 | 桌面停止键有效。收件接口没有执行手机侧控制命令 | 手机停止有效，随后能继续聊天 |
| 切模型 | 跟随桌面，手机显示最近一次实际回复所用模型 | 手机可切换 Sonnet 5.6 和 Opus 5.6 |

**两条会话彼此独立。** 独立测试会话由实验服务启动和管理。它有自己的上下文，绝不会静默接管桌面原会话。实验服务只接入指定的临时测试会话，未向普通项目开放。

## 实测依据

- 在副屏桌面菜单把 Opus 5.6 切换到 Sonnet 5.6。该轮记录的模型确实改变，再切回原来的 Opus 5.6 和 Extra。首次图片读取受首轮“禁止读文件”指令限制，随后在专用会话明确测试范围，允许读取此目录内的合成图片。没有放宽系统权限。
- Sonnet 5.6 正确读出随机图的六种颜色。原会话通过 AskUserQuestion 弹出图形选择，选择方形后回复 Square。这验证了交互式问答，不代表手机能代替桌面批准工具。原生停止按钮令 160 行任务停在第 97 行，记录出现中断标记。
- 真机两次把随机色条发给桌面，颜色顺序没有随提示词传送。第一次识别为洋红、黄、蓝、黑、红、绿。第二次经过手机图片草稿与附件打包流程，识别为绿、蓝、洋红、黑、黄、红。两次均与实际图像像素一致。独立会话也正确识别手机发出的图片。本轮没有选取用户相册中的私人照片。
- 手机在独立会话点拒绝，验证临时文件未生成。另起一次请求点允许本次，验证仅生成约定的测试文件，内容为 `AR-APPROVED`。只允许测试目录、指定文件名和固定内容，审批不接收手机改写的工具参数。
- 手机将独立进程从 Sonnet 5.6 切到 Opus 5.6，核对了下一次实际图像回复的模型。180 行任务在第 153 行收到中断，结束标记未出现，操作回执为 `applied`。随后同一会话成功回复 `PHONE-OK`。
- 在桌面专用会话的收件接口单独验证 `set_model` 和 `interrupt`。均未返回控制确认。下一轮仍为 Opus 5.6，100 行受控任务输出完整且出现结束标记。未伪造任何桌面批准。因此直连入口不显示这些控制。此结果只针对本机当前版本和这条收件通道。[Anthropic 对跨会话投递的说明](https://code.claude.com/docs/en/cross-session-messaging#message-delivery)也区分了纯文本投递和接收方自行读取文件。
- 只撤下实验版 USB 转发，真机变为断开且禁用发送。恢复转发后自动重连，断开前后桌面发件均为三条，没有重发。此次测试不涵盖 Wi-Fi、Tailscale、长时间锁屏或手机系统杀进程。

## 验证与边界

| 项目 | 结果 |
|---|---|
| 手机端类型检查和前端构建 | 通过 |
| 手机端自动化 | 155 项通过 |
| Windows 网关类型检查和 Claude 测试 | 通过，79 项通过，24 项按平台跳过 |
| WSL Claude 测试 | 103 项通过，包括 Windows 跳过的用例 |
| WSL 识别、投递、图片解析、单次审批测试 | 17 项通过 |
| Android 调试 APK | 独立安装，签名验证通过，真机核对了 USB 状态和状态栏布局 |
| 线上网关 | 0.6.71，启动时间和托盘进程未变，Codex、Claude 就绪 |

图片在临时测试目录内产生副本，正常关闭测试服务且桌面空闲时清理当次手机上传的副本。初次人工测试用图、单次审批测试文件和验证记录留在测试目录。此路径没有承诺图片自动附加到模型输入，桌面仍可拒绝读取。实验版未覆盖正式应用，也没有发布更新。

## 再次运行

手机打开「AgentRelay 实验版」。USB 连接只供联调。原应用继续连接原网关。实验版离线期间保留已打开页面，不自动补发。测试服务在约 30 分钟没有有效请求后退出，前台轮询也算请求。服务已退出时，单独重接 USB 不会启动它。

1. 如需重新构建，在 Windows 的开发环境执行 [Build-DesktopPhoneLab.ps1](../tools/claude/Build-DesktopPhoneLab.ps1)，使用已安装的 JDK 21、Android SDK 和 Node 依赖。输出目录包含独立的 `server-build` 与 `AgentRelay-DesktopLab.apk`。APK 仅用于调试，不带连接密钥。
2. 根据[桌面文字测试说明](claude-desktop-loopback.md)在同一用户的 Claude Desktop 的 Code 页准备无项目测试会话。图片测试需在这条测试会话明确允许读取专用合成图片。仅在该 WSL 发行版运行实验服务。下例中的变量由操作者按本机测试环境指定。服务只绑定主机回环地址。

```sh
export AGENTRELAY_DESKTOP_LAB_BUILD="/path/to/server-build"
lab=$(mktemp -d /tmp/agentrelay-usb-XXXXXXXX)
printf '%s\n' "$lab"
node tools/claude/desktop-phone-usb.mjs "$lab" "$SESSION_ID" "$SEED"
```

3. 独立调试包安装后，在 Windows 的源码根目录执行 [Connect-DesktopPhoneLab.ps1](../tools/claude/Connect-DesktopPhoneLab.ps1)。脚本只配置指定实验端口和独立应用的私有文件。重新插线后，若服务仍在运行，重复这一步。需要结束实验时，给同一条命令增加 `-Stop`。多部手机同时连接时追加 `-Serial` 指定测试设备。

```powershell
.\tools\claude\Connect-DesktopPhoneLab.ps1 -LabDirectory $lab -Distribution $distro -LinuxUser $user -Adb $adb
```

## 源码位置

- [实验版聊天页](../mobile/src/desktop-lab.tsx)复用现有 Chat、ClaudeApproval、图片草稿和媒体处理。正式入口未切换。
- [Android USB 连接](../mobile/android/app/src/desktopLab/java/local/deskduo/app/DesktopLabActivity.java)只在独立调试包中使用。
- [临时服务](../tools/claude/desktop-phone-usb.mjs)校验每次请求。仅为受控设备联调，不能作为公网网关或局域网监听服务。
- [会话与能力](../tools/claude/desktop-phone-session.mjs)隔离桌面和独立进程。独立进程继续使用已有 WSL 网络隔离。测试权限只对合成写入开放。

