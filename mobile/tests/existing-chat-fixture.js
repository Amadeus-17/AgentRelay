// Capacitor simulation for existing-chat-ui.py. Only synthetic data is returned.
(() => {
  const listeners = new Map();
  let origin = 'http://100.64.0.1:4556';
  const id = window.deskDuoSyntheticConversationId ?? 'existing-project';
  let phase = sessionStorage.getItem('synthetic-phase') ?? 'connected';
  const emit = (name, value) => { for (const handler of listeners.get(name) ?? []) handler(value); };
  const frame = value => emit('chatFrame', { frame: JSON.stringify(value) });
  const state = () => ({ phase, name: '开发电脑', origin, route: fixture.route ?? 'tailscale' });
  const fixture = window.fixture = {
    serverFrame: frame,
    id, resumeId: id, turn: null, loseOnSend: false, calls: [], replies: [],
    background: { enabled:false, persistentConnection:false, permission:'granted', running:false, connected:false,
      activeTasks:0, pendingApprovals:0 },
    connect(next, address = origin) { phase = next; origin = address; sessionStorage.setItem('synthetic-phase', next); emit('connection', state()); },
    nativeEvent: emit,
    context(threadId, usedTokens, windowTokens) {
      frame({type:'event', method:'thread/tokenUsage/updated', params:{threadId,
        tokenUsage:{last:{totalTokens:usedTokens}, total:{totalTokens:9999999}, modelContextWindow:windowTokens}}});
    },
    request(requestId, method, params) {
      frame({ type:'server.request', requestId, method, params:{threadId:id, turnId:fixture.turn, ...params} });
    },
  };
  function reply(message) {
    fixture.calls.push(message);
    if (message.type === 'sync.resume') {
      if (!fixture.holdSync) frame({type:'sync.ready', epoch:'test-epoch', sequence:0, resumed:true,
        ...(sessionStorage.getItem('synthetic-queue-actions') ? {capabilities:{providerRpc:true}} : {})});
      return;
    }
    if (message.type === 'server.request.respond') {
      fixture.replies.push(message);
      frame({type:'server.request.resolved', requestId:message.requestId});
      return;
    }
    if (message.type !== 'rpc') return;
    if (fixture.holdDelivery && ['thread/resume', 'thread/queue/add', 'turn/steer', 'turn/start'].includes(message.method)) {
      fixture.pendingRpc = message;
      return;
    }
    if (message.method === 'provider/antigravity/queue/update' && sessionStorage.getItem('synthetic-queue-actions')) {
      const f = window.providerFixture;
      fixture.finishQueueUpdate = () => {
        f.setControlState(f.shared, {queuedOperation:null}, {waitingDelivery:[]}, false);
        frame({type:'rpc.result',id:message.id,result:{...message.params,status:'applied'}});
      };
      return;
    }
    let result = {};
    if (message.method === 'getAuthStatus') result = {authMethod:fixture.authMethod ?? 'apikey'};
    if (message.method === 'account/rateLimits/read' && fixture.rateLimitTimeout) {
      frame({type:'rpc.error', id:message.id, error:{message:'合成额度查询超时',code:-32001}}); return;
    }
    if (message.method === 'account/rateLimits/read' && fixture.rateLimits) result = {rateLimits:fixture.rateLimits};
    if (message.method === 'thread/resume') result = {thread:{
      id:fixture.resumeId, name:fixture.resumeId === 'new-chat' ? null : '项目评审记录',
    }};
    if (message.method === 'thread/start') result = {thread:{id:'new-chat', name:null, cwd:message.params.cwd, updatedAt:30, status:{type:'idle'}}};
    if (message.method === 'thread/read') result = {thread:{id:message.params.threadId, status:{type:'idle'}}};
    if (message.method === 'turn/start') {
      if (fixture.loseOnSend) { fixture.connect('offline'); return; }
      if (fixture.failFirst && message.params.threadId === 'new-chat') {
        frame({type:'rpc.error', id:message.id, error:{message:'合成拒绝',code:-32001}}); return;
      }
      fixture.turn = 'turn-a';
      result = {turn:{id:fixture.turn}};
      frame({type:'event',method:'turn/started',params:{threadId:message.params.threadId,turn:result.turn}});
    }
    if (message.method === 'turn/interrupt') {
      fixture.turn = null;
      frame({type:'event',method:'turn/completed',params:{threadId:id,turn:{id:message.params.turnId,items:[]}}});
    }
    frame({type:'rpc.result', id:message.id, result});
  }
  const methods = {
    GatewayClient:['connect','resumeConnection','restorePairing','disconnect','listThreads','readHistory','openComputerPage','readHistoryImage','readHistoryDocument','listCodexModels','readCodexModelDefaults','sendChatFrame','setVisibleThread','readLocalUsage','networkDiagnostics'],
    RelayClipboard:['write'],
    App:['getInfo'], Network:[], BackgroundNotifications:['getState','setEnabled','setPersistentConnection','requestNotificationPermission'],
  };
  window.androidBridge = {};
  window.Capacitor = {
    PluginHeaders:Object.entries(methods).map(([name, names]) => ({
      name, methods:[...names,'removeListener'].map(name => ({name,rtype:'promise'})).concat({name:'addListener',rtype:'callback'}),
    })),
    nativeCallback(plugin, method, options, handler) {
      const group = listeners.get(options.eventName) ?? [];
      group.push(handler);
      listeners.set(options.eventName,group);
      return Promise.resolve(String(group.length));
    },
    async nativePromise(plugin, method, params) {
      if (plugin === 'RelayClipboard' && method === 'write') {
        if (fixture.denyCopy) throw new Error('Clipboard blocked');
        fixture.copied = params.text;
        return {};
      }
      if (plugin==='BackgroundNotifications') {
        if (method==='setEnabled') fixture.background.enabled=params.enabled;
        if (method==='setPersistentConnection') fixture.background.persistentConnection=params.enabled;
        if (method==='requestNotificationPermission') fixture.background.permission='granted';
        if (method!=='getState') emit('stateChanged',{...fixture.background});
        return {...fixture.background};
      }
      if (method === 'setVisibleThread') { fixture.visibleThread = params.threadId; return {}; }
      if (method === 'restorePairing') return fixture.restorePairing ? fixture.restorePairing() : state();
      if (method === 'connect' && fixture.connectSaved) return fixture.connectSaved();
      if (method === 'connect' || method === 'resumeConnection' || method === 'disconnect') return state();
      if (method === 'getInfo') return {version:'fixture'};
      if (method === 'networkDiagnostics') return { counts:{'probe_fail lan timeout':2}, events:[
        {at:Date.now()-1800,kind:'down',route:'lan',reason:'timeout',durationMs:24000},
        {at:Date.now(),kind:'up',route:'tailscale',reason:'recovered',durationMs:1800},
      ]};
      if (method === 'readLocalUsage' && fixture.usageRead) return fixture.usageRead(params);
      if (method === 'listThreads' && fixture.failThreadList) {
        throw {code:'OFFLINE', message:'暂时无法连接电脑，请检查局域网或 Tailscale。'};
      }
      if (method === 'listThreads') return {data:[
        {id,name:'项目评审记录',cwd:'E:/Projects/Review',projectName:'评审项目',updatedAt:20,status:{type:'idle'}},
        {id:'spare-project',name:'备用记录',cwd:'E:/Projects/Spare',projectName:'备用项目',updatedAt:10,status:{type:'idle'}},
      ],nextCursor:null};
      if (method === 'openComputerPage') { fixture.computerPage = params; return {}; }
      if (method === 'readHistory' && fixture.historyPage) return fixture.historyPage(params);
      if (method === 'readHistory') return {items:[{turnId:'previous-turn',item:{type:'agentMessage',id:'previous-reply',text:'上一轮的结论'}}],nextCursor:null,activeTurnId:fixture.turn};
      if (method === 'readHistoryImage') {
        const images = fixture.historyImageFixture;
        images.reads.push(params);
        if (params.gateway !== origin || !images.paths.includes(params.path)) throw new Error('unexpected history image');
        if (params.path === images.retry && !images.retried) {
          images.retried = true;
          throw { code:'HTTP_ERROR', message:'mock image unavailable', data:{httpStatus:404, definite:true} };
        }
        return {url:`data:image/png;base64,${images.png}`};
      }
      if (method === 'readHistoryDocument') {
        const documents = fixture.historyDocumentFixture;
        documents.reads.push(params);
        const document = documents.files[params.path];
        if (params.gateway !== origin || !document) throw new Error('unexpected historical document');
        return document;
      }
      if (method === 'listCodexModels') return {data:[
        {model:'small',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'high'}]},
        {model:'large',supportedReasoningEfforts:[{reasoningEffort:'medium'},{reasoningEffort:'high'}]},
          {model:'gpt-6.2-astra',supportedReasoningEfforts:[{reasoningEffort:'high'},{reasoningEffort:'ultra'}]},
      ],complete:true,nextCursor:null,generation:'models-1',fetchedAt:1};
      if (method === 'sendChatFrame') { queueMicrotask(() => reply(JSON.parse(params.frame))); }
      return {};
    },
  };
})();

