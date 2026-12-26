// Loaded after existing-chat-fixture.js. The two providers intentionally reuse one conversation ID.
(() => {
  const shared = fixture.id;
  const another = '20000000-0000-4000-8000-000000000002';
  const newest = '20000000-0000-4000-8000-000000000003';
  const project = { id: '10000000-0000-4000-8000-000000000001', name: '模拟项目' };
  const emptyProject = { id: '10000000-0000-4000-8000-000000000002', name: '没有旧会话的项目' };
  const createdId = '20000000-0000-4000-8000-000000000004';
  const wrongUsageId = '20000000-0000-4000-8000-000000000005';
  const global = sessionStorage.getItem('synthetic-global-gateway') === 'true';
  const parity = sessionStorage.getItem('synthetic-parity-gateway') === 'true';
  const controlMode = sessionStorage.getItem('synthetic-control-gateway');
  const controlEnabled = controlMode === 'v1.3';
  const canCreate = controlEnabled || sessionStorage.getItem('synthetic-create-gateway') === 'true';
  const quotaMode = sessionStorage.getItem('synthetic-quota-mode');
  let indexing = global;
  let batch = 0;
  const gateway = 'http://100.64.0.1:4556';
  const replies = new Map();
  const requests = [];
  const posted = [];
  const creations = [];
  const controlPosts = [];
  const controlReads = [];
  const controlDelivered = [];
  const delayedControls = new Map();
  const controlSessions = new Map();
  const controlSnapshots = new Map();
  let delayedControlReply;
  let listedCreation = false;
  let sequence = 0;
  const now = new Date().toISOString();
  const workbenchQuota = { observedAt: quotaMode === 'aged' ? new Date(Date.now() - 660_000).toISOString() : now, bars: [
    { label: 'Gemini', minutes: 10080, usedPercent: 40 },
    { label: 'Gemini', minutes: 300, usedPercent: 23 },
    { label: 'Claude / GPT', minutes: 300, usedPercent: 5 },
    { label: 'Claude / GPT', minutes: 10080, usedPercent: 100 },
  ] };
  const context = global || parity
    ? { status: 'unknown', revision: null, nativeRevision: shared, canSteer: false }
    : { status: 'idle', revision: 'idle-1', canSteer: false };
  const controlModels = [
    { id: 'claude-sonnet-5-5-medium', label: 'Claude 测试模型' },
    { id: 'gemini-3-6-flash-medium', label: 'Gemini 测试模型' },
  ];
  const controlIds = {
    idle: '31000000-0000-4000-8000-000000000001',
    waiting: '31000000-0000-4000-8000-000000000002',
    running: '31000000-0000-4000-8000-000000000003',
    newer: '31000000-0000-4000-8000-000000000004',
    other: '31000000-0000-4000-8000-000000000005',
    approval: '32000000-0000-4000-8000-000000000001',
    question: '32000000-0000-4000-8000-000000000002',
  };
  const controlRequests = [{ requestId: controlIds.approval, method: 'item/commandExecution/requestApproval', params: {
    threadId: shared, turnId: controlIds.waiting, command: 'echo synthetic-control', reason: '模拟 Antigravity 命令请求',
    availableDecisions: ['accept', 'decline'],
  } }, { requestId: controlIds.question, method: 'item/tool/requestUserInput', params: {
    threadId: shared, turnId: controlIds.waiting, questions: [{ id: 'colour', header: '验收选项', question: '请选择颜色',
      isMultiSelect: true, options: [{ id: 'alpha', label: '同名', description: '普通流程' },
        { id: 'beta', label: '同名', description: '可选流程' }] }],
  } }];
  for (const [id, revision] of [[shared, controlIds.idle], [another, controlIds.other]]) {
    controlSessions.set(id, { status: 'idle', revision, nativeRevision: null, canSteer: false, hasHistory: true });
    controlSnapshots.set(id, { revision, models: id === shared ? controlModels : [controlModels[1]], requests: [], canStop: false });
  }
  const conversationState = id => controlMode ? controlSessions.get(id) ?? context : context;
  const page = [
    { id: 'same-message', kind: 'assistant', text: 'Antigravity 最近消息', createdAt: now },
    ...Array.from({ length: 24 }, (_, i) => ({
      id: 'ag-message-' + i, kind: 'assistant', text: 'Antigravity 阅读锚点 ' + i, createdAt: now,
    })),
  ];
  const previous = { id: 'old-message', kind: 'assistant', text: 'Antigravity 更早消息', createdAt: null };
  const userText = '核对文档格式\n保持这两行';
  const model = 'Claude Sonnet 5.5 (Medium)';
  const replyText = '格式已核对，标题和正文一致。';
  const metadata = '<ADDITIONAL_METADATA>\nThe current local time is: 2026-12-02T04:57:53-05:00.\n</ADDITIONAL_METADATA>';
  const settings = '<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to ' + model +
    '.\nINTERNAL_FIXTURE_ONLY\n</USER_SETTINGS_CHANGE>';
  const wrapped = '<USER_REQUEST>\n' + userText + '\n</USER_REQUEST>\n' + metadata + '\n' + settings;
  const parityHistory = cleaned => [
    { id: 'qa-user', kind: 'user', text: cleaned ? userText : wrapped, createdAt: now },
    ...(cleaned ? [{ id: 'qa-model-note', kind: 'systemNote', text: '模型切换为 ' + model, createdAt: now }]
      : [{ id: 'qa-only-metadata', kind: 'user', text: metadata, createdAt: now }]),
    { id: 'qa-reply', kind: 'assistant', text: replyText, createdAt: now },
    ...(providerFixture.imageMarkdown ? [{ id: 'qa-image-link', kind: 'assistant',
      text: providerFixture.imageMarkdown, createdAt: now }] : []),
  ];
  const emit = (method, params, provider = 'antigravity') => fixture.serverFrame({
    type: 'event', method: 'provider/antigravity/' + method, provider,
    params: { provider, ...params }, epoch: 'test-epoch', sequence: ++sequence,
  });
  const summary = (id, title) => ({ id, title, project, updatedAt: now, ...conversationState(id),
    ...(global || parity ? { nativeRevision: context.status === 'unknown' ? id : null, hasHistory: true } : {}),
  });
  function listPage(cursor) {
    if (controlMode) return { data: [summary(shared, 'Antigravity 控制会话 A'), summary(another, 'Antigravity 控制会话 B')], nextCursor: null };
    if (canCreate) return { data: [
      summary(shared, 'Antigravity 已有会话'),
      summary(another, '另一个 Antigravity 会话'),
      summary(wrongUsageId, '收到未匹配记录的模拟会话'),
      ...(listedCreation ? [{ ...summary(createdId, '新建的模拟会话'), project: emptyProject }] : []),
    ], nextCursor: null };
    if (parity) return { data: [summary(shared, wrapped.slice(0, 120)), summary(another, '原生会话标题')], nextCursor: null };
    if (!global) return {
      data: cursor ? [summary(another, 'Antigravity 分页会话')] : [summary(shared, 'Antigravity 同 ID')],
      nextCursor: cursor ? null : 'ag-conversation-page-2',
    };
    if (batch === 0) return { data: [], nextCursor: null, indexing };
    if (cursor) return { data: [summary(another, 'Antigravity 另一项目的旧会话')], nextCursor: null, indexing };
    const first = [summary(shared, 'Antigravity 原会话')];
    if (batch >= 2) first.unshift(summary(newest, 'Antigravity 新发现的会话'));
    return { data: first, nextCursor: 'ag-conversation-page-2', indexing };
  }
  window.providerFixture = {
    shared, another, requests, posted, context, page,
    createdId, emptyProject, creations, controlPosts, controlReads, controlDelivered, controlIds, controlModels, controlRequests,
    userText, replyText, observedAt: now, cleaned: false, quota: quotaMode === 'legacy' ? workbenchQuota : null,
    missing: sessionStorage.getItem('synthetic-legacy-gateway') === 'true',
    discover(nextBatch, discovering) {
      batch = nextBatch;
      indexing = discovering;
      emit('catalogue/changed', { indexing });
    },
    setState(fields, { historyChanged = false, broadcast = true } = {}) {
      Object.assign(context, fields);
      if (broadcast) emit('conversation/changed', { conversationId: shared, ...context, historyChanged });
    },
    foreignState(fields) {
      emit('conversation/changed', { conversationId: shared, ...context, ...fields, historyChanged: false }, 'codex');
    },
    setControlState(id, session, snapshot, { broadcast = true } = {}) {
      const state = { ...controlSessions.get(id), ...session };
      controlSessions.set(id, state);
      controlSnapshots.set(id, { ...controlSnapshots.get(id), revision: state.revision ?? state.nativeRevision ?? id, ...snapshot });
      if (broadcast) emit('conversation/changed', { conversationId: id, ...state, historyChanged: false });
    },
    holdControl(id) { delayedControls.set(id, {}); },
    controlHeld(id) { return typeof delayedControls.get(id)?.release === 'function'; },
    releaseControl(id) {
      const held = delayedControls.get(id);
      delayedControls.delete(id);
      held?.release?.();
    },
    holdControlReply() { delayedControlReply = {}; },
    controlReplyHeld() { return typeof delayedControlReply?.release === 'function'; },
    releaseControlReply(status) {
      const held = delayedControlReply;
      delayedControlReply = undefined;
      held?.release?.(status);
    },
    setControlReceipt(opId, status) {
      const key = 'synthetic-control-receipt:' + opId;
      const receipt = JSON.parse(sessionStorage.getItem(key));
      sessionStorage.setItem(key, JSON.stringify({ ...receipt, status }));
    },
    creationReceipt(status, { matchingProject = true, publish = false } = {}) {
      const request = creations.at(-1);
      const op = { ...replies.get(request.opId), status, projectId: matchingProject ? request.projectId : project.id,
        conversationId: status === 'applied' ? createdId : null };
      if (matchingProject) replies.set(request.opId, op);
      if (publish) listedCreation = true;
      emit('operation/changed', op);
    },
    publishCreation() {
      listedCreation = true;
      emit('catalogue/changed', { indexing: false });
    },
    receipt(status, { conversationId = shared, historyChanged = false, index = -1 } = {}) {
      const request = posted.at(index);
      const op = { provider: 'antigravity', conversationId, opId: request.opId, mode: request.mode, status };
      if (conversationId === shared) replies.set(request.opId, op);
      emit('operation/changed', op);
      if (historyChanged) emit('conversation/changed', { conversationId, ...context, historyChanged });
    },
    notificationTarget(provider, conversationId = shared, origin = gateway) {
      this.queuedTarget = { gateway: origin, provider, conversationId };
      fixture.nativeEvent('notificationTarget', {});
    },
  };
  const headers = Capacitor.PluginHeaders.find(header => header.name === 'GatewayClient').methods;
  const original = Capacitor.nativePromise;
  headers.push(...['getAntigravityStatus', 'listAntigravityConversations', 'readAntigravityMessages',
    'readAntigravityUsage', 'readAntigravityQuota', 'sendAntigravityMessage', 'stopAntigravityNext',
    'getAntigravityOperation', 'listAntigravityProjects', 'createAntigravityConversation',
    'getAntigravityControl', 'submitAntigravityControl', 'getAntigravityControlOperation'].map(name => ({name, rtype:'promise'})));
  Capacitor.PluginHeaders.find(header => header.name === 'BackgroundNotifications').methods
    .push({ name: 'consumeNotificationTarget', rtype: 'promise' });
  Capacitor.nativePromise = async (plugin, method, params) => {
    if (method === 'consumeNotificationTarget') {
      const target = providerFixture.queuedTarget;
      providerFixture.queuedTarget = undefined;
      return target ? { target } : {};
    }
    if (!method.includes('Antigravity')) return original(plugin, method, params);
    if (params.gateway !== gateway) throw new Error('unexpected gateway');
    requests.push({ method, params });
    if (method === 'getAntigravityStatus' && providerFixture.missing) {
      throw { code: 'GATEWAY_UNSUPPORTED', message: '旧网关暂无此接口', data: { httpStatus: 404, definite: true } };
    }
    if (method === 'getAntigravityStatus') return { provider: 'antigravity', status: 'ready',
      capabilities: { list: true, history: true, send: true, steer: true, stop: false,
        ...(global || parity ? { nativeSend: true } : {}),
        ...(parity ? { queue: true, stopNext: true, setModel: false, approve: false } : {}),
        ...(parity || canCreate ? { createConversation: canCreate } : {}),
        ...(controlMode ? { setModel: true, approve: true, stop: true } : {}),
        ...(sessionStorage.getItem('synthetic-queue-actions') ? { queueActions:true } : {}),
        ...(controlEnabled ? { conversationControl: true, queue: true } : {}) },
      ...(global ? { scope: 'global', indexing } : {}),
    };
    if (method === 'listAntigravityProjects') {
      if (!canCreate) throw new Error('creation unsupported');
      const modelMenu = sessionStorage.getItem('synthetic-model-menu') ? {
        desktopId: 'gemini-4-neon-high',
        models:[{id:'gemini-pro-orchestrator',label:'编排器模式'}, {id:'gemini-4-neon-high',label:'Gemini Neon (High)'}]
      } : undefined;
      return { provider: 'antigravity', data: [project, emptyProject], modelMenu };
    }
    if (method === 'createAntigravityConversation') {
      if (!canCreate || ![project.id, emptyProject.id].includes(params.projectId)) throw new Error('unexpected create target');
      creations.push(params);
      const op = { provider: 'antigravity', mode: 'create', projectId: params.projectId,
        opId: params.opId, conversationId: null, status: 'pending' };
      replies.set(params.opId, op);
      return op;
    }
    if (method === 'listAntigravityConversations') return { provider: 'antigravity', ...listPage(params.cursor) };
    if (method === 'readAntigravityQuota') {
      if (quotaMode === 'legacy') {
        throw { code: 'GATEWAY_UNSUPPORTED', message: '旧网关暂无此接口', data: { httpStatus: 404, definite: true } };
      }
      if (quotaMode === 'timeout') throw { code: 'OFFLINE', message: '合成额度查询超时' };
      return { provider: 'antigravity', quota: ['direct', 'aged'].includes(quotaMode) ? workbenchQuota : null };
    }
    if (method === 'readAntigravityMessages') {
      if (providerFixture.waitForHistory) await new Promise(resolve => { providerFixture.releaseHistory = resolve; });
      if (params.conversationId === createdId && canCreate) return {
        provider: 'antigravity', conversationId: createdId, ...context,
        items: [{ id: 'new-user', kind: 'user', text: creations.at(-1).text, createdAt: now }], nextCursor: null,
      };
      if (![shared, another].includes(params.conversationId)) throw new Error('wrong conversation');
      return { provider: 'antigravity', conversationId: params.conversationId, ...conversationState(params.conversationId),
        items: controlMode ? [{ id: 'control-history', kind: 'assistant', text: '模拟控制会话历史', createdAt: now }]
          : parity ? parityHistory(providerFixture.cleaned) : params.before ? [previous, page[0]] : [...page],
        nextCursor: controlMode || parity || params.before ? null : 'ag-message-page-2' };
    }
    if (method === 'readAntigravityUsage') {
      if (canCreate) {
        const normal = params.conversationId === shared;
        const malformed = params.conversationId === another;
        return { provider: 'antigravity', conversationId: normal || malformed ? params.conversationId : shared,
          model: normal ? 'claude-sonnet-5-5-low' : malformed ? 'synthetic/vendor-model' : 'synthetic-unmatched-model',
          observedAt: now, lastInvocation: null };
      }
      return { provider: 'antigravity', conversationId: params.conversationId,
        model: parity ? 'claude-sonnet-5-5-medium' : null, observedAt: parity ? now : null,
        lastInvocation: parity ? { inputTokens: 155, cacheReadTokens: 0, outputTokens: 8 } : null,
        quota: providerFixture.quota, contextUsage: params.context === true ? providerFixture.contextUsage : undefined };
    }
    if (method === 'getAntigravityOperation') {
      const response = replies.get(params.opId);
      if (!response) throw new Error('unknown operation');
      return response;
    }
    if (method === 'getAntigravityControl') {
      const snapshot = structuredClone(controlSnapshots.get(params.conversationId));
      if (!controlEnabled || !snapshot) throw new Error('unexpected conversation control read');
      controlReads.push({ conversationId: params.conversationId, revision: snapshot.revision });
      const held = delayedControls.get(params.conversationId);
      if (held && !held.release) await new Promise(resolve => { held.release = resolve; });
      controlDelivered.push({ conversationId: params.conversationId, revision: snapshot.revision });
      return { provider: 'antigravity', conversationId: params.conversationId,
        stateVersion: snapshot.revision ?? controlIds.idle, ...snapshot };
    }
    if (method === 'submitAntigravityControl') {
      const { action, conversationId, opId, revision, model, requestId, result, text } = params;
      const state = controlSessions.get(conversationId);
      const snapshot = controlSnapshots.get(conversationId);
      controlPosts.push(structuredClone(params));
      if (!controlEnabled || !state || !snapshot || !/^[a-f0-9-]{36}$/i.test(opId) ||
          revision !== snapshot.revision || revision !== (state.revision ?? state.nativeRevision ?? conversationId) ||
          (action === 'send_model' && (state.status !== 'idle' || !snapshot.models.some(option => option.id === model) || !text?.trim())) ||
          (action === 'respond' && (!snapshot.requests.some(request => request.requestId === requestId) || !result)) ||
          (action === 'stop' && (!snapshot.canStop || !['running', 'waiting'].includes(state.status))) ||
          !['send_model', 'respond', 'stop'].includes(action)) {
        throw { code: 'state_changed', message: '电脑上的状态已变化', data: { httpStatus: 409, definite: true } };
      }
      const held = delayedControlReply;
      const status = held && !held.release ? await new Promise(resolve => { held.release = resolve; }) : 'applied';
      if (action === 'respond' && status === 'applied') {
        snapshot.requests = snapshot.requests.filter(request => request.requestId !== requestId);
        setTimeout(() => emit('conversation/changed', { conversationId, ...controlSessions.get(conversationId), historyChanged: false }), 0);
      }
      const receipt = { provider: 'antigravity', conversationId, opId, action, status };
      sessionStorage.setItem('synthetic-control-receipt:' + opId, JSON.stringify(receipt));
      return receipt;
    }
    if (method === 'getAntigravityControlOperation') {
      const receipt = JSON.parse(sessionStorage.getItem('synthetic-control-receipt:' + params.opId));
      if (!receipt || receipt.conversationId !== params.conversationId || receipt.action !== params.action) {
        throw { data: { httpStatus: 404, definite: true } };
      }
      return receipt;
    }
    if (method === 'sendAntigravityMessage' || method === 'stopAntigravityNext') {
      const state = conversationState(params.conversationId);
      const actualMode = method === 'stopAntigravityNext' ? 'stop_next' : params.mode;
      const defaultMode = { unknown: 'native', idle: 'idle', running: 'steer' }[state.status];
      const mode = ((parity || controlEnabled) && state.status === 'running' &&
        (actualMode === 'queue' && state.canQueue || actualMode === 'stop_next' && state.canStopNext))
        ? actualMode : defaultMode;
      const revision = state.status === 'unknown' ? state.nativeRevision : state.revision;
      if (actualMode !== mode || params.revision !== revision ||
          (controlMode ? !controlSessions.has(params.conversationId) : params.conversationId !== shared)) {
        throw { code: 'state_changed', message: '电脑上的任务已变化，草稿已保留。', data: { httpStatus: 409, definite: true } };
      }
      posted.push({ ...params, mode: actualMode });
      const reply = { provider: 'antigravity', conversationId: params.conversationId,
        opId: params.opId, mode: actualMode, status: 'pending' };
      replies.set(params.opId, reply);
      return reply;
    }
    throw new Error('unhandled AG test method ' + method);
  };
})();
