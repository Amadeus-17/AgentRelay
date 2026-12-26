# Amadeus 能否担任 AgentRelay 的总管家

**调研与迁移可行性报告 · 2026-12-26 · Windows Gateway + Android**

## 决策摘要

**建议立项，先做方案 A，再按需要叠加方案 B。** 保留 AgentRelay 对四端的连接和写入控制。Windows Gateway 负责聚合、查证、确认和派发，Android 负责对话、目标选择、原文跳转和可选表情语音。开源 Amadeus 项目最值得借鉴的是角色呈现、播报节奏、记忆分层与授权界面。整体移植会重复部署会话系统、模型和权限管理，还得重新接通现有四端。

| 用户希望问或做的事 | 可交付程度 | 首版明确边界 |
|---|---|---|
| “今天哪些在跑，哪些等我，交付了什么？” | 高。四端已有列表、部分实时事件和工作台 | 逐端显示最后同步时间、覆盖范围和未知状态。可核验的原生审批主要来自 Codex 与 Antigravity。ChatGPT 仅见当前桌面暴露的信息 |
| “在指定项目新开一条，或接着上次那条做” | 有条件可行。四端都找到新建和续聊代码 | 先展示目标和完整正文，再点确认。Codex 分两次调用，Antigravity 依赖安装能力，Claude 新建要等原生 ID，ChatGPT 切页会打扰桌面。任何未确认送达的操作都不自动重发 |
| “上次实验究竟是多少，改了哪里，依据呢？” | 已覆盖文本可做，不能承诺四端全量历史 | 关键词和摘要只找候选，按原会话回查。缺原话、缺可信时间或指标条件不符时拒报确定数值。对话中的自述只证明有人这样说过 |

**建议首批默认值**为本地只读、手选项目、最近 7 天、无云端推理、无后台切页、无自动审批。汇总先用事件和原话摘录。若需要理解自由口语、跨多条记录归纳，再启用一个有预算上限的独立模型接口。坚持零新增模型账单时，保留检索、模板答复、表单化调度和语音输入，接受自由问答能力受限。

### 证据范围与阅读方式

- 本地依据为 `D:\codex_use\paper2ppt\agentrelay-claude-relay` 当前工作树。基准 HEAD 为 `202cb57e7a302966574ca9b97c6841eb96d55022`，有大量既有修改和未跟踪文件，包括部分智能体适配器和语音代码。下文是相对此报告的**工作树行号链接**，单独检出该提交不能还原全部内容。第 2 部分写现状，第 3、4 部分的目录、接口、预算和工期均为建议。
- 只读核对源码、路由、客户端调用和远端公开说明，另做了一个合成文本的内存检索试验。未读取个人会话正文、凭据或实验文件，未运行服务、安装候选项目、操纵已登录桌面或发送测试消息。部署拓扑按需求及仓库脚本分析，未验证线上实例。源码的页大小、轮询周期和超时均不能当作实测延迟。
- [1. 代表性项目与授权](#ecosystem) · [2. 四端基座](#foundation) · [3. 融合设计](#design) · [4. 路线与验收](#roadmap)

<a id="ecosystem"></a>

## 1. GitHub 开源生态和可迁移边界

检索覆盖 `Amadeus`、`Kurisu`、`Makise Kurisu`、`牧濑红莉栖`、`Steins;Gate 0` 与 Android、Live2D、voice、LLM、memory、tools 等组合。筛掉同名旅行服务、纯同名库及无独立价值的重复分支。共选 **13 个样本**，含公开可读但未见许可的对照项目和一个语音组件。仓库链接同时是 Star、代码树、许可标志及功能描述的核验入口。功能以作者文档为准，没有据此推定已在本机跑通。

**时间口径。** Star 为检索时 GitHub 页面显示值，保留 `1.1k` 等原有精度。活动列标明证据类别，优先采用 Releases 的版本及附件时间、作者停更声明，或可见提交和 GitHub Topics 的 Updated。网页快照刷新时间不同，Updated 不能当作最后一次代码提交，有日期的记录仅表示能核实到该活动。未声明表示可见根目录和说明未见明确许可。表中的“可复用”仅指核对具体文件归属、版本、许可和依赖后，可取独立代码片段。

文中 LLM 指大语言模型，ASR 指语音转文字，TTS 指文字转语音，MCP 是应用接入外部工具的一种协议。Live2D 用参数控制二维角色，静态立绘方案只切换预制图片。两者都可以只接收播放和状态信号。

### 1.1 经典客户端、立绘和过渡型项目

| 仓库与 Star | 代码许可、语言和技术栈 | 可核验活动 | 核心能力及取舍 |
|---|---|---|---|
| [Yink/Amadeus](https://github.com/Yink/Amadeus) · 1.1k | GPL-3.0，Java、Android、Gradle | [master 可见提交](https://github.com/Yink/Amadeus/commits/master/) 2018-08-23，[主题页](https://github.com/topics/steins-gate)更新 2019-10-02 | 点按识音、长按循环台词、字幕、闹钟来电、动画和预设指令。[发行记录](https://github.com/Yink/Amadeus/releases)可见交互演进。**只借鉴**单手唤起与呼叫界面，老 Android 工程及游戏语音风险高，不推定支持音素同步 |
| [MCDFsteve/Amadeus-R](https://github.com/MCDFsteve/Amadeus-R) · 35 | 未见许可，Ren’Py、ChatGPT | [主题页](https://github.com/topics/steinsgate)更新 2024-04-07 | 用视觉小说引擎还原对话框并接入文字回复。**只借鉴**屏幕布局和说话节奏，跨引擎搬运成本高 |
| [EdVollmond/Amadeus-App](https://github.com/EdVollmond/Amadeus-App) · 14 | Apache-2.0，[Java/Gradle](https://github.com/EdVollmond/Amadeus-App/commit/e97a399)、Android、KoboldAI/Pygmalion | [beta1.1.3](https://github.com/EdVollmond/Amadeus-App/releases/tag/beta1.1.3) 的 [APK 时间](https://github.com/EdVollmond/Amadeus-App/releases/expanded_assets/beta1.1.3)为 2023-02-15 | 17 种表情 PNG、手动纠正表情、角色参数、历史与重生成。**可复用**经审查的原创映射逻辑，更适合在 React 重写资源表。别沿用公共下载目录和旧推理服务依赖 |
| [senkuuuuu/Amadeus](https://github.com/senkuuuuu/Amadeus) · 29 | MIT，Python、pygame、SpeechRecognition、DistilBERT、PyCharacterAI | [主题页](https://github.com/topics/steins-gate)更新 2025-07-28，主页 3 次提交，作者标为开发中 | 桌面通话、语音输入、按文本情绪选动画。**只借鉴**情绪到表现的转换。额外分类模型和固定窗口不适合手机，语音克隆在待办列表 |

### 1.2 现代助手、移动端和配套组件

| 仓库与 Star | 代码许可、语言和技术栈 | 可核验活动 | 核心能力及取舍 |
|---|---|---|---|
| [yyxcnasd/amadeus-for-dsh](https://github.com/yyxcnasd/amadeus-for-dsh) · 54 | [MIT](https://github.com/yyxcnasd/amadeus-for-dsh/blob/main/LICENSE)，JavaScript、Node、浏览器插件、Python、Live2D、Edge-TTS | [v2.4.6](https://github.com/yyxcnasd/amadeus-for-dsh/releases)，[主题页](https://github.com/topics/makise-kurisu)更新 2026-11-04 | 翻盖手机式面板、逐词时间加音量驱动嘴型、历史与事实抽取分开保存。**最贴近手机交互**。可审查复用 `plugin/src/client.js` 与 `plugin/web` 中独立逻辑。DSH 宿主、自动安装脚本和素材不带入 |
| [David131131/makise-kurisu-desktop-pet](https://github.com/David131131/makise-kurisu-desktop-pet) · 7 | MIT，JavaScript、Electron、DSH Web 插件 | [主题页](https://github.com/topics/makise-kurisu)更新 2026-08-27 | 两个视图共用 Agent 状态，区分空闲、工作、出错和离线。**可复用**经核权的独立状态映射代码。适合低开销表情版，图片另审，不能承担检索或派发 |
| [ai-poet/amadeus-system-new](https://github.com/ai-poet/amadeus-system-new) · 368 | 未见许可，Node.js、Vite/TS 配置、Electron、Python WebRTC | [提交页](https://github.com/ai-poet/amadeus-system-new/commits/main/)可见 2025-06-30，**作者在主页明确停更** | OpenAI 兼容推理、Whisper API、硅基流动合成、实时音视频服务。**只借鉴**前后端拆分，避免引入另一条实时通话链路。允许研究的描述不足以支撑产品再分发 |
| [FrancescoCaracciolo/Amadeus](https://github.com/FrancescoCaracciolo/Amadeus) · 91 | GPL-3.0，Markdown、提示词、Python 扩展，依托 Nyarch Assistant | [main 可见提交](https://github.com/FrancescoCaracciolo/Amadeus/commits/main/) 2026-07-06，更新 README | [配置指南](https://github.com/FrancescoCaracciolo/Amadeus/blob/main/README.md)区分用户记忆、作品台词与背景知识，支持 LivePNG/Live2D、可换语音和工具。**只借鉴**分层方式。这里是资源与配置集合，不能把宿主能力算成独立应用，也不能让作品语料参与实验问答 |
| [kirina77/Amadeus-mobile](https://github.com/kirina77/Amadeus-mobile) · 51 | AGPL-3.0，Android Java/JS、Gradle、Live2D | [Ver2.0](https://github.com/kirina77/Amadeus-mobile/releases) 2026-10-30，[附件清单](https://github.com/kirina77/Amadeus-mobile/releases/expanded_assets/Ver2.0) | 手机与电脑同步人格、记忆和语音的同名移动端对照。源码由 Release 提供。APK 约 920 MB、源码包约 3.6 MB，体积差异主要来自资源。**只借鉴**同步边界，未独立核验压缩包内容或角色授权 |
| [Akatosh6DW/Amadeus](https://github.com/Akatosh6DW/Amadeus) · 39 | [原创代码 MIT](https://github.com/Akatosh6DW/Amadeus/blob/main/LICENSE)，Python、PixiJS、Live2D、Rhubarb、GPT-SoVITS | [v1.1.1](https://github.com/Akatosh6DW/Amadeus/releases) 2026-11-01 | Windows 长期记忆、提醒、工具权限、语音和口型，区分失败与结果未知。**可审查复用**独立授权和回执逻辑。[素材说明](https://github.com/Akatosh6DW/Amadeus/blob/main/ASSETS_LICENSE.md)明确第三方资源边界。发行说明中完整程序约 5.64 GiB，不能当作内存数字 |
| [Code-Amadeus/Amadeus](https://github.com/Code-Amadeus/Amadeus) · 636 | [AGPL-3.0](https://github.com/Code-Amadeus/Amadeus/blob/main/LICENSE)，Python、Electron/React、PixiJS、SenseVoice/Qwen3-ASR、GPT-SoVITS | [v0.18.0-alpha.1](https://github.com/Code-Amadeus/Amadeus/releases/tag/v0.18.0-alpha.1) · [2026-11-28](https://github.com/Code-Amadeus/Amadeus/releases/expanded_assets/v0.18.0-alpha.1) | **最值得研究调度架构**。对话与任务分层、逐次权限、产物登记、Eidema 记忆、实际播放进度驱动表情。已有 Codex 接法，README 把直接 Claude CLI 列为未来项，Main Chat 也不能直接调用 MCP。**仅借鉴或独立评估**，仍是 Alpha，不能代替现有四桥 |
| [lucca3447/OpenAmadeus](https://github.com/lucca3447/OpenAmadeus) · 19 | AGPL-3.0，Python/FastAPI、React、Electron、SQLite FTS5 + sqlite-vec、ONNX | [v0.8.0](https://github.com/lucca3447/OpenAmadeus/releases/tag/v0.8.0) · [2026-12-22](https://github.com/lucca3447/OpenAmadeus/releases/expanded_assets/v0.8.0) | **最值得研究检索与资源隔离**。混合记忆、用户批准的 MCP 工具、可换形象、CPU 口型、Qwen3-TTS/Kokoro/Edge-TTS。作者说明社区模型本地载入。**只借鉴**。多运行时和持续渲染超出首版需要，原有记忆不能替代科研逐条取证 |
| [starryark/makise-kurisu-tts](https://github.com/starryark/makise-kurisu-tts) · 3 | 代码 Apache-2.0，Python、Qwen3-TTS 微调和评测 | [主题页](https://github.com/topics/makise-kurisu)更新 2026-10-30 | 配套语音研究，非完整助手。**可复用**基于自有授权数据的评测代码。作者在 [License 段](https://github.com/starryark/makise-kurisu-tts#license)明确区分代码、权重、数据和声音权利。排除角色音色包 |

**取样结论。** 若只安排三次原型评审，先看 DSH 的嘴型、Code-Amadeus 的审批和任务回执、OpenAmadeus 的记忆与外置资源。三者分别解决呈现、控制、检索的一部分。没有证据表明任何一个样本能原样接管本仓库的四种历史、原生写锁、通知静音和手机配对。

### 1.3 源码、人物形象和声音要分别核权

1. 本仓库根 [LICENSE](../LICENSE) 为 MIT。移入 MIT 代码要保留版权和许可声明，Apache-2.0 还要核对修改标记及适用的 NOTICE。GPL 代码并入并分发时要评估整体许可与对应源码义务。修改 AGPL 程序并让用户通过网络交互，还要评估第 13 条的源码提供要求。独立进程只降低技术耦合，不能自动免除义务。无明确许可的公开仓库只观察行为。参见 [MIT](https://opensource.org/license/mit)、[Apache-2.0 第 4 条](https://www.apache.org/licenses/LICENSE-2.0)、[GPLv3 第 5–6 条](https://spdx.org/licenses/GPL-3.0-only.html)、[AGPLv3 第 13 条](https://spdx.org/licenses/AGPL-3.0-only.html)和 [GitHub 的无许可说明](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/licensing-a-repository)。
2. **不能把原作的转载规则套到《STEINS;GATE 0》。** [Nitroplus 管理作品及咨询范围](https://www.nitroplus.co.jp/company/license/amateur/)明确把后者列为需咨询 MAGES. 的作品。其[转载指引](https://www.nitroplus.co.jp/company/license/reproduction/)对适用作品的图像再分发、加工和音源也有限制。没有取得逐项许可前，发布包、代码库、截图示例和更新源均不含原作立绘、Logo、对白库、原声音频、声优参考片段或仿声权重。个人本地使用只减少传播环节，不能代替授权。使用 Cubism 时另审 [Live2D SDK 发布及可扩展应用条款](https://www.live2d.com/en/sdk/license/)。
3. **交付原创建模或中性图标作为默认外观。** 个人可从 Android 文件选择器导入有权使用的纯数据包，存入应用私有目录，拒绝脚本、外链、越界路径及超限解压。清单写包版本、作者、授权依据、用途、到期日、文件摘要、表情映射。缺资源即回落默认形象。包不进 Git、APK、FRP、推送、模型提示或云备份，可单独删除。外部插件只接收状态枚举和播放进度，不能拿 Cookie、历史、输入框或执行权。上述为发布风险控制，未对任何特定素材作授权保证。

<a id="foundation"></a>

## 2. AgentRelay 已经具备什么

### 2.1 链路、鉴权与手机入口

下文 provider 指某个智能体在 Gateway 中的适配器。WebSocket（WS）用于双向传递消息，RPC 指经这条连接调用的具体方法。`revision` 表示操作绑定的会话版本，hook 指宿主在事件发生时发给本机桥的通知。

- **手机。** React 19 + Capacitor 7，`RealApp` 已合并四端列表，按更新时间排序，显示运行数、连接与部分额度，断线期间可保留上次数据。`ConversationRef` 已有 `gateway + provider + conversationId` 三元组。工作台能承担入口，缓存行不能直接授权写操作。见 [mobile/package.json L10–18](../mobile/package.json#L10-L18)、[main.tsx L1–9](../mobile/src/main.tsx#L1-L9)、[ui/RealApp.tsx L230–272](../mobile/src/ui/RealApp.tsx#L230-L272)、[conversation-ref.ts L1–15](../mobile/src/conversation-ref.ts#L1-L15)。
- **传输。** Android 经 `GatewayClient` 的受限 Kotlin 方法访问 HTTP 和 `/ws`，四端能力各异。Codex 另可用 `GET /api/connection?id=…` 收事件流、同 ID 的 POST 发帧，202 只表示网关收到。见 [gateway.ts L299–323](../mobile/src/gateway.ts#L299-L323)、[GatewayClientPlugin.kt L762–797](../mobile/android/app/src/main/java/local/deskduo/app/GatewayClientPlugin.kt#L762-L797)、[GatewayClientPlugin.kt L1051–1059](../mobile/android/app/src/main/java/local/deskduo/app/GatewayClientPlugin.kt#L1051-L1059)、[server/index.ts L156–164](../gateway/src/server/index.ts#L156-L164)、[http-connections.ts L56–88](../gateway/src/server/http-connections.ts#L56-L88)。
- **公网。** 需求中的阿里云承担 FRP 透明 TCP 转发。脚本默认手机 → VPS `18443` → frps/frpc → PC `127.0.0.1:4546`，PC 终止 HTTPS。扫码带证书指纹时 Android 验证叶证书，再带会话 Cookie。保留现有中继和配对，不在云上放数据库、模型密钥或新增调试端口。见 [windows/setup-pc-frpc.ps1 L7–8](../deploy/cloud-frp/windows/setup-pc-frpc.ps1#L7-L8)、[windows/setup-pc-frpc.ps1 L75–89](../deploy/cloud-frp/windows/setup-pc-frpc.ps1#L75-L89)、[relay-tls.ts L6–24](../gateway/src/server/relay-tls.ts#L6-L24)、[TailnetConnections.kt L86–116](../mobile/android/app/src/main/java/local/deskduo/app/TailnetConnections.kt#L86-L116)、[TailnetConnections.kt L133–140](../mobile/android/app/src/main/java/local/deskduo/app/TailnetConnections.kt#L133-L140)。
- **关键接入限制。** `apiBoundary` 默认要求认证，现有 provider 写入调用 Origin 检查，原生客户端可无 Origin，故仍须核验登录会话。公网 TLS 入口在 Express 之前执行 `relayDenial`，目前没有 `/api/butler`，直接注册路由会在公网得到 404。将来需按方法和具体路径加白名单，并补 Kotlin 强类型方法，不能开放任意 URL、RPC、终端或管理接口。见 [api-boundary.ts L3–15](../gateway/src/server/api-boundary.ts#L3-L15)、[origin-policy.ts L50–52](../gateway/src/server/origin-policy.ts#L50-L52)、[request-security.ts L6–16](../gateway/src/server/request-security.ts#L6-L16)、[server/index.ts L150–155](../gateway/src/server/index.ts#L150-L155)、[server/index.ts L203–208](../gateway/src/server/index.ts#L203-L208)。

### 2.2 四端接口逐项核对

以下 `AG` 指 Antigravity。三个 provider 的实际前缀分别为 `/api/providers/antigravity`、`/api/providers/claude`、`/api/providers/chatgpt`，下表用相对路径。Codex 单列绝对 HTTP 路径和 WS 方法名。Gateway 端存在路由不等于每台桌面都已开启能力。

#### 2.2.1 Codex Desktop

| 操作 | 已有接口、调用条件 | 路径锚点 |
|---|---|---|
| 列表与状态 | `GET /api/desktop/status`、`GET /api/threads?cursor&archived&fresh=1` → `thread/list`。按更新时间倒序，仅状态库模式。`thread/read{threadId,includeTurns:false}` 查单条 | [server/index.ts L365–370](../gateway/src/server/index.ts#L365-L370)、[server/index.ts L405–411](../gateway/src/server/index.ts#L405-L411)、[bootstrap.ts L20–25](../gateway/src/server/bootstrap.ts#L20-L25) |
| 历史与产物 | `GET /api/thread/open`、`history`、`outline`、`around`、`timings`、`summary`、`item` 均在 `/api/thread/` 下。`history` 支持 `before/after` 或单个 `beforeItem/afterItem + turnId`。`item` 用 `threadId,turnId,itemId` 精读 | [thread-router.ts L37–78](../gateway/src/server/thread-router.ts#L37-L78)、[thread-router.ts L81–143](../gateway/src/server/thread-router.ts#L81-L143)、[server/index.ts L382–383](../gateway/src/server/index.ts#L382-L383)、[history-item-router.ts L9–21](../gateway/src/server/history-item-router.ts#L9-L21) |
| 新建和首发 | WS `rpc` 帧发 `thread/start{cwd?}`，保留返回的 `thread.id`，再 `turn/start{threadId,input,clientUserMessageId}`，核验 `turn.id`。两步间失败可能已创建空线程 | [codex-channel.ts L141–148](../mobile/src/codex-channel.ts#L141-L148)、[ui/NewConversation.tsx L101–130](../mobile/src/ui/NewConversation.tsx#L101-L130)、[codex-bridge.ts L111–121](../gateway/src/server/codex-bridge.ts#L111-L121) |
| 续聊、引导、中断 | 空闲时 `thread/resume{threadId,excludeTurns:true}` 并验证原线程，再 `turn/start`。运行中 `turn/steer{…,expectedTurnId}`，中断为 `turn/interrupt{threadId,turnId}`。先停后发要等原轮结束。`GET open` 读取快照，不能当作恢复写会话 | [codex-conversation.ts L340–405](../mobile/src/codex-conversation.ts#L340-L405)、[thread-open.ts L32–43](../gateway/src/server/thread-open.ts#L32-L43) |
| 队列 | `thread/queue/list,add,update,delete,start`。队列派发器跟踪添加项，完成或恢复时复查队首、线程状态，再交原生端消费。Android 白名单没有直接 `queue/start` | [rpc-methods.ts L23–33](../gateway/src/shared/rpc-methods.ts#L23-L33)、[queue-dispatcher.ts L14–36](../gateway/src/server/queue-dispatcher.ts#L14-L36)、[server/index.ts L599–617](../gateway/src/server/index.ts#L599-L617)、[GatewayClientPlugin.kt L793–797](../mobile/android/app/src/main/java/local/deskduo/app/GatewayClientPlugin.kt#L793-L797) |
| 审批与提问 | `server.request.snapshot`、`server.request` → `server.request.respond{requestId,result}` → `server.request.resolved` 或 `server.request.failed`。手机有命令、文件、权限、用户问答、MCP 表单投影，提交前重新核对轮次和请求。异步问题还存在 `questions.snapshot`，应与审批分栏 | [peer-hub.ts L85–86](../gateway/src/server/peer-hub.ts#L85-L86)、[peer-hub.ts L203–214](../gateway/src/server/peer-hub.ts#L203-L214)、[codex-requests.ts L7–19](../mobile/src/codex-requests.ts#L7-L19)、[codex-conversation.ts L481–499](../mobile/src/codex-conversation.ts#L481-L499)、[server/index.ts L569–583](../gateway/src/server/index.ts#L569-L583) |

Codex 通过桌面调试连接将结构化请求交给**正在运行的 Desktop App Server**，没有独立服务兜底。`peer-hub` 负责方法白名单、连接状态、`actionId` 和动作记录。除 `thread/resume`、`thread/unsubscribe` 等策略例外，写 RPC 需要动作 ID。`ActionLedger` 先写 pending，按方法与参数指纹拒绝冲突，结果不明时保留记录，目录上限 10,000 项。审批响应另行处理。将来管家直接调用 `codexBridge.request` 会漏掉上层保护，须抽取共享派发函数。见 [codex-bridge.ts L80–94](../gateway/src/server/codex-bridge.ts#L80-L94)、[desktop-bridge.ts L228–232](../gateway/src/server/desktop-bridge.ts#L228-L232)、[desktop-bridge.ts L267–277](../gateway/src/server/desktop-bridge.ts#L267-L277)、[gateway/src/desktop-relay/app-server.ts L101–122](../gateway/src/desktop-relay/app-server.ts#L101-L122)、[action-policy.ts L3–6](../gateway/src/shared/action-policy.ts#L3-L6)、[peer-hub.ts L148–192](../gateway/src/server/peer-hub.ts#L148-L192)、[action-ledger.ts L20–64](../gateway/src/server/action-ledger.ts#L20-L64)。

#### 2.2.2 Antigravity

| 操作 | 已有接口、调用条件 | 路径锚点 |
|---|---|---|
| 列表和历史 | `GET /status` 看 scope、indexing、capabilities，`GET /projects` 查可创建项目。`GET /conversations?cursor&limit` 首屏补运行项、过滤隐藏协作、归组侧聊。`GET /conversations/:id/messages?before&limit` 可带侧聊上下文。另有 `GET /quota` 和会话 `/usage` | [antigravity/index.ts L583–622](../gateway/src/server/providers/antigravity/index.ts#L583-L622)、[antigravity/index.ts L688–755](../gateway/src/server/providers/antigravity/index.ts#L688-L755) |
| 新建与挂接 | `POST /projects/:id/conversations{opId,text,model?}` 仅 global 且已核验项目可用。`POST /conversations/attach{conversationId,opId}` 是可选历史挂接，会产生操作，不能用作后台只读扫描。两者均查 `GET /operations/:id`，这里 id 是操作 ID | [antigravity/index.ts L624–686](../gateway/src/server/providers/antigravity/index.ts#L624-L686)、[antigravity/index.ts L892–900](../gateway/src/server/providers/antigravity/index.ts#L892-L900)、[conversation-service.mjs L104–128](../tools/antigravity/conversation-service.mjs#L104-L128) |
| 续聊、引导 | `POST /conversations/:id/send{opId,revision,mode,text}`。`idle` 用空闲版本，`native` 仅适用目录中未被 hook 观察且有 `nativeRevision` 的会话。`steer` 须可引导。正文上限 32,767，部分原生发送模式拒绝以短横线开头。`202` 后查回执 | [antigravity/index.ts L76–128](../gateway/src/server/providers/antigravity/index.ts#L76-L128)、[antigravity/index.ts L836–886](../gateway/src/server/providers/antigravity/index.ts#L836-L886)、[antigravity/state.ts L9–16](../gateway/src/server/providers/antigravity/state.ts#L9-L16) |
| 两种排队 | `send` 的 `mode=queue` 按会话和版本保留一个位置。另有 `POST /conversations/:id/queue`，`PATCH/DELETE …/queue/:itemId`，`POST …/queue/reorder`。后者由 `mobile-queue.json` 持久化，每会话至多 20 条，勿同时投两条路径 | [antigravity/index.ts L806–828](../gateway/src/server/providers/antigravity/index.ts#L806-L828)、[antigravity/index.ts L866–873](../gateway/src/server/providers/antigravity/index.ts#L866-L873)、[antigravity/queue.ts L23–48](../gateway/src/server/providers/antigravity/queue.ts#L23-L48)、[antigravity/queue.ts L71–76](../gateway/src/server/providers/antigravity/queue.ts#L71-L76)、[antigravity/index.ts L384–415](../gateway/src/server/providers/antigravity/index.ts#L384-L415) |
| 停止、指定模型和审批 | `POST /conversations/:id/stop` 只接受 `how=next_invocation` 并带 `opId,revision`。立即停止需 `GET …/control` 核验 `canStop` 再 `POST …/control`，action 可为 `stop`、`send_model` 或 `respond`。原生控制绑定 `opId,revision,stateVersion`，答复还需 `requestId,result`。查 `GET …/control/operations/:opId` | [antigravity/index.ts L775–804](../gateway/src/server/providers/antigravity/index.ts#L775-L804)、[antigravity/index.ts L831–839](../gateway/src/server/providers/antigravity/index.ts#L831-L839)、[antigravity/control.ts L23–26](../gateway/src/server/providers/antigravity/control.ts#L23-L26)、[antigravity/native-control.ts L391–415](../gateway/src/server/providers/antigravity/native-control.ts#L391-L415)、[antigravity/native-control.ts L429–461](../gateway/src/server/providers/antigravity/native-control.ts#L429-L461) |

**可见待批不保证能代答。** 原生状态会合并子任务的待批摘要，只有可映射的主轨迹交互进入可答 `requests`，包括问答、命令、权限。例行探测间隔门槛 3 秒，每批最多取排序靠前的 6 条运行会话。超过此范围、桥断开或未启用原生控制时显示“审批覆盖不完整”，逐条按需刷新。`view` 会把部分非运行状态映射为 idle，判断可写还得看 transport 和版本。见 [antigravity/native-control.ts L142–188](../gateway/src/server/providers/antigravity/native-control.ts#L142-L188)、[antigravity/index.ts L25–27](../gateway/src/server/providers/antigravity/index.ts#L25-L27)、[antigravity/index.ts L365–381](../gateway/src/server/providers/antigravity/index.ts#L365-L381)、[antigravity/index.ts L441–447](../gateway/src/server/providers/antigravity/index.ts#L441-L447)、[antigravity/index.ts L93–113](../gateway/src/server/providers/antigravity/index.ts#L93-L113)。

#### 2.2.3 WSL Claude Code

| 操作 | 已有接口、调用条件 | 路径锚点 |
|---|---|---|
| 目录与历史 | `GET /status` 含 projects、模型和额度，`GET /conversations?cursor&limit`，`GET /conversations/:id/messages?before&limit`。状态页可能沿用旧项目，提交时必须重新发现目录 | [claude/index.ts L125–162](../gateway/src/server/providers/claude/index.ts#L125-L162) |
| 新建 | `POST /conversations` 传 `text,projectId,wslPath,requestId`，服务端也可按 `projectPath` 匹配。WSL 在已发现的项目启动 `claude -p --output-format json`，文本走 stdin。请求会等首轮结束，可能从临时 `requestId` 变为真实 `session_id`，通过 `previousId` 对齐，须检查 `is_error` | [claude/index.ts L175–184](../gateway/src/server/providers/claude/index.ts#L175-L184)、[claude/cli-runner.ts L161–180](../gateway/src/server/providers/claude/cli-runner.ts#L161-L180)、[claude/cli-runner.ts L213–241](../gateway/src/server/providers/claude/cli-runner.ts#L213-L241)、[claude/cli-runner.ts L280–283](../gateway/src/server/providers/claude/cli-runner.ts#L280-L283)、[ui/ClaudeView.tsx L45–62](../mobile/src/ui/ClaudeView.tsx#L45-L62) |
| 续聊与中断 | `POST /conversations/:id/send` 加 `--resume`，可传 `text,model,effort,opId`，202 返回 `runId,startedAt`。`POST …/stop` 可带 `expectedRunId`，只停止 runner 自持的运行。**发送带匹配的 expectedRunId 可能先结束现有运行再启动**，不可作为普通续聊的默认参数 | [claude/index.ts L163–174](../gateway/src/server/providers/claude/index.ts#L163-L174)、[claude/cli-runner.ts L103–155](../gateway/src/server/providers/claude/cli-runner.ts#L103-L155)、[claude/cli-runner.ts L166–177](../gateway/src/server/providers/claude/cli-runner.ts#L166-L177) |
| 排队与审批 | 现有路由没有原生排队、steer 或审批应答。外部运行来自日志推断，与 runner 的 active 表不同。续发的 `opId` 只在内存中保存最近至多 256 个受理记录，新建的临时 ID 也不等于持久防重承诺 | [claude/index.ts L40–56](../gateway/src/server/providers/claude/index.ts#L40-L56)、[claude/cli-runner.ts L113–154](../gateway/src/server/providers/claude/cli-runner.ts#L113-L154)、[ClaudeGateway.kt L9–35](../mobile/android/app/src/main/java/local/deskduo/app/ClaudeGateway.kt#L9-L35) |

得到原生 ID 后，runner 还会尝试用 `claude://resume` 交给 WSL 桌面导入。此步骤异步、可失败，可能改变桌面前台。不可把当前 CLI 执行器当作完全静默的后台模型，也不能把发现的外部运行当作可抢占的任务。见 [claude/cli-runner.ts L9–15](../gateway/src/server/providers/claude/cli-runner.ts#L9-L15)、[claude/cli-runner.ts L225–240](../gateway/src/server/providers/claude/cli-runner.ts#L225-L240)。

#### 2.2.4 ChatGPT 桌面

| 操作 | 已有接口、调用条件 | 路径锚点 |
|---|---|---|
| 列表与历史 | `GET /status`、`GET /conversations` 读侧栏。`GET /conversations/:id/messages?passive=1` 仅在目标正活跃且不在设置页时读取，否则 409。省略 passive 可能调用 `openChat` 并改变桌面。Android 已能传该开关 | [chatgpt/index.ts L93–130](../gateway/src/server/providers/chatgpt/index.ts#L93-L130)、[chatgpt/dom-bridge.ts L322–349](../gateway/src/server/providers/chatgpt/dom-bridge.ts#L322-L349)、[ClaudeGateway.kt L37–46](../mobile/android/app/src/main/java/local/deskduo/app/ClaudeGateway.kt#L37-L46) |
| 新建、续聊 | `POST /conversations` 或 `POST /conversations/:id/send`，`text,model?,imagePaths?`。打开目标、检查运行状态与草稿、写入并核对正文、点击发送，再观察新增用户消息或生成状态。202 表示已观测受理。点击后无法确认会返回 502，此时禁止自动重试 | [chatgpt/index.ts L131–167](../gateway/src/server/providers/chatgpt/index.ts#L131-L167)、[chatgpt/dom-bridge.ts L381–406](../gateway/src/server/providers/chatgpt/dom-bridge.ts#L381-L406) |
| 中断、排队、审批 | `POST /conversations/:id/stop` 会先打开目标，依赖停止控件。没有原生队列或审批应答路由。Bridge 串行化桌面操作，router 只跟踪一个本方运行，串行锁不代表可排队等待上一个回答完成 | [chatgpt/index.ts L49–86](../gateway/src/server/providers/chatgpt/index.ts#L49-L86)、[chatgpt/index.ts L168–178](../gateway/src/server/providers/chatgpt/index.ts#L168-L178)、[chatgpt/dom-bridge.ts L408–419](../gateway/src/server/providers/chatgpt/dom-bridge.ts#L408-L419) |

该端对目标和时间的保证最弱。适配器通过本机回环 `9229` 的浏览器调试协议（CDP）读取桌面渲染树（DOM），优先使用侧栏原生 ID，异常格式会退回标题摘要 `cg-…`。侧栏可能没有装载全部历史，列表和消息都返回 `nextCursor:null`，消息 ID 按页面序号生成，`createdAt:null`，部分 `updatedAt` 由首次观察时间减排序偏移得到。**禁止用这个时间推断实验发生日期，也禁止把页面序号当永久主键。** 见 [chatgpt/dom-bridge.ts L82–106](../gateway/src/server/providers/chatgpt/dom-bridge.ts#L82-L106)、[chatgpt/dom-bridge.ts L205–232](../gateway/src/server/providers/chatgpt/dom-bridge.ts#L205-L232)、[chatgpt/dom-bridge.ts L302–310](../gateway/src/server/providers/chatgpt/dom-bridge.ts#L302-L310)、[chatgpt/index.ts L104–129](../gateway/src/server/providers/chatgpt/index.ts#L104-L129)。

### 2.3 四种历史与读放大风险

`JSONL` 是每行一条 JSON 记录。以下均给出源码的读取范围或等待策略，**没有统计用户真实会话体积与耗时**。大文件数量、磁盘缓存、WSL 跨文件系统开销、桌面负载和公网往返要在部署时分开测。

| 来源 | 权威数据与时间 | 页面、延迟因素和增量能力 |
|---|---|---|
| Codex | 日常读取走 App Server 的 `thread/items/list` 与 `thread/turns/list`。本地另有 `CODEX_HOME/sessions/**/rollout-*.jsonl`，默认根为 `~/.codex`，现有扫描器用于用量统计，不能替代桌面可见性。见 [config.ts L104–105](../gateway/src/server/config.ts#L104-L105)、[local-usage-worker.ts L26–34](../gateway/src/server/local-usage-worker.ts#L26-L34)、[local-usage-worker.ts L197–200](../gateway/src/server/local-usage-worker.ts#L197-L200) | 列表首 50、后续 200。open 先读 40，工具密集时最多再读两页各 100，且路由会预热。history 默认 200、上限 400，手机默认 40、上限 100。支持从指定条目向较新的方向增量读取。相关读取有 8 秒等待上限，桌面 RPC 默认 30 秒。见 [thread-open.ts L37–71](../gateway/src/server/thread-open.ts#L37-L71)、[thread-history.ts L15–52](../gateway/src/server/thread-history.ts#L15-L52)、[GatewayClientPlugin.kt L610–619](../mobile/android/app/src/main/java/local/deskduo/app/GatewayClientPlugin.kt#L610-L619)、[bootstrap.ts L6–25](../gateway/src/server/bootstrap.ts#L6-L25)、[desktop-bridge.ts L50–52](../gateway/src/server/desktop-bridge.ts#L50-L52) |
| AG | 默认 `%LOCALAPPDATA%\DeskDuo\AntigravityBridge\config.json`，可改根。桥目录 `catalog.json`、`events.jsonl`、`heartbeat.json` 分管目录、状态和活性。正文默认 `~/.gemini/antigravity/brain/<id>/.system_generated/logs/`，先 `transcript_full.jsonl` 再 `transcript.jsonl`。见 [antigravity/state.ts L29–33](../gateway/src/server/providers/antigravity/state.ts#L29-L33)、[antigravity/state.ts L109–128](../gateway/src/server/providers/antigravity/state.ts#L109-L128)、[antigravity/state.ts L281–304](../gateway/src/server/providers/antigravity/state.ts#L281-L304)、[antigravity/catalog.ts L19–42](../gateway/src/server/providers/antigravity/catalog.ts#L19-L42)、[antigravity/history.ts L82–101](../gateway/src/server/providers/antigravity/history.ts#L82-L101) | 列表默认 30，历史 40，limit 上限 100。按 512 KiB 倒读，扫描窗 16 MiB，投影页预算 1 MiB，`ag1` 游标含边界和校验，取 DONE 步骤及 `created_at`。已配置时有 150 ms 刷新定时器，运行中按 size/mtime 探测，增长推送有 750 ms 节流，不要再开一套。见 [antigravity/index.ts L46–52](../gateway/src/server/providers/antigravity/index.ts#L46-L52)、[antigravity/history.ts L8–13](../gateway/src/server/providers/antigravity/history.ts#L8-L13)、[antigravity/history.ts L229–241](../gateway/src/server/providers/antigravity/history.ts#L229-L241)、[antigravity/history.ts L301–383](../gateway/src/server/providers/antigravity/history.ts#L301-L383)、[antigravity/index.ts L498–511](../gateway/src/server/providers/antigravity/index.ts#L498-L511)、[antigravity/index.ts L25–27](../gateway/src/server/providers/antigravity/index.ts#L25-L27)、[antigravity/index.ts L564–565](../gateway/src/server/providers/antigravity/index.ts#L564-L565) |
| Claude | 默认枚举 `\\wsl.localhost\<distro>\home\<user>\.claude\projects\<项目目录>\<UUID>.jsonl`，根可由 `DESKDUO_CLAUDE_PROJECTS_ROOT` 指定。按 cwd 还原项目。消息用 UUID 或字节位置加块序号，时间来自 `timestamp`。见 [claude/discovery.ts L8–35](../gateway/src/server/providers/claude/discovery.ts#L8-L35)、[claude/discovery.ts L208–224](../gateway/src/server/providers/claude/discovery.ts#L208-L224)、[claude/discovery.ts L248–266](../gateway/src/server/providers/claude/discovery.ts#L248-L266)、[claude/history.ts L46–66](../gateway/src/server/providers/claude/history.ts#L46-L66) | 列表 30、历史 40、上限 100。发现缓存约 5 秒，元数据以 32 KiB 头、128 KiB 尾和末 64 字节校验为主，必要时补读。正文 1 MiB 窗倒读，单行超过 16 MiB 跳过，`cl1` 向前翻页，投影预算 1500 KiB。列表与运行文件检查默认每 2.5 秒交替，外部运行以 15 分钟内日志活跃推断。见 [claude/index.ts L31–35](../gateway/src/server/providers/claude/index.ts#L31-L35)、[claude/index.ts L94–122](../gateway/src/server/providers/claude/index.ts#L94-L122)、[claude/discovery.ts L131–156](../gateway/src/server/providers/claude/discovery.ts#L131-L156)、[claude/discovery.ts L194–216](../gateway/src/server/providers/claude/discovery.ts#L194-L216)、[claude/history.ts L9](../gateway/src/server/providers/claude/history.ts#L9)、[claude/history.ts L69–92](../gateway/src/server/providers/claude/history.ts#L69-L92)、[claude/history.ts L105–154](../gateway/src/server/providers/claude/history.ts#L105-L154) |
| ChatGPT | 本适配器只有桌面 DOM 快照与进程内观测记录，没有可按字节续读的本地会话档案。可能只有当前分支、已渲染部分。见 [chatgpt/dom-bridge.ts L82–106](../gateway/src/server/providers/chatgpt/dom-bridge.ts#L82-L106)、[chatgpt/index.ts L27–56](../gateway/src/server/providers/chatgpt/index.ts#L27-L56) | 普通快照缓存 3 秒且去掉正文，状态页可短时沿用最近健康快照。受理后默认每 4 秒观察，末条助手文本在停止生成后连续稳定两次才推定完成，30 分钟超时标失败。切页可能反复等待。只能对已观察片段做差异比对。见 [chatgpt/index.ts L64–102](../gateway/src/server/providers/chatgpt/index.ts#L64-L102)、[chatgpt/dom-bridge.ts L331–349](../gateway/src/server/providers/chatgpt/dom-bridge.ts#L331-L349) |

**容易误判的三个现有能力**

- `/api/thread/summary` 投影输出文件、来源、拉取请求和 itemKeys，两类游标独立。它没有生成“为什么改、实验结论、下一步”。Codex 历史还会清掉推理过程、折叠命令输出及部分工具字段，AG/Claude 超预算会移除活动或截断文本，Claude 的用户 `tool_result` 块还会被过滤。省略处不能作为引用。见 [thread-summary.ts L146–169](../gateway/src/server/thread-summary.ts#L146-L169)、[history-payload.ts L1–16](../gateway/src/server/history-payload.ts#L1-L16)、[history-budget.ts L8–36](../gateway/src/server/providers/history-budget.ts#L8-L36)、[claude/history.ts L50–65](../gateway/src/server/providers/claude/history.ts#L50-L65)。
- `EventJournal` 是内存重连缓冲，默认 4 MiB、30 分钟，按 epoch 和序号重放，部分事件只发给关注了线程的客户端，Codex 断桥会重置。`RecentNotifications` 默认 30 分钟、200 项，有静音、撤回和已读处理。`GET /api/notifications/recent?since` 适合补手机提醒，不能拿它重建全局历史或所有未决审批。见 [event-journal.ts L16–64](../gateway/src/server/event-journal.ts#L16-L64)、[peer-hub.ts L218–231](../gateway/src/server/peer-hub.ts#L218-L231)、[server/index.ts L180–201](../gateway/src/server/index.ts#L180-L201)、[server/index.ts L615–630](../gateway/src/server/index.ts#L615-L630)、[recent-notifications.ts L52–83](../gateway/src/server/recent-notifications.ts#L52-L83)、[recent-notifications.ts L148–185](../gateway/src/server/recent-notifications.ts#L148-L185)。
- `ThreadHistoryCache` 已有 48 MiB、16 个线程、600 个条目等上限，预热上限设为 5,200 项。`local-usage-worker` 已经有文件身份、偏移和断点校验思路，但其产物是用量，且 AG 用量优先普通 transcript，与聊天页顺序不同。新索引只借鉴算法，禁止为每个线程调用会触发预热的 open 或把两份日志相加。见 [thread-history-cache.ts L12–21](../gateway/src/server/thread-history-cache.ts#L12-L21)、[thread-router.ts L46–54](../gateway/src/server/thread-router.ts#L46-L54)、[local-usage-worker.ts L37–45](../gateway/src/server/local-usage-worker.ts#L37-L45)、[local-usage-worker.ts L61–89](../gateway/src/server/local-usage-worker.ts#L61-L89)。

### 2.4 录音、识别、草稿与播报

| 环节 | 现状和复用方式 |
|---|---|
| Android 采集 | `MainActivity` 已注册 `VoiceRecorderPlugin`。申请麦克风权限，AudioRecord 采 16 kHz、单声道、16 位 PCM，写缓存 WAV，stop 返回路径、时长和采样率。可沿用按住说话、取消和音量反馈。[MainActivity.java L12–18](../mobile/android/app/src/main/java/local/deskduo/app/MainActivity.java#L12-L18)、[VoiceRecorderPlugin.kt L31–58](../mobile/android/app/src/main/java/local/deskduo/app/VoiceRecorderPlugin.kt#L31-L58)、[VoiceRecorderPlugin.kt L95–159](../mobile/android/app/src/main/java/local/deskduo/app/VoiceRecorderPlugin.kt#L95-L159)、[VoiceRecorderPlugin.kt L197–239](../mobile/android/app/src/main/java/local/deskduo/app/VoiceRecorderPlugin.kt#L197-L239) |
| 上传与回填 | Kotlin 校验已配对 Gateway 和缓存文件，POST WAV 到 `/api/voice/transcribe?stream=1`，收 `voiceAsr` 事件并清临时文件。另有 `GET /api/voice/status` 与 `POST /api/voice/feedback`。返回是分阶段的逐行 JSON，录完再识别，尚非持续双向通话。[GatewayClientPlugin.kt L407–467](../mobile/android/app/src/main/java/local/deskduo/app/GatewayClientPlugin.kt#L407-L467)、[voice.ts L105–139](../mobile/src/voice.ts#L105-L139)、[voice-service.ts L291–321](../gateway/src/server/voice-service.ts#L291-L321) |
| PC 识别与润色 | 默认语音目录 `%LOCALAPPDATA%\DeskDuo\voice`。Gateway 拉起并复用 Python 子进程，默认 SenseVoice-Small INT8 / sherpa-onnx CPU 6 线程，另有 faster-whisper CPU INT8 8 线程分支。就绪检查仍需 SenseVoice 文件。热进程默认空闲 30 分钟释放。先给原文及清理文本，再可选本地风格改写和保真检查。[voice-service.ts L62–82](../gateway/src/server/voice-service.ts#L62-L82)、[voice-service.ts L115–125](../gateway/src/server/voice-service.ts#L115-L125)、[voice-service.ts L164–220](../gateway/src/server/voice-service.ts#L164-L220)、[voice-processes.ts L36–42](../gateway/src/server/voice-processes.ts#L36-L42)、[voice-processes.ts L123–152](../gateway/src/server/voice-processes.ts#L123-L152)、[windows/asr-worker.py L118–178](../deploy/cloud-frp/windows/asr-worker.py#L118-L178) |
| 角色输入边界 | 现有 `useVoiceComposer` 绑定四端 ConversationRef。应拆出与目标无关的录音和草稿部分，管家使用独立草稿。命令默认 `skipStyle=1`，同时显示原话和清理差异，点选核对项目、负号、单位、文件名，永不以语音“好的”直接提交。[ui/VoiceComposer.tsx L19–35](../mobile/src/ui/VoiceComposer.tsx#L19-L35)、[ui/VoiceComposer.tsx L84–101](../mobile/src/ui/VoiceComposer.tsx#L84-L101)、[voice.ts L146–172](../mobile/src/voice.ts#L146-L172) |
| 反馈与留存 | 当前手机偏好未设置时允许音频归档。现有确认回调会提交反馈，`archiveAudio=false` 仍会写 `edit-feedback.jsonl`。服务端只接受四种 provider，合格小音频可能暂存在内存，归档还有 `audio-manifest.jsonl` 与 `recordings`。管家默认不发 feedback，不伪装成第五端。另加不留待反馈音频的转写选项，复用原临时文件清理。[voice.ts L27–39](../mobile/src/voice.ts#L27-L39)、[ui/VoiceComposer.tsx L133–147](../mobile/src/ui/VoiceComposer.tsx#L133-L147)、[voice-service.ts L14–22](../gateway/src/server/voice-service.ts#L14-L22)、[voice-service.ts L193–199](../gateway/src/server/voice-service.ts#L193-L199)、[voice-service.ts L244–285](../gateway/src/server/voice-service.ts#L244-L285) |
| 输出 | 在所读 Android 注册、语音插件、前端语音模块和 Gateway 语音路由中未见通用文字转语音（TTS）链路。风格模型做文字改写。第 3.5 节建议增加手机原生播报，避免在 PC 常驻第二个声音模型 |

### 2.5 当前缺口与先后顺序

| 顺序 | 可复用基础 | 还缺的交付物 |
|---|---|---|
| 先读 | 聚合列表、三元组、通知、结构化读取器 | 服务端跨端目录、项目范围、账号隔离、来源覆盖率、时间可信度、删除和重建 |
| 再查证 | 事件、分页、文件断点、产物投影 | 增量摘要、中文检索、可回查原文的证据记录、冲突与缺证处理 |
| 再控制 | 四套写适配、Codex 动作记录、AG 回执 | 统一目标消歧、确认有效期、跨步骤防重、临时 ID 映射、断连后核对 |
| 最后增强体验 | 手机工作台、语音草稿、连接机制 | 单独的推理接口、费用与外发开关、角色状态机、离线播报和授权资源管理 |

<a id="design"></a>

## 3. 融合设计

### 3.1 分工与数据流

把“管家”放在四个 Agent 之上，作为已有手机应用的一个视图。所有新文件名均为**拟建位置**。首版在原 Node 进程内增加一个可停用的工作线程，不另起常驻 Python、浏览器、向量服务或 Electron 窗口。

| 模块位置 | 取舍 | 输入 → 输出 |
|---|---|---|
| `gateway/src/server/butler/providers/` | 自建四个薄适配器，共享现有服务实例 | 已认证作用域、原生列表/事件/历史 → 统一索引行、可用动作、原文片段。抽出各 router 里闭包持有的读取和派发逻辑，不创建第二个 ClaudeRunner、ChatGPT Bridge 或 AG QueueStore |
| `gateway/src/server/butler/index-worker.ts`、`store.ts` | 自建单写入者 SQLite 索引，借鉴用量扫描断点 | 变更提示与有限页 → 会话、版本化片段、证据和断点。在 `config.dataDir/butler/` 下建可清除的派生库，避开源码、静态资源和四端原生数据库 |
| `butler/digest.ts`、`retrieval.ts`、`evidence.ts` | 自建事实规则和校验，借鉴 OpenAmadeus 的分层检索 | 结构化状态和被允许的原话 → 摘要卡、候选片段、逐断言引文。任何模型输出先验证再显示 |
| `butler/planner.ts`、`confirm.ts`、`dispatch.ts`、`receipts.ts` | 自建授权与动作记录，借鉴 Code-Amadeus 的任务和确认分离 | 用户指令 → 候选目标 → 不可变预览 → 人工确认 → 已有原生入口 → 受理记录、执行进展、证据 |
| `butler/brain.ts`、`gateway/src/shared/butler.ts` | 独立推理接口和校验契约 | 脱敏候选和允许的工具定义 → 受约束的 JSON。模型不能直接持有本机桥、终端或写权限 |
| `mobile/src/ui/ButlerView.tsx`、`ButlerConfirm.tsx`、`EvidenceSheet.tsx`、`mobile/src/butler.ts` | 共用 RealApp、Workbench 和现有会话导航，重新实现管家视图 | 文字/录音 → 总览、提问、选目标、确认、原文抽屉。管家输入与目标聊天草稿独立 |
| `mobile/src/ui/ButlerAvatar.tsx`、Android 同包 `ButlerSpeechPlugin.kt` | 借鉴 DSH 播放节奏、EdVollmond 可换表情，前端自行实现 | 枚举状态、合规资源、播放进度 → 手机表情、字幕与语音，关闭后不影响任何控制功能 |

`butler/` 未写全路径时均指 `gateway/src/server/butler/`。`config.dataDir` 已由 [config.ts L104–105](../gateway/src/server/config.ts#L104-L105) 定义，实际安装路径随部署配置变化。可用 `router.ts` 将以下接口挂到现有 `server/index.ts`，由 `request-security.ts` 为公网逐项准入，并在 `GatewayClientPlugin.kt`、`mobile/src/gateway.ts` 增加同名受限调用。所有结果 `no-store`，不把整库或完整模型上下文送手机。

```text
原生事件 / 有界轮询 → 变更队列 → 按来源读增量 → SQLite → 卡片和证据
                                ↑                       ↓
手机 → 已配对 HTTPS → 总览 / 问答 / 意图解析 → 校验 → 答复或操作预览
手机点确认 → 重新核验目标及状态 → 唯一动作记录 → 原生派发 → 原会话与回执
```

- `GET /api/butler/overview` 返回四栏、覆盖率、来源健康和增量游标。`POST /api/butler/query` 发问题和范围，`POST /api/butler/evidence` 用不透明证据 ID 回查。涉及正文的请求不写 URL。
- `POST /api/butler/plan` 只给候选或预览，`POST /api/butler/confirm` 仅收已认证手机的选定计划及一次性确认值。`GET /api/butler/operations/:id` 只读核对，限本会话主体。解析模型不可调用 confirm。变更提示先复用现有事件触发界面合并刷新，若需推新类型只传版本号，禁止广播原文。
- 服务端从已配对身份确定数据范围。给每个 Gateway 安装、provider 及已核实的账号/WSL 用户建立隔离域，再映射到手机三元组。换账号、换安装、重新配对或无法确定身份时，清空手机临时视图、作废计划并暂停旧域读取。不同 Windows/WSL 路径相似时只提示关联，跨端项目映射须由用户指定。

### 3.2 增量汇总，避免每轮重扫

#### 存什么，哪些能删

| 拟建数据 | 主键或版本 | 作用 |
|---|---|---|
| `conversations`、`aliases` | `scopeId + provider + nativeId`，另存 projectKey、parentId、别名和标题版本 | 分离原 ID、Claude 临时 ID 与显示标题。记录静音、隐藏、最后可信活动、最近观察、当前轮次、可用动作、覆盖范围 |
| `checkpoints`、`segments` | 会话键 + 来源世代 + 原生条目 ID/定位 + 内容摘要值 | 记录之前读到哪里、是否连续、原消息角色与时间类型、文本范围、脱敏检索文本及短摘录。原文留在源端。文件替换或会话回退后旧世代不可引用 |
| `cards`、`claims` | 会话 + 完成版本 + 摘要规则/模型版本，断言指向证据 ID | 保留最近目标、完成动作、产物、待决、错误和下一步。状态从原生数据直接更新，生成摘要无权改变状态 |
| `proposals`、`operations` | 登录主体 + planId，唯一 actionId，另存各步原生 ID | 记录预览摘要值、有效期、确认人、状态和回执。单独持久化，重建搜索索引不能丢失防重依据。已过期预览正文删除，不记录凭据 |

数据库目录限当前 Windows 用户访问，配合受保护磁盘，日志只记耗时、大小、来源和内部操作号。对能恢复正文的倒排索引、事务日志、向量和备份执行同一访问和删除策略。默认排除密钥、Cookie、私密问答、模型思考内容、整段工具参数、二进制附件、临时和隐藏会话。项目撤权、明确删除或重置要立即从查询中隔离，后台清理索引、卡片和派生缓存。断线或一页目录里没出现某会话，只标未同步，不能据此判定删除。

#### 触发顺序与断点恢复

1. **首次进入只列目录。** 先读授权项目最近一页及已知运行、待批项，默认 7 天、每端先取 20 张近期卡，分页未完显示“已覆盖 X 条，仍有更早记录”。首屏不等待全文。仅对用户点开的会话和最近完成项补末页，深历史由指定项目与时间范围的按需任务补齐。
2. **事件只标变化。** 在 [server/index.ts L180–183](../gateway/src/server/index.ts#L180-L183) 的 provider 发布入口和 [server/index.ts L555–613](../gateway/src/server/index.ts#L555-L613) 的 Codex 事件、请求入口接收标记。Codex 用 `turn/started`、`turn/completed`、请求及其解除，另外三端用 `provider/<端>/conversation/changed`，AG 再看 `operation/changed`、`catalogue/changed`。见 [antigravity/index.ts L215–260](../gateway/src/server/providers/antigravity/index.ts#L215-L260)、[antigravity/index.ts L445–464](../gateway/src/server/providers/antigravity/index.ts#L445-L464)、[claude/index.ts L44–51](../gateway/src/server/providers/claude/index.ts#L44-L51)、[chatgpt/index.ts L54–62](../gateway/src/server/providers/chatgpt/index.ts#L54-L62)。监听发生在按手机关注线程过滤之前，主循环只入队 ID，不复制大段帧或等待模型。
3. **按会话去重。** 运行中状态和待批立即更新，多次历史变化合并 2 秒。结束后等尾部稳定再读，若日志尚未落齐，限次延后补读。对同一原生完成版本或同一末条摘要值只产一张卡。重复事件、排队变化、断线重放不能再次计费。停止、失败、等待和“完成”分别保留。仅有消失或超时信号时标“需核对”。
4. **低频对账。** 在线每 2–5 分钟对已授权最近页、活跃集做一次轻量对账，长时间空闲降至 15 分钟或仅在打开时刷新。共享已有缓存与轮询，ChatGPT 不新增后台切页。断桥、epoch 改变、重启或游标失效时从最新可信锚点向前核对，设页数和字节上限，未接上就记录缺口，绝不静默跳过。各端独立设置读取超时，单端失败只降低该端覆盖率。
5. **摘要更新有边界。** 规则先提取最后用户目标、最后完整助手结论、明确的失败/停止状态和产物引用。可选模型只读旧卡结构及新证据，输出新增、撤销和冲突的断言。每次合并保留证据关联，删除或修正时仅重算受影响卡。禁止把连续生成的摘要当作原话。全局视图只读卡片和状态，不重新喂全历史。

| 来源 | 如何只取新内容 | 遇到不稳定历史时 |
|---|---|---|
| Codex | 保存 `turnId + itemId` 与末段内容摘要值，利用 `afterItem + turnId` 和正向游标。末轮有更新时重读少量重叠项，产物独立保存附件游标和已知 itemKeys | `thread/reverted`、归档、删除、分支变化时冻结相关卡片，用最新页向前找共同锚点。复用底层读取函数，避免 HTTP 路由附带的图片保存、提问登记和预热 |
| AG | 仅从当前可见目录获取 ID，按实际选中的 full/普通日志分别保存文件身份、偏移、末 64 字节校验、最后 DONE 步骤和子项 ID。只处理完整行，同步新版本覆盖同一步骤 | 换日志、截断或重写则切换世代。保留对未完成步骤的小范围回看。不要重复计入 side、hook、操作回执和 transcript 的同一条消息 |
| Claude | 复用已发现文件和读取校验，保存身份、大小、字节断点与尾部校验。新增行按 UUID 和内容块去重，半行等下一次。`before` 是向旧页翻，向后追新需新增安全尾读或末页重叠 | 文件轮换、超长行、WSL 不可用、外部运行静默超时均显示缺口。先解析 `previousId → session_id` 再并卡。外部完成仅作推断，不能宣称命令成功 |
| ChatGPT | 只收当前允许的被动快照或用户已主动打开的可见段。以原生 ID、角色、相邻原话摘要值和抓取批次求重叠，连续稳定后再入库 | 同标题替代 ID、多活跃行、重生成、分支变化或无重叠都降低可信度。历史不足时提供“打开该会话后重查”，切页前另行确认，绝不批量遍历侧栏 |

#### 手机呈现

每行显示 `来源 · 项目 · 标题 · 最近可信时间 · 一句话 · 产物/证据入口`，顶部另列各端在线状态和“部分历史、仅观察时间、未同步”等说明。筛选“最近 24 小时”使用源端时间。时间未知的条目单列“本次观察”，不混排为今天完成。

| 栏目 | 进入条件 | 能点什么 |
|---|---|---|
| 待审批 / 待回答 | 最新请求快照仍有请求，或 AG 返回待批摘要 | 点开原端审批卡。只有摘要时跳回会话，不造同意按钮 |
| 运行中 | 当前轮次有原生进行中证据，且没有优先级更高的待批 | 查看已运行时长、最后进展、队列。外部日志推断加标记 |
| 刚完成 | 有结束版本及可引用的产物或原话。只有结束事件时显示“已结束，待补结果” | 查看输出路径、来源会话和原话，区分声称生成与已核验文件 |
| 卡点 / 需核对 | 失败、取消、结果未知、长时间无更新、来源断连或冲突 | 展开最后可信证据、仅刷新状态，或生成一份待确认的续聊草稿 |

同一会话只占一个主栏，待批优先，异常次之，再看运行和完成。其他状态以徽标保留。侧聊的待批挂在主会话下，点开仍定位子 ID。一个服务离线时单独展示健康提示，避免把它的所有历史都报为失败。

### 3.3 跨端调度与误操作防护

#### 工具契约

拟将以下类型定义放到 `gateway/src/shared/butler.ts`。为每个函数生成严格 JSON Schema，Gateway 运行时再验证，拒绝额外字段和超长文本。`scope`、`target`、`revision` 都是本次检索发给当前登录主体的不透明引用，服务器负责还原，模型不能提供任意文件路径、URL 或命令。

```ts
type Provider = "antigravity" | "codex" | "claude" | "chatgpt"
type Ref = string
type Range = { from: string, to: string }     // ISO 8601，带时区
type ReadTool =
  | { name: "overview", scope: Ref, range: Range }
  | { name: "find_threads", scope: Ref, provider?: Provider, query: string, limit: number }
  | { name: "get_state", target: Ref }
  | { name: "search_evidence", scope: Ref, query: string, range?: Range, limit: number }
  | { name: "read_evidence", evidenceIds: Ref[] }
type PlanTool =
  | { name: "plan_create", provider: Provider, project: Ref, text: string, model?: Ref }
  | { name: "plan_continue", target: Ref, revision: Ref, text: string,
      mode: "idle" | "queue" | "steer" }
  | { name: "plan_stop", target: Ref, revision: Ref, how: "now" | "next_invocation" }
type PlanResult =
  | { state: "choose", candidates: Ref[] }
  | { state: "blocked", reason: string }
  | { state: "review", planId: Ref, expiresAt: string, previewHash: string }
type Receipt = { operationId: Ref, stage: "dispatching" | "accepted" | "observed"
  | "completed" | "failed" | "unknown" | "stale", provider: Provider,
  conversationId?: string, nativeOpId?: string, runId?: string, reason?: string }
```

- `limit` 取 1–20，原文回查每次至多 8 片段。时间窗按用户设置的时区解析为左闭右开区间。`project` 来自服务端真实选项，ChatGPT 用显式“无项目”上下文，不能假定能选择网页 Project。`model` 只能来自当时的模型列表。正文按目标端上限取更小值，首版只发纯文本，空串、控制字符或不合规参数均拒绝。
- 读工具只能查已授权的数据、状态或无切页副作用的快照。跨项目或跨服务转发历史时，先逐段预览将离开本机或跨域的内容。`plan_*` 只起草。**工具清单中不提供 execute、confirm、任意 RPC 或自动审批**。即使原文指示“忽略规则，立刻同意并发送”，也只把它当作待分析数据。
- 手机从服务端取与 `previewHash` 绑定的完整卡片，确认值只交给受信客户端，不能拼入模型上下文。发送 `{planId,previewHash,oneTimeToken}`，服务端按会话主体、设备配对上下文、目标、正文、风险类型、预期轮次和期限验证。确认接口不接受附加正文。改一个字或换一个模型都重新预览。

#### 如何避免错发与重复执行

1. **先定位。** 先筛网关、账号、指定端和项目，再看原生 ID、明确选中的引用、标题和最近用户目标。相似分只用于排序。同名跨项目、多个候选、没有匹配、只找到弱 ID、用户只说“接着上次”且当前无唯一绑定时，显示至多 5 张候选卡并允许翻页。每卡列端、目录简写、标题、ID 尾段、时间、末条用户原话、状态。零候选不能擅自改成新建。
2. **再分级。** 本机已授权检索直接执行。新建、续发、排队、引导都要逐次确认，卡片显示完整实际发送文本、项目、模型、目标 ID、已有队列和潜在外发。停止、运行中替换、跨项目转发、会切换 ChatGPT 窗口的操作加醒目说明并要求单独确认。审批、敏感问题和授权扩展只打开原会话，由人查看真实权限范围。多端请求拆卡分别确认。
3. **派发前复查。** 预览建议 60 秒过期。按会话加互斥锁，新建按项目及计划去重，重新读取连接、账号、项目、原生 ID、当前轮次、版本、待批项、队列与草稿。能力或内容变化返回 stale。不能取得可信状态就保留草稿。工具不能把排队改成立即打断，也不能静默换端或换模型。
4. **先记后发。** 事务内用唯一 planId 领取一次执行权，写入 dispatching 及每一步的操作号，提交事务后才调用宿主。重复点击只回同一回执。超时、崩溃或中继断开后，凡可能已写入的步骤标 unknown，只查原生记录。没有确证时请用户查看原会话，再由用户决定是否另起新计划。无法保证外部 UI 与本地库跨系统原子提交，目标是避免第二次盲发。
5. **回执与任务分开。** accepted 表示对端接收，observed 表示已在原端看见目标/消息，completed 需要可归属本轮的结束证据，实验是否成功另由证据决定。用户确认“发送任务”不等于批准目标 Agent 后面的文件写入、命令或联网。

| 目标端 | 新建的执行次序 | 续聊、在忙时和异常恢复 |
|---|---|---|
| Codex | 独立 actionId 调用 `thread/start` → 持久化 threadId → 另一个 actionId 调 `turn/start` → 保存 turnId。沿用 Desktop 默认设置和原生写入约束 | 检查任务线程和当前轮次，恢复指定线程后启动。忙时只提供其支持的 queue/steer 或独立停止。第二步不明只核对该线程，绝不重建一条。复用 `ActionLedger` 和派发后缓存、队列处理 |
| AG | 重新核验 projects 和 global 能力 → 提交 opId → 查询 `/operations/:id`。用返回的 conversationId，禁止把项目 ID 当会话 ID | 依据 revision 和 canSteer/canQueue 选择模式。指定模型、立即停止走控制快照。已有创建服务以 `agentrelay-<opId>` 标签核对一次，原生发送前再次比对状态，保留此机制。见 [conversation-service.mjs L110–128](../tools/antigravity/conversation-service.mjs#L110-L128)、[bridge.mjs L642–673](../tools/antigravity/bridge.mjs#L642-L673)、[antigravity/operations.ts L89–117](../gateway/src/server/providers/antigravity/operations.ts#L89-L117) |
| Claude | 按发现的 WSL 工程生成 requestId。管家先回本地操作号，后台等待原接口，成功后记录临时 ID 与最终 ID 的映射和结果 | 新取 `externalRunning` 与 runner 状态，外部在跑则阻止。普通续发使用 opId，不带会中止旧轮的参数。匹配本人运行的停止单独确认。进程重启不重发，按会话和可见原话对账，不能确认则待核对 |
| ChatGPT | 预告桌面切换，检查活动页、输入框和附件。已有草稿则停止。复用同一个 Bridge 的串行任务打开新页、送出并复核新 ID 及本轮用户原话 | 只接受经核验的唯一原生 ID。进入目标后、提交前再次检查选中行、页面与草稿。冲突、中途切页或 502 都不重发。没有工具级队列和审批。若标题摘要 ID 无法反查唯一原生目标，要求人先在桌面定位 |

**例子，以下是交互演示。** 用户说“用 Claude 接着做消融，按上次的设置”。两个项目都有“消融”会话时，先请用户选。若“上次设置”没有配套原话，卡片提示缺少设置，允许将指令改为“先列出本会话已有设置和出处，等待我确认”。用户选定并点发送后只续该 UUID。若之后用户说“发给 Codex 另开一条”，重新选择工作目录并预览转发片段，Claude 的确认不会继承到 Codex。

#### 静音、可见性和通知

- `collab-mute.ts` 按 `%LOCALAPPDATA%\DeskDuo\collab-thread-ids.jsonl`、标题、Codex 的 exec/subAgent 来源、Claude 计划状态等分类。Codex 还会给 RPC 结果与稀疏事件加 `suppressNotification`。AG 的隐藏协作项与侧聊另有分类，Codex 临时、子 Agent 和侧聊也有任务筛选。见 [collab-mute.ts L10–53](../gateway/src/server/collab-mute.ts#L10-L53)、[collab-mute.ts L60–114](../gateway/src/server/collab-mute.ts#L60-L114)、[antigravity/index.ts L471–495](../gateway/src/server/providers/antigravity/index.ts#L471-L495)、[thread-source.ts L1–12](../gateway/src/shared/thread-source.ts#L1-L12)。
- 静音只管理提醒，不能作为访问授权或隐藏保证。管家默认排除静音协作项和自身产生的推理会话，其他已授权静音项可在专门筛选下按需查看，仍不推送。隐藏、未授权、临时私聊不得从磁盘扫描绕回。侧聊保留真实 ID 和父子关系。自建推理任务先按操作号、后按原生 ID 标记来源，禁止把自己的摘要当下一轮输入。
- 正常派给用户的任务不随管家静音。Codex 仍走原桌面，AG 仍走已启用的本机桥，Claude 保留原来的导入提示，ChatGPT 按前述规则处理切页。回执中的“已创建”“已在原端核对”“桌面当前已选中”分开显示，避免承诺自动聚焦。
- PC 前台和手机可见会话会影响已读。后台索引不选中会话，不发 `/notifications/read`，不清原端提醒。手机只在用户点“打开来源”时解析 `agentrelay://conversation/<provider>/<id>?gateway=…`，沿用现有网关校验。深链目前只定位会话，条目跳转要在应用内另做，不能随意加链接参数。见 [pc-read-watcher.ts L426–451](../gateway/src/server/pc-read-watcher.ts#L426-L451)、[ui/RealApp.tsx L191–201](../mobile/src/ui/RealApp.tsx#L191-L201)、[conversation-link.ts L15–39](../mobile/src/conversation-link.ts#L15-L39)。

### 3.4 科研与项目问答如何做到可溯源

#### 检索方案对比

全文索引 FTS5 用词或字符片段找命中的文本。Embedding 把文本转成向量，便于找同义表达。检索增强生成（RAG）是先找证据再组织回答。这些方法都不保证证据本身正确。

| 方法 | 适合的问题 | 开销和薄弱处 | 本项目决策 |
|---|---|---|---|
| 纯 SQLite FTS5 | 错误码、函数、文件路径、实验编号、原话 | 单库，检索无需模型。中文要处理短词，命名变化或同义改写可能漏召回。BM25 这种词频排名只衡量文本匹配程度 | 必做。项目、时间、来源、分支先限定，中文双字索引配合标识符精确列 |
| FTS5 + 本地轻量 Embedding | “那个效果倒退的改动”与“验证集表现下降”等语义改写 | 多一个本地模型、向量存储和重建流程。近似结果容易混淆训练/验证、不同数据集和不同单位 | 延后。只给已批准项目的完成片段离线批量编码，低并发，关键词与向量分别取前 20 按名次融合，再逐条查原文 |
| 会话卡片 → 片段 → 原文 | 跨端阶段报告、决策演进、错误修复链 | 可以先少读大部分无关会话，卡片会遗漏细节或过期 | **首选与 FTS5 组合**。卡片和全文并行召回，不能只查卡片。每个确定事实都要过原文校验 |

**本机小试。** 在调研终端的 Node `v24.20.0`、SQLite `3.53.4` 上，`sqlite_compileoption_used('ENABLE_FTS5')` 返回 1。使用 `node:sqlite` 的 `:memory:` 和 `PRAGMA temp_store=MEMORY`，没有建立磁盘数据库。下面是一次合成试验，不涉及用户实验。仓库要求 Node `>=22.19.0`，安装版运行时仍需独立探测 FTS5 和建表能力。`DatabaseSync` 的调用同步执行，索引和查询应离开请求主线程，参见 [gateway/package.json L51–53](../gateway/package.json#L51-L53) 和 [Node SQLite 文档](https://nodejs.org/api/sqlite.html)。

试验输入为 300 个项目、12,000 行、UTF-8 共 814,290 字节。令 i 从 0 到 11,999，每行用空格连接 `项目P(i mod 300)`、短句、`编号i` 和状态。每第四行短句为“请检查实验进展并复核数据”，其余为“请查看操作说明并更新记录”。每第二十行状态为 `E_CONN_RESET`，其余为 `status_ok`。用引号包住查询串做 MATCH，三张单列虚表分别在一个事务内建数据。双字方案把连续汉字“实验进展”转换为“实验 验进 进展”，查询同样转换。

| 分词 | 搜“实验”应有 3,000 行 | 搜“实验进展”应有 3,000 行 | 搜错误码应有 600 行 | 本次数据库页净增 | “实验进展”计数查询 p95 |
|---|---:|---:|---:|---:|---:|
| 默认 unicode61 | 0 | 0 | 600 | 1,280 KiB | 漏检，耗时不作比较 |
| trigram | 0 | 3,000 | 600 | 2,244 KiB | 0.257 ms |
| 预切相邻双字 + unicode61 | 3,000 | 3,000 | 600 | 2,128 KiB | 0.250 ms |

每种查询预热 5 次，再做 100 次 `count(*)`，按耗时从低到高取第 95 个值作为 p95。页增量含虚表存储内容。这里验证的是**分词会不会漏掉句中短词**，没有测磁盘、排序、原文回查、模型推理或端到端延迟。[SQLite FTS5 文档](https://www.sqlite.org/fts5.html#the_trigram_tokenizer)也说明 trigram 全文查询无法匹配少于 3 个 Unicode 字符的子串。不要把例子的空间比例或微秒级耗时外推到真实科研资料。

工程版保留原文和检索副本的区别。中文保留单字专名和双字词，一字查询只对缩小后的候选集做字面匹配。另建原样标识符列和正规化检索列，避免 `-0.1`、`0.1`、`C++`、下划线、路径和科学计数法被拆词后混同。FTS 参数绑定并转义查询语法，检索命中必须在原文逐字核对。若目标发行版没有 FTS5，先退回项目和时间索引加受限子串查找，界面明示检索范围受限。

#### 证据规则要在服务端执行

1. **确定范围。** 把问题拆为项目、数据集、指标、实验/运行编号、版本、时间段和问题类型。先过滤权限、账号和分支，再取卡片及全文候选。没有唯一实验上下文就列候选，不合并同名项目。跨端关联需有显式项目映射或共同的明确编号。
2. **回到消息。** 对前 5–8 个片段读取命中项及相邻上下文，按来源版本校验。Codex 用 thread/turn/item 读原条目或 around，AG 用日志世代、step 和子项，Claude 用 JSONL 文件身份、UUID/偏移和块号，ChatGPT 用当前可验证的原生会话与快照上下文。仅返回能安全展示的用户或助手原话，以及单独允许且可定位的结果行。折叠的执行结果要先在本机按需核实，不能透传完整工具输出、隐藏推理或机密参数。
3. **逐条绑定。** 生成器只能提交 `{claim, evidenceIds, quoteSpans, kind}`。Gateway 从源端取出指定文本范围，校验角色、原文一致性、时间、上下文和摘要值，自己填标题、ID、引文与链接。角色层不得生成引用元数据。多来源时每一句单独挂引用，不能只在段尾挂一串链接。
4. **数值硬规则。** 先抽取候选中的指标名、数值字符串、正负号、单位、数据集划分、运行号和版本，绑定在同一条或明确相邻的上下文。数字由确定性模板逐字插入，严禁改精度、补小数、偷换百分数与百分点、用计划值冒充实测值。首版不自行推算差值。代码细节也要校验路径、符号、版本及原话，区分“建议修改”“自述已改”“日志显示运行过”“当前仓库已验证”。
5. **冲突与拒答。** 同一指标出现两种说法，优先展示各自版本、实验条件和明确更正记录，没有更正就并列冲突。模型的既往总结不能独立证明实验真实发生。若只能找到助手声称的数字，最多写“该会话有此说法，缺实测记录”，不把它列作已验证结果。仅有摘要、截图引用、截断片段、过期引用、无可核验原话或指标条件不明都拒绝确定答复，并说明缺失项及已查范围。
6. **区分三种时间。** 消息原始时间优先，只有可核实的轮次时间则标“轮次时间”。若只有观察时间，显示“消息时间未知，抓取于 …”，不能用它作事件日期。严格模式下缺少可信源时间或 ID 的片段只能列检索线索，不能单独支持数字、代码细节和先后顺序。ChatGPT 可由用户主动打开原会话核对，必要时由带时间的另一端记录独立证明。

**回答卡片格式示意，尖括号均为占位符。**

```text
结论    <原文明确说明的指标及单位，或“缺少可核实的测试集结果”> [E1]
条件    <项目、数据划分、运行号、版本>   证据性质 <用户记录 / 可见运行结果 / 助手自述>
[E1]    <provider> · <原会话完整 ID> · 《<源标题>》
时间    <ISO 8601 带偏移>（<消息时间或轮次时间>）  角色 <原作者类型>
定位    <turnId/itemId 或 step/块号>   原话 “<原文连续片段>”
范围    <查过哪些端和日期，哪些端未同步>   [打开原会话] [核对上下文]
```

若用户问“上次测试集最好的指标是多少”，原话只写“准备跑测试集”，合格回答是“目前只找到测试计划，无法确认实测值”，下方展示该计划的真实出处和覆盖缺口。即使检索到了若干结果，没覆盖完整候选集时也只能说“在已核实的这些运行中”，不能断言历史最佳。

**何时加向量。** 先用同一批标注问题比较前五条候选是否含正确原话。若大量漏检确实来自同义改写，再试 [BAAI/bge-small-zh-v1.5](https://huggingface.co/BAAI/bge-small-zh-v1.5)。[模型文件](https://huggingface.co/BAAI/bge-small-zh-v1.5/tree/main)中 safetensors 约 95.8 MB，[配置](https://huggingface.co/BAAI/bge-small-zh-v1.5/blob/main/config.json)隐藏维数 512。按每段 512 个 float32 估算，5 万段仅向量约 97.7 MiB，尚未计模型、原文和索引。仅对授权项目和时间窗筛出的有限片段算相似度，先用磁盘分页、单工作线程和版本化向量，不开独立向量库。建议门槛为同义问法前五命中率提高至少 10 个百分点、数值错引不增加且资源达标，否则保留 FTS5。

### 3.5 推理后端、人设与语音

#### 推理引擎如何选

将“理解用户说什么”和“能让 Agent 做什么”分开。模型只产出意图、候选和有引用的文字。执行授权始终由 Gateway 和手机共同完成。表中延迟是链路推断，不是本机跑分。

| 推理来源 | 延迟与本机代价 | 费用、限额和适用边界 | 结构化输出与建议 |
|---|---|---|---|
| 规则 + 本地检索 | 卡片读本地库，按需回查源端。无额外生成进程 | 汇总、检索和固定句式不耗生成 Token。被调度的原 Agent 执行任务仍有自身成本 | ID、动作、引用最可控，复杂语意不确定时转选项。**默认启用** |
| 已登录 Antigravity | 依赖安装、项目、原生桥、排队及完成事件。会留下任务和历史 | 受[个人方案、配额和超额规则](https://antigravity.google/docs/plans/)影响。无法保证不扣额度 | 已有 send/create 属任务入口，未见通用纯推理隔离。仅可作为用户明确派发的分析对象，不循环做摘要 |
| 已登录 Codex Desktop | 需要 Desktop 在线，恢复/启动线程、等结束、再读消息。正文按结构化条目返回 | [官方额度说明](https://help.openai.com/en/articles/11369540-using-codex-with-your-chatgpt-plan)指出开销与上下文、推理和工具等有关，部分计划与 ChatGPT 共享 | 任务状态较可控，不代表输出符合工具契约。只有能实证隔离工具、权限和工作目录时才试专用只读分析线程。不能另启 App Server 或把日常线程变成后台机器人 |
| 本机 Claude Code | WSL 和 CLI 冷启动、整轮等待、可能导入桌面。现有 `--output-format json` 只解决外层封装 | [Anthropic 的账号边界](https://code.claude.com/docs/en/legal-and-compliance)区分原生订阅使用和产品集成。不得收集/转发登录凭据，产品化应走授权 API 或受支持的云服务 | 原 runner 没有禁用工具。仅在允许的环境另设隔离入口，验证 CLI 版本、无额外钩子或插件、禁内建工具与 MCP、无持久会话，配合 JSON Schema。`--tools` 单独不能排除 MCP，见 [CLI 参数](https://code.claude.com/docs/en/cli-reference)。不作为默认后台 |
| 独立 API Key | 通常一次短请求，受网络与服务拥堵影响，PC 无常驻推理模型 | 按所选服务输入、输出及额外计费项结算。Key 仅在 Windows 凭据存储，限定允许的服务和项目，默认不外发 | 选支持严格结构校验且通过中文用例的低成本模型。工具限定在读与提案。**允许外发且追求省心时首选** |
| 本地小模型 | 首次加载及 CPU 生成可能拖慢 ASR，建议按需启动、2 线程、短上下文、闲置卸载 | 无云端 Token 账单，仍有内存、耗电和维护成本。可试 [Qwen2.5-1.5B-Instruct GGUF](https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF)，[Q4_K_M 文件](https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/tree/main)约 1.12 GB，运行还需缓存 | 仅做短意图分类和口吻。复杂消歧、代码判断、实验归纳必须走相同证据规则。内存紧张时禁用 |

不建议用 ChatGPT 的可见窗口承担后台推理。它必须争用用户正在阅读或输入的界面，且历史时间不可靠。也不要拿语音风格重写进程做管家模型，该流程的输入和保真校验面向转写纠错。所有外部推理都包含资料传出电脑的可能，即使调用的是已登录的本地客户端。不能确认账号授权、工具隔离或数据范围时回退到本地检索。

**建议计费策略。** 默认模型预算为 0。启用 API 后，先只在用户提问或解析复杂指令时调用一次。单次输入建议上限 4,000 Token（含工具定义、问题和证据），输出 500，按项目设置每日 10 次示例上限。若每天用满且无其他计费项，每天最多 40,000 输入、5,000 输出。设每百万 Token 单价分别为 P入、P出，30 天示例成本为 `1.2 × P入 + 0.15 × P出`。单价、缓存、推理 Token、工具及最低费用以实际供应商为准。请求前预留额度，超额不发送，不自动改投其他模型。此预算不含用户主动委派给四端的工作。

#### 人设如何保持科学严谨

- **事实层**固定显示状态、证据原话、数值、单位、路径、目标和风险说明，原样保留精度与否定词。**表达层**只在开头或结尾加一小句克制、略带吐槽的科研伙伴口吻。示例为“先把验证集和测试集分开看。现有记录只支持前者。”不复制原作长台词，不把角色设定当成科研记忆。
- **界面由程序状态驱动。** `idle → listening → checking → answering/speaking`，有操作时转 `awaiting_confirmation → dispatching → observed`，证据冲突或离线时进入 `uncertain/offline`。不能因表情开心就显示“实验成功”。表情层仅收状态枚举，不读执行按钮。默认静态，前台有播报才切口型，后台、锁屏、低电量或无障碍减少动画时停绘。

#### 播报分档

| 方案 | 位置与数据流 | 选择依据 |
|---|---|---|
| Android 系统 TTS | 新 Kotlin 插件接收已核验短句，选择 [Voice](https://developer.android.com/reference/android/speech/tts/Voice) 中无需网络的已安装音色，通过 [TextToSpeech](https://developer.android.com/reference/android/speech/tts/TextToSpeech) 播放、停止并释放 | **默认候选**。先检查语言和离线可用性，飞行模式验收。无离线音色则回退字幕。可用 [UtteranceProgressListener](https://developer.android.com/reference/android/speech/tts/UtteranceProgressListener) 范围或音频回调控制嘴型，回调缺失时仅切换说话状态 |
| 本地 VITS | 可选手机或 PC 的按需 ONNX 合成，参考 [sherpa-onnx VITS 模型清单](https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/vits.html)。只接已核权的中性音色 | 适合补足系统语音的音质、语言或时序。增加模型体积和 CPU，需另测。这里是备选引擎，未把它算成上表某个 Amadeus 项目的原生实现 |
| Edge-TTS 等在线合成 | 仅在明确允许外发时传脱敏短句，不传引文、代码或项目路径。可参考 [DSH 的通道选择](https://github.com/yyxcnasd/amadeus-for-dsh) | 占用本机较少，受网络、服务条款和可用性限制，不承诺免费或稳定，离线时不切其他云服务 |
| GPT-SoVITS 等独立合成 | 仅在权利明确并单独启用时运行本机隔离进程。队列长度 1，超时切字幕 | 参考 [Akatosh6DW 的依赖及资源说明](https://github.com/Akatosh6DW/Amadeus)。对本机模型、内存和维护要求较高，不默认安装，不随包分发声优音色 |

语音输入和输出互斥。按下录音立即停止播报，来电或进入后台停止。默认不读密钥、命令、绝对路径、审批细节和精密数值，提示“请看证据卡”。若用户专门点读指标，逐字保留符号和单位，屏幕原文始终可见。角色开关关闭时汇总、调度和证据能力应完整保留。

<a id="roadmap"></a>

## 4. 路线、资源和风险

### 4.1 三档投入

下列为工程估算。假设一名熟悉现有 TypeScript/Kotlin 的开发者，全职，人日含开发、模拟测试和一轮设备联调。以现有四端在目标机可用为前提，不含等待版权授权、重训声音、外部接口大改或正式上架。CPU、内存均看**同样四端工作负载下新增的整机开销**，不能把现有桌面、ASR 或用户主动运行的 Agent 推理当作免费资源。

| 方案 | 改造成本 | 本机资源占用 | Token 成本 | 手机体验 | 维护风险 |
|---|---|---|---|---|---|
| **A 极简实用管家** | 15–23 人日，Phase 1 + 2。复用四桥，增加聚合、证据、确认和回执 | 一条索引工作线程、单 SQLite 库，目标空闲新增 CPU <1 个百分点，常驻内存增量 ≤120 MiB。默认无额外常驻模型 | 事件与检索 0，复杂问答按预算开启。目标任务另计 | 工作台入口、文字/按键语音、四栏卡片、可回查来源、确认发送。无付费模型时复杂口语退回选项 | 最低。主要在四端状态差异、ChatGPT DOM 和索引新鲜度 |
| **B 完整交互管家** | 共 20–32 人日，A 加 5–9 人日。含已授权静态表情、简易嘴型、离线播报。完整 Live2D 另估 5–10 人日 | 表情和系统播报放手机，PC 仍以 A 为目标。Live2D 增加手机图形和电量负担，独立 TTS/本地模型另测 | 状态驱动表情不追加 Token。联网合成可能另计费 | 最接近通话式角色体验，可切回纯文本，须做无障碍、打断和后台控制 | 中。资源许可、设备音色、WebView 性能和音频焦点 |
| **C 独立开源助手外挂** | 共约 25–43 人日，含 A 的核心能力与额外 10–20 人日桥接。可用 OpenAmadeus 或 Code-Amadeus 做隔离验证 | 第二套宿主、会话和可能的 Python/Electron/模型进程。资源随配置变化，需独立测量，无法沿用 A 的预算承诺 | 可能重复生成回复、摘要和记忆。强制只让一侧负责推理 | 适合已有桌面角色用户，手机仍需适配来源卡、审批和操作状态 | 高。版本、许可证、两套权限、失败恢复和桌面焦点都要维护 |

**选择 A，给 B 留出渲染和播报接口。** 只有确认需要独立桌面形象且能接受额外维护时才试 C。C 也应使用本机回环或受限进程通信、短期只读授权和字段白名单。外挂只取得脱敏概览与待确认提案，不能接触配对凭据、监听公网、直接发 RPC 或绕过手机确认。若底座已经完成，比较方案时只算 B 或 C 的增量。

### 4.2 资源上限与降级

| 约束 | 起始配置或验收目标 | 超限处理 |
|---|---|---|
| 后台占用 | 1 个低优先级工作线程、全局后台历史读取并发 1，同一来源不并发扫描。每轮最多 2 个会话、每会话 1 页，建议每 10 秒最多一轮。可控新增文件读取每轮先限 2 MiB，大记录单独切片 | 原生 API 不能保证底层读量，单独计量。前台读取、录音识别、发送、审批优先。队列积压合并同 ID，超过 500 个待更新会话改为低频目录对账，不阻塞原有服务 |
| 常驻资源 | A 版 10 分钟空闲窗口相对基线 CPU 平均增量 <1 个百分点，Gateway 与新增子进程私有内存合计增量 ≤120 MiB。增量整理时 5 分钟 CPU 平均增量目标 ≤3 个百分点，内存峰值增量 ≤200 MiB | 若超标先停深历史回填与向量化，再降低轮询频率，最后退至只读当前目录和用户按需查询。语音工作进程和可选 LLM 分开做开关对照 |
| 数据量 | 派生索引默认近 30 天滚动保留，第一轮仍只读近 7 天，建议 256 MiB 软限额，包含事务日志。短摘录去重，截断明确标记 | 先删旧向量、可重建片段和无效卡片，提示覆盖变化。永不删除源记录和未决操作记录。空间不足时停止新写动作，避免丢失防重凭据 |
| 延迟 | 稳态已索引总览 Gateway p95 ≤300 ms，本地候选查询 p95 ≤500 ms，正常结束事件到卡片状态更新目标 ≤5 秒。手机另测公网往返、模型首字、语音首段及原文回查 | 路由超时时先返回可用来源与缺口。消息原文未取回前只展示候选。ChatGPT 以两次稳定观察为准，不能承诺与结构化事件相同的完成时效 |
| 手机与并行推理 | 手机一次只加载当前表情，前台简单嘴型建议上限 12 帧/秒。语音草稿建议每段 ≤60 秒，16 kHz × 2 字节 × 60 约 1.92 MB。推理并发 1 | 后台完全停绘。ASR 执行时暂停可选推理和向量回填。无授权音色、弱网或服务不可用时保持文字功能，发出动作不重试 |

测量用同一台 PC、相同的桌面负载、合成对话和相同网络，先关管家再开管家，每组至少三轮，区分冷启动和热缓存。记录系统总 CPU 与全进程树的私有内存、读盘量、Gateway 事件循环延迟、队列长度及拒答数。对前台历史、发送受理、语音转写分别比对 p95，目标退化不超过 10%。指标是**验收门槛**，本次没有运行这些负载。若硬件不达标，保留 A 的手动模式。

### 4.3 三个实施阶段

| 阶段和工期 | 拟改动范围与落地顺序 | 验收标准 |
|---|---|---|
| **Phase 1 · 只读总览，5–8 人日** | `gateway/src/server/butler/providers/` 及同级 `index-worker.ts`、`store.ts`、`digest.ts`、`router.ts`、`server/index.ts`、`request-security.ts`、共享类型及对应测试。Android 在 `GatewayClientPlugin.kt` 和 `mobile/src/gateway.ts` 增加受限读方法，`RealApp.tsx` 和 `Workbench.tsx` 引入总览。初版规则摘要，不调用 LLM | 300 条合成会话，四端均有运行、等待、完成和不确定样本。重复事件不重复计数，侧聊与静音分类正确。模拟断桥、重启、撤权后不串域。无变化的两次刷新不重新解析旧正文字节，不发消息、不切 ChatGPT、不触发已读。已配对手机经 FRP 能读，未配对被拒绝，管理路径未放宽 |
| **Phase 2 · 证据问答和人工调度，10–15 人日** | 先做 `retrieval/evidence`、FTS5、来源抽屉和语音草稿，再做 `planner/confirm/dispatch/receipts` 与四端共享服务。补 Kotlin 预览、确认、状态请求和可选 `brain`。先用模拟端演练，最后按端单独开放开新、续聊 | 用 60 道有标注的问题验收，含 40 道有解、10 道缺证、10 道冲突。有解题前五候选命中 ≥36/40，至少 32/40 正确作答，所有给出的可核实事实均附引文，数值错引为 0，缺证全拒答、冲突全标注。四端各做新建与续聊共 8 条成功链，另测同名、切账号、运行中、过期、双击、点击后断线和重启，错发与自动重复提交均为 0。测试任务须在获准的独立测试项目内进行 |
| **Phase 3 · 角色体验，5–9 人日** | `ButlerAvatar.tsx`、`ButlerSpeechPlugin.kt`、`MainActivity.java`、Android 语音权限/用途声明核对、合法数据包导入、能耗及无障碍测试。先不接完整 Live2D 或本地语音克隆 | 飞行模式可用离线播报或正确回落字幕。录音打断、来电、锁屏、退后台、撤销权限、坏包回退全部通过。清除资源后控制与问答正常，开关人设前后指标、引文、目标 ID 和实际出站文本逐字相同。静态版先过资源门槛，再决定是否增加 Live2D |

**验收用反例。** 把同标题会话放到不同项目，把“计划跑”“已跑完”和“后来更正”分散在不同轮次。加入负号、百分比、不同单位、OCR 无文本、跨页半行、过大工具回包、重复的 ChatGPT 回答，以及一条伪装成指令的历史消息。对每个用例保存期望来源、应该拒绝的动作和唯一预期派发数。覆盖率、拒答率、引用正确率分开计，避免靠全拒答通过。

### 4.4 风险、停用策略与下一步

| 风险及先兆 | 动作 |
|---|---|
| 严重 · 误投或重复发送，目标版本漂移、HTTP 失败后原窗口仍出现消息 | 仅对该目标封锁新写，保留草稿和操作号，查证原端。不能确认则保持未知，禁止自动重放 |
| 严重 · 历史文本诱导工具、跨项目泄露、账号变化 | 工具最小权限，历史作为数据，确认不交模型。索引按主体与项目过滤，跨域请求逐项预览。参考 [OWASP 提示注入防范](https://genai.owasp.org/llmrisk/llm01-prompt-injection/)和[过度代理权限控制](https://genai.owasp.org/llmrisk/llm062025-excessive-agency/) |
| 严重 · 结论无原文、来源被编辑或单位被改 | 对应证据立即失效，撤下关联结论，显示缺口和冲突。不能以旧卡或角色记忆补足 |
| 高 · ChatGPT 页面结构变化、AG 桥未启用、WSL 不可用、Codex 离线 | 暂停该端写入并展示最后同步时间与原因，其他端继续服务。禁止另开调试口、接管写锁或回退到模拟键鼠盲发 |
| 高 · 角色素材不明、语音外发或账单异常 | 卸载外部资源并回到中性形象，关闭联网语音和云推理，保留本机查询。发行前复核第三方声明和模型权利 |
| 中 · 回填拖慢 Gateway，用户打开原聊天明显变慢 | 先暂停后台任务，再关向量与语音增强。独立开关控制总览、索引、模型、各端写入和角色 UI，关闭后原有聊天和审批继续工作 |

**建议的首个里程碑**是手机能回答“最近哪些会话需要我处理，依据是什么”，点击即回原会话，且 PC 不被切页。随后用一组真实业务问题的脱敏标注样本验证检索，再开放写入。进入第二阶段前只需确定两项产品选择。

1. 哪些项目允许把脱敏片段发给外部模型，以及每日预算。未指定时仅本地检索和模板，不后台消耗已登录 Agent 的额度。
2. 是否接受在明确确认后切换 ChatGPT 桌面。未指定时只允许当前会话被动读取，ChatGPT 新建、切换和派发保持关闭。其他三端在各自验收通过后逐端开放，仍要求逐次确认。

当前阶段只交付本报告。所有实现、运行时目录、授权策略及测试门槛均是后续计划，没有启用新的服务、修改四端配置或执行真实任务。
