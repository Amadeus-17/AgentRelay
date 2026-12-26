"""Evaluate CER and mixed English/domain term hit rate on val.jsonl using sherpa-onnx."""
import argparse
import json
from pathlib import Path
import re
import wave


def edit_distance(a, b):
    dp = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        prev, dp[0] = dp[0], i
        for j, cb in enumerate(b, 1):
            cur = dp[j]
            dp[j] = prev if ca == cb else 1 + min(prev, dp[j], dp[j - 1])
            prev = cur
    return dp[-1]


def norm(text):
    return re.sub(r"[\s，。！？；：、,.!?;:\"'“”‘’()（）]+", "", text.lower())


def read_wav_float(path):
    import numpy as np
    with wave.open(str(path), "rb") as w:
        raw = w.readframes(w.getnframes())
    return np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0


def run_eval(model_onnx, tokens_txt, bundle_dir, rows):
    import sherpa_onnx
    rec = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=str(model_onnx), tokens=str(tokens_txt), num_threads=4, language="auto", use_itn=True, provider="cpu"
    )
    total_err, total_ref = 0, 0
    en_hits, en_total = 0, 0
    samples = []
    for row in rows:
        wav = bundle_dir / row["source"]
        stream = rec.create_stream()
        stream.accept_waveform(16000, read_wav_float(wav))
        rec.decode_stream(stream)
        hyp = stream.result.text.strip()
        ref = row["target"].strip()
        r_n, h_n = norm(ref), norm(hyp)
        total_err += edit_distance(r_n, h_n)
        total_ref += max(1, len(r_n))
        for term in re.findall(r"[A-Za-z][A-Za-z0-9._+-]*", ref):
            en_total += 1
            if term.lower() in hyp.lower():
                en_hits += 1
        samples.append({"ref": ref, "hyp": hyp})
    return {
        "cer": round(total_err / max(1, total_ref), 4),
        "english_term_recall": round(en_hits / en_total, 4) if en_total else None,
        "english_terms": en_total,
        "samples": samples[:10],
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base-onnx", type=Path, required=True)
    parser.add_argument("--finetuned-onnx", type=Path, required=True)
    parser.add_argument("--tokens", type=Path, required=True)
    parser.add_argument("--bundle", type=Path, default=Path("bundle"))
    parser.add_argument("--out", type=Path, default=Path("output/asr_eval_report.json"))
    args = parser.parse_args()
    rows = [json.loads(l) for l in (args.bundle / "val.jsonl").read_text(encoding="utf-8").splitlines() if l.strip()]
    report = {
        "rows": len(rows),
        "base": run_eval(args.base_onnx, args.tokens, args.bundle, rows),
        "finetuned": run_eval(args.finetuned_onnx, args.tokens, args.bundle, rows),
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({"rows": report["rows"], "base_cer": report["base"]["cer"],
                      "finetuned_cer": report["finetuned"]["cer"],
                      "base_en_recall": report["base"]["english_term_recall"],
                      "finetuned_en_recall": report["finetuned"]["english_term_recall"]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
