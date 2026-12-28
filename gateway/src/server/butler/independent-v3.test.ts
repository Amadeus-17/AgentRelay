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
describe('Independent V3 delivery and state consistency',()=>{
 it('control: verified target, actual run start and completion are visible',async()=>{
  const f=await setup();
  expect((await f.ok('verify',{target})).ok).toBe(true);
  await f.tracked();f.row.status.type='active';f.turn('turn/started','run-new','inProgress');
  expect((await f.ok('radar')).groups.in_progress).toHaveLength(1);
  f.row.status.type='idle';f.turn('turn/completed','run-new','completed');
  expect((await f.ok('radar')).groups.completed).toHaveLength(1);
 });
 it('does not expose model metadata derived from one device to another after revocation',async()=>{
  const f=await setup();const ask={text:'当前进度',previous:[],style:'',intentHint:{kind:'read',target}};
  expect((await f.ok('memory/fact',{action:'add',category:'preference',key:'测试偏好',value:marker})).ok).toBe(true);
  await f.ok('ask',ask);
  expect(JSON.stringify(f.inputs.at(-1).userMemory)).toContain(marker);
  expect(JSON.stringify(f.inputs.at(-1).sources)).not.toContain(marker);
  f.revokeA();expect((await f.ok('memory')).facts).toHaveLength(0);
  await f.ok('ask',ask);expect(f.inputs).toHaveLength(2);
  expect(JSON.stringify(f.inputs.at(-1))).not.toContain(marker);
 });
 it('does not commit an alias or a watch from a known stale directory',async()=>{
  const f=await setup();f.session.stale=true;
  const checks=await Promise.all([f.request('verify',{target}),f.request('memory/alias',alias)]);
  checks.push(await f.request('watch',watch));
  expect(checks.map(r=>r.data.ok===true)).toEqual([false,false,false]);
  expect((await f.ok('memory')).bindings).toHaveLength(0);
  expect((await f.ok('tasks')).tasks).toHaveLength(0);
 });
 it('does not verify from a directory with a repeated page cursor',async()=>{
  const f=await setup();f.session.cyclic=true;
  expect((await f.request('verify',{target})).data.ok).not.toBe(true);
 });
 it('does not pick one of two aliases just because the other provider went offline',async()=>{
  const f=await setup();
  expect((await f.ok('memory/alias',alias)).ok).toBe(true);
  expect((await f.ok('memory/alias',{...alias,project:'Other',target:secondTarget})).ok).toBe(true);
  const ask={text:'阻抗提升进展如何',previous:[],style:''};
  expect((await f.ok('ask',ask)).code).toBe('ambiguous_alias');
  f.session.offline=true;const r=await f.ok('ask',ask);
  expect({reads:f.reads.length,calls:f.inputs.length,auto:r.resolvedVia==='confirmed_binding'}).toEqual({reads:0,calls:0,auto:false});
 });
 it('accepted without a run cannot appear as completed in the radar',async()=>{
  const f=await setup();expect((await f.tracked()).deliveryPhase).toBe('accepted');
  expect((await f.ok('tasks')).tasks[0].lifecycleState).toBe('accepted');
  expect((await f.ok('radar')).digest.completedCount).toBe(0);
 });
 it('late result from an earlier run cannot close the current run or notify',async()=>{
  const f=await setup();await f.tracked();f.row.status.type='active';f.turn('turn/started','run-new','inProgress');
  f.turn('turn/completed','run-old','completed');
  const saved=(await f.ok('tasks')).tasks[0];
  expect([saved.lifecycleState,saved.runId,f.events.filter(x=>x.notify).length]).toEqual(['running','run-new',0]);
 });
 it('when the count falls to zero the old question leaves Needs me',async()=>{
  const f=await setup();await f.tracked();f.item(q('q1'));
  expect((await f.ok('radar')).digest.needsMeCount).toBe(1);
  f.item(continued);expect(f.tracker.pendingIds(thread).size).toBe(0);
  expect((await f.ok('radar')).digest.needsMeCount).toBe(0);
 });
 it('two separate questions with the same count get two distinct keys',async()=>{
  const f=await setup();await f.tracked(); f.row.status.type='active';
  f.turn('turn/started','r3','inProgress');f.item(q('q1'));
  f.turn('turn/started','r4','inProgress');f.item(continued);f.item(q('q2'));
  const keys=f.events.filter(x=>x.notify&&x.reportKind==='needs').map(x=>x.alertKey);
  expect(new Set(keys).size).toBe(2);
 });
});
