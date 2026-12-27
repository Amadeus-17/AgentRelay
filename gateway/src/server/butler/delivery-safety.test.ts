import { describe, expect, it } from 'vitest';
import { createOrchestra } from './orchestra.mjs';
import { scrubForExternalModel, clean } from './library.mjs';

function fixture() {
  const now = Date.now();
  const project = { name: 'Paper', workspace: 'E:/Projects/Paper', workspaces: ['E:/Projects/Paper'] };
  const rows = [
    { id: 'b', title: '图表排版', status: 'running', project, updatedAt: now },
    { id: 'a', title: '论文主会话', status: 'idle', project, updatedAt: now - 3000 },
  ];
  const read = {
    list: async (provider: string) => ({ provider,
      data: provider === 'antigravity' ? rows : provider === 'codex' ? [
        { id: 'c', name: '第六章核对', cwd: 'E:/Projects/Codex', status: { type: 'active' }, updatedAt: now - 1000 }
      ] : [{ id: 'cl', title: '分析', runtime: {kind:'wsl', distribution:'Test'} }] }),
    history: async (provider:string, conversationId:string) => ({provider, conversationId, items: []}),
  };
  const signal = new AbortController().signal;
  let query = '';
  const run = createOrchestra(async () => ({kind:'draft', query, text:'复查'}));
  const ask = (text: string, value: string, extra = {}) => {
    query = value;
    return run({text, previous: [], ...extra}, read, 'phone', signal);
  };
  return { read, run, signal, ask, project };
}

describe('Butler routing boundaries', () => {
  it('only resolves ordinals against the view actually displayed, and rejects contradictory addresses', async () => {
    const {run, ask} = fixture();
    try {
      const result = await ask('哪些线程在跑？', '');
      expect(result.sources.map((r: any) => r.id)).toEqual(['b','c']);
      const view = {activeViewId:result.viewId};
      const ok = await ask('发给第 2 条', '第六章核对', view);
      expect(ok).toMatchObject({kind:'draft',index:0,options:[{id:'c'}]});
      for (const args of [
        ['发给第 2 条',{}],['发给第一条「第六章核对」：请复查',view],
        ['让 Codex 的第一条检查第六章',view],['不要发给图表排版，转给第一个',view]
      ] as const) {
        const response=await ask(args[0],'第六章核对',args[1]);
        expect(response.kind).toBe('reply');
      }
    } finally { run.close(); }
  });
  it('never routes a missing new destination to an excluded or old pin', async () => {
    const {run,ask} = fixture();
    try {
      for (const field of ['explicitPin','pinned']) {
        for (const msg of ['不要发给论文主会话，转给未登记项目','发给未登记项目：复查']) {
          const r=await ask(msg,'未登记项目',{[field]:{agent:'antigravity',id:'a'}});
          expect(r.index).not.toBe(0);
          expect(r.options?.some((o:any)=>o.id==='a')??false).toBe(false);
        }
      }
    } finally { run.close(); }
  });
  it('matches nested single-root Anti workspaces and refuses changed or ambiguous workspaces and missing Claude scope',async()=>{
    const {run,read,signal,project}=fixture();
    const target={agent:'antigravity',id:'b',workspace:project.workspace};
    try {
      expect((await run.verify(target,read,'phone',signal)).ok).toBe(true);
      project.workspace='';
      expect((await run.verify(target,read,'phone',signal)).ok).toBe(true);
      project.workspaces.push('D:/Other/Paper');
      expect((await run.verify(target,read,'phone',signal)).ok).toBe(false);
      project.workspaces=['D:/Other/Paper'];
      expect((await run.verify(target,read,'phone',signal)).ok).toBe(false);
      expect((await run.verify({id:'cl',agent:'claude'},read,'phone',signal)).ok).toBe(false);
    } finally { run.close(); }
  });
  it('keeps explicit token metrics but not bare numeric credentials',()=>{
    const s='token=193847 tokens: 193847 {"token":"193847"} max_tokens: 4096 total_tokens: 58320';
    const scrubbed=JSON.stringify(scrubForExternalModel({previous:[s],sources:[{messages:[{text:s}]}],imageObservation:s}));
    expect(clean(s)).not.toContain('193847');
    expect(scrubbed).not.toContain('193847');
    expect(scrubbed).toContain('max_tokens: 4096');
    expect(scrubbed).toContain('total_tokens: 58320');
  });
});
