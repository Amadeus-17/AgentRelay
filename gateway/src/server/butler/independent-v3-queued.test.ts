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
  reconcileOp:async()=>({state:'accepted'}),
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
 function item(v:any){
    const params={threadId:thread,item:v};
    if(tracker.event('item/started',params)) router.handleProviderEvent({type:'questions.snapshot',counts:tracker.snapshot()});
    router.handleProviderEvent({type:'event',method:'item/started',params});
 }
 function revokeA(){session.id='B';peers.delete(first);revoke({kind:'device_revoked',appKey:first,remainingMobileAppKeys:1,revokedSessionHashes:[]})}
 return {request,ok,session,revokeA,row,turn,item,tracked,events,inputs,reads,tracker};
}
const q=(id:string)=>({type:'agentMessage',id,questions:[{title:'请选择',options:['一','二']}]});
const continued={type:'userMessage',id:'follow',content:[{type:'text',text:'下一件事'}]};
// Mobile POST /watch auto-attaches after thread/queue/add. No turn id in the queue receipt.
// The directory still shows the previous turn as active. Its end cannot complete the queued work.
describe('V3 #5: previous task active when accepting queued work',()=>{
 it('ignores an unbound completion while a newer operation has only an acceptance receipt, then follows the new run',async()=>{
  const f=await setup();
  f.row.status.type='active';
  await f.tracked();
  f.turn('turn/completed','earlier-running-turn','completed');
  f.row.status.type='idle';
  await new Promise(resolve=>setTimeout(resolve,30));
  const old=await f.ok('tasks'),radar=await f.ok('radar');
  const alerts=()=>f.events.filter(x=>x.notify).map(x=>x.reportKind);
  expect({completed:old.tasks[0].lifecycleState==='completed',results:radar.groups.completed.length,notices:alerts()})
    .toEqual({completed:false,results:0,notices:[]});
  f.row.status.type='active';
  f.turn('turn/started','new-queue-turn','inProgress');
  f.row.status.type='idle';
  f.turn('turn/completed','new-queue-turn','completed');
  f.turn('turn/completed','new-queue-turn','completed');
  expect((await f.ok('tasks')).tasks[0]).toMatchObject({runId:'new-queue-turn',lifecycleState:'completed'});
  expect((await f.ok('radar')).groups.completed).toHaveLength(1);
  expect(alerts()).toEqual(['result']);
 });
});
