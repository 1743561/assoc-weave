/**
 * Phase 3 experiment: volatile, per-handle/session working buffer and
 * optional fictional Fish attention preferences. Never a canonical store,
 * scorer of memory worth, user personality inference, or automatic write.
 */
import { randomUUID } from 'node:crypto';
import { classifySensitivity } from './sensitive-card.mjs';
import { toEpochMs } from '../core/time.mjs';

export const ATTENTION_TRAITS = Object.freeze(['exploration','structure','connection','creation']);
const TOPIC_CUES = Object.freeze({
  exploration: ['探索','发现','原理','好奇','实验','化石','珊瑚','星空','海豚'],
  structure: ['计划','步骤','清单','进度','整理','任务','代码','方案','核对'],
  connection: ['陪伴','朋友','分享','共同','交流','礼物','问候','一起'],
  creation: ['绘画','设计','创作','故事','色彩','音乐','画面','雕塑'],
});
const DEFAULTS = Object.freeze({ ttlMs:24*60*60*1000, perSession:64, maxEntries:256, maxChars:4096 });
const normalize = s => typeof s==='string' ? s.normalize('NFKC').toLowerCase() : '';
const clampInt = (v, d, lo, hi) => Number.isInteger(v) && v>=lo && v<=hi ? v : d;
const neutralTraits=()=>Object.fromEntries(ATTENTION_TRAITS.map(k=>[k,0.5]));

export function normalizeFishPersonality(raw) {
  if(raw==null) return Object.freeze({label:'中性',traits:Object.freeze(neutralTraits()),configured:false});
  if(typeof raw!=='object'||Array.isArray(raw)) throw TypeError('Fish personality must be an object');
  const label=typeof raw.label==='string'&&raw.label.trim()?raw.label.trim().slice(0,60):'自定义';
  if(raw.traits!=null&&(typeof raw.traits!=='object'||Array.isArray(raw.traits))) throw TypeError('Fish personality traits must be an object');
  const traits=neutralTraits();
  for(const [trait,value] of Object.entries(raw.traits??{})){
    if(!ATTENTION_TRAITS.includes(trait)||typeof value!=='number'||!Number.isFinite(value)||value<0||value>1) throw TypeError('Invalid fictional attention trait: '+trait);
    traits[trait]=value;
  }
  return Object.freeze({label,traits:Object.freeze(traits),configured:true});
}
/** Trusted host configuration only; exact Fish identity, no wildcard or owner label inference. */
export function compileFishPersonalities(rows=[]){
  if(!Array.isArray(rows)) throw TypeError('personalityProfiles must be an array');
  const map=new Map();
  for(const row of rows){
    if(!row||typeof row.id!=='string'||!row.id.startsWith('dsh-fish:')||typeof row.ownerId!=='string'||!row.ownerId.trim()) throw TypeError('Fish profile requires exact id and ownerId');
    const key=JSON.stringify([row.id,row.ownerId]);
    if(map.has(key))throw TypeError('Duplicate Fish personality identity');
    map.set(key,normalizeFishPersonality(row));
  }
  return (id,ownerId)=>map.get(JSON.stringify([id,ownerId]))??normalizeFishPersonality(null);
}
export function attentionTopics(text){
  const s=normalize(text);
  return ATTENTION_TRAITS.filter(k=>TOPIC_CUES[k].some(cue=>s.includes(cue)));
}
export function personalityAttention(profile,topics){
  if(!topics.length)return .5;
  return topics.reduce((n,k)=>n+(profile.traits[k]??.5),0)/topics.length;
}

// Additional common credential markers. It is a conservative heuristic,
// not a promise that all sensitive information is recognizable.
const credential = /(?:密码|密钥|验证码|私钥|银行卡号|password|api[ _-]?key|access[ _-]?token|-----begin [a-z ]*private key)/iu;
const safeKind = new Set(['told','heard','voice','utterance','answer','reunion','refusal','revise','narration','scene','dream','mood','message']);
function allowedOrigin(event){
  if(event.method==='ingest')return true;
  return event.method==='project'&&safeKind.has(event.kind)
    && (event.source==null||['told','inferred','imagined'].includes(event.source));
}
export function createShortTermMemory({now,profile=normalizeFishPersonality(null),limits={}}={}){
  const ttlMs=clampInt(limits.ttlMs,DEFAULTS.ttlMs,1000,48*60*60*1000);
  const perSession=clampInt(limits.perSession,DEFAULTS.perSession,1,256);
  const maxEntries=clampInt(limits.maxEntries,DEFAULTS.maxEntries,1,1024);
  const maxChars=clampInt(limits.maxChars,DEFAULTS.maxChars,64,8192);
  const entries=new Map();
  const useTimer=now===undefined;
  let timer=null, closed=false, lastObserved=-Infinity, nextSeq=0;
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
      capturedAtMs:t,expiresAtMs:observed+ttlMs,seq:++nextSeq,topics:attentionTopics(text)});
    stats.captured++;
    const owned=[...entries.values()].filter(x=>x.sessionId===event.sessionId);
    while(owned.length>perSession){entries.delete(owned.shift().id);stats.evicted++;}
    while(entries.size>maxEntries){entries.delete(entries.keys().next().value);stats.evicted++;}
    schedule(t);return true;
  }
  const view=(e,text)=>({id:e.id,text,kind:e.kind,origin:e.origin,capturedAt:new Date(e.capturedAtMs).toISOString(),
    expiresAt:new Date(e.expiresAtMs).toISOString(),topics:[...attentionTopics(text)]});
  function visible(entry,sessionId,blocked,sanitize){
    if(entry.sessionId!==sessionId)return null;
    if(blocked(entry.text)){entries.delete(entry.id);stats.discarded++;return null;}
    const text=sanitize(entry.text);
    if(typeof text!=='string'||!text.trim()||text.length>maxChars||blocked(text))return null;
    return view(entry,text);
  }
  function list({sessionId,query='',order='attention',limit=8,before=null,blocked=()=>false,sanitize=s=>s}={}){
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
      const attention=personalityAttention(profile,item.topics);
      matches.push({item,score:attention,seq:e.seq});
    }
    matches.sort((a,b)=>order==='attention'?(b.score-a.score||b.seq-a.seq):b.seq-a.seq);
    const offset=before??0;
    const slice=matches.slice(offset,offset+limit);
    schedule(t);
    return {ok:true,items:slice.map(x=>({...x.item,attentionHint:x.score})),total:matches.length,nextOffset:offset+limit<matches.length?offset+limit:null,profile,
      note:'虚拟性格只调整关注顺序；可使用 recent 或主动选择任意候选。不是记忆价值判断。'};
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
  return Object.freeze({capture,list,get,discard,clearSession,clear,sweep,close(){closed=true;clear();},profile,stats(){sweep();return {...stats,size:entries.size};}});
}
