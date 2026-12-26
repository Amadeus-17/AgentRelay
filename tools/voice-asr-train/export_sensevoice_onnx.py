"""Export fine-tuned SenseVoiceSmall checkpoint to sherpa-onnx compatible model.int8.onnx."""
import argparse
from pathlib import Path
import shutil


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--checkpoint-dir", type=Path, default=Path("/tmp/voice-asr-train/out/checkpoints"))
    parser.add_argument("--base-dir", type=Path, default=Path("/tmp/voice-asr-train/base-sensevoice"))
    parser.add_argument("--out", type=Path, default=Path("output"))
    args = parser.parse_args()

    from funasr import AutoModel
    from onnxruntime.quantization import QuantType, quantize_dynamic

    # Copy fine-tuned model.pt.avg / model.pt.best into a clean export directory alongside base config/tokenizer.
    export_src = args.checkpoint_dir.parent / "export-src"
    if export_src.exists():
        shutil.rmtree(export_src)
    shutil.copytree(args.base_dir, export_src)
    best = next((p for p in [args.checkpoint_dir / "model.pt.best", args.checkpoint_dir / "model.pt.avg2",
                             args.checkpoint_dir / "model.pt"] if p.is_file()), None)
    if best is None:
        raise FileNotFoundError(f"No fine-tuned checkpoint found in {args.checkpoint_dir}")
    shutil.copy2(best, export_src / "model.pt")

    model = AutoModel(model=str(export_src), trust_remote_code=True, device="cpu")
    export_dir = model.export(type="onnx", quantize=False)
    export_path = Path(export_dir if isinstance(export_dir, str) else export_dir[0])
    fp32_onnx = next(export_path.glob("*.onnx"))

    args.out.mkdir(parents=True, exist_ok=True)
    int8_onnx = args.out / "model.int8.onnx"
    quantize_dynamic(model_input=str(fp32_onnx), model_output=str(int8_onnx), weight_type=QuantType.QUInt8)
    for extra in ("tokens.txt", "chn_jpn_yue_eng_ko_spectok.bpe.model", "am.mvn"):
        src = export_src / extra
        if src.is_file():
            shutil.copy2(src, args.out / extra)
    print(f"Exported quantized ONNX: {int8_onnx} ({int8_onnx.stat().st_size / (1024*1024):.1f} MB)")


if __name__ == "__main__":
    main()
