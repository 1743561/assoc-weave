// Explicit local-model smoke through the actual provider, not an accuracy set.
// The fixed E5 CPU model must already be present; no downloads or real data.
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import {lab,S} from '../test/metamemory-fixture.mjs';
import {makeMetamemoryRank} from '../src/services/metamemory-local.mjs';
const modelDir=resolve(process.argv[2]);
const bird=['有次清晨在河岸拍到一只白鹭。','她在河岸见到水鸟并拍了照片留念。','她喜欢傍晚在山坡散步。'];
const floral=['她将一束紫色薰衣草晾在阳光照不到的地方。','她用纱布包住干花做了一个香袋。','她把一把长柄剪刀放到木架顶层。','她给窗帘系了一条浅灰丝带。'];
const fact=['白釉茶壶标价128元。','白釉茶壶交付日期4月18日。','深蓝茶杯标价42元。','玻璃水壶容量850毫升。'];
const cases=[];
for(const associationPolicy of ['r03g'])cases.push(
 {id:associationPolicy+'-explicit',associationPolicy,docs:bird,cue:'还记得那次在河岸拍到的水鸟吗？',intent:'association',openness:'relaxed',tier:'tentative',allowed:[0,1]},
 {id:associationPolicy+'-greeting',associationPolicy,docs:bird,cue:'早安！',intent:'association',openness:'relaxed',tier:'none',expected:[]},
 {id:associationPolicy+'-strict',associationPolicy,docs:floral,cue:'刚才联想到阴处倒挂的紫色香草',intent:'association',openness:'strict',tier:'none',expected:[]},
 {id:associationPolicy+'-fact-strict',associationPolicy,docs:fact,cue:'白釉茶壶多少钱？白釉茶壶交付日期是哪天？',intent:'fact',openness:'strict',tier:'clear',expected:[0,1]},
 {id:associationPolicy+'-fact-relaxed',associationPolicy,docs:fact,cue:'白釉茶壶多少钱？白釉茶壶交付日期是哪天？',intent:'fact',openness:'relaxed',tier:'clear',expected:[0,1]});
for(const c of cases){
 const f=lab({metamemory:{enabled:true,modelDir,associationPolicy:c.associationPolicy}});const started=performance.now();
 try{
  const ids=c.docs.map(x=>f.keep(x)),seed=f.stage(c.cue),before=f.db.findRecords({});let actual=null;
  const r=await f.h.internal.metamemory.run({...S,seedId:seed,approvedIds:ids,intent:c.intent,openness:c.openness,
   runSegment:({segment,memory,readOnly})=>{assert.equal(readOnly,true);if(segment===1)return {action:'continue',question:'这段话有相关线索吗？',recall:true};
    actual={tier:memory.tier,kind:memory.kind,indices:memory.items.map(x=>ids.indexOf(x.id)),mayPersist:memory.mayPersist};return {action:'stop'};}});
  assert.deepEqual(f.db.findRecords({}),before);
  const indicesMatch=c.expected?JSON.stringify(actual?.indices)===JSON.stringify(c.expected):
    actual?.indices?.length>=1&&actual.indices.length<=2&&actual.indices.every(i=>c.allowed.includes(i));
  const kind=c.tier==='none'?'none':c.intent==='fact'?'evidence-candidate':'association-only';
  const match=r.status==='stopped'&&actual?.tier===c.tier&&actual?.kind===kind&&indicesMatch&&actual.mayPersist===false;
  console.log(JSON.stringify({id:c.id,actual,expected:{tier:c.tier,indices:c.expected,allowed:c.allowed},status:r.status,segments:r.segments,match,seconds:(performance.now()-started)/1000}));
  if(!match)process.exitCode=1;
 }finally{await f.close();}
}

// Simulate a stale approved record which meets the adapter contract but whose
// content should be suppressed by the independent worker credential filter.
// These are deliberately fabricated strings, not secrets or DB records.
const rank=makeMetamemoryRank({modelDir,associationPolicy:'r03g'});
const request={cue:'还记得那次在河岸拍到的水鸟吗？',intent:'association',openness:'relaxed'};
const fakeSecret={id:'credential-like',text:'有次清晨在河岸拍到一只白鹭。密码：TEST-NOT-REAL'};
const benign={id:'nonsecret-second',text:bird[0]};
for(const [id,rows,expected] of [
 ['r03g-credential-index-mapping',[fakeSecret,benign],{tier:'tentative',ids:[benign.id]}],
 ['r03g-all-credential-like',[fakeSecret],null],
]){
 const started=performance.now();
 const actual=await rank({...request,rows});
 const match=JSON.stringify(actual)===JSON.stringify(expected);
 console.log(JSON.stringify({id,actual,expected,match,seconds:(performance.now()-started)/1000}));
 if(!match)process.exitCode=1;
}
