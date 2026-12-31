// Synthetic fixture only. Exercise the real write, read and short-term gates.
import assert from 'node:assert/strict';
import {Repository} from '../src/storage/repository.mjs';
import {createAssocWeaveProvider} from '../src/provider/assoc-weave-provider.mjs';
import {CAPABILITIES_SNAPSHOT} from '../src/contract/contract-shape.mjs';

export const S={sessionId:'desk',context:{channelId:'owner:desk'}};
export function lab(options={}){
  let n=0,ms=Date.UTC(2030,0,1);
  const now=()=>new Date(ms).toISOString();
  const db=new Repository(':memory:',{now});
  const p=createAssocWeaveProvider({repository:db,now,subjectiveEncoding:true,shortTermMemory:true,...options});
  function register(ownerId='synthetic',id='dsh-fish:one'){
    const h=p.registerConsumer({id,ownerId,label:'Synthetic Fish',protocol:'dsh.memory-integration',
      versionRange:1,version:'1.3.5',requires:[...CAPABILITIES_SNAPSHOT],
      isEnabled:()=>true,isPaused:()=>false,setEnabled:async()=>{},
      ownsSession:s=>s==='desk',sessions:()=>[{id:'desk',context:S.context}],
      sessionContext:s=>s==='desk'?S.context:{channelId:'workspace:disk'},
      requestConnection:()=>({ok:true}),transferStatus:()=>null,beforeMemoryStep:()=>{},
      contextForStep:()=>S.context,sanitizeMemory:s=>s,acceptHuman:m=>m?.role==='user'});
    assert.ok(h.bindSession(S.sessionId,S.context).ok);
    return h;
  }
  const h=register();
  function keep(gist,fish=h){
    const q=fish.write({...S,action:'open_question',request:{opKey:'open'+(++n),herWords:'我想了解这段经历',
      whyInteresting:'我自己在意',whyNow:'此刻想起',gap:{known:[],missing:'细节',guesses:[]}}});
    assert.ok(q.ok);
    const r=fish.write({...S,action:'appraise_and_commit',request:{opKey:'choose'+n,questionId:q.questionId,
      herWords:'我愿意记下'+gist,curious:true,decision:'commit',candidate:{kind:'episodic',gist}}});
    assert.ok(r.recordId,JSON.stringify(r));return r.recordId;
  }
  function stage(text,fish=h){
    const r=fish.ingest({...S,messages:[{id:'event'+(++n),role:'user',text}]});
    assert.ok(r.events[0].buffered,text);
    return fish.internal.shortTerm.list({...S,limit:1}).items[0].id;
  }
  return {db,h,register,keep,stage,advance:delta=>{ms+=delta;},
    async close(){await h.internal.index.whenIdle();p.close();db.close();}};
}
