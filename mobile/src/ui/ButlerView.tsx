import { useEffect, useRef, useState } from 'react';
import {
  useButler,
  useButlerAvatarPack,
  useButlerSpeech,
  type ButlerActionProposal,
  type ButlerBrainMode,
  type ButlerMood,
  type ButlerProvider,
  type ButlerThreadCard,
} from '../butler';
import type { ConversationRef } from '../conversation-ref';
import { startVoiceRecorder, transcribeVoiceStream, type Recorder } from '../voice';
import { ButlerAvatar } from './ButlerAvatar';
import { AgentGlyph, ChevronLeft, MicIcon, RefreshIcon, SendIcon } from './icons';
import { relativeTime } from './format';
import './butler.css';

function useButlerVoice(origin: string | undefined, connected: boolean, onResult: (text: string) => void) {
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [error, setError] = useState('');
  const recorderRef = useRef<Recorder | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const timerRef = useRef<number | undefined>(undefined);

  useEffect(() => () => {
    window.clearInterval(timerRef.current);
    abortRef.current?.abort();
    void recorderRef.current?.cancel().catch(() => {});
  }, []);

  const stop = async () => {
    const rec = recorderRef.current;
    if (!rec || !origin) return;
    recorderRef.current = null;
    window.clearInterval(timerRef.current);
    setRecording(false);
    setTranscribing(true);
    setError('');
    try {
      const audio = await rec.stop();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      let latest = '';
      await transcribeVoiceStream(origin, audio, stage => {
        latest = stage.stage === 'styled' ? stage.styledText : stage.cleanedText;
      }, ctrl.signal, { skipStyle: true });
      if (latest.trim()) onResult(latest.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : '语音识别失败。');
    } finally {
      abortRef.current = null;
      setTranscribing(false);
    }
  };

  const start = async () => {
    if (!origin || !connected || recording || transcribing) return;
    setError('');
    setElapsedSec(0);
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    try {
      const rec = await startVoiceRecorder(() => {}, () => { void stop(); }, () => { setRecording(false); }, ctrl.signal);
      recorderRef.current = rec;
      setRecording(true);
      const startedAt = Date.now();
      timerRef.current = window.setInterval(() => setElapsedSec(Math.floor((Date.now() - startedAt) / 1000)), 500);
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法开启录音。');
    }
  };

  const mins = String(Math.floor(elapsedSec / 60)).padStart(2, '0');
  const secs = String(elapsedSec % 60).padStart(2, '0');
  return { recording, transcribing, durationLabel: `${mins}:${secs}`, error, start, stop };
}

const providerNames: Record<ButlerProvider, string> = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  claude: 'Claude',
  chatgpt: 'ChatGPT',
};

function ProposalCard({
  proposal,
  onConfirm,
  onCancel,
  onOpenConversation,
}: {
  proposal: ButlerActionProposal;
  onConfirm: (input: {
    planId: string;
    text: string;
    conversationId?: string;
    projectId?: string;
    cwd?: string;
    wslPath?: string;
  }) => Promise<void>;
  onCancel: (planId: string) => Promise<void>;
  onOpenConversation: (provider: ButlerProvider, conversationId: string) => void;
}) {
  const [text, setText] = useState(proposal.text);
  const [selectedId, setSelectedId] = useState(proposal.conversationId ?? proposal.projectId ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const selectedCandidate = proposal.candidates?.find(c => (c.conversationId ?? c.projectId) === selectedId);
  const locked = proposal.status !== 'pending';

  return <div className="dd-butler-proposal" data-status={proposal.status}>
    <div className="dd-butler-proposal-head">
      <span className="dd-butler-proposal-badge">
        <AgentGlyph agent={proposal.provider} size={14} />
        {providerNames[proposal.provider]} · {proposal.action === 'create' ? '新开对话' : '接续老对话'}
      </span>
      <span className="dd-butler-proposal-state">
        {proposal.status === 'pending' ? '待你确认'
          : proposal.status === 'dispatched' ? '已派发'
          : proposal.status === 'cancelled' ? '已取消'
          : proposal.status === 'expired' ? '已过期'
          : proposal.status === 'dispatching' ? '派发中…' : '派发失败'}
      </span>
    </div>

    {proposal.warning && <p className="dd-butler-proposal-warn">{proposal.warning}</p>}

    {proposal.candidates && proposal.candidates.length > 0 ? (
      <label className="dd-butler-proposal-field">
        <span>{proposal.action === 'create' ? '选择项目目录' : '选择目标对话'}</span>
        <select disabled={locked || busy} value={selectedId} onChange={e => setSelectedId(e.target.value)}>
          {proposal.candidates.map(c => {
            const key = c.conversationId ?? c.projectId ?? c.title;
            return <option key={key} value={key}>
              {c.title}{c.project && c.project !== c.title ? ` (${c.project})` : ''}
            </option>;
          })}
        </select>
      </label>
    ) : (
      <div className="dd-butler-proposal-target">
        目标：{proposal.action === 'create'
          ? (proposal.projectName || proposal.cwd || proposal.wslPath || '默认项目')
          : (proposal.conversationTitle || proposal.conversationId || '未指定会话')}
      </div>
    )}

    <textarea
      className="dd-butler-proposal-text"
      rows={3}
      disabled={locked || busy}
      value={text}
      onChange={e => setText(e.target.value)}
      placeholder="将发送给目标 Agent 的消息正文"
    />

    {err && <p className="dd-butler-pack-err">{err}</p>}

    {proposal.receipt && (
      <div className="dd-butler-receipt" data-ok={proposal.receipt.ok ? 'true' : 'false'}>
        <span>{proposal.receipt.message}</span>
        {proposal.receipt.ok && proposal.receipt.conversationId && (
          <button type="button" className="dd-butler-open-btn"
            onClick={() => onOpenConversation(proposal.provider, proposal.receipt!.conversationId!)}>
            打开该对话 →
          </button>
        )}
      </div>
    )}

    {proposal.status === 'pending' && (
      <div className="dd-butler-proposal-actions">
        <button type="button" className="dd-butler-btn-secondary" disabled={busy}
          onClick={() => { setBusy(true); void onCancel(proposal.planId).finally(() => setBusy(false)); }}>
          取消
        </button>
        <button type="button" className="dd-butler-btn-primary" disabled={busy || !text.trim()}
          onClick={() => {
            setBusy(true);
            setErr('');
            void onConfirm({
              planId: proposal.planId,
              text: text.trim(),
              ...(proposal.action === 'continue'
                ? { conversationId: selectedCandidate?.conversationId ?? (selectedId || proposal.conversationId) }
                : {
                  projectId: selectedCandidate?.projectId ?? (selectedId || proposal.projectId),
                  ...(selectedCandidate?.cwd ?? proposal.cwd ? { cwd: selectedCandidate?.cwd ?? proposal.cwd } : {}),
                  ...(selectedCandidate?.wslPath ?? proposal.wslPath ? { wslPath: selectedCandidate?.wslPath ?? proposal.wslPath } : {}),
                }),
            }).catch(e => setErr(e instanceof Error ? e.message : '派发失败')).finally(() => setBusy(false));
          }}>
          {busy ? '正在派发…' : '确认派发'}
        </button>
      </div>
    )}
  </div>;
}

type OverviewTab = 'approvals' | 'running' | 'recentCompleted' | 'attention';

export function ButlerView({
  origin,
  connected,
  onBack,
  onOpenConversation,
}: {
  origin: string | undefined;
  connected: boolean;
  onBack: () => void;
  onOpenConversation: (ref: ConversationRef) => void;
}) {
  const butler = useButler(origin, connected);
  const speech = useButlerSpeech();
  const avatar = useButlerAvatarPack();
  const [input, setInput] = useState('');
  const [brainMode, setBrainMode] = useState<ButlerBrainMode>('auto');
  const [openTab, setOpenTab] = useState<OverviewTab | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const voice = useButlerVoice(origin, connected, text => {
    setInput(prev => prev ? `${prev}\n${text}` : text);
  });

  const turns = butler.state?.turns ?? [];
  const overview = butler.state?.overview;
  const config = butler.state?.config;

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [turns.length, butler.asking]);

  const lastAssistant = [...turns].reverse().find(t => t.role === 'assistant');
  const mood: ButlerMood = voice.recording ? 'listening'
    : butler.asking ? 'thinking'
    : (overview?.sections.approvals.length ?? 0) > 0 ? 'alert'
    : lastAssistant?.mood ?? 'idle';

  const brainLabel = brainMode === 'antigravity' ? 'Antigravity 锁定'
    : brainMode === 'claude' ? 'Claude Opus 锁定'
    : lastAssistant?.brain === 'antigravity' ? '自动 · 上轮 Antigravity'
    : lastAssistant?.brain === 'claude' ? `自动 · Claude ${lastAssistant.effort ?? 'low'}`
    : '自动 · Claude / AG';

  const jump = (provider: ButlerProvider, conversationId: string) => {
    if (!origin) return;
    void speech.stop();
    onOpenConversation({ gateway: origin, provider, conversationId });
  };

  const send = async (overrideText?: string, overrideMode?: ButlerBrainMode) => {
    const text = (overrideText ?? input).trim();
    if (!text || butler.asking) return;
    void speech.stop();
    if (!overrideText) setInput('');
    const reply = await butler.ask(text, overrideMode ?? brainMode);
    if (reply && config?.ttsEnabled && speech.available) {
      void speech.speak(reply.id, reply.text);
    }
  };

  const tabCounts: Array<[OverviewTab, string, ButlerThreadCard[]]> = [
    ['approvals', '待审批', overview?.sections.approvals ?? []],
    ['running', '运行中', overview?.sections.running ?? []],
    ['recentCompleted', '近24h', overview?.sections.recentCompleted ?? []],
    ['attention', '需核对', overview?.sections.attention ?? []],
  ];

  const expandedCards = openTab ? (overview?.sections[openTab] ?? []) : [];

  return <div className="dd-butler-page">
    <header className="dd-butler-head">
      <button type="button" className="dd-icon-btn" aria-label="返回工作台" onClick={() => { void speech.stop(); onBack(); }}>
        <ChevronLeft />
      </button>
      <div className="dd-butler-head-title">
        <strong>Amadeus 管家</strong>
        <small>
          {overview ? `已索引 ${overview.indexedConversations} 对话 · ${overview.indexedMessages} 片段` : '正在加载索引…'}
        </small>
      </div>
      <div className="dd-butler-head-tools">
        <button type="button" className="dd-butler-mini-btn"
          onClick={() => avatar.setShellEnabled(!avatar.shellEnabled)}>
          {avatar.shellEnabled ? '极简' : 'Amadeus'}
        </button>
        {speech.available && (
          <button type="button" className="dd-butler-mini-btn"
            data-active={config?.ttsEnabled ? 'true' : undefined}
            onClick={() => void butler.updateConfig({ ttsEnabled: !config?.ttsEnabled })}>
            {config?.ttsEnabled ? '播报:开' : '播报:关'}
          </button>
        )}
        <button type="button" className="dd-icon-btn" aria-label="刷新四端索引" disabled={butler.loading}
          onClick={() => void butler.load(true)}>
          <RefreshIcon size={16} />
        </button>
      </div>
    </header>

    {avatar.shellEnabled && (
      <ButlerAvatar
        mood={mood}
        brainLabel={brainLabel}
        speaking={Boolean(speech.speakingId)}
        mouthPulse={speech.mouthPulse}
        personaEnabled={config?.personaEnabled ?? true}
        pack={avatar.pack}
        onImportImage={avatar.importImage}
        onClearPack={avatar.clearPack}
        onTogglePersona={() => void butler.updateConfig({ personaEnabled: !(config?.personaEnabled ?? true) })}
      />
    )}

    <div className="dd-butler-tabs">
      {tabCounts.map(([key, label, items]) => (
        <button key={key} type="button" className="dd-butler-tab"
          data-open={openTab === key ? 'true' : undefined}
          data-alert={key === 'approvals' && items.length > 0 ? 'true' : undefined}
          onClick={() => setOpenTab(prev => prev === key ? null : key)}>
          <span>{label}</span>
          <b>{items.length}</b>
        </button>
      ))}
    </div>

    {openTab && (
      <div className="dd-butler-drawer-cards">
        {expandedCards.length ? expandedCards.map(card => (
          <button key={`${card.provider}:${card.conversationId}`} type="button" className="dd-butler-overview-row"
            onClick={() => jump(card.provider, card.conversationId)}>
            <AgentGlyph agent={card.provider} size={15} />
            <span className="dd-butler-overview-main">
              <strong>{card.title}</strong>
              <small>{card.project ? `${card.project} · ` : ''}{card.summary || relativeTime(Date.parse(card.updatedAt) || Date.now())}</small>
            </span>
          </button>
        )) : <div className="dd-butler-empty-mini">这一栏当前没有需要处理的会话。</div>}
      </div>
    )}

    <div className="dd-butler-messages" ref={listRef}>
      {turns.length === 0 && (
        <div className="dd-butler-welcome">
          <p><strong>我是你的 Amadeus 总管家。</strong></p>
          <p>日常汇总、查历史对话与跨端派单固定走同一条隐藏 <code>Claude Opus 5.6</code> 会话（普通问题 <code>low</code> / 实验查证 <code>medium</code>），大模型科研问题自动切到唯一隐藏 <code>Antigravity</code> 会话，绝不污染你的日常列表。</p>
          <div className="dd-butler-quick-chips">
            {['汇总今天所有对话的进展和卡点', '现在有没有正在等我审批的任务？', '帮我查一下最近实验的关键结果', '帮我在 Codex 新开一个对话'].map(q => (
              <button key={q} type="button" className="dd-butler-chip" onClick={() => void send(q)}>
                {q}
              </button>
            ))}
          </div>
        </div>
      )}

      {turns.map((turn, idx) => (
        <article key={turn.id} className="dd-butler-msg" data-role={turn.role}>
          {turn.role === 'assistant' && (
            <div className="dd-butler-msg-head">
              <span className="dd-butler-brain-tag" data-brain={turn.brain}>
                {turn.brain === 'antigravity' ? 'Antigravity' : `Claude · ${turn.effort ?? 'low'}`}
              </span>
              {turn.routeReason && <span className="dd-butler-route-note">{turn.routeReason}</span>}
              <span className="dd-butler-msg-tools">
                {speech.available && (
                  <button type="button" className="dd-butler-tiny-link"
                    onClick={() => void speech.speak(turn.id, turn.text)}>
                    {speech.speakingId === turn.id ? '停止' : '朗读'}
                  </button>
                )}
                {idx > 0 && turns[idx - 1]?.role === 'user' && (
                  <button type="button" className="dd-butler-tiny-link" disabled={butler.asking}
                    onClick={() => void send(turns[idx - 1]!.text, turn.brain === 'antigravity' ? 'claude' : 'antigravity')}>
                    改用{turn.brain === 'antigravity' ? 'Claude' : 'AG'}
                  </button>
                )}
              </span>
            </div>
          )}

          <div className="dd-butler-msg-body">{turn.text}</div>

          {turn.citations && turn.citations.length > 0 && (
            <div className="dd-butler-citations">
              {turn.citations.map(cit => (
                <button key={cit.id} type="button" className="dd-butler-cit"
                  onClick={() => jump(cit.provider, cit.conversationId)}>
                  <span className="dd-butler-cit-top">
                    <b>[{cit.id}]</b>
                    <span>{providerNames[cit.provider]} · {cit.title}</span>
                  </span>
                  <span className="dd-butler-cit-excerpt">“{cit.excerpt}”</span>
                </button>
              ))}
            </div>
          )}

          {turn.proposal && (
            <ProposalCard
              proposal={turn.proposal}
              onConfirm={async patch => { await butler.confirmPlan(patch); }}
              onCancel={butler.cancelPlan}
              onOpenConversation={jump}
            />
          )}
        </article>
      ))}

      {butler.asking && (
        <div className="dd-butler-thinking">
          正在检索四端记录并交由 {brainMode === 'antigravity' ? 'Antigravity' : brainMode === 'claude' ? 'Claude Opus 5.6' : '自动分脑引擎'} 分析…
        </div>
      )}
      {butler.error && <p className="dd-notice" data-tone="error">{butler.error}</p>}
      {voice.error && <p className="dd-notice" data-tone="error">{voice.error}</p>}
    </div>

    <footer className="dd-butler-composer">
      <div className="dd-butler-mode-bar">
        {([['auto', '自动路由'], ['claude', 'Claude'], ['antigravity', 'Antigravity']] as Array<[ButlerBrainMode, string]>).map(([m, label]) => (
          <button key={m} type="button" className="dd-butler-mode-pill" data-active={brainMode === m ? 'true' : undefined}
            onClick={() => setBrainMode(m)}>
            {label}
          </button>
        ))}
        {turns.length > 0 && (
          <button type="button" className="dd-butler-clear-btn" disabled={butler.asking}
            onClick={() => { if (window.confirm('清空管家对话并重置底层单会话上下文？不会影响其他四端对话。')) void butler.clearHistory(); }}>
            清空
          </button>
        )}
      </div>
      <div className="dd-butler-input-row">
        <button type="button" className="dd-butler-mic-btn"
          data-recording={voice.recording ? 'true' : undefined}
          disabled={!connected || voice.transcribing}
          aria-label={voice.recording ? '停止录音' : '语音输入'}
          onClick={() => { void speech.stop(); void (voice.recording ? voice.stop() : voice.start()); }}>
          <MicIcon size={18} />
        </button>
        <textarea
          className="dd-butler-textarea"
          rows={1}
          value={input}
          disabled={!connected || butler.asking}
          placeholder={voice.recording ? `正在录音 ${voice.durationLabel}… 再点结束` : voice.transcribing ? '正在识别语音…' : '向 Amadeus 提问，或指令开新/续老对话…'}
          onChange={e => setInput(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button type="button" className="dd-butler-send-btn" disabled={!connected || butler.asking || !input.trim()}
          aria-label="发送" onClick={() => void send()}>
          <SendIcon size={17} />
        </button>
      </div>
    </footer>
  </div>;
}
