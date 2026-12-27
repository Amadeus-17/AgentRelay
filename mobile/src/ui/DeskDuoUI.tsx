import './ui.css';
import { useEffect, useRef, useState } from 'react';
import { useVisibleNotificationConversation } from '../gateway';
import type { ConversationRef, ProviderId } from '../conversation-ref';
import { ChoiceSheet } from './ChoiceSheet';
import { AgentGlyph, ChevronRight } from './icons';
import { Chat } from './Chat';
import { Drawer } from './Drawer';
import { Pairing, RestoringPairing, Settings } from './Pairing';
import { Workbench } from './Workbench';
import { UsagePage, type LocalUsageView } from './UsagePage';
import type {
  AgentCardModel, ChatActions, ChatModel, LinkInfo, PairingActions, SettingsActions, ThreadSummaryModel,
} from './types';
import { Butler, ButlerButton, type useButler } from './butler/Butler';

export interface DeskDuoUIProps {
  butler?: ReturnType<typeof useButler>;
  butlerReady?: boolean;
  link: LinkInfo;
  agents: AgentCardModel[];
  usage?: LocalUsageView;
  usageOrigin?: string;
  threads: ThreadSummaryModel[];
  threadsLoading: boolean;
  threadsError?: string;
  hasMoreThreads: boolean;
  onLoadMoreThreads: () => void;
  onRefreshThreads: () => void;
  antigravityIndexing?: boolean;
  providerLists?: Partial<Record<ProviderId, { loading: boolean; more: boolean; loadMore: () => void }>>;
  selected: ConversationRef | null;
  onSelect: (ref: ConversationRef | null) => void;
  chat?: ChatModel;
  chatActions?: ChatActions;
  pairing: PairingActions;
  settings: SettingsActions;
  onNewThread?: () => void;
  onNewAntigravityThread?: () => void;
  onNewClaudeThread?: () => void;
  chatIntro?: React.ReactNode;
}

/**
 * Back navigation: the host dispatches `new CustomEvent('dd-back', { detail: { handled: false } })`
 * (e.g. from the Android back button). If the UI consumes it, `detail.handled` becomes true.
 */
export type BackEventDetail = { handled: boolean };

function isInsideHorizontalScrollable(target: EventTarget | null, boundary: HTMLElement): boolean {
  let node = target instanceof Element ? target : null;
  while (node && node !== boundary) {
    if (node.scrollWidth > node.clientWidth + 2 && node.scrollLeft > 0) {
      const overflowX = window.getComputedStyle(node).overflowX;
      if (overflowX === 'auto' || overflowX === 'scroll') return true;
    }
    node = node.parentElement;
  }
  return false;
}

const UNSENT_NEW_CHAT_IDS = new Set([
  'deskduo-unsent-chat',
  'antigravity-unsent-chat',
  'claude-unsent-chat',
]);

function isUnsentNewChatThread(thread?: ThreadSummaryModel): boolean {
  if (!thread) return true;
  return UNSENT_NEW_CHAT_IDS.has(thread.id) || UNSENT_NEW_CHAT_IDS.has(thread.ref.conversationId);
}

export function DeskDuoUI(props: DeskDuoUIProps) {
  const { link, selected, onSelect, chat, chatActions } = props;
  const [drawer, setDrawer] = useState(false);
  const [settings, setSettings] = useState(false);
  const [newProvider, setNewProvider] = useState(false);
  const [statistics, setStatistics] = useState(false);
  const [filter, setFilter] = useState<ProviderId | 'all'>('all');
  const edgeSwipe = useRef<{ x: number; y: number } | null>(null);
  useVisibleNotificationConversation(
    !props.chatIntro && !props.butler?.state.open && !drawer && !settings && !statistics
    && link.phase !== 'unpaired' && link.phase !== 'restoring' && chat && props.chatActions
      ? selected : null,
  );
  const state = useRef({ drawer, settings, statistics, selected });
  state.current = { drawer, settings, statistics, selected };
  const openDrawer = (provider: ProviderId | 'all' = 'all') => { setFilter(provider); setDrawer(true); };

  useEffect(() => {
    const onBack = (event: Event) => {
      const detail = (event as CustomEvent<BackEventDetail>).detail;
      if (detail?.handled || document.querySelector('dialog:modal')) return;
      const now = state.current;
      if (now.drawer) setDrawer(false);
      else if (now.settings) setSettings(false);
      else if (now.statistics) setStatistics(false);
      else if (now.selected) onSelect(null);
      else return;
      if (detail) detail.handled = true;
    };
    const reveal = () => {
      setDrawer(false); setSettings(false); setStatistics(false); setNewProvider(false);
      window.dispatchEvent(new Event('agentrelay-close-media'));
      document.querySelectorAll<HTMLDialogElement>('dialog[open]').forEach(dialog => dialog.close());
    };
    window.addEventListener('dd-back', onBack);
    window.addEventListener('agentrelay-open-conversation', reveal);
    return () => { window.removeEventListener('dd-back', onBack); window.removeEventListener('agentrelay-open-conversation', reveal); };
  }, [onSelect]);

  if (link.phase === 'restoring') return <div className="dd-app"><RestoringPairing message={props.pairing.message} onRetry={props.settings.reconnect} onForget={props.settings.forget} /></div>;
  if (link.phase === 'unpaired') {
    return <div className="dd-app dd-glow"><Pairing actions={props.pairing} /></div>;
  }

  const open = (row: ThreadSummaryModel) => { setSettings(false); setStatistics(false); onSelect(row.ref); };
  const openNewThread = props.onNewThread || props.onNewAntigravityThread || props.onNewClaudeThread
    ? () => setNewProvider(true)
    : undefined;
  const filteredList = filter === 'all' ? undefined : props.providerLists?.[filter];
  const drawerEl = <Drawer open={drawer} threads={props.threads} current={selected} filter={filter} setFilter={setFilter}
    loading={filteredList?.loading ?? props.threadsLoading} hasMore={filteredList?.more ?? props.hasMoreThreads}
    indexing={(filter === 'all' || filter === 'antigravity') && Boolean(props.antigravityIndexing)} onClose={() => setDrawer(false)}
    onOpenThread={open} onLoadMore={filteredList?.loadMore ?? props.onLoadMoreThreads} onRefresh={props.onRefreshThreads}
    link={link}
    onHome={() => { setDrawer(false); onSelect(null); }}
    onOpenButler={props.butler ? () => { setDrawer(false); props.butler?.patch({ open: true, openedFrom: undefined }); } : undefined}
    onNewThread={openNewThread ? () => { setDrawer(false); setNewProvider(true); } : undefined}
    onOpenUsage={() => { setDrawer(false); setStatistics(true); }}
    onOpenSettings={() => { setDrawer(false); setSettings(true); }} />;

  const hasActiveThread = props.threads.some(
    t => t.state === 'running' || t.state === 'waiting'
      || (t.backgroundRunning === true && t.backgroundState === 'active'),
  );
  const canEdgeSwipe = !drawer && !settings && !statistics && !newProvider && !props.butler?.state.open;

  let body;
  if (settings) {
    body = <Settings link={link} actions={props.settings} onBack={() => setSettings(false)} />;
  } else if (statistics) {
    body = <UsagePage origin={props.usageOrigin} usage={props.usage} onBack={() => setStatistics(false)} />;
  } else if (selected && chat && chatActions) {
    body = <Chat chat={chat} actions={chatActions} deferHandoff={props.butler?.state.open} link={link} agents={props.agents}
      onOpenDrawer={() => openDrawer()} onHome={() => onSelect(null)}
      onNewThread={selected.provider === 'codex' ? props.onNewThread : selected.provider === 'claude' ? props.onNewClaudeThread : props.onNewAntigravityThread}
      onAskButler={props.butler ? (thread) => props.butler?.patch({
        open: true,
        openedFrom: props.chatIntro || isUnsentNewChatThread(thread) ? undefined : { row: thread!, fresh: true },
      }) : undefined}
      intro={props.chatIntro} />;
  } else {
    body = <Workbench
      butler={props.butler ? <ButlerButton online={link.phase === 'connected'} hasActive={hasActiveThread} onOpen={() => props.butler?.patch({ open: true, openedFrom: undefined })} /> : undefined}
      link={link} agents={props.agents} threads={props.threads} loading={props.threadsLoading || Boolean(props.antigravityIndexing)}
      error={props.threadsError} usage={props.usage} onOpenUsage={() => setStatistics(true)} onOpenThread={open} onOpenDrawer={() => openDrawer()}
      onOpenSettings={() => setSettings(true)} onRefresh={props.onRefreshThreads}
      onOpenAgent={openDrawer} onNewThread={openNewThread} />;
  }

  return <div
    className={'dd-app' + (selected && !settings ? '' : ' dd-glow')}
    onTouchStart={event => {
      if (!canEdgeSwipe || event.touches.length !== 1 || document.querySelector('dialog:modal')) {
        edgeSwipe.current = null;
        return;
      }
      const touch = event.touches[0];
      const rect = event.currentTarget.getBoundingClientRect();
      const localX = touch.clientX - rect.left;
      if (localX >= 0 && localX <= 24 && !isInsideHorizontalScrollable(event.target, event.currentTarget)) {
        edgeSwipe.current = { x: touch.clientX, y: touch.clientY };
      } else {
        edgeSwipe.current = null;
      }
    }}
    onTouchEnd={event => {
      const start = edgeSwipe.current;
      edgeSwipe.current = null;
      if (!start || !canEdgeSwipe || event.changedTouches.length !== 1) return;
      const touch = event.changedTouches[0];
      const dx = touch.clientX - start.x;
      const dy = touch.clientY - start.y;
      if (dx > 48 && Math.abs(dy) < 40) openDrawer();
    }}
    onTouchCancel={() => { edgeSwipe.current = null; }}
  >
    {body}
    {props.butler && !drawer && !statistics && !settings && !newProvider && <Butler key={props.butler.origin} controller={props.butler} app={props} />}
    {drawer && drawerEl}
    {newProvider && <ChoiceSheet title="新建对话" onClose={() => setNewProvider(false)}>
      <div className="dd-sheet-group">
        <div className="dd-model-list">{([
          ['codex', 'Codex', props.onNewThread], ['antigravity', 'Antigravity', props.onNewAntigravityThread],
          ['claude', 'Claude Code CLI', props.onNewClaudeThread],
        ] as const).map(([id, label, create]) => <button type="button" className="dd-model-option dd-provider-option" key={id} disabled={!create}
          onClick={() => { setNewProvider(false); create?.(); }}>
          <span className="dd-agent-logo dd-provider-glyph" data-provider={id} aria-hidden="true"><AgentGlyph agent={id} size={18} /></span>
          <span className="dd-option-body"><strong>{label}</strong>{!create && <small>请先在电脑完成接入</small>}</span>
          {create && <ChevronRight size={16} className="dd-option-chevron" aria-hidden="true" />}
        </button>)}</div>
      </div>
    </ChoiceSheet>}
  </div>;
}
