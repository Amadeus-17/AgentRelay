"""Fine-tune Alibaba SenseVoiceSmall on personal voice clips using FunASR + ModelScope."""
import argparse
import os
from pathlib import Path
import subprocess
import sys


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--bundle", type=Path, default=Path("bundle"))
    parser.add_argument("--out", type=Path, default=Path("/tmp/voice-asr-train/out"))
    parser.add_argument("--model", default="iic/SenseVoiceSmall")
    parser.add_argument("--epochs", type=int, default=6)
    parser.add_argument("--lr", type=float, default=5e-5)
    parser.add_argument("--batch-token", type=int, default=2000)
    args = parser.parse_args()

    train_file = (args.bundle / "train.jsonl").resolve()
    val_file = (args.bundle / "val.jsonl").resolve()
    if not train_file.is_file() or not val_file.is_file():
        raise FileNotFoundError("Missing bundle/train.jsonl or bundle/val.jsonl")

    from modelscope.hub.snapshot_download import snapshot_download
    base_dir = Path("/tmp/voice-asr-train/base-sensevoice")
    if not (base_dir / "model.pt").is_file():
        snapshot_download(args.model, local_dir=str(base_dir))

    import funasr
    train_bin = Path(funasr.__file__).resolve().parent / "bin" / "train_ds.py"
    if not train_bin.is_file():
        train_bin = Path(funasr.__file__).resolve().parent / "bin" / "train.py"

    # Rewrite relative wavs/ paths in a temp copy so FunASR resolves absolute paths cleanly.
    work_data = args.out / "data"
    work_data.mkdir(parents=True, exist_ok=True)
    import json
    for name, src in (("train.jsonl", train_file), ("val.jsonl", val_file)):
        lines = []
        for raw in src.read_text(encoding="utf-8").splitlines():
            if not raw.strip():
                continue
            row = json.loads(raw)
            row["source"] = str((args.bundle / row["source"]).resolve())
            lines.append(json.dumps(row, ensure_ascii=False))
        (work_data / name).write_text("\n".join(lines) + "\n", encoding="utf-8")

    cmd = [
        sys.executable, str(train_bin),
        f"++model={base_dir}",
        "++trust_remote_code=true",
        f"++train_data_set_list={work_data / 'train.jsonl'}",
        f"++valid_data_set_list={work_data / 'val.jsonl'}",
        "++dataset=SenseVoiceCTCDataset",
        "++dataset_conf.index_ds=IndexDSJsonl",
        f"++dataset_conf.batch_size={args.batch_token}",
        "++dataset_conf.batch_type=token",
        "++dataset_conf.num_workers=2",
        f"++train_conf.max_epoch={args.epochs}",
        "++train_conf.log_interval=5",
        "++train_conf.validate_interval=20",
        "++train_conf.keep_nbest_models=2",
        "++optim=adamw",
        f"++optim_conf.lr={args.lr}",
        f"++output_dir={args.out / 'checkpoints'}",
    ]
    print("Launching FunASR fine-tuning:", " ".join(cmd), flush=True)
    env = os.environ.copy()
    env.setdefault("CUDA_VISIBLE_DEVICES", "1")
    subprocess.run(cmd, check=True, env=env)


if __name__ == "__main__":
    main()
