# AgentRelay 本机语音输入与个人风格训练

手机录音后，电脑用 SenseVoice 识别，再用本地规则清理语气词。此时输入框已经可以编辑。若电脑有可用的 GGUF，随后会显示风格版。你需要自己点发送。手机在收到发送确认后才回传文本反馈。

日常识别和改写都在配对电脑上执行。音频只在内存中处理。训练需要另外准备一台自己信任的 Linux CUDA 机器。先做第一步就可以用语音，后面几步用于训练个人风格。

## 1. 在 Windows 安装运行态

使用带语音功能的网关与安卓客户端。准备 Windows x64、可用的 Python 3.10–3.12 x64、系统 tar.exe 和至少 4 GB 空闲空间。在仓库根目录打开 PowerShell。第一条命令只检查运行态，第二条才会联网安装并下载约 1.12 GB 的基座文件。

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\deploy\cloud-frp\windows\install-voice-runtime.ps1 -CheckOnly
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\deploy\cloud-frp\windows\install-voice-runtime.ps1
```

安装器在 `%LOCALAPPDATA%\DeskDuo\voice` 建立独立 Python 环境，配置 [SenseVoice int8](https://k2-fsa.github.io/sherpa/onnx/sense-voice/pretrained.html)、[llama.cpp Windows x64 CPU 包](https://github.com/ggml-org/llama.cpp/releases) 和 [Qwen2.5-1.5B-Instruct Q4_K_M](https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/blob/main/qwen2.5-1.5b-instruct-q4_k_m.gguf)。保留安装脚本旁的 `asr-worker.py`。可用 `-Python` 指定解释器。自定义目录时，安装工具与网关进程应使用同一个 `DESKDUO_VOICE_DIR`，后续复制命令也要使用该目录。

再次执行 `-CheckOnly`。`AsrReady` 应为 True，`StyleReady` 为 True 就能改写。手机在已连接且可输入的对话中点击麦克风，首次使用要允许录音。点击「完成转写」或等到 60 秒。浏览器需要支持麦克风、MediaRecorder 和 Web Audio 的安全上下文。

- 没有风格模型或改写丢失数字、英文标识符、路径时，输入框会保留规则清理结果。
- 正在改写时可以直接改字。已有手改时，只有点击「应用风格版」才会换成模型结果。可切换原话、去语气词、风格版，关闭栏会保留输入框文字。
- 录音会接在已有草稿之后。建议每条反馈使用一段独立录音，以便风格学习。首次识别和首次改写涉及模型加载。空闲 30 分钟后网关自动释放相应进程。
- 本机运行态中 `edit-feedback.jsonl` 包含脱敏后的原话、清理版、风格版、实发文本、是否编辑、提供方。保护这个文件，定期核查内容，避免提交版本库或整目录上传。

## 2. 在 Windows 构建并审查语料

使用 Node.js 22 或更新版本。以下命令从仓库根目录执行，无需安装 npm 包。

```powershell
node --test tools/voice-style-train/*.test.mjs
Set-Location tools/voice-style-train
node extract_corpus.mjs
Get-Content -Encoding utf8 data/corpus_stats.json
```

默认读取当前用户的 `.gemini\antigravity\brain` 和 `.codex\sessions`。若要处理选定的本机副本，可同时传入 `--ag-dir` 和 `--codex-dir`，传入不存在的目录可跳过该来源。`--out` 默认是脚本旁的 `data`。重新生成会覆盖同名输出文件。

用本地编辑器检查 `data/handtyped_clean.jsonl` 和 `data/style_examples.json`。规则会过滤高敏标记、系统注入、明显粘贴内容和过短文本，遮盖地址与用户主目录，按规范化后的文本去重。规则不能识别全部姓名、项目代号、内部业务信息或没有明显前缀的凭据。请人工删除不宜使用的行，示例文件也要单独检查。所有统计文件仅记录汇总数据。

```powershell
$voice = if ($env:DESKDUO_VOICE_DIR) { $env:DESKDUO_VOICE_DIR } else { Join-Path $env:LOCALAPPDATA 'DeskDuo\voice' }
Copy-Item -LiteralPath data/style_examples.json -Destination $voice -Force
node build_paired_dataset.mjs --seed 42
Get-Content -Encoding utf8 data/dataset_stats.json
```

基座模式读取最多 4 个已审查的示例。若先构建语料再安装，安装器也会复制示例。个人模型生效后无需示例。

配对脚本支持 `--input`、`--out`、`--feedback` 和 `--no-feedback`。默认检查本机回流文件，每条合格反馈只在训练集出现 3 次。修改了数字、技术词或路径的反馈会被过滤，减少模型猜测新实体的风险。每个手打目标生成 2–3 种口语输入，保留编号的原数字，部分样本原样保真。以源文本分组切分，约 88% 训练、12% 验证。与反馈重合的目标整组留在训练集。

检查 `trainSources` 和 `valSources` 均大于零。数据很少或全是反馈时，先补充互不重复的手打样本。用本地编辑器再检查 `train.jsonl` 和 `val.jsonl`。需要重训时，重新执行以上配对命令即可。

## 3. 仅上传审核过的训练包

下文用 `gpu-style` 表示已配置好的 SSH 主机别名，替换成你的别名。仍在本机 `tools/voice-style-train` 目录执行。只上传训练代码和审查后的两份数据，原始会话、反馈和本机运行态留在电脑。

```powershell
ssh gpu-style 'mkdir -p voice-style-train/data'
scp requirements.txt train_lora.py eval_fidelity.py merge_and_export_gguf.sh test_training.py gpu-style:voice-style-train/
scp data/train.jsonl data/val.jsonl gpu-style:voice-style-train/data/
ssh gpu-style
```

## 4. Linux GPU 环境与微调

准备可用的 NVIDIA 驱动、Python 3.11 及 venv、Git、CMake 和 C++ 编译器。推荐单卡至少 12 GB 显存并预留约 25 GB 磁盘。实际用量随样本长度和批次变化。下面在远端运行。

```bash
cd ~/voice-style-train
nvidia-smi
python3 -m venv .venv
source .venv/bin/activate
python -m pip install --upgrade pip
python -m pip install -r requirements.txt
python -c 'import torch; assert torch.cuda.is_available(); print(torch.cuda.get_device_name(0))'
python -m unittest -v test_training
python train_lora.py --model Qwen/Qwen2.5-1.5B-Instruct \
  --train data/train.jsonl --val data/val.jsonl --out output \
  --epochs 3 --lr 2e-4 --lora-r 16 --lora-alpha 32
```

如果 CUDA 检查失败，按照 [PyTorch 安装说明](https://pytorch.org/get-started/locally/) 安装与驱动匹配的 CUDA 版本。遇到显存不足可追加 `--batch-size 1`。首次运行会获取基座权重，也可用 `--model` 指向已缓存且带聊天模板的本地模型。小语料在较快 GPU 上可尝试约 5 分钟的微调，下载、编译、导出和评测另计，实际时间以服务器为准。

脚本会先核对训练和验证的 `sourceId`，检查聊天模板的 assistant 起点。仅回复和结束标记参与损失，提示与填充位置设为 `-100`。每轮验证一次，自动恢复最低 `eval_loss` 的权重，保存 `output/lora-adapter/` 和合并后的 `output/merged-hf/`。没有单独加载 LoRA 的在线步骤。

## 5. 导出 GGUF，再评测

```bash
bash merge_and_export_gguf.sh
python eval_fidelity.py --base Qwen/Qwen2.5-1.5B-Instruct \
  --merged output/merged-hf --val data/val.jsonl --out output/eval_report.json
```

已有 llama.cpp 检出时可改用 `LLAMA_CPP_DIR=~/llama.cpp bash merge_and_export_gguf.sh`。否则脚本获取源码，只编译 CPU 量化工具，并在隔离环境安装转换依赖。中间文件为 `output/f16.gguf`，部署只需要最终 Q4_K_M 文件。若更换模型家族，需自行调整部署文件名和推理模板。

评测按顺序加载两个 Hugging Face 模型，使用贪婪解码。查看最多 10 组对照和报告中的以下指标。

- `numbers`、`versions` 和 `ports` 的 `retention` 目标为 1，`added` 目标为 0。端口按独立的 1–5 位整数近似统计，可能包含其他整数。无相应实体时保留率为 null。
- `terms` 忽略英文大小写，`paths` 区分大小写。`exact_rows` 统计实体及其出现次数完全匹配的样本比例。
- `length_ratio` 和 `char_similarity` 与真实手打目标比较。需结合语义抽查，尤其是条件、否定词和动作对象。报告对应量化前的合并权重，部署后还要用真实录音复核。

## 6. 拷回 Windows 生效

退出 SSH 后在同一个 PowerShell 窗口执行。先拷到临时文件，确认复制成功后再切换，防止网关读到半个模型。保留旧个人模型备份，便于回退。

```powershell
$name = 'qwen2.5-1.5b-personal-style-q4_k_m.gguf'
$target = Join-Path $voice "models\$name"
scp "gpu-style:voice-style-train/output/$name" "$target.partial"
if ($LASTEXITCODE -ne 0) { throw '模型复制失败' }
if (Test-Path -LiteralPath $target) { Copy-Item -LiteralPath $target -Destination "$target.backup" -Force }
Move-Item -LiteralPath "$target.partial" -Destination $target -Force
powershell.exe -NoProfile -ExecutionPolicy Bypass -File ..\..\deploy\cloud-frp\windows\install-voice-runtime.ps1 -CheckOnly
```

新加入的个人模型在下一次转写时优先使用。若替换同名文件时 Windows 显示占用，等本地推理进程空闲释放后再操作。移走个人文件后下一次转写会选用基座。更换同名文件或更新示例后，需要等常驻模型释放再验证。无需执行发布脚本。

## 可选的口语增强

默认配对不调用任何外部服务。`synthesize_oral_llm.py` 会把训练组中的脱敏手打文本发送到你指定的 OpenAI 兼容服务。只有在允许该服务接收这些内容并已完成复核的情况下才运行。通过环境提供可选的 `OPENAI_API_KEY`，无需写进源码、参数或数据文件。示例使用本机已有的兼容服务。

```bash
python synthesize_oral_llm.py --base-url http://127.0.0.1:8080/v1 --model local-instruct
```

在同时拥有已审查的 `data/handtyped_clean.jsonl` 和 `data/train.jsonl` 的机器执行。额外 SFT 行保存在 `data/train_extra.jsonl`。脚本拒绝覆盖已有增强文件。审查后可合并为另一份训练集并通过 `--train` 指定，保留原验证集用于公平比较。
