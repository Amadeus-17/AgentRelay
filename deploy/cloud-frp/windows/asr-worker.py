"""One request and one result per UTF-8 line. Supports SenseVoice-Small (default) and optional faster-whisper.
Handles arbitrarily long recordings (no 60s cap) via pause-seeking chunking for SenseVoice-Small."""
import base64
import io
import json
import os
from pathlib import Path
import sys
import wave

MAX_WAV_BYTES = 256 * 1024 * 1024  # ~2.2 hours of 16 kHz mono PCM16
CHUNK_SINGLE_MAX_SAMPLES = 25 * 16000  # <= 25s decoded in one pass
CHUNK_MIN_SAMPLES = 16 * 16000
CHUNK_TARGET_SAMPLES = 22 * 16000
CHUNK_MAX_SAMPLES = 28 * 16000

WHISPER_PROMPT = (
    "以下是中文夹杂英文技术词的语音指令：Antigravity, Codex, Claude Code, ChatGPT, "
    "AgentRelay, multi-agent, 多agent协作, 蜂群, 留档, 微调, 侧边栏, 大模型, "
    "LoRA, GGUF, APK, API, GPU, CPU, SSH, WSL, MCP, UI, GitHub, bug。"
)


def read_wav_bytes(data):
    if not data or len(data) > MAX_WAV_BYTES:
        raise ValueError("wav-size")
    with wave.open(io.BytesIO(data), "rb") as audio:
        frames = audio.getnframes()
        if (audio.getnchannels(), audio.getsampwidth(), audio.getframerate()) != (1, 2, 16000):
            raise ValueError("wav-format")
        if frames <= 0:
            raise ValueError("wav-empty")
        raw = audio.readframes(frames)
        if len(raw) != frames * 2:
            raise ValueError("wav-truncated")
        return raw


def pcm(req):
    if isinstance(req, dict) and isinstance(req.get("audioPath"), str) and req["audioPath"]:
        p = Path(req["audioPath"])
        if not p.is_file() or p.stat().st_size > MAX_WAV_BYTES:
            raise ValueError("wav-file")
        return read_wav_bytes(p.read_bytes())
    encoded = req["audioBase64"] if isinstance(req, dict) else req
    data = base64.b64decode(encoded, validate=True)
    return read_wav_bytes(data)


def preprocess(samples, np):
    if samples.size == 0:
        return samples, False
    samples = samples - float(np.mean(samples))
    abs_s = np.abs(samples)
    peak = float(np.max(abs_s))
    # Reject near-silent segments before SenseVoice so auto-LID never hallucinates Korean/noise.
    if peak < 0.008:
        return samples, False
    threshold = max(0.008, peak * 0.04)
    active = np.flatnonzero(abs_s >= threshold)
    if active.size < 400:
        return samples, False
    pad = 2880  # 180 ms at 16 kHz
    start = max(0, int(active[0]) - pad)
    end = min(samples.size, int(active[-1]) + 1 + pad)
    samples = samples[start:end]
    peak = float(np.max(np.abs(samples)))
    if 0.015 <= peak < 0.75:
        gain = min(10.0, 0.85 / peak)
        samples = np.clip(samples * gain, -1.0, 1.0)
    return samples.astype(np.float32, copy=False), True


def split_long_audio(samples, np):
    """Split audio > 25s at lowest-energy 200ms pauses inside [16s, 28s] windows."""
    total = int(samples.size)
    if total <= CHUNK_SINGLE_MAX_SAMPLES:
        return [samples]
    chunks = []
    pos = 0
    win = 3200  # 200 ms at 16 kHz
    step = 800  # 50 ms stride
    while pos < total:
        remaining = total - pos
        if remaining <= CHUNK_MAX_SAMPLES:
            chunks.append(samples[pos:total])
            break
        search_start = pos + CHUNK_MIN_SAMPLES
        search_end = min(total - win, pos + CHUNK_MAX_SAMPLES)
        best_cut = pos + CHUNK_TARGET_SAMPLES
        best_energy = float("inf")
        for idx in range(search_start, search_end, step):
            seg = samples[idx:idx + win]
            energy = float(np.mean(seg * seg))
            if energy < best_energy:
                best_energy = energy
                best_cut = idx + win // 2
        chunks.append(samples[pos:best_cut])
        pos = best_cut
    return chunks


def join_chunks(parts):
    out = ""
    for part in parts:
        p = part.strip()
        if not p:
            continue
        if not out:
            out = p
        elif out[-1].isascii() and out[-1].isalnum() and p[0].isascii() and p[0].isalnum():
            out += " " + p
        else:
            out += p
    return out


def load_config(voice_dir):
    cfg_path = voice_dir / "config.json"
    cfg = {}
    if cfg_path.is_file():
        try:
            data = json.loads(cfg_path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                cfg = data
        except Exception:
            pass
    engine = os.environ.get("DESKDUO_ASR_ENGINE") or cfg.get("asrEngine") or "sensevoice"
    language = os.environ.get("DESKDUO_ASR_LANG") or cfg.get("language") or "auto"
    whisper_model = cfg.get("whisperModel") or "small"
    prompt = cfg.get("whisperPrompt") or WHISPER_PROMPT
    return str(engine).lower(), str(language), str(whisper_model), str(prompt)


def build_decoder(voice_dir, np):
    engine, language, whisper_model, prompt = load_config(voice_dir)
    if engine == "whisper":
        try:
            from faster_whisper import WhisperModel
            model_dir = voice_dir / "models" / f"faster-whisper-{whisper_model}"
            source = str(model_dir) if model_dir.is_dir() else whisper_model
            model = WhisperModel(source, device="cpu", compute_type="int8", cpu_threads=8)

            def decode_whisper(samples):
                processed, has_speech = preprocess(samples, np)
                if not has_speech:
                    return ""
                segments, _ = model.transcribe(
                    processed, language="zh", initial_prompt=prompt,
                    beam_size=2, vad_filter=True, condition_on_previous_text=False,
                )
                return "".join(seg.text for seg in segments).strip()

            return decode_whisper
        except Exception:
            pass

    import sherpa_onnx
    model = voice_dir / "models" / "sensevoice-small-int8"
    recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=str(model / "model.int8.onnx"), tokens=str(model / "tokens.txt"),
        num_threads=6, language=language, use_itn=True, provider="cpu")

    def decode_sensevoice(samples):
        parts = []
        for chunk in split_long_audio(samples, np):
            processed, has_speech = preprocess(chunk, np)
            if not has_speech:
                continue
            stream = recognizer.create_stream()
            stream.accept_waveform(16000, processed)
            recognizer.decode_stream(stream)
            text = stream.result.text.strip()
            if text:
                parts.append(text)
        return join_chunks(parts)

    return decode_sensevoice


def main():
    import numpy as np
    voice_dir = Path(__file__).resolve().parents[1]
    decode = build_decoder(voice_dir, np)
    for line in sys.stdin:
        try:
            req = json.loads(line)
            raw = pcm(req)
            samples = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
            text = decode(samples)
            result = {"text": text}
            del raw, samples
        except Exception:
            result = {"error": "recognition-failed"}
        print(json.dumps(result, ensure_ascii=False), flush=True)
        del line, result


if __name__ == "__main__":
    main()
