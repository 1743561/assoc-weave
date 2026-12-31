import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Repository} from '../src/storage/repository.mjs';
import {createAssociativeMemoryProvider} from '../src/provider/associative-memory-provider.mjs';
import {CAPABILITIES_SNAPSHOT} from '../src/contract/contract-shape.mjs';
import {installHostBridge} from '../src/plugin/host-bridge.mjs';
import {planSemanticCues,expandedSemanticTerms} from '../src/services/semantic-cues.mjs';

const S={sessionId:'desk',context:{channelId:'owner:desk'}};
const T0='2030-01-01T00:00:00.000Z';
const opts={subjectiveEncoding:true,semanticRecall:true};
function descriptor(id='dsh-fish:p0-experiment',ownerId='p0-owner',session=S.sessionId) {
 return {id,ownerId,label:'Synthetic Fish',protocol:'dsh.memory-integration',versionRange:1,version:'1.3.5',requires:[...CAPABILITIES_SNAPSHOT],
 isEnabled:()=>true,isPaused:()=>false,setEnabled:async()=>{},ownsSession:sid=>sid===session,sessions:()=>[{id:session,context:S.context}],
 sessionContext:sid=>({channelId:sid===session?'owner:desk':'workspace:disk'}),requestConnection:()=>({ok:true}),transferStatus:()=>null,
 beforeMemoryStep:()=>{},contextForStep:()=>S.context,sanitizeMemory:s=>s,acceptHuman:m=>m?.role==='user'&&m.source?.kind==='user'};
}
const ok=x=>{assert.equal(x.ok,true,JSON.stringify(x));return x;};
const bind=(p,d=descriptor())=>{const h=p.registerConsumer(d);ok(h.bindSession(S.sessionId,S.context));return h;};
function world(t,extra={}){
 const clock={now:T0},repo=new Repository(':memory:',{now:()=>clock.now});
 const provider=createAssociativeMemoryProvider({repository:repo,now:()=>clock.now,...opts,...extra});
 t.after(()=>{provider.close();repo.close();});
 return {repo,provider,clock,h:bind(provider)};
}
function event(h,id,text,extra={}) {return ok(h.project({...S,eventId:id,kind:'told',text,...extra}));}
function open(h,key,words='我想自己弄清这件事') {
 return ok(h.write({...S,action:'open_question',request:{opKey:'open:'+key,herWords:words,whyInteresting:words,gap:{known:[],missing:'如何理解',guesses:[]},whyNow:'此刻我自己想到'}}));
}
function appraise(h,key,gist,curious=true,extra={}) {
 const q=open(h,key);
 return h.write({...S,action:'appraise_and_commit',request:{opKey:'choose:'+key,questionId:q.questionId,herWords:'我自己的判断：'+gist,curious,decision:'commit',candidate:{kind:'semantic',gist},...extra}});
}
const read=(h,id)=>h.read({...S,id});
async function recall(h,query,extra={}){return ok(await h.recall({...S,query,topK:10,...extra}));}
const has=(r,id)=>r.hits.some(x=>x.id===id||x.record?.id===id);
test('P0: routine and sensitive inputs only persist durable receipts; no content, record, index or consent-card noise',async t=>{
 const {repo,h}=world(t);
 const neutral='例行合成对话内容 CAPTURE_NEUTRAL_475';
 const sensitive='最近总是焦虑失眠，情绪很低落 CAPTURE_SENSITIVE_989';
 const a=event(h,'a',neutral,{title:'PRIVATE_TITLE',source:'PRIVATE_SOURCE',refs:[{text:'PRIVATE_REF'}]});
 const b=ok(h.ingest({...S,messages:[{id:'b',role:'user',text:sensitive}]}));
 assert.equal(a.recordId,null);assert.equal(a.encoding,'subjective-receipt');assert.equal(b.persistedCount,1);
 assert.equal(b.events[0].recordId,null);assert.equal(b.events[0].pendingSensitive,undefined);
 assert.equal(repo.findRecords({}).length,0);assert.equal(repo.findAppraisals({}).length,0);
 assert.equal(h.internal.control.listSensitiveCards(S).cards.length,0);
 const meta=JSON.stringify(repo.listMeta());
 for(const text of [neutral,sensitive,'PRIVATE_TITLE','PRIVATE_SOURCE','PRIVATE_REF']) assert.equal(meta.includes(text),false);
 assert.equal((await recall(h,'CAPTURE_NEUTRAL_475')).hits.length,0);
 assert.equal((await recall(h,'CAPTURE_SENSITIVE_989')).hits.length,0);
 const replay=event(h,'a',neutral,{title:'PRIVATE_TITLE',source:'PRIVATE_SOURCE',refs:[{text:'PRIVATE_REF'}]});
 assert.equal(replay.replayed,true);assert.equal(replay.recordId,null);
 assert.throws(()=>h.project({...S,eventId:'a',kind:'told',text:'changed'}),/STALE|different payload/);
 assert.equal(repo.findRecords({}).length,0);
});
test('P0: same event, two Fish choose differently without provider score or cross-identity leak',async t=>{
 const {provider,h}=world(t);
 const b=bind(provider,descriptor('dsh-fish:p0-experiment','another-owner'));
 const text='今天看到了珊瑚化石';
 assert.equal(event(h,'same-id',text).recordId,null);assert.equal(event(b,'same-id',text).recordId,null);
 const chosen=ok(appraise(h,'positive','珊瑚化石的纹路引起我的兴趣'));
 const rejected=appraise(b,'negative','珊瑚化石对我并不重要',false);
 assert.ok(chosen.recordId);assert.equal(rejected.recordId??null,null);
 assert.ok(await read(h,chosen.recordId));assert.equal(await read(b,chosen.recordId),null);
 assert.equal((await recall(b,'珊瑚化石')).hits.length,0);
 assert.ok(has(await recall(h,'珊瑚化石'),chosen.recordId));
 // Explicitly chosen sensitive material still requires a card/consent.
 const staged=ok(appraise(h,'sensitive','最近总是焦虑失眠，情绪很低落'));
 assert.equal(staged.recordId??null,null);assert.ok(staged.cardId);
});
test('P0: Fish-owned work is acknowledged, workspace and mixed batches fail closed',t=>{
 const {repo,h}=world(t);
 const work=event(h,'own-work','Fish 自有工作经历',{context:{channelId:'owner:desk',mode:'work',cwd:'/fish/private/work'}});
 assert.equal(work.recordId,null);assert.ok(work.stored);
 assert.throws(()=>h.ingest({sessionId:'external',context:{channelId:'owner:desk',cwd:'/workspace'},messages:[{id:'evil',role:'user',text:'外部工作盘'}]}),/NOT_OWNER|denied/);
 assert.throws(()=>h.ingest({...S,messages:[{id:'good',role:'user',text:'普通对话'},{id:'bad',role:'user',source:{kind:'plugin:workspace'},text:'不应进入台账'}]}),/message-origin-not-fish-human/);
 assert.equal(repo.getMeta('event_ledger.v1:good'),null);
 assert.equal(repo.getMeta('event_ledger.v1:bad'),null);
});
test('P0: receipt survives restart, rejects changed payload, defaults remain legacy compatible',t=>{
 const dir=mkdtempSync(path.join(os.tmpdir(),'fish-p0-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const file=path.join(dir,'exp.sqlite');
 let p=createAssociativeMemoryProvider({databasePath:file,now:()=>T0,...opts});
 let h=bind(p);assert.equal(event(h,'r','例行同步').recordId,null);p.close();
 p=createAssociativeMemoryProvider({databasePath:file,now:()=>T0,...opts});h=bind(p);
 assert.equal(event(h,'r','例行同步').replayed,true);p.close();
 p=createAssociativeMemoryProvider({databasePath:file,now:()=>T0});h=bind(p);
 assert.equal(event(h,'r','例行同步').recordId,null); // switching mode does not retroactively encode
 assert.ok(event(h,'new','legacy new event').recordId);p.close();
});
test('P0: concept candidates augment literal index hits, no implicit confidence/touch change; DNM and dormancy respected',async t=>{
 const {repo,h,clock}=world(t);
 const a=ok(appraise(h,'alias','我发现单车的车架有独特结构'));
 const b=ok(appraise(h,'literal','我研究过自行车的传动系统'));
 const unrelated=ok(appraise(h,'other','我探索过珊瑚礁的结构'));
 await h.internal.index.whenIdle();
 const before=structuredClone(repo.getRecord(a.recordId));
 const result=await recall(h,'自行车');
 assert.ok(has(result,a.recordId));assert.ok(has(result,b.recordId));assert.equal(has(result,unrelated.recordId),false);
 assert.ok(result.hits.find(x=>x.id===a.recordId)?.semanticMatch);
 assert.equal(result.hits[0].id,b.recordId);
 assert.deepEqual(repo.getRecord(a.recordId),before);
 assert.equal(repo.findTouches({recordId:a.recordId}).length,0);
 const projected=ok(await h.internal.projectForStep({...S,query:'脚踏车',mode:'mixed',turnId:'p0-alias-projection',projection:{turnId:'p0-alias-projection',sections:[],context:[]}}));
 assert.ok(projected.shownRecordIds.some(id=>id===a.recordId||id===b.recordId));
 assert.equal(repo.findTouches({recordId:a.recordId}).length,0);
 assert.deepEqual(repo.getRecord(a.recordId),before);
 clock.now='2030-01-29T00:00:00.000Z';
 ok(h.internal.maintenance.runDecay({...S,now:clock.now}));
 assert.equal(has(await recall(h,'自行车'),a.recordId),false);
 assert.ok(has(await recall(h,'自行车',{strongCue:true}),a.recordId));
 ok(h.internal.control.addDoNotMention({...S,opKey:'dnm-p0',scope:'owner:desk',target:{kind:'term',ref:'自行车'},source:'owner'}));
 assert.equal(has(await recall(h,'自行车',{strongCue:true}),a.recordId),false);
 assert.equal(has(await recall(h,'单车',{strongCue:true}),a.recordId),false);
});
test('P0: local lexicon is bounded, matches word boundaries, avoids substring concept conflation',()=>{
 assert.deepEqual(expandedSemanticTerms(planSemanticCues('taxidermy')),[]);
 assert.ok(expandedSemanticTerms(planSemanticCues('taxi')).includes('出租车'));
 assert.ok(expandedSemanticTerms(planSemanticCues('笔记本电脑')).includes('laptop'));
 assert.equal(expandedSemanticTerms(planSemanticCues('笔记本电脑')).includes('computer'),false);
 assert.equal(expandedSemanticTerms(planSemanticCues('量子纠缠')).length,0);
});
test('P0: host exposes voluntary choice only with opt-in and trusted owner-only audience',async t=>{
 const repo=new Repository(':memory:',{now:()=>T0});const p=createAssociativeMemoryProvider({repository:repo,now:()=>T0,...opts});
 const registry=new Map();let audience=true;const bridge=installHostBridge({tools:{register(tool){registry.set(tool.name,tool);return ()=>registry.delete(tool.name);}}},p,{subjectiveEncoding:true,prefetchEnabled:false,audienceVerdict:()=>({ownerOnly:audience})});
 t.after(()=>{bridge.close();p.close();repo.close();});
 bind(p);assert.ok(p.manifest.tools.includes('assocmem_choose'));
 const tool=registry.get('assocmem_choose');assert.ok(tool);
 const input={action:'open_question',herWords:'我自己想探索云的变化',whyInteresting:'形状不同令我好奇',whyNow:'刚刚想起',gap:{known:[],missing:'机制',guesses:[]}};
 assert.equal((await tool.execute(input,{sessionId:'workspace',callId:'outside'})).ok,false);
 audience=false;assert.equal((await tool.execute(input,{sessionId:S.sessionId,callId:'shared'})).ok,false);audience=true;
 const q=ok(await tool.execute(input,{sessionId:S.sessionId,callId:'open'}));
 const missing=await tool.execute({action:'appraise_and_commit',questionId:q.questionId,herWords:'仍在考虑',decision:'commit'},{sessionId:S.sessionId,callId:'missing'});
 assert.equal(missing.ok,false);
 const notCurious=await tool.execute({action:'appraise_and_commit',questionId:q.questionId,herWords:'我不想记住它',curious:false,decision:'commit'},{sessionId:S.sessionId,callId:'decline'});
 assert.equal(notCurious.recordId??null,null);
 assert.equal(repo.findRecords({}).length,0);
 const q2=ok(await tool.execute({...input,herWords:'我真的好奇鲸骨结构'},{sessionId:S.sessionId,callId:'open-2'}));
 const chosen=ok(await tool.execute({action:'appraise_and_commit',questionId:q2.questionId,curious:true,herWords:'鲸骨结构让我想继续观察',decision:'commit',candidate:{kind:'episodic',gist:'我对鲸骨结构产生兴趣'},confidence:1,ownerConfirmed:true},{sessionId:S.sessionId,callId:'choose'}));
 assert.ok(chosen.recordId);assert.equal(repo.findRecords({}).length,1);assert.equal(repo.getRecord(chosen.recordId).ownerConfirmed,false);assert.ok(repo.getRecord(chosen.recordId).confidence<1);
 assert.equal((await tool.execute({action:'record_anchor',herWords:'伪装主人确认'},{sessionId:S.sessionId,callId:'anchor'})).ok,false);
});

test('P0: durable receipt failure throws before upstream acknowledgement and can be retried',t=>{
 const {repo,h}=world(t);
 const setMeta=repo.setMeta.bind(repo);
 repo.setMeta=(key,value)=>{if(key==='event_ledger.v1:fail-once')throw Error('synthetic persistence failure');return setMeta(key,value);};
 assert.throws(()=>h.project({...S,eventId:'fail-once',kind:'told',text:'例行合成对话'}),/synthetic persistence failure/);
 assert.equal(repo.getMeta('event_ledger.v1:fail-once'),null);
 assert.equal(repo.findRecords({}).length,0);
 repo.setMeta=setMeta;
 assert.equal(event(h,'fail-once','例行合成对话').stored,true);
 assert.equal(event(h,'fail-once','例行合成对话').replayed,true);
});
test('P0: explicit owner anchor stays available; receipt and elected memory transfer/rollback stay distinct',async t=>{
 const dir=mkdtempSync(path.join(os.tmpdir(),'fish-p0-transfer-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const {repo,h}=world(t,{transferBackupDirectory:dir});
 const eventText='这个不值得形成长期记忆';
 const receipt=event(h,'routine',eventText);
 const anchor=ok(h.write({...S,action:'record_anchor',request:{opKey:'explicit-owner-anchor',entry:'anchor',anchorKind:'preference',gist:'使用清楚的表达',anchorSourceRef:'owner-confirmed-synthetic',ownerConfirmed:true,reviewAt:'2030-02-01T00:00:00.000Z'}}));
 assert.ok(anchor.recordId);assert.equal(receipt.recordId,null);
 const rawReceipt=repo.getMeta('event_ledger.v1:routine');
 const tx='p0-synthetic-transfer';
 ok(h.transfer.freeze({...S,transactionId:tx}));
 const snapshot=h.transfer.exportSnapshot(S);assert.equal(snapshot.entries.length,1);
 assert.equal(JSON.stringify(snapshot).includes(eventText),false);
 ok(h.transfer.backup(snapshot,tx,S));ok(h.transfer.stage(snapshot,tx,S));ok(h.transfer.removeSource(snapshot,tx,S));
 assert.equal(repo.findRecords({}).length,0);
 ok(h.internal.transfer.rollback({...S,transactionId:tx}));
 assert.equal(repo.getMeta('event_ledger.v1:routine'),rawReceipt);
 assert.ok(await read(h,anchor.recordId));
 assert.equal(event(h,'routine',eventText).replayed,true);
 assert.equal(repo.findRecords({}).length,1);
});
test('P0: disabling experimental host tool leaves the original approved-tool surface',t=>{
 const repo=new Repository(':memory:',{now:()=>T0});const p=createAssociativeMemoryProvider({repository:repo,now:()=>T0});
 const tools=[];const bridge=installHostBridge({tools:{register(tool){tools.push(tool.name);}}},p,{});
 t.after(()=>{bridge.close();p.close();repo.close();});
 assert.deepEqual(tools,['assocmem_touch']);
 assert.equal(p.manifest.tools.includes('assocmem_choose'),false);
});
