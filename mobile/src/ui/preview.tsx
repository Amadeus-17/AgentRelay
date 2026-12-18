// Design preview with mock data. Not part of the app bundle (built via vite.preview.config.ts).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { DeskDuoUI } from './DeskDuoUI';
import { countAgentActivity } from './agent-lights';
import type { ChatActions, ChatMessageModel, ChatModel, LinkInfo, PendingRequestModel, SendMode, ThreadSummaryModel } from './types';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const now = Date.now();

const titles = [
  ['整理接口文档', 'docs-site'], ['修复 Vite 构建时的 JSX 报错', 'web-app'], ['统一图表配色和字号', 'report'],
  ['串口断开后自动重连', 'device-tool'], ['把实验记录整理成表格', 'report'], ['比较两种缓存策略的耗时', 'web-app'],
  ['写周报草稿', undefined], ['检查 Tailscale 入口绑定', 'agent-relay'], ['补充单元测试', 'web-app'],
  ['GUI 增加导出 CSV', 'device-tool'], ['审阅设计方案', 'agent-relay'], ['参考文献格式统一', 'report'],
] as const;

function mockThreads(): ThreadSummaryModel[] {
  const rows: ThreadSummaryModel[] = [];
  let seed = 7;
  const rand = () => (seed = (seed * 9301 + 49297) % 233280) / 233280;
  for (let i = 0; i < 46; i++) {
    const [title, project] = titles[i % titles.length];
    const ago = i < 3 ? i * 0.6 * HOUR : i < 8 ? (i - 2) * 5 * HOUR : Math.floor(rand() * 100) * DAY + rand() * 10 * HOUR;
    rows.push({
      id: 't' + i, agent: 'codex', ref: { gateway: 'preview', provider: 'codex', conversationId: 't' + i },
      title: i < titles.length ? title : `${title}（${Math.floor(i / titles.length) + 1}）`,
      project, updatedAt: now - ago, state: i === 0 ? 'running' : i === 2 ? 'waiting' : 'idle',
    });
  }
  return rows.sort((a, b) => b.updatedAt - a.updatedAt);
}

const reply = `已经把 **数据处理**脚本整理好了，主要改动：

1. 把扫描参数抽到 \`sweep.yaml\`，脚本只负责读配置。
2. 统一了输出目录，每次运行按时间戳建子目录。
3. 增加了 ENOB 汇总表：

| 采样率 | ENOB | SNDR (dB) | 功耗 (µW) |
| --- | --- | --- | --- |
| 10 MS/s | 9.62 | 59.7 | 41.2 |
| 20 MS/s | 9.48 | 58.8 | 79.5 |
| 40 MS/s | 9.11 | 56.6 | 160.3 |

运行方式：

\`\`\`bash
python run_sweep.py --config sweep.yaml --corner tt
\`\`\`

下一步建议先跑 \`ss\` 和 \`ff\` 两个工艺角，确认比较器延迟余量。`;

function baseMessages(): ChatMessageModel[] {
  return [
    { key: 'm1', kind: 'user', text: '帮我把 数据处理脚本整理一下，扫描参数不要写死在代码里。', at: now - 26 * HOUR },
    { key: 'm2', kind: 'thinking', text: '先看现有脚本结构，找出写死的参数，再决定配置文件格式。', seconds: 41.3, at: now - 26 * HOUR + 4000 },
    { key: 'm3', kind: 'activity', label: '读取文件', text: 'scripts/run_sweep.py\nscripts/plot_enob.py' },
    { key: 'm4', kind: 'activity', label: '执行命令', text: 'python run_sweep.py --dry-run\n…\n共 12 组参数，预计 18 分钟' },
    { key: 'm5', kind: 'activity', label: '修改文件', text: 'scripts/run_sweep.py  +48 −31\nsweep.yaml  +22' },
    { key: 'm6', kind: 'assistant', text: reply, at: now - 26 * HOUR + 160_000 },
    { key: 'm7', kind: 'user', text: '功耗那一列帮我再核对一下单位。', at: now - 40 * 60_000 },
    { key: 'm8', kind: 'thinking', text: '', seconds: 12.8 },
    { key: 'm9', kind: 'assistant', text: '核对过了，单位是 **µW**，数值来自 `avg(I_vdd) × VDD`，与网表里的 0.9 V 供电一致。', at: now - 38 * 60_000 },
  ];
}

const older: ChatMessageModel[] = [
  { key: 'o1', kind: 'user', text: '先告诉我现在的目录结构。', at: now - 3 * DAY },
  { key: 'o2', kind: 'activity', label: '执行命令', text: 'tree -L 2 scripts' },
  { key: 'o3', kind: 'assistant', text: '`scripts/` 下有 `run_sweep.py`、`plot_enob.py` 和 `netlists/` 子目录。', at: now - 3 * DAY + 30_000 },
];

function Preview() {
  const [threads] = useState(mockThreads);
  const [link] = useState<LinkInfo>({ phase: 'connected', computer: 'my-pc', via: 'Tailscale' });
  const [paired, setPaired] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessageModel[]>(baseMessages);
  const [hasOlder, setHasOlder] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [running, setRunning] = useState(false);
  const [runningSince, setRunningSince] = useState<number>();
  const [notice, setNotice] = useState<string>();
  const [requests, setRequests] = useState<PendingRequestModel[]>([]);
  const queue = useRef<string[]>([]);
  const timers = useRef<number[]>([]);
  const later = (fn: () => void, ms: number) => { timers.current.push(window.setTimeout(fn, ms)); };
  useEffect(() => () => timers.current.forEach(window.clearTimeout), []);

  const selected = threads.find(row => row.id === selectedId);
  useEffect(() => {
    setMessages(baseMessages()); setHasOlder(true); setNotice(undefined); queue.current = [];
    setRunning(selectedId === 't0'); setRunningSince(selectedId === 't0' ? now - 72_000 : undefined);
    setRequests(selectedId === threads[2]?.id ? [{ id: 'r1', kind: 'command', title: 'Codex 想运行一条命令', detail: 'npm run build && npx cap sync android' }] : []);
  }, [selectedId, threads]);

  const runTurn = useCallback((text: string, steerNote?: string) => {
    const id = Math.random().toString(36).slice(2);
    setRunning(true); setRunningSince(Date.now());
    setMessages(list => [...list, { key: 'u' + id, kind: 'user', text, at: Date.now() },
      { key: 'k' + id, kind: 'thinking', text: '', streaming: true }]);
    later(() => setMessages(list => list.map(m => m.key === 'k' + id ? { ...m, streaming: false, seconds: 3.4, text: '理解需求，准备回答。' } : m)), 1400);
    later(() => setMessages(list => [...list, { key: 'a' + id, kind: 'activity', label: '执行命令', text: 'python check_units.py' }]), 1700);
    const answer = (steerNote ? `收到你的补充（${steerNote}），已经按新的要求调整。\n\n` : '') +
      `好的，我来处理「${text.slice(0, 18)}」。\n\n- 已检查相关文件\n- 结果和预期一致，没有发现需要修改的地方\n\n如果需要，我可以继续把结论写进 \`README.md\`。`;
    let shown = 0;
    later(function tick() {
      shown = Math.min(answer.length, shown + 6);
      setMessages(list => {
        const rest = list.filter(m => m.key !== 'r' + id);
        return [...rest, { key: 'r' + id, kind: 'assistant', text: answer.slice(0, shown), streaming: shown < answer.length }];
      });
      if (shown < answer.length) later(tick, 45);
      else later(() => {
        setRunning(false); setRunningSince(undefined);
        const next = queue.current.shift();
        if (next) { setNotice(undefined); later(() => runTurn(next), 400); }
      }, 300);
    }, 2100);
  }, []);

  const actions: ChatActions = {
    loadOlder: () => {
      if (loadingOlder || !hasOlder) return;
      setLoadingOlder(true);
      later(() => { setMessages(list => [...older, ...list]); setHasOlder(false); setLoadingOlder(false); }, 700);
    },
    send: (text: string, mode: SendMode) => {
      if (mode === 'idle') { runTurn(text); return true; }
      if (mode === 'queue') {
        queue.current.push(text);
        setNotice(`已排队 ${queue.current.length} 条，当前任务结束后发送。`);
        return true;
      }
      setMessages(list => [...list, { key: 's' + Date.now(), kind: 'user', text, at: Date.now() }]);
      setNotice('已插入当前任务，Codex 会在下一步采纳。');
      later(() => setNotice(undefined), 2500);
      return true;
    },
    stop: () => {
      timers.current.forEach(window.clearTimeout); timers.current = [];
      setRunning(false); setRunningSince(undefined);
      setMessages(list => list.map(m => m.streaming ? { ...m, streaming: false } : m));
      setNotice('已停止当前任务。');
    },
    answer: (id, allow) => {
      setRequests(list => list.filter(r => r.id !== id));
      setMessages(list => [...list, { key: 'ap' + Date.now(), kind: 'activity', label: allow ? '已允许' : '已拒绝', text: 'npm run build && npx cap sync android' }]);
    },
  };

  const chat: ChatModel | undefined = selected && {
    thread: selected, messages, running, runningSince, hasOlder, loadingOlder, loading: false, requests,
    model: 'gpt-6.2-sol', effort: '推理 高', notice,
    capabilities: { send: true, queue: true, steer: true, stop: true, approve: true },
  };

  const agents = useMemo(() => {
    const activity = countAgentActivity(threads);
    return [
      { id: 'codex' as const, name: 'Codex', available: true, link: { state: 'ready' as const },
        activity: { ...activity.codex, running: running ? 1 : activity.codex.running },
        quota: [{ label: '5h', usedPercent: 38 }, { label: '周', usedPercent: 71 }] },
      { id: 'antigravity' as const, name: 'Antigravity', available: false, link: { state: 'disabled' as const }, activity: activity.antigravity },
    ];
  }, [running, threads]);

  return <DeskDuoUI
    link={paired ? link : { phase: 'unpaired' }}
    agents={agents} threads={threads} threadsLoading={false} hasMoreThreads
    onLoadMoreThreads={() => {}} onRefreshThreads={() => {}}
    selected={selected?.ref ?? null} onSelect={ref => setSelectedId(ref?.conversationId ?? null)}
    chat={chat} chatActions={actions}
    pairing={{ busy: false, scan: () => setPaired(true), paste: () => setPaired(true) }}
    settings={{ busy: false, reconnect: () => {}, forget: () => { setPaired(false); setSelectedId(null); }, version: '0.4.0-preview' }}
    onNewThread={() => {}}
  />;
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<Preview />);
