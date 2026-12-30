# Third-party notices

The core AgentRelay codebase is released under the MIT License (see `LICENSE`), while the Flutter desktop UI under `desktop-ui/` is licensed under the GNU Affero General Public License v3.0 (see `desktop-ui/LICENSE`). AgentRelay includes or adapts the following work.

| Component | Where | License | Notes |
|---|---|---|---|
| [Codex Remote](https://github.com/CoralFlower325/Codex-remote) 0.3.2, commit `dcfcea2` | `gateway/` | MIT, © 2026 lezi-fun, © 2026 CoralFlower325 | The Windows gateway is a modified copy. Upstream license and notices: `gateway/LICENSE`, `gateway/THIRD_PARTY_NOTICES.md`. Changes are listed in `gateway/UPSTREAM.md`. |
| [DSH Go](https://github.com/ccch1mneyyy/dsh-Go), commit `8d197d8a9f0f77bdcaf953cc5c05e514425a1032` | `desktop-ui/` | GNU AGPL-3.0 (with MIT theme files © 2026 CikeSeven and SIL OFL 1.1 Noto Sans SC / Noto Emoji fonts) | Desktop shell, layout and theme components adapted for AgentRelay's Flutter desktop workspace. Full file-by-file record, license and font notices: `desktop-ui/LICENSE`, `desktop-ui/UPSTREAM-ATTRIBUTION.md`, `desktop-ui/THIRD_PARTY_NOTICES.md`. |
| [Multigravity / antigravity-mobile](https://github.com/GHSaiMo/antigravity-mobile) | `tools/antigravity/`, parts of `gateway/src/server/providers/antigravity/` and `mobile/src/` | MIT, © 2026 Antigravity Mobile Contributors | Antigravity model-list, interaction and stream-merging logic was adapted from it. License: `tools/antigravity/MULTIGRAVITY-LICENSE.txt`. |
| [Forge](https://github.com/digitalbazaar/forge) | `gateway/src/server/phone-lan.ts` | BSD-3-Clause or GPL-2.0 | Generates the local X.509 certificate. The npm package contains the license text. |
| [Vosk Android](https://github.com/alphacep/vosk-api) 0.3.75 and [vosk-model-small-cn-0.22](https://alphacephei.com/vosk/models) | Android offline transcription | Apache License 2.0 | Pinned and verified by `mobile/android/app/butler-voice.gradle`. |
| [JNA](https://github.com/java-native-access/jna) 5.18.1 | Android bridge for Vosk | Apache License 2.0 or LGPL 2.1 or later | Uses the Apache option. |
| npm, Gradle, pub and NuGet dependencies | `gateway/`, `mobile/`, `desktop-ui/` | Each package's own license | Installed from the lock files; not vendored in this repository. |
| [Node.js](https://nodejs.org/) 24.14.0 | Windows installer: `runtime/node.exe`, `runtime/wsl/node` | MIT and included third-party licenses | Official Windows x64 and Linux x64 runtimes; their complete `LICENSE` files are included beside each bundled runtime. The source bundle uses externally installed build tools. |

## Names and trademarks

Codex, ChatGPT and OpenAI are trademarks of OpenAI. Antigravity and Gemini are trademarks of Google. Claude is a trademark of Anthropic. AgentRelay is an independent project. It is not affiliated with or endorsed by these companies, and it uses these names only to describe compatibility. The app icon and agent glyphs in this repository are original.
