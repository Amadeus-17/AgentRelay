# Antigravity Windows 端适配器

桌面宿主启动 Sidecar，用户级 Hook 上报状态并在同一执行链中投递补充消息。接入使用 Google 官方机制。[Sidecar](https://antigravity.google/docs/sidecars/) · [Hook](https://antigravity.google/docs/hooks/#managing-hooks-in-the-antigravity-app)

## 会话索引与磁盘占用

全局桥接每分钟检查一次本地会话目录。新会话首次出现时会向 Antigravity 查询身份和项目。主会话的记录、数据库或 WAL 有变化时重新查询，未变化时每天复核一次。已识别的子代理不进入手机会话列表，同一身份每七天复核一次。暂时无法读取的会话从一分钟开始逐次延长重试间隔，最长一小时。本地记录变化会提前触发重试。消息投递、审批和实时状态使用原有通道，不需要等目录定时复核。

桥接状态目录的 `catalog-probes.json` 只保存当前安装的查询时间、本地文件特征、会话标识和结果类别。重启后可复用，缺失或损坏时重新核对。这个缓存不能授予会话访问权限。

Antigravity 会为 `agentapi` 调用在用户目录的 `.gemini/antigravity/sidecar_data/<sidecarId>/events/` 写入 JSON。减少重复调用可以降低新增文件量。该目录由宿主管理，和 AgentRelay 自身的 `events.jsonl` 分开，升级不会自动删除已有事件。详见 [Google Sidecars 文档](https://antigravity.google/docs/sidecars/)。

## 0.6.66 消息投递

- 普通发送、跟随桌面和指定模型发送采用桌面端的 NEXT_INVOCATION。后台任务会继续运行。前台任务中的补充文字通过下一次 PreInvocation 生效。
- 选择「排队」才使用 WHEN_IDLE。手机可管理电脑端尚未投递的消息，以及 Antigravity 已接收且仍在等待空闲的消息。手机和电脑端都要更新，旧版本会隐藏管理按钮。
- 桌面端已接收的消息必须匹配原对话、用户消息、操作编号、正文与发送回执。适配器只读桌面端的待投递记录，通过原生接口取消。立即发送会先校验模型和附件，确认撤回成功、原对话未推进后，用原操作编号提交。两步之间如果连接中断，请先核对原对话和草稿。不会自动重试。
- 取消排队只处理选中的消息，不会停止正在执行的任务。升级不会自动重发旧消息。

## 在管理器启用或关闭

安装包默认关闭。安装后，在 AgentRelay 托盘菜单选择「让手机控制 Antigravity」并确认，即可授权同一个 Windows 用户下的 Antigravity 桌面会话。勾选后再次点击就会关闭。无需逐个填写项目 UUID。

也可在 Windows 安装目录的 `tools\antigravity` 中运行相同命令：

```powershell
powershell.exe -NoProfile -File .\windows-setup.ps1 -Action Plan -Global
powershell.exe -NoProfile -File .\windows-setup.ps1 -Action Enable -Global
powershell.exe -NoProfile -File .\windows-setup.ps1 -Action Status -Global
powershell.exe -NoProfile -File .\windows-setup.ps1 -Action Disable -Global
```

- `Plan` 只核对用户配置位置。首次启用需要 Antigravity 已经运行过并建立用户配置。源码运行可通过 `-NodePath` 指定本地 `node.exe`。
- `Enable -Global` 向 Antigravity 官方用户级 `~/.gemini/config/hooks.json` 合并一项 AgentRelay Hook，并登记一份用户级 Sidecar。网关状态位于 `%LOCALAPPDATA%\DeskDuo\AntigravityBridge`。用户级启用无需给各个仓库增加配置文件。
- 如果检测到旧版安装的单项目配置，启用时先撤销这份登记，移除该项目里由旧版添加的 Hook，再迁移到用户级登记。如果旧 Hook 已被外部修改，会保留其修改并报告冲突。
- 关闭或卸载时先撤销许可，再移除 AgentRelay 自己的 Hook、Sidecar 和网关登记。重新启用时不会复发上一次未完成的操作。其他用户 Hook、Sidecar 和本地对话记录保持可用。
- 开启后会分批核对本机保存的 Antigravity 桌面会话。2.37 的原生程序只提供按 ID 查询，所以先从桌面数据目录的文件名取得候选 ID，再通过官方只读元数据命令核对项目和工作区。没有落盘的会话会在保存后出现，首次索引时列表会逐批填充。CLI、IDE 和云端任务有各自的记录来源。 [Google Sidecars](https://antigravity.google/docs/sidecars/#agentapi)
- 会话列表优先使用 Antigravity 的原生标题。适配器以只读方式从桌面会话摘要按已核实的会话 ID 和项目取标题，缺少时再读首条用户正文。
- 尚未观察到执行事件的旧会话按空闲外观显示。只有 `nativeRevision` 有值时，手机才能用 `native` 模式把普通消息交给 Antigravity 原会话。引导、排队和下一步停止需要该轮的真实状态。观察到的运行连续 15 分钟没有 Hook 活动时，清除运行标签和操作标识。

## Windows 安装包构建

```powershell
powershell.exe -NoProfile -File .\tools\antigravity\windows-package.ps1 -Makensis '<makensis.exe>' -NodeRuntime '<包含 node.exe 和 LICENSE 的目录>'
```

打包器使用现有 Windows 托盘和网关构建，并在独立临时目录加入 Antigravity 生产脚本和说明。可用 `-PrepareOnly` 生成用于核查的暂存源码。构建过程不会启用本机的 Antigravity 连接。

## 离线验收

写入回归使用临时文件、合成 Hook 和假原生可执行文件，以 UTF-8 字节核对 Windows argv 和 Hook 输出。在仓库根目录运行：

```powershell
node --test tools/antigravity/bridge.test.mjs tools/antigravity/native-metadata.test.mjs tools/antigravity/catalog.test.mjs
python -B -m unittest discover -s tools/antigravity -p test_qa_setup.py
powershell.exe -NoProfile -File tools/antigravity/test-windows-setup.ps1
```

## 临时登记

以下步骤仅适用于用户已授权的测试项目。实际登记前，在 `%TEMP%` 创建一个名为 `deskduo-ag-qa-<独有后缀>` 的目录，在其下使用两个同级目录分别放测试项目和本地网关工作目录。测试项目须已用 Antigravity 创建并取得项目 UUID。环境需要 Windows、Node.js 和 Python。

```powershell
python -B tools/antigravity/qa-setup.py install --project-id <测试项目UUID> --project-name "DeskDuo QA" --workspace <测试项目目录> --state-dir <本地状态目录> --seconds 1800
```

命令输出配置文件路径后保持进程运行。在独立的网关测试进程中将 `DESKDUO_ANTIGRAVITY_CONFIG` 指向该文件。Hook 只读取与明确指定的项目根目录完全匹配的事件。宿主若已完成某个历史任务，需有新的真实 Hook 回报才能更新该会话运行状态。

按 Ctrl+C 或等待租约结束即可自动卸载。登记进程异常退出时可单独移除自己的登记：

```powershell
python -B tools/antigravity/qa-setup.py uninstall --config <本地状态目录>/config.json
```

Google 要求在其全局配置中启用临时 Sidecar。租约结束会删除该唯一键和相应清单。项目 Hook 合并至测试项目的 `.agents/hooks.json`，卸载时仅移除本桥写入的配置。若配置同时有其他编辑，则保留这些改动。本地工作目录保留操作结果供验收，宿主自己的运行日志目录也按产品默认保留。

## 发送与回执

- Windows 0.6.1 直接调用桌面安装目录里的 `language_server.exe agentapi`。宿主若提供独立的 `agentapi.exe`，也可直接使用。空闲和排队发送用参数数组传递完整文本，支持中文、emoji、换行、引号、百分号及符号。未找到原生发送程序时，消息留在草稿，旧批处理入口仅可用于只读会话元数据查询。
- 正文大小受 Windows 原生命令行限制。适配器对包含程序路径、参数和终止符的完整命令行计算 32,767 个 UTF-16 代码单元上限，超出时返回错误并保留草稿。Google 的 Sidecar 文档未列出可用的文件或 stdin 参数。 [Windows CreateProcessW](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-createprocessw) · [Google Sidecars](https://antigravity.google/docs/sidecars/#agentapi)
- Hook 在同一执行链的下一次模型调用前校验 `revision`，每次只处理一条补充。任何 `Stop` 都结束该执行链，即使宿主仍有后台任务。
- 可选的 `qaModelGuard` 配置仅用于有额度限制的苹果→橙子验收。它绑定单个 `conversationId` 和已获授权的 `model`。Hook 在首两次模型调用前核对原生模型名称，并且只允许读取不超过 512 字节的项目 `README.md`。若模型或调用次数不符合则在调用前结束。是否启用可从隔离目录里的 `qa-model.jsonl` 核对。
- 真实核查时，桌面选择器所显示的档位未必是 Sidecar 注入消息实际使用的档位。以 Hook 的原生模型记录为准。已被宿主接收的消息可能在第一次执行停止后再次进入调度。验收驱动会继续核对 `Stop(fullyIdle=true)`。输出 `guardQuiescent:false` 时，保留仍生效的试验租约，先核对桌面会话和待处理消息。
- 一旦本机接手某个操作 ID 就写入消费凭据。响应不明确时仅核对，恢复后不再重发。日志只记录会话 ID、事件和时间，程序输出不写入消息正文。私下保留的本机请求状态含用户输入，请存放在专用 Windows 用户的私有临时目录。
- 正式产品的停止命令仍不可用。测试会话可用时优先继续复用；清理以产品官方归档接口为准。

