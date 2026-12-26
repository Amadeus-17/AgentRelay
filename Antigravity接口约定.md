# AgentRelay Antigravity 手机端接口约定 v1.3

Windows 网关通过 Google 官方 Sidecar 向原 Antigravity 会话发消息，Hooks 提供运行状态和同轮补充入口。Windows 0.6.2 的用户级授权见本文末尾。手机复用现有的双窗配对、鉴权和连接。

v1.3 增加 Windows Sidecar 与网关之间的本机文件协议。运行状态、模型、停止和待处理交互各自声明能力，沿用下文 v1.2 的手机回退流程。实机验收状态见「v1.3 本机协议」。

## 通用约定

- HTTP 前缀为 `/api/providers/antigravity`，使用已有网关会话 Cookie。响应均为 JSON。时间统一用 ISO 8601 UTC。原生会话 ID 为 UUID，项目 ID 视为不透明字符串。手机按「电脑 + provider + 会话 ID」保存选中项、草稿和分页状态。
- Windows 端通过 `DESKDUO_ANTIGRAVITY_CONFIG` 读取专用测试项目的登记文件。模板、临时登记与卸载步骤见 [Windows 适配器说明](tools/antigravity/README.md)。
- 正式 Windows 安装版默认从 `%LOCALAPPDATA%/DeskDuo/AntigravityBridge/config.json` 发现用户明确授权的范围。撤销安装许可后，网关停止读取和写入。
- 手机保持现有 `/ws` 连接与同步握手。轮次、权限和发送结果以原会话观测为准。显示超时或「结果待核对」时，先读历史和操作状态。同一个 `opId` 可用于查询结果，不能用于重新提交一条消息。
- 下列 JSON 全是合成示例。服务端会拒绝未授权的范围和未经核实的目标。

## 服务与能力

`GET /api/providers/antigravity/status`

```json
{
  "provider": "antigravity",
  "status": "ready",
  "capabilities": {
    "list": true, "history": true, "send": true, "steer": true,
    "queue": true, "stopNext": true, "stop": false,
    "createConversation": true, "setModel": false, "approve": false
  }
}
```

`status` 为 `ready`（已登记可用的项目及桥）、`offline`（已登记，最近无法访问）或 `unconfigured`（尚无登记）。`steer:true` 表示适配器具备项目 Hook 能力，当前会话是否允许提交以列表的 `canSteer` 为准。HTTP 404 也可能表示连接的是尚无此路由的旧网关。HTTP 401 由原网关鉴权返回。

### 新建、模型和审批

- 「+」只在 `capabilities.createConversation:true` 时显示，使用下方按项目新建接口。真实 Windows 2.37 官方 Sidecar 已确认收到宿主上下文，官方 `ConversationService.CreateConversation` 已将一条测试会话建入指定项目。已有会话的 `send-message` 没有模型参数。 [Google Sidecars](https://antigravity.google/docs/sidecars/#agentapi) · [Google Antigravity App 更新记录](https://antigravity.google/docs/changelog/#v2350)
- 对话页用 `GET /conversations/<id>/usage` 的 `model`、`observedAt` 和 `lastInvocation` 显示最近一次已完成调用的模型、时间和 Token 数。`capabilities.setModel:false` 针对已有会话。新建时手机默认使用 Claude Sonnet 5.5 Medium，并从最近 12 条已加载会话读取实际观察过的模型 ID。Windows 本机全局登记可从官方 `agy usage --json` 只读取得本机登录账号的 5 小时和每周额度。 [Google Sidecars](https://antigravity.google/docs/sidecars/#agentapi) · [Google 本机登录说明](https://antigravity.google/docs/install/)
- v1.2 兼容路径使用 `capabilities.approve:false`。官方 Hook 在工具执行前触发，不能单凭 `PreToolUse` 后的停顿断定在等审批。只有状态事件明确返回 `waiting` 才显示「请在电脑上处理」，也可由用户在 Google 官方远控页处理。v1.3 的原生交互能力以实机验收结果为准。 [Google Hooks](https://antigravity.google/docs/hooks/#pretooluse) · [Google Remote Control](https://antigravity.google/docs/remote-control/)

#### 选择项目和发送首条消息

`GET /api/providers/antigravity/projects` 只列出当前已验证可选的本机桌面项目，包含尚无会话的项目。示例返回：

```json
{"provider":"antigravity","data":[{"id":"10000000-0000-4000-8000-000000000001","name":"示例项目"}]}
```

用户选择项目时在手机上保留本地草稿。首次点发送时才调用 `POST /api/providers/antigravity/projects/<projectId>/conversations`：

```json
{"opId":"30000000-0000-4000-8000-000000000011","text":"只回复：好","model":"claude-sonnet-5-5-medium"}
```

手机发送用户选择的模型 ID。省略 `model` 时，AgentRelay 指定 Claude Sonnet 5.5 Medium。HTTP 202 返回下列操作，待处理时 `conversationId` 为 `null`：

```json
{"provider":"antigravity","opId":"30000000-0000-4000-8000-000000000011","mode":"create","projectId":"10000000-0000-4000-8000-000000000001","conversationId":null,"status":"pending"}
```

用现有 `GET /operations/<opId>` 或 `provider/antigravity/operation/changed` 核对。`status:"applied"` 时 `conversationId` 为新建的原生会话 ID。手机可刷新列表并按该 ID 进入会话，Sidecar 正在发现新会话时可稍后重读。重复提交相同 `opId` 和内容返回原操作。结果为 `unknown` 时保留草稿并等用户核对，切勿换新 ID 自动再建。不是可选项目时返回 404，宿主能力未就绪时返回 503。

## 列出会话

网关可在列表、历史和状态事件中附带 `runtime` 与 `queuedOperation`。旧版网关可以省略这两个字段。

- `runtime.startedAt` 是当前运行从已核实宿主事件得到的起始时间，未知时为 `null`。`lastEvent` 只包含已观测的事件类型、时间，以及可用时的 `stepIndex`。后台任务仍运行时，收到 Stop 事件不等于整轮结束。
- `queuedOperation` 是绑定原会话和轮次的待处理记录，只包含操作 ID、轮次、创建时间、到期时间和状态。写入收到桌面回执或到期后将该字段清空为 `null`。历史及列表接口不附带队列正文。手机仅在操作 ID 与本机待处理记录一致时显示草稿正文。

`GET /api/providers/antigravity/conversations?limit=30&cursor=<nextCursor>`

首次省略 `cursor`。按最近更新时间倒序。历史项目模式列出 Hook 已观察到的会话。全局模式列出官方元数据核实的本机目录。标题优先使用匹配同一会话和项目的桌面原生标题，其次读取历史开头的第一条可见用户正文。两者都缺失时使用「Antigravity 会话」。示例：

```json
{
  "provider": "antigravity",
  "data": [{
    "id": "20000000-0000-4000-8000-000000000001",
    "title": "核对测试文档",
    "project": {"id": "10000000-0000-4000-8000-000000000001", "name": "示例项目"},
    "updatedAt": "2026-12-02T07:15:00.000Z",
    "status": "running",
    "revision": "40000000-0000-4000-8000-000000000001",
    "canSteer": true
  }],
  "nextCursor": null
}
```

手机状态为 `idle`、`running`、`waiting`。仅 `running` 和 `waiting` 显示标签。旧网关返回 `unknown` 时，手机也按空闲的样式显示，保留原发送模式判断。最近 15 分钟有匹配的 Hook 活动可显示为 `running`。正式结束前失去近期活动证据时，网关推送空闲外观并清除写操作标识。`waiting` 保留给可核实的桌面操作等待。`revision` 为不透明字符串。即使显示空闲，`revision:null` 也表示没有可用于空闲写入的已知轮次。收到状态事件后合并快照，重连时重新读取列表。

## 读取消息

`GET /api/providers/antigravity/conversations/20000000-0000-4000-8000-000000000001/messages?limit=40&before=<nextCursor>`

首次省略 `before` 读取最近一页。每页在数组内按时间从早到晚，较早页插入最前。`nextCursor:null` 表示已到开头。用 `id` 去重。状态、`revision` 和 `canSteer` 与会话摘要含义相同。

```json
{
  "provider": "antigravity",
  "conversationId": "20000000-0000-4000-8000-000000000001",
  "status": "idle",
  "revision": "40000000-0000-4000-8000-000000000002",
  "canSteer": false,
  "items": [
    {"id": "step:18", "kind": "user", "text": "只告诉我文件名", "createdAt": "2026-12-02T07:14:50.000Z"},
    {"id": "step:19:settings", "kind": "systemNote", "text": "模型切换为 Claude Sonnet 5.5 (Medium)", "createdAt": "2026-12-02T07:14:51.000Z"},
    {"id": "step:20", "kind": "assistant", "text": "README.md", "createdAt": "2026-12-02T07:15:00.000Z"}
  ],
  "nextCursor": "opaque-before-step-18"
}
```

`kind` 为 `user`、`assistant` 或 `systemNote`。`<USER_REQUEST>` 只返回正文。网关识别宿主的模型切换时返回一行 `systemNote`，客户端以系统小字显示。同一步里的用户正文和设置提示各有独立 ID，分页时放在同一页。其他宿主内部块、调试字段和未经确认的系统消息不进入历史。`createdAt` 缺失时为 `null`。官方发送产生的 `SYSTEM_MESSAGE` 只有与同一会话的网关操作对应时才投影为原始用户正文。

## 发送或运行中补充

`POST /api/providers/antigravity/conversations/20000000-0000-4000-8000-000000000001/send`

```json
{
  "opId": "30000000-0000-4000-8000-000000000001",
  "mode": "steer",
  "revision": "40000000-0000-4000-8000-000000000001",
  "text": "改为只回复橙子"
}
```

- `mode:"idle"` 用于空闲发送，传最新的空闲 `revision`。
- `mode:"steer"` 用于运行中补充，要求 `canSteer:true`。项目 Hook 在**原执行链的下一次模型调用前**引入补充文字。若任务已结束或切换执行链，补充不会送到下一轮。请在界面用「下一步引导」或说明实际送达时机。
- Windows 0.6.1 的空闲和排队发送通过原生参数数组，中文、emoji、换行、引号和常规符号原样传递。缺少原生发送程序时返回 `native_sender_unavailable`；Windows 完整命令行超限时失败并保留草稿。Hook 引导通过 JSON 传递同样的正文。
- HTTP 202 表示本机开始处理，并非模型已收到。操作状态可由事件更新或通过 `GET /api/providers/antigravity/operations/<opId>` 查询。单个操作的返回格式一致：

```json
{
  "provider": "antigravity",
  "opId": "30000000-0000-4000-8000-000000000001",
  "conversationId": "20000000-0000-4000-8000-000000000001",
  "mode": "steer",
  "status": "pending"
}
```

`status` 为 `pending`、`accepted`（官方 CLI 确认接受）、`applied`（原会话或 Hook 已确认）、`state_changed`、`unknown` 或 `failed`。同一个 ID 配相同请求返回现有操作。目标或内容不同会返回 409。发送前发现运行状态已经变化，也返回 409。错误格式如 `{"error":{"code":"state_changed","message":"电脑上的任务已变化，草稿已保留。"}}`。未知目标 404，适配器未配置或桥不可用 503。

旧版兼容路径交付 `stop:false`，直接停止请求返回 HTTP 501。手机可在 `canStopNext:true` 时提交下文的 `how:"next_invocation"`，由 Hook 在下次模型调用前停止。原生停止尚不可用时，请在 Antigravity 桌面端中断当前工具调用。

## WebSocket 更新

沿用已有握手和顺序编号。收到状态事件可更新会话状态；`historyChanged:true` 表示应重读最近一页。重新连接后先拉当前快照，按消息 ID 合并。

```json
{
  "type": "event",
  "method": "provider/antigravity/conversation/changed",
  "provider": "antigravity",
  "params": {
    "provider": "antigravity",
    "conversationId": "20000000-0000-4000-8000-000000000001",
    "status": "idle",
    "revision": "40000000-0000-4000-8000-000000000002",
    "canSteer": false,
    "historyChanged": true
  },
  "epoch": "synthetic-gateway-epoch",
  "sequence": 12
}
```

`method:"provider/antigravity/operation/changed"` 的 `params` 为上节的操作返回对象。本版事件只携带状态和标识。正文继续走分页接口。

## 能力验证

| 能力 | 当前验证 |
|---|---|
| Sidecar 在 Antigravity 独立 App 2.37.0 加载，按 ID 在原会话续聊 | 已通过 |
| 项目 Hooks 观察会话 ID 和调用次序 | 已通过 |
| 同一执行链的下一次模型调用前补充 | 已通过。对照答苹果，引导组在同一执行链的第二次模型调用前收到补充并答橙子 |
| 读取已知测试 ID 的原生结构化历史 | 已读取真实已知测试 ID。分页、跨会话游标拒绝及内部内容过滤已通过合成验收。旧历史发现范围未验证 |
| 同一双窗连接下的状态推送 | 合成和 Windows 2.37.0 真机通过。使用真实的网关鉴权、`/ws` 分发和事件日志。在隔离端口验证断线期间的状态与回执补放 |
| Windows 网关到 Sidecar 和 Hook 的完整链路 | 分别用模拟宿主和 Windows 2.37.0 验收。真实隔离网关以 Sonnet 5.5 Medium 验证同原 ID 续聊和同轮答橙子。Android 真机联调待验收 |
| 立即取消、审批、模型设置、额度和逐 token 输出 | 当前未接通，区别于 0.6.0 的下一步终止和用量读取 |
| 所有历史会话的枚举、通过官方程序接口归档 | 未验证。测试优先复用记录过的测试 ID。无法安全归档时记录保留状态，仅使用官方接口清理 |
| 官方新建到指定项目 | Windows 2.37 已通过。使用 `ConversationService`，创建后由 `GetConversation` 核对原生 ID 和项目。真实首条消息仅一次，明确指定 Claude Sonnet 5.5 Medium |

## Windows 0.6.0 增量接口

新版宿主在 `/status` 中按实际版本额外宣布 `queue`、`stopNext`、`attachHistory`。收到能力时再显示对应操作。`stop:false` 仍代表当前适配器不支持立即中断桌面当前工具调用。需要等待的操作使用原来的操作回执接口。

| 接口 | 合成请求体 | 结果与限制 |
|---|---|---|
| `POST /conversations/<id>/send` | `{"opId":"30000000-0000-4000-8000-000000000001","revision":"40000000-0000-4000-8000-000000000001","mode":"queue","text":"本轮结束后提醒我"}` | 返回 202 和 `mode:"queue",status:"pending"`。每个原运行版本只收一条队列，最多保留 30 分钟。只有该运行版本完全空闲后才发到原会话。如果桌面已进入另一轮，回执为 `state_changed`。 |
| `POST /conversations/<id>/stop` | `{"opId":"30000000-0000-4000-8000-000000000002","revision":"40000000-0000-4000-8000-000000000001","how":"next_invocation"}` | 返回 202 和 `mode:"stop_next",status:"pending"`。官方 Hook 在下一次模型调用前接受终止时，回执为 `applied`。需要立即停止时使用桌面端。 |
| `POST /conversations/attach` | `{"opId":"30000000-0000-4000-8000-000000000003","conversationId":"20000000-0000-4000-8000-000000000001"}` | 返回 202 和 `mode:"attach",status:"pending"`。官方只读元数据确认项目归属后，原 ID 出现在列表中。失败时不读取该会话正文。 |
| `GET /conversations/<id>/usage` | 无 | 返回 `provider`、`conversationId`、`model`、`observedAt`、`lastInvocation`、`contextUsage:null` 和 `quota`。三种 Token 数是最近已结束调用的计数。额度可用时，`quota` 包含 `observedAt` 和 `bars`，每条有 `label`、`minutes`、`usedPercent` 及可选的 `resetsAt`（Unix 秒）。`quota:null` 表示额度未读取。 |
| `GET /quota` | 无 | 工作台账户额度入口，返回 `{"provider":"antigravity","quota":null}` 或与对话用量接口相同的额度对象。依赖配对和本机全局授权。旧网关缺少此路由时，安卓使用对话列表中已加载的会话调用旧用量接口读取同一账户额度。 |

会话状态可额外带 `canQueue` 和 `canStopNext`。当宿主在观察到的执行后发出 `Stop(fullyIdle=true)`，状态包含 `completion:{"revision":"40000000-0000-4000-8000-000000000001","endedAt":"2026-12-02T07:16:00Z","outcome":"finished"}`。Android 可按「电脑 + provider + 会话 ID + completion.revision」去重。原生结果不明确时 `outcome` 为 `unknown`，另外支持 `cancelled`、`failed`。审批、提问和立即中断仍可在 Google 官方远控页操作。官方公开的 Sidecar 发送接口未说明模型覆盖、逐 token 输出或原生额度读取。[Google Remote Control](https://antigravity.google/docs/features/#remote-control) · [Google Sidecars](https://antigravity.google/docs/sidecars/#agentapi) · [Google Hooks](https://antigravity.google/docs/hooks/#stop)

## Windows 0.6.2 全局启用

安装默认关闭。用户可在 Windows 托盘菜单勾选「让手机控制 Antigravity」，一次授权当前 Windows 用户的本机桌面会话。全局 Hook 合并到 `~/.gemini/config/hooks.json`。关掉开关或卸载时撤销许可，只移除双窗登记的项目。 [Google 用户级 Hooks](https://antigravity.google/docs/hooks/#managing-hooks-in-the-antigravity-app)

- 全局下 `GET /status` 增加 `scope:"global"`、`indexing` 以及 `capabilities.nativeSend`。会话列表也返回 `indexing`。第一次打开时由 Sidecar 分批找到并通过官方只读元数据确认所有已落盘的桌面会话。桌面原生工具没有全量列表命令，候选 ID 来自桌面的 `brain` 和 `conversations` 目录名，适配器不会打开对话数据库。
- 每条会话保留原 `id`，从原生元数据得到 `project.id`、`project.name`、可用时的 `project.workspace` 和 `project.workspaces`。没有项目的本机会话用 `project.id:"antigravity-unassigned"`。暂未落下正文的会话可用 `hasHistory:false` 表示。工作区字段仅提供可解析的本地文件夹路径。
- 对于没有近期运行证据的旧会话，按空闲外观显示。若 `revision:null` 且 `nativeRevision` 有值，可用 `POST /conversations/<id>/send` 提交 `{"opId":"30000000-0000-4000-8000-000000000004","mode":"native","revision":"20000000-0000-4000-8000-000000000001","text":"继续原来的工作"}`。结果仍为 202 和统一操作回执。Antigravity 自己决定处理时机。若没有可用的发送标识，等用户真正发送时再提示并保留草稿。运行中的操作按 `canQueue`、`canSteer`、`canStopNext` 判断。停止属于「下次调用前停止」，引导属于「下一次模型调用前补充」。
- 索引状态改变、现有标题更新或发现会话已删除时，手机可用 `provider/antigravity/catalogue/changed` 事件重新拉取列表。新增项仍通过 `conversation/changed` 通知。已安装的旧手机客户端要接入 `nativeRevision` 才能向没有运行记录的旧会话普通发送。

## v1.3 本机协议

### 传输与能力

- 已授权的 Windows Sidecar 使用宿主提供的本机连接读取或操作原生会话。网关继续通过登记目录下的 `requests/<opId>.json`、`claims/<opId>` 和 `receipts/<opId>.json` 与 Sidecar 交换数据。连接信息和认证材料只留在 Sidecar。手机继续使用已有的配对、HTTP 和 WebSocket。
- Sidecar 只接受授权范围内、已经核实属于桌面宿主的会话。提交前重新核实登记、期限、会话和原生状态。每个操作 ID 只执行一次。超时或响应丢失记作 `unknown`。重连或超时后先核对原生状态。同一操作可查回执，手机不能自动用新 ID 重发。
- 心跳的 `nativeControls:1` 表示本机已加载 v1.3 的 Sidecar 操作协议。`/status` 和会话按钮仍按逐项验收结果开放。收到写入 `accepted` 后，应核对同一会话的实际模型、等待项或运行状态再显示完成。
- 兼容实现参考了 Multigravity 的原生会话状态、模型和交互投影。AgentRelay 使用现有已登记 Sidecar 的本机授权，不启用 DevTools。 [Multigravity 源码](https://github.com/GHSaiMo/antigravity-mobile/tree/5051343bad9d16fec7a59fac0ba7bca49f6988e9) · [MIT 许可](https://github.com/GHSaiMo/antigravity-mobile/blob/5051343bad9d16fec7a59fac0ba7bca49f6988e9/LICENSE) · [Google Sidecars](https://antigravity.google/docs/sidecars/#agentapi)

### 请求与回执

下表为正在接入的协议。每条请求包含 UUID `opId`、已经核实的 UUID `conversationId`、`mode`、`revision`、`text`、UTC `createdAt` 和 `expiresAt`。这五种新模式的 `revision` 等于 `opId`。`stateToken` 是另一个字段，来自最近一次原生状态读取，用于核对要操作的运行状态。调用方可保存它等候确认，不自行生成或解析。读取和非消息动作的 `text` 为空字符串。

| `mode` | 额外输入 | 处理和结果 |
|---|---|---|
| `native_models` | 无 | 读取宿主可用模型列表。`result` 为 `{models:[{id,label,supportsThinking?,maxTokens?,quota?:{remainingFraction?,resetTime?}}],defaultModelId?}`。列表保持宿主可验证的顺序，缺失的额度信息不补零。读取不会启动模型任务。 |
| `native_pending` | 无 | 读取指定会话的 `runState`、`stateToken` 和 `interactions`。交互仅包含当前可核实和已验证支持的项目。读不到状态写入失败或结果不明，界面不能据此推断空闲或没有待审批。 |
| `native_model_send` | `model`、`text`、`stateToken` | 把显式选择的模型绑定到一次原会话的新消息。提交前核对模型仍在宿主列表中和原生状态仍匹配。此模式不把正在运行的轮次改成另一模型。 |
| `native_cancel` | `stateToken` | 仅向原会话的已确认运行发出停止请求。后台任务原样交由宿主管理。受理后再刷新原生状态，用于确认执行是否停止。 |
| `native_interact` | `interactionId`、`decision` | 仅处理用户明确确认的当前等待项。提交前重读并比对同一会话、轨迹和步骤，避免审批已变化或已解决的旧项目。手机只显示已经验证的交互类型。 |

读取的合成请求与结果如下。`pending`、`accepted`、`applied`、`state_changed`、`unknown`、`failed` 继续使用现有回执含义。原生读取结果通过 `result` 返回。未完成、失败或无法核实的回执不能用来开放写操作。

```json
{
  "opId": "30000000-0000-4000-8000-000000000013",
  "conversationId": "20000000-0000-4000-8000-000000000001",
  "mode": "native_pending",
  "revision": "30000000-0000-4000-8000-000000000013",
  "text": "",
  "createdAt": "2026-12-02T07:15:00.000Z",
  "expiresAt": "2026-12-02T07:15:20.000Z"
}
```

```json
{
  "opId": "30000000-0000-4000-8000-000000000013",
  "status": "applied",
  "result": {"runState":"running","stateToken":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","interactions":[]}
}
```

交互只取有结构化待处理内容的当前等待步骤。步骤偏移需转换成原生轨迹的绝对位置。投影 `id` 对应提交用的 `interactionId`，为 64 位小写十六进制 SHA-256 字符串，绑定同一轨迹、步骤和待审核内容。已离开等待状态或待审核内容变化后，旧 ID 失效。

下列是预定的最小交互形状。客户端仅在对应写入已验收、能力已开放时才提供提交按钮。

| `kind` | 投影中的显示字段 | 用户 `decision` |
|---|---|---|
| `permission` | `{id,kind,action,target,description?,canAllow}` | `{allow:true}` 或 `{allow:false}`，只作用于这次等待。`canAllow:false` 时不显示允许。 |
| `run_command` | `{id,kind,commandLine}` | `{allow:true}` 或 `{allow:false}`，只作用于显示的命令。 |
| `ask_question` | `{id,kind,questions:[{question,isMultiSelect,options:[{id,text}]}]}` | `{responses:[{selectedOptionIds,writeInResponse?,skipped?}]}`，按原问题顺序逐题回答，或用 `{cancelled:true}` 取消。`selectedOptionIds` 只能使用相应题目的选项 ID。 |

### 实机验收边界

| 项目 | 目前证据 |
|---|---|
| 模型目录 | Windows 2.37 的 Sidecar 只读验证通过。`GetAvailableModels` 返回 34 条原始模型记录，以及宿主排序和默认模型索引。手机可选项仍以投影后的目录为准。 |
| 下一条消息指定模型 | 已实测。在同一个 `DeskDuo-AG-Test` 对话从 Sonnet 5.5 Medium 切到 Low，原生历史确认此次回答实际使用 Low。此后以 Medium 发出的测试轮次也继续进入同一会话。 |
| 读取并回答提问 | 已实测。Sidecar 读到唯一 `ask_question` 等待项，按原生选项 ID 提交。再次读取时等待项已消失，桌面继续执行至结束。 |
| 命令和权限审批 | 本机 2.37 字段和离线待处理步骤测试已核对。真实的短命令测试没有形成可审批的等待项，尚无实机审批写入证据。 |
| 立即停止 | 本机 2.37 字段与按当前执行轮次校验的离线测试通过。真实短任务在检查时已结束，立即停止未完成实机写入验证。v1.2 的 `stop_next` 继续表示下次模型调用前停止。 |

这份约定不开放自动审批、持久授权、编辑命令、任意原生请求体、任务后台进程强制终止或尚未核对的交互子类型。需要处理未支持的桌面交互时，继续引导用户在 Antigravity 桌面端处理。

