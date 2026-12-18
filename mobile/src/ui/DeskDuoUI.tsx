import { useEffect, useRef, useState } from 'react';
import { useVisibleNotificationConversation } from '../gateway';
import type { ConversationRef, ProviderId } from '../conversation-ref';
import { ChoiceSheet } from './ChoiceSheet';
import { AgentGlyph } from './icons';
import { Chat } from './Chat';
import { Drawer } from './Drawer';
import { Pairing, RestoringPairing, Settings } from './Pairing';
import { Workbench } from './Workbench';
import { UsagePage, type LocalUsageView } from './UsagePage';
import type {
  AgentCardModel, ChatActions, ChatModel, LinkInfo, PairingActions, SettingsActions, ThreadSummaryModel,
} from './types';
import './ui.css';

export interface DeskDuoUIProps {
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

export function DeskDuoUI(props: DeskDuoUIProps) {
  const { link, selected, onSelect, chat, chatActions } = props;
  const [drawer, setDrawer] = useState(false);
  const [settings, setSettings] = useState(false);
  const [newProvider, setNewProvider] = useState(false);
  const [statistics, setStatistics] = useState(false);
  const [filter, setFilter] = useState<ProviderId | 'all'>('all');
  useVisibleNotificationConversation(!props.chatIntro && !drawer && !settings && link.phase !== 'unpaired' && chat && props.chatActions ? selected : null);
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

  const open = (row: ThreadSummaryModel) => { setSettings(false); onSelect(row.ref); };
  const filteredList = filter === 'all' ? undefined : props.providerLists?.[filter];
  const drawerEl = <Drawer open={drawer} threads={props.threads} current={selected} filter={filter} setFilter={setFilter}
    loading={filteredList?.loading ?? props.threadsLoading} hasMore={filteredList?.more ?? props.hasMoreThreads}
    indexing={(filter === 'all' || filter === 'antigravity') && Boolean(props.antigravityIndexing)} onClose={() => setDrawer(false)}
    onOpenThread={open} onLoadMore={filteredList?.loadMore ?? props.onLoadMoreThreads} onRefresh={props.onRefreshThreads} />;

  let body;
  if (settings) {
    body = <Settings link={link} actions={props.settings} onBack={() => setSettings(false)} />;
  } else if (statistics && !selected) {
    body = <UsagePage origin={props.usageOrigin} usage={props.usage} onBack={() => setStatistics(false)} />;
  } else if (selected && chat && chatActions) {
    body = <Chat chat={chat} actions={chatActions} link={link} agents={props.agents}
      onOpenDrawer={() => openDrawer()} onHome={() => onSelect(null)}
      onNewThread={selected.provider === 'codex' ? props.onNewThread : selected.provider === 'claude' ? props.onNewClaudeThread : props.onNewAntigravityThread} intro={props.chatIntro} />;
  } else {
    body = <Workbench link={link} agents={props.agents} threads={props.threads} loading={props.threadsLoading || Boolean(props.antigravityIndexing)}
      error={props.threadsError} usage={props.usage} onOpenUsage={() => setStatistics(true)} onOpenThread={open} onOpenDrawer={() => openDrawer()}
      onOpenSettings={() => setSettings(true)} onRefresh={props.onRefreshThreads}
      onOpenAgent={openDrawer} onNewThread={props.onNewThread || props.onNewAntigravityThread || props.onNewClaudeThread ? () => setNewProvider(true) : undefined} />;
  }

  return <div className={'dd-app' + (selected && !settings ? '' : ' dd-glow')}>
    {body}
    {drawer && drawerEl}
    {newProvider && <ChoiceSheet title="新建对话" onClose={() => setNewProvider(false)}>
      <div className="dd-model-list">{([
        ['codex', 'Codex', props.onNewThread], ['antigravity', 'Antigravity', props.onNewAntigravityThread],
        ['claude', 'Claude Code CLI', props.onNewClaudeThread],
      ] as const).map(([id, label, create]) => <button type="button" className="dd-model-option" key={id} disabled={!create}
        onClick={() => { setNewProvider(false); create?.(); }}><AgentGlyph agent={id} /><div><strong>{label}</strong>
        {!create && <small>请先在电脑完成接入</small>}</div></button>)}</div>
    </ChoiceSheet>}
  </div>;
}
