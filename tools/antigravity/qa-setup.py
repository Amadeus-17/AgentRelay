"""Install a temporary, project-bound DeskDuo Sidecar and Hooks on Windows."""
import argparse
from contextlib import contextmanager
import ctypes
from ctypes import wintypes
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import shutil
import signal
import sys
import tempfile
import time
import uuid


HOOK_KEY = "deskduo-antigravity-qa"
EVENTS = ("PreInvocation", "PreToolUse", "Stop")
QA_ROOT = re.compile(r"deskduo-ag-qa-[\w-]+", re.ASCII | re.IGNORECASE)
UUID = re.compile(r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", re.IGNORECASE)
SIDECAR = re.compile(r"deskduo-qa-[0-9a-f]{32}")
INVALID_CMD_PATH = re.compile(r"[%!^&|<>\"()$`\r\n]")


def encode(doc):
    return (json.dumps(doc, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def load_doc(raw):
    data = json.loads(raw.decode("utf-8-sig")) if raw else {}
    if not isinstance(data, dict):
        raise ValueError("JSON configuration must be an object")
    return data


def atomic(pathname, blob):
    fd, tmpname = tempfile.mkstemp(prefix=".deskduo-", dir=pathname.parent)
    try:
        with os.fdopen(fd, "wb") as out:
            out.write(blob)
        os.replace(tmpname, pathname)
    finally:
        Path(tmpname).unlink(missing_ok=True)


def checked_paths(workspace, state, temp):
    temp = temp.resolve(strict=True)
    workspace = workspace.resolve(strict=True)
    state = state.resolve()
    relative = workspace.relative_to(temp)
    outside = state.relative_to(temp)
    if not workspace.is_dir() or len(relative.parts) < 2 or len(outside.parts) < 2:
        raise ValueError("Choose a dedicated QA project under the Windows temporary directory")
    if not QA_ROOT.fullmatch(relative.parts[0]) or relative.parts[0].lower() != outside.parts[0].lower():
        raise ValueError("Place both directories under the same deskduo-ag-qa-* temporary root")
    if state == workspace or state in workspace.parents or workspace in state.parents:
        raise ValueError("Keep the operation state outside the project")
    return workspace, state


@contextmanager
def config_lock(config):
    """Edit the host config under a Windows share-denying handle."""
    if os.name != "nt":
        # Allows verification in an isolated non-Windows test fixture.
        import fcntl
        with config.open("r+b") as stream:
            fcntl.flock(stream.fileno(), fcntl.LOCK_EX)
            yield stream
        return
    import msvcrt
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    create = kernel.CreateFileW
    create.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                       wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    create.restype = wintypes.HANDLE
    deadline = time.monotonic() + 5
    while True:
        handle = create(str(config), 0xC0000000, 0, None, 3, 0x80, None)
        if handle != ctypes.c_void_p(-1).value:
            break
        code = ctypes.get_last_error()
        if code not in (32, 33) or time.monotonic() >= deadline:
            raise ctypes.WinError(code)
        time.sleep(0.04)
    try:
        fd = msvcrt.open_osfhandle(handle, os.O_RDWR | os.O_BINARY)
    except BaseException:
        kernel.CloseHandle(wintypes.HANDLE(handle))
        raise
    with os.fdopen(fd, "r+b") as stream:
        yield stream


def save_locked(stream, blob, original):
    def save(data):
        stream.seek(0)
        stream.write(data)
        stream.truncate()
        stream.flush()
        os.fsync(stream.fileno())
    try:
        save(blob)
    except BaseException:
        save(original)
        raise


def register_sidecar(host, name, project, original_bytes):
    with config_lock(host) as stream:
        previous = stream.read()
        config = load_doc(previous)
        sidecars = config.setdefault("sidecars", {})
        if not isinstance(sidecars, dict) or name in sidecars:
            raise ValueError("Unexpected host Sidecar configuration")
        sidecars[name] = {"enabled": True, "projectId": project}
        original_bytes["host"] = previous
        save_locked(stream, encode(config), previous)


def remove_sidecar(host, name, original=None):
    with config_lock(host) as stream:
        previous = stream.read()
        config = load_doc(previous)
        sidecars = config.get("sidecars", {})
        if not isinstance(sidecars, dict):
            raise ValueError("Unexpected host Sidecar configuration")
        removed = sidecars.pop(name, None) is not None
        baseline = load_doc(original) if original is not None else None
        if baseline is not None and not sidecars and "sidecars" not in baseline:
            config.pop("sidecars", None)
        if baseline is not None and config == baseline:
            if previous != original:
                save_locked(stream, original, previous)
        elif removed:
            save_locked(stream, encode(config), previous)


def hook_config(node, runner, config):
    for arg in (str(node), str(runner), str(config)):
        if INVALID_CMD_PATH.search(arg):
            raise ValueError("Unsupported character in a Hook program path")
    commands = {}
    for event in EVENTS:
        handler = {"type": "command", "timeout": 10, "command":
                   f'cmd.exe /d /v:off /c call "{node}" "{runner}" hook "{config}" {event}'}
        commands[event] = [{"matcher": "*", "hooks": [handler]}] if event == "PreToolUse" else [handler]
    return commands


def ensure_dirs(state):
    state.mkdir(parents=False, exist_ok=True)
    for name in ("requests", "receipts", "claims"):
        child = state / name
        child.mkdir(exist_ok=True)
        if child.is_symlink() or child.resolve() != child:
            raise ValueError("Unexpected link in the QA state directory")


def setup(host, workspace, state, project, title, node, seconds, originals):
    if not host.is_file() or not UUID.fullmatch(project):
        raise ValueError("Expected the desktop App config and a dedicated QA project UUID")
    ensure_dirs(state)
    config = state / "config.json"
    current = {"project": {"id": project.lower(), "name": title, "workspace": str(workspace)}}
    if config.exists() and load_doc(config.read_bytes()).get("project") != current["project"]:
        raise ValueError("The state directory belongs to another test project")
    if not config.exists():
        atomic(config, encode(current))
    registration = state / "registration.json"
    if registration.exists():
        raise ValueError("Uninstall the previous test bridge before registering another")
    name = "deskduo-qa-" + uuid.uuid4().hex
    runner = Path(__file__).with_name("bridge.mjs").resolve(strict=True)
    hooks = workspace / ".agents" / "hooks.json"
    installed = hook_config(node, runner, config)
    manifest = host.parent / "sidecars" / name / "sidecar.json"
    ownership = {"name": name, "hooks": installed, "hadHooks": hooks.exists(), "manifest": {
        "display_name": "DeskDuo temporary QA bridge", "command": str(node),
        "args": [str(runner), "sidecar", str(config)], "restart_policy": "never",
    }}
    with registration.open("xb") as stream:
        stream.write(encode(ownership))
    try:
        hooks.parent.mkdir(exist_ok=True)
        if hooks.parent.is_symlink() or hooks.parent.resolve() != hooks.parent or hooks.is_symlink():
            raise ValueError("Unexpected link in the project Hooks path")
        previous = hooks.read_bytes() if hooks.exists() else None
        doc = load_doc(previous)
        if HOOK_KEY in doc:
            raise ValueError("This test project already has a DeskDuo Hook")
        doc[HOOK_KEY] = installed
        originals["hooks"] = previous
        atomic(hooks, encode(doc))
        manifest.parent.mkdir(parents=True)
        with manifest.open("xb") as stream:
            stream.write(encode(ownership["manifest"]))
        expiry = (datetime.now(timezone.utc) + timedelta(seconds=seconds)).isoformat()
        atomic(state / "permit.json", encode({"projectId": project.lower(), "expiresAt": expiry}))
        register_sidecar(host, name, project.lower(), originals)
    except BaseException:
        uninstall(host, workspace, state, originals, setup_failed=True)
        raise
    return config


def uninstall(host, workspace, state, originals=None, setup_failed=False):
    registration = state / "registration.json"
    if not registration.exists():
        return False
    owner = load_doc(registration.read_bytes())
    name = owner["name"]
    if not SIDECAR.fullmatch(name):
        raise ValueError("Invalid temporary Sidecar registration")
    (state / "permit.json").unlink(missing_ok=True)
    (state / "heartbeat.json").unlink(missing_ok=True)
    prior = originals or {}
    # Preserve any concurrent edits in the desktop App.
    if not setup_failed or "host" in prior:
        remove_sidecar(host, name, prior.get("host"))
    manifest = host.parent / "sidecars" / name / "sidecar.json"
    if manifest.is_file():
        if load_doc(manifest.read_bytes()) != owner["manifest"]:
            raise ValueError("Temporary Sidecar manifest changed")
        manifest.unlink()
    hooks = workspace / ".agents" / "hooks.json"
    if hooks.is_file() and not hooks.is_symlink() and hooks.parent.resolve() == hooks.parent:
        doc = load_doc(hooks.read_bytes())
        if doc.get(HOOK_KEY) == owner["hooks"] and (not setup_failed or "hooks" in prior):
            del doc[HOOK_KEY]
            if "hooks" in prior and prior["hooks"] is not None and doc == load_doc(prior["hooks"]):
                atomic(hooks, prior["hooks"])
            elif not doc and not owner["hadHooks"]:
                hooks.unlink()
            else:
                atomic(hooks, encode(doc))
    if manifest.parent.is_dir() and not any(manifest.parent.iterdir()):
        # The Sidecar may briefly retain its current directory after the lease is revoked.
        for attempt in range(21):
            try:
                manifest.parent.rmdir()
                break
            except FileNotFoundError:
                break
            except PermissionError as error:
                if getattr(error, "winerror", None) not in (32, 33) or attempt == 20:
                    raise
                time.sleep(0.1)
    registration.unlink()
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="mode", required=True)
    install = commands.add_parser("install", help="register for a finite QA lease; Ctrl+C restores config")
    install.add_argument("--project-id", required=True)
    install.add_argument("--project-name", required=True)
    install.add_argument("--workspace", required=True, type=Path)
    install.add_argument("--state-dir", required=True, type=Path)
    install.add_argument("--seconds", type=int, default=1800)
    stop = commands.add_parser("uninstall", help="remove an interrupted temporary setup")
    stop.add_argument("--config", required=True, type=Path)
    args = parser.parse_args()
    if os.name != "nt":
        parser.error("Windows is required")
    host = Path.home() / ".gemini" / "config" / "config.json"
    temp = Path(tempfile.gettempdir())
    if args.mode == "uninstall":
        config = args.config.resolve(strict=True)
        doc = load_doc(config.read_bytes())
        workspace, state = checked_paths(Path(doc["project"]["workspace"]), config.parent, temp)
        print(json.dumps({"removed": uninstall(host, workspace, state)}))
        return
    if not 5 <= args.seconds <= 14400 or not args.project_name.strip():
        parser.error("Provide a project name and a lease of 5–14400 seconds")
    workspace, state = checked_paths(args.workspace, args.state_dir, temp)
    node = shutil.which("node.exe")
    if not node:
        parser.error("node.exe is required")
    # Keep potentially sensitive host values only in memory so they are restored
    # verbatim if the rest of the configuration stayed the same.
    originals = {}
    signal.signal(signal.SIGTERM, lambda *_: signal.raise_signal(signal.SIGINT))
    config = setup(host, workspace, state, args.project_id, args.project_name.strip(), node, args.seconds, originals)
    try:
        print(json.dumps({"config": str(config), "leaseSeconds": args.seconds}), flush=True)
        deadline = time.monotonic() + args.seconds
        while time.monotonic() < deadline and (state / "permit.json").exists():
            time.sleep(min(1, max(0, deadline - time.monotonic())))
    except KeyboardInterrupt:
        pass
    finally:
        uninstall(host, workspace, state, originals)
        print(json.dumps({"removed": True}), flush=True)


if __name__ == "__main__":
    try:
        main()
    except (KeyError, OSError, ValueError) as error:
        # Error text can contain paths but never echoes the Antigravity config.
        sys.exit(str(error))

