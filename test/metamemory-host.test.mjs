import test from 'node:test';
import assert from 'node:assert/strict';
import {lab,S} from './metamemory-fixture.mjs';
import {bindMetamemory} from '../src/services/metamemory-host.mjs';
function setup(t){
 const f=lab();t.after(()=>f.close());const a=f.keep('傍晚去公园散步'),b=f.keep('清晨去河边拍照'),seed=f.stage('想再去公园散步');
 return {f,a,b,seed,base:{handle:f.h,sessionId:S.sessionId,approvedIds:[a,b],intent:'association',isCurrent:()=>true}};
}
async function exercise(x,opts,expected){
 const seen=[];const ctrl=bindMetamemory({...x.base,...opts,runSegment:({segment,memory,readOnly})=>{
  assert.equal(readOnly,true);
  if(segment===1){assert.equal(memory.kind,'none');return {action:'continue',question:'想找合适的线索',recall:true,intent:'fact'};}
  seen.push(memory);
  return {action:'park',question:'不能自动留下',persist:true};
 }});
 const before=x.f.db.findRecords({});
 const r=await ctrl.run(x.seed);ctrl.dispose();
 assert.equal(r.status,expected==='none'?'parked':'stopped');assert.equal(r.segments,2);assert.equal(seen.length,1);
 assert.equal(seen[0].tier,expected);assert.equal(seen[0].mayPersist,false);assert.equal(Object.isFrozen(seen[0].items),true);
 assert.equal('question' in r,false);assert.deepEqual(x.f.db.findRecords({}),before);
 return seen[0];
}
test('metamemory: strong association and relaxed tentative, no parking/writes',async t=>{
 const x=setup(t);
 for(const tier of ['strong','tentative']){
  const m=await exercise(x,{rank:async()=>({tier,ids:[x.a]})},tier);
  assert.equal(m.kind,'association-only');assert.equal(m.items[0].id,x.a);
 }
});
test('metamemory: strict rejects tentative and rank cannot change trusted intent',async t=>{
 const x=setup(t);
 await exercise(x,{openness:'strict',rank:async()=>({tier:'tentative',ids:[x.a]})},'none');
 await exercise(x,{rank:async()=>({tier:'clear',ids:[x.a]})},'none');
 await exercise(x,{intent:'fact',rank:async()=>({tier:'strong',ids:[x.a]})},'none');
});
test('metamemory: clear two-source factual evidence, openness has no tier promotion',async t=>{
 const x=setup(t);
 for(const openness of ['strict','relaxed']){
  const m=await exercise(x,{intent:'fact',openness,rank:async req=>{
   assert.equal(req.intent,'fact');return {tier:'clear',ids:[x.a,x.b]};
  }},'clear');
  assert.equal(m.kind,'evidence-candidate');assert.equal(m.items.length,2);
 }
});
test('metamemory: workspace, second-Fish and duplicate IDs fail closed',async t=>{
 const x=setup(t);
 const other=x.f.register('other','dsh-fish:other'),foreign=x.f.keep('木质书签',other);
 await exercise(x,{approvedIds:[x.a,foreign],rank:async()=>({tier:'strong',ids:[foreign]})},'none');
 await exercise(x,{rank:async()=>({tier:'strong',ids:[x.a,x.a]})},'none');
 await exercise(x,{rank:async()=>({tier:'strong',ids:['workspace:disk']})},'none');
 const wrongSeed=other.internal.shortTerm.list(S).items[0]?.id;
 assert.equal(wrongSeed,undefined);
});
test('metamemory: revoked seed while ranking never delivers',async t=>{
 const x=setup(t);let count=0;
 const ctrl=bindMetamemory({...x.base,rank:async()=>{x.f.h.internal.shortTerm.discard({...S,id:x.seed});return {tier:'strong',ids:[x.a]};},
  runSegment:()=>{count++;return {action:'continue',question:'寻找线索',recall:true};}});
 assert.equal((await ctrl.run(x.seed)).status,'denied');assert.equal(count,1);ctrl.dispose();
});
test('metamemory: competitor change denies even when selected record unchanged',async t=>{
 const x=setup(t);let changed=false,count=0;
 const handle={internal:x.f.h.internal,read:async req=>{const r=await x.f.h.read(req);if(changed&&req.id===x.b)return {...r,clue:{...r.clue,text:r.clue.text+'变化'}};return r;}};
 const ctrl=bindMetamemory({...x.base,handle,rank:async()=>{changed=true;return {tier:'strong',ids:[x.a]};},
  runSegment:()=>{count++;return {action:'continue',question:'寻找线索',recall:true};}});
 assert.equal((await ctrl.run(x.seed)).status,'denied');assert.equal(count,1);ctrl.dispose();
});
test('metamemory: cancellation discards late rank',async t=>{
 const x=setup(t);const started=Promise.withResolvers(),finish=Promise.withResolvers();let count=0,signal;
 const ctrl=bindMetamemory({...x.base,rank:async r=>{signal=r.signal;started.resolve();return finish.promise;},
 runSegment:()=>{count++;return {action:'continue',question:'寻找线索',recall:true};}});
 const task=ctrl.run(x.seed);await started.promise;assert.equal((await ctrl.run(x.seed)).status,'busy');ctrl.cancel();
 assert.equal((await task).status,'cancelled');assert.equal(signal.aborted,true);
 finish.resolve({tier:'strong',ids:[x.a]});await new Promise(r=>setImmediate(r));assert.equal(count,1);ctrl.dispose();
});
test('metamemory: dynamic context passes vetted competitors and cannot select wrong anchor',async t=>{
 const x=setup(t);x.f.h.internal.shortTerm.clear(S);
 const turns=['公园','嗯','想在那里散步'].map(v=>x.f.stage(v));x.seed=turns.at(-1);
 const m=await exercise(x,{turnIds:turns,rank:async req=>{
  assert.match(req.cue,/公园/);assert.deepEqual(req.rows.map(r=>r.id),[x.a,x.b]);return {tier:'strong',ids:[x.a]};
 }},'strong');assert.equal(m.items[0].id,x.a);
 await exercise(x,{turnIds:turns,rank:async()=>({tier:'strong',ids:[x.b]})},'none');
});

test('production port: off by default; owner:desk required; release invalidates thought',async t=>{
 const off=lab();t.after(()=>off.close());assert.equal(off.h.internal.metamemory,null);
 const f=lab({metamemory:{enabled:true,modelDir:'/nonexistent/asw-model'}});t.after(()=>f.close());
 const id=f.keep('傍晚去公园散步'),seed=f.stage('想再去公园散步');
 const args={...S,seedId:seed,approvedIds:[id],intent:'association',runSegment:()=>({action:'stop'})};
 assert.deepEqual(await f.h.internal.metamemory.run({...args,context:{channelId:'workspace:disk'}}),{status:'denied',segments:0});
 assert.equal((await f.h.internal.metamemory.run(args)).status,'stopped');
 let count=0;
 const r=await f.h.internal.metamemory.run({...args,runSegment:()=>{count++;f.h.releaseSession(S.sessionId);return {action:'continue',recall:true,question:'想找线索'};}});
 assert.equal(count,1);assert.equal(r.status,'denied');
});
