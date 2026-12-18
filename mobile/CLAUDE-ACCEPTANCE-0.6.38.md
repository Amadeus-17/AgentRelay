# AgentRelay 0.6.38 Android 移植与验证记录

本次以新上传源码的 Android 0.6.37 / versionCode 55 为基线，将上一交付的 Claude CLI 功能做三方移植。最终为 0.6.38 / versionCode 56，applicationId 继续使用 `local.deskduo.app`。

## 最新修复的保留与衔接

`Build-Release.ps1`、`AndroidManifest.xml`、`PhoneRoutes.kt`、`LinkHeartbeat.kt`、`HistoryMedia.kt`、`SecureTokenStore.kt`、`TailnetConnections.kt` 和 `AntigravityGateway.kt` 与这次上传基线逐字节一致。

`GatewayClientPlugin.kt` 与 `KeepAliveService.kt` 合并两侧改动，保留 LAN / Tailscale 路由选择、固定证书、心跳与网络变化检测、读取专用执行器、诊断和恢复策略，加入 Claude 的方法、事件与任务通知。Claude HTTP 地址使用新基线的 `gatewayEndpoint`，后台状态读取跟随实际选中的路由，不再固定走旧版 Tailscale 路径。

原有读取恢复策略抽到 `PhoneRequestRecovery.kt` 供真实调用和定向测试共用；行为保持为读取可恢复，写入仅在明确未发送的 DNS/连接失败时可恢复。超时、EOF、响应丢失、一般 I/O 中断均不自动重复写入，Claude 的操作回执查询继续处理不确定结果。

新增 `Sign-Release.ps1` 可仅签已有 Release APK，其默认输出版本从 `build.gradle` 读取；用户最新的 `Build-Release.ps1` 保持不变。

## 本次实际验证

| 检查 | 结果 |
| --- | --- |
| 移动前端 | 前端移植任务完成 TypeScript、Vite、51 项测试及 Claude / 既有多 Provider 合成回归 |
| Capacitor sync | 通过，最终资产已同步 |
| Android JVM 测试 | **45 通过，0 失败，1 跳过**；共 46 项、9 个测试套件 |
| Claude 路由回归 | LAN 地址与恢复后的 Tailscale 地址均使用所选路由，保留配对身份和原生凭据 |
| 不确定写入回归 | MockWebServer 收到 POST 后主动断开，真实 HTTP 测试确认只收到 1 次请求，恢复回调没有执行 |
| 读取恢复回归 | 断开的读取可恢复一次；明确未发送与超时/EOF/一般 I/O 的分类测试通过 |
| `:app:assembleDebug` | 实际编译成功 |
| `:app:assembleRelease` | 实际编译成功，未签名 |
| 最终 Gradle 批次 | 缓存离线构建通过，含 JVM 测试及两种 APK |
| APK 核对 | aapt 包 ID / 版本、ZIP CRC、签名状态与 67 个最终 Web 资产逐文件一致性通过 |

跳过的是最新基线原有的 `PhoneRoutesTest.incorrectFingerprintStopsBeforeCredentialIsSent`。它需要运行环境具有 RFC1918 私网地址，当前构建环境没有该地址，测试通过 `assumeNotNull` 跳过。没有删除或放宽此测试，也没有把它计为通过。

工具链：JDK 21、Gradle 8.11.1、AGP 8.7.2、Android API 35、Build-Tools 34.0.0。为取得最新基线新增的测试依赖，构建环境曾使用网络代理；代理设置没有写入项目。最终任务批次在缓存离线模式完成。

## 最终 APK

两份 APK 的 applicationId 均为 `local.deskduo.app`，versionName 为 `0.6.38`，versionCode 为 `56`，minSdk 为 26，targetSdk 为 35。

| 产物 | 字节数 | SHA-256 |
| --- | ---: | --- |
| Debug APK | 29320005 | `a6d1c9f2c371a52841153ffd5af6781d8c1263274fb7bd7a15f4a32a1b87533a` |
| Release unsigned APK | 27811471 | `00b52ddc6590fa0bdf72be3140ab0534f90fa24fdf552f5481bd118b077cfd96` |

Debug 已通过 apksigner 验证，其测试证书 SHA-256 为：

`0cf17f3c31a5eac1630f1ee10f2eddfa23a961e226a875acc2dd641e304b30fd`

Release 的签名验证按预期失败，因为它尚未签名，不能直接安装。

## 签名与覆盖升级

最新附件仅含源码，未提供当前 0.6.37 APK，因此本次不能核对当前安装版证书。之前提供的 0.6.22 APK 证书为 `c2d6e3fb5d5f70a0e12bcd605bba0b271084071ad38971eab3d97bbc3d58f07e`，与本次 Debug 证书不同。

要保留当前 App 的配对、草稿与数据，须使用当前正式发布版本对应的原密钥签署 Release。可以使用 `Sign-Release.ps1` 对已有 APK 签名，也可以沿用最新 `Build-Release.ps1` 重新构建签名。不要为了避开证书冲突而卸载原 App。

签名脚本默认使用 `%LOCALAPPDATA%\DeskDuo\AndroidSigning\DeskDuo.jks` 与同目录 `key-password.txt`，密钥别名 `deskduo`，可通过 `-SigningDirectory` 指定原目录。脚本不会生成新密钥或更换 production key；私钥应留在用户本机。由于未提供原密钥，本次没有执行正式签名或实际覆盖升级。

## 验证边界

本次没有实体 Android 真机、真实 Claude 账号推理、Windows CLI 与真实 LAN / Tailscale 网络的完整联调。编译、JVM 单元测试、合成浏览器流程不等同于真机后台调度、通知权限或真实工具执行验收。
