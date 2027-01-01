import test from 'node:test';
import assert from 'node:assert/strict';
import {lab,S} from './metamemory-fixture.mjs';
import {bindMetamemory} from '../src/services/metamemory-host.mjs';
import {makeMetamemoryRank} from '../src/services/metamemory-local.mjs';
import {fileURLToPath} from 'node:url';
import {chmodSync,copyFileSync,mkdtempSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function setup(t){
 const f=lab();t.after(()=>f.close());
 const a=f.keep('傍晚去公园散步'),b=f.keep('清晨去河边拍照'),c=f.keep('下雨天在窗边听雨');
 const seed=f.stage('想再去公园走走');
 return {f,a,b,c,seed,base:{associationPolicy:'r03g',sessionId:S.sessionId,handle:f.h,approvedIds:[a,b,c],intent:'association',isCurrent:()=>true}};
}
function bind(x,opts={},seen=[]){
 return bindMetamemory({...x.base,rank:async()=>({tier:'tentative',ids:[x.a,x.b]}),runSegment:({segment,memory,readOnly})=>{
  assert.equal(readOnly,true);seen.push(memory);
  assert.equal(Object.isFrozen(memory),true);assert.equal(Object.isFrozen(memory.items),true);
  if(segment===1){assert.equal(memory.kind,'none');return {action:'continue',question:'想找相关线索',recall:true,intent:'fact',scope:{channelId:'workspace:disk'}};}
  return {action:'park',question:'不能自动保留的观点',persist:true};
 },...opts});
}
async function run(x,opts={},expected='none'){
 const seen=[];const ctrl=bind(x,opts,seen);
 const r=await ctrl.run(x.seed);ctrl.dispose();
 assert.equal(seen.length,2);assert.equal(r.segments,2);assert.equal(r.status,expected==='none'?'parked':'stopped');
 assert.equal('question' in r,false);assert.equal(seen[1].tier,expected);assert.equal(seen[1].mayPersist,false);
 return seen[1];
}
function durable(db){
 const keys=['findInterests','findQuestions','findInquiries','findEvidence','findAppraisals','findRecords','findTouches','findContradictions','findAssociationEdges','findEncounters','findDoNotMentions','findAudits'];
 return {meta:db.listMeta(),...Object.fromEntries(keys.map(k=>[k,db[k]({})]))};
}
test('R03-G two tentative hypotheses only internal frozen and read-only; no durable writes/touch/audit',async t=>{
 const x=setup(t);await x.f.h.internal.index.whenIdle();const before=durable(x.f.db);
 const m=await run(x,{rank:async req=>{
  assert.equal(req.intent,'association');assert.equal(req.openness,'relaxed');
  assert.deepEqual(req.rows.map(r=>r.id),[x.a,x.b,x.c]);
  return {tier:'tentative',ids:[x.a,x.b]};
 }},'tentative');
 assert.equal(m.kind,'association-only');assert.deepEqual(m.items.map(r=>r.id),[x.a,x.b]);assert.ok(m.items.every(Object.isFrozen));
 await x.f.h.internal.index.whenIdle();assert.deepEqual(durable(x.f.db),before);
});
test('R03-G no explicit recall request in first segment: rank not called, no memory exposed',async t=>{
 const x=setup(t);let rankCalls=0,segments=0;
 const ctrl=bindMetamemory({...x.base,rank:async()=>{rankCalls++;return {tier:'tentative',ids:[x.a,x.b]};},runSegment:({segment,memory})=>{
  segments++;assert.equal(memory.kind,'none');return segment===1?{action:'continue',question:'继续',recall:false}:{action:'stop',recall:true};
 }});assert.equal((await ctrl.run(x.seed)).status,'stopped');assert.equal(segments,2);assert.equal(rankCalls,0);ctrl.dispose();
});
test('R03-G legacy default and explicit legacy reject double tentative output',async t=>{
 const x=setup(t);
 for(const associationPolicy of [undefined,'legacy'])await run(x,{associationPolicy});
 assert.throws(()=>bind(x,{associationPolicy:'nonsense'}),TypeError);
 assert.throws(()=>bind(x,{associationPolicy:'r04'}),TypeError);
 const m=await run(x,{associationPolicy:'r03g'},'tentative');
 assert.deepEqual(m.items.map(r=>r.id),[x.a,x.b]);
});
test('R03-G strict, strong pair, clear, invalid tier, and 3-id candidate reject',async t=>{
 const x=setup(t);
 for(const [tier,ids,openness] of [['tentative',[x.a,x.b],'strict'],['strong',[x.a,x.b],'relaxed'],['clear',[x.a,x.b],'relaxed'],['bogus',[x.a],'relaxed'],['tentative',[x.a,x.b,x.c],'relaxed']])
  await run(x,{openness,rank:async()=>({tier,ids})});
 const m=await run(x,{openness:'strict',rank:async()=>({tier:'strong',ids:[x.a]})},'strong');assert.equal(m.items.length,1);
});
test('R03-G duplicate, unapproved, and workspace ID proposals denied',async t=>{
 const x=setup(t);
 for(const ids of [[x.a,x.a],[x.a,'unknown'],[x.a,'workspace:disk'],[x.a,x.b]]){
  const approvedIds=ids[1]===x.b?[x.a,x.c]:[x.a,x.b,x.c];
  await run(x,{approvedIds,rank:async()=>({tier:'tentative',ids})});
 }
});
test('R03-G approved IDs max32 and unique; trusted list frozen by value',async t=>{
 const x=setup(t);
 assert.throws(()=>bind(x,{approvedIds:Array.from({length:33},(_,i)=>'id-'+i)}),TypeError);
 assert.throws(()=>bind(x,{approvedIds:[x.a,x.a]}),TypeError);
 const approvedIds=[x.a],seen=[];const ctrl=bind(x,{approvedIds,rank:async req=>{assert.deepEqual(req.rows.map(r=>r.id),[x.a]);return {tier:'tentative',ids:[x.a,x.b]};}},seen);
 approvedIds.push(x.b);assert.equal((await ctrl.run(x.seed)).status,'parked');assert.equal(seen[1].kind,'none');ctrl.dispose();
});
test('R03-G second Fish owner memory inaccessible and foreign seed denied',async t=>{
 const x=setup(t),other=x.f.register('other','dsh-fish:other');
 const foreign=x.f.keep('木质书签',other),foreignSeed=x.f.stage('另一条鱼的线索',other);
 await run(x,{approvedIds:[x.a,foreign],rank:async req=>{assert.deepEqual(req.rows.map(r=>r.id),[x.a]);return {tier:'tentative',ids:[x.a,foreign]};}});
 const seen=[],ctrl=bind(x,{},seen);assert.equal((await ctrl.run(foreignSeed)).status,'denied');assert.equal(seen.length,0);ctrl.dispose();
});
test('R03-G sensitive record excluded from actual provider read/rank and cannot be selected',async t=>{
 const x=setup(t);
 x.f.db.updateRecord(x.b,{sensitivity:'health'});
 await run(x,{rank:async req=>{assert.equal(req.rows.some(r=>r.id===x.b),false);return {tier:'tentative',ids:[x.a,x.b]};}});
});
async function revoked(x,opts){
 const seen=[];const ctrl=bind(x,opts,seen);const r=await ctrl.run(x.seed);ctrl.dispose();assert.equal(r.status,'denied');assert.equal(seen.length,1);assert.equal(seen[0].kind,'none');
}
test('R03-G seed discard during rank denies internal memory',async t=>{
 const x=setup(t);await revoked(x,{rank:async()=>{x.f.h.internal.shortTerm.discard({...S,id:x.seed});return {tier:'tentative',ids:[x.a,x.b]};}});
});
test('R03-G actual session release during rank denies delivery',async t=>{
 const x=setup(t);await revoked(x,{rank:async()=>{x.f.h.releaseSession(S.sessionId);return {tier:'tentative',ids:[x.a,x.b]};}});
});
test('R03-G trusted authorization epoch revoked during rank denies delivery',async t=>{
 const x=setup(t);let current=true;
 await revoked(x,{isCurrent:()=>current,rank:async()=>{current=false;return {tier:'tentative',ids:[x.a,x.b]};}});
});
test('R03-G actual global pause during rank denies delivery',async t=>{
 const x=setup(t);await revoked(x,{rank:async()=>{x.f.h.internal.control.pauseGlobal({...S,opKey:'pause-r03'});return {tier:'tentative',ids:[x.a,x.b]};}});
});
test('R03-G selected row stale denies; no partial bundle',async t=>{
 const x=setup(t);let changed=false;
 const handle={internal:x.f.h.internal,read:async req=>{const r=await x.f.h.read(req);return changed&&req.id===x.b?{...r,clue:{...r.clue,text:r.clue.text+'变化'}}:r;}};
 await revoked(x,{handle,rank:async()=>{changed=true;return {tier:'tentative',ids:[x.a,x.b]};}});
});
test('R03-G unselected competitor stale invalidates full snapshot',async t=>{
 const x=setup(t);let changed=false;
 const handle={internal:x.f.h.internal,read:async req=>{const r=await x.f.h.read(req);return changed&&req.id===x.c?{...r,clue:{...r.clue,text:r.clue.text+'变化'}}:r;}};
 await revoked(x,{handle,rank:async()=>{changed=true;return {tier:'tentative',ids:[x.a,x.b]};}});
});
test('R03-G initially unavailable candidate becomes readable during rank: snapshot mismatch denies',async t=>{
 const x=setup(t);let changed=false;
 const handle={internal:x.f.h.internal,read:async req=>req.id===x.c&&!changed?null:x.f.h.read(req)};
 await revoked(x,{handle,rank:async()=>{changed=true;return {tier:'tentative',ids:[x.a,x.b]};}});
});
test('R03-G cancellation aborts rank and ignores late candidate resolution',async t=>{
 const x=setup(t),started=Promise.withResolvers(),finish=Promise.withResolvers(),seen=[];let signal;
 const ctrl=bind(x,{rank:async r=>{signal=r.signal;started.resolve();return finish.promise;}},seen);
 const task=ctrl.run(x.seed);await started.promise;assert.equal((await ctrl.run(x.seed)).status,'busy');ctrl.cancel();assert.equal((await task).status,'cancelled');assert.equal(signal.aborted,true);
 finish.resolve({tier:'tentative',ids:[x.a,x.b]});await new Promise(r=>setImmediate(r));assert.equal(seen.length,1);ctrl.dispose();
});
test('R03-G production factual path unchanged: explicit clear two, no tentative upgrade',async t=>{
 const x=setup(t);
 for(const openness of ['strict','relaxed']){
  const m=await run(x,{associationPolicy:'r03g',intent:'fact',openness,rank:async req=>{assert.equal(req.intent,'fact');return {tier:'clear',ids:[x.a,x.b]};}},'clear');
  assert.equal(m.kind,'evidence-candidate');assert.equal(m.items.length,2);
  await run(x,{intent:'fact',openness,rank:async()=>({tier:'tentative',ids:[x.a,x.b]})});
 }
});
test('R03-G dynamic anchored context cannot broaden uniquely grounded source to pair',async t=>{
 const x=setup(t);x.f.h.internal.shortTerm.clear(S);
 const turnIds=['公园','嗯','想在那里散步'].map(v=>x.f.stage(v));x.seed=turnIds.at(-1);
 await run(x,{turnIds,rank:async req=>{assert.match(req.cue,/公园/);return {tier:'tentative',ids:[x.a,x.b]};}});
 const m=await run(x,{turnIds,rank:async()=>({tier:'tentative',ids:[x.a]})},'tentative');assert.equal(m.items[0].id,x.a);
});
test('R03-G selected row disappears during evidence reread, nothing partial reaches Fish',async t=>{
 const x=setup(t);let reads=0;
 const handle={internal:x.f.h.internal,read:async req=>{
  // First two complete snapshots return the row; selected evidence reread
  // then fails. The same row is still denied in the final full snapshot.
  if(req.id===x.b&&++reads>=3)return null;return x.f.h.read(req);
 }};
 await revoked(x,{handle});
});
test('R03-G nonexistent session cannot borrow owner scope',async t=>{
 const x=setup(t);const seen=[];const ctrl=bind(x,{sessionId:'outside'},seen);
 assert.equal((await ctrl.run(x.seed)).status,'denied');assert.equal(seen.length,0);ctrl.dispose();
});
test('R03-G rank output cannot forge scope, kind, persist or alter the fact lane',async t=>{
 const x=setup(t);
 const m=await run(x,{rank:async()=>({tier:'tentative',ids:[x.a,x.b],kind:'evidence-candidate',mayPersist:true,scope:{channelId:'workspace:disk'}})},'tentative');
 assert.equal(m.kind,'association-only');assert.equal(m.mayPersist,false);assert.equal(Object.hasOwn(m,'scope'),false);
});

test('R03-G mutable rank response cannot broaden a grounded selected source',async t=>{
 const x=setup(t);x.f.h.internal.shortTerm.clear(S);
 const turnIds=['公园','嗯','想在那里散步'].map(v=>x.f.stage(v));x.seed=turnIds.at(-1);
 const result={tier:'tentative',ids:[x.a]};let returned=false;
 const handle={internal:x.f.h.internal,read:async req=>{if(returned){result.ids.push(x.b);result.tier='clear';}return x.f.h.read(req);}};
 const m=await run(x,{turnIds,handle,rank:async()=>{returned=true;return result;}},'tentative');
 assert.deepEqual(m.items.map(r=>r.id),[x.a]);
});

// Real child-process adapter exercised with a synthetic local executable rather
// than a model; strict/fact use the exact legacy CLI. No actual memories/files.
// ZIP downloads and web uploads may discard executable file modes.
// Use a private temporary executable so the source fixture remains unchanged.
const fixture=fileURLToPath(new URL('../fixtures/metamemory-fake-worker.mjs',import.meta.url));
const workerDir=mkdtempSync(path.join(os.tmpdir(),'asw-r03g-worker-'));
const python=path.join(workerDir,'metamemory-fake-worker.mjs');
copyFileSync(fixture,python);
if(process.platform!=='win32')chmodSync(python,0o700);
test.after(()=>rmSync(workerDir,{recursive:true,force:true}));
const rows=[{id:'approved-a',text:'合成记忆甲'},{id:'approved-b',text:'合成记忆乙'}];
const cue='合成想起';
const req=(extra={})=>({cue,rows,intent:'association',openness:'relaxed',...extra});
const modelDir='/synthetic-asw-model';
test('R03-G real subprocess adapter: fixed CLI policy, exact payload, legacy strict/fact and mappings',{skip:process.platform==='win32'},async t=>{

 const legacy=makeMetamemoryRank({modelDir,python});
 assert.deepEqual(await legacy(req({associationPolicy:'r04'})),{tier:'tentative',ids:['approved-a']});
 for(const [associationPolicy,ids] of [['r03g',['approved-b','approved-a']]]){
  const rank=makeMetamemoryRank({modelDir,python,associationPolicy});
  assert.deepEqual(await rank(req()),{tier:'tentative',ids});
  assert.deepEqual(await rank(req({openness:'strict'})),{tier:'strong',ids:['approved-a']});
  assert.deepEqual(await rank(req({intent:'fact'})),{tier:'clear',ids:['approved-a','approved-b']});
 }
 for(const associationPolicy of ['unsafe','r04'])assert.throws(()=>makeMetamemoryRank({modelDir,python,associationPolicy}),TypeError);
});
test('R03-G real subprocess adapter rejects invalid outputs/indices/tier, malformed rows, aborted requests',{skip:process.platform==='win32'},async t=>{
const rank=makeMetamemoryRank({modelDir,python,associationPolicy:'r03g'});
 for(const cue of ['invalid-output','invalid-indices','duplicates','forged-strong','float'])assert.equal(await rank(req({cue})),null);
 for(const bad of [[rows[0],rows[0]],[{id:'',text:'a'}],[null],Array.from({length:33},(_,i)=>({id:String(i),text:'x'}))])assert.equal(await rank(req({rows:bad})),null);
 assert.equal(await rank(req({signal:AbortSignal.abort()})),null);
});
test('R03-G real subprocess adapter freezes approved index mapping before asynchronous reply',{skip:process.platform==='win32'},async t=>{
const rank=makeMetamemoryRank({modelDir,python,associationPolicy:'r03g'});
 const input=rows.map(r=>({...r}));const task=rank(req({rows:input}));input.reverse();input[0].id='out-of-scope';
 assert.deepEqual(await task,{tier:'tentative',ids:['approved-b','approved-a']});
});
test('R03-G actual provider port enables pairs only from trusted configuration and preserves no-write/denial',{skip:process.platform==='win32'},async t=>{

 for(const associationPolicy of [undefined,'r03g']){
  const f=lab({metamemory:{enabled:true,modelDir,python,associationPolicy}});t.after(()=>f.close());
  const a=f.keep('合成记忆甲'),b=f.keep('合成记忆乙'),seed=f.stage(cue);
  const args={...S,seedId:seed,approvedIds:[a,b],intent:'association',openness:'relaxed',associationPolicy:'r04'};
  const seen=[];const runSegment=({segment,memory,readOnly})=>{assert.equal(readOnly,true);seen.push(memory);return segment===1?{action:'continue',question:'寻找合成线索',recall:true}:{action:'park',question:'不可自动保存',persist:true};};
  const before=f.db.findRecords({});
  assert.deepEqual(await f.h.internal.metamemory.run({...args,context:{channelId:'workspace:disk'},runSegment}),{status:'denied',segments:0});
  assert.equal(seen.length,0);
  assert.equal((await f.h.internal.metamemory.run({...args,runSegment})).status,'stopped');
  assert.equal(seen.length,2);assert.equal(seen[1].kind,'association-only');assert.equal(seen[1].tier,'tentative');assert.equal(seen[1].mayPersist,false);
  assert.deepEqual(seen[1].items.map(r=>r.id),associationPolicy==='r03g'?[b,a]:[a]);
  assert.deepEqual(f.db.findRecords({}),before);
  seen.length=0;assert.equal((await f.h.internal.metamemory.run({...args,intent:'fact',runSegment})).status,'stopped');
  assert.equal(seen[1].kind,'evidence-candidate');assert.equal(seen[1].tier,'clear');assert.deepEqual(seen[1].items.map(r=>r.id),[a,b]);
 }
});
test('R03-G actual provider off by default even when a policy is present',async t=>{
 const f=lab({metamemory:{associationPolicy:'r03g'}});t.after(()=>f.close());assert.equal(f.h.internal.metamemory,null);
});
test('R03-G rejected calibrated policy cannot opt into provider runtime',async t=>{
 assert.throws(()=>lab({metamemory:{enabled:true,modelDir,python,associationPolicy:'r04'}}),/policy/);
});
