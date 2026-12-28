"""Phase 2 Butler V3 Chief-of-Staff End-to-End Playwright verification (100% synthetic, never touches real threads).

Covers ALL 4 user benchmark scenarios + layout & 0.7.6 invariants:
- S1: "阻抗提升怎么样了？" -> primary verified thread + quote + timestamp + secondary discussion separated +
      1-tap 记作主线程 -> confirmed, plus honest unverified-primary notice when only old research matches.
- S2: "再让他对比一下上一版。" -> taskId-bound follow-up -> manual .bl-draft-card -> /verify + native send ->
      .bl-receipt-card (已接收 · 等待执行 != 已完成) + 1-tap [盯住直到完成] -> [已盯办 · 取消].
- S3: "做完告诉我，有问题再找我。" -> 1-tap watchSuggestion confirmation card -> live WS butler.watch.event
      transitions (accepted -> running -> steer preview -> completed) + lazy [让管家总结结果].
- S4: "只看今天要我决定的事。" -> unified needs_me decision inbox (including live pending item without `at`!),
      filtering out yesterday's non-live item, mute (watch_mute), unwatch (watch_remove), ack (watch_ack),
      tap main card navigates directly to original thread, plus .bl-fab amber dot with zero added text.
- Layout & Compatibility @ 320px x 130% & 393px x 100%:
      zero horizontal overflow, Welcome Room max-2-pill zero overlap with 大肥鱼 & 小璃 stage (and hidden <=600px),
      0.7.6 <CopyButton> copies pure text, .bl-source has zero nested buttons, .bl-header buttons >= 44x44,
      .bl-toolbar zero extra buttons (count == 1 during voice hold), zero network calls when !enabled.
"""
import argparse
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread

from playwright.sync_api import expect, sync_playwright


class QuietFiles(SimpleHTTPRequestHandler):
    def log_message(self, *_args):
        pass


V3_FIXTURE = r"""
(() => {
  const listeners = new Map();
  let origin = 'http://100.64.0.9:4556';
  let phase = 'connected';
  const emit = (name, value) => { for (const h of listeners.get(name) ?? []) h(value); };
  const frame = value => emit('chatFrame', { frame: JSON.stringify(value) });
  const state = () => ({ phase, name: '合成工作站', origin, route: 'tailscale' });
  const now = Date.now();
  const yesterday = now - 36 * 3600 * 1000;

  const threads = [
    { id: 'ib-main-001', name: 'IB_NSAR 阻抗提升主线仿真', cwd: 'E:/Synth/IB_NSAR', projectName: 'IB_NSAR', updatedAt: Math.floor((now - 180_000) / 1000), status: { type: 'idle' } },
    { id: 'ib-disc-002', name: '阻抗提升早期调研记录', cwd: 'E:/Synth/IB_NSAR', projectName: 'IB_NSAR', updatedAt: Math.floor((now - 7200_000) / 1000), status: { type: 'idle' } },
    { id: 'codex-app-003', name: '回归脚本权限审批', cwd: 'E:/Synth/Verify', projectName: 'Verify', updatedAt: Math.floor((now - 60_000) / 1000), status: { type: 'active' } },
  ];
  const turns = { 'ib-main-001': null, 'ib-disc-002': null, 'codex-app-003': 'turn-app-1' };

  const radarState = {
    generatedAt: now,
    lastVerifiedAt: now,
    activeWatchCount: 2,
    maxWatches: 10,
    groups: {
      needs_me: [
        {
          id: 'codex-app-003',
          threadId: 'codex-app-003',
          agent: 'codex',
          project: 'Verify',
          title: '回归脚本权限审批',
          group: 'needs_me',
          lifecycleState: 'needs_me',
          needsMeCategory: 'approval',
          isLivePending: true,
          safeLabel: '需要审批',
          snippet: '等待确认运行合成验证命令',
          taskId: 'task-app-003',
          watchId: 'task-app-003',
          alertKey: 'task-app-003:needs:approval-1',
          watchEnabled: true,
          muted: false,
          acked: false,
          updatedAt: 0, // Intentionally missing timestamp: live pending MUST still appear in "只看今天要我决定的事"!
        },
        {
          id: '20000000-0000-4000-8000-000000000088',
          threadId: '20000000-0000-4000-8000-000000000088',
          agent: 'claude',
          scope: JSON.stringify(['wsl', 'Ubuntu', 'dev', 'synth']),
          project: 'SynthLab',
          title: 'Claude 缺少参数确认',
          group: 'needs_me',
          lifecycleState: 'needs_me',
          needsMeCategory: 'missing_info',
          isLivePending: true,
          safeLabel: '需要补充信息',
          snippet: '请确认目标工艺角配置',
          watchEnabled: false,
          muted: false,
          acked: false,
          updatedAt: now - 120_000,
        },
        {
          id: '30000000-0000-4000-8000-000000000077',
          threadId: '30000000-0000-4000-8000-000000000077',
          agent: 'antigravity',
          project: 'DesignFlow',
          title: 'AG 昨天已失败的旧任务',
          group: 'needs_me',
          lifecycleState: 'failed',
          needsMeCategory: 'failed',
          isLivePending: false,
          safeLabel: '执行失败 · 未自动重发',
          snippet: '昨日构建失败（非实时卡点）',
          taskId: 'task-old-fail',
          watchId: 'task-old-fail',
          watchEnabled: true,
          muted: false,
          acked: false,
          updatedAt: yesterday,
        },
      ],
      in_progress: [
        {
          id: 'ib-main-001',
          threadId: 'ib-main-001',
          agent: 'codex',
          project: 'IB_NSAR',
          title: 'IB_NSAR 阻抗提升主线仿真',
          group: 'in_progress',
          lifecycleState: 'running',
          isLivePending: false,
          safeLabel: '执行中',
          taskId: 'task-ib-main',
          watchId: 'task-ib-main',
          watchEnabled: true,
          muted: false,
          acked: false,
          lastSteerPreview: '顺手把上一版相位裕度表也拉出来',
          updatedAt: now - 30_000,
        },
        {
          id: 'codex-acc-004',
          threadId: 'codex-acc-004',
          agent: 'codex',
          project: 'IB_NSAR',
          title: '已接收尚未开跑任务',
          group: 'in_progress',
          lifecycleState: 'accepted',
          isLivePending: false,
          safeLabel: '已接收 · 等待开始',
          taskId: 'task-acc-004',
          watchId: 'task-acc-004',
          watchEnabled: true,
          muted: false,
          acked: false,
          updatedAt: now - 15_000,
        },
      ],
      completed: [
        {
          id: 'ib-disc-002',
          threadId: 'ib-disc-002',
          agent: 'codex',
          project: 'IB_NSAR',
          title: '阻抗提升早期调研记录',
          group: 'completed',
          lifecycleState: 'completed',
          isLivePending: false,
          safeLabel: '已完成',
          snippet: '已完成三组拓扑对比并整理关键指标。',
          taskId: 'task-done-002',
          watchId: 'task-done-002',
          watchEnabled: true,
          muted: false,
          acked: false,
          updatedAt: now - 600_000,
        },
      ],
    },
  };

  function buildRadarPayload() {
    const g = radarState.groups;
    return {
      generatedAt: Date.now(),
      lastVerifiedAt: Date.now(),
      digest: {
        needsMeCount: g.needs_me.length,
        inProgressCount: g.in_progress.length,
        completedCount: g.completed.length,
        summaryLine: `需要你决定 ${g.needs_me.length} 项 · 进行中 ${g.in_progress.length} 项 · 已完成 ${g.completed.length} 项`,
      },
      groups: g,
      activeWatchCount: radarState.activeWatchCount,
      maxWatches: radarState.maxWatches,
    };
  }

  let voiceDone;
  const fixture = window.v3Fixture = {
    origin,
    calls: [],
    butlerModes: [],
    askCalls: [],
    verifyCalls: [],
    aliasCalls: [],
    watchCalls: [],
    watchRemoveCalls: [],
    watchMuteCalls: [],
    watchAckCalls: [],
    copied: null,
    readHistoryCalls: [],
    rejectNextVerifyReason: null,
    rejectNextAliasReason: null,
    rejectNextWatchReason: null,
    radarPayload: buildRadarPayload,
    radarState,
    emitWatchFrame: frame,
    mode: 'v3', // 'v3' | 'v2'
    setRadarEmpty() {
      radarState.groups.needs_me = [];
      radarState.groups.in_progress = [];
      radarState.groups.completed = [];
      radarState.activeWatchCount = 0;
    },
  };

  function handleRpc(msg) {
    fixture.calls.push(msg);
    if (msg.type === 'sync.resume') {
      frame({ type: 'sync.ready', epoch: 'v3-epoch', sequence: 0, resumed: true });
      return;
    }
    if (msg.type !== 'rpc') return;
    let result = {};
    if (msg.method === 'getAuthStatus') result = { authMethod: 'apikey' };
    if (msg.method === 'thread/resume') {
      const t = threads.find(row => row.id === msg.params.threadId);
      result = { thread: t ? { id: t.id, name: t.name } : undefined };
    }
    if (msg.method === 'turn/start') {
      const tid = msg.params.threadId;
      turns[tid] = 'turn-' + tid + '-' + fixture.calls.length;
      result = { turn: { id: turns[tid] } };
      frame({ type: 'event', method: 'turn/started', params: { threadId: tid, turn: result.turn } });
    }
    frame({ type: 'rpc.result', id: msg.id, result });
  }

  const methods = {
    GatewayClient: ['connect','resumeConnection','restorePairing','disconnect','listThreads','readHistory','readHistoryImage','readHistoryDocument','listCodexModels','readCodexModelDefaults','sendChatFrame','setVisibleThread','readLocalUsage','networkDiagnostics'],
    RelayButler: ['prepare','listen','finish','ask','release'],
    RelayClipboard: ['write'],
    App: ['getInfo'],
    Network: [],
    BackgroundNotifications: ['getState','setEnabled','setPersistentConnection','requestNotificationPermission'],
  };
  window.androidBridge = {};
  window.Capacitor = {
    PluginHeaders: Object.entries(methods).map(([name, names]) => ({
      name,
      methods: [...names, 'removeListener'].map(n => ({ name: n, rtype: 'promise' })).concat({ name: 'addListener', rtype: 'callback' }),
    })),
    nativeCallback(_plugin, _method, options, handler) {
      const group = listeners.get(options.eventName) ?? [];
      group.push(handler);
      listeners.set(options.eventName, group);
      return Promise.resolve(String(group.length));
    },
    async nativePromise(plugin, method, params) {
      if (plugin === 'RelayClipboard' && method === 'write') {
        fixture.copied = params.text;
        return {};
      }
      if (plugin === 'RelayButler') {
        if (method === 'listen') return new Promise(resolve => { voiceDone = resolve; });
        if (method === 'finish') { voiceDone?.({ text: params.cancel ? '' : '语音转写文本' }); return {}; }
        if (method !== 'ask') return {};
        fixture.butlerModes.push(params.mode || 'ask');
        if (params.mode === 'status') {
          if (fixture.mode === 'v2') {
            return {
              available: true,
              protocolVersion: 2,
              capabilities: { viewId: true, splitContext: true, verifyTarget: true, errorCodes: true, blockers: true, brief: true, localStatus: true },
            };
          }
          return {
            available: true,
            protocolVersion: 3,
            capabilities: {
              viewId: true, splitContext: true, verifyTarget: true, errorCodes: true,
              blockers: true, brief: true, localStatus: true,
              memory: true, bindings: true, progress: true,
              radar: true, watch: true, tasks: true,
            },
          };
        }
        if (params.mode === 'sync') return { kind: 'sync', count: threads.length };
        if (params.mode === 'clear') return { ok: true };
        if (params.mode === 'memory') {
          return {
            bindings: [],
            facts: [],
            indexStats: { indexedThreads: 3, totalThreads: 3, chunks: 24, dossiers: 3 },
          };
        }
        if (params.mode === 'memory_alias') {
          fixture.aliasCalls.push(params);
          if (fixture.rejectNextAliasReason) {
            const reason = fixture.rejectNextAliasReason;
            fixture.rejectNextAliasReason = null;
            return { ok: false, reason };
          }
          return { ok: true, binding: { id: 'bind-ib-001', alias: params.alias, role: 'primary' } };
        }
        if (params.mode === 'radar') {
          return buildRadarPayload();
        }
        if (params.mode === 'watch') {
          fixture.watchCalls.push(params);
          if (fixture.rejectNextWatchReason) {
            const reason = fixture.rejectNextWatchReason;
            fixture.rejectNextWatchReason = null;
            return { ok: false, reason };
          }
          const enabled = Array.isArray(params.triggers) && params.triggers.length > 0;
          return { ok: true, taskId: params.taskId || 'task-ib-main', watchId: params.taskId || 'task-ib-main', watchEnabled: enabled };
        }
        if (params.mode === 'watch_remove') {
          fixture.watchRemoveCalls.push(params);
          for (const grp of Object.values(radarState.groups)) {
            for (const item of grp) {
              if (item.watchId === params.watchId || item.threadId === params.target?.id) item.watchEnabled = false;
            }
          }
          return { ok: true };
        }
        if (params.mode === 'watch_mute') {
          fixture.watchMuteCalls.push(params);
          for (const grp of Object.values(radarState.groups)) {
            for (const item of grp) {
              if (item.watchId === params.watchId || item.threadId === params.target?.id) item.muted = Boolean(params.muted);
            }
          }
          return { ok: true, muted: Boolean(params.muted) };
        }
        if (params.mode === 'watch_ack') {
          fixture.watchAckCalls.push(params);
          for (const grp of Object.values(radarState.groups)) {
            for (const item of grp) {
              if (item.watchId === params.watchId || item.threadId === params.target?.id) item.acked = true;
            }
          }
          return { ok: true };
        }
        if (params.mode === 'verify') {
          fixture.verifyCalls.push(params);
          if (fixture.rejectNextVerifyReason) {
            const reason = fixture.rejectNextVerifyReason;
            fixture.rejectNextVerifyReason = null;
            return { ok: false, reason };
          }
          const found = threads.find(t => t.id === params.target?.id);
          if (!found) return { ok: false, reason: 'not_found' };
          return {
            ok: true,
            target: { agent: 'codex', id: found.id, title: found.name, project: found.projectName, updatedAt: found.updatedAt * 1000, state: 'idle' },
          };
        }

        fixture.askCalls.push(params);
        const primarySrc = {
          agent: 'codex',
          id: 'ib-main-001',
          title: 'IB_NSAR 阻抗提升主线仿真',
          project: 'IB_NSAR',
          updatedAt: now - 180_000,
          state: 'idle',
          workspace: 'E:/Synth/IB_NSAR',
        };
        const secondarySrc = {
          agent: 'codex',
          id: 'ib-disc-002',
          title: '阻抗提升早期调研记录',
          project: 'IB_NSAR',
          updatedAt: now - 7200_000,
          state: 'idle',
          workspace: 'E:/Synth/IB_NSAR',
        };

        if (params.intentHint?.kind === 'read') {
          return {
            kind: 'reply',
            reply: '已核对最新结果：输入阻抗提升至 18.4 MΩ，关键指标均已达标 [1]。',
            sources: [primarySrc],
            viewId: 'view_sum_001',
          };
        }
        if (params.text.includes('阻抗提升怎么样了')) {
          return {
            kind: 'reply',
            reply: '已核对主线仿真：最新记录显示「增益提升 6.2 dB、输入阻抗达 18.4 MΩ」（刚核实）[1]。',
            sources: [primarySrc],
            secondarySources: [secondarySrc],
            bindingSuggestion: { alias: '阻抗提升', project: 'IB_NSAR', target: primarySrc },
            viewId: 'view_ib_001',
          };
        }
        if (params.text.includes('同名离线歧义')) {
          return {
            kind: 'reply',
            code: 'ambiguous_alias',
            reply: '别名「核心仿真」对应多个主线程，请先明确要查看哪一个项目（未自动读取正文）：',
            sources: [primarySrc],
            ambiguousCandidates: [
              {
                bindingId: 'bind-online-a',
                alias: '核心仿真',
                project: 'ProjectA',
                agent: 'codex',
                threadId: 'ib-main-001',
                status: 'online',
              },
              {
                bindingId: 'bind-offline-b',
                alias: '核心仿真',
                project: 'ProjectB',
                agent: 'claude',
                threadId: 'claude-proj-b',
                status: 'offline',
                reason: 'provider_unavailable',
              },
            ],
            viewId: 'view_ambig_offline_001',
          };
        }
        if (params.text.includes('旧调研未核实')) {
          return {
            kind: 'reply',
            reply: '仅检索到较早的调研记录，主线程尚未核实最新执行结果 [1]。',
            sources: [secondarySrc],
            unverifiedPrimaryNotice: '当前仅命中旧调研记录，主线程最新进展尚未核实。',
            unsyncedScope: '仍有 4 条较早会话未完成深度索引',
            viewId: 'view_old_001',
          };
        }
        if (params.text.includes('再让他对比一下上一版')) {
          return {
            kind: 'draft',
            index: 0,
            options: [primarySrc],
            text: '请把当前方案与上一版阻抗提升参数做逐项对比并列出差异表。',
            taskId: 'task-ib-main',
            resolvedVia: 'bound_task_followup',
          };
        }
        if (params.text.includes('跟进上一版无任务ID')) {
          return {
            kind: 'draft',
            index: 0,
            options: [primarySrc],
            text: '继续对比一下第二组参数（无 taskId）。',
            resolvedVia: 'bound_task_followup',
          };
        }
        if (params.text.includes('有多个候选做完告诉我')) {
          return {
            kind: 'reply',
            reply: '当前有多个候选任务，请选择要盯办哪一条：',
            sources: [primarySrc, secondarySrc],
            watchSuggestion: {
              target: null,
              candidates: [primarySrc, secondarySrc],
              triggers: ['completed', 'background_finished', 'waiting', 'failed', 'disconnected'],
              note: '有多个候选做完告诉我',
            },
            viewId: 'view_watch_ambig_001',
          };
        }
        if (params.text.includes('做完告诉我')) {
          return {
            kind: 'reply',
            reply: '好的，确认后我会盯住「IB_NSAR 阻抗提升主线仿真」，完成或遇到卡点再通知你。',
            sources: [primarySrc],
            watchSuggestion: {
              target: primarySrc,
              taskId: 'task-ib-main',
              triggers: ['completed', 'background_finished', 'waiting', 'failed', 'disconnected'],
              summary: '盯住「IB_NSAR 阻抗提升主线仿真」，完成或需要处理时提醒你',
            },
            viewId: 'view_watch_001',
          };
        }
        return { kind: 'reply', reply: '收到：' + params.text, sources: [] };
      }
      if (plugin === 'BackgroundNotifications') return { enabled: false, persistentConnection: false, permission: 'granted', running: false, connected: false, activeTasks: 0, pendingApprovals: 0 };
      if (method === 'setVisibleThread') return {};
      if (method === 'restorePairing' || method === 'connect' || method === 'resumeConnection' || method === 'disconnect') return state();
      if (method === 'getInfo') return { version: '0.8.1-test' };
      if (method === 'listThreads') return { data: threads, nextCursor: null };
      if (method === 'readHistory') {
        const tid = params.threadId;
        fixture.readHistoryCalls.push(tid);
        return {
          items: [{ turnId: 'prev-' + tid, item: { id: 'msg-' + tid, type: 'agentMessage', text: '历史记录：' + tid } }],
          nextCursor: null,
          activeTurnId: turns[tid] ?? null,
        };
      }
      if (method === 'listCodexModels') return {
        data: [{ model: 'gpt-6.2-astra', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }],
        complete: true, nextCursor: null, generation: 'm1', fetchedAt: 1,
      };
      if (method === 'sendChatFrame') { queueMicrotask(() => handleRpc(JSON.parse(params.frame))); }
      return {};
    },
  };
})();
"""


def apply_font_scale(page, scale):
    if scale == 1.0:
        return
    page.evaluate("""scale => {
      for (const sheet of document.styleSheets) {
        const adjust = rules => {
          for (const rule of rules) {
            if (rule.style?.fontSize?.includes('px')) {
              rule.style.fontSize = rule.style.fontSize.replace(/([0-9.]+)px/g, (_, v) => `${Number(v) * scale}px`);
            }
            if (rule.cssRules) adjust(rule.cssRules);
          }
        };
        adjust(sheet.cssRules);
      }
    }""", scale)


def run_all_four_scenarios(browser, port):
    page = browser.new_page(viewport={'width': 393, 'height': 852}, is_mobile=True, has_touch=True)
    page.set_default_timeout(6000)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.add_init_script(V3_FIXTURE)
    page.goto(f'http://127.0.0.1:{port}')

    # Consent invariant: before enabling, ONLY status may run (0 sync/radar/memory/ask calls!)
    fab = page.locator('.bl-fab')
    expect(fab).to_be_visible()
    expect(fab).to_have_text('管家')
    fab.click()
    dialog = page.locator('.bl')
    expect(dialog).to_be_visible()
    expect(dialog.get_by_role('button', name='在这台手机上启用', exact=True)).to_be_enabled()
    modes_before = page.evaluate('v3Fixture.butlerModes')
    assert all(m == 'status' for m in modes_before), f'Unexpected calls before consent: {modes_before}'

    # Enable Butler
    dialog.get_by_role('button', name='在这台手机上启用', exact=True).click()
    expect(dialog.get_by_role('button', name='雷达', exact=True)).to_be_visible()

    # Welcome Room shows max 2 compact Radar pills ("需要我 · 3" and "进行中 · 2")
    radar_pills = dialog.locator('.bl-radar-strip .bl-radar-pill')
    expect(radar_pills).to_have_count(2)
    expect(radar_pills.nth(0)).to_contain_text('需要我 · 3')
    expect(radar_pills.nth(1)).to_contain_text('进行中 · 2')

    # --- S1: "阻抗提升怎么样了？" ---
    field = dialog.locator('footer textarea')
    field.fill('阻抗提升怎么样了？')
    dialog.get_by_role('button', name='提问', exact=True).click()

    expect(dialog.locator('.bl-source')).to_have_count(1)
    expect(dialog.locator('.bl-source').first).to_contain_text('IB_NSAR 阻抗提升主线仿真')
    expect(dialog.locator('.bl-source').first).to_contain_text('分钟前')
    # Verify NO nested button inside .bl-source!
    assert dialog.locator('.bl-source button').count() == 0

    # Verify 0.7.6 CopyButton present and copies pure reply text (no .bl-source-actions text!)
    copy_btn = dialog.locator('.bl-msg:not(.mine) .dd-reply-copy').last
    expect(copy_btn).to_be_visible()
    copy_btn.click()
    copied = page.evaluate('v3Fixture.copied')
    assert copied and '增益提升 6.2 dB' in copied and '记作主线程' not in copied, copied

    # Secondary discussion separated in collapsible .bl-sources-secondary
    secondary = dialog.locator('.bl-sources-secondary')
    expect(secondary).to_be_visible()
    expect(secondary).to_contain_text('其他相关讨论（1）')
    secondary.locator('summary').click()
    expect(secondary.locator('.bl-secondary-source')).to_contain_text('阻抗提升早期调研记录')

    # Fix #2: HTTP 200 { ok: false, reason: 'directory_unverifiable' } from memory_alias MUST fail closed
    # with clear temporary hint & NEVER show false ✓ 已记作主线程!
    bind_btn = dialog.locator('.bl-source-actions .bl-bind-chip').first
    expect(bind_btn).to_contain_text('记作主线程 · 阻抗提升')
    page.evaluate("() => { v3Fixture.rejectNextAliasReason = 'directory_unverifiable'; }")
    bind_btn.click()
    expect(dialog.locator('.bl-source-actions .bl-action-error')).to_contain_text('当前会话目录尚未同步完成，暂时无法确认目标，请稍后重试。')
    expect(dialog.locator('.bl-bound-pill')).to_have_count(0)

    # B1: HTTP 200 { ok: false, reason: 'scope_mismatch' } from memory_alias MUST also fail closed!
    page.evaluate("() => { v3Fixture.rejectNextAliasReason = 'scope_mismatch'; }")
    bind_btn.click()
    expect(dialog.locator('.bl-source-actions .bl-action-error')).to_contain_text('作用域已变化')
    expect(dialog.locator('.bl-bound-pill')).to_have_count(0)

    # 1-tap 记作主线程 -> calls memory_alias(action='set_primary') -> confirmed!
    bind_btn.click()
    expect(dialog.locator('.bl-bound-pill')).to_contain_text('已记作主线程 · 阻抗提升')
    alias_calls = page.evaluate('v3Fixture.aliasCalls')
    assert len(alias_calls) == 3 and alias_calls[-1]['action'] == 'set_primary' and alias_calls[-1]['target']['id'] == 'ib-main-001', alias_calls

    # Fix #3: ambiguous_alias with 1 online + 1 offline candidate displays BOTH (clickable .bl-source +
    # read-only sibling .bl-ambiguous-strip outside .bl-source and .bl-msg-text) and NEVER auto-reads!
    history_before_ambig = len(page.evaluate('v3Fixture.readHistoryCalls'))
    field.fill('同名离线歧义怎么样了？')
    dialog.get_by_role('button', name='提问', exact=True).click()
    ambig_msg = dialog.locator('.bl-msg:not(.mine)').last
    expect(ambig_msg.locator('.bl-source')).to_have_count(1)
    expect(ambig_msg.locator('.bl-source').first).to_contain_text('IB_NSAR 阻抗提升主线仿真')
    assert ambig_msg.locator('.bl-source button').count() == 0
    ambig_strip = ambig_msg.locator('.bl-ambiguous-strip')
    expect(ambig_strip).to_be_visible()
    expect(ambig_strip).to_contain_text('Claude · ProjectB（临时离线）')
    assert ambig_strip.locator('button').count() == 0
    assert ambig_msg.locator('.bl-msg-text .bl-ambiguous-strip').count() == 0
    assert ambig_msg.locator('.bl-source .bl-ambiguous-strip').count() == 0
    # CopyButton copies pure reply text without the status strip text!
    ambig_msg.locator('.dd-reply-copy').click()
    copied_ambig = page.evaluate('v3Fixture.copied')
    assert copied_ambig and '核心仿真' in copied_ambig and '其他同名候选' not in copied_ambig, copied_ambig
    # Never auto-reads either thread!
    assert len(page.evaluate('v3Fixture.readHistoryCalls')) == history_before_ambig

    # Honest unverified-primary notice when only old research matches
    field.fill('查一下旧调研未核实情况')
    dialog.get_by_role('button', name='提问', exact=True).click()
    notice = dialog.locator('.bl-notice-strip').last
    expect(notice).to_be_visible()
    expect(notice).to_contain_text('主线程最新进展尚未核实')
    expect(notice).to_contain_text('仍有 4 条较早会话未完成深度索引')

    # --- S2: "再让他对比一下上一版。" ---
    field.fill('再让他对比一下上一版。')
    dialog.get_by_role('button', name='提问', exact=True).click()
    draft_card = dialog.locator('.bl-draft-card')
    expect(draft_card).to_be_visible()
    expect(draft_card).to_contain_text('待确认 · 尚未发送')
    expect(draft_card).to_contain_text('沿用原任务')
    expect(draft_card).to_contain_text('IB_NSAR 阻抗提升主线仿真')

    # Manual verify + confirm send:
    # Fix #2: POST /verify returning { ok: false, reason: 'directory_unverifiable' } MUST fail closed with clear
    # temporary hint, NEVER falsely say 目标会话已失效, preserve draft & target, and dispatch 0 messages!
    dialog.get_by_role('button', name='核对原会话', exact=True).click()
    confirm_send = dialog.get_by_role('button', name='确认发送', exact=True)
    expect(confirm_send).to_be_enabled()
    page.evaluate("() => { v3Fixture.rejectNextVerifyReason = 'directory_unverifiable'; }")
    confirm_send.click()
    blocked_receipt = dialog.locator('.bl-receipt-card').last
    expect(blocked_receipt).to_contain_text('当前会话目录尚未同步完成，暂时无法确认目标，请稍后重试。')
    expect(blocked_receipt).not_to_contain_text('目标会话已失效')
    expect(draft_card).to_be_visible()
    expect(draft_card.locator('textarea')).to_have_value('请把当前方案与上一版阻抗提升参数做逐项对比并列出差异表。')
    assert page.evaluate("v3Fixture.calls.filter(c => c.method === 'turn/start').length") == 0

    # Retry confirm send once directory is verifiable -> succeeds -> .bl-receipt-card
    confirm_send = dialog.get_by_role('button', name='确认发送', exact=True)
    expect(confirm_send).to_be_enabled()
    confirm_send.click()

    page.wait_for_function("() => v3Fixture.calls.filter(c => c.method === 'turn/start').length === 1")
    assert page.evaluate("v3Fixture.verifyCalls.at(-1).target.id") == 'ib-main-001'
    receipt = dialog.locator('.bl-receipt-card').last
    expect(receipt).to_be_visible()
    # Fix #4: Explicitly distinguishes accepted from completed, with ZERO premature summarize button!
    expect(receipt).to_contain_text('已接收 · 等待开始')
    expect(receipt).not_to_contain_text('已完成')
    expect(receipt.get_by_role('button', name='让管家总结结果', exact=True)).to_have_count(0)

    # Fix #2 + B1: HTTP 200 { ok: false, reason: 'directory_unverifiable' } from POST /watch in toggleReceiptWatch
    # MUST fail closed with clear temporary hint & NEVER show 已盯办 · 取消!
    watch_btn = receipt.get_by_role('button', name='盯住直到完成', exact=True)
    expect(watch_btn).to_be_visible()
    page.evaluate("() => { v3Fixture.rejectNextWatchReason = 'directory_unverifiable'; }")
    watch_btn.click()
    expect(dialog.locator('.bl-dock-hint')).to_contain_text('当前会话目录尚未同步完成，暂时无法确认目标，请稍后重试。')
    expect(receipt.get_by_role('button', name='盯住直到完成', exact=True)).to_be_visible()
    expect(receipt.get_by_role('button', name='已盯办 · 取消', exact=True)).to_have_count(0)

    # 1-tap [盯住直到完成] -> toggles to [已盯办 · 取消]
    watch_btn.click()
    expect(receipt.get_by_role('button', name='已盯办 · 取消', exact=True)).to_be_visible()
    active_watch_calls = page.evaluate("v3Fixture.watchCalls.filter(c => (c.triggers || []).length > 0)")
    assert len(active_watch_calls) == 2, active_watch_calls
    assert active_watch_calls[-1]['target']['id'] == 'ib-main-001'
    assert active_watch_calls[-1]['taskId'] == 'task-ib-main'
    assert set(active_watch_calls[-1]['triggers']) == {'completed', 'background_finished', 'waiting', 'failed', 'disconnected'}

    # B2: resolvedVia === 'bound_task_followup' displays 沿用原任务 even when taskId is absent!
    field.fill('跟进上一版无任务ID')
    dialog.get_by_role('button', name='提问', exact=True).click()
    followup_no_task = dialog.locator('.bl-draft-card')
    expect(followup_no_task).to_be_visible()
    expect(followup_no_task).to_contain_text('沿用原任务')
    followup_no_task.get_by_role('button', name='取消', exact=True).click()
    expect(dialog.locator('.bl-draft-card')).to_have_count(0)

    # --- S3: "做完告诉我，有问题再找我。" + Live WS Transitions + Steer Preview + Lazy Summary ---
    field.fill('做完告诉我，有问题再找我。')
    dialog.get_by_role('button', name='提问', exact=True).click()
    watch_confirm = dialog.locator('.bl-watch-confirm').last
    expect(watch_confirm).to_be_visible()
    # Fix #2: POST /watch returning directory_unverifiable in confirmWatchSuggestion fails closed with clear hint!
    page.evaluate("() => { v3Fixture.rejectNextWatchReason = 'directory_unverifiable'; }")
    watch_confirm.get_by_role('button', name='开启盯办', exact=True).click()
    expect(watch_confirm.locator('.bl-action-error')).to_contain_text('当前会话目录尚未同步完成，暂时无法确认目标，请稍后重试。')
    expect(watch_confirm).not_to_contain_text('已开启盯办')
    watch_confirm.get_by_role('button', name='开启盯办', exact=True).click()
    expect(watch_confirm).to_contain_text('已开启盯办')

    # B5 + B1: Ambiguous watchSuggestion (target: null, 2 candidates) MUST render multi-candidate picker chips,
    # NEVER auto-select candidate #1, and honor ok:false before confirming explicit candidate #2!
    field.fill('有多个候选做完告诉我')
    dialog.get_by_role('button', name='提问', exact=True).click()
    ambig_watch = dialog.locator('.bl-watch-confirm').last
    expect(ambig_watch).to_be_visible()
    expect(ambig_watch.get_by_role('button', name='开启盯办', exact=True)).to_have_count(0)
    cand_chips = ambig_watch.locator('.bl-watch-cand-chip')
    expect(cand_chips).to_have_count(2)
    expect(cand_chips.nth(0)).to_contain_text('IB_NSAR 阻抗提升主线仿真')
    expect(cand_chips.nth(1)).to_contain_text('阻抗提升早期调研记录')
    # Reject first with ok:false -> surfaces error, stays pending
    page.evaluate("() => { v3Fixture.rejectNextWatchReason = 'workspace_mismatch'; }")
    cand_chips.nth(1).click()
    expect(ambig_watch.locator('.bl-action-error')).to_contain_text('工作区已变化')
    expect(ambig_watch).not_to_contain_text('已开启盯办')
    # Retry clicking candidate #2 -> succeeds for ib-disc-002 (NOT ib-main-001!)
    cand_chips.nth(1).click()
    expect(ambig_watch).to_contain_text('已开启盯办 · 阻抗提升早期调研记录')
    assert page.evaluate("v3Fixture.watchCalls.at(-1).target.id") == 'ib-disc-002'

    # Live WS butler.watch.event transitions: accepted -> running -> steer -> completed
    page.evaluate("""() => v3Fixture.emitWatchFrame({
      type: 'butler.watch.event',
      watchId: 'task-ib-main',
      taskId: 'task-ib-main',
      agent: 'codex',
      threadId: 'ib-main-001',
      title: 'IB_NSAR 阻抗提升主线仿真',
      reportKind: 'state',
      lifecycleState: 'running',
      notify: false,
      at: Date.now(),
    })""")
    expect(receipt).to_contain_text('执行中')

    page.evaluate("""() => v3Fixture.emitWatchFrame({
      type: 'butler.watch.event',
      watchId: 'task-ib-main',
      taskId: 'task-ib-main',
      agent: 'codex',
      threadId: 'ib-main-001',
      title: 'IB_NSAR 阻抗提升主线仿真',
      reportKind: 'steer',
      lastSteerPreview: '顺手把上一版相位裕度表也拉出来',
      notify: false,
      at: Date.now(),
    })""")
    expect(receipt.locator('.bl-receipt-steer')).to_contain_text('顺手把上一版相位裕度表也拉出来')
    expect(receipt).to_contain_text('执行中')

    page.evaluate("""() => v3Fixture.emitWatchFrame({
      type: 'butler.watch.event',
      watchId: 'task-ib-main',
      taskId: 'task-ib-main',
      agent: 'codex',
      threadId: 'ib-main-001',
      title: 'IB_NSAR 阻抗提升主线仿真',
      reportKind: 'result',
      canonicalKind: 'completed',
      lifecycleState: 'completed',
      snippet: '仿真完成，输入阻抗达 18.4 MΩ',
      alertKey: 'task-ib-main:result:run-9',
      notify: true,
      at: Date.now(),
    })""")
    expect(receipt).to_contain_text('已完成')

    # Lazy 1-tap [让管家总结结果] triggers intentHint: { kind: 'read', target }!
    receipt.get_by_role('button', name='让管家总结结果', exact=True).click()
    expect(dialog.locator('.bl-msg:not(.mine)').last).to_contain_text('输入阻抗提升至 18.4 MΩ')
    last_ask = page.evaluate('v3Fixture.askCalls.at(-1)')
    assert last_ask.get('intentHint', {}).get('kind') == 'read', last_ask
    assert last_ask.get('intentHint', {}).get('target', {}).get('id') == 'ib-main-001', last_ask

    # --- S4: "只看今天要我决定的事。" (Decision Inbox + Mute + Unwatch + Ack + Navigate Back) ---
    dialog.get_by_role('button', name='雷达', exact=True).click()
    radar = dialog.locator('.bl-radar')
    expect(radar).to_be_visible()
    expect(radar).to_contain_text('最后核实')

    # All 3 groups visible by default
    needs_region = radar.get_by_role('region', name='需要我')
    progress_region = radar.get_by_role('region', name='进行中')
    done_region = radar.get_by_role('region', name='已完成')
    expect(needs_region).to_be_visible()
    expect(progress_region).to_be_visible()
    expect(done_region).to_be_visible()

    # Fix #4: accepted task stays strictly in 进行中 (with 已接收 · 等待开始, NOT 已完成, NO premature summarize button!)
    acc_card = progress_region.locator('.bl-radar-item').filter(has_text='已接收尚未开跑任务')
    expect(acc_card).to_be_visible()
    expect(acc_card).to_contain_text('已接收 · 等待开始')
    expect(acc_card.get_by_role('button', name='让管家总结结果', exact=True)).to_have_count(0)
    expect(done_region).not_to_contain_text('已接收尚未开跑任务')

    # Fix #2: Memory view handleAddBinding with directory_unverifiable fails closed with clear temporary hint!
    radar.get_by_role('tab', name='记忆与主线程', exact=True).click()
    mem_view = dialog.locator('.bl-memory')
    expect(mem_view).to_be_visible()
    mem_view.get_by_role('button', name='+ 新增绑定', exact=True).click()
    mem_view.locator('input[placeholder*="核心算法"]').fill('临时别名')
    page.evaluate("() => { v3Fixture.rejectNextAliasReason = 'directory_unverifiable'; }")
    mem_view.get_by_role('button', name='设为唯一主线程', exact=True).click()
    expect(mem_view.locator('.bl-notice-error')).to_contain_text('当前会话目录尚未同步完成，暂时无法确认目标，请稍后重试。')
    expect(mem_view.locator('.bl-notice-ok')).to_have_count(0)
    mem_view.get_by_role('tab', name='工作雷达', exact=False).click()
    expect(radar).to_be_visible()

    # Fix #6: Question-cleared silent butler.watch.event (reportKind: 'state', notify: false) removes item from 需要我!
    expect(needs_region).to_contain_text('Claude 缺少参数确认')
    page.evaluate("""() => v3Fixture.emitWatchFrame({
      type: 'butler.watch.event',
      agent: 'claude',
      threadId: '20000000-0000-4000-8000-000000000088',
      scope: JSON.stringify(['wsl', 'Ubuntu', 'dev', 'synth']),
      reportKind: 'state',
      trigger: 'question_cleared',
      lifecycleState: 'idle',
      notify: false,
      at: Date.now(),
    })""")
    expect(needs_region).not_to_contain_text('Claude 缺少参数确认')
    expect(done_region).not_to_contain_text('Claude 缺少参数确认')

    # Toggle "只看今天要我决定的事":
    # - Keeps live pending Codex approval EVEN WITH updatedAt == 0!
    # - Question-cleared Claude item stays gone!
    # - Filters OUT yesterday's non-live AG failure!
    radar.locator('.bl-radar-filter').click()
    expect(radar).to_contain_text('回归脚本权限审批')
    expect(radar).not_to_contain_text('Claude 缺少参数确认')
    expect(radar).not_to_contain_text('AG 昨天已失败的旧任务')

    # Mute Codex approval item -> watch_mute called, flips to 取消静音 & 已静音 badge!
    codex_card = radar.locator('.bl-radar-item').filter(has_text='回归脚本权限审批')
    # Verify NO nested button inside .bl-radar-main!
    assert codex_card.locator('.bl-radar-main button').count() == 0
    codex_card.get_by_role('button', name='静音', exact=True).click()
    expect(codex_card.get_by_role('button', name='取消静音', exact=True)).to_be_visible()
    expect(codex_card).to_contain_text('已静音')
    mute_calls = page.evaluate('v3Fixture.watchMuteCalls')
    assert len(mute_calls) == 1 and mute_calls[0]['muted'] is True and mute_calls[0]['ttlMs'] > 0, mute_calls

    # B3: Ack item -> watch_ack called WITH alertKey!
    codex_card.get_by_role('button', name='已读', exact=True).click()
    page.wait_for_function('() => v3Fixture.watchAckCalls.length === 1')
    ack_calls = page.evaluate('v3Fixture.watchAckCalls')
    assert ack_calls[0].get('alertKey') == 'task-app-003:needs:approval-1', ack_calls

    # Unwatch item -> watch_remove called
    codex_card.get_by_role('button', name='取消关注', exact=True).click()
    page.wait_for_function('() => v3Fixture.watchRemoveCalls.length >= 1')
    assert page.evaluate("v3Fixture.watchRemoveCalls.at(-1).watchId") == 'task-app-003'

    # Switch back to all groups -> test lazy [让管家总结结果] from completed group too
    radar.locator('.bl-radar-filter').click()
    done_card = radar.locator('.bl-radar-item').filter(has_text='阻抗提升早期调研记录')
    expect(done_card.get_by_role('button', name='让管家总结结果', exact=True)).to_be_visible()

    # Tap main Radar card -> closes Butler and opens original thread directly!
    codex_card.locator('.bl-radar-main').click()
    expect(dialog).to_have_count(0)
    expect(page.locator('.dd-crumb-path b')).to_have_text('回归脚本权限审批')

    # Return to Workbench -> verify .bl-fab-live has amber needs-me tint with ZERO added text!
    page.get_by_role('button', name='全部对话', exact=True).click()
    page.get_by_role('complementary', name='全部对话').get_by_role('button', name='回到工作台', exact=True).click()
    expect(fab).to_have_text('管家')
    expect(page.locator('.bl-fab-live[data-needs-me="true"]')).to_be_visible()

    assert not errors, errors
    page.close()
    print('PASS S1/S2/S3/S4 Chief-of-Staff E2E flows', flush=True)


def run_layout_and_degradation_checks(browser, port):
    for width, scale in [(320, 1.3), (393, 1.0)]:
        for skin in ('xiao-li', 'da-fei-yu'):
            page = browser.new_page(viewport={'width': width, 'height': 810}, is_mobile=True, has_touch=True)
            page.set_default_timeout(6000)
            errors = []
            page.on('pageerror', lambda e: errors.append(str(e)))
            page.add_init_script(V3_FIXTURE)
            page.add_init_script(f"""
              localStorage.setItem('agentrelay.butler.enabled:http://100.64.0.9:4556', 'yes');
              localStorage.setItem('agentrelay.butler.companion.v1', JSON.stringify({{
                stageMode: 'stage', avatar: '{skin}', avatarLocked: true,
              }}));
            """)
            page.goto(f'http://127.0.0.1:{port}')
            apply_font_scale(page, scale)

            page.locator('.bl-fab').click()
            dialog = page.locator('.bl')
            expect(dialog).to_be_visible()
            expect(dialog.locator('.bl-radar-strip .bl-radar-pill')).to_have_count(2)

            # 1. Zero horizontal overflow & header buttons >= 44x44
            metrics = page.evaluate("""() => {
              const bl = document.querySelector('.bl');
              const headerBtns = [...bl.querySelectorAll('.bl-header button')].map(b => {
                const r = b.getBoundingClientRect();
                return { label: b.getAttribute('aria-label') || b.textContent.trim(), w: Math.round(r.width), h: Math.round(r.height) };
              });
              const strip = bl.querySelector('.bl-radar-strip').getBoundingClientRect();
              const stage = bl.querySelector('.bl-stage-welcome')?.getBoundingClientRect();
              const pills = [...bl.querySelectorAll('.bl-radar-strip .bl-radar-pill')].map(p => ({
                h: Math.round(p.getBoundingClientRect().height),
                clipped: p.scrollWidth > p.clientWidth + 2,
              }));
              const toolbarCount = bl.querySelectorAll('.bl-toolbar button').length;
              return {
                overflow: bl.scrollWidth > innerWidth + 1,
                docOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
                headerBtns,
                toolbarCount,
                pillCount: pills.length,
                pills,
                stripTop: Math.round(strip.top),
                stageMidY: stage ? Math.round(stage.top + stage.height * 0.45) : 0,
              };
            }""")
            assert not metrics['overflow'] and not metrics['docOverflow'], (width, scale, skin, metrics)
            assert metrics['toolbarCount'] == 4, (width, scale, skin, metrics)
            assert metrics['pillCount'] <= 2, metrics
            assert all(b['w'] >= 44 and b['h'] >= 44 for b in metrics['headerBtns']), (width, scale, skin, metrics)
            assert all(p['h'] <= 36 for p in metrics['pills']), (width, scale, skin, metrics)
            # Radar strip stays in bottom overlay below the character's head/face focal zone!
            assert metrics['stripTop'] >= metrics['stageMidY'], (width, scale, skin, metrics)

            # 2. Voice hold toolbar invariant: strictly 1 visible button in .bl-toolbar!
            talk = dialog.get_by_role('button', name='按住说话', exact=True)
            tbox = talk.bounding_box()
            page.mouse.move(tbox['x'] + 12, tbox['y'] + 16)
            page.mouse.down()
            expect(dialog.get_by_role('button', name='松开转写 · 上滑取消', exact=True)).to_be_visible()
            assert dialog.locator('.bl-toolbar button:visible').count() == 1
            page.mouse.up()

            # 3. Short viewport (max-height: 600px) hides Welcome Radar strip cleanly!
            page.set_viewport_size({'width': width, 'height': 580})
            expect(dialog.locator('.bl-radar-strip')).to_be_hidden()
            assert page.evaluate("document.querySelector('.bl').scrollWidth <= innerWidth + 1")
            page.set_viewport_size({'width': width, 'height': 810})

            # 4. Open Radar subview via header 雷达 button -> zero overflow at 320px x 130%!
            dialog.get_by_role('button', name='雷达', exact=True).click()
            expect(dialog.locator('.bl-radar')).to_be_visible()
            assert page.evaluate("document.querySelector('.bl').scrollWidth <= innerWidth + 1"), (width, scale, skin)
            assert page.evaluate("""() => [...document.querySelectorAll('.bl-header button')].every(b => {
              const r = b.getBoundingClientRect();
              return r.width >= 44 && r.height >= 44;
            })""")

            # 4b. B5 ambiguous multi-candidate watchSuggestion picker & Fix #3 ambiguous_alias offline strip -> zero overflow at 320px x 130%!
            dialog.get_by_role('button', name='返回', exact=True).click()
            dialog.locator('footer textarea').fill('有多个候选做完告诉我')
            dialog.get_by_role('button', name='提问', exact=True).click()
            expect(dialog.locator('.bl-watch-confirm .bl-watch-cand-chip')).to_have_count(2)
            dialog.locator('footer textarea').fill('同名离线歧义怎么样了？')
            dialog.get_by_role('button', name='提问', exact=True).click()
            expect(dialog.locator('.bl-ambiguous-strip')).to_contain_text('Claude · ProjectB（临时离线）')
            assert page.evaluate("document.querySelector('.bl').scrollWidth <= innerWidth + 1"), (width, scale, skin)
            assert page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1"), (width, scale, skin)
            assert not errors, errors
            page.close()

    # 5. V2 gateway degradation check: Radar & Watch UI cleanly hidden with 0 radar calls!
    v2_page = browser.new_page(viewport={'width': 393, 'height': 810}, is_mobile=True, has_touch=True)
    v2_page.set_default_timeout(6000)
    v2_page.add_init_script(V3_FIXTURE + "\nv3Fixture.mode = 'v2';")
    v2_page.goto(f'http://127.0.0.1:{port}')
    v2_page.locator('.bl-fab').click()
    v2_page.locator('.bl').get_by_role('button', name='在这台手机上启用', exact=True).click()
    expect(v2_page.locator('.bl').get_by_role('button', name='雷达', exact=True)).to_have_count(0)
    expect(v2_page.locator('.bl .bl-radar-strip')).to_have_count(0)
    assert 'radar' not in v2_page.evaluate('v3Fixture.butlerModes')
    v2_page.close()
    print('PASS Layout (320px x 130% & 393px x 100%, xiao-li & da-fei-yu, <=600px hide) & V2 degradation', flush=True)


def main():
    here = Path(__file__).resolve().parent
    parser = argparse.ArgumentParser()
    parser.add_argument('--dist', type=Path, default=here.parent / 'dist')
    args = parser.parse_args()
    if not (args.dist / 'index.html').is_file():
        parser.error('Build mobile dist first.')
    with ThreadingHTTPServer(('127.0.0.1', 0), partial(QuietFiles, directory=args.dist)) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            with sync_playwright() as pw:
                browser = pw.chromium.launch(channel='chrome', headless=True)
                run_all_four_scenarios(browser, server.server_port)
                run_layout_and_degradation_checks(browser, server.server_port)
                browser.close()
        finally:
            server.shutdown()


if __name__ == '__main__':
    main()
