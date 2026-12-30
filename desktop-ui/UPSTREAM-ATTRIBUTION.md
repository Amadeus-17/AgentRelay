# Upstream Attribution & Modification Record (`desktop-ui/`)

## Upstream Project

- **Project**: DSH Go (`ccch1mneyyy/dsh-Go`)
- **Repository**: https://github.com/ccch1mneyyy/dsh-Go
- **Pinned Commit**: `8d197d8a9f0f77bdcaf953cc5c05e514425a1032`
- **Original License**: GNU Affero General Public License v3.0 (AGPL-3.0)
- **Full License Text**: [`desktop-ui/LICENSE`](LICENSE)
- **Third-Party Notices**: [`desktop-ui/THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)
- **Modification Date**: 2026-12-29
- **Corresponding Source (AgentRelay)**: https://github.com/QianLei31/AgentRelay

## License Boundary Notice

- **Everything inside `desktop-ui/`** (and its compiled static Web bundle synced into `gateway/dist/client/desktop-ui/`) is governed by **GNU AGPL-3.0** (`desktop-ui/LICENSE`), preserving all upstream SPDX/MIT/OFL notices documented in `desktop-ui/THIRD_PARTY_NOTICES.md`.
- **The rest of the AgentRelay repository** (`gateway/`, `windows/`, `mobile/`, root `LICENSE`) remains under its original **MIT License**. Root `LICENSE` is intentionally untouched.
- If distributing combined binaries/installers that package `gateway/dist/client/desktop-ui/`, ensure `DESKTOP-UI-AGPL-3.0-LICENSE.txt`, `UPSTREAM-ATTRIBUTION.md`, `DESKTOP-UI-THIRD-PARTY-NOTICES.md`, `NOTOSANSSC-OFL-LICENSE.txt`, and corresponding source access remain included.

---

## Exact File-by-File Inventory

### A. Directly Reused Upstream Theme Files (`desktop-ui/lib/theme/`)

| Local File | Upstream Source (`8d197d8a9f0f77bdcaf953cc5c05e514425a1032`) | Status | Summary of Adaptation |
| --- | --- | --- | --- |
| `lib/theme/oklch.dart` | `app/lib/themes/oklch.dart` | Kept verbatim | Identical OKLab/OKLCH color math & `retint()`. |
| `lib/theme/palette.dart` | `app/lib/themes/palette.dart` | Kept verbatim | Identical mist-blue light & deep-ocean-slate dark hand-tuned schemes, `NeutralTones`, and `contrastRatio()` (preserves `SPDX-FileCopyrightText: 2026 CikeSeven`, MIT). |
| `lib/theme/surfaces.dart` | `app/lib/themes/surfaces.dart` | Adapted | Kept `GlassTier`, `GlassStyle`, and `DshSurfaces.light/dark` colors/alphas/offsets `(0, 8)` & `(0, 1)`, hairline, and top rim; tuned `chrome` shadow blur to crisp minimal feathering for production release parity with DSH Go preview captures; removed unused disk wallpaper fields. |
| `lib/theme/semantic_colors.dart` | `app/lib/themes/semantic_colors.dart` | Minimally adapted | Kept `DshColors` light/dark semantic colors, `codeWell*`, and `identity` tables verbatim; omitted unused ANSI/tool-tone tables. |
| `lib/theme/shapes.dart` | `app/lib/ui/theme/shapes.dart` | Kept verbatim | Identical `AppShape` five-tier squircle scale & `AppSpace` (`readingWidth = 720.0`). |
| `lib/theme/squircle.dart` | `app/lib/ui/theme/squircle.dart` | Kept verbatim | Identical `SquircleBorder` (`RoundedSuperellipseBorder`) & `Squircle.clip`. |
| `lib/theme/accent.dart` | `app/lib/themes/accent.dart` | Adapted | Preserved all 6 OKLCH presets (`mist`, `daiqing`, `dusk`, `turquoise`, `amber`, `graphite`), `AppAccent.derive()`, and `AppAccent.guard()` verbatim; replaced `gen-l10n` lookups with Chinese labels and removed disk `ThemePack` factory. |
| `lib/theme/motion.dart` | `app/lib/ui/theme/motion.dart` | Adapted | Kept core desktop duration & curve tokens (`press`, `quick`, `standard`, `emphasized`, `std`, `enter`, `exit`, `glide`, `AppMotion.of` reduced-motion guard); omitted mobile spring/fluid scope extensions. |
| `lib/theme/typography.dart` | `app/lib/ui/theme/typography.dart` | Adapted | Kept M3 `AppType.textTheme`, `tabular()`, `eyebrow()`, `wordmark()`, `mono()`; configured bundled offline `NotoSansSC` (`assets/fonts/NotoSansSC-Variable.ttf`, SIL OFL 1.1) for offline CanvasKit CJK rendering with zero remote font downloads. |
| `lib/theme/backdrop.dart` | `app/lib/ui/theme/backdrop.dart` | Adapted | Preserved `AppBackdrop` vertical mist/slate gradient and primary/secondary corner radial glows; omitted native disk wallpaper, video texture, and Riverpod decoder classes. |
| `lib/theme/glass.dart` | `app/lib/ui/theme/glass.dart` | Adapted | Ported exact `GlassSurface` paint order (even-odd exterior `_GlassShadowPainter` -> clipped `BackdropFilter` -> translucent fill + foreground `_GlassEdgePainter`), cached outer/shadow paths, analytical RRect rendering, and `_sameShadows` equality for Flutter Web (CanvasKit). |
| `lib/theme/app_theme.dart` | `app/lib/ui/theme/app_theme.dart`, `sessions_drawer.dart`, `desktop_frame.dart` | Adapted | Adapted `buildLightTheme`, `buildDarkTheme`, `sessionSelectionColor`, and `desktopScrollbars` for Flutter Web (removed `dart:io Platform` and `ThemePack` disk lookups). |
| `lib/theme/app_icons.dart` | Pattern from `app/lib/ui/theme/app_icons.dart` | Replaced backing font | Preserved role-named `AppIcons` pattern; backed by Flutter's offline built-in Material Icons (Apache-2.0) instead of custom `DshIcons.ttf` to avoid carrying upstream icon build scripts. |

### B. Directly Reused & Adapted Upstream Desktop Shell Files (`desktop-ui/lib/desktop/` & `lib/views/`)

| Local File | Upstream Source (`8d197d8a9f0f77bdcaf953cc5c05e514425a1032`) | Status | Summary of Adaptation |
| --- | --- | --- | --- |
| `lib/desktop/right_click.dart` | `app/lib/desktop/ui/right_click.dart` | Kept verbatim | Identical `RightClickAsLongPress`, `TakesRightClick`, and `longPressAt()`. |
| `lib/desktop/desktop_bits.dart` | `app/lib/desktop/ui/desktop_bits.dart` | Adapted | Preserved `DesktopHover`, `DesktopKey`, `KeyCaps`, `desktopHoverFill`, `desktopWell`, `desktopFocusRing`, `desktopImeComposing`, and `commandKeys/commandKey`; removed `dart:io` platform branching in favor of Windows desktop Ctrl shortcuts. |
| `lib/desktop/desktop_layout_state.dart` | `app/lib/desktop/ui/desktop_layout_state.dart` | Adapted | Preserved `DesktopLayout` widths/fold metrics (`288px` default, `236..396px` clamp, `68px` folded rail); adapted `DesktopSection` enum to AgentRelay (`tasks`, `apps`, `devices`); replaced Riverpod/`SharedPreferences` with controller + browser `localStorage`. |
| `lib/desktop/desktop_shortcuts.dart` | `app/lib/desktop/ui/desktop_shortcuts.dart` | Adapted | Preserved IME-safe `DesktopShortcuts` & shortcut help dialog; mapped strictly to real AgentRelay actions (`Ctrl+K`, `Ctrl+B`, `Ctrl+R`, `Ctrl+1..3`, `Ctrl+/`, `Esc`) with zero dead shortcuts. |
| `lib/desktop/desktop_title_bar.dart` | `app/lib/desktop/ui/desktop_title_bar.dart` | Adapted | Preserved 40px seamless continuous surface over `AppBackdrop`, `foldKeyCentre = 34.0`, and strictly centered 28px translucent `_SearchField` (`220..380px`, `搜索会话` + `Ctrl K`); omitted native Win32 caption buttons (handled by WinForms) and placed only minimal quiet refresh/theme/accent/shortcuts keys on the right. |
| `lib/desktop/desktop_sidebar.dart` | `app/lib/desktop/ui/desktop_sidebar.dart`, `app/lib/ui/shell/drawer/drawer_filter_bar.dart`, `app/lib/ui/shell/drawer/session_tile.dart` | Adapted | Preserved transparent sidebar hierarchy over `AppBackdrop`, collapsible 68px icon rail, gliding `AnimatedPositioned` nav highlight with quiet grey right counts, `DesktopAgentSwitcher` pills (with original geometric `AssistantMiniIcon` vectors), `最近` header row, frosted `_DesktopFilterChip` capsules, single-line 44px `SessionTile` rows (15px title) with semantic status dots & rich hover tooltips, and bottom `_Foot` local status dock. |
| `lib/desktop/desktop_frame.dart` | `app/lib/desktop/ui/desktop_frame.dart`, `app/lib/ui/shell/adaptive/adaptive_scaffold.dart` | Adapted | Preserved animated fold controller, draggable 9px `_Edge` hairline divider, and adaptive 360px right detail inspector column (collapsing cleanly into a non-occluding slide-over drawer on narrow viewports); removed native Linux/macOS window-manager channels and DSH first-run wizard. |
| `lib/views/brand_mark.dart` | `app/lib/ui/shell/page_frame.dart` (`GlassIconButton`), `app/lib/ui/session/session_detail_page.dart` (`GlassSegments`), `app/lib/ui/common/page_hero.dart` (`HeroStat`) | Mixed (original icons + adapted glass widgets) | Authored original geometric `AgentRelayBrandMark`, `AssistantMiniIcon`, and `AssistantIconTile` vectors (ZERO upstream brand/mascot assets); adapted upstream `GlassIconButton` (`GlassCircleButton`), `GlassSegments`, and `HeroStat` for AgentRelay desktop surfaces. |
| `lib/views/workbench_center_pane.dart` | `app/lib/ui/chat/chat_header.dart`, `app/lib/ui/chat/widgets/user_bubble.dart`, `app/lib/ui/remote/agents_page.dart`, `app/lib/ui/common/list_page_row.dart` | Adapted | Adapted compact shrink-wrapped floating chrome-glass title capsule (`ChatHeader`), floating 44px circular glass action keys, right-aligned soft `UserBubble` (preserving `SPDX-FileCopyrightText: 2026 CikeSeven`, MIT), open-canvas unboxed assistant prose (`720px` reading width) floating cleanly under top/bottom chrome glass without shadow clipping, and serene centered 720px grouped overview layout. |
| `lib/views/floating_composer.dart` | `app/lib/ui/chat/composer.dart` | Adapted | Ported upstream floating chrome-glass composer capsule (`48px` single-line height, `28px` radius, `36px` circular end-cap keys, `6px` gap, multiline auto-grow up to 6 lines into 2-row layout, preserving `SPDX-FileCopyrightText: 2026 CikeSeven`, MIT); wired strictly to AgentRelay `workbench.send` / `workbench.stop`, IME-safe `Enter` / `Shift+Enter`, per-thread drafts, and real `+` actions (omitting upstream voice/attachment/model sheets). |
| `lib/views/task_progress_bar.dart` | `app/lib/ui/chat/widgets/activity_strip.dart`, `app/lib/ui/chat/dock/dock_pill.dart`, `app/lib/ui/chat/dock/todo_bar.dart`, `app/lib/ui/chat/widgets/live_clock.dart` | Adapted | Ported 36px thin floating chrome-glass task bar (`6px` gap above composer) with visibility-aware `LiveElapsedTimer`, determinate `进度 a/b` pill bar ONLY for real explicit plan steps, and honest indeterminate/waiting/failed/interrupted states (omitting upstream whale mascot & fake progress). |
| `lib/views/task_detail_inspector.dart` | `app/lib/ui/session/session_detail_page.dart` (`DetailPanelBar`, `SessionHero`, `GlassSegments`, `_TurnCard`), `app/lib/ui/chat/trajectory_sheet.dart` (`SpanTile`, `TimelineBar`), `app/lib/ui/session/agent_conversation_panel.dart` | Adapted | Adapted 56px aligned `DetailPanelBar` with two 44px floating circular glass buttons, 3 real `HeroStat` columns (zero fake tokens), `GlassSegments` defaulting to **`轨迹`** alongside `信息` and `环境与路径`, turn summary card, vertical trajectory step rows with tinted category icons, real duration/time alignment, horizontal progress tracks, and honest sparse/offline/waiting fallbacks. |
| `lib/views/apps_paths_page.dart` | `app/lib/ui/remote/agents_page.dart` (`_DesktopInUseBadge`, `_DesktopAgentPillButton`), `app/lib/ui/common/list_page_row.dart`, `app/lib/ui/shell/page_frame.dart` | Adapted | Adapted centered 700px `AgentsPage` layout, top-right floating circular glass Rescan button, serene collapsed grouped assistant rows with disclosure chevrons, and inline expandable AgentRelay binding panels (offline discovery, Store/exe candidates, manual verification, independent Claude Desktop & Claude Code CLI Windows/WSL with confirmation modal). |
| `lib/views/devices_settings_page.dart` | `app/lib/desktop/ui/devices_page.dart` (`_PairPane`, `_DeviceList`, `_DeviceActionButton`, `_NoDevices`) | Adapted | Preserved 28px header, host chip + address line, spacious two-column `GlassSurface` layout, `_DeviceActionButton`, and `_NoDevices` empty state; wired strictly to AgentRelay gateway controls, `/deskduo` manager launch, phone preview, connected devices (without auto-displaying secrets), redacted logs, appearance controls, and explicit AGPL-3.0 source/attribution section. |

### C. Newly Authored AgentRelay Integration Files (`desktop-ui/`)

| Local File | Purpose |
| --- | --- |
| `lib/main.dart` | Flutter Web `MaterialApp` entrypoint with `zh_CN` localization and Light/Dark + OKLCH theme wiring. |
| `lib/models/workbench_models.dart` | Strongly-typed models aligned with `gateway/src/workbench/types.ts` and Windows `DesktopBindings.cs` / `DesktopWorkbenchForm.cs`. |
| `lib/state/workbench_semantics.dart` | Verified AgentRelay data semantics (mutually exclusive `runningCount + backgroundCount`, partial-sync honesty, `unknown != 空闲`, `hasExplicitCompletion`, deduplicated `waitReason`, monotonic `DetailRequestTracker`). |
| `lib/state/workbench_controller.dart` | Visibility-aware, non-overlapping 5s polling controller, live fingerprint-driven silent detail refresh, complete-snapshot disappearance cleanup, and offline Apps & Paths orchestration. |
| `lib/bridge/workbench_bridge.dart`, `workbench_bridge_web.dart`, `workbench_bridge_stub.dart` | Modern `dart:js_interop` transport implementing the 20 fixed allowlisted WebView2 host IPC actions (incl. controlled `workbench.send` and `workbench.stop`) plus HTTP/SSE standalone preview fallback. |
| `web/index.html`, `web/manifest.json` | Offline-only WebView2 host HTML with `flutter-dsh` engine marker and JS WebView2/HTTP interop shim. |
| `test/*.dart`, `tests/desktop-flutter-ui.py` | Unit, widget, regression, and offline Playwright visual verification suites. |

---

## Upstream Components Explicitly Omitted / Replaced

1. **Restricted Brand & Artwork Assets (`ASSETS.md`)**: ZERO upstream brand icons, whale logos, Deepy/whale-girl/pink-fish pets, star stickers, or website images were copied.
2. **Backend, Networking, Auth & Pairing Crypto**: ZERO upstream code from `packages/dsh_client`, `packages/dsh_remote`, `packages/dsh_tavern`, `packages/dartssh2`, `runtime/agent-host`, Noise IK handshake, WebRTC P2P, or relay servers was copied.
3. **Native Desktop Plugins & Installers**: `window_manager`, `tray_manager`, `screen_retriever`, `ffi`, `flutter_secure_storage`, `sqlite3`, `webview_flutter`, `shared_preferences`, and upstream macOS/Linux/Windows C++ runners/installers were replaced by AgentRelay's existing WinForms WebView2 host (`windows/DesktopWorkbenchForm.cs`, `windows/DeskDuoTray.cs`, `windows/DesktopBindings.cs`).

---

## Reproducible Offline Build Instructions

1. Ensure Flutter SDK `3.47.7+` (with `web` precached) is installed and pass its path via `FLUTTER_ROOT` or `windows/Build-Installer.ps1 -FlutterSdk <path>`.
2. Build offline with local CanvasKit and bundled `NotoSansSC-Variable.ttf` (zero runtime CDN fetches):
   ```powershell
   cd desktop-ui
   flutter pub get
   flutter test
   flutter build web --release --base-href /desktop-ui/ --no-web-resources-cdn
   ```
3. Sync `desktop-ui/build/web/*` into `gateway/dist/client/desktop-ui/` while preserving `gateway/dist/client/workbench.html` as compatibility fallback.
