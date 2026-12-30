#!/usr/bin/env python3
"""
End-to-end Playwright verification suite for AgentRelay Desktop Workbench UI (AR-DESK-D834).

Serves the built gateway/dist/client/workbench.html from an ephemeral loopback HTTP server
with synthetic fixtures (NEVER touches live port 4545, live gateway, or user config).

Covers:
  - D02: 3 providers simultaneously (approval, question, running, background_running,
         completed, failed, stale_unverified, idle), exact counts/filters, zero fake completion.
  - D03: Live SSE update preserving filter & scroll position; rapid detail switch A -> B
         with delayed Task A response proving zero body flashing/bleed.
  - D04: Single provider offline/partial warning banner while other 2 stay interactive,
         followed by clean recovery.
  - D05/D06/D07: Apps & Paths panel works even when gateway is offline; multi-version
         candidates with spaces & Chinese paths; manual verify/save/reset-auto; invalid UNC
         and script path rejection without clobbering existing valid binding; Claude runtime
         switch confirmation modal.
  - D08: XSS injection payloads in title & message body render strictly as literal plain text
         with zero script execution; desktop token scrubbed from URL hash and sent via header.
  - D09: Multi-viewport & DPI checks (1280x800, 1024x680, 125% 1024x640, 150% 854x534),
         Light & Dark themes, long CJK+English titles, genuine 0-task empty state, keyboard
         Tab focus visibility, zero horizontal overflow or occluded primary buttons.
"""

from __future__ import annotations

import argparse
import copy
import json
import mimetypes
import os
import queue
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

from playwright.sync_api import Page, sync_playwright


SCRIPT_DIR = Path(__file__).resolve().parent
GATEWAY_DIR = SCRIPT_DIR.parent
DIST_CLIENT_DIR = GATEWAY_DIR / "dist" / "client"

XSS_PAYLOAD = '<img src=x onerror="window.__xss=1"><script>window.__xss=2</script>'
LONG_MIXED_TITLE = (
    "跨平台离散时间噪声整形 SAR ADC 版图寄生参数提取与 "
    "VerificationPipelineLongIdentifierWithoutSpaces20261229 综合回归检查"
)
CHINESE_SPACE_PATH = r"C:\测试 目录\Codex 预览版\Codex.exe"
STORE_CODEX_PATH = r"C:\Program Files\WindowsApps\OpenAI.Codex_1.24.0.0_x64__2p2nqsd0c76g0\Codex.exe"
ANTIGRAVITY_PATH = r"C:\Users\Demo\AppData\Local\Programs\Antigravity\Antigravity.exe"
CLAUDE_DESKTOP_PATH = r"C:\Users\Demo\AppData\Local\AnthropicClaude\Claude.exe"
CLAUDE_NATIVE_CLI = r"C:\Users\Demo\.local\bin\claude.exe"


class WorkbenchMockState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.expected_token = "wb-synthetic-test-token-2026"
        self.gateway_online = True
        self.seen_header_tokens: list[str] = []
        self.seen_query_tokens: list[str] = []
        self.task_a_delay_sec = 0.0
        self.sse_queues: list[queue.Queue[str]] = []
        self.save_requests: list[dict[str, Any]] = []
        self.reset_base_fixtures()

    def reset_base_fixtures(self) -> None:
        now = "2026-12-29T11:30:00.000Z"
        self.snapshot: dict[str, Any] = {
            "ok": True,
            "generatedAt": now,
            "gateway": {
                "online": True,
                "version": "0.7.8",
                "startedAt": "2026-12-29T08:00:00.000Z",
                "hostname": "WORKSTATION-WIN11",
                "port": 4545,
                "phoneLanReady": True,
                "lanUrls": ["https://192.168.1.24:4546"],
                "tailscaleUrls": ["https://workstation.tail.ts.net"],
                "connections": {
                    "total": 2,
                    "mobile": 1,
                    "web": 1,
                    "foreground": 1,
                    "providerRpc": True,
                },
                "passwordConfigured": True,
            },
            "providers": [
                {
                    "agent": "codex",
                    "label": "Codex",
                    "status": "ready",
                    "statusLabel": "在线",
                    "runningCount": 1,
                    "backgroundCount": 0,
                    "needsMeCount": 1,
                    "completedCount": 0,
                    "failedCount": 1,
                    "totalLoaded": 3,
                    "partial": False,
                    "lastSuccessAt": now,
                    "capabilities": {"approvals": True, "questions": True},
                },
                {
                    "agent": "antigravity",
                    "label": "Antigravity",
                    "status": "ready",
                    "statusLabel": "在线",
                    "runningCount": 0,
                    "backgroundCount": 1,
                    "needsMeCount": 0,
                    "completedCount": 0,
                    "failedCount": 0,
                    "totalLoaded": 3,
                    "partial": False,
                    "lastSuccessAt": now,
                    "capabilities": {"background": True},
                },
                {
                    "agent": "claude",
                    "label": "Claude",
                    "status": "ready",
                    "statusLabel": "在线",
                    "runtimeLabel": "WSL · Ubuntu-24.04",
                    "runningCount": 0,
                    "backgroundCount": 0,
                    "needsMeCount": 1,
                    "completedCount": 1,
                    "failedCount": 0,
                    "totalLoaded": 2,
                    "partial": False,
                    "lastSuccessAt": now,
                    "capabilities": {"wsl": True},
                },
            ],
            "tasks": [
                {
                    "identityKey": "codex||task-a",
                    "agent": "codex",
                    "id": "task-a",
                    "runId": "run-cdx-approval-01",
                    "title": LONG_MIXED_TITLE,
                    "project": "AnalogADC",
                    "workspace": r"E:\Labs\AnalogADC",
                    "state": "waiting_approval",
                    "stateLabel": "待审批",
                    "group": "needs_me",
                    "waitReason": "等待审批执行 Calibre PEX 提取命令",
                    "pendingApprovals": 1,
                    "pendingQuestions": 0,
                    "summary": "等待审批执行 Calibre PEX 提取命令",
                    "latestStep": "等待审批执行 Calibre PEX 提取命令",
                    "updatedAt": "2026-12-29T11:29:40.000Z",
                    "hasExplicitCompletion": False,
                    "openHint": {
                        "app": "codex",
                        "label": "打开 Codex Desktop",
                        "actionNote": "在 Codex 窗口中完成命令审批。",
                    },
                },
                {
                    "identityKey": "claude|wsl:Ubuntu-24.04|task-b",
                    "agent": "claude",
                    "id": "task-b",
                    "scope": "wsl:Ubuntu-24.04",
                    "runtimeLabel": "WSL · Ubuntu-24.04",
                    "runId": "run-cl-q-02",
                    "title": "确认回归测试覆盖范围与超时阈值",
                    "project": "AgentRelay",
                    "workspace": "/home/dev/AgentRelay",
                    "state": "waiting_question",
                    "stateLabel": "待回答",
                    "group": "needs_me",
                    "waitReason": "需要确认是否包含 WSL 冷启动路径检查",
                    "pendingApprovals": 0,
                    "pendingQuestions": 1,
                    "summary": "已列出 2 个方案，等待你选择。",
                    "latestStep": "等待用户回答",
                    "updatedAt": "2026-12-29T11:28:15.000Z",
                    "hasExplicitCompletion": False,
                    "openHint": {
                        "app": "claude",
                        "label": "切换至 Claude 终端",
                        "actionNote": "在对应 Claude 会话中回复问题。",
                    },
                },
                {
                    "identityKey": "codex||task-running",
                    "agent": "codex",
                    "id": "task-running",
                    "runId": "run-cdx-build-03",
                    "title": "重构桌面工作台状态聚合与增量刷新",
                    "project": "AgentRelay",
                    "workspace": r"E:\Projects\AgentRelay",
                    "state": "running",
                    "stateLabel": "运行中",
                    "group": "running",
                    "summary": "正在运行 Vitest 回归套件并核对覆盖率。",
                    "latestStep": "执行单元测试",
                    "updatedAt": "2026-12-29T11:29:50.000Z",
                    "hasExplicitCompletion": False,
                    "openHint": {
                        "app": "codex",
                        "label": "打开 Codex Desktop",
                        "actionNote": "查看完整终端日志。",
                    },
                },
                {
                    "identityKey": "antigravity||task-bg",
                    "agent": "antigravity",
                    "id": "task-bg",
                    "runId": "run-ag-bg-04",
                    "title": "后台运行 Spectre 蒙特卡洛 200 点仿真",
                    "project": "AnalogADC",
                    "workspace": r"E:\Labs\AnalogADC",
                    "state": "background_running",
                    "stateLabel": "后台运行",
                    "group": "running",
                    "summary": "前台回合已结束，后台任务仍在运行。",
                    "latestStep": "后台任务活跃",
                    "updatedAt": "2026-12-29T11:27:00.000Z",
                    "backgroundRunning": True,
                    "backgroundState": "active",
                    "hasExplicitCompletion": False,
                    "openHint": {
                        "app": "antigravity",
                        "label": "打开 Antigravity",
                        "actionNote": "查看后台作业输出。",
                    },
                },
                {
                    "identityKey": "codex||task-failed",
                    "agent": "codex",
                    "id": "task-failed",
                    "runId": "run-cdx-fail-05",
                    "title": "构建安装脚本签名校验（失败样例）",
                    "project": "ReleaseOps",
                    "workspace": r"E:\Projects\ReleaseOps",
                    "state": "failed",
                    "stateLabel": "失败",
                    "group": "idle",
                    "waitReason": "Authenticode 证书链校验失败",
                    "summary": "退出码 1：未能找到有效签名时间戳。",
                    "updatedAt": "2026-12-29T11:15:00.000Z",
                    "hasExplicitCompletion": False,
                    "openHint": {
                        "app": "codex",
                        "label": "打开 Codex Desktop",
                        "actionNote": "查看错误堆栈并重试。",
                    },
                },
                {
                    "identityKey": "claude|wsl:Ubuntu-24.04|task-done",
                    "agent": "claude",
                    "id": "task-done",
                    "scope": "wsl:Ubuntu-24.04",
                    "runtimeLabel": "WSL · Ubuntu-24.04",
                    "runId": "run-cl-done-06",
                    "title": "生成桌面端安全边界与权限矩阵文档",
                    "project": "AgentRelay",
                    "workspace": "/home/dev/AgentRelay",
                    "state": "completed",
                    "stateLabel": "已完成",
                    "group": "completed",
                    "summary": "已完成文档核对并保存至 docs/security.md。",
                    "latestStep": "明确完成",
                    "updatedAt": "2026-12-29T11:10:00.000Z",
                    "hasExplicitCompletion": True,
                    "openHint": {
                        "app": "claude",
                        "label": "切换至 Claude 终端",
                        "actionNote": "查看生成结果。",
                    },
                },
                {
                    "identityKey": "antigravity||task-stale",
                    "agent": "antigravity",
                    "id": "task-stale",
                    "title": "过期的后台编译任务心跳检查",
                    "project": "SimBench",
                    "workspace": r"E:\Labs\SimBench",
                    "state": "stale_unverified",
                    "stateLabel": "待核实",
                    "group": "idle",
                    "waitReason": "后台状态已过期，待核实",
                    "summary": "超过心跳窗口未收到新状态，未假定已完成。",
                    "updatedAt": "2026-12-29T10:30:00.000Z",
                    "backgroundRunning": False,
                    "backgroundState": "stale",
                    "hasExplicitCompletion": False,
                    "openHint": {
                        "app": "antigravity",
                        "label": "打开 Antigravity",
                        "actionNote": "前往原软件核实状态。",
                    },
                },
                {
                    "identityKey": "antigravity||task-idle",
                    "agent": "antigravity",
                    "id": "task-idle",
                    "title": "历史方案讨论记录（空闲会话，非已完成）",
                    "project": "SimBench",
                    "workspace": r"E:\Labs\SimBench",
                    "state": "unknown",
                    "stateLabel": "空闲",
                    "group": "idle",
                    "summary": "仅保留历史对话，没有明确完成标记。",
                    "updatedAt": "2026-12-29T09:00:00.000Z",
                    "hasExplicitCompletion": False,
                    "openHint": {
                        "app": "antigravity",
                        "label": "打开 Antigravity",
                        "actionNote": "在原软件查看上下文。",
                    },
                },
                {
                    "identityKey": "codex||task-not-loaded",
                    "agent": "codex",
                    "id": "task-not-loaded",
                    "title": "未加载历史会话（未知状态，不得改写为空闲）",
                    "project": "AgentRelay",
                    "workspace": r"E:\Projects\AgentRelay",
                    "state": "unknown",
                    "stateLabel": "未知",
                    "group": "idle",
                    "summary": "尚未展开历史记录。",
                    "updatedAt": "2026-12-29T08:45:00.000Z",
                    "hasExplicitCompletion": False,
                    "openHint": {
                        "app": "codex",
                        "label": "打开 Codex Desktop",
                        "actionNote": "按需展开历史。",
                    },
                },
            ],
            "counts": {
                "needsMe": 2,
                "running": 2,
                "completed": 1,
                "total": 9,
            },
            "partial": False,
            "warnings": [],
            "devices": [
                {
                    "id": "phone-pixel-9",
                    "name": "Pixel 9 Pro (Android)",
                    "platform": "Android",
                    "connected": True,
                    "lastSeenAt": 1767007800000,
                    "transport": "LAN HTTPS",
                }
            ],
            "optionalCapabilities": {
                "dshDiscovered": True,
                "dshAvailable": False,
                "dshLabel": "DSH / WorkBuddy",
                "usageAvailable": True,
                "butlerAvailable": True,
            },
        }

        self.details: dict[str, dict[str, Any]] = {
            "codex||task-a": {
                "ok": True,
                "identityKey": "codex||task-a",
                "agent": "codex",
                "id": "task-a",
                "runId": "run-cdx-approval-01",
                "title": LONG_MIXED_TITLE,
                "project": "AnalogADC",
                "workspace": r"E:\Labs\AnalogADC",
                "state": "waiting_approval",
                "stateLabel": "待审批",
                "group": "needs_me",
                "waitReason": "等待审批执行 Calibre PEX 提取命令",
                "pendingApprovals": 1,
                "pendingQuestions": 0,
                "updatedAt": "2026-12-29T11:29:40.000Z",
                "fetchedAt": now,
                "openHint": {
                    "app": "codex",
                    "label": "打开 Codex Desktop",
                    "actionNote": "请在 Codex 窗口中确认执行。",
                },
                "messages": [
                    {
                        "id": "m-a-1",
                        "role": "user",
                        "text": "请检查最新 SAR ADC 版图并准备 PEX 提取脚本。",
                        "timestamp": "2026-12-29T11:25:00.000Z",
                    },
                    {
                        "id": "m-a-2",
                        "role": "assistant",
                        "text": "TASK_A_SECRET_DELAYED_BODY — 已生成抽取规则并等待审批运行 calibre -xrc。",
                        "stepLabel": "等待审批",
                        "timestamp": "2026-12-29T11:29:40.000Z",
                    },
                ],
            },
            "claude|wsl:Ubuntu-24.04|task-b": {
                "ok": True,
                "identityKey": "claude|wsl:Ubuntu-24.04|task-b",
                "agent": "claude",
                "id": "task-b",
                "scope": "wsl:Ubuntu-24.04",
                "runtimeLabel": "WSL · Ubuntu-24.04",
                "runId": "run-cl-q-02",
                "title": "确认回归测试覆盖范围与超时阈值",
                "project": "AgentRelay",
                "workspace": "/home/dev/AgentRelay",
                "state": "waiting_question",
                "stateLabel": "待回答",
                "group": "needs_me",
                "waitReason": "需要确认是否包含 WSL 冷启动路径检查",
                "pendingApprovals": 0,
                "pendingQuestions": 1,
                "updatedAt": "2026-12-29T11:28:15.000Z",
                "fetchedAt": now,
                "openHint": {
                    "app": "claude",
                    "label": "切换至 Claude 终端",
                    "actionNote": "在 Claude CLI 窗口中直接回复。",
                },
                "messages": [
                    {
                        "id": "m-b-1",
                        "role": "assistant",
                        "text": "TASK_B_FAST_BODY — 请确认是否将 WSL 注册表只读检查纳入本次回归。",
                        "stepLabel": "待回答",
                        "timestamp": "2026-12-29T11:28:15.000Z",
                    }
                ],
            },
        }

        self.logs: dict[str, Any] = {
            "ok": True,
            "lines": [
                "[2026-12-29 11:28:01] [info] desktop-workbench loopback listener ready on 127.0.0.1:4545",
                "[2026-12-29 11:29:40] [info] snapshot refreshed: codex=3 antigravity=3 claude=2 (token redacted)",
            ],
            "files": ["gateway.log"],
        }

        self.discovery: dict[str, Any] = {
            "ok": True,
            "scannedAt": now,
            "configWarning": None,
            "apps": {
                "codex": {
                    "app": "codex",
                    "label": "Codex Desktop",
                    "mode": "auto",
                    "bindingStatus": "auto",
                    "bindingInvalidReason": None,
                    "discovered": True,
                    "pathVerified": True,
                    "bindingSaved": False,
                    "processRunning": True,
                    "bridgeConnected": True,
                    "sessionsReadable": True,
                    "selectedKind": "appx",
                    "selectedPath": STORE_CODEX_PATH,
                    "selectedPackageFamilyName": "OpenAI.Codex_2p2nqsd0c76g0",
                    "selectedAumid": "OpenAI.Codex_2p2nqsd0c76g0!App",
                    "displayVersion": "1.24.0.0",
                    "bridgeNote": "Codex App Server 桥接已就绪",
                    "multiInstanceNote": "已去重合并商店包与本地测试目录候选，手动绑定后将锁定单一路径。",
                    "candidates": [
                        {
                            "id": "codex-store",
                            "app": "codex",
                            "kind": "appx",
                            "productName": "Codex Desktop (Microsoft Store)",
                            "version": "1.24.0.0",
                            "source": "Microsoft Store (AppX)",
                            "path": STORE_CODEX_PATH,
                            "packageFamilyName": "OpenAI.Codex_2p2nqsd0c76g0",
                            "aumid": "OpenAI.Codex_2p2nqsd0c76g0!App",
                            "verified": True,
                            "verificationLabel": "Store 包身份已验证",
                            "running": True,
                        },
                        {
                            "id": "codex-cn-space",
                            "app": "codex",
                            "kind": "exe",
                            "productName": "Codex Desktop 预览版",
                            "version": "1.25.0-rc1",
                            "source": "本地目录扫描",
                            "path": CHINESE_SPACE_PATH,
                            "verified": True,
                            "verificationLabel": "OpenAI Authenticode 已验证",
                            "running": False,
                        },
                    ],
                },
                "antigravity": {
                    "app": "antigravity",
                    "label": "Antigravity",
                    "mode": "auto",
                    "bindingStatus": "auto",
                    "bindingInvalidReason": None,
                    "discovered": True,
                    "pathVerified": True,
                    "bindingSaved": False,
                    "processRunning": True,
                    "bridgeConnected": True,
                    "sessionsReadable": True,
                    "selectedKind": "exe",
                    "selectedPath": ANTIGRAVITY_PATH,
                    "displayVersion": "0.19.2",
                    "bridgeNote": "Sidecar/Hook 桥接独立在线；仅对官方验证宿主生效。",
                    "multiInstanceNote": None,
                    "candidates": [
                        {
                            "id": "ag-main",
                            "app": "antigravity",
                            "kind": "exe",
                            "productName": "Antigravity",
                            "version": "0.19.2",
                            "source": "LocalAppData Programs",
                            "path": ANTIGRAVITY_PATH,
                            "verified": True,
                            "verificationLabel": "Google LLC 签名已验证",
                            "running": True,
                        }
                    ],
                },
                "claude": {
                    "app": "claude",
                    "label": "Claude",
                    "mode": "auto",
                    "bindingStatus": "auto",
                    "bindingInvalidReason": None,
                    "discovered": True,
                    "pathVerified": True,
                    "bindingSaved": True,
                    "processRunning": False,
                    "bridgeConnected": True,
                    "sessionsReadable": True,
                    "selectedKind": "exe",
                    "selectedPath": CLAUDE_DESKTOP_PATH,
                    "displayVersion": "0.9.4",
                    "bridgeNote": "Claude Code CLI 桥接可读，与桌面端路径独立管理。",
                    "multiInstanceNote": None,
                    "candidates": [],
                },
            },
            "claudeEnv": {
                "runtime": "native",
                "enabled": True,
                "nativeExecutable": CLAUDE_NATIVE_CLI,
                "nativeProjects": [
                    {"id": "p1", "name": "AgentRelay", "cwd": r"E:\Projects\AgentRelay"}
                ],
                "wslDistribution": "Ubuntu-24.04",
                "wslUser": "dev",
                "wslExecutable": "/home/dev/.local/bin/claude",
                "wslNodeExecutable": "/usr/bin/node",
                "wslProjects": [
                    {"id": "wp1", "name": "AgentRelay-WSL", "cwd": "/home/dev/AgentRelay"}
                ],
                "wslDistrosAvailable": ["Ubuntu-24.04", "Debian"],
                "desktopBindingMode": "auto",
                "desktopBindingStatus": "auto",
                "desktopSelectedPath": CLAUDE_DESKTOP_PATH,
                "desktopCandidates": [
                    {
                        "id": "claude-desk-1",
                        "app": "claudeDesktop",
                        "kind": "exe",
                        "productName": "Claude Desktop",
                        "version": "0.9.4",
                        "source": "LocalAppData",
                        "path": CLAUDE_DESKTOP_PATH,
                        "verified": True,
                        "verificationLabel": "Anthropic PBC 签名已验证",
                        "running": False,
                    }
                ],
            },
        }

    def broadcast_change(self, reason: str = "update") -> None:
        payload = json.dumps({"reason": reason, "at": "2026-12-29T11:31:00.000Z"})
        with self.lock:
            for q in list(self.sse_queues):
                q.put(payload)


def make_handler(state: WorkbenchMockState):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:
            return

        def _send_json(self, status: int, body: dict[str, Any]) -> None:
            raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
            try:
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(raw)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(raw)
            except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                # Expected when the client AbortController cancels an in-flight request on rapid task switch
                return

        def _send_file(self, file_path: Path) -> None:
            if not file_path.is_file():
                self.send_error(404, "Not found")
                return
            data = file_path.read_bytes()
            ctype, _ = mimetypes.guess_type(str(file_path))
            if not ctype:
                ctype = "application/octet-stream"
            if ctype.startswith("text/") or ctype in ("application/javascript", "application/json"):
                ctype = f"{ctype}; charset=utf-8"
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(data)

        def _record_token(self, parsed_url) -> None:
            hdr = self.headers.get("X-AgentRelay-Desktop-Token")
            qs = parse_qs(parsed_url.query)
            with state.lock:
                if hdr:
                    state.seen_header_tokens.append(hdr)
                if "token" in qs:
                    state.seen_query_tokens.extend(qs["token"])

        def do_GET(self) -> None:
            parsed = urlparse(self.path)
            path = parsed.path

            if path == "/api/desktop-workbench/snapshot":
                self._record_token(parsed)
                with state.lock:
                    if not state.gateway_online:
                        self._send_json(503, {"ok": False, "error": "本机网关未运行"})
                        return
                    snap = copy.deepcopy(state.snapshot)
                self._send_json(200, snap)
                return

            if path == "/api/desktop-workbench/task":
                self._record_token(parsed)
                qs = parse_qs(parsed.query)
                agent = (qs.get("agent") or [""])[0]
                tid = (qs.get("id") or [""])[0]
                scope = (qs.get("scope") or [""])[0]
                key = f"{agent}|{scope}|{tid}"

                delay = 0.0
                with state.lock:
                    if key == "codex||task-a":
                        delay = state.task_a_delay_sec
                    detail = copy.deepcopy(state.details.get(key))
                if delay > 0:
                    time.sleep(delay)
                if not detail:
                    detail = {
                        "ok": True,
                        "identityKey": key,
                        "agent": agent or "codex",
                        "id": tid,
                        "title": f"任务 {tid}",
                        "project": "AgentRelay",
                        "state": "running",
                        "stateLabel": "运行中",
                        "group": "running",
                        "updatedAt": "2026-12-29T11:30:00.000Z",
                        "fetchedAt": "2026-12-29T11:30:01.000Z",
                        "openHint": {"app": agent or "codex", "label": "打开原软件", "actionNote": ""},
                        "messages": [{"id": "m-default", "role": "assistant", "text": f"详情正文：{key}"}],
                    }
                self._send_json(200, detail)
                return

            if path == "/api/desktop-workbench/events":
                self._record_token(parsed)
                q: queue.Queue[str] = queue.Queue()
                with state.lock:
                    state.sse_queues.append(q)
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Connection", "keep-alive")
                self.end_headers()
                try:
                    self.wfile.write(b"event: ready\ndata: {\"ok\":true}\n\n")
                    self.wfile.flush()
                    while True:
                        try:
                            msg = q.get(timeout=0.5)
                            frame = f"event: changed\ndata: {msg}\n\n".encode("utf-8")
                            self.wfile.write(frame)
                            self.wfile.flush()
                        except queue.Empty:
                            self.wfile.write(b": ping\n\n")
                            self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError, OSError):
                    pass
                finally:
                    with state.lock:
                        if q in state.sse_queues:
                            state.sse_queues.remove(q)
                return

            if path == "/api/desktop-workbench/logs":
                self._record_token(parsed)
                with state.lock:
                    if not state.gateway_online:
                        self._send_json(503, {"ok": False, "lines": [], "error": "网关离线，无法读取实时日志"})
                        return
                    logs = copy.deepcopy(state.logs)
                self._send_json(200, logs)
                return

            if path == "/api/desktop-workbench-mock/host-info":
                with state.lock:
                    online = state.gateway_online
                self._send_json(
                    200,
                    {
                        "mode": "http",
                        "hostVersion": "0.7.8-test",
                        "gatewayPort": 4545,
                        "gatewayOnline": online,
                        "supportsNativeDialogs": True,
                        "supportsAppLaunch": True,
                    },
                )
                return

            # Static files from built gateway/dist/client
            rel = path.lstrip("/") or "workbench.html"
            target = (DIST_CLIENT_DIR / rel).resolve()
            if not str(target).startswith(str(DIST_CLIENT_DIR.resolve())):
                self.send_error(403, "Forbidden")
                return
            self._send_file(target)

        def do_POST(self) -> None:
            parsed = urlparse(self.path)
            length = int(self.headers.get("Content-Length") or "0")
            raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                body = json.loads(raw.decode("utf-8"))
            except Exception:
                body = {}

            path = parsed.path

            if path == "/api/desktop-workbench-mock/apps/scan":
                with state.lock:
                    res = copy.deepcopy(state.discovery)
                self._send_json(200, res)
                return

            if path == "/api/desktop-workbench-mock/apps/verify":
                target_path = str(body.get("path") or "").strip()
                if target_path.startswith("\\\\"):
                    self._send_json(
                        200,
                        {
                            "ok": False,
                            "verified": False,
                            "code": "unc_rejected",
                            "error": "安全策略禁止绑定 UNC 网络共享路径，请选择本机磁盘可执行文件。",
                        },
                    )
                    return
                if target_path.lower().endswith((".cmd", ".bat", ".ps1", ".lnk")):
                    self._send_json(
                        200,
                        {
                            "ok": False,
                            "verified": False,
                            "code": "script_rejected",
                            "error": "安全策略禁止将脚本或快捷方式作为可信应用绑定。",
                        },
                    )
                    return
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "verified": True,
                        "path": target_path,
                        "resolvedPath": target_path,
                        "publisher": "OpenAI, L.L.C.",
                        "version": "1.25.0-rc1",
                        "verificationLabel": "OpenAI Authenticode 已验证",
                    },
                )
                return

            if path == "/api/desktop-workbench-mock/apps/save-binding":
                app = str(body.get("app") or "")
                target_path = str(body.get("path") or body.get("executablePath") or "").strip()
                with state.lock:
                    state.save_requests.append(copy.deepcopy(body))

                if app == "claudeCli":
                    target_runtime = str(body.get("runtime") or "native")
                    confirm = bool(body.get("confirmRuntimeSwitch"))
                    with state.lock:
                        current_runtime = state.discovery["claudeEnv"]["runtime"]
                        if target_runtime != current_runtime and not confirm:
                            self._send_json(
                                200,
                                {
                                    "ok": False,
                                    "needsConfirmation": True,
                                    "code": "confirm_runtime_switch",
                                    "warning": "切换 Claude 运行环境（Windows 本机 → WSL）可能影响现有任务，确认继续切换吗？",
                                },
                            )
                            return
                        state.discovery["claudeEnv"]["runtime"] = target_runtime
                        if target_runtime == "wsl":
                            state.discovery["claudeEnv"]["wslDistribution"] = str(body.get("wslDistribution") or "Ubuntu-24.04")
                            state.discovery["claudeEnv"]["wslUser"] = str(body.get("wslUser") or "dev")
                            state.discovery["claudeEnv"]["wslExecutable"] = target_path
                        disc = copy.deepcopy(state.discovery)
                    self._send_json(200, {"ok": True, "saved": True, "discovery": disc})
                    return

                # Validate against UNC / scripts without clobbering valid binding
                if target_path.startswith("\\\\"):
                    self._send_json(
                        200,
                        {
                            "ok": False,
                            "code": "unc_rejected",
                            "error": "拒绝保存：不支持 UNC 远程网络路径，原有有效绑定保持不变。",
                        },
                    )
                    return
                if target_path.lower().endswith((".cmd", ".bat", ".ps1", ".lnk")):
                    self._send_json(
                        200,
                        {
                            "ok": False,
                            "code": "script_rejected",
                            "error": "拒绝保存：不支持脚本或快捷方式，原有有效绑定保持不变。",
                        },
                    )
                    return

                with state.lock:
                    if app in ("codex", "antigravity"):
                        rec = state.discovery["apps"][app]
                        rec["mode"] = "manual"
                        rec["bindingStatus"] = "valid"
                        rec["bindingSaved"] = True
                        rec["pathVerified"] = True
                        rec["selectedPath"] = target_path
                        rec["boundPath"] = target_path
                        rec["resolvedPath"] = target_path
                    disc = copy.deepcopy(state.discovery)
                self._send_json(200, {"ok": True, "saved": True, "discovery": disc})
                return

            if path == "/api/desktop-workbench-mock/apps/reset-auto":
                app = str(body.get("app") or "")
                with state.lock:
                    if app in ("codex", "antigravity"):
                        rec = state.discovery["apps"][app]
                        rec["mode"] = "auto"
                        rec["bindingStatus"] = "auto"
                        rec["bindingSaved"] = False
                        rec["selectedPath"] = STORE_CODEX_PATH if app == "codex" else ANTIGRAVITY_PATH
                        rec["boundPath"] = rec["selectedPath"]
                        rec["resolvedPath"] = rec["selectedPath"]
                    disc = copy.deepcopy(state.discovery)
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "message": f"已恢复 {app} 自动发现，其余应用绑定保持不变。",
                        "discovery": disc,
                    },
                )
                return

            if path == "/api/desktop-workbench-mock/apps/launch":
                self._send_json(200, {"ok": True, "message": "已定位并唤起原软件窗口。"})
                return

            if path == "/api/desktop-workbench-mock/gateway/start":
                with state.lock:
                    state.gateway_online = True
                self._send_json(200, {"ok": True, "message": "本机网关已启动。"})
                return

            if path == "/api/desktop-workbench-mock/gateway/stop":
                with state.lock:
                    state.gateway_online = False
                self._send_json(200, {"ok": True, "message": "本机网关已停止。"})
                return

            self._send_json(200, {"ok": True, "message": "操作已完成。"})

    return Handler


def assert_no_overflow_and_visible_controls(page: Page, label: str) -> None:
    metrics = page.evaluate(
        """() => {
            const doc = document.documentElement;
            const overflowX = doc.scrollWidth - doc.clientWidth;
            const checkIds = [
                '[data-nav="overview"]',
                '[data-nav="apps"]',
                '[data-testid="manual-refresh-btn"]',
                '[data-testid="gateway-status-badge"]',
            ];
            const rects = [];
            for (const sel of checkIds) {
                const el = document.querySelector(sel);
                if (!el) {
                    rects.push({ sel, missing: true });
                    continue;
                }
                const r = el.getBoundingClientRect();
                rects.push({
                    sel,
                    missing: false,
                    w: r.width,
                    h: r.height,
                    left: r.left,
                    right: r.right,
                    top: r.top,
                    bottom: r.bottom,
                    vw: window.innerWidth,
                    vh: window.innerHeight
                });
            }
            return { overflowX, scrollWidth: doc.scrollWidth, clientWidth: doc.clientWidth, rects };
        }"""
    )
    assert metrics["overflowX"] <= 1, (
        f"[{label}] Horizontal overflow detected: scrollWidth={metrics['scrollWidth']} "
        f"clientWidth={metrics['clientWidth']}"
    )
    for item in metrics["rects"]:
        assert not item["missing"], f"[{label}] Missing primary control {item['sel']}"
        assert item["w"] >= 24 and item["h"] >= 24, f"[{label}] Control too small: {item}"
        assert item["left"] >= -1 and item["right"] <= item["vw"] + 1, (
            f"[{label}] Control clipped horizontally: {item}"
        )
        assert item["top"] >= -1 and item["bottom"] <= item["vh"] + 1, (
            f"[{label}] Control clipped vertically: {item}"
        )


def launch_chromium_browser(playwright):
    """Launch default Playwright Chromium, falling back cleanly to Edge/Chrome if revision differs."""
    last_err: Exception | None = None
    for kwargs in ({"headless": True}, {"headless": True, "channel": "msedge"}, {"headless": True, "channel": "chrome"}):
        try:
            return playwright.chromium.launch(**kwargs)
        except Exception as exc:
            last_err = exc
    raise RuntimeError(f"Unable to launch headless Chromium/Edge/Chrome browser: {last_err}")


def run_suite(screenshot_dir: Path) -> None:
    if not (DIST_CLIENT_DIR / "workbench.html").is_file():
        raise RuntimeError(
            f"Built workbench.html not found at {DIST_CLIENT_DIR / 'workbench.html'}. Run `npm run build` first."
        )

    screenshot_dir.mkdir(parents=True, exist_ok=True)
    state = WorkbenchMockState()
    server = ThreadingHTTPServer(("127.0.0.1", 0), make_handler(state))
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    base_url = f"http://127.0.0.1:{port}/workbench.html#token={state.expected_token}"

    console_errors: list[str] = []
    page_errors: list[str] = []

    try:
        with sync_playwright() as p:
            browser = launch_chromium_browser(p)
            context = browser.new_context(viewport={"width": 1280, "height": 800})
            page = context.new_page()
            page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
            page.on("pageerror", lambda err: page_errors.append(str(err)))

            # =========================================================
            # D02: 3 providers, exact counts & filters, zero fake completion
            # =========================================================
            page.goto(base_url, wait_until="domcontentloaded")
            page.wait_for_selector('[data-task-key="codex||task-a"]')

            # Verify token scrubbed from URL hash and NEVER sent in query string
            assert "#token=" not in page.url, f"Token was not scrubbed from URL hash: {page.url}"
            with state.lock:
                assert state.expected_token in state.seen_header_tokens, "Desktop token header was not sent"
                assert len(state.seen_query_tokens) == 0, f"Token leaked into query string: {state.seen_query_tokens}"

            assert page.locator('[data-testid="nav-count-overview"]').inner_text().strip() == "9"
            assert page.locator('[data-testid="nav-count-needs_me"]').inner_text().strip() == "2"
            assert page.locator('[data-testid="nav-count-running"]').inner_text().strip() == "2"
            assert page.locator('[data-testid="nav-count-completed"]').inner_text().strip() == "1"

            # Verify #257 real-API Antigravity runningCount=0 + backgroundCount=1 renders "运行 1（后台 1）", NEVER "运行 0"!
            ag_running_text = page.locator('[data-testid="provider-running-antigravity"]').inner_text()
            assert "运行 1" in ag_running_text and "后台 1" in ag_running_text, (
                f"Antigravity card must combine mutually-exclusive fg+bg counts: got {ag_running_text!r}"
            )
            assert "运行 0" not in ag_running_text

            # Verify #257 Codex notLoaded (unknown / 未知) stays "未知" while genuine idle stays "空闲"
            not_loaded_badge = page.locator('[data-task-key="codex||task-not-loaded"] .wb-status-badge').inner_text().strip()
            idle_badge = page.locator('[data-task-key="antigravity||task-idle"] .wb-status-badge').inner_text().strip()
            assert not_loaded_badge == "未知", f"Expected '未知' for notLoaded task, got {not_loaded_badge!r}"
            assert idle_badge == "空闲", f"Expected '空闲' for idle task, got {idle_badge!r}"

            # Verify #256 deduplicated waitReason: identical waitReason must appear ONLY ONCE in task-a row!
            task_a_text = page.locator('[data-task-key="codex||task-a"]').inner_text()
            assert task_a_text.count("等待审批执行 Calibre PEX 提取命令") == 1, (
                f"waitReason was duplicated in task row: {task_a_text!r}"
            )

            # Verify every visible status badge has BOTH icon SVG and Chinese text (D09)
            badges_ok = page.evaluate(
                """() => {
                    const badges = [...document.querySelectorAll('.wb-status-badge')];
                    return badges.length >= 9 && badges.every(b => b.querySelector('svg') && b.textContent.trim().length > 0);
                }"""
            )
            assert badges_ok, "Every status badge must render both an SVG icon and Chinese text label"

            # Verify combinable agent filter + search + clear
            page.locator('[data-provider-card="antigravity"]').click()
            assert page.locator(".wb-task-row").count() == 3
            page.locator('[data-testid="task-search-input"]').fill("蒙特卡洛")
            assert page.locator(".wb-task-row").count() == 1
            assert page.locator('[data-task-key="antigravity||task-bg"]').is_visible()
            page.locator('[data-testid="clear-filters-btn"]').click()
            assert page.locator(".wb-task-row").count() == 9

            # Verify completed nav strictly excludes idle / failed / stale
            page.locator('[data-nav="completed"]').click()
            assert page.locator(".wb-task-row").count() == 1
            assert page.locator('[data-task-key="claude|wsl:Ubuntu-24.04|task-done"]').is_visible()
            page.locator('[data-nav="overview"]').click()

            # Select long mixed CJK+English title task & capture Light 1280x800 screenshot
            page.locator('[data-task-key="codex||task-a"]').click()
            page.wait_for_selector('[data-testid="detail-message-item"]')
            assert LONG_MIXED_TITLE in page.locator('[data-testid="detail-title"]').inner_text()
            list_title_attr = page.locator('[data-task-key="codex||task-a"] .wb-task-title').get_attribute("title")
            assert list_title_attr == LONG_MIXED_TITLE, "List row must preserve full title in tooltip attribute"
            assert_no_overflow_and_visible_controls(page, "Light 1280x800")

            # Ensure Light theme explicitly before screenshot 1
            if page.locator(".wb-shell").get_attribute("data-theme") != "light":
                page.locator('[data-testid="theme-toggle"]').click()
            page.screenshot(path=str(screenshot_dir / "workbench-light-1280x800.png"))

            # Toggle Dark theme, verify dark surface contrast (no white flash!), & capture Dark 1280x800 screenshot
            page.locator('[data-testid="theme-toggle"]').click()
            assert page.locator(".wb-shell").get_attribute("data-theme") == "dark"
            dark_surfaces = page.evaluate(
                """() => {
                    const rowBg = getComputedStyle(document.querySelector('.wb-task-row:not(.is-selected)')).backgroundColor;
                    const cardBg = getComputedStyle(document.querySelector('.wb-provider-card')).backgroundColor;
                    const btnBg = getComputedStyle(document.querySelector('[data-testid="manual-refresh-btn"]')).backgroundColor;
                    return { rowBg, cardBg, btnBg };
                }"""
            )
            for k, val in dark_surfaces.items():
                # Must NOT be white rgb(255, 255, 255) in dark theme!
                assert val != "rgb(255, 255, 255)", f"Dark theme surface {k} stayed white: {val}"
            assert_no_overflow_and_visible_controls(page, "Dark 1280x800")
            page.screenshot(path=str(screenshot_dir / "workbench-dark-1280x800.png"))

            # Switch back to Light for remaining checks
            page.locator('[data-testid="theme-toggle"]').click()
            assert page.locator(".wb-shell").get_attribute("data-theme") == "light"
            print("[PASS] D02 + D09 Light/Dark 1280x800")

            # =========================================================
            # D03: Live SSE update preserves filter & scroll + Race-safe switch A -> B
            # =========================================================
            # Add extra items so list definitely scrolls
            with state.lock:
                for i in range(12):
                    state.snapshot["tasks"].append(
                        {
                            "identityKey": f"codex||scroll-{i}",
                            "agent": "codex",
                            "id": f"scroll-{i}",
                            "title": f"滚动保持测试会话 #{i} · AgentRelay",
                            "project": "ScrollProj",
                            "state": "unknown",
                            "stateLabel": "空闲",
                            "group": "idle",
                            "summary": "用于验证后台刷新不重置滚动位置。",
                            "updatedAt": f"2026-12-29T08:{10+i:02d}:00.000Z",
                            "hasExplicitCompletion": False,
                            "openHint": {"app": "codex", "label": "打开 Codex", "actionNote": ""},
                        }
                    )
                state.snapshot["counts"]["total"] = len(state.snapshot["tasks"])

            page.locator('[data-testid="manual-refresh-btn"]').click()
            page.wait_for_selector('[data-task-key="codex||scroll-11"]')

            # Apply filter + scroll down
            page.locator('[data-filter-agent="codex"]').click()
            page.evaluate(
                "() => { const el = document.querySelector('[data-testid=\"task-list-scroll\"]'); el.scrollTop = 180; }"
            )
            before_scroll = page.evaluate(
                "() => document.querySelector('[data-testid=\"task-list-scroll\"]').scrollTop"
            )
            assert before_scroll >= 120, f"Expected scrollable list, got scrollTop={before_scroll}"

            # Push live SSE update with new progress text
            with state.lock:
                state.snapshot["tasks"][2]["latestStep"] = "SSE_LIVE_UPDATED_PROGRESS_TEXT"
                state.snapshot["tasks"][2]["summary"] = "SSE_LIVE_UPDATED_PROGRESS_TEXT"
                state.snapshot["generatedAt"] = "2026-12-29T11:32:00.000Z"
            state.broadcast_change("turn/updated")

            page.wait_for_function(
                "() => document.body.innerText.includes('SSE_LIVE_UPDATED_PROGRESS_TEXT')",
                timeout=6000,
            )
            after_scroll = page.evaluate(
                "() => document.querySelector('[data-testid=\"task-list-scroll\"]').scrollTop"
            )
            assert abs(after_scroll - before_scroll) <= 10, (
                f"Scroll position drifted after live update: before={before_scroll}, after={after_scroll}"
            )
            assert (
                page.locator('[data-filter-agent="codex"]').get_attribute("aria-pressed") == "true"
            ), "Agent filter was lost after live update"

            # Clear filter and restore base 8 tasks for race test
            page.locator('[data-testid="clear-filters-btn"]').click()
            with state.lock:
                state.snapshot["tasks"] = [
                    t for t in state.snapshot["tasks"] if not t["id"].startswith("scroll-")
                ]
                state.snapshot["counts"]["total"] = len(state.snapshot["tasks"])
                state.task_a_delay_sec = 0.55
            page.locator('[data-testid="manual-refresh-btn"]').click()
            page.wait_for_timeout(150)

            # Attach MutationObserver to prove Task A's delayed body NEVER flashes on Task B
            page.evaluate(
                """() => {
                    window.__sawTaskABleedOnB = false;
                    const pane = document.querySelector('[data-testid="task-detail-pane"]') || document.body;
                    window.__bleedObserver = new MutationObserver(() => {
                        const cur = document.querySelector('[data-testid="task-detail-pane"]');
                        if (cur && cur.getAttribute('data-detail-key') === 'claude|wsl:Ubuntu-24.04|task-b') {
                            if (cur.innerText.includes('TASK_A_SECRET_DELAYED_BODY')) {
                                window.__sawTaskABleedOnB = true;
                            }
                        }
                    });
                    window.__bleedObserver.observe(pane, { childList: true, subtree: true, characterData: true });
                }"""
            )

            # Rapid switch: Click Task A (delayed 550ms), then immediately click Task B (fast)
            page.locator('[data-task-key="codex||task-a"]').click()
            page.wait_for_timeout(50)
            page.locator('[data-task-key="claude|wsl:Ubuntu-24.04|task-b"]').click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"detail-messages\"]')?.innerText.includes('TASK_B_FAST_BODY')",
                timeout=3000,
            )
            # Wait well past Task A's delayed arrival (550ms)
            page.wait_for_timeout(750)
            detail_text = page.locator('[data-testid="detail-messages"]').inner_text()
            assert "TASK_B_FAST_BODY" in detail_text
            assert "TASK_A_SECRET_DELAYED_BODY" not in detail_text
            bleed = page.evaluate(
                "() => { window.__bleedObserver?.disconnect(); return Boolean(window.__sawTaskABleedOnB); }"
            )
            assert not bleed, "Delayed Task A body flashed onto Task B!"
            with state.lock:
                state.task_a_delay_sec = 0.0
            print("[PASS] D03 Live SSE scroll/filter preservation + race-free A->B detail switch")

            # =========================================================
            # D04: Single provider offline / partial error isolation + recovery
            # =========================================================
            with state.lock:
                state.snapshot["partial"] = True
                state.snapshot["warnings"] = ["部分目录分页游标已截断"]
                state.snapshot["providers"][2]["status"] = "offline"
                state.snapshot["providers"][2]["statusLabel"] = "离线"
                state.snapshot["providers"][2]["partial"] = True
                state.snapshot["providers"][2]["runningCount"] = 0
                state.snapshot["providers"][2]["backgroundCount"] = 0
                state.snapshot["providers"][2]["needsMeCount"] = 0
                state.snapshot["providers"][2]["totalLoaded"] = 0
                state.snapshot["providers"][2]["error"] = "WSL 守护进程无响应"
            page.locator('[data-testid="manual-refresh-btn"]').click()
            page.wait_for_selector('[data-testid="partial-warning-banner"]')
            banner_text = page.locator('[data-testid="partial-warning-banner"]').inner_text()
            assert "Claude" in banner_text and "WSL 守护进程无响应" in banner_text
            # Verify #257 partial/offline provider with 0 active does NOT display confirmed exact "0"
            claude_running_partial = page.locator('[data-testid="provider-running-claude"]').inner_text()
            assert "待核实" in claude_running_partial and "运行 0" not in claude_running_partial, (
                f"Partial provider must not show unverified 0: got {claude_running_partial!r}"
            )
            # Codex & Antigravity still interactive!
            page.locator('[data-task-key="antigravity||task-bg"]').click()
            assert page.locator('[data-testid="task-detail-pane"]').get_attribute("data-detail-key") == "antigravity||task-bg"

            # Recover Claude
            with state.lock:
                state.snapshot["partial"] = False
                state.snapshot["warnings"] = []
                state.snapshot["providers"][2]["status"] = "ready"
                state.snapshot["providers"][2]["statusLabel"] = "在线"
                state.snapshot["providers"][2]["partial"] = False
                state.snapshot["providers"][2]["needsMeCount"] = 1
                state.snapshot["providers"][2]["totalLoaded"] = 2
                state.snapshot["providers"][2]["error"] = None
            page.locator('[data-testid="manual-refresh-btn"]').click()
            page.wait_for_function(
                "() => !document.querySelector('[data-testid=\"partial-warning-banner\"]')",
                timeout=4000,
            )
            print("[PASS] D04 Single provider offline isolation + clean recovery")

            # =========================================================
            # D08: XSS Defense (malicious <img onerror> + <script> in title & message)
            # =========================================================
            with state.lock:
                state.snapshot["tasks"].insert(
                    0,
                    {
                        "identityKey": "codex||xss-task",
                        "agent": "codex",
                        "id": "xss-task",
                        "title": f"恶意标题测试 {XSS_PAYLOAD}",
                        "project": "SecAudit",
                        "state": "running",
                        "stateLabel": "运行中",
                        "group": "running",
                        "summary": f"摘要 {XSS_PAYLOAD}",
                        "updatedAt": "2026-12-29T11:33:00.000Z",
                        "hasExplicitCompletion": False,
                        "openHint": {"app": "codex", "label": "打开 Codex", "actionNote": ""},
                    },
                )
                state.details["codex||xss-task"] = {
                    "ok": True,
                    "identityKey": "codex||xss-task",
                    "agent": "codex",
                    "id": "xss-task",
                    "title": f"恶意标题测试 {XSS_PAYLOAD}",
                    "project": "SecAudit",
                    "state": "running",
                    "stateLabel": "运行中",
                    "group": "running",
                    "updatedAt": "2026-12-29T11:33:00.000Z",
                    "fetchedAt": "2026-12-29T11:33:01.000Z",
                    "openHint": {"app": "codex", "label": "打开 Codex", "actionNote": ""},
                    "messages": [
                        {
                            "id": "xss-m-1",
                            "role": "assistant",
                            "text": f"纯文本防护校验：{XSS_PAYLOAD}",
                            "timestamp": "2026-12-29T11:33:00.000Z",
                        }
                    ],
                }
            page.locator('[data-testid="manual-refresh-btn"]').click()
            page.wait_for_selector('[data-task-key="codex||xss-task"]')
            page.locator('[data-task-key="codex||xss-task"]').click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"detail-messages\"]')?.innerText.includes('window.__xss=1')",
                timeout=4000,
            )
            xss_check = page.evaluate(
                """() => ({
                    xssGlobal: window.__xss ?? null,
                    injectedImgs: document.querySelectorAll('.wb-task-title img, .wb-detail-title img, .wb-message-body img').length,
                    injectedScripts: document.querySelectorAll('.wb-task-title script, .wb-detail-title script, .wb-message-body script').length,
                    detailTitleText: document.querySelector('[data-testid="detail-title"]')?.textContent || '',
                    bodyText: document.querySelector('.wb-message-body')?.textContent || ''
                })"""
            )
            assert xss_check["xssGlobal"] is None, f"XSS executed! window.__xss={xss_check['xssGlobal']}"
            assert xss_check["injectedImgs"] == 0, "Malicious <img> was parsed as DOM!"
            assert xss_check["injectedScripts"] == 0, "Malicious <script> was parsed as DOM!"
            assert "<img src=x" in xss_check["detailTitleText"]
            assert "<script>window.__xss=2</script>" in xss_check["bodyText"]

            # Remove XSS task and sync clean count before offline Apps & Paths screenshot
            with state.lock:
                state.snapshot["tasks"] = [t for t in state.snapshot["tasks"] if t["id"] != "xss-task"]
                state.snapshot["counts"]["total"] = len(state.snapshot["tasks"])
            page.locator('[data-testid="manual-refresh-btn"]').click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"nav-count-overview\"]')?.innerText.trim() === '9'",
                timeout=4000,
            )
            print("[PASS] D08 XSS plain-text rendering & zero script execution")

            # =========================================================
            # D05 / D06 / D07: Apps & Paths panel works EVEN WHEN GATEWAY IS OFFLINE
            # =========================================================
            with state.lock:
                state.gateway_online = False
            page.locator('[data-testid="manual-refresh-btn"]').click()
            page.wait_for_selector('[data-testid="topbar-start-gateway"]')
            assert "网关离线" in page.locator('[data-testid="gateway-status-badge"]').inner_text()

            page.locator('[data-nav="apps"]').click()
            page.wait_for_selector('[data-testid="apps-paths-panel"]')
            assert page.locator('[data-candidate-id="codex-store"]').is_visible()
            assert page.locator('[data-candidate-id="codex-cn-space"]').is_visible()
            assert CHINESE_SPACE_PATH in page.locator('[data-candidate-id="codex-cn-space"]').inner_text()

            # Verify 6 independent status pills exist on Codex card AND auto mode shows "自动选择" (NEVER misleading "绑定已保存" off-error!)
            codex_flags = page.locator('[data-app-card="codex"] [data-status-flag]').count()
            assert codex_flags == 6, f"Expected 6 independent status pills, got {codex_flags}"
            codex_binding_flag_text = page.locator('[data-app-card="codex"] [data-status-flag="bindingSaved"]').inner_text().strip()
            assert codex_binding_flag_text == "自动选择", (
                f"Auto mode must show '自动选择', not misleading '绑定已保存': got {codex_binding_flag_text!r}"
            )
            # Verify optionalCapabilities distinguishes dshDiscovered vs dshAvailable
            assert "已发现（未启用）" in page.locator('[data-testid="optional-dsh-item"]').inner_text()

            # Verify independent Claude Desktop vs Claude CLI mode pills exist
            assert page.locator('[data-testid="claude-cli-mode-pill"]').is_visible()
            assert page.locator('[data-testid="claude-desktop-mode-pill"]').is_visible()

            # Capture Apps & Paths screenshot at 1280x800
            assert_no_overflow_and_visible_controls(page, "Apps & Paths 1280x800")
            page.screenshot(path=str(screenshot_dir / "workbench-apps-paths-1280x800.png"))

            # Select Chinese+spaces candidate -> verify -> save -> reload preserves manual binding
            page.locator('[data-testid="select-candidate-codex-cn-space"]').click()
            page.locator('[data-testid="verify-btn-codex"]').click()
            page.wait_for_selector('[data-testid="verify-result-codex"]')
            assert "已通过可信校验" in page.locator('[data-testid="verify-result-codex"]').inner_text()
            page.locator('[data-testid="save-btn-codex"]').click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"binding-status-codex\"]')?.innerText.includes('已手动绑定')",
                timeout=4000,
            )
            # Re-scan MUST preserve manual selection
            page.locator('[data-testid="apps-rescan-btn"]').click()
            page.wait_for_timeout(150)
            assert "已手动绑定" in page.locator('[data-testid="binding-status-codex"]').inner_text()

            # Negative case D07: UNC path & script path rejected WITHOUT clobbering existing valid binding
            page.locator('[data-testid="path-input-codex"]').fill(r"\\evil-server\share\Codex.exe")
            page.locator('[data-testid="save-btn-codex"]').click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"feedback-codex\"]')?.innerText.includes('UNC')",
                timeout=4000,
            )
            assert "已手动绑定" in page.locator('[data-testid="binding-status-codex"]').inner_text()

            page.locator('[data-testid="path-input-codex"]').fill(r"C:\Temp\fake.cmd")
            page.locator('[data-testid="save-btn-codex"]').click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"feedback-codex\"]')?.innerText.includes('脚本')",
                timeout=4000,
            )
            assert "已手动绑定" in page.locator('[data-testid="binding-status-codex"]').inner_text()

            # Reset auto clears ONLY Codex override
            page.locator('[data-testid="reset-btn-codex"]').click()
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"binding-status-codex\"]')?.innerText.includes('自动选择')",
                timeout=4000,
            )

            # Claude runtime switch confirmation modal: cancel does NOT mutate, confirm DOES save
            page.locator('[data-testid="claude-runtime-wsl"]').click()
            page.locator('[data-testid="claude-wsl-exe-input"]').fill("/home/dev/.local/bin/claude")
            page.locator('[data-testid="save-btn-claudeCli"]').click()
            page.wait_for_selector('[data-testid="claude-switch-confirm-modal"]')
            with state.lock:
                assert state.discovery["claudeEnv"]["runtime"] == "native", "Mutated runtime before confirmation!"
            page.locator('[data-testid="claude-switch-cancel-btn"]').click()
            page.wait_for_function(
                "() => !document.querySelector('[data-testid=\"claude-switch-confirm-modal\"]')",
                timeout=3000,
            )
            with state.lock:
                assert state.discovery["claudeEnv"]["runtime"] == "native", "Cancel mutated runtime!"

            # Now confirm switch
            page.locator('[data-testid="save-btn-claudeCli"]').click()
            page.wait_for_selector('[data-testid="claude-switch-confirm-modal"]')
            page.locator('[data-testid="claude-switch-confirm-btn"]').click()
            page.wait_for_function(
                "() => !document.querySelector('[data-testid=\"claude-switch-confirm-modal\"]')",
                timeout=3000,
            )
            page.wait_for_function(
                "() => document.querySelector('[data-testid=\"feedback-claudeCli\"]')?.innerText.includes('原子保存')",
                timeout=4000,
            )
            with state.lock:
                assert state.discovery["claudeEnv"]["runtime"] == "wsl"

            # Devices & Settings check: never auto-exposes pairing codes/secrets & renders object connections + epoch ms cleanly
            with state.lock:
                state.gateway_online = True
            page.locator('[data-nav="devices"]').click()
            page.wait_for_selector('[data-testid="devices-settings-panel"]')
            page.wait_for_selector('[data-testid="gateway-logs-viewer"]')
            devices_text = page.locator('[data-testid="devices-settings-panel"]').inner_text()
            assert "Pixel 9 Pro" in devices_text
            assert "手机 1" in devices_text and "网页 1" in devices_text
            assert "配对码与访问密钥不会在此自动展示" in devices_text
            print("[PASS] D05/D06/D07 Apps & Paths offline + validation + Claude switch confirmation + Devices panel")

            # =========================================================
            # D09: Multi-viewport & DPI (1024x680, 125% 1024x640, 150% 854x534) + Keyboard Focus + Empty State
            # =========================================================
            page.locator('[data-nav="overview"]').click()
            page.locator('[data-testid="manual-refresh-btn"]').click()
            page.wait_for_selector('[data-task-key="codex||task-a"]')
            page.locator('[data-task-key="codex||task-a"]').click()

            # 1024x680 Narrow Desktop
            page.set_viewport_size({"width": 1024, "height": 680})
            page.wait_for_timeout(150)
            assert_no_overflow_and_visible_controls(page, "Narrow 1024x680")
            page.screenshot(path=str(screenshot_dir / "workbench-narrow-1024x680.png"))

            # Keyboard Tab focus ring check
            page.keyboard.press("Tab")
            page.keyboard.press("Tab")
            focus_info = page.evaluate(
                """() => {
                    const el = document.activeElement;
                    if (!el) return null;
                    const style = getComputedStyle(el);
                    return {
                        tag: el.tagName,
                        outlineStyle: style.outlineStyle,
                        outlineWidth: style.outlineWidth
                    };
                }"""
            )
            assert focus_info is not None and focus_info["tag"] in ("BUTTON", "INPUT", "SELECT", "A"), (
                f"Expected keyboard focus on interactive control, got {focus_info}"
            )
            assert focus_info["outlineStyle"] != "none" and focus_info["outlineWidth"] != "0px", (
                f"Expected visible :focus-visible outline ring, got {focus_info}"
            )

            # 125% DPI (effective 1024x640)
            ctx_125 = browser.new_context(viewport={"width": 1024, "height": 640}, device_scale_factor=1.25)
            page_125 = ctx_125.new_page()
            page_125.goto(base_url, wait_until="domcontentloaded")
            page_125.wait_for_selector('[data-task-key="codex||task-a"]')
            assert_no_overflow_and_visible_controls(page_125, "125% DPI 1024x640")
            ctx_125.close()

            # 150% DPI (effective 854x534) — slide-over detail drawer open & close
            ctx_150 = browser.new_context(viewport={"width": 854, "height": 534}, device_scale_factor=1.5)
            page_150 = ctx_150.new_page()
            page_150.goto(base_url, wait_until="domcontentloaded")
            page_150.wait_for_selector('[data-task-key="codex||task-a"]')
            assert_no_overflow_and_visible_controls(page_150, "150% DPI 854x534 list")
            page_150.locator('[data-task-key="codex||task-a"]').click()
            page_150.wait_for_selector('[data-testid="detail-close-btn"]')
            assert page_150.locator('[data-testid="task-detail-pane"]').is_visible()
            assert_no_overflow_and_visible_controls(page_150, "150% DPI 854x534 drawer open")
            page_150.locator('[data-testid="detail-close-btn"]').click()
            page_150.wait_for_function(
                "() => !document.querySelector('.wb-split-layout')?.classList.contains('has-drawer-open')",
                timeout=3000,
            )
            ctx_150.close()

            # Genuine 0-task empty state (ZERO fake placeholder tasks!)
            with state.lock:
                state.snapshot["tasks"] = []
                state.snapshot["counts"] = {"needsMe": 0, "running": 0, "completed": 0, "total": 0}
            page.set_viewport_size({"width": 1280, "height": 800})
            page.locator('[data-testid="manual-refresh-btn"]').click()
            page.wait_for_selector('[data-testid="task-empty-state"]')
            assert page.locator(".wb-task-row").count() == 0, "0-task empty state must not render fake rows!"
            print("[PASS] D09 1024x680, 125% DPI, 150% DPI drawer, keyboard focus, and 0-task empty state")

            context.close()
            browser.close()

        assert len(page_errors) == 0, f"Uncaught page errors: {page_errors}"
        # Ignore intentional 503 console resource log during offline gateway test
        unexpected_console = [e for e in console_errors if "503" not in e and "Service Unavailable" not in e]
        assert len(unexpected_console) == 0, f"Unexpected console errors: {unexpected_console}"
        print(f"[ALL PASS] AgentRelay Desktop Workbench UI Playwright E2E suite passed! Screenshots in: {screenshot_dir}")
    finally:
        server.shutdown()
        server.server_close()


def main() -> int:
    parser = argparse.ArgumentParser(description="Run AgentRelay Desktop Workbench Playwright E2E tests.")
    parser.add_argument(
        "--screenshot-dir",
        default=os.environ.get("WORKBENCH_SCREENSHOT_DIR", ""),
        help="Optional directory to save verification screenshots (defaults to an ephemeral temp directory).",
    )
    args = parser.parse_args()
    if args.screenshot_dir:
        out_dir = Path(args.screenshot_dir)
    else:
        out_dir = Path(tempfile.mkdtemp(prefix="agentrelay-workbench-shots-"))
    run_suite(out_dir)
    return 0


if __name__ == "__main__":
    sys.exit(main())
