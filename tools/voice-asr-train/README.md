# SenseVoice-Small 个人口音与中英技术词微调指南

当手机端设置页显示 **「已留档语音样本 ≥ 100 条」** 时，按以下 4 步在远端 GPU 服务器微调你自己的 `SenseVoice-Small` 识别模型并替换本机 `model.int8.onnx`（保持 0.10 秒极速识别，大幅提升 `Antigravity`、`Codex`、`agent`、`蜂群` 等中英混说准确率）。

## 1. 在 Windows 打包脱敏对齐后的音频训练集

```powershell
node --test tools/voice-asr-train/*.test.mjs
node tools/voice-asr-train/prepare_asr_dataset.mjs
Get-Content -Encoding utf8 tools/voice-asr-train/bundle/dataset_stats.json
```

脚本会自动过滤：
- 缺失/损坏的音频或含敏感关键词的记录；
- 你在转写后**手动追加了一整段新话**导致音频和最终文本不对齐的样本（只保留用于改错字/改英文词的精准对齐样本）。

## 2. 上传到远端 GPU 服务器并微调（约 2–3 分钟，缓存放 `/tmp` 不占 `/home` 配额）

```bash
export CUDA_VISIBLE_DEVICES=1
export MODELSCOPE_CACHE=/tmp/voice-asr-train/ms-cache
export PIP_INDEX_URL=https://pypi.tuna.tsinghua.edu.cn/simple

python -m pip install -r requirements.txt
python train_sensevoice_finetune.py --bundle bundle --out /tmp/voice-asr-train/out --epochs 6 --lr 5e-5
python export_sensevoice_onnx.py --checkpoint-dir /tmp/voice-asr-train/out/checkpoints --base-dir /tmp/voice-asr-train/base-sensevoice --out output
```

## 3. 评测字符错误率（CER）与英文术语召回率

```bash
python eval_cer.py \
  --base-onnx /path/to/base/model.int8.onnx \
  --finetuned-onnx output/model.int8.onnx \
  --tokens output/tokens.txt \
  --bundle bundle
```

## 4. 拷回 Windows 覆盖生效

把 `output/model.int8.onnx` 复制到 `%LOCALAPPDATA%\DeskDuo\voice\models\sensevoice-small-int8\model.int8.onnx`（先保留原文件为 `.bak`），下一次语音识别自动生效。
