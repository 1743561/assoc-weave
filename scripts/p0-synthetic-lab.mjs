import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createAssociativeMemoryProvider } from '../src/provider/associative-memory-provider.mjs';
import { CAPABILITIES_SNAPSHOT } from '../src/contract/contract-shape.mjs';
import { sampleSelfRecallTouches } from '../src/services/self-recall-sampling.mjs';

// Requires an explicit scratch output folder; all databases generated here are synthetic.
const here=process.env.P0_LAB_DIR && path.resolve(process.env.P0_LAB_DIR);
if(!here) throw new Error('P0_LAB_DIR must be a dedicated scratch directory');
const dir=mkdtempSync(path.join(here,'lab-'));
const legacy=process.argv.includes('--legacy');
const S={sessionId:'synthetic-fish-session',context:{channelId:'owner:desk'}};
const when=d=>new Date(Date.UTC(2030,0,1)+d*86400000).toISOString();
const clock={now:when(0)};
const p=createAssociativeMemoryProvider({databasePath:path.join(dir,'memory.sqlite'),now:()=>clock.now,transferBackupDirectory:path.join(dir,'backups'),subjectiveEncoding:!legacy,semanticRecall:!legacy});
const results={synthetic:true,source:legacy?'legacy flags disabled':'P0 experiment both flags enabled',dir,days:90,fishIds:5,namespaces:10,owners:10,turns:0,assistantMessages:0,persisted:0,routineRecordIds:0,replayed:0,checks:{},populations:{},metrics:[],lifecycle:[],failures:[]};
function check(key, condition, detail) {const c=results.checks[key]??={pass:0,fail:0};c[condition?'pass':'fail']++;if(!condition&&results.failures.length<30)results.failures.push({key,detail});}
function okay(x){assert.equal(x.ok,true,JSON.stringify(x));return x;}
function desc(i){return {id:'dsh-fish:synthetic-'+Math.floor(i/2),ownerId:'virtual-owner-'+i,label:'Synthetic Fish',protocol:'dsh.memory-integration',versionRange:1,version:'1.3.5',requires:[...CAPABILITIES_SNAPSHOT],isEnabled:()=>true,isPaused:()=>false,setEnabled:async()=>{},ownsSession:id=>id===S.sessionId,sessions:()=>[{id:S.sessionId,context:S.context}],sessionContext:id=>({channelId:id===S.sessionId?'owner:desk':'workspace:disk'}),requestConnection:()=>({ok:true}),transferStatus:()=>null,beforeMemoryStep:()=>{},contextForStep:()=>S.context,sanitizeMemory:s=>s,acceptHuman:msg=>msg?.role==='user'&&msg.source?.kind==='user'};}
const hs=Array.from({length:10},(_,i)=>{const h=p.registerConsumer(desc(i));okay(h.bindSession(S.sessionId,S.context));return h;});
const cues=['珊瑚图册','雪松年轮','青铜纹饰','海豚声波','月石光泽','竹林风声','琥珀昆虫','极光轨迹','山雀巢址','鲸骨结构'];
const seeds=[];
function seed(h,key,gist,curious=true){
 const q=okay(h.write({...S,action:'open_question',request:{opKey:'q-'+key,herWords:'我想弄清楚'+gist,whyInteresting:'探索新的知识',gap:{known:[],missing:'机制是什么',guesses:[]},whyNow:'本轮自主提问'}}));
 const a=h.write({...S,action:'appraise_and_commit',request:{opKey:'a-'+key,questionId:q.questionId,herWords:'我了解到了'+gist,curious,decision:'commit',candidate:{kind:'semantic',gist}}});
 return a;
}
function hit(r,id){return (r?.hits??[]).some(x=>x.recordId===id||x.id===id||x.ref?.id===id||x.record?.id===id);}
async function read(h,id){return (await h.read({...S,id}))?.record;}
async function project(h,query,mode,turnId){return okay(await h.internal.projectForStep({...S,query,mode,turnId,projection:{turnId,sections:[],context:[]}}));}
const start=performance.now();
try{
 for(let i=0;i<hs.length;i++){
  const h=hs[i]; const a=okay(seed(h,'primary-'+i,cues[i]+'存在不同的细节，值得继续研究')); assert.ok(a.recordId);seeds.push(a.recordId);
  const rejected=seed(h,'reject-'+i,'例行信息不值得记忆',false);
  check('explicit_noncurious_not_committed',!rejected.recordId,{id:i,result:rejected});
  const proof=okay(seed(h,'semantic-'+i,'钟爱单车'));
  const direct=await h.recall({...S,query:'单车',mode:'mixed',topK:5,strongCue:true});
  const paraphrase=await h.recall({...S,query:'喜欢自行车运动',mode:'mixed',topK:5,strongCue:true});
  check('literal_cue',hit(direct,proof.recordId),{i,hits:direct.hits?.length});
  check('paraphrase_without_overlap',hit(paraphrase,proof.recordId),{i,hits:paraphrase.hits?.length});
 }
 // Same id and same session across namespaces, not just different tokens.
 for(let i=0;i<hs.length;i++){
  const foreign=seeds[(i+1)%hs.length];check('namespace_read_denied',(await hs[i].read({...S,id:foreign}))===null,i);
  check('namespace_query_no_leak',!hit(await hs[i].recall({...S,query:cues[(i+1)%hs.length],strongCue:true}),foreign),i);
  let denied=false;try{hs[i].ingest({sessionId:'external-workspace',context:{channelId:'workspace:disk',cwd:'/workspace/drive'},messages:[{id:'outside',role:'user',text:'外部盘文件绝不能入库'}]});}catch{denied=true;}
  check('external_workspace_denied',denied,i);
  const legit=hs[i].project({...S,context:{...S.context,mode:'work',cwd:'/fish/own/work'},eventId:'own-work',kind:'told',text:'鱼插件内部工作经历'});
  check('fish_owned_work_allowed',legit.ok&&legit.stored&&(legacy?!!legit.recordId:legit.recordId===null),i);
 }
 for(let day=0;day<90;day++){
  clock.now=when(day);
  for(let i=0;i<hs.length;i++){
   const h=hs[i], n=day<30?34:33;
   if([14,28,56,89].includes(day)){
    const before=await read(h,seeds[i]);
    const decay=okay(h.internal.maintenance.runDecay({...S,now:clock.now}));
    const after=await read(h,seeds[i]);
    results.lifecycle.push({day,i,before:before?.curiosityState,after:after?.curiosityState,retrievalStrength:after?.retrievalStrength,confidence:after?.confidence});
    if(day===14)check('cooling_day14',after?.curiosityState==='cooling',{i,after:after?.curiosityState});
    if(day===28)check('dormant_day28',after?.curiosityState==='dormant',{i,after:after?.curiosityState});
   }
   const messages=[];
   for(let j=0;j<n;j++){
    const id='turn-'+day+'-'+j;
    const phrases=['今天例行问候','我准备开始日常练习','这轮处理普通事项','刚刚进行常规整理','目前一切照常','先完成例行步骤'];
    messages.push({id,role:'user',source:{kind:'user'},text:phrases[(day+j+i)%phrases.length]+'，模拟编号 '+day+'-'+j+'-'+i},
    {id:'reply-'+id,role:'assistant',text:'好的，继续今天的练习。'});
   }
   const a=okay(h.ingest({...S,messages}));
   results.turns+=n;results.assistantMessages+=n;results.persisted+=a.persistedCount;
   results.routineRecordIds+=a.events.filter(e=>e.recordId).length;
   check('routine_turns_selective_encoding',a.events.filter(e=>e.recordId).length===0,{day,i,created:a.events.filter(e=>e.recordId).length});
   if(day%15===0){const r=okay(h.ingest({...S,messages}));results.replayed+=r.replayedCount;check('idempotent_event',r.persistedCount===0&&r.replayedCount===n,{day,i,persisted:r.persistedCount,replayed:r.replayedCount});}
   if([0,14,28,56,89].includes(day)){
    const states=[];
    for(const mode of ['task','companion','mixed']){
     const r=await h.recall({...S,query:cues[i],mode,topK:5,strongCue:true});
     states.push(hit(r,seeds[i]));
     await project(h,cues[i],mode,'mode-'+day+'-'+i+'-'+mode);
    }
    check('cross_mode_strong_cue',states.every(Boolean),{day,i,states});
   }
   if(day===28){
    const shown=await project(h,cues[i],'companion','shown-'+i);
    const b=h.internal.curiosity_touch({...S,recordId:seeds[i],via:'self_recall',success:true,sourceRef:'turn:shown-'+i,attemptId:'blocked-'+i});
    check('injected_recall_blocked',shown.shownRecordIds.includes(seeds[i])&&b.ok&&!b.applied&&b.code==='INJECTED_THIS_TURN',{i,shown:shown.shownRecordIds,code:b.code});
   }
   if(day>=29 && (day-29)%6===0){
    const turn='unshown-'+day+'-'+i;const q=await project(h,'zzzz-nonmatching-cue','mixed',turn);
    const a={...S,recordId:seeds[i],via:'self_recall',success:true,sourceRef:'turn:'+turn,attemptId:'success-'+day+'-'+i};
    const touch=h.internal.curiosity_touch(a);
    check('self_report_only',!q.shownRecordIds.includes(seeds[i])&&touch.ok&&touch.applied&&touch.attestation==='self_report',{i,day,touch});
    const replay=h.internal.curiosity_touch(a);check('touch_idempotent',replay.ok&&replay.replayed&&replay.touchCount===touch.touchCount,{i,day,replay});
   }

  }
  if(day%10===0||day===89)console.log('day',day,'turns',results.turns,'routine-records',results.routineRecordIds,'seconds',Math.round((performance.now()-start)/1000));
 }
 for(let i=0;i<hs.length;i++){
  const h=hs[i];await h.internal.index.whenIdle();
  const m=h.internal.metrics(S), summary=m.summary;
  results.metrics.push({i,counts:m.counts,modeRoutes:summary.modeRoutes,autonomy:summary.dependencyAutonomy,touch:summary.touch,decay:summary.decay});
  check('metric_routes_all_modes',['task','companion','mixed'].every(k=>summary.modeRoutes[k]>0),i);
  check('metric_touch',summary.touch.byAttestation.self_report>0,i);
 }
} finally {
 p.close();
 const files=[path.join(dir,'memory.sqlite'),...readdirSync(path.join(dir,'memory.sqlite.namespaces')).filter(x=>x.endsWith('.sqlite')).map(x=>path.join(dir,'memory.sqlite.namespaces',x))];
 const touches=[];
 for(const f of files){
  const db=new DatabaseSync(f,{readOnly:true});
  const pop=db.prepare('select count(*) as records, sum(case when from_question_id is null and entry=\'curiosity\' then 1 else 0 end) as noQuestionCuriosity from am_record').get();
  const appraisals=db.prepare('select count(*) as n from am_appraisal').get().n;
  results.populations[path.basename(f)]={...pop,appraisals};
  touches.push(...db.prepare('select id,record_id as recordId,via,success,attestation,at,op_key as opKey,source_ref as sourceRef from am_touch').all().map(t=>({...t,success:t.success===1})));
  db.close();
 }
 const five=sampleSelfRecallTouches(touches,{rate:.05,seed:'synthetic-lab-v1'}), ten=sampleSelfRecallTouches(touches,{rate:.10,seed:'synthetic-lab-v1'});
 results.sampling={eligible:five.eligible,five:five.sampled,ten:ten.sampled,allPending:[...five.samples,...ten.samples].every(x=>x.sampleConfirmed===null),deterministic:JSON.stringify(five)===JSON.stringify(sampleSelfRecallTouches(touches,{rate:.05,seed:'synthetic-lab-v1'}))};
 results.elapsedSeconds=(performance.now()-start)/1000;
 writeFileSync(path.join(here,legacy?'legacy-results.json':'experiment-results.json'),JSON.stringify(results,null,2));
 console.log(JSON.stringify({turns:results.turns,checks:results.checks,sampling:results.sampling,elapsedSeconds:results.elapsedSeconds},null,2));
 if(!legacy && Object.values(results.checks).some(x=>x.fail>0)) process.exitCode=1;
}
