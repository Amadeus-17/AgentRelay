import {describe,expect,it,vi} from 'vitest';
import {createOrchestra} from './orchestra.mjs';
import {PassageIndex} from './passages.mjs';
import {key} from './library.mjs';

const stamp=Date.now();
const main={id:'live-session',title:'QA_SIGNAL',project:{name:'SignalSuite'},updatedAt:stamp};
const duplicate={...main,id:'old-session',updatedAt:stamp-7*86400_000};
const control=new AbortController();
const text='采样精度那边进展如何';
const input={text,style:'',previous:[]};
function scenario(){
  const codex=Array.from({length:6},(_,n)=>({id:'memo-'+n,name:'采样精度分析记录 '+n,projectName:'SignalSuite',updatedAt:stamp-(n+1)*86400_000}));
  const plan={kind:'read',query:'采样精度',agent:'',follow:false};
  let prompt:any;
  let current='最新闭环测试已完成';
  let visibility=true;
  const list=async(agent:string)=>({provider:agent,data:agent==='codex'?codex:agent==='claude'?[main,duplicate]:[]});
  const history=vi.fn(async (agent:string,id:string,cursor?:string)=>{
    if(agent==='codex')return {items:[{item:{type:'agentMessage',text:'旧方案，未验证'}}]};
    const conversation=id===main.id?main:duplicate;
    const page=Number(cursor||0);
    const mainText=visibility?'采样精度':'已改写';
    const items=id===main.id
      ? page===14?[{kind:'assistant',text:'甲'.repeat(2400)+mainText+'是本项目目标。'+'乙'.repeat(2400)}]
      : page===0?[{kind:'assistant',text:current},{kind:'assistant',text:'下一步等回复'}]
      : [{kind:'tool',text:'TOOL_SECRET'},{kind:'systemNote',text:'SYSTEM_SECRET'}]
      : [{kind:'tool',text:'采样精度'},{kind:'user',text:'<system-reminder>采样精度'},{kind:'assistant',text:'无关旧会话'}];
    return {provider:agent,conversationId:id,conversation,items,nextCursor:id===main.id&&page<14?String(page+1):null};
  });
  const model=vi.fn(async(value:unknown,_signal:AbortSignal,task:string)=>{
    if(task==='plan')return plan;
    prompt=value;return '测试结论 [1]';
  });
  const run=createOrchestra(model);
  const ask=(sid='current',override={})=>run({...input,...override},{list,history},sid,control.signal);
  return {run,ask,history,model,plan,prompt:()=>prompt,setCurrent:(s:string)=>{current=s},hide:()=>{visibility=false}};
}

describe('Butler topic retrieval',()=>{
  it('finds a fresh peer on page 15 even with more than four literal titles, and distinguishes history from progress',async()=>{
    const f=scenario();
    try{
      const result=await f.ask();
      expect(result.sources[0].id).toBe(main.id);
      expect(result.sources.length).toBeGreaterThan(4);
      expect(result.sources.map((v:any)=>v.id)).not.toContain(duplicate.id);
      const [top]=f.prompt().sources;
      expect(top.topicEvidence.text).toContain('采样精度');
      expect(top.topicEvidence.text.length).toBeLessThan(400);
      expect(top.messages[0].text).toContain('最新闭环');
      expect(JSON.stringify(f.prompt())).not.toMatch(/TOOL_SECRET|SYSTEM_SECRET|old-session/);
      expect(f.model).toHaveBeenCalledTimes(2);
      f.history.mockClear();
      f.setCurrent('本轮新结果');
      await f.ask();
      expect(f.prompt().sources[0].messages[0].text).toBe('本轮新结果');
      expect(f.history.mock.calls.some(v=>v[2]==='10')).toBe(false);
      expect(f.history.mock.calls.some(v=>v[2]==='14')).toBe(true);
      f.hide();
      const changed=await f.ask();
      expect(changed.sources.some((r:any)=>r.id===main.id)).toBe(false);
    }finally{f.run.close()}
  });
  it('uses disjoint per-phone indexes, honors clear and leaves warm-up free of model calls',async()=>{
    const f=scenario();
    try{
      await f.ask('a',{mode:'sync'});
      expect(f.model).not.toHaveBeenCalled();
      await f.ask('a');
      for(const sid of ['b','a']){
        f.run.forget('a');f.history.mockClear();
        await f.ask(sid);
        expect(f.history.mock.calls.some(v=>v[2]==='10')).toBe(true);
      }
    }finally{f.run.close()}
  });
  it('keeps explicit agent and pinned restrictions and never drafts to a body-only match',async()=>{
    const f=scenario();
    try{
      f.plan.agent='claude';
      const result=await f.ask();
      expect(result.sources.map((s:any)=>s.id)).toEqual([main.id]);
      expect(f.history.mock.calls.every(c=>c[0]==='claude')).toBe(true);
      f.history.mockClear();
      const pinned=await f.ask('current',{pinned:{agent:'claude',id:duplicate.id,scope:'["native",null,null,null]'}});
      expect(pinned.sources[0].id).toBe(duplicate.id);
      expect(f.history.mock.calls.every(c=>c[1]===duplicate.id)).toBe(true);
      f.history.mockClear();
      Object.assign(f.plan,{kind:'draft',text:'请继续',query:'采样精度'});
      const draft=await f.ask('current',{text:'把请继续发给采样精度'});
      expect(draft.index).toBe(-1);
      expect(f.history).not.toHaveBeenCalled();
    }finally{f.run.close()}
  });
  it('allows a one-character acronym typo only for reads and keeps candidates separate',async()=>{
    const f=scenario();
    try{
      Object.assign(f.plan,{kind:'list',agent:'claude',query:'qb signal'});
      const result=await f.ask('current',{text:'找一下 qb signal'});
      expect(result.sources.map((s:any)=>s.id)).toEqual([main.id,duplicate.id]);
      Object.assign(f.plan,{kind:'draft',text:'继续'});
      const draft=await f.ask('current',{text:'请发给 qb signal'});
      expect(draft.index).toBe(-1);
    }finally{f.run.close()}
  });
  it('terminates cursor cycles, drops changed identities and rejects cross-runtime pages',async()=>{
    const index=new PassageIndex();
    const r={...main,agent:'claude',scope:'["native",null,null,null]',project:'SignalSuite'};
    const read={history:vi.fn(async()=>({provider:'claude',conversationId:r.id,conversation:main,
      items:[{kind:'assistant',text:'采样精度'}],nextCursor:'repeated'}))};
    await index.advance(read,r,control.signal);
    await index.advance(read,r,control.signal);
    expect(await index.advance(read,r,control.signal)).toBe(false);
    expect(index.entries.has(key(r))).toBe(true);
    index.prune([{...r,updatedAt:stamp+1}]);
    expect(index.entries.size).toBe(0);
    expect(await index.advance(read,{...r,scope:'invalid'},control.signal)).toBe(false);
    expect(index.chars).toBe(0);
  });
});
