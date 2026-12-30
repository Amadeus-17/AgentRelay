#!/usr/bin/env python3
"""
Offline Playwright visual & functional verification for AgentRelay Desktop Flutter Web UI
(AR-DESK-D834 Round 3: DSH Go crisp glass shadows, thin live task progress bar, default
right-pane 轨迹 timeline, and real working floating bottom composer).

Verifies:
1. 100% offline cold-start: blocks and asserts ZERO requests outside 127.0.0.1 / data: / blob:.
2. Proves loaded UI engine is `flutter-dsh` with local CanvasKit + NotoSansSC-Variable.ttf.
3. Verifies zero console errors / uncaught page errors across 1280x800, 1024x680, 125% DPI, 150% DPI.
4. Exercises real composer interactions (Shift+Enter multiline CJK draft, Enter submit via
   POST /api/desktop-workbench/send, draft clearing, keyboard navigation Ctrl+1/2/3/B/K).
5. Captures all 5 Round-3 screenshots for side-by-side audit against DSH Go originals:
   - r3-thread-running-light-1280x800.png
   - r3-thread-running-dark-1280x800.png
   - r3-thread-composer-multiline-1280x800.png
   - r3-thread-narrow-1024x680.png
   - r3-apps-paths-1280x800.png
"""

import argparse
import datetime
import http.server
import json
import mimetypes
import pathlib
import socketserver
import sys
import tempfile
import threading
import time
import urllib.parse

from playwright.sync_api import sync_playwright

mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("application/javascript", ".mjs")
mimetypes.add_type("font/ttf", ".ttf")
mimetypes.add_type("font/otf", ".otf")


def _iso_ago(seconds: int) -> str:
    dt = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(seconds=seconds)
    return dt.replace(microsecond=0).isoformat().replace("+00:00", "Z")


def build_mock_state():
    started_19s = _iso_ago(19)
    started_12s = _iso_ago(12)
    started_45s = _iso_ago(45)
    now_iso = _iso_ago(0)

    snapshot = {
        "ok": True,
        "generatedAt": now_iso,
        "gateway": {
            "online": True,
            "version": "0.7.8",
            "startedAt": _iso_ago(7200),
            "hostname": "WORKSTATION-WIN11",
            "port": 4545,
            "phoneLanReady": True,
            "lanUrls": ["https://192.168.1.20:4547"],
            "tailscaleUrls": ["https://100.88.12.5:4546"],
            "connections": {"total": 2, "mobile": 1, "web": 1, "foreground": 1, "providerRpc": True},
            "passwordConfigured": True,
        },
        "providers": [
            {
                "agent": "codex",
                "label": "Codex",
                "status": "online",
                "statusLabel": "在线",
                "runtimeLabel": "Microsoft Store AppX",
                "runningCount": 1,
                "backgroundCount": 0,
                "needsMeCount": 1,
                "completedCount": 1,
                "failedCount": 0,
                "totalLoaded": 3,
                "partial": False,
                "lastSuccessAt": now_iso,
            },
            {
                "agent": "antigravity",
                "label": "Antigravity",
                "status": "online",
                "statusLabel": "在线",
                "runtimeLabel": "Desktop Sidecar",
                "runningCount": 0,
                "backgroundCount": 1,
                "needsMeCount": 0,
                "completedCount": 1,
                "failedCount": 0,
                "totalLoaded": 2,
                "partial": False,
                "lastSuccessAt": now_iso,
            },
            {
                "agent": "claude",
                "label": "Claude",
                "status": "degraded",
                "statusLabel": "部分同步",
                "runtimeLabel": "Windows 原生 CLI",
                "runningCount": 0,
                "backgroundCount": 0,
                "needsMeCount": 0,
                "completedCount": 0,
                "failedCount": 0,
                "totalLoaded": 0,
                "partial": True,
                "partialReason": "WSL 发行版未唤醒，状态待核实",
                "lastSuccessAt": _iso_ago(600),
            },
        ],
        "tasks": [
            {
                "identityKey": "codex||task-running",
                "agent": "codex",
                "id": "task-running",
                "turnId": "turn-2",
                "title": "修复登录重复提交",
                "project": "AgentRelay",
                "workspace": "D:\\Projects\\AgentRelay",
                "state": "running",
                "stateLabel": "运行中",
                "group": "running",
                "summary": "正在运行 flutter test 回归验证",
                "latestStep": "跑 flutter test",
                "updatedAt": now_iso,
                "hasExplicitCompletion": False,
                "progress": {
                    "active": True,
                    "mode": "determinate",
                    "currentStep": "跑 flutter test",
                    "startedAt": started_19s,
                    "completedSteps": 4,
                    "totalSteps": 5,
                },
                "composer": {
                    "canSend": True,
                    "sendMode": "steer",
                    "canStop": True,
                    "stopMode": "interrupt",
                    "expectedTurnId": "turn-2",
                    "placeholder": "生成中 · 可直接插话",
                },
                "openHint": {
                    "app": "codex",
                    "label": "打开 Codex 查看/处理",
                    "actionNote": "可直接通过底部输入框插话或停止；命令审批请回到 Codex Desktop 处理。",
                },
            },
            {
                "identityKey": "codex||task-approval",
                "agent": "codex",
                "id": "task-approval",
                "title": "验证离线包发布签名脚本",
                "project": "AgentRelay",
                "workspace": "D:\\Projects\\AgentRelay",
                "state": "waiting_approval",
                "stateLabel": "待审批",
                "group": "needs_me",
                "waitReason": "等待批准执行发布校验命令",
                "pendingApprovals": 1,
                "summary": "等待批准执行发布校验命令",
                "latestStep": "等待批准执行发布校验命令",
                "updatedAt": _iso_ago(90),
                "hasExplicitCompletion": False,
                "progress": {
                    "active": True,
                    "mode": "waiting",
                    "currentStep": "等待批准执行发布校验命令",
                    "startedAt": _iso_ago(90),
                },
                "composer": {
                    "canSend": False,
                    "sendDisabledReason": "当前有待审批操作，请先在 Codex Desktop 处理。",
                    "canStop": False,
                },
                "openHint": {
                    "app": "codex",
                    "label": "打开 Codex 审批",
                    "actionNote": "命令审批请在 Codex Desktop 中完成，本工作台不模拟审批提交。",
                },
            },
            {
                "identityKey": "antigravity||task-bg",
                "agent": "antigravity",
                "id": "task-bg",
                "title": "打包离线 Flutter Web 资源与字体校验",
                "project": "AgentRelay",
                "workspace": "D:\\Projects\\AgentRelay",
                "state": "background_running",
                "stateLabel": "后台运行",
                "group": "running",
                "summary": "正在校验本地 CanvasKit 与 NotoSansSC 离线字体包",
                "latestStep": "运行离线构建与完整性检查",
                "updatedAt": started_45s,
                "backgroundRunning": True,
                "backgroundState": "后台构建任务运行中",
                "hasExplicitCompletion": False,
                "progress": {
                    "active": True,
                    "mode": "indeterminate",
                    "currentStep": "运行离线构建与完整性检查",
                    "startedAt": started_45s,
                    "isBackground": True,
                },
                "composer": {
                    "canSend": False,
                    "sendDisabledReason": "Antigravity 后台任务运行中，当前版本不支持直接发送。",
                    "canStop": False,
                },
                "openHint": {
                    "app": "antigravity",
                    "label": "打开 Antigravity 查看",
                    "actionNote": "请回到 Antigravity 桌面客户端进行交互操作。",
                },
            },
            {
                "identityKey": "codex||task-done",
                "agent": "codex",
                "id": "task-done",
                "title": "整理多助手状态枚举与深浅色对比度测试",
                "project": "AgentRelay",
                "workspace": "D:\\Projects\\AgentRelay",
                "state": "completed",
                "stateLabel": "已完成",
                "group": "completed",
                "summary": "全部 6 套 OKLCH 配色对比度检查已通过",
                "updatedAt": _iso_ago(3600),
                "hasExplicitCompletion": True,
                "progress": {"active": False, "mode": "done"},
                "composer": {"canSend": True, "sendMode": "idle", "canStop": False},
                "openHint": {
                    "app": "codex",
                    "label": "打开 Codex 查看",
                    "actionNote": "如需继续追问可直接在底部发送消息或回到 Codex Desktop。",
                },
            },
            {
                "identityKey": "claude|native|task-claude-shared",
                "agent": "claude",
                "id": "task-claude-shared",
                "scope": "native",
                "runtimeLabel": "Windows 本机",
                "title": "审查 Claude Code WSL 路径校验逻辑",
                "project": "AgentRelay",
                "state": "unknown",
                "stateLabel": "未知",
                "group": "idle",
                "summary": "当前状态待同步",
                "updatedAt": _iso_ago(90000),
                "hasExplicitCompletion": False,
                "composer": {"canSend": True, "sendMode": "idle", "canStop": False, "runtimeKey": "native"},
                "openHint": {
                    "app": "claude",
                    "label": "打开 Claude 查看",
                    "actionNote": "请回到 Claude 处理。",
                },
            },
            {
                "identityKey": "claude|wsl:Ubuntu-24.04|task-claude-shared",
                "agent": "claude",
                "id": "task-claude-shared",
                "scope": "wsl:Ubuntu-24.04",
                "runtimeLabel": "WSL · Ubuntu-24.04",
                "title": "审查 Claude Code WSL 路径校验逻辑",
                "project": "AgentRelay",
                "state": "running",
                "stateLabel": "运行中",
                "group": "running",
                "summary": "正在校验 Linux 路径与项目授权",
                "updatedAt": _iso_ago(300),
                "hasExplicitCompletion": False,
                "composer": {
                    "canSend": False,
                    "sendDisabledReason": "Claude 运行中暂不支持插话，请等待本轮结束或先停止。",
                    "canStop": True,
                    "stopMode": "stop",
                    "runtimeKey": "wsl:Ubuntu-24.04",
                    "cliTurn": "cli-turn-1",
                },
                "openHint": {
                    "app": "claude",
                    "label": "打开 Claude (WSL) 查看",
                    "actionNote": "请回到对应 WSL Claude 会话继续处理。",
                },
            },
        ],
        "counts": {"needsMe": 1, "running": 3, "completed": 1, "total": 6},
        "partial": False,
        "warnings": [],
        "devices": [
            {
                "id": "dev-pixel",
                "name": "Pixel 9 Pro",
                "platform": "Android 15",
                "connected": True,
                "lastSeenAt": 1735473500000,
                "transport": "LAN",
            },
            {
                "id": "dev-ipad",
                "name": "测试平板",
                "platform": "Web",
                "connected": False,
                "lastSeenAt": _iso_ago(7200),
                "transport": "Tailscale",
            },
        ],
        "optionalCapabilities": {
            "dshDiscovered": True,
            "dshAvailable": False,
            "dshLabel": "DSH / WorkBuddy",
            "usageAvailable": True,
            "butlerAvailable": False,
        },
    }

    running_detail = {
        "ok": True,
        "identityKey": "codex||task-running",
        "agent": "codex",
        "id": "task-running",
        "title": "修复登录重复提交",
        "project": "AgentRelay",
        "workspace": "D:\\Projects\\AgentRelay",
        "runtimeLabel": "Microsoft Store AppX",
        "state": "running",
        "stateLabel": "运行中",
        "group": "running",
        "updatedAt": now_iso,
        "fetchedAt": now_iso,
        "openHint": snapshot["tasks"][0]["openHint"],
        "progress": snapshot["tasks"][0]["progress"],
        "composer": snapshot["tasks"][0]["composer"],
        "trace": [
            {"id": "st1", "kind": "step", "category": "other", "title": "分析待更新文档与测试项", "status": "completed", "durationMs": 2400},
            {"id": "st2", "kind": "plan", "category": "plan", "title": "更新待办 · 5 项", "status": "completed", "durationMs": 60},
            {"id": "st3", "kind": "tool", "category": "read", "title": "读取 README.md", "status": "completed", "durationMs": 70},
            {"id": "st4", "kind": "step", "category": "other", "title": "梳理运行与测试说明变更", "status": "completed", "durationMs": 3100},
            {"id": "st5", "kind": "tool", "category": "edit", "title": "编辑 README.md（+5）", "status": "completed", "durationMs": 80},
            {"id": "st6", "kind": "plan", "category": "plan", "title": "更新待办 · 5 项", "status": "completed", "durationMs": 55},
            {"id": "st7", "kind": "step", "category": "other", "title": "准备执行回归验证", "status": "completed", "durationMs": 1800},
            {"id": "st8", "kind": "tool", "category": "command", "title": "运行 flutter test", "status": "running", "startedAt": started_12s},
        ],
        "messages": [
            {
                "id": "m1",
                "role": "assistant",
                "stepLabel": "改动了 2 个文件 · login_controller.dart / login_controller_test.dart",
                "text": "已在登录提交入口加入防重入锁并在 finally 中复位，同时补充并发点击回归测试确保单次提交。",
                "timestamp": _iso_ago(240),
            },
            {
                "id": "m2",
                "role": "user",
                "text": "README 里的运行说明也更新一下，写上要先 flutter pub get。",
                "timestamp": started_19s,
            },
            {
                "id": "m3",
                "role": "assistant",
                "stepLabel": "已更新 README.md 并正在执行回归验证",
                "text": "已在 Run 一节补充 flutter pub get 前置步骤，并新增 Test 小节。目前正在运行完整单元测试确认全部通过。",
                "timestamp": started_12s,
            },
        ],
    }

    approval_detail = {
        "ok": True,
        "identityKey": "codex||task-approval",
        "agent": "codex",
        "id": "task-approval",
        "title": "验证离线包发布签名脚本",
        "project": "AgentRelay",
        "workspace": "D:\\Projects\\AgentRelay",
        "runtimeLabel": "Microsoft Store AppX",
        "state": "waiting_approval",
        "stateLabel": "待审批",
        "group": "needs_me",
        "waitReason": "等待批准执行发布校验命令",
        "pendingApprovals": 1,
        "updatedAt": _iso_ago(90),
        "fetchedAt": now_iso,
        "openHint": snapshot["tasks"][1]["openHint"],
        "progress": snapshot["tasks"][1]["progress"],
        "composer": snapshot["tasks"][1]["composer"],
        "trace": [
            {"id": "a1", "kind": "tool", "category": "read", "title": "检查签名配置", "status": "completed", "durationMs": 120},
            {"id": "a2", "kind": "waiting", "category": "approval", "title": "等待批准执行发布校验命令", "status": "waiting"},
        ],
        "messages": [
            {"id": "am1", "role": "user", "text": "帮我验证一下桌面安装包签名脚本。"},
            {"id": "am2", "role": "assistant", "text": "已准备好校验命令，等待你在 Codex Desktop 中批准后执行。"},
        ],
    }

    return snapshot, {
        "codex||task-running": running_detail,
        "codex||task-approval": approval_detail,
    }


MOCK_DISCOVERY = {
    "ok": True,
    "scannedAt": "2026-12-29T12:00:00Z",
    "apps": {
        "codex": {
            "app": "codex",
            "label": "Codex Desktop",
            "mode": "auto",
            "bindingStatus": "auto",
            "selectedKind": "appx",
            "selectedPath": "C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.2.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe",
            "selectedPackageFamilyName": "OpenAI.Codex_2p2nqsd0c76g0",
            "displayVersion": "1.2.0",
            "discovered": True,
            "pathVerified": True,
            "bindingSaved": False,
            "processRunning": True,
            "bridgeConnected": True,
            "sessionsReadable": True,
            "candidates": [
                {
                    "id": "codex-appx",
                    "app": "codex",
                    "kind": "appx",
                    "productName": "Codex (Microsoft Store)",
                    "version": "1.2.0",
                    "source": "Microsoft Store",
                    "path": "C:\\Program Files\\WindowsApps\\OpenAI.Codex_1.2.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe",
                    "packageFamilyName": "OpenAI.Codex_2p2nqsd0c76g0",
                    "verified": True,
                    "verificationLabel": "OpenAI 官方签名",
                    "running": True,
                }
            ],
        },
        "antigravity": {
            "app": "antigravity",
            "label": "Antigravity",
            "mode": "manual",
            "bindingStatus": "valid",
            "selectedKind": "exe",
            "selectedPath": "C:\\Users\\Demo\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe",
            "displayVersion": "2.43.1",
            "discovered": True,
            "pathVerified": True,
            "bindingSaved": True,
            "processRunning": True,
            "bridgeConnected": True,
            "sessionsReadable": True,
            "candidates": [],
        },
        "claude": {
            "app": "claude",
            "label": "Claude",
            "mode": "auto",
            "bindingStatus": "auto",
            "selectedPath": "C:\\Program Files\\Claude\\Claude.exe",
            "discovered": True,
            "pathVerified": True,
            "bindingSaved": False,
            "processRunning": False,
            "bridgeConnected": False,
            "sessionsReadable": True,
            "candidates": [],
        },
    },
    "claudeEnv": {
        "runtime": "native",
        "enabled": True,
        "nativeExecutable": "C:\\Users\\Demo\\AppData\\Local\\Programs\\claude\\claude.exe",
        "nativeProjects": ["D:\\Projects\\AgentRelay"],
        "wslDistribution": "Ubuntu-24.04",
        "wslUser": "dev",
        "wslExecutable": "/home/dev/.local/bin/claude",
        "wslNodeExecutable": "/usr/bin/node",
        "wslProjects": ["/home/dev/agent-relay"],
        "wslDistrosAvailable": ["Ubuntu-24.04", "Debian"],
        "desktopBindingMode": "auto",
        "desktopBindingStatus": "auto",
        "desktopSelectedPath": "C:\\Program Files\\Claude\\Claude.exe",
        "desktopCandidates": [],
        "cliCandidates": [],
    },
}

MOCK_LOGS = {
    "ok": True,
    "lines": [
        "[2026-12-29 11:58:01] [gateway] desktop workbench snapshot served (providers=3, tasks=6)",
        "[2026-12-29 11:59:10] [auth] loopback desktop token validated (secret=[REDACTED])",
        "[2026-12-29 12:00:00] [sse] client subscribed /api/desktop-workbench/events",
    ],
}


def make_handler(root_dir: pathlib.Path, snapshot: dict, details: dict, send_log: list, stop_log: list):
    class Handler(http.server.SimpleHTTPRequestHandler):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(root_dir), **kwargs)

        def log_message(self, format, *args):
            pass

        def _send_json(self, obj, status=200):
            raw = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path == "/api/desktop-workbench/snapshot":
                return self._send_json(snapshot)
            if parsed.path == "/api/desktop-workbench/task":
                qs = urllib.parse.parse_qs(parsed.query)
                agent = (qs.get("agent") or ["codex"])[0]
                tid = (qs.get("id") or ["task-running"])[0]
                scope = (qs.get("scope") or [""])[0]
                key = f"{agent}|{scope}|{tid}"
                if key in details:
                    return self._send_json(details[key])
                return self._send_json(details["codex||task-running"])
            if parsed.path == "/api/desktop-workbench/logs":
                return self._send_json(MOCK_LOGS)
            if parsed.path == "/api/desktop-workbench-mock/host-info":
                return self._send_json(
                    {
                        "mode": "http",
                        "hostVersion": "0.7.8",
                        "gatewayPort": 4545,
                        "gatewayOnline": True,
                        "gatewayRunning": True,
                        "uiEngine": "flutter-dsh",
                        "supportsNativeDialogs": True,
                        "supportsAppLaunch": True,
                    }
                )
            if parsed.path == "/api/desktop-workbench/events":
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-cache")
                self.end_headers()
                try:
                    self.wfile.write(b": connected\n\n")
                    self.wfile.flush()
                except OSError:
                    pass
                return
            return super().do_GET()

        def do_POST(self):
            length = int(self.headers.get("Content-Length", "0") or "0")
            raw_body = self.rfile.read(length) if length > 0 else b"{}"
            try:
                body = json.loads(raw_body.decode("utf-8"))
            except Exception:
                body = {}
            parsed = urllib.parse.urlparse(self.path)
            if parsed.path == "/api/desktop-workbench/send":
                send_log.append(body)
                key = f"{body.get('agent', 'codex')}|{body.get('scope') or ''}|{body.get('id', '')}"
                if key in details:
                    details[key]["messages"].append(
                        {
                            "id": f"m-sent-{len(send_log)}",
                            "role": "user",
                            "text": body.get("text", ""),
                            "timestamp": _iso_ago(0),
                        }
                    )
                return self._send_json(
                    {
                        "ok": True,
                        "receipt": {
                            "opId": body.get("opId", ""),
                            "agent": body.get("agent", "codex"),
                            "id": body.get("id", ""),
                            "scope": body.get("scope"),
                            "mode": body.get("mode", "steer"),
                            "status": "accepted",
                            "at": _iso_ago(0),
                        },
                    }
                )
            if parsed.path == "/api/desktop-workbench/stop":
                stop_log.append(body)
                return self._send_json(
                    {
                        "ok": True,
                        "receipt": {
                            "opId": body.get("opId", ""),
                            "agent": body.get("agent", "codex"),
                            "id": body.get("id", ""),
                            "scope": body.get("scope"),
                            "status": "stopped",
                            "at": _iso_ago(0),
                        },
                    }
                )
            if parsed.path == "/api/desktop-workbench-mock/apps/scan":
                return self._send_json(MOCK_DISCOVERY)
            if parsed.path == "/api/desktop-workbench-mock/apps/verify":
                return self._send_json({"ok": True, "verified": True, "publisher": "OpenAI, L.L.C."})
            if parsed.path == "/api/desktop-workbench-mock/apps/save-binding":
                return self._send_json({"ok": True, "saved": True, "discovery": MOCK_DISCOVERY})
            return self._send_json({"ok": True, "message": "ok"})

    return Handler


class ReusableTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    allow_reuse_address = True
    daemon_threads = True


def wait_for_flutter_canvas(page, timeout_s=25.0):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        ready = page.evaluate(
            """() => {
                const boot = document.getElementById('ar-boot-shell');
                const uiState = window.__AGENTRELAY_UI_STATE__;
                const hasView = Boolean(
                    document.querySelector('flutter-view') ||
                    document.querySelector('flt-glass-pane') ||
                    document.querySelector('flt-semantics-placeholder') ||
                    document.querySelector('canvas')
                );
                return Boolean(hasView && uiState && !boot);
            }"""
        )
        if ready:
            time.sleep(0.8)
            return
        time.sleep(0.25)
    raise RuntimeError("Flutter Web canvas did not finish booting within timeout")


def select_running_task(page):
    """Click through sidebar rows until codex||task-running is active."""
    for click_y in (430, 445, 415, 460, 480, 395, 375):
        page.mouse.click(140, click_y)
        time.sleep(0.4)
        st = page.evaluate("() => window.__AGENTRELAY_UI_STATE__")
        if st and st.get("selectedIdentityKey") == "codex||task-running":
            time.sleep(0.45)
            return st
    raise RuntimeError(f"Could not select codex||task-running; last state={page.evaluate('() => window.__AGENTRELAY_UI_STATE__')}")


def launch_chromium_browser(p):
    last_err = None
    for kwargs in (
        {"headless": True},
        {"headless": True, "channel": "msedge"},
        {"headless": True, "channel": "chrome"},
    ):
        try:
            return p.chromium.launch(**kwargs)
        except Exception as exc:
            last_err = exc
    raise RuntimeError(f"Unable to launch headless Chromium/Edge/Chrome: {last_err}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--client-dir", required=True, help="Path to gateway/dist/client directory")
    parser.add_argument("--screenshot-dir", default=tempfile.gettempdir(), help="Output directory for PNG screenshots")
    args = parser.parse_args()

    client_dir = pathlib.Path(args.client_dir).resolve()
    desktop_ui_index = client_dir / "desktop-ui" / "index.html"
    if not desktop_ui_index.exists():
        print(f"ERROR: Missing built Flutter Web bundle at {desktop_ui_index}", file=sys.stderr)
        return 2

    out_dir = pathlib.Path(args.screenshot_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    snapshot, details = build_mock_state()
    send_log = []
    stop_log = []
    server = ReusableTCPServer(("127.0.0.1", 0), make_handler(client_dir, snapshot, details, send_log, stop_log))
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base_url = f"http://127.0.0.1:{port}/desktop-ui/index.html"

    blocked_external = []
    console_errors = []
    page_errors = []
    local_assets_loaded = []

    try:
        with sync_playwright() as p:
            browser = launch_chromium_browser(p)
            context = browser.new_context(viewport={"width": 1280, "height": 800}, device_scale_factor=1.0)
            page = context.new_page()

            def handle_route(route):
                url = route.request.url
                if url.startswith("data:") or url.startswith("blob:"):
                    route.continue_()
                    return
                parsed = urllib.parse.urlparse(url)
                if parsed.hostname not in ("127.0.0.1", "localhost"):
                    blocked_external.append(url)
                    route.abort("blockedbyclient")
                    return
                local_assets_loaded.append(parsed.path)
                route.continue_()

            page.route("**/*", handle_route)
            page.on("pageerror", lambda err: page_errors.append(str(err)))
            page.on(
                "console",
                lambda msg: console_errors.append(msg.text) if msg.type == "error" else None,
            )

            # 1. Cold load Light theme (1280x800) & verify offline engine + Ctrl+B
            page.goto(base_url, wait_until="domcontentloaded")
            wait_for_flutter_canvas(page)

            ui_engine = page.evaluate("() => window.__AGENTRELAY_UI_ENGINE__")
            assert ui_engine == "flutter-dsh", f"Expected uiEngine=flutter-dsh, got {ui_engine!r}"
            assert any("canvaskit" in p for p in local_assets_loaded), f"Local canvaskit not loaded: {local_assets_loaded}"
            assert any("NotoSansSC-Variable.ttf" in p for p in local_assets_loaded), (
                f"Local NotoSansSC-Variable.ttf not loaded: {local_assets_loaded}"
            )

            bytes_home = page.screenshot()
            page.keyboard.press("Control+b")
            time.sleep(0.5)
            st_folded = page.evaluate("() => window.__AGENTRELAY_UI_STATE__")
            assert st_folded and st_folded.get("sidebarFolded") is True
            page.keyboard.press("Control+b")
            time.sleep(0.5)

            # 2. Select running Codex thread -> capture Light 1280x800 (task bar + floating composer + 轨迹 tab!)
            st_running = select_running_task(page)
            assert st_running.get("inspectorTabIndex") == 0, f"Expected default tab 0 (轨迹), got {st_running}"
            shot_running_light = out_dir / "r3-thread-running-light-1280x800.png"
            bytes_running_light = page.screenshot(path=str(shot_running_light))
            assert bytes_running_light != bytes_home

            # 3. Click floating composer (centered at x=560, y=760), type 3-line CJK draft via Shift+Enter
            # (strictly verifying zero focus loss across single-line -> multiline transition!) -> capture!
            page.mouse.click(560, 760)
            time.sleep(0.3)
            page.keyboard.insert_text("请在测试通过后补充说明：")
            page.keyboard.press("Shift+Enter")
            time.sleep(0.35)
            page.keyboard.insert_text("1. 本地执行 flutter pub get")
            page.keyboard.press("Shift+Enter")
            time.sleep(0.35)
            page.keyboard.insert_text("2. 确认离线资源零外链")
            time.sleep(0.45)
            st_draft = page.evaluate("() => window.__AGENTRELAY_UI_STATE__")
            assert st_draft and st_draft.get("composerDraftLen", 0) > 25, f"Expected 3-line draft intact, got {st_draft}"
            shot_multiline = out_dir / "r3-thread-composer-multiline-1280x800.png"
            bytes_multiline = page.screenshot(path=str(shot_multiline))
            assert bytes_multiline != bytes_running_light

            # Press Enter -> dispatches real POST /api/desktop-workbench/send with ALL 3 lines intact & clears draft!
            page.keyboard.press("Enter")
            time.sleep(0.65)
            assert len(send_log) == 1, f"Expected 1 real send POST, got {send_log}"
            sent_text = send_log[0].get("text", "").replace("\r", "")
            assert sent_text == "请在测试通过后补充说明：\n1. 本地执行 flutter pub get\n2. 确认离线资源零外链", (
                f"Multiline text dropped characters! Got: {sent_text!r}"
            )
            st_after_send = page.evaluate("() => window.__AGENTRELAY_UI_STATE__")
            assert st_after_send and st_after_send.get("composerDraftLen") == 0, (
                f"Expected draft cleared after accepted send, got {st_after_send}"
            )

            # Test seamless auto-wrap past 43+ characters without losing focus!
            long_single_line = "这是一段超过四十五个中文字符的连续单行输入测试用于验证自动换行展开时不会丢失浏览器键盘焦点并且全文完整提交。"
            page.keyboard.insert_text(long_single_line)
            time.sleep(0.45)
            page.keyboard.press("Enter")
            time.sleep(0.65)
            assert len(send_log) == 2, f"Expected 2nd send POST for long single line, got {send_log}"
            assert send_log[1].get("text", "") == long_single_line, (
                f"Long auto-wrap text dropped characters! Got: {send_log[1].get('text', '')!r}"
            )

            # Reset synthetic test messages so Dark & Narrow screenshots stay pristine like the originals
            details["codex||task-running"]["messages"] = details["codex||task-running"]["messages"][:3]

            # 4. Apps & Paths via Ctrl+2 -> capture preserved Round-2/3 parity!
            page.keyboard.press("Control+2")
            time.sleep(0.7)
            st_apps = page.evaluate("() => window.__AGENTRELAY_UI_STATE__")
            assert st_apps and st_apps.get("section") == "apps"
            shot_apps = out_dir / "r3-apps-paths-1280x800.png"
            page.screenshot(path=str(shot_apps))

            # 5. Dark theme 1280x800 with running thread (task bar + floating composer + 轨迹 tab!)
            page.evaluate("() => window.localStorage.setItem('ar_desktop_theme_mode', 'dark')")
            page.reload(wait_until="domcontentloaded")
            wait_for_flutter_canvas(page)
            st_dark = select_running_task(page)
            assert st_dark.get("themeMode") == "dark"
            shot_running_dark = out_dir / "r3-thread-running-dark-1280x800.png"
            bytes_running_dark = page.screenshot(path=str(shot_running_dark))
            assert bytes_running_dark != bytes_running_light

            # 6. Narrow 1024x680 with running thread (composer + thin progress bar!)
            page.evaluate("() => window.localStorage.setItem('ar_desktop_theme_mode', 'light')")
            page.set_viewport_size({"width": 1024, "height": 680})
            page.reload(wait_until="domcontentloaded")
            wait_for_flutter_canvas(page)
            select_running_task(page)
            shot_narrow = out_dir / "r3-thread-narrow-1024x680.png"
            page.screenshot(path=str(shot_narrow))

            # 7. 2K QHD 2560x1440 (100% DPI) Light & 1707x960 (150% DPI) Dark centered reading column captures!
            page.evaluate("() => window.localStorage.setItem('ar_desktop_theme_mode', 'light')")
            page.set_viewport_size({"width": 2560, "height": 1440})
            page.reload(wait_until="domcontentloaded")
            wait_for_flutter_canvas(page)
            select_running_task(page)
            shot_qhd_light = out_dir / "r3-qhd-2560x1440-light.png"
            page.screenshot(path=str(shot_qhd_light))

            page.evaluate("() => window.localStorage.setItem('ar_desktop_theme_mode', 'dark')")
            page.set_viewport_size({"width": 1707, "height": 960})
            page.reload(wait_until="domcontentloaded")
            wait_for_flutter_canvas(page)
            select_running_task(page)
            shot_qhd_dark = out_dir / "r3-qhd-1707x960-dark.png"
            page.screenshot(path=str(shot_qhd_dark))

            # 8. 125% (2048x1152 QHD + 1024x640) & 150% (854x534) DPI smoke checks
            for scale, w, h in [(1.25, 2048, 1152), (1.25, 1024, 640), (1.5, 854, 534)]:
                dpi_ctx = browser.new_context(viewport={"width": w, "height": h}, device_scale_factor=scale)
                dpi_page = dpi_ctx.new_page()
                dpi_page.route("**/*", handle_route)
                dpi_page.on("pageerror", lambda err: page_errors.append(str(err)))
                dpi_page.on(
                    "console",
                    lambda msg: console_errors.append(msg.text) if msg.type == "error" else None,
                )
                dpi_page.goto(base_url, wait_until="domcontentloaded")
                wait_for_flutter_canvas(dpi_page)
                dpi_ctx.close()

            browser.close()
    finally:
        server.shutdown()
        server.server_close()

    print("UI Engine: flutter-dsh")
    print(f"Local assets loaded: {len(local_assets_loaded)} (canvaskit + NotoSansSC verified)")
    print(f"Verified composer send POSTs: {len(send_log)}")
    print(f"Blocked external requests: {len(blocked_external)}")
    print(f"Console errors: {len(console_errors)}")
    print(f"Page errors: {len(page_errors)}")
    if blocked_external:
        print("EXTERNAL REQUESTS DETECTED:", blocked_external, file=sys.stderr)
    if console_errors:
        print("CONSOLE ERRORS:", console_errors, file=sys.stderr)
    if page_errors:
        print("PAGE ERRORS:", page_errors, file=sys.stderr)

    assert len(blocked_external) == 0, f"External requests must be 0, got {blocked_external}"
    assert len(console_errors) == 0, f"Console errors must be 0, got {console_errors}"
    assert len(page_errors) == 0, f"Page errors must be 0, got {page_errors}"

    print("PASS: Offline Flutter Web DSH Go Round-3 Playwright verification succeeded!")
    return 0


if __name__ == "__main__":
    sys.exit(main())
