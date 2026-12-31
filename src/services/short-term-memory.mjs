/**
 * Volatile, per-handle/session working buffer. The current Fish decides
 * what matters in its own context. No local persona or automatic writes.
 */
import { randomUUID } from 'node:crypto';
import { classifySensitivity } from './sensitive-card.mjs';
import { toEpochMs } from '../core/time.mjs';

const DEFAULTS = Object.freeze({ ttlMs:24*60*60*1000, perSession:64, maxEntries:256, maxChars:4096 });
const normalize = s => typeof s==='string' ? s.normalize('NFKC').toLowerCase() : '';
const clampInt = (v, d, lo, hi) => Number.isInteger(v) && v>=lo && v<=hi ? v : d;

// Additional common credential markers. It is a conservative heuristic,
// not a promise that all sensitive information is recognizable.
const credential = /(?:密码|密钥|验证码|私钥|银行卡号|password|api[ _-]?key|access[ _-]?token|-----begin [a-z ]*private key)/iu;
const safeKind = new Set(['told','heard','voice','utterance','answer','reunion','refusal','revise','narration','scene','dream','mood','message']);
function allowedOrigin(event){
  if(event.method==='ingest')return true;
  return event.method==='project'&&safeKind.has(event.kind)
    && (event.source==null||['told','inferred','imagined'].includes(event.source));
}
export function createShortTermMemory({now,limits={}}={}){
  const ttlMs=clampInt(limits.ttlMs,DEFAULTS.ttlMs,1000,48*60*60*1000);
  const perSession=clampInt(limits.perSession,DEFAULTS.perSession,1,256);
  const maxEntries=clampInt(limits.maxEntries,DEFAULTS.maxEntries,1,1024);
  const maxChars=clampInt(limits.maxChars,DEFAULTS.maxChars,64,8192);
  const entries=new Map();
  const useTimer=now===undefined;
  let timer=null, closed=false, lastObserved=-Infinity;
  const stats={captured:0,expired:0,evicted:0,discarded:0,excluded:0};
  function getClock(){
    try{
      const value=toEpochMs(typeof now==='function'?now():(now??new Date()));
      if(value<lastObserved){clear();return null;} // don't resurrect on time reversal
      lastObserved=value;
      return value;
    }catch{clear();return null;}
  }
  function clear(){const count=entries.size;entries.clear();if(timer){clearTimeout(timer);timer=null;}return count;}
  function schedule(t){
    if(!useTimer||closed)return;
    if(timer)clearTimeout(timer);timer=null;
    if(!entries.size)return;
    let soon=Infinity;
    for(const entry of entries.values())soon=Math.min(soon,entry.expiresAtMs);
    timer=setTimeout(()=>{timer=null;const nowMs=getClock();if(nowMs!==null){purge(nowMs);schedule(nowMs);}},Math.max(1,soon-t));
    timer.unref?.();
  }
  function purge(t){for(const [id,e] of entries)if(t>=e.expiresAtMs){entries.delete(id);stats.expired++;}}
  function sweep(){const t=getClock();if(t!==null){purge(t);schedule(t);}return t;}
  function capture(event){
    if(closed)return false;
    const t=sweep(), text=event?.text;
    if(t===null||event.channelId!=='owner:desk'||typeof event.sessionId!=='string'||!event.sessionId
      ||typeof text!=='string'||!text.trim()||text.length>maxChars||!allowedOrigin(event)
      ||credential.test(text)||classifySensitivity({herWords:text}).sensitive){stats.excluded++;return false;}
    let observed=t;
    if(event.occurredAt!=null){
      try{observed=Math.min(t,toEpochMs(event.occurredAt));}catch{stats.excluded++;return false;}
    }
    if(observed+ttlMs<=t){stats.excluded++;return false;}
    const id='short_'+randomUUID();
    entries.set(id,{id,sessionId:event.sessionId,text,kind:event.kind??'message',origin:event.source??event.method,
      capturedAtMs:t,expiresAtMs:observed+ttlMs});
    stats.captured++;
    const owned=[...entries.values()].filter(x=>x.sessionId===event.sessionId);
    while(owned.length>perSession){entries.delete(owned.shift().id);stats.evicted++;}
    while(entries.size>maxEntries){entries.delete(entries.keys().next().value);stats.evicted++;}
    schedule(t);return true;
  }
  const view=(e,text)=>({id:e.id,text,kind:e.kind,origin:e.origin,capturedAt:new Date(e.capturedAtMs).toISOString(),
    expiresAt:new Date(e.expiresAtMs).toISOString()});
  function visible(entry,sessionId,blocked,sanitize){
    if(entry.sessionId!==sessionId)return null;
    if(blocked(entry.text)){entries.delete(entry.id);stats.discarded++;return null;}
    const text=sanitize(entry.text);
    if(typeof text!=='string'||!text.trim()||text.length>maxChars||blocked(text))return null;
    return view(entry,text);
  }
  function list({sessionId,query='',order='recent',limit=8,before=null,blocked=()=>false,sanitize=s=>s}={}){
    const t=sweep();if(closed||t===null)return {ok:false,code:'UNAVAILABLE'};
    if(!['attention','recent'].includes(order)||typeof query!=='string'||query.length>512||!Number.isInteger(limit)||limit<1||limit>32)return {ok:false,code:'INVALID'};
    // Pagination via an offset in current ephemeral candidate order; results
    // are a best-effort view, not a stable snapshot across evictions.
    if(before!==null&&(!Number.isInteger(before)||before<0||before>maxEntries))return {ok:false,code:'INVALID'};
    const matches=[];
    const cue=normalize(query).trim();
    for(const e of entries.values()){
      const item=visible(e,sessionId,blocked,sanitize);
      if(!item||cue&&!normalize(item.text).includes(cue))continue;
      matches.push(item);
    }
    // Map preserves insertion order. Legacy 'attention' is a recent alias.
    matches.reverse();
    const offset=before??0;
    schedule(t);
    return {ok:true,items:matches.slice(offset,offset+limit),total:matches.length,
      nextOffset:offset+limit<matches.length?offset+limit:null};
  }
  function get({sessionId,id,blocked=()=>false,sanitize=s=>s}={}){
    const t=sweep();if(closed||t===null)return null;
    const e=entries.get(id);return e?visible(e,sessionId,blocked,sanitize):null;
  }
  function discard(sessionId,id){
    const e=entries.get(id);if(!e||e.sessionId!==sessionId)return false;
    entries.delete(id);stats.discarded++;return true;
  }
  function clearSession(sessionId){let n=0;for(const [id,e] of entries)if(e.sessionId===sessionId){entries.delete(id);n++;}return n;}
  return Object.freeze({capture,list,get,discard,clearSession,clear,sweep,close(){closed=true;clear();},stats(){sweep();return {...stats,size:entries.size};}});
}
