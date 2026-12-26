"""Greedy base/merged comparison against input entities and reference style."""
import argparse
import gc
import json
import re
from collections import Counter
from difflib import SequenceMatcher
from pathlib import Path
from statistics import mean

from train_lora import BASE, read_rows

PATTERNS = {
    "numbers": r"\d+(?:\.\d+)*",
    "versions": r"(?i:v)?\d+(?:\.\d+)+",
    # A standalone integer of up to 5 digits is a possible port, including after punctuation.
    "ports": r"(?<![\d.])\d{1,5}(?![\d.])",
    "terms": r"[A-Za-z_][A-Za-z_0-9]*(?:[.+-][A-Za-z_0-9]+)*(?:\+\+|#)?",
    "paths": r"(?:https?://|[a-zA-Z]:[\\/]|<USER_HOME>[\\/]|[~.]{0,2}/|[\w.-]+[\\/])[^\s，。？！；、：“”]+",
}
SENSITIVE = re.compile(r"sk-|ghp_|bearer\s|passw(?:or)?d|cookie|token\s*[:=]|secret|-----BEGIN|api[_ -]?key|"
                       r"密码|私钥|代理|socks\d?://|_proxy|(?:\d{1,3}\.){3}\d{1,3}|[a-z]:[\\/]users[\\/]|/home/", re.I)


def entities(text, name):
    hits = re.findall(PATTERNS[name], text)
    return Counter(hits if name == "paths" else [v.lower() for v in hits])


def fidelity(inputs, targets, predictions):
    report = {}
    for name in PATTERNS:
        pairs = [(entities(x, name), entities(p, name)) for x, p in zip(inputs, predictions)]
        total = sum(a.total() for a, _ in pairs)
        kept = sum((a & b).total() for a, b in pairs)
        report[name] = {"count": total, "retention": kept / total if total else None,
                        "exact_rows": mean(a == b for a, b in pairs),
                        "added": sum((b - a).total() for a, b in pairs)}
    report["length_ratio"] = mean(len(p) / max(1, len(y)) for p, y in zip(predictions, targets))
    report["char_similarity"] = mean(SequenceMatcher(None, y, p, autojunk=False).ratio()
                                     for y, p in zip(targets, predictions))
    return report


def decode(model_id, rows):
    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer
    tok = AutoTokenizer.from_pretrained(model_id)
    model = AutoModelForCausalLM.from_pretrained(model_id, torch_dtype="auto", device_map="auto").eval()
    outputs = []
    with torch.inference_mode():
        for row in rows:
            prompt = tok.apply_chat_template(row["messages"][:2], tokenize=False, add_generation_prompt=True)
            batch = tok(prompt, add_special_tokens=False, return_tensors="pt").to(model.device)
            result = model.generate(**batch, do_sample=False, num_beams=1, max_new_tokens=768,
                                    pad_token_id=tok.eos_token_id)
            outputs.append(tok.decode(result[0, batch.input_ids.shape[1]:], skip_special_tokens=True).strip())
    del model
    gc.collect()
    torch.cuda.empty_cache()
    return outputs


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", default=BASE)
    parser.add_argument("--merged", default="output/merged-hf")
    parser.add_argument("--val", default="data/val.jsonl")
    parser.add_argument("--out", type=Path, default=Path("output/eval_report.json"))
    args = parser.parse_args()
    rows = read_rows(args.val)
    inputs, targets = ([row["messages"][i]["content"] for row in rows] for i in (1, 2))
    report = {"rows": len(rows)}
    outputs = {}
    for name in ("base", "merged"):
        predictions = decode(getattr(args, name), rows)
        report[name] = fidelity(inputs, targets, predictions)
        outputs[name] = predictions
        print(name, json.dumps(report[name]))
    report["examples"] = []
    for i in range(min(10, len(rows))):
        item = dict(input=inputs[i], target=targets[i], base=outputs["base"][i], merged=outputs["merged"][i])
        safe = {k: "[已过滤]" if SENSITIVE.search(v) else v for k, v in item.items()}
        report["examples"].append(safe)
        print(json.dumps(safe, ensure_ascii=False))
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
