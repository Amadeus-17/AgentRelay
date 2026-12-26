"""Claude Code project hooks for one explicitly connected Desktop session.

No service or polling outside an active permission prompt. Other requests,
expired bindings, missing replies and corrupt files defer to Claude Desktop.
"""
import hashlib
import json
import os
from pathlib import Path
import re
import sys
import time
import uuid


def load(file, limit=16384):
    info = file.lstat()
    if file.resolve() != file or not file.is_file() or info.st_uid != os.getuid() or info.st_size > limit:
        raise ValueError("unexpected control file")
    return json.loads(file.read_bytes())


def publish(file, data):
    tmp = file.with_name(str(uuid.uuid4()) + ".tmp")
    try:
        with tmp.open("x") as out:
            json.dump(data, out)
        os.link(tmp, file)  # Single winner, never replace a decision.
    finally:
        tmp.unlink(missing_ok=True)


def bound(folder, target):
    if time.time() - (folder / "active").stat().st_mtime > 15:
        return False
    record = load(Path.home() / ".claude/sessions" / (str(target["pid"]) + ".json"))
    return all(record.get(k) == v for k, v in target.items())


def image_matches(item, target, plan):
    if item.get("tool_name") != "Read" or plan["expires"] <= time.time() * 1000:
        return False
    name = plan["name"]
    if not re.fullmatch(r"relay-[a-f0-9]{32}\.png", name):
        return False
    cwd = Path(target["cwd"])
    path = cwd / item["tool_input"]["file_path"]
    if path != cwd / name or path.resolve() != path:
        return False
    info = path.stat()
    return (path.is_file() and info.st_uid == os.getuid() and info.st_nlink == 1 and
            info.st_size <= 1100000 and hashlib.sha256(path.read_bytes()).hexdigest() == plan["sha"])



def project_cwd(value, target):
    if not isinstance(value, str):
        return False
    cwd = Path(value)
    return cwd.is_absolute() and cwd.is_relative_to(target["cwd"]) and cwd.resolve() == cwd


def valid_questions(args):
    questions = args.get("questions")
    if "answers" in args or not isinstance(questions, list) or not 1 <= len(questions) <= 4:
        return False
    seen = set()
    for q in questions:
        text = q.get("question")
        options = q.get("options")
        if (not isinstance(text, str) or not text.strip() or len(text) > 1024 or "\0" in text or text in seen or
                text in ("__proto__", "constructor", "prototype") or not isinstance(q.get("header", ""), str) or
                not isinstance(q.get("multiSelect", False), bool) or not isinstance(options, list) or not options):
            return False
        seen.add(text)
        labels = set()
        for option in options:
            label = option.get("label")
            if (not isinstance(label, str) or not label.strip() or label in labels or len(label) > 4000 or
                    "\0" in label or not isinstance(option.get("description", ""), str)
                    or not isinstance(option.get("preview", ""), str)):
                return False
            labels.add(label)
    return True


def tool_turn(folder, item, target):
    """Bind one unresolved native tool call to its own authenticated turn."""
    args = item.get("tool_input")
    question = item.get("tool_name") == "AskUserQuestion"
    if not isinstance(args, dict):
        return None
    if question:
        if not item.get("tool_use_id") or not valid_questions(args) or len(json.dumps(args).encode()) > 65536:
            return None
    elif not isinstance(args.get("command"), str) or not args["command"].strip():
        return None
    elif len(json.dumps(args, ensure_ascii=False).encode()) > 12000:
        return None  # Never put an incomplete command on a phone approval card.
    filename = load(folder / "source.json")["file"]
    path = Path(filename)
    if (item.get("transcript_path") != filename or path.resolve() != path or
            path.name != target["sessionId"] + ".jsonl" or not path.is_file() or path.stat().st_nlink != 1):
        return None
    with path.open("rb") as log:
        log.seek(max(0, os.fstat(log.fileno()).st_size - 4 * 1024 * 1024))
        if log.tell():
            log.readline()
        records = [json.loads(line) for line in log if line.endswith(b"\n")]
    tool_id = None
    completed = set()
    for row in reversed(records):
        if (row.get("sessionId") != target["sessionId"] or row.get("isSidechain") or row.get("agent_id")
                or row.get("teamName") or row.get("parent_tool_use_id")):
            continue
        content = row.get("message", {}).get("content")
        if row.get("type") == "user" and isinstance(content, list):
            completed.update(b.get("tool_use_id") for b in content
                             if isinstance(b, dict) and b.get("type") == "tool_result")
            if question and item["tool_use_id"] in completed:
                return None
        if row.get("type") == "assistant" and isinstance(content, list):
            for block in content:
                if block.get("type") != "tool_use" or block.get("name") != item["tool_name"]:
                    continue
                if not block.get("id") or block["id"] in completed:
                    continue
                if question:
                    if block.get("id") != item["tool_use_id"] or block.get("input") != args:
                        continue
                elif block.get("input", {}).get("command") != args["command"]:
                    continue
                if tool_id:
                    return None
                tool_id = block.get("id")
        if row.get("type") != "user" or row.get("isCompactSummary") or row.get("isVisibleInTranscriptOnly"):
            continue
        origin = row.get("origin") or {}
        if not (origin.get("kind") in ("peer", "human") or row.get("turnOrigin") in ("peer", "human")):
            continue
        if not tool_id or row.get("entrypoint") != "claude-desktop" or not project_cwd(row.get("cwd"), target):
            return None
        if origin.get("kind") == "human" and row.get("turnOrigin") == "human" and not row.get("isMeta"):
            return row["uuid"], tool_id
        if origin.get("kind") == "peer" and origin.get("from") in ("AgentRelay", "AgentRelay-Test"):
            return origin["msg_id"], tool_id
        return None
    return None


def route(folder, item, target, event):
    if item.get("tool_name") in ("Bash", "AskUserQuestion"):
        if item.get("tool_name") == "Bash" and event != "PermissionRequest":
            return None
        link = tool_turn(folder, item, target)
        if link:
            args = item["tool_input"]
            if item["tool_name"] == "Bash" and item["cwd"] != target["cwd"]:
                args = {**args, "cwd": item["cwd"]}
            return {"opId": link[0], "toolUseId": link[1], "toolName": item["tool_name"], "input": args}
        return None
    if not (folder / "image.json").exists():
        return None
    plan = load(folder / "image.json")
    if image_matches(item, target, plan):
        return {"opId": plan["opId"], "toolName": "Read", "input": {"file_path": "手机合成测试图.png"},
                "expires": plan["expires"]}
    return None

def stop_output():
    return {"continue": False, "suppressOutput": True, "stopReason": "AgentRelay phone stop"}


def decision_output(action):
    if action == "allow":
        decision = {"behavior": "allow"}
    elif action in ("deny", "stop"):
        decision = {"behavior": "deny", "interrupt": action == "stop",
                    "message": "此次操作已拒绝，请勿重试。"}
    else:
        return None
    return {"hookSpecificOutput": {"hookEventName": "PermissionRequest", "decision": decision}}


def question_output(action, args, answers):
    # The trusted hook supplies the original tool input. The phone can only
    # supply the actual user's answers, never replacement questions or rules.
    if action == "stop":
        return stop_output()
    out = {"hookEventName": "PreToolUse"}
    if action == "deny":
        return {"hookSpecificOutput": {**out, "permissionDecision": "deny",
                                       "permissionDecisionReason": "用户拒绝回答本次问题。"}}
    if action != "allow" or not isinstance(answers, dict) or set(answers) != {q["question"] for q in args["questions"]}:
        return None
    result = {}
    for question in args["questions"]:
        name = question["question"]
        value = answers[name]
        values = value if question.get("multiSelect") and isinstance(value, list) else [value]
        if not 1 <= len(values) <= 32 or any(
                not isinstance(v, str) or not v.strip() or len(v) > 4000 or "\0" in v for v in values):
            return None
        result[name] = ", ".join(values)
    return {"hookSpecificOutput": {**out, "permissionDecision": "allow", "updatedInput": {**args, "answers": result}}}


def run(folder, item):
    event = item.get("hook_event_name")
    question = item.get("tool_name") == "AskUserQuestion"
    # Desktop can retain a previous version's matcher across a reload.
    # No Bash pre-hook may prompt, approve, deny, or change the command.
    if event == "PreToolUse" and not question and item.get("tool_name") != "Read":
        return None
    target = load(folder / "target.json")
    if question and event != "PreToolUse":
        return None
    command = event == "PermissionRequest" and item.get("tool_name") == "Bash"
    cwd_ok = (project_cwd(item.get("cwd"), target) if question or command or event == "UserPromptSubmit"
              else item.get("cwd") == target["cwd"])
    if (item.get("session_id") != target["sessionId"] or not cwd_ok or
            item.get("agent_id") or not bound(folder, target)):
        return None
    if event == "UserPromptSubmit":
        prompt = item.get("prompt")
        if not isinstance(prompt, str):
            return None
        # A freshly bound submit proves this instance actually loaded the handler.
        try:
            publish(folder / "loaded", {"at": time.time()})
        except FileExistsError:
            pass
        # The nonce must exactly match an unexpired request from this USB service.
        digest = hashlib.sha256(prompt.encode()).hexdigest()
        signal = folder / ("stop-" + digest)
        if signal.exists() and load(signal)["expires"] > time.time() * 1000:
            signal.rename(folder / ("consumed-" + digest))
            return stop_output()
        return None
    if event == "Interrupt":
        publish(folder / ("interrupt-" + str(uuid.uuid4())), {"time": time.time() * 1000, "source": item.get("source")})
        return None
    if event == "PostModelSwitch":
        model = item.get("to_model", "")
        if isinstance(model, str) and re.fullmatch(r"claude-[a-z0-9.-]+", model):
            publish(folder / ("model-" + str(uuid.uuid4())), {"model": model, "time": time.time() * 1000})
        return None
    if event not in ("PreToolUse", "PermissionRequest"):
        return None
    plan = route(folder, item, target, event)
    if question or command:
        # A desktop host can ask before it flushes the assistant/tool_use row.
        # Only re-read that evidence. Never reissue the command or grant it on timeout.
        for _ in range(35):
            if plan or not bound(folder, target):
                break
            time.sleep(.08)
            plan = route(folder, item, target, event)
    if not plan:
        return None
    if question or command:
        # A verified prompt can be the first live event after a session reload.
        try:
            publish(folder / "loaded", {"at": time.time()})
        except FileExistsError:
            pass
    if event == "PreToolUse" and plan["toolName"] == "Read":
        return {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "ask",
                                      "permissionDecisionReason": "AgentRelay 仅请求读取本次合成测试图片"}}
    request_id = str(uuid.uuid4())
    created = int(time.time() * 1000)
    expires = created + (300000 if question else 75000)
    expires = min(plan.get("expires", expires), expires)
    pending = folder / ("pending-" + request_id)
    reply = folder / ("reply-" + request_id)
    publish(pending, {**plan, "id": request_id, "created": created, "expires": expires})
    try:
        while time.time() * 1000 < expires:
            if not bound(folder, target):
                return None
            if reply.exists():
                response = load(reply, 131072 if question else 16384)
                if (response.get("id") != request_id or response.get("opId") != plan["opId"] or
                        route(folder, item, target, event) != plan):
                    return None
                if question:
                    if response.get("toolUseId") != plan["toolUseId"]:
                        return None
                    result = question_output(response.get("action"), plan["input"], response.get("answers"))
                else:
                    result = decision_output(response.get("action"))
                if result:
                    publish(folder / ("taken-" + request_id), {"action": response["action"]})
                return result
            time.sleep(0.12)
    finally:
        pending.unlink(missing_ok=True)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        output = run(Path(__file__).resolve().parent, json.load(sys.stdin))
        if output is not None:
            print(json.dumps(output))
    except (OSError, ValueError, AttributeError, KeyError, TypeError):
        pass  # Leave Desktop's own approval in place.

