// Real local worker + actual Fish fixture + real slow-think controller.
// These are fixed known synthetic smoke cases, not independent accuracy tests.
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import {lab,S} from '../test/metamemory-fixture.mjs';
const modelDir=resolve(process.argv[2]);
const floral=['她将一束紫色薰衣草晾在阳光照不到的地方。','她用纱布包住干花做了一个香袋。','她把一把长柄剪刀放到木架顶层。','她给窗帘系了一条浅灰丝带。'];
const harbor=['她在码头拍到一只停在麻绳上的海鸥。','她把蓝色帆布帽放在门边的挂钩上。','她记录了汽笛声在雾中渐渐远去。','她用木质杯垫托着一杯热茶。'];
const fact=['白釉茶壶标价128元。','白釉茶壶交付日期4月18日。','深蓝茶杯标价42元。','玻璃水壶容量850毫升。'];
const cases=[
 {id:'strong',docs:harbor,cue:'偶然想起绳索上停着的那只白色海鸟',intent:'association',openness:'relaxed',tier:'strong',expected:[0]},
 {id:'tentative-strict',docs:floral,cue:'刚才联想到阴处倒挂的紫色香草',intent:'association',openness:'strict',tier:'none',expected:[]},
 {id:'tentative-relaxed',docs:floral,cue:'刚才联想到阴处倒挂的紫色香草',intent:'association',openness:'relaxed',tier:'tentative',expected:[0]},
 {id:'unrelated',docs:floral,cue:'想到齿轮传动的结构',intent:'association',openness:'relaxed',tier:'none',expected:[]},
 {id:'fact-strict',docs:fact,cue:'白釉茶壶多少钱？白釉茶壶交付日期是哪天？',intent:'fact',openness:'strict',tier:'clear',expected:[0,1]},
 {id:'fact-relaxed',docs:fact,cue:'白釉茶壶多少钱？白釉茶壶交付日期是哪天？',intent:'fact',openness:'relaxed',tier:'clear',expected:[0,1]},
 {id:'fact-conflict',docs:[...fact,'白釉茶壶标价140元。'],cue:'白釉茶壶多少钱？白釉茶壶交付日期是哪天？',intent:'fact',openness:'relaxed',tier:'none',expected:[]}
];
for(const c of cases){
 const f=lab({metamemory:{enabled:true,modelDir}});const started=performance.now();
 try{
   const ids=c.docs.map(x=>f.keep(x)),seed=f.stage(c.cue),before=f.db.findRecords({});let actual=null;
   const r=await f.h.internal.metamemory.run({...S,seedId:seed,approvedIds:ids,intent:c.intent,openness:c.openness,
    runSegment:({segment,memory})=>{if(segment===1)return {action:'continue',question:'这段话有值得联想的地方吗？',recall:true};
      actual={tier:memory.tier,kind:memory.kind,indices:memory.items.map(r=>ids.indexOf(r.id)),mayPersist:memory.mayPersist};return {action:'stop'};}});

   const match=r.status==='stopped'&&actual?.tier===c.tier&&JSON.stringify(actual.indices)===JSON.stringify(c.expected)&&actual.mayPersist===false;
   assert.deepEqual(f.db.findRecords({}),before);
   console.log(JSON.stringify({id:c.id,actual,expected:{tier:c.tier,indices:c.expected},status:r.status,segments:r.segments,match,seconds:(performance.now()-started)/1000}));
   if(!match)process.exitCode=1;
 }finally{await f.close();}
}
