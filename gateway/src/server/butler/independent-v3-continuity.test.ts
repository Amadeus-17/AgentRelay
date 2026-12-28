// Standalone QA for an isolated copy of gateway/src/server/butler.
// These are desired-behaviour checks. Never use the real profile, providers or model.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import https from 'node:https';
import express from 'express';
import { phoneApiBoundary } from '../access-policy.js';
import { generatePhoneLanIdentity } from '../phone-lan.js';
import { QuestionTracker } from '../question-tracker.js';
import { buildCodexBlockerSnapshot } from './library.mjs';
import { butlerRouter } from './router.js';

const stops: Array<()=>Promise<void>> = [];
afterEach(async()=>{while (stops.length) await stops.pop()!();});
const thread='fixture-one';
const target={agent:'codex',id:thread,workspace:'Demo/Sample'};
const alias={action:'set_primary',alias:'阻抗提升',project:'Sample',target};
const watch={target,triggers:['completed','waiting','failed']};
const marker='青色纸舟样本';
const secondTarget={agent:'claude',id:'fixture-two',scope:JSON.stringify(['wsl','lab','user','example']),
  workspace:'WSL:lab · Demo/Other'};
async function setup() {
 const root=mkdtempSync(join(process.env.ARREVIEW || tmpdir(),'relay-review-'));
 const cert=await generatePhoneLanIdentity(root);
 const lifetime=new AbortController();
 const first='a'.repeat(64), second='b'.repeat(64), peers=new Set([first,second]);
 const session={id:'A',stale:false,cyclic:false,offline:false};
 let revoke: (event:any)=>void=()=>{throw Error('missing revocation hook')};
 const events:any[]=[], inputs:any[]=[], reads:string[]=[];
 const tracker=new QuestionTracker();
 const row={id:thread,name:'Synthetic task',projectName:'Sample',cwd:'C:/Demo/Sample',status:{type:'idle'},updatedAt:Date.now()-60000};
 const other={id:'fixture-two',title:'Synthetic other',project:{name:'Other'},cwd:'C:/Demo/Other',
  runtime:{kind:'wsl',distribution:'lab',user:'user',key:'example'},status:'idle',updatedAt:Date.now()};
 const router=butlerRouter({
  dataDir:root,lifetime:lifetime.signal,disableBackgroundCrawler:true,ownsPhoneSocket:()=>true,
  session:()=>({scope:'mobile',sid:session.id}),appKey:sid=>sid==='A'?first:second,
  activeAppKeys:()=>peers, onAuthRevocation:cb=>{revoke=cb;return ()=>{}},
  sendToAppKey:(_k,m)=>{events.push(m);return 1},
  reconcileOp:async()=>({state:'accepted',turnId:'run-new'}),
  sources:{
   codex:{
    list:async(_limit,cursor)=>({data:cursor?[]:[row],snapshot:{stale:session.stale},nextCursor:session.cyclic?'repeat':null}),
    history:async id=>{reads.push(id);return {items:[{item:{type:'agentMessage',text:'进度正常。'}}]}},
    blockers:async(id,hint)=>buildCodexBlockerSnapshot(id,[],tracker.pendingIds(id),hint)
   },
   claude:{list:async()=>{if(session.offline)throw Error('temporary offline');return {provider:'claude',data:[other]}},
     history:async id=>{reads.push(id);return {provider:'claude',conversationId:id,conversation:other,items:[{kind:'assistant',text:'正常'}]}}},
   antigravity:{list:async()=>({provider:'antigravity',data:[]}),history:async()=>({items:[]})}
  },
  model:async(input:any)=>{inputs.push(input);return JSON.stringify(input.userMemory||{}).includes(marker)
     ? '正常\n<dossier_meta>'+JSON.stringify({stage:marker,milestone:'模拟验证'})+'</dossier_meta>':'结果'}
 });
 const app=express();app.use(phoneApiBoundary);app.use('/api/butler',router);
 const server=https.createServer(cert,app);
 server.listen(0,'127.0.0.1');await once(server,'listening');
 const addr=server.address();if(!addr||typeof addr==='string')throw Error('no local port');
 stops.push(async()=>{lifetime.abort();server.closeAllConnections(); await new Promise<void>(done=>server.close(()=>done()))});
 const request=(part:string,body?:unknown)=>new Promise<any>((resolve,reject)=>{
   const req=https.request({host:'127.0.0.1',port:addr.port,ca:cert.cert,method:body?'POST':'GET',
    headers:{'content-type':'application/json'},path:'/api/butler/'+part},r=>{
    let raw='';r.on('data',x=>raw+=x);r.on('end',()=>{try{resolve({code:r.statusCode,data:JSON.parse(raw)})}catch(e){reject(e)}})});
   req.on('error',reject);req.end(body?JSON.stringify(body):undefined)
 });
 const ok=async(part:string,body?:unknown)=>{const r=await request(part,body);expect(r.code).toBe(200);return r.data};
 const tracked=async()=>{const r=await ok('watch',{...watch,opId:randomUUID()});expect(r.ok).toBe(true);return r.task};
 const turn=(method:string,id:string,status:string)=>router.handleProviderEvent({type:'event',method,params:{threadId:thread,turn:{id,status}}});
 function item(v:any,method='item/started',turnId='run-new'){
    const params={threadId:thread,turnId,item:v};
    if(tracker.event(method,params)) router.handleProviderEvent({type:'questions.snapshot',counts:tracker.snapshot()});
    router.handleProviderEvent({type:'event',method,params});
 }
 function revokeA(){session.id='B';peers.delete(first);revoke({kind:'device_revoked',appKey:first,remainingMobileAppKeys:1,revokedSessionHashes:[]})}
 return {request,ok,session,revokeA,row,turn,item,tracked,events,inputs,reads,tracker};
}
const q=(id:string)=>({type:'agentMessage',id,questions:[{title:'请选择',options:['一','二']}]});
const continued={type:'userMessage',id:'follow',content:[{type:'text',text:'下一件事'}]};

function partial(id:string) {
 const answer={questionItemId:JSON.stringify(['request_user_input_async',id,0]),question:'请选择',answer:'一'};
 return {type:'userMessage',id:'answer',content:[{type:'text',text:'<send_user_message_question_reply>\n'+JSON.stringify([answer])+'\n</send_user_message_question_reply>'}]};
}
async function active(){
 const f=await setup();await f.tracked();
 f.row.status.type='active';
 f.turn('turn/started','run-new','inProgress');
 return f;
}
async function state(f:Awaited<ReturnType<typeof setup>>){
 const tasks=await f.ok('tasks'), radar=await f.ok('radar');
 return {pending:f.tracker.pendingIds(thread).size,task:tasks.tasks[0].lifecycleState,radar:radar.digest.needsMeCount,alerts:f.events.filter(x=>x.notify && x.reportKind==='needs').length};
}
describe('V3 fix 6: use the authoritative Codex prompt state for both radar paths',()=>{
 it('one answer from a two-question card leaves one outstanding, without extra alert',async()=>{
   const f=await active(); const group=q('q1');
   group.questions.push({title:'还有呢',options:['一','二']});
   f.item(group);expect((await state(f)).pending).toBe(2);
   f.item(partial('q1'));
   expect(await state(f)).toEqual({pending:1,task:'needs_me',radar:1,alerts:1});
 });
 it('duplicate item/completed for earlier input must not clear a later prompt',async()=>{
   const f=await active();f.item(q('q1'));f.item(continued);f.item(q('q2'));
   f.item(continued,'item/completed');
   expect(await state(f)).toEqual({pending:1,task:'needs_me',radar:1,alerts:2});
 });
 it('a late completion of the old question does not resurrect it on a newer turn',async()=>{
   const f=await active();f.item(q('q1'));f.turn('turn/started','run-next','inProgress');
   f.item(continued,'item/started','run-next');expect((await state(f)).pending).toBe(0);
   f.item(q('q1'),'item/completed','run-new');
   expect(await state(f)).toEqual({pending:0,task:'running',radar:0,alerts:1});
 });
});
