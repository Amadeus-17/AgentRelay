# Windows 网关更新预告

更新程序在已配置的网关数据目录原子发布 `gateway-restart-notice.json`。示例使用合成值。

```json
{"id":"816c6754-f58a-449f-8511-260dbec01bda","at":"2026-12-02T18:30:00.0000000Z","version":"0.6.4"}
```

`id` 每次更新随机生成。`at` 使用 UTC，`version` 是三段数字版本。更新程序发布文件后留出约三秒给网关发送预告，完成更新或退出更新流程后清理该文件。每个网关进程只处理启动后生成的近期预告。

已完成设备认证和同步的客户端通过现有 WebSocket/SSE 收到下列消息。消息与当前打开的对话无关。服务端会附带既有的 `epoch`、`sequence`。

```json
{"type":"bridge.status","status":"restarting","message":"网关即将重启几秒"}
```

安卓客户端可在共用连接上匹配上述 `type`、`status` 和 `message`，在当前页面短暂显示横幅。重复收到同一 `epoch`、`sequence` 时只提示一次。重启后的连接沿用现有的重连逻辑。
