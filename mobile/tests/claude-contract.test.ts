import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claudeHandoffToken, claudeOperationMatches, claudeOperationSucceeded, claudeRuntimeKey, claudeRuntimeLabel, claudeStorageScope, mergeClaudeHistory, visibleClaudeMessages } from '../src/claude-contract';
import { parseConversationLink, resolveConversationLink } from '../src/conversation-link';
import { createReadingPositions } from '../src/reading-positions';
import { createCodexDrafts } from '../src/codex-drafts';
import type { ClaudeConversation, ClaudeOperation } from '../../gateway/src/shared/claude';
import { historyFile, isLocalHistoryLink, markdownHistoryImage } from '../src/history-media';
const id = '20000000-0000-4000-8000-000000000001';
const op = '30000000-0000-4000-8000-000000000001';
const origin = 'http://100.111.10.2:4546/';

test('Claude links only select a UUID on the paired host, and cannot send or pair', () => {
  const destination = parseConversationLink(`agentrelay://conversation/claude/${id.toUpperCase()}`)!;
  assert.equal(destination.conversationId, id);
  assert.deepEqual(resolveConversationLink(destination, origin), { provider: 'claude', conversationId: id, gateway: origin });
  assert.equal(parseConversationLink(`agentrelay://conversation/claude/${id}?text=run`), undefined);
  assert.equal(parseConversationLink('agentrelay://conversation/claude/other'), undefined);
  assert.equal(resolveConversationLink({ ...destination, gatewayOrigin: 'http://100.111.10.3:4546' }, origin), undefined);
});
test('operation receipts bind provider, op, action and target before clearing a draft', () => {
  const receipt: ClaudeOperation = { provider: 'claude', opId: op, kind: 'send', conversationId: id, status: 'applied', createdAt: '2026-01-01T00:00:00Z' };
  assert.ok(claudeOperationMatches(receipt, op, 'send', id));
  for (const patch of [{provider:'codex'}, {opId:id}, {kind:'stop'}, {conversationId:op}, {status:'made-up'}]) {
    assert.equal(claudeOperationMatches({ ...receipt, ...patch }, op, 'send', id), false);
  }
});
test('release receipts never acknowledge a send or a different session', () => {
  const receipt: ClaudeOperation = { provider: 'claude', opId: op, kind: 'release', conversationId: id, status: 'applied', createdAt: '2026-01-01T00:00:00Z' };
  assert.ok(claudeOperationMatches(receipt, op, 'release', id));
  assert.equal(claudeOperationMatches(receipt, op, 'send', id), false);
  assert.equal(claudeOperationMatches(receipt, op, 'release', op), false);
  assert.ok(claudeOperationMatches({ ...receipt, status: 'unknown' }, op, 'release', id));
  assert.ok(claudeOperationSucceeded(receipt));
  assert.equal(claudeOperationSucceeded({ ...receipt, status:'accepted' }), false);
  assert.equal(claudeOperationSucceeded({ ...receipt, status:'unknown' }), false);
  assert.ok(claudeOperationSucceeded({ ...receipt, kind:'send', status:'accepted' }));
});
test('handoff consent expires when Desktop history, WSL runtime or project changes', () => {
  const runtime = {kind:'wsl' as const, distribution:'Ubuntu', user:'developer', label:'WSL', key:'runtime-one'};
  const conversation: ClaudeConversation = {id, title:'Example', project:{id:'project',name:'Example',cwd:'/home/developer/Work'},
    updatedAt:'2026-12-04T00:00:00Z', status:'idle', revision:'r1', managed:false, requiresHandoff:true,
    model:'', permissionMode:'default', canSend:true, canStop:false, runtime};
  const consent = claudeHandoffToken(conversation, runtime);
  assert.equal(claudeHandoffToken({...conversation}, {...runtime}), consent);
  for (const patch of [{revision:'r2'}, {updatedAt:'2026-12-04T00:00:01Z'}, {requiresHandoff:false},
    {project:{...conversation.project,cwd:'/home/developer/work'}},
    {runtime:{...runtime, user:'other'}}, {runtime:{...runtime,distribution:'Debian'}}, {runtime:{...runtime,key:'runtime-two'}}]) {
    assert.notEqual(claudeHandoffToken({...conversation,...patch}, runtime), consent);
  }
  assert.notEqual(claudeHandoffToken(conversation, {...runtime,user:'other'}), consent);
  assert.notEqual(claudeHandoffToken(conversation, {...runtime,key:'runtime-two'}), consent);
  assert.notEqual(claudeRuntimeKey(runtime), claudeRuntimeKey({...runtime,user:'other'}));
  assert.equal(claudeRuntimeLabel(runtime), 'WSL · Ubuntu · developer');
  assert.equal(claudeRuntimeLabel(), '本机 Claude CLI');
});
test('streaming history keeps stable items and older pages without duplicate partial text', () => {
  const first = mergeClaudeHistory([], [{id:'user',kind:'user',text:'hello',createdAt:null},{id:'reply',kind:'assistant',text:'Hel',createdAt:null,status:'running'}], false);
  const updated = mergeClaudeHistory(first, [{id:'reply',kind:'assistant',text:'Hello',createdAt:null,status:'completed'}], false);
  const older = mergeClaudeHistory(updated, [{id:'old',kind:'user',text:'Earlier',createdAt:null}], true);
  assert.deepEqual(older.map(item => item.key), ['old','user','reply']);
  assert.equal(older[2].text, 'Hello'); assert.equal(older[2].streaming, false);
});
test('Claude draft and reading position never collide with Codex on the same session UUID', () => {
  const data = new Map<string,string>();
  const storage = {getItem:(k:string)=>data.get(k) ?? null,setItem:(k:string,v:string)=>{data.set(k,v);},removeItem:(k:string)=>{data.delete(k);}};
  const drafts = createCodexDrafts(storage);
  drafts.open(origin,id,'codex').edit('codex text');
  drafts.open(origin,id,'claude').edit('claude text');
  const restored = createCodexDrafts(storage);
  assert.equal(restored.open(origin,id,'claude').get().text,'claude text');
  assert.equal(restored.open(origin,id,'codex').get().text,'codex text');
  const ref = {gateway:origin,provider:'claude' as const,conversationId:id};
  const positions = createReadingPositions(storage); positions.set(ref,{rowKey:'reply',inset:12});
  assert.equal(createReadingPositions(storage).get(ref)?.rowKey,'reply');
  assert.equal(positions.get({...ref,provider:'codex'}),undefined);
});

test('native echoes replace gateway temporary prompts and streaming placeholders', () => {
  const live = mergeClaudeHistory([], [{id:'pending:1',kind:'user',text:'Hello',createdAt:null},
    {id:'stream:msg1',kind:'assistant',text:'Partial',createdAt:null,status:'running'}], false);
  const done = mergeClaudeHistory(live, [{id:'real-user',kind:'user',text:'Hello',createdAt:null},
    {id:'real-reply',kind:'assistant',text:'Full answer',createdAt:null,status:'completed'}], false);
  assert.deepEqual(done.map(item => item.key), ['real-user','real-reply']);
});

test('a completed Claude turn hides an old gateway stream echo while keeping repeated recorded replies', () => {
  const rows = mergeClaudeHistory([], [
    {id:'previous',kind:'assistant',text:'Same text',createdAt:null},
    {id:'user',kind:'user',text:'Next question',createdAt:null},
    {id:'recorded',kind:'assistant',text:'Same text',createdAt:null},
    {id:'stream:msg1',kind:'assistant',text:'Same text',createdAt:null,status:'running'},
  ], false);
  assert.equal(visibleClaudeMessages(rows, 'running').at(-1)?.streaming, true);
  assert.deepEqual(visibleClaudeMessages(rows, 'idle').map(row => row.key), ['previous','user','recorded']);
  assert.equal(visibleClaudeMessages(rows, 'waiting').at(-1)?.streaming, false);
});

test('Claude completion keeps available streamed text when the recorded reply has not arrived yet', () => {
  const rows = mergeClaudeHistory([], [{id:'stream:msg1',kind:'assistant',text:'Last available text',createdAt:null,status:'running'}], false);
  for (const state of ['idle', 'error', undefined] as const) {
    const [reply] = visibleClaudeMessages(rows, state);
    assert.equal(reply.text, 'Last available text');
    assert.equal(reply.streaming, false);
    assert.equal(reply.liveBody, false);
  }
});

test('recent Claude pages use the gateway order and remove stale rows in the recent window', () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();
  const older = {id:'older',kind:'assistant',text:'Earlier',createdAt:at(0)} as const;
  const prompt = {id:'user',kind:'user',text:'Latest question',createdAt:at(1)} as const;
  const tool = {id:'tool:a',kind:'tool',text:'Read',createdAt:at(2)} as const;
  const answer = {id:'answer',kind:'assistant',text:'Complete',createdAt:at(4)} as const;
  const previous = mergeClaudeHistory([], [older,prompt,answer,{...tool,id:'tool:stale'},tool], false);
  assert.deepEqual(mergeClaudeHistory(previous,[prompt,tool,answer],false,true).map(item=>item.key), ['older','user','tool:a','answer']);
  assert.deepEqual(mergeClaudeHistory(previous,[prompt,tool,answer],false,false).map(item=>item.key), ['user','tool:a','answer']);
});

test('a missing Claude stream survives a tools-only update for the same prompt until its native reply arrives', () => {
  const prompt = {id:'user',kind:'user',text:'Question',createdAt:null} as const;
  const tool = {id:'tool:a',kind:'tool',text:'Read',createdAt:null} as const;
  const stream = {id:'stream:msg1',kind:'assistant',text:'Live reply',createdAt:null,status:'running'} as const;
  const running = mergeClaudeHistory([], [prompt,tool,stream], false);
  const finishing = mergeClaudeHistory(running,[prompt,tool],false);
  assert.deepEqual(visibleClaudeMessages(finishing,'idle').map(item=>[item.key,item.streaming]),
    [['user',false],['tool:a',false],['stream:msg1',false]]);
  assert.deepEqual(mergeClaudeHistory(finishing,[prompt,tool,{...stream,id:'recorded',status:'completed'}],false).map(item=>item.key),
    ['user','tool:a','recorded']);
  const nextTurn = [{...prompt,id:'new-user'},{...tool,id:'tool:new'}];
  assert.deepEqual(mergeClaudeHistory(finishing,nextTurn,false,false).map(item=>item.key), ['new-user','tool:new']);
});

test('Claude source links retain conversation scope without expanding legacy preview types', () => {
  assert.deepEqual(historyFile('src/main.ts#L12', 'C:/Projects/Example', 'claude'), {path:'C:/Projects/Example/src/main.ts',type:'text'});
  assert.deepEqual(historyFile('./src/model.py', '/home/test/project', 'claude'), {path:'/home/test/project/src/model.py',type:'text'});
  assert.equal(historyFile('src/main.ts', 'C:/Projects/Example', 'codex'), undefined);
  assert.equal(historyFile('https://example.com/main.ts', 'C:/Projects/Example', 'claude'), undefined);
  assert.equal(historyFile('//other-server/share/main.ts', 'C:/Projects/Example', 'claude'), undefined);
  assert.deepEqual(markdownHistoryImage('art/result.png', 'C:/Projects/Example', 'claude'), {path:'C:/Projects/Example/art/result.png'});
  assert.equal(historyFile('manual.pdf', 'C:/Projects/Example', 'claude'), undefined);
  assert.equal(isLocalHistoryLink('manual.pdf', 'C:/Projects/Example'), true);
});

test('Claude drafts and reading positions survive proxy changes but not user or Claude home changes', () => {
  const runtime = { kind: 'wsl' as const, distribution: 'Ubuntu', label: 'WSL', user: 'alice', storageKey: 'home-a', key: 'v1' };
  const scope = claudeStorageScope(runtime);
  assert.equal(scope, claudeStorageScope({ ...runtime, key: 'v2' }));
  const other = claudeStorageScope({ ...runtime, user: 'bob' });
  assert.notEqual(scope, other);
  assert.notEqual(scope, claudeStorageScope({ ...runtime, storageKey: 'home-b' }));
  assert.notEqual(claudeStorageScope({ ...runtime, storageKey: undefined }),
    claudeStorageScope({ ...runtime, storageKey: undefined, key: 'v2' }));
  const data = new Map<string, string>();
  const storage = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => data.set(k, v),
    removeItem: (k: string) => data.delete(k) };
  for (const target of [id, 'claude-unsent-chat']) {
    const drafts = createCodexDrafts(storage);
    drafts.open(origin, target, 'claude').edit('legacy');
    drafts.open(origin, target, 'claude', scope).edit('alice');
    const reloaded = createCodexDrafts(storage);
    assert.equal(reloaded.open(origin, target, 'claude', other).get().text, '');
    assert.equal(reloaded.open(origin, target, 'claude', scope).get().text, 'alice');
    assert.equal(reloaded.open(origin, target, 'claude').get().text, 'legacy');
    const ref = { gateway: origin, conversationId: target, provider: 'claude' as const, scope };
    createReadingPositions(storage).set(ref, { rowKey: 'msg', inset: 7 });
    assert.equal(createReadingPositions(storage).get({ ...ref, scope: other }), undefined);
    assert.equal(createReadingPositions(storage).get(ref)?.rowKey, 'msg');
  }
});
