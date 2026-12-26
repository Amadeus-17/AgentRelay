import express from 'express';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { butlerRouter, type Sources } from './router.js';
import { mobileApiAllowed } from '../access-policy.js';

const shutdown: Array<() => Promise<void>> = [];
afterEach(async () => { for(const end of shutdown.splice(0)) await end(); vi.unstubAllEnvs(); });

async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(),'butler-route-'));
  const lifetime = new AbortController();
  const app = express();
  const row = {id:'t1',name:'天气项目',projectName:'demo',updatedAt:1};
  const sources: Sources = {
    codex: { list: async () => ({data:[row]}), history: async () => ({items:[
      {item:{type:'agentMessage',text:'已完成测试'}},{item:{type:'reasoning',text:'private-data'}},
      {item:{type:'commandExecution',text:'private-data'}}]}) },
    antigravity:{ list:async()=>({provider:'antigravity',data:[]}),history:async()=>({}) },
    claude:{ list:async()=>({provider:'claude',data:[]}),history:async()=>({}) },
  };
  const model=vi.fn(async (_input:unknown,_signal:AbortSignal,task:string): Promise<unknown> =>
    task==='plan'?{kind:'read',query:'天气项目'}:'根据记录已完成 [1]');
  let valid=true;
  // Only a local test fixture. Production derives secure and socket ownership from TLS.
  app.use((req,_res,next)=>{Object.defineProperty(req,'secure',{value:!req.get('insecure')});next()});
  app.use('/api/butler',butlerRouter({
    dataDir,lifetime:lifetime.signal,sources,model,
    session:req=>valid&&req.get('cookie')?{sid:'private-token',scope:req.get('cookie')!}:null,
    ownsPhoneSocket:req=>!req.get('not-phone'),
  }));
  app.get('/ordinary',(_req,res)=>{res.json({ok:true})});
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  const addr=server.address();
  if(!addr||typeof addr==='string')throw Error('missing fixture');
  const origin='http://127.0.0.1:'+addr.port;
  shutdown.push(async()=>{
    lifetime.abort();
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
    await rm(dataDir,{force:true,recursive:true});
  });
  const call=(endpoint='ask',body:unknown={text:'天气项目的情况'},headers:Record<string,string>={}) =>
    fetch(origin+'/api/butler/'+endpoint,{headers:{cookie:'mobile','content-type':'application/json',...headers},
      ...(endpoint==='status'?{}:{method:'POST',body:JSON.stringify(body)})});
  return {call,model,sources,revoke:()=>{valid=false},ordinary:()=>fetch(origin+'/ordinary')};
}
describe('paired mobile butler',()=>{
  it('allows only the exact endpoints and denies browsers, wrong scopes and cleartext',async()=>{
    expect(mobileApiAllowed('/api/butler/status','GET')).toBe(true);
    for(const op of ['ask','sync','vision','clear']){
      expect(mobileApiAllowed('/api/butler/'+op,'POST')).toBe(true);
      expect(mobileApiAllowed('/api/butler/'+op,'GET')).toBe(false);
    }
    expect(mobileApiAllowed('/api/butler/send','POST')).toBe(false);
    const f=await fixture();
    for(const h of [{cookie:'web'},{cookie:''},{origin:'http://localhost'},{insecure:'1'},{'not-phone':'1'}] as Record<string,string>[]){
      expect((await f.call('ask',{},h)).status).toBe(403);
    }
    expect(f.model).not.toHaveBeenCalled();
  });
  it('keeps sync local, strips tool output and passes the right scope into reads',async()=>{
    const f=await fixture();
    expect(await (await f.call('sync')).json()).toMatchObject({count:1});
    expect(f.model).not.toHaveBeenCalled();
    const res=await f.call();
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await res.json()).toMatchObject({kind:'reply',sources:[{agent:'codex',id:'t1'}]});
    expect(f.model).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(f.model.mock.calls)).not.toMatch(/private-data|private-token/);
    expect(JSON.stringify(f.model.mock.calls)).toContain('已完成测试');
    expect((await f.call('clear')).status).toBe(200);
  });
  it('isolates model failures, unavailable and disabled service, and invalid image bodies',async()=>{
    const f=await fixture();
    expect((await f.call('vision',{text:'识图',images:[{data:'file:///not-allowed'}]})).status).toBe(400);
    expect((await f.call('ask',{text:'a'.repeat(26000)})).status).toBe(413);
    f.model.mockRejectedValueOnce(Error('provider error'));
    expect((await f.call('ask',{text:'你好'})).status).toBe(502);
    vi.stubEnv('AGENTRELAY_BUTLER','0');
    expect(await (await f.call('status')).json()).toMatchObject({reason:'disabled'});
    expect((await f.call()).status).toBe(503);
    expect(await (await f.ordinary()).json()).toEqual({ok:true});
  });
  it('does not return data to revoked devices',async()=>{
    const f=await fixture();
    f.model.mockImplementationOnce(async()=>{f.revoke();return {kind:'reply',reply:'secret'}});
    const reply=await f.call();
    expect(reply.status).toBe(401);
    expect(await reply.text()).not.toContain('secret');
  });
});
