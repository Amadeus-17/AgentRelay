"""One-shot Windows Antigravity QA sidecar. Run with --help for arguments."""
import argparse
import ctypes
from ctypes import wintypes
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import time
import uuid


READY = "Reply with DESKDUO_QA_READY only"
PROMPTS = (
    "Reply with DESKDUO_QA_ACK only",
    "Wait 45 seconds using a local sleep tool then reply with only the Chinese word for apple",
    "Change the fruit to orange and reply with only the two Chinese characters for orange",
    "Use a file reading tool to read the README file in this test project then reply only with the Chinese word for apple",
)
STATUSES = {
    "help_ok", "help_usage_nonzero", "help_nonzero", "cli_accepted", "cli_failed",
    "expired", "agentapi_missing", "agentapi_unavailable", "agentapi_timeout",
    "invalid_qa_job", "target_or_operation_mismatch", "claim_failed", "already_attempted",
    "probe_failed", "invalid_arguments",
}
UUID_PATTERN = r"(?i)[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
RUNNER_SOURCE = """import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { runSmoke } from HELPER_URI;

const localFile = name => new URL(name, import.meta.url);
const deadline = Number(process.argv[2]);
const allowed = () => Date.now() < deadline && existsSync(localFile('permit'));
try {
  writeFileSync(localFile('host-started'), '', { flag: 'wx' });
} catch (error) {
  if (error.code === 'EEXIST') process.exit(0);
  throw error;
}
let status = 'expired';
try {
  if (allowed()) status = runSmoke(process.argv.slice(3), undefined, undefined, allowed);
} catch {
  status = 'probe_failed';
}
writeFileSync(localFile('receipt.tmp'), JSON.stringify({ status }));
renameSync(localFile('receipt.tmp'), localFile('receipt.json'));
"""


def parse_args(argv=None):
    class Parser(argparse.ArgumentParser):
        def error(self, message):
            self.exit(2, '{"status":"invalid_arguments","cleanup":"not_registered"}\n')

    parser = Parser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    for action in ("help", "new", "send"):
        sub = commands.add_parser(action)
        sub.add_argument("--timeout", type=int, default=40, metavar="SECONDS")
        if action != "help":
            sub.add_argument("--project-id", required=True, help="authorized QA project UUID")
            sub.add_argument("--operation-id", required=True, help="stable ID; reuse it on retries")
        if action == "send":
            sub.add_argument("--conversation-id", required=True, help="authorized native QA conversation UUID")
            sub.add_argument("--prompt", required=True, choices=PROMPTS, metavar="FIXED_QA_PROMPT")
    args = parser.parse_args(argv)
    if args.timeout <= 0 or args.timeout > 3600:
        parser.error("timeout must be 1 to 3600 seconds")
    if args.action != "help":
        ids = [args.project_id] + ([args.conversation_id] if args.action == "send" else [])
        if not all(re.fullmatch(UUID_PATTERN, value) for value in ids):
            parser.error("use canonical UUIDs for the authorized targets")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,127}", args.operation_id):
            parser.error("invalid operation ID")
    return args


def open_config(path, max_wait=4):
    """Deny competing reads, writes and replacement for the short edit on Windows."""
    import msvcrt
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    create = kernel.CreateFileW
    create.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                       wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    create.restype = wintypes.HANDLE
    until = time.monotonic() + max_wait
    while True:
        handle = create(str(path), 0xC0000000, 0, None, 3, 0x80, None)
        if handle != ctypes.c_void_p(-1).value:
            try:
                fd = msvcrt.open_osfhandle(handle, os.O_RDWR | os.O_BINARY)
            except BaseException:
                kernel.CloseHandle(wintypes.HANDLE(handle))
                raise
            return os.fdopen(fd, "r+b")
        code = ctypes.get_last_error()
        if code not in (32, 33) or time.monotonic() >= until:
            raise ctypes.WinError(code)
        time.sleep(0.04)


def encode(doc):
    return (json.dumps(doc, ensure_ascii=False, indent=2) + "\n").encode("utf-8")


def edit_config(config, name, entry=None, original=None, registration=None):
    """Return the bytes before and after this edit, both read under the same lock."""
    with open_config(config) as stream:
        before = stream.read()
        doc = json.loads(before.decode("utf-8-sig"))
        if not isinstance(doc, dict) or not isinstance(doc.get("sidecars", {}), dict):
            raise ValueError("config layout")
        if entry is not None:
            sidecars = doc.setdefault("sidecars", {})
            if name in sidecars:
                raise FileExistsError()
            registration["original"] = before
            sidecars[name] = entry
            after = encode(doc)
        else:
            baseline = json.loads(original.decode("utf-8-sig"))
            sidecars = doc.get("sidecars", {})
            removed = name in sidecars
            sidecars.pop(name, None)
            if not sidecars and "sidecars" not in baseline:
                doc.pop("sidecars", None)
            after = original if doc == baseline else (encode(doc) if removed else before)
        if before != after:
            def replace_bytes(data):
                stream.seek(0)
                stream.write(data)
                stream.truncate()
                stream.flush()
                os.fsync(stream.fileno())
            try:
                replace_bytes(after)
            except BaseException:
                replace_bytes(before)
                raise
        return before, after


def wait_receipt(directory, until):
    while True:
        try:
            status = json.loads((directory / "receipt.json").read_bytes())["status"]
            return status if status in STATUSES else "probe_failed"
        except FileNotFoundError:
            remaining = until - time.monotonic()
            if remaining <= 0:
                return "host_timeout"
            time.sleep(min(0.15, remaining))


def run(args, config, temp_root, node, wait=wait_receipt):
    name = "deskduo-qa-" + uuid.uuid4().hex
    if args.action == "help":
        suffix = uuid.uuid4().hex
    else:
        # A retained temp directory fences retries, including unknown outcomes.
        key = args.project_id.lower() + "/" + args.operation_id
        suffix = hashlib.sha256(key.encode("ascii")).hexdigest()
    directory = temp_root / ("deskduo-ag-qa-" + suffix)
    try:
        directory.mkdir()
    except FileExistsError:
        return {"status": "already_attempted", "cleanup": "not_registered"}
    except OSError:
        return {"status": "qa_directory_unavailable", "cleanup": "not_registered"}
    manifest_dir = config.parent / "sidecars" / name
    manifest = manifest_dir / "sidecar.json"
    permit = directory / "permit"
    helper = Path(__file__).with_name("antigravity-sidecar-smoke.mjs").resolve()
    result = {"status": "setup_failed", "cleanup": "not_registered"}
    own_manifest_dir = False
    registration = {}
    try:
        if not helper.is_file() or not node:
            return result
        entry = {"enabled": True}
        arguments = [args.action]
        if args.action != "help":
            entry["projectId"] = args.project_id
            target = args.conversation_id if args.action == "send" else args.project_id
            job = {"operationId": args.operation_id, "prompt": args.prompt if args.action == "send" else READY}
            job["conversationId" if args.action == "send" else "projectId"] = target
            (directory / "job.json").write_bytes(encode(job))
            arguments += [str(directory), target, args.operation_id]
        permit.touch(exist_ok=False)
        runner = directory / "run.mjs"
        runner.write_text(RUNNER_SOURCE.replace("HELPER_URI", json.dumps(helper.as_uri())), encoding="utf-8")
        deadline = time.monotonic() + args.timeout
        deadline_ms = str(int((time.time() + args.timeout) * 1000))
        manifest_dir.parent.mkdir(exist_ok=True)
        manifest_dir.mkdir()
        own_manifest_dir = True
        manifest.write_bytes(encode({
            "display_name": "DeskDuo temporary QA", "command": str(node),
            "args": [str(runner), deadline_ms, *arguments], "restart_policy": "never",
        }))
        edit_config(config, name, entry=entry, registration=registration)
        result["status"] = wait(directory, deadline)
    except KeyboardInterrupt:
        result["status"] = "interrupted"
    except (ValueError, OSError, KeyError, TypeError):
        result["status"] = "host_io_error"
    finally:
        failures = []
        try:
            permit.unlink(missing_ok=True)
        except OSError:
            failures.append("permit")
        if own_manifest_dir:
            try:
                manifest.unlink(missing_ok=True)
                manifest_dir.rmdir()
            except OSError:
                failures.append("manifest")
        if "original" in registration:
            try:
                original = registration["original"]
                _, after = edit_config(config, name, original=original)
                result["cleanup"] = "original_bytes" if after == original else "merged"
            except (OSError, ValueError, TypeError):
                failures.append("config")
        if failures:
            result["cleanup"] = "failed_" + "_".join(failures)
            result["sidecar"] = name
    return result


if __name__ == "__main__":
    args = parse_args()
    if os.name == "nt":
        report = run(args, Path.home() / ".gemini/config/config.json",
                     Path(tempfile.gettempdir()), shutil.which("node.exe"))
    else:
        report = {"status": "windows_required", "cleanup": "not_registered"}
    print(json.dumps(report))
    sys.exit(0 if report["status"] in ("help_ok", "cli_accepted")
             and report["cleanup"] in ("original_bytes", "merged") else 1)
