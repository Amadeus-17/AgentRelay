import { useDarkChrome } from '../theme';
import { useEffect, useRef, useState } from 'react';
import {
  useButler,
  type ButlerActionProposal,
  type ButlerBrainMode,
  type ButlerMood,
  type ButlerProvider,
  type ButlerThreadCard,
} from '../butler';
import {
  VOICE_CLIP_SLOTS,
  useAmadeusVoiceClips,
  type SyncedVoicePack,
  type VoiceClipSlot,
} from '../butler-audio';
import type { ConversationRef } from '../conversation-ref';
import { startVoiceRecorder, transcribeVoiceStream, type Recorder } from '../voice';
import { Live2dStage } from './Live2dStage';
import { AgentGlyph, ChevronLeft, MicIcon, RefreshIcon, SendIcon } from './icons';
import { relativeTime } from './format';

const providerNames: Record<ButlerProvider, string> = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  claude: 'Claude',
  chatgpt: 'ChatGPT',
};

function useButlerVoiceInput(origin: string | undefined, connected: boolean, onResult: (text: string) => void) {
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

type DrawerMode = null | 'overview' | 'history' | 'clips';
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
  useDarkChrome();
  const butler = useButler(origin, connected);
  const mouthLevelRef = useRef(0);
  const [voicePack, setVoicePack] = useState<SyncedVoicePack>({});
  const clips = useAmadeusVoiceClips(level => { mouthLevelRef.current = level; }, voicePack);

  const [input, setInput] = useState('');
  const [brainMode, setBrainMode] = useState<ButlerBrainMode>('auto');
  const [bubbleOpen, setBubbleOpen] = useState(true);
  const [drawer, setDrawer] = useState<DrawerMode>(null);
  const [overviewTab, setOverviewTab] = useState<OverviewTab>('approvals');
  const [typedLen, setTypedLen] = useState(0);
  const [clipNotice, setClipNotice] = useState('');
  const clipInputRef = useRef<HTMLInputElement>(null);
  const clipSlotRef = useRef<VoiceClipSlot | undefined>(undefined);
  const greetedRef = useRef(false);

  const voice = useButlerVoiceInput(origin, connected, text => {
    setInput(prev => prev ? `${prev}\n${text}` : text);
  });

  const turns = butler.state?.turns ?? [];
  const overview = butler.state?.overview;
  const config = butler.state?.config;
  const lastAssistant = [...turns].reverse().find(t => t.role === 'assistant');
  const lastUserBeforeAssistant = lastAssistant
    ? turns[turns.findIndex(t => t.id === lastAssistant.id) - 1]
    : undefined;

  // Play greeting or approval_alert clip once on entry if clips are loaded.
  useEffect(() => {
    if (greetedRef.current || !overview || clips.totalClips === 0) return;
    greetedRef.current = true;
    const slot: VoiceClipSlot = overview.sections.approvals.length > 0 ? 'approval_alert' : 'greeting';
    void clips.play(slot);
  }, [overview, clips]);

  // Smooth typewriter effect for the active side bubble (never replays when revisiting old text).
  const lastAnimatedId = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!lastAssistant) { setTypedLen(0); return; }
    if (lastAnimatedId.current === undefined) {
      // Initial mount: show existing latest reply immediately without re-typing old history.
      lastAnimatedId.current = lastAssistant.id;
      setTypedLen(lastAssistant.text.length);
      return;
    }
    if (lastAnimatedId.current === lastAssistant.id) return;
    lastAnimatedId.current = lastAssistant.id;
    setTypedLen(0);
    const total = lastAssistant.text.length;
    const step = Math.max(2, Math.ceil(total / 42));
    const timer = window.setInterval(() => {
      setTypedLen(prev => {
        if (prev + step >= total) {
          window.clearInterval(timer);
          return total;
        }
        return prev + step;
      });
    }, 28);
    return () => window.clearInterval(timer);
  }, [lastAssistant?.id, lastAssistant?.text]);

  const bubbleTyping = Boolean(lastAssistant && typedLen < lastAssistant.text.length);

  const mood: ButlerMood = voice.recording ? 'listening'
    : butler.asking ? 'thinking'
    : clips.playingSlot || bubbleTyping ? 'speaking'
    : (overview?.sections.approvals.length ?? 0) > 0 ? 'alert'
    : lastAssistant?.mood ?? 'idle';

  const jump = (provider: ButlerProvider, conversationId: string) => {
    if (!origin) return;
    clips.stop();
    onOpenConversation({ gateway: origin, provider, conversationId });
  };

  const send = async (overrideText?: string, overrideMode?: ButlerBrainMode) => {
    const text = (overrideText ?? input).trim();
    if (!text || butler.asking) return;
    setBubbleOpen(true);
    setDrawer(null);
    if (!overrideText) setInput('');
    void clips.play('thinking');
    const reply = await butler.ask(text, overrideMode ?? brainMode);
    if (reply) {
      if (reply.proposal) void clips.play('dispatch_ready');
      else if (reply.mood === 'uncertain' || reply.mood === 'alert') void clips.play('reply_uncertain');
      else if (reply.brain === 'antigravity' || reply.effort === 'medium') void clips.play('reply_experiment');
      else void clips.play('reply_normal');
    }
  };

  const tabCounts: Array<[OverviewTab, string, ButlerThreadCard[]]> = [
    ['approvals', '待审批', overview?.sections.approvals ?? []],
    ['running', '运行中', overview?.sections.running ?? []],
    ['recentCompleted', '近24h', overview?.sections.recentCompleted ?? []],
    ['attention', '需核对', overview?.sections.attention ?? []],
  ];

  const activeText = lastAssistant ? lastAssistant.text.slice(0, typedLen) : '';
  const pendingCount = overview?.sections.approvals.length ?? 0;
  const runningCount = overview?.sections.running.length ?? 0;

  return <div className="dd-amadeus-root" data-theme="dark">
    {/* Full-Screen Authentic Steins;Gate 0 Amadeus Live2D Stage */}
    <Live2dStage
      origin={origin}
      connected={connected}
      mood={mood}
      mouthLevelRef={mouthLevelRef}
      bubbleTyping={bubbleTyping}
      bubbleOpen={bubbleOpen}
      onVoicePackReady={setVoicePack}
      onTapCharacter={() => { void clips.play('tap'); }}
    />

    {/* Top Translucent Amadeus HUD Bar */}
    <header className="dd-amadeus-hud">
      <button type="button" className="dd-amadeus-hud-btn" aria-label="返回工作台" onClick={() => { clips.stop(); onBack(); }}>
        <ChevronLeft size={18} />
      </button>
      <div className="dd-amadeus-hud-title">
        <strong>AMADEUS</strong>
        <small>
          {lastAssistant?.brain === 'antigravity' ? 'Antigravity'
            : lastAssistant?.brain === 'claude' ? `Claude Opus · ${lastAssistant.effort ?? 'low'}`
            : 'Claude / AG 双脑'}
          {overview ? ` · ${overview.indexedConversations} 会话` : ''}
        </small>
      </div>
      <div className="dd-amadeus-hud-pills">
        {pendingCount > 0 && (
          <button type="button" className="dd-amadeus-alert-pill" onClick={() => { setOverviewTab('approvals'); setDrawer('overview'); }}>
            审批 {pendingCount}
          </button>
        )}
        <button type="button" className="dd-amadeus-hud-chip" onClick={() => setDrawer(d => d === 'overview' ? null : 'overview')}>
          总览{runningCount > 0 ? `(${runningCount})` : ''}
        </button>
        <button type="button" className="dd-amadeus-hud-chip" onClick={() => clips.setMuted(!clips.muted)}>
          {clips.muted ? '静音' : '有声'}
        </button>
        <button type="button" className="dd-amadeus-hud-chip" onClick={() => setDrawer(d => d === 'clips' ? null : 'clips')}>
          语音({clips.totalClips})
        </button>
        <button type="button" className="dd-amadeus-hud-btn" aria-label="刷新索引" disabled={butler.loading}
          onClick={() => void butler.load(true)}>
          <RefreshIcon size={15} />
        </button>
      </div>
    </header>

    {/* Floating Side Speech Bubble Beside Kurisu */}
    {bubbleOpen ? (
      <section className="dd-amadeus-bubble" aria-live="polite">
        <div className="dd-amadeus-bubble-top">
          <span className="dd-amadeus-bubble-speaker">
            MAKISE KURISU
            {lastAssistant?.brain && (
              <em data-brain={lastAssistant.brain}>
                {lastAssistant.brain === 'antigravity' ? 'AG' : `Opus·${lastAssistant.effort ?? 'low'}`}
              </em>
            )}
          </span>
          <div className="dd-amadeus-bubble-actions">
            <button type="button" className="dd-amadeus-bubble-link"
              onClick={() => void butler.updateConfig({ personaEnabled: !(config?.personaEnabled ?? true) })}>
              {config?.personaEnabled === false ? '纯事实' : '红莉栖口吻'}
            </button>
            {lastAssistant && lastUserBeforeAssistant?.role === 'user' && (
              <button type="button" className="dd-amadeus-bubble-link" disabled={butler.asking}
                onClick={() => void send(lastUserBeforeAssistant.text, lastAssistant.brain === 'antigravity' ? 'claude' : 'antigravity')}>
                换{lastAssistant.brain === 'antigravity' ? 'Claude' : 'AG'}
              </button>
            )}
            <button type="button" className="dd-amadeus-bubble-link" onClick={() => setBubbleOpen(false)}>收起</button>
          </div>
        </div>

        <div className="dd-amadeus-bubble-body">
          {butler.asking ? (
            <p className="dd-amadeus-bubble-thinking">
              正在检索四端记录并交由 {brainMode === 'antigravity' ? 'Antigravity' : brainMode === 'claude' ? 'Claude Opus 5.6' : '自动分脑'} 分析…
            </p>
          ) : lastAssistant ? (
            <>
              <div className="dd-amadeus-bubble-text">{activeText}{bubbleTyping && <span className="dd-amadeus-caret">▍</span>}</div>
              {lastAssistant.citations && lastAssistant.citations.length > 0 && !bubbleTyping && (
                <div className="dd-amadeus-bubble-cits">
                  {lastAssistant.citations.map(cit => (
                    <button key={cit.id} type="button" className="dd-amadeus-cit-chip"
                      onClick={() => jump(cit.provider, cit.conversationId)}>
                      <b>[{cit.id}]</b> {providerNames[cit.provider]} · {cit.title}
                    </button>
                  ))}
                </div>
              )}
              {lastAssistant.proposal && !bubbleTyping && (
                <ProposalCard
                  proposal={lastAssistant.proposal}
                  onConfirm={async patch => {
                    const res = await butler.confirmPlan(patch);
                    if (res.receipt.ok) void clips.play('dispatch_done');
                  }}
                  onCancel={butler.cancelPlan}
                  onOpenConversation={jump}
                />
              )}
            </>
          ) : (
            <div className="dd-amadeus-bubble-welcome">
              <p>Amadeus 在线。问我四端进展、查实验记录，或让我去任意 Agent 开新/续老对话吧。</p>
              <div className="dd-amadeus-quick-row">
                {['汇总今天进展', '谁在等我审批？', '查最近实验结论'].map(q => (
                  <button key={q} type="button" className="dd-amadeus-quick-chip" onClick={() => void send(q)}>
                    {q}
                  </button>
                ))}
              </div>
            </div>
          )}
          {butler.error && <p className="dd-amadeus-err">{butler.error}</p>}
          {voice.error && <p className="dd-amadeus-err">{voice.error}</p>}
        </div>
      </section>
    ) : (
      <button type="button" className="dd-amadeus-restore-bubble" onClick={() => setBubbleOpen(true)}>
        展开对话气泡
      </button>
    )}

    {/* Slide-Up Drawer: Overview / Full History / Short Voice-Clip Pack */}
    {drawer && (
      <section className="dd-amadeus-drawer">
        <div className="dd-amadeus-drawer-bar">
          <div className="dd-amadeus-drawer-tabs">
            <button type="button" data-active={drawer === 'overview' ? 'true' : undefined} onClick={() => setDrawer('overview')}>四端总览</button>
            <button type="button" data-active={drawer === 'history' ? 'true' : undefined} onClick={() => setDrawer('history')}>记录 ({turns.length})</button>
            <button type="button" data-active={drawer === 'clips' ? 'true' : undefined} onClick={() => setDrawer('clips')}>常用语音包</button>
          </div>
          <button type="button" className="dd-amadeus-drawer-close" onClick={() => setDrawer(null)}>关闭</button>
        </div>

        {drawer === 'overview' && (
          <div className="dd-amadeus-drawer-content">
            <div className="dd-butler-tabs">
              {tabCounts.map(([key, label, items]) => (
                <button key={key} type="button" className="dd-butler-tab"
                  data-open={overviewTab === key ? 'true' : undefined}
                  data-alert={key === 'approvals' && items.length > 0 ? 'true' : undefined}
                  onClick={() => setOverviewTab(key)}>
                  <span>{label}</span><b>{items.length}</b>
                </button>
              ))}
            </div>
            <div className="dd-amadeus-card-list">
              {(overview?.sections[overviewTab] ?? []).length ? (overview?.sections[overviewTab] ?? []).map(card => (
                <button key={`${card.provider}:${card.conversationId}`} type="button" className="dd-butler-overview-row"
                  onClick={() => jump(card.provider, card.conversationId)}>
                  <AgentGlyph agent={card.provider} size={15} />
                  <span className="dd-butler-overview-main">
                    <strong>{card.title}</strong>
                    <small>{card.project ? `${card.project} · ` : ''}{card.summary || relativeTime(Date.parse(card.updatedAt) || Date.now())}</small>
                  </span>
                </button>
              )) : <div className="dd-butler-empty-mini">当前分类没有待处理会话。</div>}
            </div>
          </div>
        )}

        {drawer === 'history' && (
          <div className="dd-amadeus-drawer-content">
            {turns.length > 0 && (
              <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 6 }}>
                <button type="button" className="dd-butler-mini-btn" disabled={butler.asking}
                  onClick={() => { if (window.confirm('清空管家对话并重置底层单会话上下文？不影响四端其他对话。')) void butler.clearHistory(); }}>
                  清空管家历史
                </button>
              </div>
            )}
            <div className="dd-amadeus-history-list">
              {turns.length ? turns.map(turn => (
                <article key={turn.id} className="dd-butler-msg" data-role={turn.role}>
                  <div className="dd-butler-msg-body">{turn.text}</div>
                  {turn.citations?.map(cit => (
                    <button key={cit.id} type="button" className="dd-amadeus-cit-chip"
                      onClick={() => jump(cit.provider, cit.conversationId)}>
                      <b>[{cit.id}]</b> {providerNames[cit.provider]} · {cit.title}
                    </button>
                  ))}
                  {turn.proposal && (
                    <ProposalCard
                      proposal={turn.proposal}
                      onConfirm={async patch => {
                        const res = await butler.confirmPlan(patch);
                        if (res.receipt.ok) void clips.play('dispatch_done');
                      }}
                      onCancel={butler.cancelPlan}
                      onOpenConversation={jump}
                    />
                  )}
                </article>
              )) : <div className="dd-butler-empty-mini">还没有对话记录。</div>}
            </div>
          </div>
        )}

        {drawer === 'clips' && (
          <div className="dd-amadeus-drawer-content">
            <div className="dd-amadeus-clip-head">
              <p>
                {clips.syncedCount > 0
                  ? `系统已自动同步 ${clips.syncedCount} 条 Amadeus 原声短语音（覆盖全部 10 个状态，无需手动导入），实时驱动红莉栖口型。`
                  : '正在从电脑端同步 Amadeus 原声语音包（首次打开自动缓存，之后离线可用）。'}
              </p>
              <div className="dd-amadeus-clip-actions">
                <button type="button" className="dd-butler-btn-primary" onClick={() => clips.setMuted(!clips.muted)}>
                  {clips.muted ? '取消静音' : '静音全部语音'}
                </button>
                <button type="button" className="dd-butler-mini-btn" onClick={() => {
                  clipSlotRef.current = undefined;
                  clipInputRef.current?.click();
                }}>可选自定义替换</button>
                {clips.customCount > 0 && (
                  <button type="button" className="dd-butler-mini-btn" onClick={() => void clips.clearSlot()}>恢复默认原声</button>
                )}
              </div>
              {clipNotice && <p className="dd-amadeus-clip-note">{clipNotice}</p>}
            </div>
            <div className="dd-amadeus-clip-grid">
              {VOICE_CLIP_SLOTS.map(info => {
                const count = clips.counts[info.slot] ?? 0;
                return <div key={info.slot} className="dd-amadeus-clip-row">
                  <div className="dd-amadeus-clip-meta">
                    <strong>{info.label}</strong>
                    <small>{info.hint}</small>
                  </div>
                  <div className="dd-amadeus-clip-btns">
                    {count > 0 && (
                      <button type="button" className="dd-butler-mini-btn" onClick={() => void clips.play(info.slot)}>
                        试听({count})
                      </button>
                    )}
                  </div>
                </div>;
              })}
            </div>
            <input ref={clipInputRef} type="file" accept="audio/*" multiple hidden onChange={e => {
              const files = e.target.files;
              if (!files || !files.length) return;
              const explicit = clipSlotRef.current;
              void clips.importFiles(files, explicit).then(n => {
                setClipNotice(n > 0 ? `已替换为 ${n} 条自定义语音！` : '未匹配到槽位名。');
              });
              e.target.value = '';
            }} />
          </div>
        )}
      </section>
    )}

    {/* Bottom Compact Dock */}
    <footer className="dd-amadeus-dock">
      <div className="dd-amadeus-dock-modes">
        {([['auto', '自动'], ['claude', 'Claude'], ['antigravity', 'AG']] as Array<[ButlerBrainMode, string]>).map(([m, label]) => (
          <button key={m} type="button" className="dd-amadeus-mode-pill" data-active={brainMode === m ? 'true' : undefined}
            onClick={() => setBrainMode(m)}>
            {label}
          </button>
        ))}
        <button type="button" className="dd-amadeus-mode-pill" style={{ marginLeft: 'auto' }}
          onClick={() => setDrawer(d => d === 'history' ? null : 'history')}>
          历史 ({turns.length})
        </button>
      </div>
      <div className="dd-butler-input-row">
        <button type="button" className="dd-amadeus-mic-btn"
          data-recording={voice.recording ? 'true' : undefined}
          disabled={!connected || voice.transcribing}
          aria-label={voice.recording ? '停止录音' : '语音输入'}
          onClick={() => {
            if (!voice.recording) void clips.play('listening');
            void (voice.recording ? voice.stop() : voice.start());
          }}>
          <MicIcon size={18} />
        </button>
        <textarea
          className="dd-amadeus-textarea"
          rows={1}
          value={input}
          disabled={!connected || butler.asking}
          placeholder={voice.recording ? `录音中 ${voice.durationLabel}… 再点结束` : voice.transcribing ? '正在转文字…' : '对 Amadeus 说话或输入…'}
          onChange={e => setInput(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <button type="button" className="dd-amadeus-send-btn" disabled={!connected || butler.asking || !input.trim()}
          aria-label="发送" onClick={() => void send()}>
          <SendIcon size={17} />
        </button>
      </div>
    </footer>
  </div>;
}
