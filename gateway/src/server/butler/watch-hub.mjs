import { createHash } from 'node:crypto';
import { QuestionTracker } from '../question-tracker.js';
import { asyncQuestions, questionItemId } from '../../shared/async-user-input.js';
import { conversationInputId } from '../../shared/question-continuation.js';
import {
  buildBlockerState,
  catalogue,
  clean,
  key,
  pool,
} from './library.mjs';
import {
  DEFAULT_WATCH_TRIGGERS,
  MAX_ACTIVE_WATCHES_PER_DEVICE,
  scrubSteerPreview,
} from './store.mjs';

export const DISCONNECT_GRACE_MS = 15_000;

export const REPORT_KIND_BITS = Object.freeze({
  needs: 1 << 0,
  result: 1 << 1,
  failed: 1 << 2,
  steer: 1 << 3,
});

export const LIFECYCLE_LABELS = Object.freeze({
  queued_local: '手机待发',
  queued_remote: '电脑排队',
  accepted: '已接收 · 等待开始',
  running: '执行中',
  needs_me: '需要我',
  completed: '已完成',
  failed: '执行失败 · 未自动重发',
  disconnected: '连接中断 · 未自动重发',
});

export const NEEDS_ME_LABELS = Object.freeze({
  approval: '需要审批',
  missing_info: '需要补充信息',
  decision: '需要你做决定',
  failed: '执行失败 · 未自动重发',
  disconnected: '连接中断 · 未自动重发',
});

const UNSETTLED_DELIVERY_PHASES = new Set([
  '',
  'queued_local',
  'submitting',
  'queued_remote',
  'verified_pending',
  'uncertain',
]);

function parseTriggers(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(v => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function parseTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function claudeScopeFromRuntime(runtime) {
  if (!runtime || typeof runtime !== 'object') return '';
  return JSON.stringify([
    runtime.kind ?? 'native',
    runtime.distribution,
    runtime.user,
    runtime.storageKey ?? runtime.key,
  ]);
}

function extractCodexUserText(item) {
  if (!item || typeof item !== 'object') return '';
  if (typeof item.text === 'string' && item.text.trim()) return item.text;
  if (Array.isArray(item.content)) {
    return item.content
      .filter(part => part && part.type === 'text' && typeof part.text === 'string')
      .map(part => part.text)
      .join('\n');
  }
  return '';
}

function extractTurnQuestionKey(turnItems, addedIds) {
  const addedSet = new Set(addedIds);
  if (Array.isArray(turnItems) && addedSet.size > 0) {
    const matchedItemIds = [];
    const seen = new Set();
    for (const item of turnItems) {
      if (!item || typeof item !== 'object' || item.type !== 'agentMessage') continue;
      const itemId = typeof item.id === 'string' ? item.id.trim() : '';
      if (!itemId || seen.has(itemId)) continue;
      const qs = asyncQuestions(item.questions);
      if (!qs.length) continue;
      if (qs.some((_, idx) => addedSet.has(questionItemId(itemId, idx)))) {
        seen.add(itemId);
        matchedItemIds.push(itemId);
      }
    }
    if (matchedItemIds.length > 0) {
      return matchedItemIds.sort().join(',');
    }
  }
  return [...addedIds].sort().join(',');
}

function blockerFingerprint(blockers) {
  if (!Array.isArray(blockers) || !blockers.length) return '';
  const sig = blockers
    .map(b => `${b.kind}:${b.toolCategory}:${b.turnScope}:${b.safeReasonTag || ''}:${b.count || 1}`)
    .sort()
    .join('|');
  return createHash('sha256').update(sig).digest('hex').slice(0, 16);
}

function classifyNeedsCategory(blockers, liveRow, task) {
  if (Array.isArray(blockers) && blockers.length) {
    if (blockers.some(b => b.kind === 'approval_required')) return 'approval';
    if (blockers.some(b => b.kind === 'question_pending')) return 'missing_info';
    if (blockers.some(b => b.kind === 'turn_failed' || b.kind === 'command_failed' || b.kind === 'tool_failed' || b.kind === 'turn_cancelled')) {
      return 'failed';
    }
  }
  if (liveRow?.state === 'waiting') return 'decision';
  if (task?.lifecycle_state === 'disconnected') return 'disconnected';
  if (task?.lifecycle_state === 'failed' || liveRow?.state === 'error') return 'failed';
  if (task?.lifecycle_state === 'needs_me') return 'decision';
  return null;
}

export function buildAlertKey(watchId, reportKind, revisionOrRunId) {
  const rev = String(revisionOrRunId || '1').trim().replace(/\s+/g, '_').slice(0, 80) || '1';
  return `${watchId}:${reportKind}:${rev}`;
}

export function isTaskMuted(task, now = Date.now()) {
  if (!task) return false;
  const mutedUntil = Number(task.muted_until_ms || 0);
  return mutedUntil === -1 || mutedUntil > now;
}

export function isWatchActive(task, now = Date.now()) {
  if (!task) return false;
  if (task.cancelled_at_ms != null) return false;
  return Number(task.watch_enabled || 0) === 1 && Number(task.watch_expires_at_ms || 0) > now;
}

/**
 * Event-driven Chief-of-Staff watch & radar engine (ZERO idle LLM calls!).
 * Routes all butler.watch.* frames strictly via sendToAppKey/sendToPeer (NEVER EventJournal).
 */
export function createWatchHub({
  store,
  isDisabled = () => false,
  getActiveAppKeys = () => new Set(),
  sendToAppKey = null,
  sendToPeer = null,
  reconcileOp = null,
  createQuestionTracker = () => new QuestionTracker(),
  isOrdinaryUserInput = (item) => Boolean(conversationInputId(item)),
  clock = Date.now,
  disconnectGraceMs = DISCONNECT_GRACE_MS,
} = /** @type {any} */ ({})) {
  let closed = false;
  const disconnectTimers = new Map();
  const backgroundActiveKeys = new Set();

  // Bounded per-task / per-thread runtime tracking for run-ID continuity & authoritative QuestionTracker state.
  const MAX_TRACKED_TASKS = 512;
  const MAX_RUN_IDS_PER_TASK = 32;
  const MAX_ALERT_KEYS_PER_TASK = 64;
  let codexQuestions = typeof createQuestionTracker === 'function'
    ? createQuestionTracker()
    : new QuestionTracker();
  const retiredRunIdsByTask = new Map();
  const emittedAlertKeysByTask = new Map();
  const startedRunTasks = new Set();
  const preNeedsLifecycleByTask = new Map();
  const activeCodexApprovalsByThread = new Map();
  const codexApprovalThreadByReqId = new Map();
  const activeCodexServerQuestionsByThread = new Map();
  const codexServerQuestionThreadByReqId = new Map();

  const now = () => clock();
  const gate = {
    isDisabled: () => closed || isDisabled(),
    getActiveAppKeys,
  };

  function recordBoundedTaskSet(map, taskId, value, perTaskCap) {
    if (!taskId || !value) return;
    let set = map.get(taskId);
    if (!set) {
      set = new Set();
      map.set(taskId, set);
    } else {
      map.delete(taskId);
      map.set(taskId, set);
    }
    set.add(value);
    while (set.size > perTaskCap) set.delete(set.values().next().value);
    while (map.size > MAX_TRACKED_TASKS) map.delete(map.keys().next().value);
  }

  function recordRetiredRunId(taskId, runId) {
    recordBoundedTaskSet(retiredRunIdsByTask, taskId, runId, MAX_RUN_IDS_PER_TASK);
  }

  function isRetiredRunId(taskId, runId) {
    return Boolean(taskId && runId && retiredRunIdsByTask.get(taskId)?.has(runId));
  }

  function recordEmittedAlertKey(taskId, alertKey) {
    recordBoundedTaskSet(emittedAlertKeysByTask, taskId, alertKey, MAX_ALERT_KEYS_PER_TASK);
  }

  function hasEmittedAlertKey(taskId, alertKey) {
    return Boolean(taskId && alertKey && emittedAlertKeysByTask.get(taskId)?.has(alertKey));
  }

  function addThreadRequest(byThread, byReqId, threadId, reqId) {
    if (!threadId || !reqId) return;
    let set = byThread.get(threadId);
    if (!set) {
      set = new Set();
      byThread.set(threadId, set);
    }
    set.add(reqId);
    byReqId.set(reqId, threadId);
    while (byReqId.size > 1024) {
      const oldestReq = byReqId.keys().next().value;
      const oldThread = byReqId.get(oldestReq);
      byReqId.delete(oldestReq);
      if (oldThread) {
        const oldSet = byThread.get(oldThread);
        oldSet?.delete(oldestReq);
        if (oldSet && oldSet.size === 0) byThread.delete(oldThread);
      }
    }
  }

  function removeThreadRequest(byThread, byReqId, reqId) {
    const threadId = byReqId.get(reqId);
    if (!threadId) return null;
    byReqId.delete(reqId);
    const set = byThread.get(threadId);
    if (set) {
      set.delete(reqId);
      if (set.size === 0) byThread.delete(threadId);
    }
    return threadId;
  }

  function hasActiveCodexApproval(threadId, task) {
    if ((activeCodexApprovalsByThread.get(threadId)?.size || 0) > 0) return true;
    const lastKey = String(task?.last_report_key || '');
    // Preserve real server.request approvals even across restarts if no explicit resolution arrived.
    if (
      task?.lifecycle_state === 'needs_me' &&
      lastKey.includes(':needs:req_') &&
      !(activeCodexServerQuestionsByThread.get(threadId)?.size > 0)
    ) {
      return true;
    }
    return false;
  }

  function hasActiveCodexServerQuestion(threadId) {
    return (activeCodexServerQuestionsByThread.get(threadId)?.size || 0) > 0;
  }

  function rememberPreNeedsLifecycle(task) {
    if (!task?.task_id) return;
    if (['accepted', 'queued_local', 'queued_remote', 'running'].includes(task.lifecycle_state)) {
      preNeedsLifecycleByTask.set(task.task_id, task.lifecycle_state);
      while (preNeedsLifecycleByTask.size > MAX_TRACKED_TASKS) {
        preNeedsLifecycleByTask.delete(preNeedsLifecycleByTask.keys().next().value);
      }
    }
  }

  function restoreLifecycleAfterQuestion(task) {
    if (!task) return 'accepted';
    const remembered = preNeedsLifecycleByTask.get(task.task_id);
    if (remembered && ['accepted', 'queued_local', 'queued_remote', 'running'].includes(remembered)) {
      return remembered;
    }
    if (startedRunTasks.has(task.task_id)) return 'running';
    if (task.last_op_id || task.delivery_phase === 'accepted') return 'accepted';
    return 'running';
  }

  function isQuestionOnlyNeedsMe(task) {
    if (!task || task.lifecycle_state !== 'needs_me') return false;
    if (hasActiveCodexApproval(task.thread_id, task)) return false;
    if (hasActiveCodexServerQuestion(task.thread_id)) return false;
    return true;
  }

  function canDeliverToApp(appKey) {
    if (closed || !store || store.isClosed() || isDisabled()) return false;
    if (typeof appKey !== 'string' || !appKey) return false;
    if (typeof getActiveAppKeys === 'function') {
      const active = getActiveAppKeys();
      if (!active.has(appKey)) return false;
    }
    return true;
  }

  function safeSnippetForThread(threadKey, fallback = '', appKey = null) {
    if (!store || store.isClosed()) return clean(fallback).slice(0, 160);
    const t = now();
    const deviceDossier = appKey ? store.getDeviceDossier?.(appKey, threadKey) : null;
    const validDeviceMilestone =
      deviceDossier &&
      deviceDossier.invalidated_at_ms == null &&
      Number(deviceDossier.expires_at_ms || 0) > t
        ? deviceDossier.latest_milestone
        : '';
    const dossier = store.getDossier(threadKey);
    const raw = validDeviceMilestone || dossier?.latest_assistant_note || dossier?.goal || fallback;
    return clean(raw || '').slice(0, 160);
  }

  function formatSnapshotWatch(row, t) {
    const active = isWatchActive(row, t);
    const muted = isTaskMuted(row, t);
    return {
      watchId: row.task_id,
      taskId: row.task_id,
      agent: row.agent,
      provider: row.agent,
      threadId: row.thread_id,
      ...(row.scope ? { scope: row.scope } : {}),
      ...(row.workspace ? { workspace: row.workspace } : {}),
      ...(row.project ? { project: row.project } : {}),
      title: clean(row.title || '').slice(0, 120) || '未命名对话',
      watchEnabled: active,
      triggers: active ? parseTriggers(row.watch_triggers) : [],
      expiresAtMs: Number(row.watch_expires_at_ms || 0),
      mutedUntilMs: Number(row.muted_until_ms || 0),
      muted,
      lifecycleState: row.lifecycle_state || 'running',
      ...(row.delivery_phase ? { deliveryPhase: row.delivery_phase } : {}),
      ...(row.last_report_kind ? { lastReportKind: row.last_report_kind } : {}),
      ...(row.last_report_key ? { lastReportKey: row.last_report_key } : {}),
      ...(row.acked_report_key ? { ackedReportKey: row.acked_report_key } : {}),
      ...(row.last_steer_preview ? { lastSteerPreview: row.last_steer_preview } : {}),
      updatedAt: Number(row.updated_at_ms || 0),
    };
  }

  function buildSnapshotMessage(appKey, t = now()) {
    const rows = store.listSnapshotTasks(appKey, t);
    return {
      type: 'butler.watch.snapshot',
      generatedAt: t,
      watches: rows.map(r => formatSnapshotWatch(r, t)),
    };
  }

  function pushSnapshotToPeer(socket, appKey) {
    if (!sendToPeer || !canDeliverToApp(appKey)) return false;
    try {
      return Boolean(sendToPeer(socket, buildSnapshotMessage(appKey)));
    } catch {
      return false;
    }
  }

  function pushSnapshotToAppKey(appKey) {
    if (!sendToAppKey || !canDeliverToApp(appKey)) return 0;
    try {
      return sendToAppKey(appKey, buildSnapshotMessage(appKey), { foregroundOnly: false });
    } catch {
      return 0;
    }
  }

  function emitMutedEvent(appKey, row, { unwatched = false } = {}) {
    if (!sendToAppKey || !canDeliverToApp(appKey) || !row) return 0;
    const t = now();
    const msg = {
      type: 'butler.watch.muted',
      watchId: row.task_id,
      taskId: row.task_id,
      agent: row.agent,
      provider: row.agent,
      threadId: row.thread_id,
      ...(row.scope ? { scope: row.scope } : {}),
      muted: isTaskMuted(row, t),
      mutedUntilMs: Number(row.muted_until_ms || 0),
      watchEnabled: isWatchActive(row, t),
      ...(unwatched ? { unwatched: true } : {}),
      at: t,
    };
    try {
      return sendToAppKey(appKey, msg, { foregroundOnly: false });
    } catch {
      return 0;
    }
  }

  function hasActiveWatchForAgent(agent) {
    if (closed || !store || store.isClosed() || isDisabled()) return false;
    const active = typeof getActiveAppKeys === 'function' ? getActiveAppKeys() : new Set();
    if (!active || active.size === 0) return false;
    return store.hasActiveWatchForAgent(agent, active, now());
  }

  function clearDisconnectTimer(agent) {
    const existing = disconnectTimers.get(agent);
    if (existing) {
      clearTimeout(existing);
      disconnectTimers.delete(agent);
    }
  }

  function transitionTaskAndNotify(task, spec) {
    if (!task || !canDeliverToApp(task.app_key)) return { committed: false, notified: false };
    if (task.cancelled_at_ms != null) return { committed: false, notified: false };

    const t = now();
    const watchActive = isWatchActive(task, t);
    const muted = isTaskMuted(task, t);
    const mutedUntilMs = Number(task.muted_until_ms || 0);
    const triggers = parseTriggers(task.watch_triggers);
    const reportKind = spec.reportKind || null;
    const trigger = spec.trigger || null;

    // 1. Steer preview: scrubbed <= 120 chars, UI-only, STRICTLY notify: false (0 Android buzz!)
    if (reportKind === 'steer') {
      const preview = scrubSteerPreview(spec.steerPreview);
      if (!preview) return { committed: false, notified: false };
      if (task.last_steer_preview === preview && t - Number(task.updated_at_ms || 0) < 2000) {
        return { committed: false, notified: false };
      }
      const steerRev = spec.revisionOrRunId || createHash('sha256').update(preview).digest('hex').slice(0, 12);
      const alertKey = buildAlertKey(task.task_id, 'steer', steerRev);
      const lease = store.acquireLease({ appKey: task.app_key, kind: 'request' });
      try {
        const res = store.commitTaskTransition(lease, gate, {
          appKey: task.app_key,
          taskId: task.task_id,
          expectedVersion: Number(task.state_version || 1),
          patch: {
            last_steer_preview: preview,
            reported_kinds_mask: Number(task.reported_kinds_mask || 0) | REPORT_KIND_BITS.steer,
            updated_at_ms: t,
          },
          now: t,
        });
        if (!res.committed) return { committed: false, notified: false };
        let delivered = 0;
        if (watchActive && sendToAppKey && canDeliverToApp(task.app_key)) {
          delivered = sendToAppKey(
            task.app_key,
            {
              type: 'butler.watch.event',
              watchId: task.task_id,
              taskId: task.task_id,
              alertKey,
              reportKind: 'steer',
              trigger: 'steer',
              canonicalKind: 'steer',
              lifecycleState: res.task.lifecycle_state || task.lifecycle_state,
              ...(res.task.delivery_phase ? { deliveryPhase: res.task.delivery_phase } : {}),
              agent: task.agent,
              provider: task.agent,
              threadId: task.thread_id,
              ...(task.scope ? { scope: task.scope } : {}),
              ...(task.workspace ? { workspace: task.workspace } : {}),
              ...(task.project ? { project: task.project } : {}),
              title: clean(task.title || '').slice(0, 120) || '未命名对话',
              safeLabel: '桌面端有新插话',
              lastSteerPreview: preview,
              notify: false,
              muted,
              mutedUntilMs,
              at: t,
            },
            { foregroundOnly: false },
          );
        }
        return { committed: true, notified: false, delivered, task: res.task };
      } finally {
        lease.release();
      }
    }

    // 2. Actionable alertable reports: needs | failed | result
    if (reportKind === 'needs' || reportKind === 'failed' || reportKind === 'result') {
      const rev = spec.revisionOrRunId || task.run_id || String(t);
      const alertKey = buildAlertKey(task.task_id, reportKind, rev);
      const alreadyReported =
        task.last_report_key === alertKey ||
        task.acked_report_key === alertKey ||
        hasEmittedAlertKey(task.task_id, alertKey);
      const triggerSubscribed = watchActive && Boolean(trigger) && triggers.includes(trigger);

      const patch = {
        lifecycle_state: spec.lifecycleState || task.lifecycle_state,
        ...(spec.deliveryPhase !== undefined ? { delivery_phase: spec.deliveryPhase } : {}),
        ...(spec.runId ? { run_id: spec.runId } : {}),
        ...(spec.blockerFp !== undefined ? { last_blocker_fp: spec.blockerFp } : {}),
        ...(spec.watermarkMs ? { thread_watermark_ms: spec.watermarkMs } : {}),
        updated_at_ms: t,
      };
      if (!alreadyReported) {
        patch.last_report_kind = reportKind;
        patch.last_report_key = alertKey;
        patch.last_report_at_ms = t;
        patch.reported_kinds_mask = Number(task.reported_kinds_mask || 0) | (REPORT_KIND_BITS[reportKind] || 0);
      }

      const lease = store.acquireLease({ appKey: task.app_key, kind: 'request' });
      try {
        const res = store.commitTaskTransition(lease, gate, {
          appKey: task.app_key,
          taskId: task.task_id,
          expectedVersion: Number(task.state_version || 1),
          patch,
          now: t,
        });
        if (!res.committed) return { committed: false, notified: false };
        if (!alreadyReported) {
          recordEmittedAlertKey(task.task_id, alertKey);
        }

        // Suppress re-push if alreadyReported OR muted OR trigger not subscribed!
        if (!triggerSubscribed || alreadyReported || muted) {
          return { committed: true, notified: false, suppressed: alreadyReported ? 'dedup' : muted ? 'muted' : 'trigger', task: res.task };
        }

        const safeLabel = spec.safeLabel || (
          reportKind === 'needs'
            ? (NEEDS_ME_LABELS[spec.needsMeCategory] || '需要你处理')
            : reportKind === 'failed'
              ? (trigger === 'disconnected' ? LIFECYCLE_LABELS.disconnected : LIFECYCLE_LABELS.failed)
              : (trigger === 'background_finished' ? '后台任务已完成' : '任务已完成')
        );
        const tk = key({ agent: task.agent, id: task.thread_id, scope: task.scope || '' });
        const snippet = reportKind === 'result'
          ? (spec.snippet ? clean(spec.snippet).slice(0, 160) : safeSnippetForThread(tk, '', task.app_key))
          : '';

        let delivered = 0;
        if (sendToAppKey && canDeliverToApp(task.app_key)) {
          delivered = sendToAppKey(
            task.app_key,
            {
              type: 'butler.watch.event',
              watchId: task.task_id,
              taskId: task.task_id,
              alertKey,
              reportKind,
              trigger,
              canonicalKind: trigger,
              lifecycleState: res.task.lifecycle_state,
              ...(res.task.delivery_phase ? { deliveryPhase: res.task.delivery_phase } : {}),
              agent: task.agent,
              provider: task.agent,
              threadId: task.thread_id,
              ...(task.scope ? { scope: task.scope } : {}),
              ...(task.workspace ? { workspace: task.workspace } : {}),
              ...(task.project ? { project: task.project } : {}),
              title: clean(task.title || '').slice(0, 120) || '未命名对话',
              safeLabel,
              ...(spec.needsMeCategory ? { needsMeCategory: spec.needsMeCategory } : {}),
              ...(snippet ? { snippet } : {}),
              notify: true,
              muted: false,
              mutedUntilMs,
              at: t,
            },
            { foregroundOnly: false },
          );
        }
        return { committed: true, notified: delivered > 0, delivered, alertKey, task: res.task };
      } finally {
        lease.release();
      }
    }

    // 3. Silent lifecycle/delivery transition (e.g. accepted -> running, question cleared): 0 Android buzz, UI sync frame
    const nextLifecycle = spec.lifecycleState || task.lifecycle_state;
    const nextDelivery = spec.deliveryPhase !== undefined ? spec.deliveryPhase : task.delivery_phase;
    const nextRunId = spec.runId || task.run_id;
    const hasBlockerFpChange = spec.blockerFp !== undefined && spec.blockerFp !== task.last_blocker_fp;
    if (
      nextLifecycle === task.lifecycle_state &&
      nextDelivery === task.delivery_phase &&
      nextRunId === task.run_id &&
      !hasBlockerFpChange
    ) {
      return { committed: false, notified: false, task };
    }

    const lease = store.acquireLease({ appKey: task.app_key, kind: 'request' });
    try {
      const res = store.commitTaskTransition(lease, gate, {
        appKey: task.app_key,
        taskId: task.task_id,
        expectedVersion: Number(task.state_version || 1),
        patch: {
          lifecycle_state: nextLifecycle,
          ...(spec.deliveryPhase !== undefined ? { delivery_phase: nextDelivery } : {}),
          ...(spec.runId ? { run_id: nextRunId } : {}),
          ...(spec.blockerFp !== undefined ? { last_blocker_fp: spec.blockerFp } : {}),
          updated_at_ms: t,
        },
        now: t,
      });
      if (!res.committed) return { committed: false, notified: false };
      let delivered = 0;
      if (watchActive && sendToAppKey && canDeliverToApp(task.app_key)) {
        delivered = sendToAppKey(
          task.app_key,
          {
            type: 'butler.watch.event',
            watchId: task.task_id,
            taskId: task.task_id,
            alertKey: buildAlertKey(task.task_id, 'state', `${nextLifecycle}_${nextRunId || t}`),
            reportKind: 'state',
            trigger: nextLifecycle,
            canonicalKind: nextLifecycle,
            lifecycleState: nextLifecycle,
            ...(nextDelivery ? { deliveryPhase: nextDelivery } : {}),
            ...(nextRunId ? { runId: nextRunId } : {}),
            ...(spec.cleared ? { cleared: true } : {}),
            agent: task.agent,
            provider: task.agent,
            threadId: task.thread_id,
            ...(task.scope ? { scope: task.scope } : {}),
            ...(task.workspace ? { workspace: task.workspace } : {}),
            ...(task.project ? { project: task.project } : {}),
            title: clean(task.title || '').slice(0, 120) || '未命名对话',
            safeLabel: LIFECYCLE_LABELS[nextLifecycle] || '状态更新',
            notify: false,
            muted,
            mutedUntilMs,
            at: t,
          },
          { foregroundOnly: false },
        );
      }
      return { committed: true, notified: false, delivered, task: res.task };
    } finally {
      lease.release();
    }
  }

  function matchingTasks(agent, threadId, scope = '') {
    if (closed || !store || store.isClosed() || isDisabled()) return [];
    const active = typeof getActiveAppKeys === 'function' ? getActiveAppKeys() : null;
    return store.findTasksByThread(agent, threadId, scope).filter(row => {
      if (row.cancelled_at_ms != null) return false;
      if (active && !active.has(row.app_key)) return false;
      return true;
    });
  }

  function handleProviderEvent(message) {
    if (closed || !store || store.isClosed() || isDisabled()) return;
    if (!message || typeof message !== 'object') return;
    const t = now();

    // 1. Codex server.request (approval / synchronous user-input request)
    if (message.type === 'server.request') {
      const params = message.params && typeof message.params === 'object' ? message.params : {};
      const threadId = typeof params.threadId === 'string'
        ? params.threadId
        : (typeof params.conversationId === 'string' ? params.conversationId : '');
      if (!threadId) return;
      const method = String(message.method || '');
      const isQ = /requestUserInput|askUser|question/i.test(method) || Array.isArray(params.questions);
      const rev = String(message.requestId ?? params.turnId ?? t);
      const reqKey = message.requestId != null ? String(message.requestId) : `req_${rev}`;
      if (isQ) {
        addThreadRequest(activeCodexServerQuestionsByThread, codexServerQuestionThreadByReqId, threadId, reqKey);
      } else {
        addThreadRequest(activeCodexApprovalsByThread, codexApprovalThreadByReqId, threadId, reqKey);
      }
      for (const task of matchingTasks('codex', threadId, '')) {
        rememberPreNeedsLifecycle(task);
        transitionTaskAndNotify(task, {
          lifecycleState: 'needs_me',
          reportKind: 'needs',
          trigger: 'waiting',
          needsMeCategory: isQ ? 'missing_info' : 'approval',
          revisionOrRunId: `req_${rev}`,
          safeLabel: isQ ? NEEDS_ME_LABELS.missing_info : NEEDS_ME_LABELS.approval,
        });
      }
      return;
    }

    if (message.type === 'server.request.resolved' && message.requestId != null) {
      const reqKey = String(message.requestId);
      const threadFromApproval = removeThreadRequest(activeCodexApprovalsByThread, codexApprovalThreadByReqId, reqKey);
      const threadFromServerQ = removeThreadRequest(activeCodexServerQuestionsByThread, codexServerQuestionThreadByReqId, reqKey);
      const threadId = threadFromApproval || threadFromServerQ;
      if (threadId) {
        const stillHasApproval = (activeCodexApprovalsByThread.get(threadId)?.size || 0) > 0;
        const stillHasServerQ = (activeCodexServerQuestionsByThread.get(threadId)?.size || 0) > 0;
        const stillHasAsyncQ = codexQuestions.pendingIds(threadId).size > 0;
        if (!stillHasApproval && !stillHasServerQ && !stillHasAsyncQ) {
          for (const task of matchingTasks('codex', threadId, '')) {
            if (task.lifecycle_state === 'needs_me') {
              transitionTaskAndNotify(task, {
                lifecycleState: restoreLifecycleAfterQuestion(task),
                blockerFp: null,
                cleared: true,
              });
            }
          }
        }
      }
      return;
    }

    // 2. Codex questions.snapshot (FULL count snapshot — omitted or <= 0 means 0 pending questions!)
    // NEVER emit count-based q_${count} alerts here (item/started emits keyed q_${runKey}_${questionKey} alerts!).
    if (message.type === 'questions.snapshot' && message.counts && typeof message.counts === 'object') {
      const counts = message.counts;
      const active = typeof getActiveAppKeys === 'function' ? getActiveAppKeys() : null;
      const codexTasks = (store.findActiveTasksByAgent?.('codex') || []).filter(row => !active || active.has(row.app_key));
      for (const task of codexTasks) {
        const count = Number(counts[task.thread_id] || 0);
        if (count <= 0) {
          // Clear ONLY question-only needs_me — NEVER clear real server.request approvals or failed/disconnected!
          if (isQuestionOnlyNeedsMe(task)) {
            transitionTaskAndNotify(task, {
              lifecycleState: restoreLifecycleAfterQuestion(task),
              blockerFp: null,
              cleared: true,
            });
          }
        }
      }
      return;
    }

    // 3. Codex bridge.status — >15s disconnect grace before notifying disconnected (never auto-resends!)
    if (message.type === 'bridge.status') {
      if (message.status === 'ready') {
        clearDisconnectTimer('codex');
        return;
      }
      if (message.status === 'offline') {
        if (disconnectTimers.has('codex')) return;
        const timer = setTimeout(() => {
          disconnectTimers.delete('codex');
          if (closed || !store || store.isClosed() || isDisabled()) return;
          const active = typeof getActiveAppKeys === 'function' ? getActiveAppKeys() : null;
          const tasks = store.findActiveWatchesByAgent('codex', now()).filter(row => !active || active.has(row.app_key));
          const stampBucket = Math.floor(now() / Math.max(1, disconnectGraceMs));
          for (const task of tasks) {
            if (task.lifecycle_state === 'completed' || task.lifecycle_state === 'failed') continue;
            transitionTaskAndNotify(task, {
              lifecycleState: 'disconnected',
              reportKind: 'failed',
              trigger: 'disconnected',
              needsMeCategory: 'disconnected',
              revisionOrRunId: `disc_${stampBucket}`,
              safeLabel: LIFECYCLE_LABELS.disconnected,
            });
          }
        }, disconnectGraceMs);
        timer.unref?.();
        disconnectTimers.set('codex', timer);
      }
      return;
    }

    if (message.type !== 'event') return;
    const method = typeof message.method === 'string' ? message.method : '';
    const params = message.params && typeof message.params === 'object' ? message.params : {};

    // 4. Codex lifecycle & authoritative QuestionTracker continuity events
    // Note: turn/completed ingests into codexQuestions ONLY after run-continuity checks so a late/unrelated
    // turn/completed from an earlier run can never pollute pending questions or resurrect needs_me.
    const codexThreadId = typeof params.threadId === 'string' ? params.threadId : '';
    const isCodexQuestionMethod =
      method === 'item/started' ||
      method === 'item/completed' ||
      method === 'turn/started' ||
      method === 'thread/deleted' ||
      method === 'thread/archived' ||
      method === 'thread/reverted';
    let qBeforeIds = null;
    let qAfterIds = null;
    let qAddedIds = [];
    if (codexThreadId && isCodexQuestionMethod) {
      qBeforeIds = codexQuestions.pendingIds(codexThreadId);
      codexQuestions.event(method, params);
      qAfterIds = codexQuestions.pendingIds(codexThreadId);
      qAddedIds = [...qAfterIds].filter(id => !qBeforeIds.has(id));
    }

    if (method === 'thread/deleted' || method === 'thread/archived' || method === 'thread/reverted') {
      if (codexThreadId && qBeforeIds && qBeforeIds.size > 0 && qAfterIds && qAfterIds.size === 0) {
        for (const task of matchingTasks('codex', codexThreadId, '')) {
          if (isQuestionOnlyNeedsMe(task)) {
            transitionTaskAndNotify(task, {
              lifecycleState: restoreLifecycleAfterQuestion(task),
              blockerFp: null,
              cleared: true,
            });
          }
        }
      }
      return;
    }

    if (method === 'turn/started') {
      const threadId = codexThreadId;
      if (!threadId) return;
      const runId = typeof params.turn?.id === 'string' && params.turn.id.trim()
        ? params.turn.id.trim()
        : (typeof params.turnId === 'string' && params.turnId.trim() ? params.turnId.trim() : undefined);
      for (const task of matchingTasks('codex', threadId, '')) {
        if (runId && isRetiredRunId(task.task_id, runId)) continue;
        if (task.run_id && runId && task.run_id !== runId) {
          recordRetiredRunId(task.task_id, task.run_id);
        }
        startedRunTasks.add(task.task_id);
        preNeedsLifecycleByTask.set(task.task_id, 'running');
        const keepApprovalNeeds = task.lifecycle_state === 'needs_me' && hasActiveCodexApproval(threadId, task);
        let currentTask = task;
        const startRes = transitionTaskAndNotify(currentTask, {
          lifecycleState: keepApprovalNeeds ? 'needs_me' : 'running',
          ...(runId ? { runId } : {}),
          ...(!keepApprovalNeeds && currentTask.lifecycle_state === 'needs_me' ? { blockerFp: null } : {}),
        });
        if (startRes.task) currentTask = startRes.task;
        if (qAddedIds.length > 0) {
          rememberPreNeedsLifecycle(currentTask);
          const runKey = runId || currentTask.run_id || 'norun';
          const questionKey = extractTurnQuestionKey(params.turn?.items, qAddedIds);
          transitionTaskAndNotify(currentTask, {
            lifecycleState: 'needs_me',
            reportKind: 'needs',
            trigger: 'waiting',
            needsMeCategory: 'missing_info',
            revisionOrRunId: `q_${runKey}_${questionKey}`,
            safeLabel: NEEDS_ME_LABELS.missing_info,
          });
        }
      }
      return;
    }

    if (method === 'item/started' || method === 'item/completed') {
      const threadId = codexThreadId;
      if (!threadId) return;
      const item = params.item && typeof params.item === 'object' ? params.item : null;
      if (!item) return;

      const eventTurnId = typeof params.turnId === 'string' && params.turnId.trim()
        ? params.turnId.trim()
        : (typeof params.turn?.id === 'string' && params.turn.id.trim() ? params.turn.id.trim() : '');

      // 4a. Newly added pending async question(s) confirmed by authoritative QuestionTracker!
      if (qAddedIds.length > 0) {
        const questionKey = (typeof item.id === 'string' && item.id.trim())
          ? item.id.trim()
          : [...qAddedIds].sort().join(',');
        for (const task of matchingTasks('codex', threadId, '')) {
          // Turn continuity guard: late item/completed on a superseded or non-current run MUST NOT resurrect needs_me or notify!
          if (eventTurnId && (isRetiredRunId(task.task_id, eventTurnId) || (task.run_id && eventTurnId !== task.run_id))) {
            continue;
          }
          rememberPreNeedsLifecycle(task);
          const runKey = eventTurnId || task.run_id || 'norun';
          transitionTaskAndNotify(task, {
            lifecycleState: 'needs_me',
            reportKind: 'needs',
            trigger: 'waiting',
            needsMeCategory: 'missing_info',
            revisionOrRunId: `q_${runKey}_${questionKey}`,
            safeLabel: NEEDS_ME_LABELS.missing_info,
          });
        }
        return;
      }

      // 4b. Question clearing confirmed ONLY when authoritative QuestionTracker drops pending count to 0!
      // Duplicate item/completed for an already-observed input leaves later prompts pending (afterIds.size > 0),
      // and partial answers on a multi-question card also leave afterIds.size > 0!
      const clearedByAuthoritativeTracker = Boolean(qBeforeIds && qBeforeIds.size > 0 && qAfterIds && qAfterIds.size === 0);
      const isOrdinaryInput = item.type === 'userMessage' && Boolean(isOrdinaryUserInput(item));
      const rawText = isOrdinaryInput ? extractCodexUserText(item) : '';
      const itemId = typeof item.id === 'string' ? item.id : undefined;

      if (clearedByAuthoritativeTracker || (method === 'item/started' && isOrdinaryInput && rawText.trim())) {
        for (const task of matchingTasks('codex', threadId, '')) {
          let currentTask = task;
          if (clearedByAuthoritativeTracker && isQuestionOnlyNeedsMe(currentTask)) {
            const clearRes = transitionTaskAndNotify(currentTask, {
              lifecycleState: restoreLifecycleAfterQuestion(currentTask),
              blockerFp: null,
              cleared: true,
            });
            if (clearRes.task) currentTask = clearRes.task;
          }
          // Only genuine ordinary user input populates steer preview (NEVER <send_user_message_question_reply> JSON)!
          if (method === 'item/started' && isOrdinaryInput && rawText.trim()) {
            transitionTaskAndNotify(currentTask, {
              reportKind: 'steer',
              steerPreview: rawText,
              revisionOrRunId: itemId,
            });
          }
        }
      }
      return;
    }

    if (method === 'turn/completed') {
      const threadId = typeof params.threadId === 'string' ? params.threadId : '';
      if (!threadId) return;
      const turn = params.turn && typeof params.turn === 'object' ? params.turn : {};
      const turnId = typeof turn.id === 'string' && turn.id.trim()
        ? turn.id.trim()
        : (typeof params.turnId === 'string' && params.turnId.trim() ? params.turnId.trim() : '');
      const status = typeof turn.status === 'string' ? turn.status.toLowerCase() : 'completed';
      const isFailed = status === 'failed' || status === 'error' || status === 'cancelled' || status === 'canceled' || status === 'interrupted';

      const tasks = matchingTasks('codex', threadId, '');
      const syncMatches = [];
      const asyncCandidates = [];

      for (const task of tasks) {
        if (turnId && isRetiredRunId(task.task_id, turnId)) continue;
        if (task.run_id) {
          // Recorded active run_id: ONLY an exact matching turnId may close/settle this run!
          if (!turnId || turnId !== task.run_id) {
            if (turnId) recordRetiredRunId(task.task_id, turnId);
            continue;
          }
          syncMatches.push(task);
          continue;
        }
        // Conservative Fix #5 guard for opId-backed tasks without a bound run_id (e.g. queued while an earlier turn is active):
        // NEVER bind an arbitrary turn/completed purely from active directory / running state — require explicit reconcileOp turnId match!
        if (task.last_op_id) {
          if (turnId && typeof reconcileOp === 'function') {
            asyncCandidates.push(task);
          } else if (turnId) {
            recordRetiredRunId(task.task_id, turnId);
          }
          continue;
        }
        // Passive watch without last_op_id and without run_id: allow matching running / needs_me tasks, never unstarted accepted!
        if (task.lifecycle_state === 'running' || task.lifecycle_state === 'needs_me') {
          syncMatches.push(task);
        }
      }

      // If no watched tasks exist on this thread yet, still keep codexQuestions synchronized.
      if (tasks.length === 0) {
        codexQuestions.event('turn/completed', params);
        return;
      }

      // If every matching task rejected this turn/completed as superseded/late/unrelated, do NOT mutate codexQuestions!
      if (syncMatches.length === 0 && asyncCandidates.length === 0) {
        return;
      }

      let ingestedTurnQuestions = false;
      let turnAddedIds = [];
      const ingestTurnQuestionsOnce = () => {
        if (!ingestedTurnQuestions) {
          const beforeIds = codexQuestions.pendingIds(threadId);
          codexQuestions.event('turn/completed', params);
          const afterIds = codexQuestions.pendingIds(threadId);
          turnAddedIds = [...afterIds].filter(id => !beforeIds.has(id));
          ingestedTurnQuestions = true;
          return { afterIds, addedIds: turnAddedIds };
        }
        const afterIds = codexQuestions.pendingIds(threadId);
        return { afterIds, addedIds: turnAddedIds.filter(id => afterIds.has(id)) };
      };

      const settleMatchedTask = (task, matchedTurnId, { afterIds, addedIds }) => {
        if (isFailed) {
          const effectiveRev = matchedTurnId || task.run_id || String(now());
          if (matchedTurnId) recordRetiredRunId(task.task_id, matchedTurnId);
          startedRunTasks.delete(task.task_id);
          preNeedsLifecycleByTask.delete(task.task_id);
          transitionTaskAndNotify(task, {
            lifecycleState: 'failed',
            reportKind: 'failed',
            trigger: 'failed',
            needsMeCategory: 'failed',
            ...(matchedTurnId ? { runId: matchedTurnId } : {}),
            revisionOrRunId: effectiveRev,
            safeLabel: LIFECYCLE_LABELS.failed,
          });
          return;
        }

        // Fix #4/#6 cross-boundary guard: if an async Codex prompt is still pending OR an active server.request
        // approval/question exists on this thread, DO NOT close as completed or emit 'result' — keep needs_me!
        const hasPendingQuestion = afterIds.size > 0;
        const hasActiveServerBlocker = hasActiveCodexApproval(threadId, task) || hasActiveCodexServerQuestion(threadId);
        if (hasPendingQuestion || hasActiveServerBlocker) {
          if (addedIds.length > 0) {
            rememberPreNeedsLifecycle(task);
            const runKey = matchedTurnId || task.run_id || 'norun';
            const questionKey = extractTurnQuestionKey(turn.items, addedIds);
            transitionTaskAndNotify(task, {
              lifecycleState: 'needs_me',
              reportKind: 'needs',
              trigger: 'waiting',
              needsMeCategory: 'missing_info',
              ...(matchedTurnId && !task.run_id ? { runId: matchedTurnId } : {}),
              revisionOrRunId: `q_${runKey}_${questionKey}`,
              safeLabel: NEEDS_ME_LABELS.missing_info,
            });
          } else if (task.lifecycle_state !== 'needs_me' || (matchedTurnId && !task.run_id)) {
            rememberPreNeedsLifecycle(task);
            transitionTaskAndNotify(task, {
              lifecycleState: 'needs_me',
              ...(matchedTurnId && !task.run_id ? { runId: matchedTurnId } : {}),
            });
          }
          return;
        }

        const effectiveRev = matchedTurnId || task.run_id || String(now());
        if (matchedTurnId) recordRetiredRunId(task.task_id, matchedTurnId);
        startedRunTasks.delete(task.task_id);
        preNeedsLifecycleByTask.delete(task.task_id);
        transitionTaskAndNotify(task, {
          lifecycleState: 'completed',
          reportKind: 'result',
          trigger: 'completed',
          ...(matchedTurnId ? { runId: matchedTurnId } : {}),
          revisionOrRunId: effectiveRev,
          safeLabel: '任务已完成',
        });
      };

      if (syncMatches.length > 0) {
        const qState = ingestTurnQuestionsOnce();
        for (const task of syncMatches) {
          settleMatchedTask(task, turnId, qState);
        }
      }

      for (const task of asyncCandidates) {
        const capturedAppKey = task.app_key;
        const capturedTaskId = task.task_id;
        void Promise.resolve(reconcileOp(task.agent, task.last_op_id))
          .then(rec => {
            if (closed || !store || store.isClosed() || isDisabled()) return;
            if (!rec || rec.state !== 'accepted' || typeof rec.turnId !== 'string' || rec.turnId.trim() !== turnId) {
              recordRetiredRunId(capturedTaskId, turnId);
              return;
            }
            const fresh = store.getTask(capturedAppKey, capturedTaskId);
            if (!fresh || fresh.cancelled_at_ms != null) return;
            if (isRetiredRunId(fresh.task_id, turnId)) return;
            if (fresh.run_id && fresh.run_id !== turnId) return;
            const qState = ingestTurnQuestionsOnce();
            settleMatchedTask(fresh, turnId, qState);
          })
          .catch(() => {
            recordRetiredRunId(capturedTaskId, turnId);
          });
      }
      return;
    }

    // 5. Claude events
    if (method === 'provider/claude/conversation/changed') {
      const conv = params.conversation && typeof params.conversation === 'object' ? params.conversation : null;
      const threadId = typeof params.conversationId === 'string'
        ? params.conversationId
        : (typeof conv?.id === 'string' ? conv.id : '');
      if (!threadId) return;
      const scope = claudeScopeFromRuntime(conv?.runtime);
      const status = String(conv?.desktop?.status || conv?.status || '').toLowerCase();
      const rev = String(conv?.revision || conv?.updatedAt || t);
      const steerText = typeof params.steerText === 'string' ? params.steerText : '';

      for (const task of matchingTasks('claude', threadId, scope)) {
        if (steerText) {
          transitionTaskAndNotify(task, {
            reportKind: 'steer',
            steerPreview: steerText,
            revisionOrRunId: `steer_${rev}`,
          });
        }
        if (status === 'waiting') {
          const reqs = Array.isArray(conv?.desktop?.requests) ? conv.desktop.requests : [];
          const hasQuestion = reqs.some(r => /AskUserQuestion|question/i.test(String(r?.toolName || '')) || Array.isArray(r?.questions));
          const reqId = typeof reqs[0]?.id === 'string' ? reqs[0].id : rev;
          transitionTaskAndNotify(task, {
            lifecycleState: 'needs_me',
            reportKind: 'needs',
            trigger: 'waiting',
            needsMeCategory: hasQuestion ? 'missing_info' : 'approval',
            revisionOrRunId: reqId,
            safeLabel: hasQuestion ? NEEDS_ME_LABELS.missing_info : NEEDS_ME_LABELS.approval,
          });
        } else if (status === 'running') {
          transitionTaskAndNotify(task, { lifecycleState: 'running', runId: rev });
        } else if (status === 'error' || status === 'failed') {
          transitionTaskAndNotify(task, {
            lifecycleState: 'failed',
            reportKind: 'failed',
            trigger: 'failed',
            needsMeCategory: 'failed',
            revisionOrRunId: rev,
            safeLabel: LIFECYCLE_LABELS.failed,
          });
        } else if (status === 'idle' && (task.lifecycle_state === 'running' || task.lifecycle_state === 'needs_me' || params.completion?.outcome === 'completed')) {
          transitionTaskAndNotify(task, {
            lifecycleState: 'completed',
            reportKind: 'result',
            trigger: 'completed',
            revisionOrRunId: rev,
            safeLabel: '任务已完成',
          });
        }
      }
      return;
    }

    if (method === 'provider/claude/operation/changed') {
      const opId = typeof params.opId === 'string' ? params.opId : '';
      const status = String(params.status || '').toLowerCase();
      if (!opId) return;
      for (const task of store.findTasksByOpId(opId)) {
        if (task.agent !== 'claude' || task.cancelled_at_ms != null) continue;
        if (status === 'accepted' || status === 'applied') {
          // accepted != completed!
          transitionTaskAndNotify(task, {
            deliveryPhase: 'accepted',
            lifecycleState: ['queued_local', 'queued_remote'].includes(task.lifecycle_state) ? 'accepted' : task.lifecycle_state,
          });
        } else if (status === 'failed') {
          transitionTaskAndNotify(task, {
            deliveryPhase: 'failed',
            lifecycleState: 'failed',
            reportKind: 'failed',
            trigger: 'failed',
            needsMeCategory: 'failed',
            revisionOrRunId: `op_${opId}`,
            safeLabel: LIFECYCLE_LABELS.failed,
          });
        }
      }
      return;
    }

    // 6. Antigravity events
    if (method === 'provider/antigravity/conversation/changed') {
      const threadId = typeof params.conversationId === 'string'
        ? params.conversationId
        : (typeof params.id === 'string' ? params.id : '');
      if (!threadId) return;
      const status = String(params.status || '').toLowerCase();
      const bgRunning = params.backgroundRunning === true;
      const bgState = params.backgroundState;
      const completion = params.completion && typeof params.completion === 'object' ? params.completion : null;
      const rev = String(params.revision || completion?.endedAt || params.updatedAt || t);
      const steerText = typeof params.steerText === 'string' ? params.steerText : '';
      const agKey = `antigravity:${threadId}`;
      const hadBg = backgroundActiveKeys.has(agKey);
      if (bgRunning) backgroundActiveKeys.add(agKey);
      else if (status === 'idle' && bgState !== 'stale') backgroundActiveKeys.delete(agKey);

      for (const task of matchingTasks('antigravity', threadId, '')) {
        if (steerText) {
          transitionTaskAndNotify(task, {
            reportKind: 'steer',
            steerPreview: steerText,
            revisionOrRunId: `steer_${rev}`,
          });
        }
        if (status === 'waiting') {
          transitionTaskAndNotify(task, {
            lifecycleState: 'needs_me',
            reportKind: 'needs',
            trigger: 'waiting',
            needsMeCategory: 'decision',
            revisionOrRunId: rev,
            safeLabel: NEEDS_ME_LABELS.decision,
          });
        } else if (completion?.outcome === 'failed' || completion?.outcome === 'cancelled') {
          transitionTaskAndNotify(task, {
            lifecycleState: 'failed',
            reportKind: 'failed',
            trigger: 'failed',
            needsMeCategory: 'failed',
            revisionOrRunId: String(completion.endedAt || rev),
            safeLabel: LIFECYCLE_LABELS.failed,
          });
        } else if (status === 'running' || bgRunning) {
          transitionTaskAndNotify(task, { lifecycleState: 'running', runId: rev });
        } else if (status === 'idle' && !bgRunning && bgState !== 'stale') {
          if (hadBg || params.backgroundFinished === true) {
            transitionTaskAndNotify(task, {
              lifecycleState: 'completed',
              reportKind: 'result',
              trigger: 'background_finished',
              revisionOrRunId: rev,
              safeLabel: '后台任务已完成',
            });
          } else if (task.lifecycle_state === 'running' || task.lifecycle_state === 'needs_me' || completion?.outcome === 'completed') {
            transitionTaskAndNotify(task, {
              lifecycleState: 'completed',
              reportKind: 'result',
              trigger: 'completed',
              revisionOrRunId: rev,
              safeLabel: '任务已完成',
            });
          }
        }
      }
      return;
    }

    if (method === 'provider/antigravity/operation/changed') {
      const opId = typeof params.opId === 'string' ? params.opId : '';
      const status = String(params.status || '').toLowerCase();
      if (!opId) return;
      for (const task of store.findTasksByOpId(opId)) {
        if (task.agent !== 'antigravity' || task.cancelled_at_ms != null) continue;
        if (status === 'accepted' || status === 'applied') {
          transitionTaskAndNotify(task, {
            deliveryPhase: 'accepted',
            lifecycleState: ['queued_local', 'queued_remote'].includes(task.lifecycle_state) ? 'accepted' : task.lifecycle_state,
          });
        } else if (status === 'failed' || status === 'state_changed') {
          transitionTaskAndNotify(task, {
            deliveryPhase: 'failed',
            lifecycleState: 'failed',
            reportKind: 'failed',
            trigger: 'failed',
            needsMeCategory: 'failed',
            revisionOrRunId: `op_${opId}`,
            safeLabel: LIFECYCLE_LABELS.failed,
          });
        }
      }
    }
  }

  /**
   * Read-only reconciliation of unsettled task opIds (NEVER auto-resends!).
   */
  async function reconcileTasksReadOnly(appKey, tasks) {
    if (typeof reconcileOp !== 'function' || !Array.isArray(tasks) || !tasks.length) return tasks;
    const updated = [];
    for (const task of tasks) {
      if (
        !task.last_op_id ||
        task.cancelled_at_ms != null ||
        !UNSETTLED_DELIVERY_PHASES.has(task.delivery_phase || '')
      ) {
        updated.push(task);
        continue;
      }
      try {
        const rec = await reconcileOp(task.agent, task.last_op_id);
        if (!rec || typeof rec !== 'object') {
          updated.push(task);
          continue;
        }
        const t = now();
        let nextDelivery = task.delivery_phase;
        let nextLifecycle = task.lifecycle_state;
        const recTurnId = typeof rec.turnId === 'string' && rec.turnId.trim() ? rec.turnId.trim().slice(0, 120) : null;
        const nextRunId = (!task.run_id && recTurnId) ? recTurnId : task.run_id;
        if (rec.state === 'accepted') {
          nextDelivery = 'accepted';
          if (['queued_local', 'queued_remote'].includes(nextLifecycle)) {
            nextLifecycle = 'accepted';
          }
        } else if (rec.state === 'failed') {
          nextDelivery = 'failed';
          nextLifecycle = 'failed';
        } else if (rec.state === 'uncertain') {
          nextDelivery = 'uncertain';
        }
        if (nextDelivery !== task.delivery_phase || nextLifecycle !== task.lifecycle_state || nextRunId !== task.run_id) {
          const lease = store.acquireLease({ appKey, kind: 'request' });
          try {
            const commit = store.commitTaskTransition(lease, gate, {
              appKey,
              taskId: task.task_id,
              expectedVersion: Number(task.state_version || 1),
              patch: {
                delivery_phase: nextDelivery,
                lifecycle_state: nextLifecycle,
                ...(nextRunId !== task.run_id ? { run_id: nextRunId } : {}),
                last_verified_at_ms: t,
                updated_at_ms: t,
              },
              now: t,
            });
            updated.push(commit.committed ? commit.task : task);
          } finally {
            lease.release();
          }
        } else {
          updated.push(task);
        }
      } catch {
        updated.push(task);
      }
    }
    return updated;
  }

  /**
   * Zero-LLM Pull-on-Arrival Radar Snapshot.
   * Unifies ALL live pending blockers across Codex/Claude/AG (even unwatched ones!)
   * + watched/tracked tasks into 3 groups: needs_me / in_progress / completed.
   */
  async function buildRadarSnapshot(appKey, read, signal) {
    const t = now();
    const book = await catalogue(read);
    signal?.throwIfAborted?.();

    let tasks = store.listTasks(appKey);
    tasks = await reconcileTasksReadOnly(appKey, tasks);
    signal?.throwIfAborted?.();

    const taskByKey = new Map();
    let activeWatchCount = 0;
    for (const task of tasks) {
      const tk = key({ agent: task.agent, id: task.thread_id, scope: task.scope || '' });
      taskByKey.set(tk, task);
      if (isWatchActive(task, t)) activeWatchCount += 1;
    }

    const liveByKey = new Map();
    for (const row of book.rows || []) {
      liveByKey.set(key(row), row);
    }

    // Fetch live blockers for all waiting/error/watched live rows (bounded concurrency, 0 LLM!).
    const blockerTargets = [];
    for (const row of book.rows || []) {
      const tk = key(row);
      const task = taskByKey.get(tk);
      if (
        row.state === 'waiting' ||
        row.state === 'error' ||
        isWatchActive(task, t) ||
        (task && task.cancelled_at_ms == null && task.lifecycle_state === 'needs_me')
      ) {
        blockerTargets.push(row);
      }
    }

    const blockersByKey = new Map();
    if (typeof read?.blockers === 'function' && blockerTargets.length) {
      await pool(blockerTargets.slice(0, 24), 4, async row => {
        if (signal?.aborted) return;
        try {
          const snap = await read.blockers(row.agent, row.id, { scope: row.scope, state: row.state });
          const state = buildBlockerState(row, null, snap);
          blockersByKey.set(key(row), state);
        } catch {
          // Degrade safely without failing the radar snapshot.
        }
      });
    }
    signal?.throwIfAborted?.();

    const needsMe = [];
    const inProgress = [];
    const completed = [];
    const seenKeys = new Set();

    const pushItem = (tk, liveRow, task) => {
      if (seenKeys.has(tk)) return;
      const cancelled = task?.cancelled_at_ms != null;
      const effectiveTask = cancelled ? null : task;
      const watchActive = isWatchActive(effectiveTask, t);
      const muted = isTaskMuted(effectiveTask, t);
      const bState = blockersByKey.get(tk);
      const blockers = bState?.blockers || [];
      const livePendingBlocker = blockers.find(b => b.turnScope === 'live_pending');
      const hasLivePending = Boolean(livePendingBlocker) || liveRow?.state === 'waiting';
      const hasLiveFailed = liveRow?.state === 'error' ||
        blockers.some(b => b.kind === 'turn_failed' || b.kind === 'command_failed' || b.kind === 'tool_failed');
      const isTaskFailed = effectiveTask?.lifecycle_state === 'failed' || effectiveTask?.lifecycle_state === 'disconnected';
      const isTaskNeeds = effectiveTask?.lifecycle_state === 'needs_me';
      const isBgRunning = liveRow?.backgroundRunning === true && liveRow?.backgroundState !== 'stale';
      const isLiveRunning = liveRow?.state === 'running' || isBgRunning;

      const blockersCheckedCleanly = blockersByKey.has(tk);
      const staleClearedTaskNeeds =
        isTaskNeeds &&
        !hasLivePending &&
        !hasLiveFailed &&
        !isTaskFailed &&
        blockersCheckedCleanly &&
        liveRow?.state !== 'waiting';
      const effectiveTaskNeeds = isTaskNeeds && !staleClearedTaskNeeds;

      let group = null;
      let lifecycleState = effectiveTask?.lifecycle_state || 'running';
      let reportKind = effectiveTask?.last_report_kind || null;
      let needsMeCategory = null;

      if (hasLivePending || hasLiveFailed || isTaskFailed || (effectiveTaskNeeds && !isLiveRunning)) {
        group = 'needs_me';
        needsMeCategory = classifyNeedsCategory(blockers, liveRow, effectiveTask) || 'decision';
        if (hasLivePending || (effectiveTaskNeeds && !hasLiveFailed && !isTaskFailed)) {
          lifecycleState = 'needs_me';
          reportKind = 'needs';
        } else if (effectiveTask?.lifecycle_state === 'disconnected') {
          lifecycleState = 'disconnected';
          reportKind = 'failed';
        } else {
          lifecycleState = 'failed';
          reportKind = 'failed';
        }
      } else if (
        isLiveRunning ||
        (effectiveTask && (watchActive || effectiveTask.last_op_id) && (
          ['queued_local', 'queued_remote', 'accepted', 'running'].includes(effectiveTask.lifecycle_state) ||
          staleClearedTaskNeeds
        ))
      ) {
        group = 'in_progress';
        if (isLiveRunning) {
          lifecycleState = 'running';
        } else if (staleClearedTaskNeeds && effectiveTask) {
          lifecycleState = restoreLifecycleAfterQuestion(effectiveTask);
        } else if (effectiveTask) {
          lifecycleState = effectiveTask.lifecycle_state;
        }
      } else if (
        effectiveTask &&
        (watchActive || effectiveTask.last_confirmed_at_ms > 0) &&
        effectiveTask.lifecycle_state === 'completed'
      ) {
        group = 'completed';
        lifecycleState = 'completed';
        reportKind = 'result';
      }

      if (!group) return;
      seenKeys.add(tk);

      const bFp = blockerFingerprint(blockers);
      const alertKey = effectiveTask?.last_report_key || (
        effectiveTask
          ? buildAlertKey(effectiveTask.task_id, reportKind || 'state', bFp || effectiveTask.run_id || String(liveRow?.updatedAt || t))
          : (hasLivePending ? `live:${tk}:${bFp || 'pending'}` : undefined)
      );
      const acked = Boolean(effectiveTask?.acked_report_key && alertKey && effectiveTask.acked_report_key === alertKey);

      // Live pending items ALWAYS get a valid timestamp fallback even when blocker.at is missing!
      const blockerAtMs = parseTimestamp(livePendingBlocker?.at || blockers[0]?.at);
      const safeUpdatedAt = blockerAtMs
        || Number(liveRow?.updatedAt || 0)
        || Number(effectiveTask?.updated_at_ms || 0)
        || t;

      const safeLabel = group === 'needs_me'
        ? (NEEDS_ME_LABELS[needsMeCategory] || LIFECYCLE_LABELS[lifecycleState] || '需要你处理')
        : (LIFECYCLE_LABELS[lifecycleState] || '进行中');

      const snippet = group === 'completed'
        ? safeSnippetForThread(tk, '任务已完成，点击可查看原会话或让管家总结结果。', appKey)
        : (group === 'needs_me' ? safeLabel : '');

      const scope = liveRow?.scope || effectiveTask?.scope || '';
      const workspace = liveRow?.workspace || effectiveTask?.workspace || '';
      const project = liveRow?.project || effectiveTask?.project || '';

      const item = {
        id: liveRow?.id || effectiveTask.thread_id,
        threadId: liveRow?.id || effectiveTask.thread_id,
        agent: liveRow?.agent || effectiveTask.agent,
        provider: liveRow?.agent || effectiveTask.agent,
        ...(scope ? { scope } : {}),
        ...(workspace ? { workspace } : {}),
        ...(project ? { project } : {}),
        title: clean(liveRow?.title || effectiveTask?.title || '未命名对话').slice(0, 120),
        state: liveRow?.state || (group === 'needs_me' ? 'waiting' : group === 'in_progress' ? 'running' : 'idle'),
        lifecycleState,
        ...(effectiveTask?.delivery_phase ? { deliveryPhase: effectiveTask.delivery_phase } : {}),
        group,
        ...(reportKind ? { reportKind } : {}),
        ...(needsMeCategory ? { needsMeCategory } : {}),
        isLivePending: hasLivePending,
        safeLabel,
        ...(snippet ? { snippet } : {}),
        ...(effectiveTask ? { taskId: effectiveTask.task_id, watchId: effectiveTask.task_id } : {}),
        watchEnabled: watchActive,
        muted,
        mutedUntilMs: Number(effectiveTask?.muted_until_ms || 0),
        acked,
        ...(alertKey ? { alertKey } : {}),
        ...(effectiveTask?.last_steer_preview ? { lastSteerPreview: effectiveTask.last_steer_preview } : {}),
        ...(blockers.length ? { blockers } : {}),
        updatedAt: safeUpdatedAt,
        lastVerifiedAt: t,
        ...(group === 'completed' ? { canSummarize: true } : {}),
      };

      if (group === 'needs_me') needsMe.push(item);
      else if (group === 'in_progress') inProgress.push(item);
      else completed.push(item);
    };

    // 1. Walk ALL live rows first (captures unwatched live blockers & running threads!)
    for (const row of book.rows || []) {
      const tk = key(row);
      pushItem(tk, row, taskByKey.get(tk) || null);
    }

    // 2. Walk remaining tracked/watched tasks (e.g. disconnected or offline provider)
    for (const task of tasks) {
      const tk = key({ agent: task.agent, id: task.thread_id, scope: task.scope || '' });
      if (seenKeys.has(tk)) continue;
      pushItem(tk, liveByKey.get(tk) || null, task);
    }

    const byRecency = (a, b) => Number(b.isLivePending) - Number(a.isLivePending) || (b.updatedAt - a.updatedAt);
    needsMe.sort(byRecency);
    inProgress.sort((a, b) => Number(b.watchEnabled) - Number(a.watchEnabled) || (b.updatedAt - a.updatedAt));
    completed.sort((a, b) => (b.updatedAt - a.updatedAt));

    const summaryParts = [];
    if (needsMe.length) summaryParts.push(`需要你决定 ${needsMe.length} 项`);
    if (inProgress.length) summaryParts.push(`进行中 ${inProgress.length} 项`);
    if (completed.length) summaryParts.push(`已完成 ${completed.length} 项`);
    const summaryLine = summaryParts.length ? summaryParts.join(' · ') : '当前没有需要你处理或进行中的任务';

    return {
      generatedAt: t,
      lastVerifiedAt: t,
      digest: {
        needsMeCount: needsMe.length,
        inProgressCount: inProgress.length,
        completedCount: completed.length,
        summaryLine,
      },
      groups: {
        needs_me: needsMe,
        in_progress: inProgress,
        completed,
      },
      activeWatchCount,
      maxWatches: MAX_ACTIVE_WATCHES_PER_DEVICE,
      ...(book.missing?.length ? { missing: book.missing } : {}),
    };
  }

  function close() {
    closed = true;
    for (const timer of disconnectTimers.values()) clearTimeout(timer);
    disconnectTimers.clear();
    backgroundActiveKeys.clear();
    retiredRunIdsByTask.clear();
    emittedAlertKeysByTask.clear();
    startedRunTasks.clear();
    preNeedsLifecycleByTask.clear();
    codexQuestions = typeof createQuestionTracker === 'function'
      ? createQuestionTracker()
      : new QuestionTracker();
    activeCodexApprovalsByThread.clear();
    codexApprovalThreadByReqId.clear();
    activeCodexServerQuestionsByThread.clear();
    codexServerQuestionThreadByReqId.clear();
  }

  return {
    handleProviderEvent,
    transitionTaskAndNotify,
    buildRadarSnapshot,
    reconcileTasksReadOnly,
    pushSnapshotToPeer,
    pushSnapshotToAppKey,
    emitMutedEvent,
    hasActiveWatchForAgent,
    close,
  };
}
