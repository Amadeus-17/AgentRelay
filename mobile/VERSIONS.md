# AgentRelay 安卓版本基线

当前源码 **0.7.8 / versionCode 107**。配套 Windows 0.7.8。管家 V3 支持项目主会话、分设备记忆与任务盯办。局域网优先，异地使用 Tailscale，加密中继可回退。[验证记录](../docs/validation/0.7.8.md)

**0.7.7 / versionCode 105**。配套 Windows 0.7.7，用户下一条正常输入结束旧的 Codex 异步提问，保留历史，不代填答案。[验证记录](../docs/validation/0.7.7.md)

**0.7.6 / versionCode 104**。安卓端新增整条回复复制，支持 Codex、Claude、Antigravity 和管家。沿用 Windows 0.7.5。[验证记录](../docs/validation/0.7.6.md)

**0.7.5 / versionCode 103**。配套 Windows 0.7.5，支持在安卓对话中预览电脑允许的本机网页。[验证记录](../docs/validation/0.7.5.md)

**0.7.4 / versionCode 102**。配套 Windows 0.7.4，提供管家 V2 与 Codex 响应速度选择。[验证记录](../docs/validation/0.7.4.md)

**0.7.3 / versionCode 101**。已有 Codex 对话支持发送后立即显示本地气泡，标明排队、接收、失败和结果未确认。沿用 Windows 0.7.1。[验证记录](../docs/validation/0.7.3.md)

**0.7.2 / versionCode 100**。后台连接改用按需探测，切回前台更快核验，连接记录增加收包间隔、网络限制和调度延迟。[验证记录](../docs/validation/0.7.2.md)

**0.7.1 / versionCode 99**。修复键盘遮挡、后台任务状态、附件预览和管家草稿。Windows 网关为 0.7.1。

**0.6.86 / versionCode 95**。在 Codex 和 Antigravity 对话里点电脑上的 PDF 链接即可阅读。支持滑动翻页、跳转页码、双指缩放、双击和拖动。沿用 0.6.85 网关。

**0.6.84 / versionCode 94**。管家在选择、来源、已指定和转发确认页面保留会话编号。按住说话时录音提示独占工具栏。常用控件的触控区域至少 44 像素。内部编号 93 已用于本次界面预览包。

**0.6.83 / versionCode 92**。管家使用现有 HTTPS 配对，支持文字、图片、离线中文转写和按原会话确认投递。语音模型与两个 AAR 在构建时下载、校验并保存在 Gradle 缓存，安装后转写不需要联网。首次配对后需手动启用管家。

**0.6.82 / versionCode 91**。Claude 额度独立于会话控制方式。工作台和聊天页保留来源和采样时间，旧账号的工作台缓存不再作为额度来源，过期窗口停止显示。

**0.6.80 / versionCode 90**。配套 0.6.80 网关时，Claude 桌面直连首次发送自动尝试接入控制。保留桌面原权限模式，在会话与交接中可以提前接入或关闭。连接旧网关时仍显示旧权限行为的提示。

**0.6.77 / versionCode 89**。三端共用历史翻页、重连补页和重复游标保护。Claude 支持超过 5,000 条的历史翻阅，工具详情在展开时加载。

**0.6.76 / versionCode 88**。正式包沿用 0.6.74 的包名和签名。配套网关支持 Claude 桌面直连运行中追加指令，当前步骤继续执行。WSL CLI 保持原有行为。

**0.6.74 / versionCode 87**。Claude 对话支持手动选择「桌面直连」和「WSL CLI」。

- 优先核对当前局域网和 Tailscale，电脑地址变化时并行重新发现。域名解析失败时使用配对记录里的 Tailscale 数字地址，继续核对电脑证书。
- 连接恢复时重新核对桌面状态。手机读取状态失败会显示正在重试，避免误报桌面离线。
- Antigravity 的模型菜单提供「跟随桌面」和当前桌面账号可用的「编排器模式」。新对话的模型列表由配套 0.6.65 网关和桌面连接组件提供。

**0.6.64 / versionCode 81**

- 在 Codex 的推理强度选择器中点「∞ 持续模式」开启，再次点按可切回普通档位。需要桌面当前模型支持该档位和 0.6.64 网关。
- 正在运行的持续任务使用「补充指令」，按当前轮次发送。普通任务保留排队和立即引导。
- 运行中切换档位仅影响后续直接发送。跟随桌面时不提交档位覆盖，明确退出持续模式请选一个普通档位。

**0.6.63 / versionCode 80**

- 未设置过「后台保持连接」时默认启用，已设置的选择保留。后台任务通知及其权限与保持连接分别管理。
- 正常切换应用不按时长关闭连接。后台服务未启用时尽量复用原连接，系统若收回连接，回到前台会先尝试最近成功的线路。
- 安卓负责连接生命周期和心跳，手机界面单独恢复对话订阅及审批快照。同步期间可编辑草稿。Codex 和 Antigravity 原有的离线待发功能保留。
- 0.6.63 网关会提供稳定的 Claude 存储标识。连接旧网关时使用其现有运行环境标识，配置改变可能导致草稿分开显示。历史验证数据如下。

| 部件 | 固定版本 |
| --- | --- |
| Node.js 与 npm（本次构建） | 24.22.3、11.19.1 |
| Capacitor Core、Android、CLI | 7.6.11 |
| React、React DOM | 19.2.4 |
| TypeScript、Vite | 5.9.3、7.3.8 |
| Android Gradle 插件、Gradle Wrapper | 8.7.2、8.11.1 |
| Kotlin、OkHttp（P3） | 2.1.21、4.12.0 |
| JDK（本次构建） | OpenJDK 21.0.13.1+2（Debian） |
| Android SDK | minSdk 26（Android 8.0），compileSdk 和 targetSdk 均为 35，Build-Tools 34.0.0（AGP 默认） |
| Android WebView 产品下限 | Chromium 92，来自 v2.2 选用的客户端 API。真机版本在 P3 记录 |
| P3 模拟器 WebView | Android 15，Chromium 124.0.6367.219 |
| 荣耀 300 Ultra 真机 WebView | Android 16，com.google.android.webview 151.0.7922.202，USB 实测 |

当前依赖版本由 `package-lock.json` 固定。Gradle Wrapper 同时固定了下载包的 SHA-256。[Capacitor 7 Android 要求](https://capacitorjs.com/docs/v7/android) · [Capacitor 7 升级指南](https://capacitorjs.com/docs/v7/updating/7-0)

当前 `package.json` 实装扫码、应用状态和网络状态三个插件；其余下列版本是原 P3 阶段记录，不能据此认定已加入当前 APK。

| 插件 | 版本 |
| --- | --- |
| `@capacitor/app` | 7.1.2 |
| `@capacitor/status-bar` | 7.0.6 |
| `@capacitor/splash-screen` | 7.0.5 |
| `@capacitor/keyboard` | 7.0.6 |
| `@capacitor/haptics` | 7.0.5 |
| `@capacitor/network` | 7.0.4 |
| `@capacitor/local-notifications` | 7.0.7 |
| `@capacitor-mlkit/barcode-scanning` | 7.5.0 |

在本目录执行 `npm ci` 和 `npm run sync:android`。设置 `JAVA_HOME` 与 `ANDROID_HOME` 后，在 `android/` 执行 `.\gradlew.bat :app:assembleDebug`。生成的 APK 位于 `android/app/build/outputs/apk/debug/app-debug.apk`。

## 0.6.40 构建与签名记录

本次使用 JDK 21、Android API 35、Build-Tools 34 和 Gradle 8.11.1。交付 Debug 和未签名 Release APK；正式覆盖升级必须使用当前正式 App 的原发布密钥。`Sign-Release.ps1` 可直接签已编译 APK，从 `android/app/build.gradle` 读取版本，自动选择 Build-Tools 34+。签名默认读取进程环境变量或安全输入；旧明文密码文件只在显式 `-UsePasswordFile` 时读取。`Build-Release.ps1` 构建后调用同一个签名入口。

本次没有提供用户当前安装版 APK，因此未核验其签名证书。单元测试、合成浏览器和编译结果不等同于 Windows 与实体 Android 联调；详细结果见 `docs/DELIVERY-REPORT-0.6.40.md`。
