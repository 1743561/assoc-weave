// 90 synthetic virtual days, 30,000 routine events. The only chooser is
// the fixture's simulated Fish model; the provider does not implement this
// probability rule. Same candidates and random draws for counterfactual
// profiles. Neither X-08 nor real user data are involved.
import assert from 'node:assert/strict';
import {mkdtempSync,readdirSync,writeFileSync} from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {createAssociativeMemoryProvider} from '../src/provider/associative-memory-provider.mjs';
import {CAPABILITIES_SNAPSHOT} from '../src/contract/contract-shape.mjs';

const root=process.env.PHASE3_LAB_DIR&&path.resolve(process.env.PHASE3_LAB_DIR);
if(!root)throw Error('PHASE3_LAB_DIR must be a dedicated scratch directory');
const folder=mkdtempSync(path.join(root,'phase3-'));
const file=path.join(folder,'lab.sqlite');
const S={sessionId:'synthetic-desk',context:{channelId:'owner:desk'}};
const topics=['exploration','structure','connection','creation'];
const cues=['观察珊瑚化石','核对计划清单','一起分享礼物','创作绘画色彩'];
const labels=['探索型','条理型','交往型','创作型','中性'];
const clock={now:''}, iso=(day,hour)=>new Date(Date.UTC(2030,0,1)+day*86400000+hour*3600000).toISOString();
clock.now=iso(0,0);
function identity(i){return {id:'dsh-fish:synthetic-phase3-'+Math.floor(i/2),ownerId:'virtual-owner-'+i};}
function desc(i){return {...identity(i),label:'Synthetic Fish',protocol:'dsh.memory-integration',versionRange:1,version:'1.3.5',requires:[...CAPABILITIES_SNAPSHOT],isEnabled:()=>true,isPaused:()=>false,setEnabled:async()=>{},ownsSession:s=>s===S.sessionId,sessions:()=>[{id:S.sessionId,context:S.context}],sessionContext:s=>({channelId:s===S.sessionId?'owner:desk':'workspace:disk'}),requestConnection:()=>({ok:true}),transferStatus:()=>null,beforeMemoryStep:()=>{},contextForStep:()=>S.context,sanitizeMemory:s=>s,acceptHuman:m=>m?.role==='user'};}
const profiles=Array.from({length:10},(_,i)=>({...identity(i),label:labels[Math.floor(i/2)],traits:Object.fromEntries(topics.map((k,j)=>[k,Math.floor(i/2)===4?.5:Math.floor(i/2)===j?.9:.15]))}));
const p=createAssociativeMemoryProvider({databasePath:file,now:()=>clock.now,subjectiveEncoding:true,semanticRecall:true,shortTermMemory:true,personalityProfiles:profiles});
const ok=x=>{assert.equal(x.ok,true,JSON.stringify(x));return x;};
const hs=profiles.map((_,i)=>{const h=p.registerConsumer(desc(i));ok(h.bindSession(S.sessionId,S.context));return h;});
const data={synthetic:true,namespaceCount:10,days:90,turns:0,buffered:0,autoRecords:0,checks:{},choices:[],counts:[],fixturePolicy:'0.15 + 0.7 * configured attention; same uniform draw per virtual day/topic; not provider behavior'};
const out=Array.from({length:5},(_,i)=>({profile:labels[i],attempts:Object.fromEntries(topics.map(t=>[t,0])),selected:Object.fromEntries(topics.map(t=>[t,0]))}));
function check(k,good){const c=data.checks[k]??={pass:0,fail:0};c[good?'pass':'fail']++;}
function draw(d,t){return createHash('sha256').update('phase3-synthetic-choice:'+d+':'+t).digest().readUInt32BE(0)/2**32;}
const start=performance.now();
try{
 for(let day=0;day<90;day++){
  clock.now=iso(day,0);
  // Advance beyond last day's exact TTL; no candidates should be re-exposed.
  for(const h of hs)check('expired_previous_day',ok(h.internal.shortTerm.list(S)).total===0);
  const count=day<30?34:33;
  for(let i=0;i<hs.length;i++){
   const h=hs[i],messages=Array.from({length:count},(_,j)=>({id:'day-'+day+'-turn-'+j,role:'user',text:j<4?'P3_FOCUS '+topics[j]+' '+cues[j]+' 合成编号 '+day:'普通日常合成事项 '+day+'-'+j}));
   const a=ok(h.ingest({...S,messages}));data.turns+=count;data.buffered+=a.events.filter(x=>x.buffered).length;data.autoRecords+=a.events.filter(x=>x.recordId).length;
   check('all_receipts',a.persistedCount===count&&a.events.every(x=>x.recordId===null&&x.buffered===true));
  }
  // Voluntary delayed review 4 hours later.
  clock.now=iso(day,4);
  for(let i=0;i<hs.length;i++){
   const h=hs[i],pi=Math.floor(i/2),view=ok(h.internal.shortTerm.list({...S,query:'P3_FOCUS',limit:8}));
   check('delayed_review',view.items.length===4);if(pi<4)check('profile_attention_order',view.items[0]?.topics[0]===topics[pi]);
   const other=hs[(i+1)%hs.length];
   check('namespace_buffer_isolated',other.internal.shortTerm.get({...S,id:view.items[0].id}).ok===false);
   if(day%3!==0)continue;
   for(const item of view.items){
    const topic=item.topics[0],j=topics.indexOf(topic);
    assert.ok(j>=0);
    const chosen=draw(day,topic)<.15+.7*profiles[i].traits[topic];
    const q=ok(h.write({...S,action:'open_question',request:{opKey:'q-'+day+'-'+topic,herWords:'我在回顾'+cues[j],whyInteresting:'我自己考虑这段经历',whyNow:'延迟回顾',gap:{known:[],missing:'细节',guesses:[]}}}));
    const r=h.internal.shortTerm.choose({...S,id:item.id,request:{opKey:'choose-'+day+'-'+topic,questionId:q.questionId,curious:chosen,herWords:chosen?'我自己想保留'+cues[j]:'我不想形成长期记忆',decision:'commit',candidate:{kind:'episodic',gist:'我自己留意了'+cues[j]+' 虚拟日 '+day}}});
    out[pi].attempts[topic]++;if(chosen)out[pi].selected[topic]++;
    check('explicit_choice_honored',chosen?(r.ok===true&&!!r.recordId):(r.code==='NOT_CURIOUS'&&!r.recordId));
    check('consumed',r.shortTermConsumed===true&&!h.internal.shortTerm.get({...S,id:item.id}).ok);
    if(chosen)data.choices.push({profile:pi,topic,owner:i,day});
   }
  }
  if(day%10===0||day===89)console.log('day',day,'turns',data.turns,'selected',data.choices.length,'seconds',Math.round((performance.now()-start)/1000));
 }
 for(const h of hs)await h.internal.index.whenIdle();
 clock.now=iso(90,0);for(const h of hs)check('final_expiry',ok(h.internal.shortTerm.list(S)).total===0);
}finally{
 p.close();
 const files=[file,...readdirSync(file+'.namespaces').filter(x=>x.endsWith('.sqlite')).map(x=>path.join(file+'.namespaces',x))];
 for(const f of files){const db=new DatabaseSync(f,{readOnly:true});
  const records=db.prepare('select count(*) as n from am_record').get().n;
  const routine=db.prepare('select count(*) as n from am_record where from_question_id is null').get().n;
  const receipts=db.prepare("select count(*) as n from am_meta where key like 'event_ledger.v1:%'").get().n;
  // All routine bodies must be absent from the canonical ledger.
  const rawReceipt=db.prepare("select count(*) as n from am_meta where key like 'event_ledger.v1:%' and (value like '%P3_FOCUS%' or value like '%普通日常合成事项%')").get().n;
  data.counts.push({records,routine,receipts,rawReceipt});db.close();
 }
 data.profiles=out;data.elapsedSeconds=(performance.now()-start)/1000;
 writeFileSync(path.join(root,'phase3-results.json'),JSON.stringify(data,null,2));
 console.log(JSON.stringify({turns:data.turns,buffered:data.buffered,autoRecords:data.autoRecords,checks:data.checks,profiles:out,counts:data.counts,seconds:data.elapsedSeconds},null,2));
 if(data.turns!==30000||data.autoRecords!==0||data.counts.reduce((n,x)=>n+x.records,0)!==data.choices.length||data.counts.some(x=>x.rawReceipt||x.routine)||Object.values(data.checks).some(x=>x.fail))process.exitCode=1;
}
