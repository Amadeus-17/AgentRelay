import { registerPlugin } from '@capacitor/core';
import { createRoot } from 'react-dom/client';
import { useEffect, useRef, useState } from 'react';
import type { ClaudeMessage, ClaudePermissionRequest } from '../../gateway/src/shared/claude';
import { claudeMessage } from './claude-contract';
import { type DraftImage, discardDraftImages, importDraftImages, claudeImageAttachments, maxClaudeImages } from './codex-images';
import { Chat } from './ui/Chat';
import type { ChatActions, ChatModel } from './ui/types';
import './ui/ui.css';
import './desktop-lab.css';

type Mode = 'desktop' | 'managed';
interface State {
  id: string; controls?: boolean; status: 'running' | 'waiting' | 'idle' | 'error' | 'confirming';
  source?: 'mobile' | 'desktop'; switched?: string;
  model: string; observed?: string; running?: string; models?: string[];
  items: ClaudeMessage[]; requests: ClaudePermissionRequest[];
}
interface Reply { ok: boolean; data?: State; status?: string }
const usb = registerPlugin<{ request(body: Record<string, unknown>): Promise<Reply> }>('UsbLab');
const origin = 'usb://agentrelay-test';
const label = (model?: string) => model?.replace(/^claude-/, '').replace(/-(\d+)-(\d+)$/, ' $1.$2')
  .replace(/^[a-z]/, a => a.toUpperCase()) || '跟随桌面';
const errorText = (e: unknown) => e instanceof Error ? e.message : '操作结果未确认，请核对原会话。';

async function sampleImage() {
  const el = document.createElement('canvas');
  el.width = 480; el.height = 100;
  const ctx = el.getContext('2d')!;
  const palette = ['red', 'magenta', 'yellow', 'blue', 'black', 'green'];
  const order: string[] = [];
  while (palette.length) {
    const [name] = palette.splice(Math.floor(Math.random() * palette.length), 1);
    ctx.fillStyle = name;
    ctx.fillRect(order.length * 80, 0, 80, 100);
    order.push(name);
  }
  const png = await new Promise<Blob>((resolve, reject) => el.toBlob(blob => blob ? resolve(blob) : reject(), 'image/png'));
  return { png, order };
}

function Lab() {
  const [mode, setMode] = useState<Mode>('desktop');
  const [state, setState] = useState<State>();
  const [online, setOnline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [sample, setSample] = useState<string[]>([]);
  const [images, setImages] = useState<DraftImage[]>([]);
  const [draft, setDraft] = useState('');
  const epoch = useRef(0);
  const lock = useRef(false);
  const readId = useRef(0);
  const direct = mode === 'desktop';
  const id = state?.id ?? mode;
  const ref = { provider: 'claude' as const, gateway: origin, conversationId: id };
  const idle = online && state?.status === 'idle';
  const active = state?.status === 'running' || state?.status === 'waiting';
  const model = label(state?.model);
  async function read() {
    const rev = ++readId.current, current = epoch.current;
    try {
      const reply = await usb.request({ mode, action: 'state' });
      if (current !== epoch.current || rev !== readId.current) return;
      if (!reply.ok || !reply.data) throw Error();
      setState(old => JSON.stringify(old) === JSON.stringify(reply.data) ? old : reply.data); setOnline(true);
    } catch { if (current === epoch.current && rev === readId.current) setOnline(false); }
  }
  useEffect(() => {
    let alive = true, timer = 0;
    async function tick() {
      if (!document.hidden && !lock.current) await read();
      if (alive) timer = window.setTimeout(tick, 1100);
    }
    const resume = () => { if (!document.hidden) void read(); };
    document.addEventListener('visibilitychange', resume);
    void tick();
    return () => { alive = false; clearTimeout(timer); document.removeEventListener('visibilitychange', resume); };
  }, [mode]);
  function change(next: Mode) {
    if (mode === next || lock.current) return;
    if (draft || images.length) { setError('请先处理当前草稿，再切换会话。'); return; }
    epoch.current++; setOnline(false); setState(undefined); setError(''); setSample([]); setMode(next);
  }
  async function act(action: string, body: Record<string, unknown>) {
    if (lock.current || !online || !state) return false;
    const opId = crypto.randomUUID();
    setError(''); lock.current = true; setBusy(true); readId.current++;
    try {
      const result = await usb.request({ mode, sessionId: id, opId, action, ...body });
      if (!result.ok) throw new Error('未确认执行结果，请核对原会话。不会自动重发。');
      return true;
    } catch (e) { setError(errorText(e)); return false; }
    finally { await read(); lock.current = false; setBusy(false); }
  }
  async function sampleSend(askRead = false) {
    const { png, order } = await sampleImage();
    setSample(order);
    const files = await importDraftImages(origin, id, [new File([png], 'test.png', { type: 'image/png' })], 1, 'claude');
    try {
      await act('send', { askRead, text: 'AgentRelay vision test. Use the new image once. If denied, do not retry and reply only DENIED. Otherwise reply only VISION and the six stripe colors from left to right in English.',
        images: await claudeImageAttachments(origin, id, files) });
    } finally { await discardDraftImages(files, ref); }
  }
  const control = !direct || Boolean(state?.controls);
  const actions: ChatActions = {
    refresh: () => void read(), loadOlder() {}, draftChanged: setDraft, reportError: err => setError(errorText(err)),
    async send(text, how) {
      if (!idle || how !== 'idle' || (!text.trim() && !images.length)) return false;
      const payload = await claudeImageAttachments(origin, id, images);
      if (!await act('send', { text, images: payload })) return false;
      setImages([]); void discardDraftImages(images, ref); return true;
    },
    async addImages(files) {
      const added = await importDraftImages(origin, id, files, maxClaudeImages - images.length, 'claude');
      setImages(old => [...old, ...added]);
    },
    removeImage(key) {
      void discardDraftImages(images.filter(i => i.id === key), ref);
      setImages(old => old.filter(i => i.id !== key));
    },
    stop() { if (control && state?.running) void act('stop', { turn: state.running }); },
    answer() {},
    async respondClaude(requestId: string, allow: boolean) {
      if (control && state?.requests.some(r => r.id === requestId)) await act('respond', { requestId, allow, turn: state.running });
    },
    ...(!direct ? {
      async selectNextModel(model: string) { if (idle) await act('model', { model }); },
    } : {}),
  };
  const chat: ChatModel = {
    thread: { id, ref, agent: 'claude', title: direct ? '桌面原会话' : '独立测试会话', project: 'AgentRelay 实验版', updatedAt: 0,
      state: state?.status === 'confirming' ? 'running' : state?.status ?? 'unknown' },
    model, messages: state?.items.map(claudeMessage) ?? [], hasOlder: false, loadingOlder: false,
    running: active, stopLabel: '停止', ready: online, working: busy, loading: !state, showUsage: false, requests: [], draft,
    imageOrigin: origin, draftImages: images, error: error || (!online ? '等待 USB 测试服务…' : undefined),
    claude: { connection: mode, requests: state?.requests ?? [], permissionMode: 'default', settingsEnabled: !direct && !!idle,
      requiresHandoff: false, handoffConfirmed: false },
    notice: state?.status === 'confirming' ? '已提交，等待原会话确认。' :
      direct ? (control ? (state?.status === 'waiting' && !state.requests.length ? '此请求需在桌面处理。' :
        state?.running ? (state.source === 'desktop' ? '电脑发起 · 停止只针对当前任务' : '手机发起 · 停止只针对当前任务') :
        state?.switched && state.switched !== state.model ? '桌面已选择 ' + label(state.switched) + '，等待下轮验证' :
        '跟随桌面模型 · 支持单次命令审批和停止') : '跟随桌面模型。审批和停止请在电脑操作。') :
        state?.observed ? '上次回复使用 ' + label(state.observed) : '仅操作独立测试会话',
    nextModel: direct ? undefined : { label: model, selected: state?.model, options: (state?.models ?? []).map(m => ({ id: m, label: label(m) })) },
    capabilities: { send: !!idle, queue: false, steer: false, stop: control && !!state?.running, approve: control },
  };
  const disabled = !idle || busy || Boolean(draft || images.length);
  return <div className="dd-app ar-lab">
    <nav><button aria-pressed={direct} onClick={() => change('desktop')}>桌面原会话</button>
      <button aria-pressed={!direct} onClick={() => change('managed')}>独立测试会话</button></nav>
    <aside>
      <button disabled={disabled} onClick={() => void sampleSend().catch(e => setError(errorText(e)))}>测图片</button>
      <button disabled={disabled} onClick={() => void act('send', { text: 'AgentRelay phone test. Reply only PHONE-OK. No tools.' })}>测文字</button>
      {direct && control && <button disabled={disabled} onClick={() => void sampleSend(true).catch(e => setError(errorText(e)))}>测读图</button>}
      {direct && control && <button disabled={disabled} onClick={() => {
        const tag = 'AR-' + crypto.randomUUID().slice(0, 8);
        void act('send', { text: 'AgentRelay one-command approval test ' + tag +
          '. In this disposable test only, request Bash once to run exactly: printf ' + tag +
          ' . The dot after the space is punctuation. Do not use any other command or tool. On denial answer DENIED and do not retry. Otherwise report only the output.' });
      }}>测命令</button>}
      {!direct && <button disabled={disabled} onClick={() => void act('send', { text: 'Use Write once to create approval-test.txt in the current working directory with exactly AR-APPROVED (no newline). This is a disposable approval test. If refused do not retry. No other tool or file. Report the result in Chinese.' })}>测审批</button>}
      {control && <button disabled={disabled} onClick={() => void act('send', { text: 'AgentRelay cancellation test. No tools. Write 180 numbered lines: test N end of line. Finish with ALL-DONE.' })}>长回复</button>}
    </aside>
    {sample.length > 0 && <div className="ar-sample">{sample.map(c => <span key={c} style={{ background: c }} />)}</div>}
    <Chat chat={chat} actions={actions} agents={[{ id: 'claude', name: 'Claude', available: online, link: { state: online ? 'ready' : 'offline' },
      activity: { running: active ? 1 : 0, waiting: state?.requests.length ?? 0 } }]} link={{ phase: online ? 'connected' : 'offline', via: 'USB' }}
      onOpenDrawer={() => change(direct ? 'managed' : 'desktop')} onHome={() => change('desktop')} />
  </div>;
}
createRoot(document.getElementById('root')!).render(<Lab />);
