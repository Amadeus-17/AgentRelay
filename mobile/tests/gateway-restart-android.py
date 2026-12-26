"""Test the restart banner over an authenticated socket in the disposable Android AVD."""

import argparse
import importlib.util
import json
from pathlib import Path
import re
import subprocess
from threading import Thread
import time

from aiohttp import web


def import_provider_fixture():
    name = "multi_provider_android"
    location = Path(__file__).with_name("multi-provider-android.py")
    spec = importlib.util.spec_from_file_location(name, location)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


provider = import_provider_fixture()


class RestartFixture(provider.Fixture):
    def __init__(self, creation_scope=False):
        super().__init__(global_scope=True, creation_scope=creation_scope)
        self.indexing = False
        self.batch = 1
        self.online = True
        self.pairs = 0
        self.handshakes = 0

    async def route(self, request):
        if request.path == "/api/app/pair":
            self.pairs += 1
        if not self.online:
            raise web.HTTPServiceUnavailable()
        if request.path != "/ws":
            return await super().route(request)
        if request.cookies.get("codex_remote_session") != provider.COOKIE:
            raise web.HTTPUnauthorized()
        socket = web.WebSocketResponse()
        await socket.prepare(request)
        self.sockets.add(socket)
        try:
            async for frame in socket:
                payload = frame.json()
                if payload["type"] == "sync.resume":
                    self.handshakes += 1
                    await socket.send_json({
                        "type": "sync.ready", "epoch": self.epoch, "sequence": self.sequence, "resumed": False,
                    })
                elif payload["type"] == "rpc":
                    await socket.send_json({"type": "rpc.result", "id": payload["id"], "result": {}})
        finally:
            self.sockets.discard(socket)
        return socket

    async def announce(self):
        self.sequence += 1
        frame = {
            "type": "bridge.status",
            "status": "restarting",
            "message": "网关即将重启几秒",
            "epoch": self.epoch,
            "sequence": self.sequence,
        }
        for socket in list(self.sockets):
            await socket.send_json(frame)

    async def disconnect(self):
        self.online = False
        for socket in list(self.sockets):
            await socket.close(code=1012)

    async def reopen(self):
        self.epoch = "second-synthetic-provider-epoch"
        self.sequence = 0
        self.online = True


def version_property(info, key):
    return re.search(rf"\b{key}=([^\r\n]+)", info).group(1).strip()


def capture(emulator, directory, name):
    if directory is not None:
        directory.mkdir(parents=True, exist_ok=True)
        path = directory / name
        data = subprocess.check_output([*emulator.command, 'exec-out', 'screencap', '-p'], timeout=8)
        assert data.startswith(b'\x89PNG\r\n\x1a\n')
        path.write_bytes(data)


def test(emulator, fixture, old_apk, apk, old_version, version, comparison_dir):
    assert emulator.adb("shell", "getprop", "ro.build.version.sdk") == "36"
    assert emulator.adb("shell", "getconf", "PAGE_SIZE") == "16384"
    installed = emulator.adb("shell", "pm", "list", "packages", provider.APP)
    if f"package:{provider.APP}" in installed.splitlines():
        # This fixture checks the AVD's exact name before it can enter this test.
        assert "Success" in emulator.adb("uninstall", provider.APP)
    assert "Success" in emulator.adb("install", "--no-streaming", str(old_apk), timeout=60)
    emulator.adb("shell", "wm", "dismiss-keyguard")
    emulator.adb("shell", "am", "start", "-W", "-n", provider.APP + "/.MainActivity")
    emulator.tap(emulator.find("粘贴配对信息", exact=False))
    offer = {
        "v": 1, "name": "Synthetic restart gateway",
        "urls": [f"http://{provider.ADDRESS}:{fixture.port}"], "code": provider.CODE,
    }
    emulator.enter(json.dumps(offer, separators=(",", ":")))
    emulator.tap(emulator.find("配对"))
    emulator.find("AgentRelay 工作台")
    emulator.wait(lambda: fixture.handshakes >= 1)
    assert fixture.pairs == 1
    old_info = emulator.adb("shell", "dumpsys", "package", provider.APP)
    assert version_property(old_info, "versionName") == old_version
    print(f"PASS existing {old_version} pairing over authenticated WebSocket.", flush=True)

    deadline = time.monotonic() + 60
    while not apk.is_file() and time.monotonic() < deadline:
        time.sleep(1)
    assert apk.is_file(), "The signed candidate APK is unavailable."
    assert "Success" in emulator.adb("install", "--no-streaming", "-r", str(apk), timeout=60)
    emulator.adb("shell", "am", "start", "-W", "-n", provider.APP + "/.MainActivity")
    new_info = emulator.adb("shell", "dumpsys", "package", provider.APP)
    assert version_property(new_info, "versionName") == version
    assert version_property(old_info, "firstInstallTime") == version_property(new_info, "firstInstallTime")
    emulator.find("AgentRelay 工作台")
    if fixture.creation_scope:
        target = f'agentrelay://conversation/antigravity/{provider.ID}'
        emulator.adb('shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW', '-d', target, '-p', provider.APP)
        emulator.find('会话 ID ' + provider.ID, exact=False)
    else:
        emulator.tap(emulator.find("全部对话"))
        emulator.tap(emulator.find("Antigravity"))
        emulator.tap(emulator.find("Antigravity synthetic", exact=False, last=True))
    emulator.find("Antigravity own history")
    print(f"PASS {version} upgrade retained pairing and original Antigravity history.", flush=True)

    draft = "Synthetic draft through restart"
    emulator.enter(draft)
    emulator.find("发送")
    assert fixture.sockets
    fixture.background(fixture.announce())
    emulator.find("网关即将重启", exact=False)
    assert fixture.online, "The banner should show before any actual disconnect."
    emulator.find(draft)
    capture(emulator, comparison_dir, '06-android-restart-notice.png')
    print("PASS authenticated restart notice shown before the gateway disconnect.", flush=True)

    fixture.background(fixture.disconnect())
    emulator.find("网关正在重启", exact=False)
    emulator.wait(lambda: any(emulator.label(node) == draft for node in emulator.nodes()))
    print("PASS the notice and unchanged draft survive the dropped transport.", flush=True)
    handshakes = fixture.handshakes
    fixture.background(fixture.reopen())
    emulator.wait(lambda: fixture.handshakes > handshakes, seconds=26)
    emulator.wait(lambda: not any("网关即将重启" in emulator.label(n) or "网关正在重启" in emulator.label(n)
                                  for n in emulator.nodes()))
    emulator.find("Antigravity own history")
    emulator.find(draft)
    emulator.find("发送")
    assert fixture.pairs == 1 and fixture.posts == []
    print("PASS renewed socket cleared the banner, with the history and draft intact and zero sends.", flush=True)


def test_creation(emulator, fixture, comparison_dir):
    emulator.tap(emulator.find('新对话'))
    emulator.find('新对话')
    emulator.wait(lambda: fixture.project_reads >= 1)
    assert not fixture.creations
    emulator.tap(emulator.find('选择项目'))
    emulator.tap(emulator.find(provider.EMPTY_PROJECT['name'], exact=False, last=True))
    first = 'First synthetic creation message'
    emulator.enter(first)
    emulator.find(first)
    assert not fixture.creations
    capture(emulator, comparison_dir, '07-android-new-conversation.png')

    emulator.tap(emulator.find('发送'))
    emulator.wait(lambda: len(fixture.creations) == 1)
    assert fixture.creations[0]['text'] == first
    emulator.find(first)
    assert not fixture.created_reads
    fixture.background(fixture.creation_receipt('accepted'))
    emulator.find(first)
    assert not fixture.created_reads
    fixture.background(fixture.creation_receipt('applied'))
    emulator.find('Created synthetic AG chat', exact=False)
    emulator.find(first)
    assert fixture.created_reads >= 1
    assert len(fixture.creations) == 1 and not fixture.posts
    capture(emulator, comparison_dir, '08-android-created-conversation.png')
    print('PASS signed Android APK: read projects, no create before send, one authenticated creation POST, and applied receipt opened the exact new conversation.', flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--adb", type=Path, required=True)
    parser.add_argument("--adb-port", type=int, default=5078)
    parser.add_argument("--emulator", default="emulator-5588")
    parser.add_argument("--old-apk", type=Path, required=True)
    parser.add_argument("--apk", type=Path, required=True)
    parser.add_argument('--old-version', default='0.6.2')
    parser.add_argument('--version', default='0.6.3')
    parser.add_argument('--test-creation', action='store_true')
    parser.add_argument('--comparison-dir', type=Path)
    args = parser.parse_args()
    emulator = provider.Emulator(args.adb, args.adb_port, args.emulator)
    fixture = RestartFixture(creation_scope=args.test_creation)
    server = Thread(target=fixture.serve, daemon=True)
    server.start()
    assert fixture.started.wait(8)
    route = emulator.route(fixture.port)
    try:
        test(emulator, fixture, args.old_apk.resolve(), args.apk.resolve(), args.old_version, args.version, args.comparison_dir)
        if args.test_creation:
            test_creation(emulator, fixture, args.comparison_dir)
    finally:
        route[3] = "-D"
        try:
            emulator.adb("shell", *route)
            emulator.adb("reverse", "--remove", f"tcp:{fixture.port}")
        finally:
            fixture.loop.call_soon_threadsafe(fixture.loop.stop)
            server.join(timeout=5)


if __name__ == "__main__":
    main()
