# AgentRelay 安卓版本基线

| 部件 | 固定版本 |
| --- | --- |
| Node.js 与 npm（P0 构建） | 24.14.0、11.9.0 |
| Capacitor Core、Android、CLI | 7.6.11 |
| React、React DOM | 19.2.4 |
| TypeScript、Vite | 5.9.3、7.3.8 |
| Android Gradle 插件、Gradle Wrapper | 8.7.2、8.11.1 |
| Kotlin、OkHttp（P3） | 2.1.21、4.12.0 |
| JDK（P0 构建） | Eclipse Temurin 21.0.13.1+2 |
| Android SDK | minSdk 26（Android 8.0），compileSdk 和 targetSdk 均为 35，Build-Tools 34.0.0（AGP 默认） |
| Android WebView 产品下限 | Chromium 92，来自 v2.2 选用的客户端 API。真机版本在 P3 记录 |
| P3 模拟器 WebView | Android 15，Chromium 124.0.6367.219 |
| 荣耀 300 Ultra 真机 WebView | Android 16，com.google.android.webview 151.0.7922.202，USB 实测 |

当前依赖版本由 `package-lock.json` 固定。Gradle Wrapper 同时固定了下载包的 SHA-256。[Capacitor 7 Android 要求](https://capacitorjs.com/docs/v7/android) · [Capacitor 7 升级指南](https://capacitorjs.com/docs/v7/updating/7-0)

Capacitor 插件版本如下。P3 已接入扫码、应用状态和网络状态三个插件。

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
