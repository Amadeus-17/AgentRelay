// Synthetic Claude transport only: no credentials, real CLI, network actions or model usage.
(() => {
  const origin = 'http://100.64.0.1:4556';
  const managed = '20000000-0000-4000-8000-000000000011';
  const external = '20000000-0000-4000-8000-000000000012';
  const project = { id: 'project-example', name: 'Claude 示例项目', cwd: '/home/developer/项目/Example' };
  const runtime = {kind:'wsl',distribution:'Ubuntu-24.04',user:'developer',label:'WSL · Ubuntu-24.04 · developer',key:'runtime-example'};
  let sequence = 2000;
  const rows = new Map(); const history = new Map(); const requests = new Map(); const receipts = new Map();
  function row(id, managed, title) { return { id, title, project, updatedAt:new Date().toISOString(), status:'idle', revision:'r1',
    managed, requiresHandoff:!managed, model:'sonnet', permissionMode:'default', canSend:true, canStop:false,canRelease:managed,runtime }; }
  rows.set(managed,row(managed,true,'Claude 托管会话')); rows.set(external,row(external,false,'Claude 外部历史'));
  history.set(managed,[{id:'hello',kind:'assistant',text:'已有 Claude 回答',createdAt:new Date().toISOString(),status:'completed'},
    {id:'file-links',kind:'assistant',text:'[示例代码](src/main.ts#L2) · [页面源码](public/index.html) · [PDF 文档](docs/manual.pdf)\n\n![预览图片](art/result.png)',createdAt:new Date().toISOString(),status:'completed'}]);
  history.set(external,[{id:'external-history',kind:'user',text:'WSL 桌面版的历史',createdAt:new Date().toISOString()}]);
  function emit(id) { fixture.serverFrame({ type:'event',provider:'claude',method:'provider/claude/conversation/changed',
    epoch:'test-epoch',sequence:sequence++,params:{provider:'claude',conversationId:id,historyChanged:true,conversation:rows.get(id)} }); }
  function setState(id,state) {
    const row = rows.get(id);
    Object.assign(row,state,{updatedAt:new Date().toISOString(),revision:'r'+sequence});
    row.canRelease = row.managed && !row.requiresHandoff && row.status==='idle';
    emit(id);
  }
  const data = window.claudeFixture = { managed, external, project, runtime, posts:[], answers:[], creates:[], releases:[], reads:[], files:[], legacyFiles:[], loseNext:false,
    unknown:false, setState, emit,
    detailReads:0,
    addStep() {
      history.get(external).push({id:'tool:1',kind:'tool',text:'Read',label:'Read',detailCursor:'cl2.step',
        detailVersion:'first',createdAt:new Date().toISOString(),status:'completed'});
      emit(external);
    },
    desktopReply() {
      history.get(external).push({id:'desktop-answer',kind:'assistant',text:'桌面原会话已收到',createdAt:new Date().toISOString(),status:'completed'});
      setState(external,{desktop:{...rows.get(external).desktop,status:'running'}});
    },
    showDesktopTimeline(items) {
      history.set(external,items);
      // No explicit refresh event: Desktop history must also work by polling.
    },
    liveDesktop(state) {
      setState(external,{desktop:{...rows.get(external).desktop,...state}});
    },
    readAppend() {
      const note=rows.get(external).desktop.queuedAppends[0];
      history.get(external).push({...note,kind:'user',createdAt:new Date().toISOString()});
      data.liveDesktop({queuedAppends:[]});
    },
    reply(finished) {
      const earlier = history.get(managed).filter(item => !['reply-prompt','reply-final','stream:fixture-reply'].includes(item.id));
      const createdAt = new Date().toISOString();
      history.set(managed,[...earlier,{id:'reply-prompt',kind:'user',text:'显示 Claude 状态',createdAt},
        ...(finished?[{id:'reply-final',kind:'assistant',text:'这条回复已结束。',createdAt,status:'completed'}]:[]),
        {id:'stream:fixture-reply',kind:'assistant',text:'这条回复已结束。',createdAt,status:'running'}]);
      setState(managed,{status:finished?'idle':'running',canSend:finished,canStop:!finished,model:'claude-opus-4-7'});
    },
    appendLongHistory() {
      const rows = Array.from({length:28},(_,i)=>{
        const createdAt = new Date(Date.now()+i*1000).toISOString();
        return [{id:`history-prompt-${i}`,kind:'user',text:`历史样例 ${i+1}`,createdAt},
          {id:`history-reply-${i}`,kind:'assistant',text:`模拟历史回复 ${i+1}`,createdAt}];
      }).flat();
      history.set(managed,[...(history.get(managed)||[]),...rows]); emit(managed);
    },
    ask(question=false) {
      requests.set(managed,[{id:'permission-1',toolName:question?'AskUserQuestion':'Bash',
        input:question?{questions:[{question:'使用哪个测试？'}]}:{command:'git status --short',description:'查看工作区'},
        createdAt:new Date().toISOString(),expiresAt:new Date(Date.now()+120000).toISOString(),
        ...(question?{questions:[{question:'使用哪个测试？',header:'测试范围',options:[{label:'单元测试',description:'执行单元测试'},{label:'集成测试'}],multiSelect:true}]}:{})}]);
      setState(managed,{status:'waiting',canSend:false,canStop:true});
    },
    resolve() { data.unknown=false; for (const receipt of receipts.values()) receipt.status='applied'; },
  };
  const names=['getClaudeStatus','listClaudeModels','listClaudeProjects','listClaudeConversations','readClaudeMessages',
    'createClaudeConversation','sendClaudeMessage','stopClaudeConversation','releaseClaudeConversation','respondClaudeRequest','getClaudeOperation','getClaudeFile','configureClaudeDesktop'];
  Capacitor.PluginHeaders.find(h=>h.name==='GatewayClient').methods.push(...names.map(name=>({name,rtype:'promise'})));
  const original=Capacitor.nativePromise;
  Capacitor.nativePromise=async (plugin,method,params) => {
    if(['readHistoryImage','readHistoryDocument'].includes(method)) data.legacyFiles.push({method,params});
    if (!names.includes(method)) return original(plugin,method,params);
    data.reads.push({method,params});
    if(params.gateway!==origin) throw Object.assign(new Error('gateway mismatch'),{data:{definite:true}});
    if(method==='getClaudeStatus') return {provider:'claude',status:'ready',defaultPermissionMode:'default',runtime,
      quota:{windows:[{window:'five_hour',usedPercent:25,resetsAt:Math.round(Date.now()/1000)+3600,observedAt:Date.now()},
        {window:'seven_day',usedPercent:40,resetsAt:Math.round(Date.now()/1000)+86400,observedAt:Date.now()}]},capabilities:{
      list:true,history:true,send:true,stop:true,approve:true,createConversation:true,resume:true,steer:false,queue:false,images:false}};
    if(method==='listClaudeModels') return {provider:'claude',effortSupported:true,source:'cli',cliVersion:'2.1.354',
      runtimeKey:runtime.key,data:[
      {id:'follow-desktop',label:'跟随桌面',resolvedModel:'claude-opus-5-6',defaultEffort:'medium',efforts:['low','medium','high','xhigh','max']},
      {id:'claude-opus-5-6',label:'Opus 5.6',efforts:['low','medium','high','xhigh','max']},
      {id:'claude-opus-5-5',label:'Opus 5.5',efforts:['low','medium','high','xhigh','max']},
      {id:'sonnet',label:'Sonnet'},{id:'claude-fable-5-2',label:'Fable 5.2'},
      {id:'claude-opus-4-7',label:'Opus',efforts:['low','medium','high','xhigh','max']}]};
    if(method==='listClaudeProjects') return {provider:'claude',data:[project]};
    if(method==='listClaudeConversations') return {provider:'claude',data:[...rows.values()],nextCursor:null};
    if(method==='readClaudeMessages' && params.toolView==='detail') {
      if(params.conversationId!==external || params.before!=='cl2.step' || params.limit!==1) throw Error('wrong detail');
      data.detailReads++;
      return {provider:'claude',conversationId:external,conversation:rows.get(external),requests:[],nextCursor:null,
        items:[{id:'tool:1',kind:'tool',text:'Read',detailVersion:'first',detailText:'detail-loaded-on-demand',createdAt:null}]};
    }
    if(method==='readClaudeMessages') return {provider:'claude',conversationId:params.conversationId,conversation:rows.get(params.conversationId),
      items:history.get(params.conversationId)||[],requests:requests.get(params.conversationId)||[],nextCursor:null,
      usage:{inputTokens:5,outputTokens:8,cacheReadTokens:3,cacheCreationTokens:0,
        ...(rows.get(params.conversationId).managed?{contextUsage:{usedTokens:32000,windowTokens:200000,estimated:true}}:{})}};
    if(method==='getClaudeFile') {
      data.files.push(params);
      if(params.conversationId!==managed || !params.path.startsWith(project.cwd+'/')) throw new Error('项目范围之外');
      const name=params.path.split('/').at(-1);
      const common={provider:'claude',conversationId:managed,path:params.path,name,truncated:false};
      if(name==='result.png') return {...common,kind:'image',url:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+kvsoAAAAASUVORK5CYII='};
      return {...common,kind:'text',text:name==='main.ts'?'export const greeting = "hello";':'<script>window.__claudePreviewExecuted=true</script>'};
    }
    if(method==='getClaudeOperation') {
      const receipt=receipts.get(params.opId);
      if(!receipt) throw Object.assign(new Error('not found'),{data:{definite:true,httpStatus:404}});
      return receipt;
    }
    let id=params.conversationId,kind='';
    if(params.runtimeKey!==runtime.key) throw Object.assign(new Error('runtime changed'),{data:{definite:true,httpStatus:409}});
    if(method==='sendClaudeMessage') {
      data.posts.push(params); kind='send';
      if(rows.get(id).requiresHandoff && params.handoffConfirmed!==true && !params.desktopBinding) throw Object.assign(new Error('handoff required'),{data:{definite:true}});
      if (params.appendTo) {
        const desktop=rows.get(id).desktop;
        if (desktop.status!=='running'||desktop.appendTo!==params.appendTo||desktop.binding!==params.desktopBinding)
          throw new Error('stale append');
        data.liveDesktop({queuedAppends:[{id:params.opId,text:params.text}]});
      } else history.set(id,[...(history.get(id)||[]),{id:params.opId,kind:'user',text:params.text,createdAt:new Date().toISOString()}]);
      if (params.desktopBinding) {
        if (params.desktopBinding !== rows.get(id)?.desktop?.binding) throw new Error('desktop changed');
        emit(id);
      } else setState(id,{managed:true,requiresHandoff:false,status:'running',canSend:false,canStop:true,model:params.model||'sonnet',
        permissionMode:params.permissionMode,effort:params.effort});
    }
    if (method==='configureClaudeDesktop') {
      kind='desktop';
      const desktop=rows.get(id).desktop;
      setState(id,{desktop:{...desktop,controls:params.enabled?'ready':'off',
        ...(desktop.controlPolicy ? {controlPolicy:params.enabled?'auto':'disabled'} : {})}});
    }
    if(method==='createClaudeConversation') {
      kind='create'; id='20000000-0000-4000-8000-000000000013'; data.creates.push(params);
      rows.set(id,{...row(id,true,'Claude 新建会话'),status:'running',canSend:false,canStop:true});
      history.set(id,[{id:params.opId,kind:'user',text:params.text,createdAt:new Date().toISOString()}]); emit(id);
    }
    if(method==='stopClaudeConversation') {kind='stop'; requests.set(id,[]);setState(id,{status:'idle',canSend:true,canStop:false});}
    if(method==='releaseClaudeConversation') {
      if(rows.get(id).status!=='idle') throw Object.assign(new Error('session busy'),{data:{definite:true,httpStatus:409}});
      kind='release'; data.releases.push(params);
      setState(id,{requiresHandoff:true,status:'idle',canSend:true,canStop:false});
    }
    if(method==='respondClaudeRequest') {
      kind='respond'; data.answers.push(params);
      if(params.desktopBinding) data.liveDesktop({status:'running',requests:[]});
      else { requests.set(id,[]); setState(id,{status:'running',canSend:false,canStop:true}); }
    }
    const receipt={provider:'claude',opId:params.opId,kind,conversationId:id,status:data.unknown?'unknown':'applied',createdAt:new Date().toISOString()};
    receipts.set(params.opId,receipt);
    if(data.loseNext){data.loseNext=false;throw Object.assign(new Error('response lost'),{data:{definite:false}});}
    return receipt;
  };
})();
