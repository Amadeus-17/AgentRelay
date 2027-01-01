import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { editVoiceDraft, fetchVoiceStatus, getVoiceArchiveEnabled, getVoiceStyleEnabled, receiveStyle, recognized, startVoiceRecorder, submitVoiceFeedback,
  switchVoiceVersion, transcribeVoiceStream, voiceFeedback, type Recorder, type VoiceDraft, type VoiceVersion } from '../voice';
import type { ConversationRef } from '../conversation-ref';
import { MicIcon, CloseVoiceIcon } from './icons';

type Phase = 'idle' | 'checking' | 'recording' | 'transcribing' | 'styling' | 'ready';

function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hours = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function useVoiceComposer(target: ConversationRef, enabled: boolean, draft: string, change: (value: string) => void) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [notice, setNotice] = useState('');
  const [result, setResult] = useState<VoiceDraft>();
  const [level, setLevel] = useState(0);
  const [seconds, setSeconds] = useState(0);
  const session = useRef<AbortController | null>(null);
  const recorder = useRef<Recorder | null>(null);
  const phaseRef = useRef<Phase>('idle');
  phaseRef.current = phase;
  const latest = useRef({ draft, change });
  const current = useRef<VoiceDraft | undefined>(undefined);
  const started = useRef(0);

  function save(state?: VoiceDraft) {
    current.current = state;
    setResult(state);
  }
  function edited(text: string) {
    latest.current.draft = text;
    if (current.current) save(editVoiceDraft(current.current, text));
  }
  useLayoutEffect(() => {
    latest.current = { draft, change };
    if (current.current && current.current.text !== draft) edited(draft);
  }, [draft, change]);

  function cancelWork() {
    session.current?.abort();
    session.current = null;
    const active = recorder.current;
    recorder.current = null;
    if (active) void active.cancel().catch(() => {});
  }
  function dismiss() {
    cancelWork();
    setNotice(''); setPhase('idle');
  }
  useLayoutEffect(() => () => cancelWork(), []);
  useEffect(() => {
    // Never abort an active local recording on a brief gateway reconnect flicker.
    if (!enabled && session.current && phaseRef.current !== 'recording') dismiss();
  }, [enabled]);
  useEffect(() => {
    if (phase !== 'recording') return;
    const timer = window.setInterval(() => {
      const elapsed = Math.floor((Date.now() - started.current) / 1000);
      setSeconds(elapsed);
    }, 250);
    return () => clearInterval(timer);
  }, [phase]);

  function apply(state: VoiceDraft) {
    save(state);
    if (!state.edited && latest.current.draft !== state.text) {
      latest.current.draft = state.text;
      latest.current.change(state.text);
    }
  }
  function select(version: VoiceVersion) {
    if (current.current) apply(switchVoiceVersion(current.current, version));
  }
  async function finish() {
    const active = recorder.current, controller = session.current;
    if (!active || !controller) return;
    recorder.current = null;
    setPhase('transcribing');
    const { signal } = controller;
    try {
      const audio = await active.stop();
      if (signal.aborted) return;
      const skipStyle = !getVoiceStyleEnabled();
      await transcribeVoiceStream(target.gateway, audio, event => {
        if (signal.aborted) return;
        if (event.stage === 'asr') {
          apply(recognized(latest.current.draft, event));
          setPhase(skipStyle ? 'ready' : 'styling');
        } else if (current.current) {
          apply(receiveStyle(current.current, event));
          setPhase('ready');
        }
      }, signal, { skipStyle });
    } catch {
      if (signal.aborted) return;
      setPhase(current.current ? 'ready' : 'idle');
      setNotice(current.current ? '风格转换中断，已保留识别结果。' : '未能转写，请检查录音或电脑端语音服务。');
    } finally { if (session.current === controller) session.current = null; }
  }
  async function begin() {
    if (!enabled || session.current) return;
    const controller = new AbortController();
    session.current = controller;
    const { signal } = controller;
    setPhase('checking'); setNotice(''); setLevel(0); setSeconds(0);
    try {
      const status = await fetchVoiceStatus(target.gateway);
      if (signal.aborted) return;
      if (!status.available) {
        dismiss();
        setNotice('电脑端尚未安装语音识别。请在电脑上运行 deploy/cloud-frp/windows/install-voice-runtime.ps1。');
        return;
      }
      const active = await startVoiceRecorder(
        value => { if (!signal.aborted) setLevel(Math.min(1, Math.sqrt(value * 3))); },
        () => { if (!signal.aborted) void finish(); },
        () => { if (!signal.aborted) dismiss(); }, signal);
      if (signal.aborted) { await active.cancel(); return; }
      recorder.current = active;
      started.current = Date.now();
      setPhase('recording');
    } catch (error) {
      if (signal.aborted) return;
      dismiss();
      setNotice(error instanceof Error && /[\u4e00-\u9fff]/.test(error.message) ? error.message : '无法开始录音，请检查麦克风权限和电脑连接。');
    }
  }

  function takeFeedback(text: string) {
    const snapshot = current.current;
    dismiss(); save(undefined);
    if (!snapshot || !text) return;
    const feedback = voiceFeedback(snapshot, text, target.provider, getVoiceArchiveEnabled(target.gateway));
    let sent = false;
    return {
      confirm() {
        if (sent) return;
        sent = true;
        submitVoiceFeedback(target.gateway, feedback);
      },
      restore() {
        if (!sent && !current.current && !session.current) {
          save(snapshot);
          setPhase('ready');
        }
      },
    };
  }

  const busy = phase !== 'idle' && phase !== 'ready';
  const mic = <button type="button" className="dd-voice-mic" aria-label="语音输入" title="语音输入"
    data-active={phase === 'recording'} disabled={!enabled || busy} onClick={() => void begin()}><MicIcon size={18} /></button>;
  const close = <button type="button" className="dd-voice-close" aria-label="关闭语音栏" onClick={dismiss}><CloseVoiceIcon size={15} /></button>;
  const choose = (key: VoiceVersion, label: string) => <button type="button" key={key}
    disabled={key === 'styled' && result?.result.stage !== 'styled'}
    aria-pressed={result?.version === key && !result.edited} onClick={() => select(key)}>{label}</button>;
  const bar = (notice || phase !== 'idle') && <div className="dd-voice-bar" role="group" aria-label="语音输入控制">
    {phase === 'recording' ? <>
      <span className="dd-voice-wave" aria-hidden="true">
        {[0.4, 0.78, 1, 0.7, 0.45].map((weight, i) =>
          <i key={i} style={{ height: 4 + 19 * level * weight }} />)}
      </span>
      <time>{formatDuration(seconds)}</time>
      <span className="dd-voice-fill" />
      <button type="button" onClick={dismiss}>取消</button>
      <button type="button" className="dd-voice-primary" onClick={() => void finish()}>完成转写</button>
    </> : <>
      {notice && <span className="dd-voice-fill" role="status">{notice}</span>}
      {busy && <span className="dd-voice-fill" role="status">{phase === 'checking' ? '正在准备录音…' :
        phase === 'transcribing' ? '正在识别…' : '已识别 · 正在转为你的手打风格…'}</span>}
      {phase === 'ready' && result?.result.stage === 'asr' &&
        <span className="dd-voice-fill" role="status">已识别，可直接编辑</span>}
      {phase === 'ready' && result?.result.stage === 'styled' && result.result.styleSource === 'rules-only' &&
        <span className="dd-voice-fill" role="status">{result.result.fallbackReason === 'style-disabled' ? '已识别并纠错，可直接编辑' : '已去语气词，保留识别内容'}</span>}
      {(phase === 'ready' || phase === 'styling') && result && <div className="dd-voice-tabs">
        {result.result.stage === 'styled' && result.result.fallbackReason === 'style-disabled'
          ? <>{choose('cleaned', '清理纠错')}{choose('raw', '原话')}</>
          : <>{choose('styled', result.offerStyle ? '应用风格版' : '风格版')}{choose('cleaned', '去语气词')}{choose('raw', '原话')}</>}
      </div>}
      {close}
    </>}
  </div>;
  return { bar, mic, edited, takeFeedback };
}
