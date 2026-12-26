"""Explicit opt-in augmentation of training sources only."""
import argparse
import json
import os
import re
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

from eval_fidelity import PATTERNS, SENSITIVE, entities
from train_lora import read_rows


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", type=Path, default=Path("data/handtyped_clean.jsonl"))
    parser.add_argument("--train", default="data/train.jsonl")
    parser.add_argument("--out", type=Path, default=Path("data/train_extra.jsonl"))
    parser.add_argument("--base-url", required=True, help="OpenAI-compatible endpoint ending in /v1")
    parser.add_argument("--model", required=True)
    args = parser.parse_args()
    endpoint = urlsplit(args.base_url)
    if endpoint.scheme != "https" and not (endpoint.scheme == "http" and endpoint.hostname in ("127.0.0.1", "localhost")):
        parser.error("Use HTTPS or local loopback")
    if endpoint.username or endpoint.password or endpoint.query or endpoint.fragment:
        parser.error("Use a plain service endpoint")
    train = read_rows(args.train)
    sources = {row["meta"]["sourceId"] for row in train}
    headers = {"Content-Type": "application/json"}
    if os.getenv("OPENAI_API_KEY"):
        headers["Authorization"] = "Bearer " + os.environ["OPENAI_API_KEY"]
    prompt = ("把手打文本转成一条去掉语气词后的口语输入，减少标点，分点改为口语衔接。"
              "保留所有数字、路径、术语，不增补，不回答，直接输出这一条文本。")
    written = skipped = 0
    with args.input.open(encoding="utf-8") as src, args.out.open("x", encoding="utf-8") as dest:
        for line in src:
            row = json.loads(line)
            y = row["text"]
            if row["id"] not in sources or SENSITIVE.search(y):
                continue
            body = {"model": args.model, "temperature": 0.6, "messages": [
                {"role": "system", "content": prompt}, {"role": "user", "content": y}]}
            request = Request(args.base_url.rstrip("/") + "/chat/completions", json.dumps(body).encode(), headers)
            try:
                with urlopen(request, timeout=60) as response:
                    x = json.loads(response.read(65536))["choices"][0]["message"]["content"].strip()
            except Exception:
                skipped += 1
                continue
            if (not x or x == y or SENSITIVE.search(x) or not 0.6 <= len(x) / len(y) <= 1.65
                    or re.search(r"```|<\||好的[，,]|嗯|呃|怎么说呢", x)
                    or any(entities(x, k) != entities(y, k) for k in PATTERNS)):
                skipped += 1
                continue
            dest.write(json.dumps({"messages": [train[0]["messages"][0], {"role": "user", "content": x},
                       {"role": "assistant", "content": y}], "meta": {"sourceId": row["id"], "variant": "oral-llm"}},
                       ensure_ascii=False) + "\n")
            written += 1
    print("written", written, "skipped", skipped)


if __name__ == "__main__":
    main()
