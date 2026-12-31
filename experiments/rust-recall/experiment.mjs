/** Isolated experiment, never loaded by the plugin. Run after compiling matcher.wasm. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { extractIndexTerms } from '../../src/indexer/indexer.mjs';
import { extractCueTerms } from '../../src/services/recall-service.mjs';

const wasmPath = new URL('./matcher.wasm', import.meta.url);
const wasm = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(wasmPath)), {}).exports;
const normalize = value => typeof value === 'string' ? value.normalize('NFKC').toLowerCase() : '';
const textOf = record => `${normalize(record.gist)} ${normalize(record.herWords)}`;
const MAX_BYTES = 33_554_432;
const MAX_DOCS = 100_000;
const MAX_TERM_UNITS = 65_536;

// Actual reference operation from indexer/recall/association, retaining the
// original term order and duplicates. Native JS includes is not reimplemented.
export function jsMatch(texts, terms) {
  return texts.map(haystack => terms.filter(term => haystack.includes(term)));
}

// Returns only matching term arrays; no writes, no metadata, no network.
// Production must still filter authorization, scope, DNM, tombstones and TTL
// before passing a batch here. Unicode normalization is deliberately unchanged.
export function wasmMatch(texts, terms) {
  if (terms.length > 64 || texts.length > MAX_DOCS || terms.reduce((n,t)=>n+t.length,0)>MAX_TERM_UNITS) return jsMatch(texts,terms);
  if (texts.length === 0) return [];
  if (terms.length === 0) return texts.map(()=>[]);
  const values = [...terms, ...texts];
  const byteSize = values.reduce((sum, value) => sum + 4 + value.length * 2, 8);
  if (byteSize > MAX_BYTES) return jsMatch(texts,terms);
  const inPtr = wasm.alloc(byteSize);
  let outPtr;
  try {
    outPtr = wasm.alloc(texts.length * 8);
    // Wasm memory growth invalidates the previous buffer: take the view only
    // after both allocations, and re-read it after the Rust call.
    const data = new DataView(wasm.memory.buffer, inPtr, byteSize);
    data.setUint32(0, terms.length, true);
    data.setUint32(4, texts.length, true);
    let offset = 8;
    for (const value of values) {
      data.setUint32(offset, value.length, true); offset += 4;
      for (let i=0; i<value.length; i++,offset+=2) data.setUint16(offset,value.charCodeAt(i),true);
    }
    const status=wasm.match_batch(inPtr,byteSize,outPtr,texts.length*8);
    if (status !== 0) throw new Error(`wasm match error: ${status}`);
    const out = new DataView(wasm.memory.buffer,outPtr,texts.length*8);
    return texts.map((_,i)=>{
      const low=out.getUint32(i*8,true), high=out.getUint32(i*8+4,true);
      return terms.filter((_,j)=>j<32 ? (low & (1<<j)) !== 0 : (high & (1<<(j-32))) !== 0);
    });
  } finally {
    if (outPtr !== undefined) wasm.dealloc(outPtr,texts.length*8);
    wasm.dealloc(inPtr,byteSize);
  }
}

let seed=0x5120f15;
function rand(max) { seed=(Math.imul(seed,1664525)+1013904223)>>>0; return seed%max; }
let cases=0, comparisons=0;
function check(texts,terms) {
  assert.deepEqual(wasmMatch(texts,terms),jsMatch(texts,terms));
  cases++; comparisons+=texts.length*terms.length;
}
const alpha=['中文','记忆','雨','你好','🍵','🌧️','a','b','A','abc','İ','É','e\u0301','\uD800','\uDC00','\u0000','ﬃ','𠀀','＋',' ', 'ß'];
function randomText(n) { return Array.from({length:n},()=>alpha[rand(alpha.length)]).join(''); }
check(['','a','aba','aaa','ab','ba','a\u0000b','🍵','\uD83C','\uDF75'],['','a','ab','ba','a','aa','\u0000','🍵','\uD83C','\uDF75']);
check(['','x'],[]); check([],['x']);
check(['t63 t32 t31 t0'],Array.from({length:64},(_,i)=>`t${i}`));
check(['t69 t0'],Array.from({length:70},(_,i)=>`t${i}`));
for (let i=0;i<350;i++) {
  const texts=Array.from({length:rand(40)+1},()=>randomText(rand(70)));
  const terms=Array.from({length:rand(64)+1},()=>rand(2) ? randomText(rand(5)) : texts[rand(texts.length)].slice(rand(8),rand(20)));
  check(texts,terms);
  if(i%5===0)check(texts.map(normalize), terms.map(normalize));
}
for(const cue of ['咖啡店 雨天 往事 回忆','曾经聊过的桂花乌龙 what was that coffee','Ｆｉｓｈ 记忆 🌧️ 任务','𠀀 𠮷野家 Éclair']) {
  const records=Array.from({length:160},()=>({gist:randomText(30),herWords:cue.slice(rand(cue.length))}));
  for(const extractor of [extractIndexTerms,extractCueTerms]) {
    const terms=extractor(cue), texts=records.map(textOf);
    check(texts,terms.map(t=>t.term));
    // Preserve weighted relevance, dormant strong-cue and ranking semantics.
    const rank=matched=>matched.map((row,i)=>{
      const hits=terms.filter(t=>row.includes(t.term));
      const total=terms.reduce((s,t)=>s+t.weight,0);
      const weight=hits.reduce((s,t)=>s+t.weight,0);
      const relevance=total>0?Math.min(1,weight/total):0;
      const strength=(i%11)/10, importance=(i%7)/6;
      const dormant=i%5===0, strong=hits.some(t=>t.weight>=2.2)||(hits.length>=3&&relevance>=0.5);
      const score=(.6*relevance+.22*importance+.18*strength)*(dormant?.3:1);
      return {i,score,relevance,eligible:hits.length>0&&(!dormant||strong)};
    }).filter(r=>r.eligible).sort((a,b)=>b.score-a.score||a.i-b.i);
    assert.deepEqual(rank(wasmMatch(texts,terms.map(t=>t.term))),rank(jsMatch(texts,terms.map(t=>t.term))));
  }
}
// Repeated calls with varying sizes detect stale memory views and cross-batch
// results. No shared history: each matcher constructs its own transient trie.
for(let i=0;i<120;i++)check([`fish-${i}`,`other-${i-1}`],[`fish-${i}`,`other-${i}`,`fish-${i-1}`]);
console.log(`PARITY PASS: ${cases} batches, ${comparisons} substring comparisons; UTF-16/Unicode, duplicates, empty, 64-bit boundary, scoring and batch isolation.`);
console.log(`WASM artifact: ${readFileSync(wasmPath).length} bytes; Node ${process.version}; ${process.platform}/${process.arch}`);

function median(numbers){return [...numbers].sort((a,b)=>a-b)[Math.floor(numbers.length/2)];}
function timed(fn){const start=performance.now();const result=fn();return [performance.now()-start,result];}
const vocab=['咖啡','雨天','海边','桂花','乌龙','电影','小说','散步','生活','朋友','记忆','春天','城市','music','coffee','garden','river','fish','ocean','coding','rust','weekend','memory','forest','letter','mountain','tea','sunlight','moon','night','flower','station','book','story','park','space','work','home','dream','blue','green','orange','cloud','snow','piano','lake','quiet','warm'];
const results=[];
for(const size of [100,1000,10000,50000])for(const termCount of [8,48]) {
  const terms=vocab.slice(0,termCount);
  const texts=Array.from({length:size},(_,i)=>textOf({gist:Array.from({length:12},()=>vocab[rand(vocab.length)]).join(' '),herWords:`synthetic-${i} ${randomText(12)}`}));
  const expected=jsMatch(texts,terms);
  assert.deepEqual(wasmMatch(texts,terms),expected);
  // Warm each implementation; alternate order to reduce drift. Full API
  // timings include allocation, UTF-16 serialization and result decoding.
  for(let i=0;i<2;i++){jsMatch(texts,terms);wasmMatch(texts,terms);}
  const js=[],rs=[];
  for(let i=0;i<5;i++){
    const order=i%2?[[wasmMatch,rs],[jsMatch,js]]:[[jsMatch,js],[wasmMatch,rs]];
    for(const [fn,arr] of order){const [ms,out]=timed(()=>fn(texts,terms));arr.push(ms);assert.deepEqual(out,expected);}
  }
  const jsMs=median(js), wasmMs=median(rs);
  const item={size,termCount,jsMs:+jsMs.toFixed(3),wasmMs:+wasmMs.toFixed(3),speedup:+(jsMs/wasmMs).toFixed(3)};
  results.push(item);console.log(JSON.stringify(item));
}
const large=results.filter(r=>r.size>=10000);
const eligible=large.every(r=>r.speedup>=1.10);
console.log(`PERFORMANCE GATE: ${eligible?'PASS':'HOLD'} (all large workloads require >=1.10x; smaller workloads not proposed for replacement).`);
console.log('NO RELEASE: production wiring, full plugin regression, real host and privacy checks are a separate gate even if performance passes.');
