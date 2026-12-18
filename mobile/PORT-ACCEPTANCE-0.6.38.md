# AgentRelay 0.6.38 手机前端移植验收

基于最新上传 0.6.37 源码，将前一轮 Claude 增量三方合并到本次版本。完整保留新版局域网路由、Codex Heartbeat 过滤、离线发件箱、草稿/模型偏好、Antigravity 模型家族与推理强度、连接诊断及旧缓存清理。

## 已执行验证

- 51 项单元测试通过，TypeScript 与 Vite 构建通过。
- 最新基线 multi-provider-ui.py --control-only 合成 UI 回归通过。
- Claude 会话、工具/文件预览、审批、提问、停止、交接、未知回执恢复、393px 窄屏通过。
- 新增离线场景：Claude 不进入原 Codex/Antigravity Outbox，重连后不自动重发。
- 外部历史允许先编辑草稿；未确认交接时无发送入口、无请求。

## 逐字节保留的新基线文件

- `mobile/src/local-preferences.ts`
- `mobile/src/outbox.ts`
- `mobile/src/antigravity-control.ts`
- `mobile/src/antigravity-models.ts`
- `mobile/src/antigravity.ts`
- `mobile/src/codex-conversation.ts`
- `mobile/src/codex-models.ts`
- `mobile/src/ui/ChatUsage.tsx`
- `mobile/src/ui/NewAntigravityConversation.tsx`
- `mobile/src/ui/chat.css`
- `mobile/tests/existing-chat-fixture.js`
- `mobile/tests/multi-provider-fixture.js`
- `mobile/tests/multi-provider-ui.py`

## 边界

合成浏览器使用缓存的 Chrome headless shell。未在实体 Android、真实 Windows 主机或真实 Claude 账号上完成端到端联调。生产前端代码在最终 UI 验证后冻结，并交由 Android 构建同步。
