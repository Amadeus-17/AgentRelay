# Codex Remote 上游基线

网关基于 Codex Remote 0.3.2，固定为提交 `dcfcea2d81fbf214c4c639fcb5be4baa35b60ca8`。`package-lock.json`、`LICENSE` 和 `THIRD_PARTY_NOTICES.md` 随源代码导入。[固定提交](https://github.com/CoralFlower325/Codex-remote/tree/dcfcea2d81fbf214c4c639fcb5be4baa35b60ca8)

P0 仅新增此说明。双窗的网关改动从后续阶段开始记录。

## P2

- 新增本机管理页 `/deskduo`，使用原有网页登录。管理页显示 Tailscale 入口、生成配对二维码、列出并撤销设备。
- `LAN_HOST=tailscale` 时只绑定已发现的 Tailscale IPv4，丢失地址后关闭入口并在恢复时重新监听。入口只接受 Tailscale IPv4 来源。环境变量保持上游原有未配置默认值，双窗的启用方式见项目 README。
- `/api/app/pair` 签发现有 HttpOnly 会话 Cookie。`/api/app/renew` 更新已登记的安卓会话。设备身份值只按 SHA-256 写入登记文件。
- `auth.ts`、`session-store.ts`、`session-connections.ts`、`api-boundary.ts` 和 `index.ts` 增加对应入口。保留现有浏览器 HTTP、WebSocket 和 SSE 认证。
