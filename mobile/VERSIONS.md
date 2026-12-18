# AgentRelay 安卓版本基线

当前源码 **0.6.64 / versionCode 81**。可直接覆盖同签名的 0.6.63。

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
