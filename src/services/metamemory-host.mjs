// Experimental, opt-in read-only thought host. Intent/openness and approved
// IDs are set by trusted host, never by model output or user/workspace text.
// The injected runSegment must itself be a read-only adapter; this module
// cannot constrain arbitrary code or an external model outside the boundary.
import {createSlowThink} from './metamemory-controller.mjs';
import {dynamicWindow,freezeTurns} from './metamemory-adjacent.mjs';
import {readIntentBundle} from './metamemory-intent-bundle.mjs';
import {validAssociationPolicy,experimentalAssociation} from './metamemory-association-policy.mjs';
const NONE=Object.freeze({kind:'none',tier:'none',items:Object.freeze([]),mayPersist:false});
function same(a,b){return a.length===b.length&&a.every((r,i)=>r.id===b[i].id&&r.text===b[i].text&&r.state===b[i].state&&r.uncertainty===b[i].uncertainty);}
export function bindMetamemory({handle,sessionId,approvedIds,rank,runSegment,isCurrent,intent,openness='relaxed',associationPolicy='legacy',turnIds,clock,limits={}}){
 const buffer=handle?.internal?.shortTerm;
 if(typeof buffer?.get!=='function'||typeof handle.read!=='function'||typeof sessionId!=='string'||!sessionId.trim()||
   !Array.isArray(approvedIds)||approvedIds.length>32||new Set(approvedIds).size!==approvedIds.length||approvedIds.some(id=>typeof id!=='string'||!id.trim()||id.length>128)||
   ![rank,runSegment,isCurrent].every(f=>typeof f==='function')||!['fact','association'].includes(intent)||!['strict','relaxed'].includes(openness)||!validAssociationPolicy(associationPolicy))
   throw TypeError('trusted bound Fish, intent and approved IDs required');
 const ids=Object.freeze([...approvedIds]);const scope={sessionId,context:{channelId:'owner:desk'}};
 if(turnIds!==undefined&&typeof buffer.list!=='function')throw TypeError('ordered short term buffer required');
 const turns=turnIds===undefined?null:freezeTurns(turnIds);
 let active=null,closed=false;
 const current=()=>{try{return !closed&&isCurrent()===true;}catch{return false;}};
 const readSeed=id=>{try{
   if(!current())return null;
   const x=buffer.get({...scope,id});const r=x?.item;
   return x?.ok===true&&r?.id===id&&r.origin==='ingest'&&r.kind==='message'&&typeof r.text==='string'&&r.text.trim()&&r.text.length<=512&&current()?r:null;
 }catch{return null;}};
 async function snapshot(check){
  const rows=[];
  for(const id of ids){
   if(!check())throw Error('revoked');
   const r=await handle.read({...scope,id});const c=r?.clue;
   if(!check())throw Error('revoked');
   if(r?.record?.id===id&&c?.recordId===id&&c.dormant===false&&['active','provisional'].includes(c.state)&&
      r.record.sensitivity==='none'&&r.record.entry==='curiosity'&&typeof c.text==='string'&&c.text.trim()&&c.text.length<=512&&typeof c.uncertainty==='string')
    rows.push(Object.freeze({id,text:c.text,state:c.state,uncertainty:c.uncertainty}));
  }
  return Object.freeze(rows);
 }
 async function run(seedId){
  if(closed)return {status:'disposed',segments:0};
  if(active)return {status:'busy',segments:0};
  let requested=false,used=false,invalid=false,window=null,prior=null;
  const valid=()=>!invalid&&current()&&(!window||window.valid());
  const control=createSlowThink({clock,...limits,isCurrent:valid,readCandidate:readSeed,async runSegment(args){
   const live=()=>valid()&&!args.signal.aborted&&readSeed(seedId)?.text===args.text;
   let memory=NONE;
   if(args.segment===2&&requested){
    try{
      // Existing up/down-turn resolver only for association. Explicit
      // factual compounds retain the entire vetted current message.
      if(turns&&intent==='association'){window=dynamicWindow(turns,seedId,buffer,scope);if(!window.valid()){invalid=true;return {action:'stop'};}}
      prior=await snapshot(live);
      const invoke=async(cue,candidates,_encode,context)=>{
        if(!live())throw Error('revoked');
        const offered=context?.comparisonRows??candidates;
        const raw=await rank({cue,rows:offered,intent,openness,signal:args.signal});
        const r=Array.isArray(raw?.ids)?Object.freeze({tier:raw.tier,ids:Object.freeze([...raw.ids])}):null;
        if(context?.groundedId!==undefined&&(!r||r.ids.length!==1||r.ids[0]!==context.groundedId))return null;
        return r;
      };
      const r=prior.length?await(window?window.rank(args.text,prior,invoke,()=>null):invoke(args.text,prior)):null;
      if(!live()){invalid=true;return {action:'stop'};}
      // All approved rows must still match, including other potentially
      // conflicting candidates and rows initially unavailable.
      if(!same(prior,await snapshot(live))){invalid=true;return {action:'stop'};}
      // invoke has already copied/frozen the ranker's response before the
      // grounded-source check and all asynchronous evidence rereads.
      const selected=r?.ids,tier=r?.tier;
      if(selected&&selected.length>=1&&selected.length<=2&&new Set(selected).size===selected.length&&selected.every(id=>typeof id==='string'&&prior.some(row=>row.id===id))){
        const allowed=intent==='fact'?tier==='clear':experimentalAssociation(associationPolicy,intent,openness)?tier==='tentative':selected.length===1&&(tier==='strong'||(tier==='tentative'&&openness==='relaxed'));
        if(allowed){
          const kind=intent==='fact'?'evidence-candidate':'association-only';
          const bundle=await readIntentBundle({handle,scope,seedId,expectedCue:args.text,approved:prior,intent,associationPolicy,openness,tier,selection:{kind,ids:selected},isCurrent:live,signal:args.signal});
          if(!live()||!same(prior,await snapshot(live))){invalid=true;return {action:'stop'};}
          if(bundle.items.length===selected.length){
            memory=Object.freeze({kind,tier,items:Object.freeze(bundle.items.map(x=>Object.freeze({...x}))),mayPersist:false});
            used=true;
          }
        }
      }
    }catch{if(!live()){invalid=true;return {action:'stop'};}}
   }
   if(!live())return {action:'stop'};
   const answer=await runSegment({...args,memory,readOnly:true});
   if(!live()||prior&&!same(prior,await snapshot(live))){invalid=true;return {action:'stop'};}
   requested=args.segment===1&&answer?.action==='continue'&&answer.recall===true;
   // Thought containing recalled evidence never parks a proposed question
   // into another host workflow. No automatic persistence or factual output.
   if(used&&answer?.action==='park')return {action:'stop'};
   return answer;
  }});
  active=control;
  try{const r=await control.run(seedId);return {status:r.status,segments:r.segments};}
  finally{active=null;prior=null;window=null;}
 }
 return Object.freeze({run,cancel(){active?.cancel();},dispose(){closed=true;active?.dispose();}});
}
