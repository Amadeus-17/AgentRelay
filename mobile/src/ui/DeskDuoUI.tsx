import type { AppUpdate } from '../app-update';
import { AppUpdateBanner } from './AppUpdateBanner';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import type { ConversationRef, ProviderId } from '../conversation-ref';
import { ChoiceSheet } from './ChoiceSheet';
import { Chat } from './Chat';
import { Drawer } from './Drawer';
import { Pairing, RestoringPairing, Settings } from './Pairing';
import { Workbench } from './Workbench';
import { UsagePage, type LocalUsageView } from './UsagePage';

const ButlerView = lazy(() => import('./ButlerView').then(m => ({ default: m.ButlerView })));
import type {
  AgentCreationActions, AgentCardModel, ChatActions, ChatModel, LinkInfo, PairingActions, SettingsActions, ThreadSummaryModel,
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
  providerLists?: Record<ProviderId, { loading: boolean; more: boolean; loadMore: () => void }>;
  selected: ConversationRef | null;
  onSelect: (ref: ConversationRef | null) => void;
  chat?: ChatModel;
  chatActions?: ChatActions;
  pairing: PairingActions;
  update?: AppUpdate;
  settings: SettingsActions;
  onNewChatGptThread?: () => void;
  onNewClaudeThread?: () => void;
  onNewThread?: () => void;
  onNewAntigravityThread?: () => void;
  chatIntro?: React.ReactNode;
  onOverlayChange?: (open: boolean) => void;
}

/**
 * Back navigation: the host dispatches `new CustomEvent('dd-back', { detail: { handled: false } })`
 * (e.g. from the Android back button). If the UI consumes it, `detail.handled` becomes true.
 */
export type BackEventDetail = { handled: boolean };

export function DeskDuoUI(props: DeskDuoUIProps) {
  const { link, selected, onSelect, chat, chatActions } = props;
  const [choosing, choose] = useState(false);
  const create: AgentCreationActions = { codex: props.onNewThread, antigravity: props.onNewAntigravityThread,
    claude: props.onNewClaudeThread, chatgpt: props.onNewChatGptThread };
  const descriptions = { codex: '代码与本地工程', antigravity: '桌面端原生对话，可不归属项目',
    claude: 'WSL Claude Code，可选目录与模型', chatgpt: 'ChatGPT / GPT-6 Pro，可选模型' };
  const [drawer, setDrawer] = useState(false);
  const [settings, setSettings] = useState(false);
  const [statistics, setStatistics] = useState(false);
  const [butlerOpen, setButlerOpen] = useState(false);
  const [filter, setFilter] = useState<ProviderId | 'all'>('all');
  const overlayOpen = drawer || settings || statistics || butlerOpen;
  const { onOverlayChange } = props;
  useEffect(() => { onOverlayChange?.(overlayOpen); }, [onOverlayChange, overlayOpen]);
  const state = useRef({ drawer, settings, statistics, butlerOpen, selected });
  state.current = { drawer, settings, statistics, butlerOpen, selected };
  const openDrawer = (provider: ProviderId) => { setFilter(provider); setDrawer(true); };

  useEffect(() => {
    const onBack = (event: Event) => {
      const detail = (event as CustomEvent<BackEventDetail>).detail;
      if (detail?.handled || document.querySelector('dialog:modal')) return;
      const now = state.current;
      if (now.drawer) setDrawer(false);
      else if (now.settings) setSettings(false);
      else if (now.statistics) setStatistics(false);
      else if (now.butlerOpen) setButlerOpen(false);
      else if (now.selected) onSelect(null);
      else return;
      if (detail) detail.handled = true;
    };
    window.addEventListener('dd-back', onBack);
    return () => window.removeEventListener('dd-back', onBack);
  }, [onSelect]);

  if (link.phase === 'restoring') return <div className="dd-app"><RestoringPairing message={props.pairing.message} onRetry={props.settings.reconnect} /></div>;
  if (link.phase === 'unpaired') {
    return <div className="dd-app dd-glow"><Pairing actions={props.pairing} /></div>;
  }

  const open = (row: ThreadSummaryModel) => { setSettings(false); onSelect(row.ref); };
  const filteredList = filter === 'all' ? undefined : props.providerLists?.[filter];
  const drawerEl = <Drawer onNew={() => { setDrawer(false); choose(true); }} open={drawer} threads={props.threads} current={selected} filter={filter} setFilter={setFilter}
    loading={filteredList?.loading ?? props.threadsLoading} hasMore={filteredList?.more ?? props.hasMoreThreads}
    indexing={(filter === 'all' || filter === 'antigravity') && Boolean(props.antigravityIndexing)} onClose={() => setDrawer(false)}
    onOpenThread={open} onLoadMore={filteredList?.loadMore ?? props.onLoadMoreThreads} onRefresh={props.onRefreshThreads} />;

  let body;
  if (settings) {
    body = <Settings update={props.update} link={link} actions={props.settings} onBack={() => setSettings(false)} />;
  } else if (butlerOpen && !selected) {
    body = <Suspense fallback={<div className="dd-page"><p className="dd-notice">正在连接 Amadeus 终端…</p></div>}>
      <ButlerView origin={props.usageOrigin} connected={link.phase === 'connected'}
        onBack={() => setButlerOpen(false)}
        onOpenConversation={ref => { setButlerOpen(false); onSelect(ref); }} />
    </Suspense>;
  } else if (statistics && !selected) {
    body = <UsagePage origin={props.usageOrigin} usage={props.usage} threads={props.threads}
      onOpenConversation={ref => { setStatistics(false); onSelect(ref); }}
      onBack={() => setStatistics(false)} />;
  } else if (selected && chat && chatActions) {
    body = <Chat onSwitchConversation={conversationId => onSelect({ ...chat.thread.ref, conversationId })} chat={chat} actions={chatActions} link={link} agents={props.agents}
      threads={props.threads} onRefreshThreads={props.onRefreshThreads}
      onOpenDrawer={() => openDrawer(selected.provider)} onHome={() => onSelect(null)}
      onNewThread={props.chatIntro ? undefined : create[selected.provider]} intro={props.chatIntro} />;
  } else {
    body = <Workbench computers={props.settings?.computers} link={link} agents={props.agents} threads={props.threads} loading={props.threadsLoading || Boolean(props.antigravityIndexing)}
      error={props.threadsError} usage={props.usage} onOpenUsage={() => setStatistics(true)}
      onOpenButler={props.usageOrigin ? () => setButlerOpen(true) : undefined}
      onOpenThread={open} onOpenDrawer={() => setDrawer(true)}
      onOpenSettings={() => setSettings(true)} onRefresh={props.onRefreshThreads}
      onOpenAgent={openDrawer} onNewThread={() => choose(true)} />;
  }

  return <div className={'dd-app' + (selected && !settings ? '' : ' dd-glow')}>
    {!settings && !statistics && !butlerOpen && !selected && props.update && <AppUpdateBanner update={props.update} />}
    {body}
    {drawerEl}
    {choosing && <ChoiceSheet title="新对话" onClose={() => choose(false)}>
      <div className="dd-model-list">{props.agents.map(agent => <button type="button" key={agent.id}
        className="dd-model-option" disabled={!create[agent.id]} onClick={() => { choose(false); create[agent.id]?.(); }}>
        <span><strong>{agent.name}</strong><small className="dd-create-detail">{descriptions[agent.id]}</small></span>
        <span>{create[agent.id] ? '可用' : '暂不可用'}</span>
      </button>)}</div>
    </ChoiceSheet>}
  </div>;
}
