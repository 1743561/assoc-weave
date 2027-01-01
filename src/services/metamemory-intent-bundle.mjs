// Experimental host contract. Intent must originate from trusted host state,
// never from a model's untrusted string or a workspace message. No writes.
// An association is not a factual claim and must not be silently upgraded.
import {readEvidenceBundle} from './metamemory-evidence-bundle.mjs';
import {validAssociationPolicy,experimentalAssociation} from './metamemory-association-policy.mjs';
export async function readIntentBundle({intent,selection,associationPolicy='legacy',openness='relaxed',tier,...args}){
  const kind=intent==='fact'?'evidence-candidate':intent==='association'?'association-only':null;
  const denied={kind:'none',items:[]};
  if(!kind||!selection||selection.kind!==kind||!Array.isArray(selection.ids)||!validAssociationPolicy(associationPolicy)||
    (intent==='association'&&selection.ids.length>1&&!(experimentalAssociation(associationPolicy,intent,openness)&&tier==='tentative')))return denied;
  const rows=await readEvidenceBundle({...args,selected:selection.ids});
  if(!rows.length)return denied;
  return {kind,items:rows};
}
