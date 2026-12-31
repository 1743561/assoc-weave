// Isolated A/B cue evaluation. No external model, files with real memory,
// user study, or network. All inputs are hand-written synthetic fixtures.
import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import {createAssociativeMemoryProvider} from '../src/provider/associative-memory-provider.mjs';
import {CAPABILITIES_SNAPSHOT} from '../src/contract/contract-shape.mjs';

const S={sessionId:'cue-lab',context:{channelId:'owner:desk'}}, now=()=> '2030-01-01T00:00:00.000Z';
const groups={
 previous:[
  ['单车','自行车'],['马铃薯','土豆'],['番茄','西红柿'],['计算机','电脑'],['出租车','计程车'],
  ['冷藏柜','冰箱'],['凤梨','菠萝'],['移动电话','手机'],['垃圾桶','废物箱'],['录像机','摄录设备'],
 ],
 covered:[
  ['公共汽车','公交车'],['地下铁路','地铁'],['手提电脑','laptop'],['咖啡店','咖啡馆'],['影院','影城'], // 影院 is a deliberately unlisted alias
  ['星期一','周一'],['海豚','dolphin'],['照片','相片'],['冰激凌','冰淇淋'],['火车站','train station'],
 ],
 uncovered:[
  ['裁缝','缝纫师'],['眼镜','视力矫正镜片'],['乒乓球','桌球'],['自行烹饪','亲手做饭'],['困倦','想睡觉'],
  ['打盹','小憩'],['照料植物','养花'],['乘飞机','航空出行'],['练字','书法训练'],['手提袋','提包'],
 ],
 negative:[
  ['单车','摩托车'],['番茄','茄子'],['笔记本电脑','台式机'],['火车站','飞机场'],['出租车','taxidermy'],
  ['图书馆','软件库'],['钥匙','键盘'],['电脑','library'],['海豚','鲸鱼'],['冰箱','烤箱'],
 ],
};
function descriptor(i){return {id:'dsh-fish:cue-lab',ownerId:'synthetic-cue-owner-'+i,label:'Synthetic only',protocol:'dsh.memory-integration',versionRange:1,version:'1.3.5',requires:[...CAPABILITIES_SNAPSHOT],isEnabled:()=>true,isPaused:()=>false,setEnabled:async()=>{},ownsSession:id=>id===S.sessionId,sessions:()=>[{id:S.sessionId,context:S.context}],sessionContext:()=>S.context,requestConnection:()=>({ok:true}),transferStatus:()=>null,beforeMemoryStep:()=>{},contextForStep:()=>S.context,sanitizeMemory:s=>s,acceptHuman:m=>m?.role==='user'};}
const ok=x=>{assert.equal(x.ok,true,JSON.stringify(x));return x;};
const has=(r,id)=>r.hits.some(x=>x.id===id||x.record?.id===id);
const results=[];
for(const enabled of [false,true]){
 let i=0;
 const p=createAssociativeMemoryProvider({databasePath:':memory:',now,subjectiveEncoding:true,semanticRecall:enabled});
 try{
  for(const [group,pairs] of Object.entries(groups)){
   for(const [term,cue] of pairs){
    const h=p.registerConsumer(descriptor(i++));ok(h.bindSession(S.sessionId,S.context));
    // Each record is actually created via the subjective appraisal gate, not
    // project/ingest; the old and new rankers receive identical chosen facts.
    const q=ok(h.write({...S,action:'open_question',request:{opKey:'open',herWords:'我自己的兴趣',whyInteresting:'想进一步了解',whyNow:'这一轮想起',gap:{known:[],missing:'细节',guesses:[]}}}));
    const a=ok(h.write({...S,action:'appraise_and_commit',request:{opKey:'choose',questionId:q.questionId,herWords:'我开始留意'+term,curious:true,decision:'commit',candidate:{kind:'episodic',gist:'我开始留意'+term}}}));
    await h.internal.index.whenIdle();
    const direct=ok(await h.recall({...S,query:term,topK:5,strongCue:true}));
    const matched=ok(await h.recall({...S,query:cue,topK:5,strongCue:true}));
    results.push({enabled,group,term,cue,direct:has(direct,a.recordId),cueHit:has(matched,a.recordId)});
   }
  }
 } finally {p.close();}
}
const summary=[];
for(const enabled of [false,true])for(const group of Object.keys(groups)){
 const subset=results.filter(x=>x.enabled===enabled&&x.group===group);
 summary.push({enabled,group,examples:subset.length,direct:subset.filter(x=>x.direct).length,cueHit:subset.filter(x=>x.cueHit).length});
}
const output={synthetic:true,method:'All records explicitly chosen; covered groups may have been authored from known examples; this is not a general embedding benchmark.',summary,results};
if(process.env.P0_LAB_DIR)writeFileSync(path.join(path.resolve(process.env.P0_LAB_DIR),'cue-eval-results.json'),JSON.stringify(output,null,2));
console.log(JSON.stringify(summary,null,2));
