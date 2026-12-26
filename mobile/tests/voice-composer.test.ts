import { afterEach, test, vi, expect } from 'vitest';
import { act, Children, isValidElement, type ReactNode } from 'react';
import { withProbe } from './with-probe';
import { Chat } from '../src/ui/Chat';
import * as voice from '../src/voice';

vi.mock('../src/voice', async original => ({
  ...await original<typeof import('../src/voice')>(),
  fetchVoiceStatus: vi.fn(), startVoiceRecorder: vi.fn(), transcribeVoiceStream: vi.fn(), submitVoiceFeedback: vi.fn(),
}));
afterEach(() => vi.resetAllMocks());

function fixture() {
  const send = vi.fn(async () => true);
  const props: Parameters<typeof Chat>[0] = {
    agents: [], link: { phase: 'connected' }, onHome() {}, onOpenDrawer() {},
    chat: {
      thread: { ref: { gateway: 'https://example.invalid', conversationId: 'a', provider: 'codex' },
        title: '合成测试', id: 'a', agent: 'codex', updatedAt: 0, state: 'idle' },
      ready: true, requests: [], messages: [], running: false, loading: false, loadingOlder: false, hasOlder: false,
      capabilities: { send: true, queue: false, steer: false, approve: false, stop: false },
    },
    actions: { send, stop() {}, answer() {}, loadOlder() {} },
  };
  const controls = new Map<string, { onClick(): void; disabled: boolean }>();
  const state = { text: '', type: (_text: string) => {}, labels: [] as string[] };
  function walk(nodes: ReactNode) {
    Children.forEach(nodes, node => {
      if (typeof node === 'string') state.labels.push(node);
      if (!isValidElement<Record<string, any>>(node)) return;
      const fields = node.props;
      if (node.type === 'button') controls.set(fields['aria-label'] ?? fields.children, fields);
      if (node.type === 'textarea') {
        state.text = fields.value;
        state.type = text => fields.onChange({ currentTarget: { value: text } });
      }
      walk(fields.children);
    });
  }
  function Probe() {
    controls.clear();
    state.labels = [];
    const conversation = Chat(props);
    walk(conversation.type(conversation.props));
    return null;
  }
  const click = (label: string) => act(async () => { controls.get(label)!.onClick(); });
  return { Probe, click, state, send, controls, props };
}

test('missing ASR leaves typing available, disconnected composer disables recording', async () => {
  const { Probe, click, state, props, controls } = fixture();
  vi.mocked(voice.fetchVoiceStatus).mockResolvedValue({ available: false } as voice.VoiceStatus);
  await withProbe(Probe, async () => {
    await act(() => state.type('原有草稿'));
    await click('语音输入');
    expect(state.labels.join('')).toContain('install-voice-runtime.ps1');
    expect(state.text).toBe('原有草稿');
    expect(voice.startVoiceRecorder).not.toHaveBeenCalled();
    props.link.phase = 'connecting';
    await act(() => state.type('原有草稿继续写'));
    expect(controls.get('语音输入')?.disabled).toBe(true);
  });
});

test('real composer keeps edits, switches versions and submits exactly once after a successful retry', async () => {
  const { Probe, click, state, send, controls } = fixture();
  const asr: voice.AsrStage = { stage: 'asr', rawText: '嗯，检查下 UI。', cleanedText: '检查下 UI。', asrMs: 4 };
  const styled: voice.StyledStage = { ...asr, stage: 'styled', styledText: '检查 UI。', styleSource: 'personal-lora', rewriteMs: 10, totalMs: 14 };
  vi.mocked(voice.fetchVoiceStatus).mockResolvedValue({ available: true } as voice.VoiceStatus);
  vi.mocked(voice.startVoiceRecorder).mockResolvedValue({
    stop: async () => voice.encodeWav(new Float32Array(160)), cancel: vi.fn(),
  });
  const delayed = Promise.withResolvers<voice.StyledStage>();
  vi.mocked(voice.transcribeVoiceStream).mockImplementation(async (_origin, _audio, deliver) => {
    deliver(asr);
    const result = await delayed.promise;
    deliver(result);
    return result;
  });
  await withProbe(Probe, async () => {
    await click('语音输入');
    await click('完成转写');
    expect(state.text).toBe(asr.cleanedText);
    expect(state.labels.join('')).toContain('已识别');
    await act(() => state.type('先保留我的编辑'));
    await act(async () => delayed.resolve(styled));
    expect(state.text).toBe('先保留我的编辑');
    expect(controls.has('应用风格版')).toBe(true);
    await click('应用风格版');
    expect(state.text).toBe(styled.styledText);
    await click('原话');
    expect(state.text).toBe(asr.rawText);
    await click('去语气词');
    expect(state.text).toBe(asr.cleanedText);
    await act(() => state.type('请检查 UI。'));
    send.mockRejectedValueOnce(new Error('offline'));
    await click('发送');
    expect(voice.submitVoiceFeedback).not.toHaveBeenCalled();
    expect(state.text).toBe('请检查 UI。');
    await click('发送');
    expect(voice.submitVoiceFeedback).toHaveBeenCalledExactlyOnceWith('https://example.invalid',
      { rawText: asr.rawText, cleanedText: asr.cleanedText, styledText: styled.styledText,
        finalText: '请检查 UI。', provider: 'codex', edited: true });
  });
});
