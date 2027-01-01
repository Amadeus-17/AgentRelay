import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type { ProviderId } from './conversation-ref';
import { gateway } from './gateway';

type StyleKind = 'personal-lora' | 'base-fewshot' | 'rules-only';
export interface VoiceStatus {
  available: boolean; asrReady: boolean; styleReady: boolean; styleModelKind: StyleKind;
  asrEngine?: 'sensevoice' | 'whisper';
  feedbackCount: number;
  recordedClipsCount?: number;
  recommendedTrainThreshold?: number;
}
export interface VoiceAudio {
  audioFilePath?: string; audioBase64?: string; mimeType: 'audio/wav'; durationMs: number; sampleRate: 16000;
  hardwareEffects?: Record<string, boolean>;
}
export type AsrStage = { stage: 'asr'; clipId?: string; rawText: string; cleanedText: string; asrMs: number };
export type StyledStage = Omit<AsrStage, 'stage'> & {
  stage: 'styled'; styledText: string; styleSource: StyleKind; fallbackReason?: string; rewriteMs: number; totalMs: number;
};
type Stage = AsrStage | StyledStage;
export interface VoiceFeedback {
  clipId?: string; archiveAudio?: boolean;
  rawText: string; cleanedText: string; styledText: string; finalText: string; edited: boolean; provider: ProviderId;
}

const stylePrefKey = 'agentrelay.voice.styleRewrite';
const archivePrefKey = 'agentrelay.voice.archiveAudio';
export function getVoiceStyleEnabled(): boolean {
  try { return localStorage.getItem(stylePrefKey) === '1'; } catch { return false; }
}
export function setVoiceStyleEnabled(enabled: boolean): void {
  try { localStorage.setItem(stylePrefKey, enabled ? '1' : '0'); } catch {}
}
export function getVoiceArchiveEnabled(origin?: string): boolean {
  try { return ((origin ? localStorage.getItem(archivePrefKey + ':' + origin) : null) ?? localStorage.getItem(archivePrefKey)) !== '0'; } catch { return true; }
}
export function setVoiceArchiveEnabled(enabled: boolean, origin?: string): void {
  try { localStorage.setItem(origin ? archivePrefKey + ':' + origin : archivePrefKey, enabled ? '1' : '0'); } catch {}
}
type Listener = (event: Stage) => void;
const android = Capacitor.getPlatform() === 'android';
const native = registerPlugin<{
  checkPermissions(): Promise<{ microphone: string }>;
  requestPermissions(): Promise<{ microphone: string }>;
  start(): Promise<void>;
  stop(): Promise<VoiceAudio>;
  cancel(): Promise<void>;
  addListener(event: 'voiceLevel' | 'voiceLimit' | 'voiceCancelled',
    callback: (data: { level: number }) => void): Promise<PluginListenerHandle>;
}>('VoiceRecorder');

function localRequest(origin: string, action: string, body?: object, signal?: AbortSignal) {
  if (new URL(origin).origin !== location.origin) throw Error('请从配对网关打开页面。');
  return fetch('/api/voice/' + action, {
    method: body ? 'POST' : 'GET', cache: 'no-store', credentials: 'same-origin', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json', Accept: action === 'transcribe' ? 'application/x-ndjson' : 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
}

export async function fetchVoiceStatus(origin: string): Promise<VoiceStatus> {
  if (android) {
    return await gateway.voiceRequest({ gateway: origin, action: 'status' }) as VoiceStatus;
  }
  const res = await localRequest(origin, 'status', undefined, AbortSignal.timeout(10000));
  if (res.status === 404) return { available: false, asrReady: false, styleReady: false, styleModelKind: 'rules-only', feedbackCount: 0 };
  if (!res.ok) throw Error('暂时无法检查电脑端语音服务。');
  return res.json();
}

function deliver(event: Stage, expected: Stage['stage'], callback: Listener) {
  if (event?.stage !== expected || typeof event.rawText !== 'string' || !event.rawText ||
      typeof event.cleanedText !== 'string' || !event.cleanedText ||
      (event.stage === 'styled' && (typeof event.styledText !== 'string' || !event.styledText))) {
    throw Error('语音响应格式错误。');
  }
  callback(event);
}

export async function parseVoiceStream(response: Response, callback: Listener) {
  if (!response.ok || !response.body) throw Error(response.status === 422 ? '未识别出语音，请重试。' : '电脑端转写失败。');
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let buffer = '', hasAsr = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      if (buffer.length > 1024 * 1024) throw Error('语音响应过长。');
      const lines = buffer.split('\n');
      buffer = done ? '' : lines.pop()!;
      for (const line of lines) {
        if (!line.trim()) continue;
        let stage: Stage;
        try { stage = JSON.parse(line); } catch { throw Error('语音响应格式错误。'); }
        deliver(stage, hasAsr ? 'styled' : 'asr', callback);
        if (stage.stage === 'styled') return stage;
        hasAsr = true;
      }
      if (done) throw Error('语音连接中断。');
    }
  } finally { void reader.cancel().catch(() => {}); reader.releaseLock(); }
}

export async function transcribeVoiceStream(origin: string, audio: VoiceAudio, callback: Listener, signal?: AbortSignal, options?: { skipStyle?: boolean }) {
  const body = {
    ...(audio.audioFilePath ? { audioFilePath: audio.audioFilePath } : {}),
    ...(audio.audioBase64 ? { audioBase64: audio.audioBase64 } : {}),
    mimeType: audio.mimeType, durationMs: audio.durationMs, stream: true,
    ...(options?.skipStyle ? { skipStyle: true } : {}),
  };
  if (!android) return parseVoiceStream(await localRequest(origin, 'transcribe', body, signal), callback);
  const requestId = crypto.randomUUID();
  let delivered = false;
  const listener = await gateway.addListener('voiceAsr', event => {
    if (event.requestId === requestId && !signal?.aborted && !delivered) {
      delivered = true;
      deliver(event, 'asr', callback);
    }
  });
  const cancel = () => { void gateway.cancelVoiceRequest({ requestId }).catch(() => {}); };
  try {
    signal?.throwIfAborted();
    signal?.addEventListener('abort', cancel, { once: true });
    const result = await gateway.voiceRequest({ gateway: origin, action: 'transcribe', requestId, body }) as StyledStage;
    signal?.throwIfAborted();
    if (!delivered) deliver({ ...result, stage: 'asr' }, 'asr', callback);
    deliver(result, 'styled', callback);
    return result;
  } finally {
    signal?.removeEventListener('abort', cancel);
    await listener.remove();
  }
}

export function submitVoiceFeedback(origin: string, body: VoiceFeedback) {
  void (async () => {
    if (android) {
      await gateway.voiceRequest({ gateway: origin, action: 'feedback', body });
    } else {
      await localRequest(origin, 'feedback', body, AbortSignal.timeout(10000));
    }
  })().catch(() => { /* A feedback failure must never block or retry sending. */ });
}

export type VoiceVersion = 'styled' | 'cleaned' | 'raw';
export type VoiceDraft = {
  result: Stage; prefix: string; text: string; version: VoiceVersion; edited: boolean; offerStyle: boolean;
};
export function recognized(draft: string, result: AsrStage): VoiceDraft {
  const prefix = draft && !/\s$/.test(draft) ? draft + '\n' : draft;
  return { prefix, result, text: prefix + result.cleanedText, version: 'cleaned', edited: false, offerStyle: false };
}
export function editVoiceDraft(state: VoiceDraft, text: string): VoiceDraft {
  return { ...state, text, edited: true };
}
export function switchVoiceVersion(state: VoiceDraft, version: VoiceVersion): VoiceDraft {
  const { result, prefix } = state;
  if (version === 'styled' && result.stage !== 'styled') return state;
  const value = version === 'raw' ? result.rawText :
    version === 'styled' && result.stage === 'styled' ? result.styledText : result.cleanedText;
  return { ...state, text: prefix + value, version, offerStyle: false, edited: false };
}
export function receiveStyle(state: VoiceDraft, result: StyledStage): VoiceDraft {
  const next = { ...state, result };
  if (state.edited || state.version !== 'cleaned') return { ...next, offerStyle: state.edited && result.styleSource !== 'rules-only' };
  return switchVoiceVersion(next, result.styleSource === 'rules-only' ? 'cleaned' : 'styled');
}
export function voiceFeedback(state: VoiceDraft, sent: string, provider: ProviderId, archiveAudio = getVoiceArchiveEnabled()): VoiceFeedback {
  const { rawText, cleanedText, clipId } = state.result;
  const styledText = state.result.stage === 'styled' ? state.result.styledText : cleanedText;
  return { ...(clipId ? { clipId } : {}), ...(archiveAudio === false ? { archiveAudio: false } : {}), rawText, cleanedText, styledText, finalText: sent, edited: sent !== styledText, provider };
}

export function encodeWav(samples: Float32Array): VoiceAudio {
  const size = samples.length;
  if (size < 16) throw Error('录音太短，请重试。');
  const bytes = new Uint8Array(44 + size * 2), view = new DataView(bytes.buffer);
  function label(offset: number, s: string) { bytes.set(new TextEncoder().encode(s), offset); }
  label(0, 'RIFF'); view.setUint32(4, bytes.length - 8, true); label(8, 'WAVEfmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true); view.setUint32(28, 32000, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  label(36, 'data'); view.setUint32(40, size * 2, true);
  for (let i = 0; i < size; i++) view.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, samples[i] * 32768)), true);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return { audioBase64: btoa(binary), mimeType: 'audio/wav', sampleRate: 16000, durationMs: Math.floor(size / 16) };
}

export type Recorder = { stop(): Promise<VoiceAudio>; cancel(): Promise<void> };
export async function startVoiceRecorder(level: (value: number) => void, limit: () => void,
  cancelled: () => void, signal: AbortSignal): Promise<Recorder> {
  if (android) {
    if ((await native.checkPermissions()).microphone !== 'granted' &&
        (await native.requestPermissions()).microphone !== 'granted') throw Error('请在系统设置中允许麦克风权限。');
    const handles: PluginListenerHandle[] = [];
    const release = async () => { await Promise.allSettled(handles.splice(0).map(item => item.remove())); };
    try {
      handles.push(await native.addListener('voiceLevel', event => level(event.level)));
      handles.push(await native.addListener('voiceLimit', limit));
      handles.push(await native.addListener('voiceCancelled', cancelled));
      signal.throwIfAborted();
      await native.start();
      return { stop: () => native.stop().finally(release), cancel: () => native.cancel().finally(release) };
    } catch (error) { await release(); throw error; }
  }
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw Error('当前浏览器无法录音，请使用安全连接或安卓应用。');
  const stream = await navigator.mediaDevices.getUserMedia({ audio: {
    channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true,
  } });
  const closeTracks = () => stream.getTracks().forEach(track => track.stop());
  let context: AudioContext | undefined, timer: number | undefined;
  const cleanup = () => {
    clearInterval(timer); closeTracks(); void context?.close().catch(() => {});
  };
  try {
    signal.throwIfAborted();
    const recorder = new MediaRecorder(stream), chunks: Blob[] = [];
    recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
    recorder.onerror = () => { cleanup(); cancelled(); };
    const audio = context = new AudioContext();
    const analyser = audio.createAnalyser();
    audio.createMediaStreamSource(stream).connect(analyser);
    const frame = new Float32Array(analyser.fftSize);
    timer = window.setInterval(() => {
      analyser.getFloatTimeDomainData(frame);
      level(Math.sqrt(frame.reduce((sum, v) => sum + v * v, 0) / frame.length));
    }, 80);
    recorder.start();
    return {
      async cancel() {
        if (recorder.state !== 'inactive') recorder.stop();
        cleanup();
      },
      async stop() {
        try {
          await new Promise<void>((resolve, reject) => {
            recorder.onstop = () => resolve();
            recorder.onerror = () => reject(Error('录音失败，请重试。'));
            recorder.stop();
          });
          closeTracks();
          const buffer = await audio.decodeAudioData(await new Blob(chunks).arrayBuffer());
          const offline = new OfflineAudioContext(1, Math.max(16, Math.ceil(buffer.duration * 16000)), 16000);
          const source = offline.createBufferSource();
          source.buffer = buffer; source.connect(offline.destination); source.start();
          return encodeWav((await offline.startRendering()).getChannelData(0));
        } finally { cleanup(); }
      },
    };
  } catch (error) { cleanup(); throw error; }
}
