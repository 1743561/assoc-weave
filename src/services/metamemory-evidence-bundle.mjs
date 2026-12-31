// Experiment only: read-only, same Fish/session, max two previously approved IDs.
// No invented facts or record writes; fail closed on revocation or stale texts.
export async function readEvidenceBundle({handle,scope,seedId,expectedCue,approved,selected,isCurrent,signal}){
  const active=()=>{try{return !signal?.aborted&&typeof isCurrent==='function'&&isCurrent()===true;}catch{return false;}};
  if(!active()||typeof scope?.sessionId!=='string'||!scope.sessionId.trim()||scope.context?.channelId!=='owner:desk'||typeof seedId!=='string'||typeof expectedCue!=='string'||expectedCue.length>512||!Array.isArray(approved)||approved.length>32||approved.some(r=>!r||typeof r.id!=='string')||new Set(approved.map(r=>r.id)).size!==approved.length||!Array.isArray(selected)||selected.length<1||selected.length>2||
    new Set(selected).size!==selected.length||selected.some(id=>!approved.some(r=>r.id===id)))return [];
  const seed=()=>{try{const x=handle.internal.shortTerm.get({...scope,id:seedId});return x?.ok===true&&x.item.id===seedId&&x.item.origin==='ingest'&&x.item.kind==='message'&&x.item.text===expectedCue;}catch{return false;}};
  if(!seed())return [];
  const read=async id=>{
    if(!active())return null;
    let r;try{r=await handle.read({...scope,id});}catch{return null;}const c=r?.clue;
    if(!active()||r?.record?.id!==id||c?.recordId!==id||c.dormant!==false||
      !['active','provisional'].includes(c.state)||r.record.sensitivity!=='none'||r.record.entry!=='curiosity'||
      typeof c.uncertainty!=='string'||typeof c.text!=='string'||!c.text.trim()||c.text.length>512)return null;
    return {id,text:c.text,state:c.state,uncertainty:c.uncertainty};
  };
  const result=[];
  for(const id of selected){const row=await read(id);const old=approved.find(r=>r.id===id);if(!row||row.text!==old.text||row.state!==old.state||row.uncertainty!==old.uncertainty)return [];result.push(row);}
  for(const row of result){const fresh=await read(row.id);if(!fresh||fresh.text!==row.text||fresh.state!==row.state||fresh.uncertainty!==row.uncertainty)return [];}
  return active()&&seed()?result:[];
}
