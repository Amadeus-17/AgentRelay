"""Single, local Linux send to a verified Claude Desktop process. No general-purpose listener."""
import json
import os
import re
from pathlib import Path
import socket
import stat
import struct
import sys


def check(condition):
    if not condition:
        raise ValueError("unverified")


def verify_peer(sock, pid, uid):
    creds = sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
    check(struct.unpack("3i", creds)[:2] == (pid, uid))


def deliver(req):
    uid, home = os.getuid(), Path.home()
    marker, pid, frame = req["marker"], req["pid"], req["frame"]
    inbox = Path(marker["messagingSocketPath"])
    inner = str(marker["pid"])
    check(marker["entrypoint"] == "claude-desktop")
    if "appendTo" in req:
        check(frame["priority"] == "next" and frame["from"] == "AgentRelay" and marker["status"] == "busy")
        check(re.fullmatch(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", req["appendTo"]))
    elif frame["priority"] == "now":
        check(marker["status"] == "busy")
        check(re.fullmatch(r"AgentRelay stop [a-f0-9]{32}\. No tools\. Stop here\.", frame["message"]["content"]))
    else:
        check(frame["priority"] == "next" and marker["status"] == "idle")
    cwd = Path(marker["cwd"])
    check(cwd.is_absolute() and cwd.resolve() == cwd and cwd.is_dir() and cwd != Path("/"))
    if frame["from"] == "AgentRelay-Test":
        check(cwd.is_relative_to(home / ".config/Claude/scratch-workspaces"))
    else:
        check(frame["from"] == "AgentRelay" and req.get("project") == str(cwd))
        log = Path(req["log"])
        check(log.resolve() == log and log.name == marker["sessionId"] + ".jsonl")
        check(log.parent.parent == (home / ".claude/projects").resolve())
    check(frame["session_id"] == marker["sessionId"])
    check(frame["type"] == frame["message"]["role"] == "user")
    check(inbox.resolve() == inbox and inbox.is_relative_to(Path("/run/user") / str(uid)))
    check(inbox.name == inner + ".sock" and inbox.is_socket() and inbox.stat().st_uid == uid)
    check(inbox.parent.stat().st_uid == uid and not inbox.parent.stat().st_mode & 0o077)
    check(not inbox.stat().st_mode & 0o077)
    packet = (json.dumps(frame, ensure_ascii=False) + "\n").encode("utf-8")
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        sock.settimeout(3)
        sock.connect(str(inbox))
        verify_peer(sock, pid, uid)
        proc = Path("/proc") / str(pid)
        check(proc.stat().st_uid == uid and (proc / "exe").resolve(strict=True).is_relative_to(home / ".config/Claude/claude-code"))
        check(marker["pidDomain"].endswith(":" + os.readlink(proc / "ns/pid")))
        check(next(s.split()[-1] for s in (proc / "status").read_text().splitlines() if s.startswith("NSpid:")) == inner)
        check((proc / "stat").read_text().rsplit(")", 1)[1].split()[19] == str(marker["procStart"]))
        registration = home / ".claude/sessions" / (inner + ".json")
        check(registration.resolve() == registration and registration.stat().st_uid == uid)
        current = json.loads(registration.read_bytes())
        if not all(current.get(k) == v for k, v in marker.items()):
            sys.exit(3)  # Nothing written. The target changed during validation.
        info = os.lstat(req["log"])
        check(stat.S_ISREG(info.st_mode) and info.st_uid == uid and info.st_nlink == 1)
        if [str(i) for i in [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns]] != req["stamp"]:
            sys.exit(3)
        sock.sendall(packet)
        sock.shutdown(socket.SHUT_WR)


if __name__ == "__main__":
    try:
        deliver(json.load(sys.stdin))
    except Exception:
        sys.exit(1)  # An uncertain write is never retried.
