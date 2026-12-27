import assert from 'node:assert/strict';
import { test } from 'node:test';
import { codexModelView, parseCodexModels, savedCodexSelection, threadModelSettings } from '../src/codex-models';
import { deliverCodexMessage } from '../src/codex-delivery';

const catalog = { data:[
  { model:'flagship', serviceTiers:[{id:'priority',name:'Fast'}], supportedReasoningEfforts:[{reasoningEffort:'xhigh'}] },
  { model:'legacy', additionalSpeedTiers:['fast'] },
  { model:'regular', serviceTiers:[] },
], generation:'test',fetchedAt:1,nextCursor:null,complete:true,turnSpeedControl:true };
const models=parseCodexModels(catalog);
const choice={model:'flagship',effort:'xhigh',speed:'priority' as const};
test('fast, standard, and implicit desktop inherit are independent of reasoning',()=>{
  assert.deepEqual(codexModelView(models,choice).turnOverrides,{model:'flagship',effort:'xhigh',serviceTierForTurn:'priority'});
  assert.deepEqual(codexModelView(models,{model:'legacy',effort:'',speed:'default'}).turnOverrides,
    {model:'legacy',serviceTierForTurn:'default'});
  assert.deepEqual(codexModelView(models,{model:'',effort:''},{model:'flagship',speed:'priority'}).turnOverrides,{});
  assert.equal(codexModelView(models,{...choice,model:'regular'}).turnOverrides.serviceTierForTurn,undefined);
  assert.equal(codexModelView(parseCodexModels({...catalog,turnSpeedControl:false}),choice).canSetSpeed,false);
  assert.equal(savedCodexSelection(choice,true).speed,undefined);
  assert.equal(savedCodexSelection(choice,false).speed,'priority');
  const native=threadModelSettings({thread:{id:'t'},serviceTier:'priority'},'t');
  assert.equal(native?.speed,'priority');
  assert.equal(threadModelSettings({thread:{id:'other'},serviceTier:'priority'},'t'),undefined);
});
test('only turn/start carries an explicit speed',async()=>{
  const writes: any[]=[];
  const channel={rpc:async(_m:string,p:unknown)=>{writes.push(p);return {turn:{id:'fake'}};}} as any;
  for (const method of ['turn/start','turn/steer','thread/queue/add'] as const)
    await deliverCodexMessage(channel,{method,threadId:'t',turn:'u',id:'test',input:[],serviceTierForTurn:'priority'});
  assert.deepEqual(writes.map(x=>x.serviceTierForTurn),['priority',undefined,undefined]);
  assert.ok(writes.every(x=>!('serviceTier' in x)));
});
