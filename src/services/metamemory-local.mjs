// Trusted, fixed local worker path, bounded request and output, no shell.
// Worker receives only approved summaries and the verified thought cue.
import {spawn} from 'node:child_process';
import {isAbsolute,join} from 'node:path';
import {validAssociationPolicy,experimentalAssociation} from './metamemory-association-policy.mjs';
export function makeMetamemoryRank({modelDir,python='python3',timeoutMs=30000,associationPolicy='legacy'}){
 if(typeof modelDir!=='string'||!isAbsolute(modelDir)||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>45000||!validAssociationPolicy(associationPolicy))
   throw TypeError('absolute local model path, bounded timeout and known association policy required');
 const worker=join(import.meta.dirname,'asw_metamemory_worker.py');
 return async ({cue,rows,intent,openness,signal})=>{
   if(signal?.aborted||!['fact','association'].includes(intent)||!['strict','relaxed'].includes(openness)||
      typeof cue!=='string'||!cue.trim()||cue.length>512||!Array.isArray(rows)||!rows.length||rows.length>32||
      rows.some(r=>!r||typeof r.id!=='string'||!r.id.trim()||r.id.length>128||typeof r.text!=='string'||!r.text.trim()||r.text.length>512)||
      new Set(rows.map(r=>r.id)).size!==rows.length)return null;
   // Capture the vetted index-to-ID mapping before invoking the subprocess.
   const ids=rows.map(r=>r.id);
   const experimental=experimentalAssociation(associationPolicy,intent,openness);
   const payload=JSON.stringify({cue,docs:rows.map(r=>r.text),intent,openness});
   if(Buffer.byteLength(payload)>131072)return null;
   const result=await new Promise(resolve=>{
     let proc,timer,done=false,data='';
     function end(x){if(done)return;done=true;clearTimeout(timer);signal?.removeEventListener('abort',abort);resolve(x);}
     function abort(){proc?.kill('SIGKILL');end(null);}
     try{
       const cli=['-B',worker,modelDir];
       if(experimental)cli.push(associationPolicy);
       proc=spawn(python,cli,{stdio:['pipe','pipe','ignore'],windowsHide:true});
       timer=setTimeout(abort,timeoutMs);signal?.addEventListener('abort',abort,{once:true});
       if(signal?.aborted){abort();return;}
       proc.on('error',()=>end(null));proc.stdout.setEncoding('utf8');
       proc.stdout.on('data',x=>{data+=x;if(data.length>4096)abort();});
       proc.once('close',code=>{try{end(code===0?JSON.parse(data):null);}catch{end(null);}});
       proc.stdin.on('error',abort);proc.stdin.end(payload);
     }catch{abort();}
   });
   if(signal?.aborted||!result||typeof result!=='object'||Array.isArray(result)||Object.keys(result).length!==2||!Object.hasOwn(result,'tier')||!Object.hasOwn(result,'indices')||
     !Array.isArray(result.indices)||result.indices.some(i=>!Number.isSafeInteger(i)||i<0||i>=ids.length)||
     new Set(result.indices).size!==result.indices.length)return null;
   if(result.tier==='none'&&result.indices.length===0)return null;
   const valid=intent==='fact'?result.tier==='clear'&&result.indices.length>=1&&result.indices.length<=2:
     experimental?result.tier==='tentative'&&result.indices.length>=1&&result.indices.length<=2:
     (result.tier==='strong'||(openness==='relaxed'&&result.tier==='tentative'))&&result.indices.length===1;
   return valid?{tier:result.tier,ids:result.indices.map(i=>ids[i])}:null;
 };
}
