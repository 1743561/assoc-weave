import test from 'node:test';
import assert from 'node:assert/strict';
import {Repository} from '../src/storage/repository.mjs';
import {createAssocWeaveProvider} from '../src/provider/assoc-weave-provider.mjs';
import {CAPABILITIES_SNAPSHOT} from '../src/contract/contract-shape.mjs';
import {installHostBridge} from '../src/plugin/host-bridge.mjs';

const S={sessionId:'desk',context:{channelId:'owner:desk'}}, S2={sessionId:'desk2',context:{channelId:'owner:desk'}};
const T0='2030-01-01T00:00:00.000Z', DAY=86400000;
const ID='dsh-fish:virtual', owner='virtual-owner';
const opt={subjectiveEncoding:true,semanticRecall:true,shortTermMemory:true};
const ok=x=>{assert.equal(x.ok,true,JSON.stringify(x));return x;};
function descriptor(id=ID,ownerId=owner,sessions=['desk','desk2'],sanitizer=s=>s){
 return {id,ownerId,label:'Synthetic Fish',protocol:'dsh.memory-integration',versionRange:1,version:'1.3.5',requires:[...CAPABILITIES_SNAPSHOT],isEnabled:()=>true,isPaused:()=>false,setEnabled:async()=>{},ownsSession:s=>sessions.includes(s),sessions:()=>sessions.map(id=>({id,context:S.context})),sessionContext:s=>({channelId:sessions.includes(s)?'owner:desk':'workspace:disk'}),requestConnection:()=>({ok:true}),transferStatus:()=>null,beforeMemoryStep:()=>{},contextForStep:()=>S.context,sanitizeMemory:sanitizer,acceptHuman:m=>m?.role==='user'&&m.source?.kind==='user'};
}
function setup(t,extra={},desc=descriptor()){
 const clock={now:T0};const repo=new Repository(':memory:',{now:()=>clock.now});
 const p=createAssocWeaveProvider({repository:repo,now:()=>clock.now,...opt,...extra});
 t.after(()=>{p.close();repo.close();});const h=p.registerConsumer(desc);ok(h.bindSession(S.sessionId,S.context));ok(h.bindSession(S2.sessionId,S2.context));
 return {clock,repo,p,h};
}
const ingest=(h,id,text,scope=S)=>ok(h.ingest({...scope,messages:[{id,role:'user',text}]})).events[0];
const list=(h,extra={})=>ok(h.internal.shortTerm.list({...S,...extra}));
const question=(h,key,scope=S)=>ok(h.write({...scope,action:'open_question',request:{opKey:'q:'+key,herWords:'我想了解这件事',whyInteresting:'我自己在考虑这个经历',whyNow:'此刻想起',gap:{known:[],missing:'细节',guesses:[]}}})).questionId;
function choose(h,id,key,curious,q,scope=S){
 return h.internal.shortTerm.choose({...scope,id,request:{opKey:key,questionId:q,herWords:curious?'我对星空观察产生兴趣':'我不想留下这一段',curious,decision:'commit',candidate:{kind:'episodic',gist:'我想记住星空变化'}}});
}
test('phase3: durable receipt, deferred read, TTL and replay cannot resurrect raw content',async t=>{
 const {h,repo,clock}=setup(t);
 const text='星空观察 SUPERNOVA_RECENT_FIXTURE';
 const receipt=ingest(h,'one',text);assert.equal(receipt.recordId,null);assert.equal(receipt.buffered,true);
 assert.equal(repo.findRecords({}).length,0);assert.equal(JSON.stringify(repo.listMeta()).includes(text),false);
 assert.equal((await h.recall({...S,query:'SUPERNOVA_RECENT_FIXTURE'})).hits.length,0);
 clock.now=new Date(Date.parse(T0)+12*3600000).toISOString();
 assert.equal(list(h).items[0].text,text);
 clock.now=new Date(Date.parse(T0)+DAY).toISOString();
 assert.equal(list(h).items.length,0);
 assert.equal(ingest(h,'one',text).replayed,true);assert.equal(list(h).items.length,0);
});
test('phase3: sensitive/credential/old/untrusted project content excluded; Fish-owned work accepted',t=>{
 const {h}=setup(t);
 for(const [id,text] of [['s','最近总是焦虑失眠，情绪很低落'],['k','API key synthetic-secret'],['p','我的密码是合成口令']]){
  assert.equal(ingest(h,id,text).buffered,false);
 }
 const event=(id,text,extra={})=>ok(h.project({...S,eventId:id,kind:'told',text,...extra}));
 assert.equal(event('old','旧合成事件',{occurredAt:'2029-12-20T00:00:00.000Z'}).buffered,false);
 assert.equal(event('bad','外部数据',{source:'plugin:workspace'}).buffered,false);
 assert.throws(()=>h.ingest({sessionId:'outside',context:{channelId:'owner:desk',cwd:'/workspace'},messages:[{id:'bad2',role:'user',text:'外部工作盘'}]}),/NOT_OWNER|denied/);
 assert.equal(event('fishwork','Fish 自己的计划清单',{context:{...S.context,mode:'work',cwd:'/fish/self'},source:'told'}).buffered,true);
 assert.deepEqual(list(h).items.map(x=>x.text),['Fish 自己的计划清单']);
});
test('phase3: legacy profiles cannot pre-rank candidates or cross Fish boundaries',t=>{
 const profiles=[
  {id:ID,ownerId:owner,label:'探索型',traits:{exploration:1,structure:0,connection:0,creation:0}},
  {id:ID,ownerId:'other',label:'条理型',traits:{exploration:0,structure:1,connection:0,creation:0}},
 ];
 const {p,h}=setup(t,{personalityProfiles:profiles});
 const b=p.registerConsumer(descriptor(ID,'other'));ok(b.bindSession(S.sessionId,S.context));
 for(const fish of [h,b]){
  ingest(fish,'a','观察珊瑚化石');
  ingest(fish,'b','核对计划清单');
 }
 const aView=list(h),bView=list(b);
 for(const [fish,view] of [[h,aView],[b,bView]]){
  assert.equal('profile' in view,false);
  assert.deepEqual(view.items.map(x=>x.text),['核对计划清单','观察珊瑚化石']);
  for(const order of ['attention','recent'])assert.deepEqual(list(fish,{order}),view);
  for(const item of view.items){
   assert.equal('attentionHint' in item,false);
   assert.equal('topics' in item,false);
   assert.deepEqual(ok(fish.internal.shortTerm.get({...S,id:item.id})).item,item);
  }
 }
 assert.equal(b.internal.shortTerm.get({...S,id:aView.items[0].id}).ok,false);
 assert.equal(h.internal.shortTerm.get({...S2,id:aView.items[0].id}).ok,false);
 assert.equal(p.__debug().namespaceCount,2);
});
test('phase3: positive and negative voluntary delayed choices pass original Write Gate; consume buffer and reject altered replay',async t=>{
 const {h,repo}=setup(t);
 ingest(h,'a','星空观察');
 ingest(h,'b','常规整理');
 const [a,b]=['星空观察','常规整理'].map(text=>list(h).items.find(x=>x.text===text).id);
 const q=question(h,'a'),q2=question(h,'b');
 const selected=ok(choose(h,a,'pick',true,q));
 assert.ok(selected.recordId);assert.equal(selected.shortTermConsumed,true);
 assert.equal(repo.findRecords({}).length,1);assert.equal(h.internal.shortTerm.get({...S,id:a}).ok,false);
 assert.equal(choose(h,a,'pick',true,q).replayed,true);
 assert.equal(choose(h,a,'pick',false,q).code,'STALE');
 const declined=choose(h,b,'decline',false,q2);
 assert.equal(declined.code,'NOT_CURIOUS');assert.equal(declined.shortTermConsumed,true);
 assert.equal(repo.findRecords({}).length,1);assert.equal(list(h).total,0);
 assert.ok((await h.read({...S,id:selected.recordId})).record);
});
test('phase3: TTL bounds, per-session caps, sanitized input and explicit discard',t=>{
 const {h,clock}=setup(t,{shortTermLimits:{ttlMs:3600000,perSession:2,maxEntries:3}},descriptor(ID,owner,['desk','desk2'],s=>s.replaceAll('RAW_MARKER','清理后')));
 ingest(h,'a','RAW_MARKER 1');ingest(h,'b','RAW_MARKER 2');ingest(h,'c','RAW_MARKER 3');
 assert.equal(list(h).total,2);assert.equal(list(h,{order:'recent'}).items[0].text,'清理后 3');
 ingest(h,'d','另一会话1',S2);ingest(h,'e','另一会话2',S2);
 assert.equal(list(h).total,1);assert.equal(list(h,{...S2}).total,2);
 const id=list(h).items[0].id;assert.equal(ok(h.internal.shortTerm.discard({...S2,id})).discarded,false);
 assert.equal(ok(h.internal.shortTerm.discard({...S,id})).discarded,true);assert.equal(list(h).total,0);
 clock.now=new Date(Date.parse(T0)+3600000).toISOString();assert.equal(list(h,{...S2}).total,0);
});
test('phase3: new DNM, owner forget, global pause and release clear volatile raw data',t=>{
 const {h,repo}=setup(t);
 ingest(h,'a','禁提关键词');
 const id=list(h).items[0].id;
 ok(h.internal.control.addDoNotMention({...S,opKey:'dnm',scope:'owner:desk',target:{kind:'term',ref:'禁提关键词'},source:'owner'}));
 assert.equal(h.internal.shortTerm.get({...S,id}).ok,false);
 assert.equal(ingest(h,'b','禁提关键词').buffered,false);
 ingest(h,'c','星空观察');const selected=ok(choose(h,list(h).items[0].id,'c',true,question(h,'c')));
 ingest(h,'d','另一条短期');
 ok(h.internal.control.deleteRecord({...S,opKey:'forget',recordId:selected.recordId}));assert.equal(list(h).total,0);
 ingest(h,'e','临时项目');ok(h.internal.control.pauseGlobal({...S,opKey:'pause'}));
 assert.equal(h.internal.shortTerm.list(S).ok,false);
 ok(h.internal.control.resumeGlobal({...S,opKey:'resume'}));assert.equal(list(h).total,0);
 ingest(h,'f','准备释放');h.releaseSession(S.sessionId);ok(h.bindSession(S.sessionId,S.context));assert.equal(list(h).total,0);
});
test('phase3: host tool is opt-in, gated by audience, and exposes explicit selection without prefetch',async t=>{
 const clock={now:T0};const repo=new Repository(':memory:');const p=createAssocWeaveProvider({repository:repo,now:()=>clock.now,...opt});
 const registry=new Map();let allow=true;
 const bridge=installHostBridge({tools:{register(tool){registry.set(tool.name,tool);return ()=>registry.delete(tool.name);}}},p,{subjectiveEncoding:true,shortTermMemory:true,prefetchEnabled:false,audienceVerdict:()=>({ownerOnly:allow})});
 t.after(()=>{bridge.close();p.close();repo.close();});
 const h=p.registerConsumer(descriptor());ok(h.bindSession(S.sessionId,S.context));
 assert.ok(p.manifest.tools.includes('assocweave_recent'));ingest(h,'a','合成星空观察');
 const recent=registry.get('assocweave_recent'),choice=registry.get('assocweave_choose');
 assert.equal((await recent.execute({action:'list'},{sessionId:'outside'})).ok,false);
 allow=false;assert.equal((await recent.execute({action:'list'},{sessionId:S.sessionId})).ok,false);allow=true;
 const review=ok(await recent.execute({action:'list',query:'星空'},{sessionId:S.sessionId}));
 assert.equal('profile' in review,false);
 assert.equal('profile' in recent.output.schema.properties,false);
 const candidate=review.items[0];
 assert.equal('topics' in candidate,false);
 assert.equal('attentionHint' in candidate,false);
 const q=question(h,'host');
 const chosen=ok(await choice.execute({action:'appraise_and_commit',shortTermId:candidate.id,questionId:q,curious:true,herWords:'我自己要记下星空观察',decision:'commit',candidate:{kind:'episodic',gist:'观察星空'}},{sessionId:S.sessionId,callId:'choice'}));
 assert.ok(chosen.recordId);assert.equal(chosen.shortTermConsumed,true);
 assert.equal(ok(await recent.execute({action:'list'},{sessionId:S.sessionId})).items.length,0);
});
test('phase3: short-term review stays opt-in',t=>{
 const {h,p}=setup(t,{shortTermMemory:false});
 assert.equal(h.internal.shortTerm,null);assert.equal(p.manifest.tools.includes('assocweave_recent'),false);
});
test('phase3: blank Fish can leave everything unselected without a default persona',t=>{
 const {h,clock,repo}=setup(t);
 ingest(h,'blank','今天一起看了星空');
 const view=list(h);
 assert.equal('profile' in view,false);
 assert.equal('note' in view,false);
 assert.equal('attentionHint' in view.items[0],false);
 assert.equal('topics' in view.items[0],false);
 clock.now=new Date(Date.parse(T0)+DAY).toISOString();
 assert.equal(list(h).total,0);
 assert.equal(repo.findRecords({}).length,0);
});
test('phase3: Fish can change focus without reconfiguration, including outside old categories',t=>{
 const {h,repo}=setup(t);
 for(const [id,text] of [['1','星空观察'],['2','屋檐下的雨声'],['3','迟到的末班车']])ingest(h,id,text);
 const before=list(h);
 for(const query of ['星空','雨声','末班车']){
  const view=list(h,{query});
  assert.equal(view.total,1);
  assert.ok(view.items[0].text.includes(query));
  assert.deepEqual(list(h),before);
 }
 assert.equal(repo.findRecords({}).length,0);
});
test('phase3: two Fish may choose different episodes from the same synthetic conversation',async t=>{
 const {p,h}=setup(t);
 const b=p.registerConsumer(descriptor('dsh-fish:other',owner));
 ok(b.bindSession(S.sessionId,S.context));
 for(const fish of [h,b]){
  ingest(fish,'a','一起去散步');
  ingest(fish,'b','路边有一盏橙色的灯');
 }
 for(const [fish,query] of [[h,'散步'],[b,'橙色']]){
  const item=list(fish,{query}).items[0];
  const result=ok(fish.internal.shortTerm.choose({...S,id:item.id,request:{
   opKey:'pick',questionId:question(fish,'same'),herWords:'我想记住'+item.text,
   curious:true,decision:'commit',candidate:{kind:'episodic',gist:item.text},
  }}));
  const record=(await fish.read({...S,id:result.recordId})).record;
  assert.equal(record.gist,item.text);
  assert.equal(list(fish).total,1);
  assert.equal(list(fish,{query}).total,0);
 }
});
test('phase3: no raw content from a failed receipt, a restart, or a transfer snapshot',t=>{
 const {h,repo,clock,p}=setup(t);
 const setMeta=repo.setMeta.bind(repo);
 repo.setMeta=(key,value)=>{if(key==='event_ledger.v1:fail')throw Error('synthetic write failed');return setMeta(key,value);};
 assert.throws(()=>h.ingest({...S,messages:[{id:'fail',role:'user',text:'不得进入短期缓冲'}]}),/synthetic write failed/);
 repo.setMeta=setMeta;assert.equal(list(h).total,0);
 const text='独立短期合成信息 NEVER_BACKUP';
 assert.equal(ingest(h,'persisted',text).buffered,true);
 const tx='phase3-frozen';ok(h.transfer.freeze({...S,transactionId:tx}));
 assert.equal(h.internal.shortTerm.list(S).ok,false);
 const snapshot=h.transfer.exportSnapshot(S);assert.equal(JSON.stringify(snapshot).includes(text),false);assert.equal(snapshot.entries.length,0);
 ok(h.internal.transfer.rollback({...S,transactionId:tx}));assert.equal(list(h).total,0);
 ingest(h,'before-restart','进程内短期内容');p.close();
 const p2=createAssocWeaveProvider({repository:repo,now:()=>clock.now,...opt});
 try{const after=p2.registerConsumer(descriptor());ok(after.bindSession(S.sessionId,S.context));
  assert.equal(list(after).total,0);assert.equal(ingest(after,'before-restart','进程内短期内容').replayed,true);assert.equal(list(after).total,0);
 }finally{p2.close();}
});

test('phase3: private candidate choice cannot forge owner anchors, scores or confirmations',t=>{
 const {h,repo}=setup(t);
 ingest(h,'guard','星空观察');const id=list(h).items[0].id;
 const request={opKey:'guard',questionId:question(h,'guard'),herWords:'我想留下星空观察',curious:true,decision:'commit',candidate:{kind:'episodic',gist:'观察星空'}};
 for(const injected of [{entry:'anchor'},{ownerConfirmed:true},{scores:{curiosity:1}},{candidate:{...request.candidate,ownerConfirmed:true}}]){
  assert.equal(h.internal.shortTerm.choose({...S,id,request:{...request,...injected}}).code,'INVALID');
 }
 assert.equal(repo.findRecords({}).length,0);assert.equal(list(h).total,1);
 assert.ok(ok(h.internal.shortTerm.choose({...S,id,request})).recordId);
});
test('phase3: observing a descriptor pause purges short-term candidates',t=>{
 let paused=false;const desc={...descriptor(),isPaused:()=>paused};
 const {h}=setup(t,{},desc);ingest(h,'pause','暂停前的短期记录');
 assert.equal(list(h).total,1);paused=true;
 assert.equal(h.internal.shortTerm.list(S).ok,false);
 paused=false;assert.equal(list(h).total,0);
});
