#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
out="${1:-output}"
cpp="${LLAMA_CPP_DIR:-$PWD/llama.cpp}"
[[ -f "$out/merged-hf/config.json" ]] || { echo '请先训练并合并模型' >&2; exit 1; }
if [[ ! -d "$cpp" ]]; then
  git clone --depth 1 https://github.com/ggml-org/llama.cpp.git "$cpp"
fi
cpp="$(realpath "$cpp")"
quantize="$cpp/build/bin/llama-quantize"
if [[ ! -x "$quantize" ]]; then
  cmake -S "$cpp" -B "$cpp/build" -DCMAKE_BUILD_TYPE=Release -DGGML_CUDA=OFF \
    -DLLAMA_BUILD_SERVER=OFF -DLLAMA_BUILD_TESTS=OFF -DLLAMA_BUILD_EXAMPLES=OFF \
    -DLLAMA_BUILD_TOOLS=ON -DLLAMA_CURL=OFF
  cmake --build "$cpp/build" --target llama-quantize -j "${JOBS:-4}"
fi
# Keep converter dependencies separate from Trainer.
python -m venv "$out/convert-venv"
py="$(realpath "$out")/convert-venv/bin/python"
deps="$cpp/requirements/requirements-convert_hf_to_gguf.txt"
[[ -f "$deps" ]] || deps="$cpp/requirements.txt"
(cd "$cpp" && "$py" -m pip install -r "$deps")
"$py" "$cpp/convert_hf_to_gguf.py" "$out/merged-hf" --outtype f16 --outfile "$out/f16.gguf"
dest="$out/qwen2.5-1.5b-personal-style-q4_k_m.gguf"
"$quantize" "$out/f16.gguf" "$dest.partial" Q4_K_M
mv -f "$dest.partial" "$dest"
printf 'GGUF: %s\n' "$dest"
