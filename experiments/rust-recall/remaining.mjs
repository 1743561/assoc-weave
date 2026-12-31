// Apache-2.0. Experimental only; synthetic inputs, no plugin or storage wiring.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';

const jsOnly = process.argv.includes('--js-only');
const url = new URL('./kernels.wasm',import.meta.url);
const wasm = jsOnly ? null : new WebAssembly.Instance(new WebAssembly.Module(readFileSync(url)),{}).exports;
const MAX = 8_000_000;
function invoke(kind,input,capacity) {
  capacity=Math.max(1,capacity);
  assert(input.length>0 && input.length<=MAX && capacity<=MAX,'experiment bounds');
  const p=wasm.alloc(input.length); let q=0;
  assert(p,'input allocation failed');
  try {
    q=wasm.alloc(capacity); assert(q,'output allocation failed');
    new Float64Array(wasm.memory.buffer,p,input.length).set(input);
    const n=wasm.run(kind,p,input.length,q,capacity);
    assert(n>=0 && n<=capacity,'kernel rejected input');
    return Array.from(new Float64Array(wasm.memory.buffer,q,n));
  } finally {
    if(q) {new Float64Array(wasm.memory.buffer,q,capacity).fill(0);wasm.dealloc(q,capacity);}
    new Float64Array(wasm.memory.buffer,p,input.length).fill(0);wasm.dealloc(p,input.length);
  }
}

// association-service.mjs draftCandidates: seed order then original edge order.
// Eligibility/seen-target rules stay in JS. Only enumerate eligible incidences.
function edgeOK(e,eligible) {
  return e && typeof e.fromRecordId==='string' && typeof e.toRecordId==='string'
    && e.fromRecordId!==e.toRecordId && eligible.has(e.fromRecordId) && eligible.has(e.toRecordId);
}
function graphOriginal({seeds,edges,eligible}) {
  const out=[];
  for(let i=0;i<seeds.length;i++) {
    for(let j=0;j<edges.length;j++) {
      const edge=edges[j];
      if(!edge || typeof edge!=='object')continue;
      if(edge.fromRecordId!==seeds[i] && edge.toRecordId!==seeds[i])continue;
      if(edgeOK(edge,eligible))out.push(i,j);
    }
  }
  return out;
}
function graphJS({seeds,edges,eligible}) {
  const lookup=new Map(seeds.map((s,i)=>[s,i]));
  const buckets=seeds.map(()=>[]);
  for(let j=0;j<edges.length;j++){
    const e=edges[j];if(!edgeOK(e,eligible))continue;
    const a=lookup.get(e.fromRecordId),b=lookup.get(e.toRecordId);
    if(a!==undefined)buckets[a].push(j);
    if(b!==undefined)buckets[b].push(j);
  }
  const out=[];
  for(let i=0;i<buckets.length;i++)for(const j of buckets[i])out.push(i,j);
  return out;
}
function graphRust({seeds,edges,eligible}) {
  const lookup=new Map(seeds.map((s,i)=>[s,i]));
  const a=new Float64Array(2+edges.length*2);a[0]=seeds.length;a[1]=edges.length;
  a.fill(-1,2);
  for(let j=0;j<edges.length;j++){
    const e=edges[j];if(!edgeOK(e,eligible))continue;
    a[2+j*2]=lookup.get(e.fromRecordId)??-1;
    a[3+j*2]=lookup.get(e.toRecordId)??-1;
  }
  return invoke(1,a,4*edges.length);
}

// recall-service.mjs: weighted lexical relevance, NOT embedding/cosine.
// Inputs are already hard-filtered, with normalized numerical fields; the
// real term matcher, authorization, scope, DNM, tombstone and TTL stay in JS.
function originalScore(r,total,strongCue){
  const matched=r.weights;
  if(matched.length===0)return null;
  const matchedWeight=matched.reduce((sum,weight)=>sum+weight,0);
  const relevance=Math.min(1,matchedWeight/total);
  const strong=strongCue || matched.some(weight=>weight>=2.2) || (matched.length>=3&&relevance>=0.5);
  if(r.dormant&&!strong)return null;
  let score=(0.60*relevance+0.22*r.importance+0.18*r.strength)*r.affinity;
  if(r.dormant)score*=0.3;
  if(r.window)score+=0.03;
  return {relevance,score};
}
function optimizedScore(r,total,strongCue){
  let sum=0,strong=strongCue;
  for(const w of r.weights){sum+=w;strong=strong||w>=2.2;}
  const relevance=Math.min(1,sum/total);
  if(!r.weights.length||(r.dormant&&!strong&&!(r.weights.length>=3&&relevance>=0.5)))return null;
  let score=(0.60*relevance+0.22*r.importance+0.18*r.strength)*r.affinity;
  if(r.dormant)score*=0.3;
  if(r.window)score+=0.03;
  return {relevance,score};
}
function cmp(a,b){
  return b.score-a.score || b.strength-a.strength || b.importance-a.importance
    || (a.createdAt<b.createdAt?-1:a.createdAt>b.createdAt?1:0)
    || (a.id<b.id?-1:a.id>b.id?1:0) || a.i-b.i;
}
function resultRow(r,i,v){return {i,id:r.id,createdAt:r.createdAt,strength:r.strength,importance:r.importance,...v};}
function allScores({rows,total,strongCue,k}) {
  const ranked=[];let count=0;
  rows.forEach((r,i)=>{const v=originalScore(r,total,strongCue);if(v){count++;ranked.push(resultRow(r,i,v));}});
  return {count,hits:ranked.sort(cmp).slice(0,k)};
}
function topScores(rows,k,get){
  let count=0;const hits=[];
  for(let i=0;i<rows.length;i++){
    const v=get(rows[i],i);if(!v)continue;
    count++;const row=resultRow(rows[i],i,v);
    if(!k || (hits.length===k&&cmp(row,hits[k-1])>=0))continue;
    let lo=0,hi=hits.length;
    while(lo<hi){const mid=(lo+hi)>>1;if(cmp(hits[mid],row)<=0)lo=mid+1;else hi=mid;}
    hits.splice(lo,0,row);if(hits.length>k)hits.pop();
  }
  return {count,hits};
}
function scoreJS({rows,total,strongCue,k}){
  return topScores(rows,k,r=>optimizedScore(r,total,strongCue));
}
function scoreRust({rows,total,strongCue,k}){
  const a=new Float64Array(3+rows.reduce((s,r)=>s+6+r.weights.length,0));
  a[0]=rows.length;a[1]=total;a[2]=+strongCue;let p=3;
  for(const r of rows){
    a[p++]=r.weights.length;a[p++]=+r.dormant;a[p++]=+r.window;
    a[p++]=r.importance;a[p++]=r.strength;a[p++]=r.affinity;
    a.set(r.weights,p);p+=r.weights.length;
  }
  const values=invoke(2,a,rows.length*2);
  return topScores(rows,k,(_,i)=>Number.isNaN(values[2*i])?null:{relevance:values[2*i],score:values[2*i+1]});
}

// consolidate-service.mjs applyMerge: preserve survivor evidence order, then
// append each previously unseen member evidence, first occurrence wins.
// No transaction, no record writes, no automatic merge, no original text.
function unionOriginal(groups){
  const initial=groups[0]??[];
  const keep=new Set(initial),out=[...initial];
  for(let i=1;i<groups.length;i++)for(const id of groups[i]){
    if(keep.has(id))continue;keep.add(id);out.push(id);
  }
  return out;
}
function unionJS(groups){
  const out=[...(groups[0]??[])],seen=new Set(out);
  for(let i=1;i<groups.length;i++){
    const row=groups[i];
    for(let j=0;j<row.length;j++){
      const before=seen.size;seen.add(row[j]);if(seen.size!==before)out.push(row[j]);
    }
  }
  return out;
}
function unionRust(groups){
  const strings=[],lookup=new Map();
  const a=new Float64Array(2+groups.reduce((s,g)=>s+g.length,0));let p=2;
  for(const g of groups)for(const id of g){
    let v=lookup.get(id);
    if(v===undefined){v=strings.length;lookup.set(id,v);strings.push(id);}
    a[p++]=v;
  }
  a[0]=strings.length;a[1]=groups[0]?.length??0;
  return invoke(3,a,p-2).map(i=>strings[i]);
}

// NEW research-only cluster proposals, not present in plugin. Each pair is
// an explicit pre-approved synthetic adjacency, same partition. We never
// infer merge authorization transitively or emit/execute a merge plan.
function allowed({n,partitions,pairs}){
  return pairs.filter(([a,b])=>Number.isInteger(a)&&Number.isInteger(b)&&a>=0&&b>=0&&a<n&&b<n&&partitions[a]===partitions[b]);
}
function clusterOriginal(data){
  const {n}=data,adj=Array.from({length:n},()=>[]);
  for(const [a,b] of allowed(data)){adj[a].push(b);adj[b].push(a);}
  const label=Array(n).fill(-1);
  for(let i=0;i<n;i++){
    if(label[i]!==-1)continue;const todo=[i];label[i]=i;
    while(todo.length){
      const p=todo.pop();
      for(const q of adj[p])if(label[q]===-1){label[q]=i;todo.push(q);}
    }
  }
  return label;
}
function clusterJS(data){
  const {n}=data,parent=Int32Array.from({length:n},(_,i)=>i),min=parent.slice(),size=new Int32Array(n).fill(1);
  function root(i){while(i!==parent[i]){parent[i]=parent[parent[i]];i=parent[i];}return i;}
  for(const [a,b] of allowed(data)){
    let x=root(a),y=root(b);if(x===y)continue;
    if(size[x]<size[y])[x,y]=[y,x];
    parent[y]=x;size[x]+=size[y];min[x]=Math.min(min[x],min[y]);
  }
  return Array.from(parent,(_,i)=>min[root(i)]);
}
function clusterRust(data){
  const edges=allowed(data),a=new Float64Array(1+edges.length*2);a[0]=data.n;
  for(let i=0;i<edges.length;i++){a[1+2*i]=edges[i][0];a[2+2*i]=edges[i][1];}
  return invoke(4,a,data.n);
}

let state=0x19412a;
function rand(max){state^=state<<13;state^=state>>>17;state^=state<<5;return (state>>>0)%max;}
function graphData(n,e,s,scope='synthetic'){
  const ids=Array.from({length:n},(_,i)=>scope+'-'+i);
  const eligible=new Set(ids),seeds=ids.slice(0,Math.min(s,n));
  const pick=()=>rand(13)===0?'external-workspace':ids[rand(Math.max(1,n))];
  const edges=Array.from({length:e},()=>rand(25)===0?null:{fromRecordId:pick(),toRecordId:pick()});
  // Include duplicate/reverse/self edges, dangling and off-scope endpoints.
  return {seeds,edges,eligible};
}
function scoreData(n,k){
  const base=[0.8,1,1.1,1.4,2.2,2.6,0.5];
  const rows=Array.from({length:n},(_,i)=>({
    id:'synthetic-'+i,createdAt:'2026-01-'+String(1+rand(28)).padStart(2,'0'),
    weights:Array.from({length:rand(12)},()=>base[rand(base.length)]),
    strength:rand(11)/10,importance:rand(11)/10,
    affinity:[0.6,0.7,0.8,1,1.05,1.1,1.15,1.25][rand(8)],
    dormant:rand(5)===0,window:rand(7)===0,
  }));
  return {rows,total:12.5,strongCue:rand(2)===0,k};
}
function unionData(n,scope='synthetic'){
  const groups=[];for(let i=0;i<n;i+=10)groups.push(Array.from({length:Math.min(10,n-i)},()=>scope+'-'+rand(Math.max(1,Math.floor(n/2)))));
  return groups;
}
function clusterData(n,e){
  const partitions=Array.from({length:n},(_,i)=>i%5);
  const pairs=Array.from({length:e},()=>{
    const a=rand(Math.max(1,n));
    let b=rand(Math.max(1,n)); if(rand(4)!==0)b=b-b%5+a%5;
    return [a,b];
  });
  return {n,partitions,pairs};
}
const specs=[
  {name:'association_graph',orig:graphOriginal,opt:graphJS,rs:graphRust,random:()=>graphData(rand(70),rand(200),rand(30),'fish-'+rand(7)),work:n=>graphData(n,n*4,Math.min(n,Math.max(5,Math.floor(n/100))))},
  {name:'recall_weighted_score',orig:allScores,opt:scoreJS,rs:scoreRust,random:()=>scoreData(rand(120),rand(51)),work:n=>scoreData(n,50)},
  {name:'consolidate_evidence_union',orig:unionOriginal,opt:unionJS,rs:unionRust,random:()=>unionData(rand(250),'fish-'+rand(7)),work:n=>unionData(n)},
  {name:'new_cluster_candidates',orig:clusterOriginal,opt:clusterJS,rs:clusterRust,random:()=>clusterData(rand(75),rand(200)),work:n=>clusterData(n,n*4)}
];
function check(spec,data){
  const want=spec.orig(data);
  assert.deepEqual(spec.opt(data),want,spec.name+' optimized JS mismatch');
  if(!jsOnly)assert.deepEqual(spec.rs(data),want,spec.name+' Rust mismatch');
  return want;
}
const explicit=[
  {seeds:['a','b'],eligible:new Set(['a','b','c']),edges:[{fromRecordId:'b',toRecordId:'a'},null,{fromRecordId:'a',toRecordId:'c'},{fromRecordId:'a',toRecordId:'a'},{fromRecordId:'a',toRecordId:'other'},{fromRecordId:'b',toRecordId:'a'}]},
  {rows:[0,1,2,3].map(i=>({id:'same',createdAt:'2026-01-01',weights:i===0?[]:[2.2],strength:0.5,importance:0.5,affinity:1,dormant:i%2===0,window:false})),total:2.2,strongCue:false,k:50},
  [['x','x','空'],['x','fish','空'],[],['fish','y']],
  {n:6,partitions:[0,1,0,1,0,1],pairs:[[0,2],[2,4],[1,3],[4,5],[5,5],[-1,0],[0,9]]}
];
for(let i=0;i<specs.length;i++){
  const s=specs[i];check(s,explicit[i]);
  for(let j=0;j<300;j++)check(s,s.random());
  // repeated cross-batch calls, including empty and differently partitioned data
  for(let j=0;j<50;j++){check(s,s.random());check(s,s.random());}
  console.log('PARITY '+s.name+': 401 batches '+(jsOnly?'JS-only':'JS/optimized JS/Rust exact agreement'));
}
for(let i=0;i<100;i++)check(specs[1],scoreData(rand(120),120));
console.log("EXTRA score parity: 100 all-hit batches (including every eligible score and rank)");
if(jsOnly)process.exit(0);
console.log('WASM bytes: '+readFileSync(url).length+'; Node '+process.version+' '+process.platform+'/'+process.arch);
function median(v){return [...v].sort((a,b)=>a-b)[Math.floor(v.length/2)];}
const round=v=>+v.toFixed(3);
for(const spec of specs){
  const stats=[];
  for(const size of [100,1000,10000,50000]){
    const data=spec.work(size),expected=check(spec,data),fns=[spec.orig,spec.opt,spec.rs],times=[[],[],[]];
    for(let i=0;i<2;i++)for(const f of fns)f(data);
    for(let i=0;i<5;i++)for(let j=0;j<3;j++){
      const k=(i+j)%3,start=performance.now(),out=fns[k](data);
      times[k].push(performance.now()-start);assert.deepEqual(out,expected);
    }
    const [orig,opt,rs]=times.map(median);
    const row={module:spec.name,size,originalJsMs:round(orig),optimizedJsMs:round(opt),rustWasmMs:round(rs),optimizedVsOriginal:round(orig/opt),rustVsOptimized:round(opt/rs)};
    stats.push({size,ratio:opt/rs});console.log(JSON.stringify(row));
  }
  console.log('GATE '+spec.name+': '+(stats.filter(x=>x.size>=10000).every(x=>x.ratio>=1.10)?'PASS':'HOLD')+' (Rust must beat optimized JS by >=10% on BOTH large sizes)');
}
console.log('NO RELEASE: synthetic kernel tests only. Existing policy, identity, filtering, database, evidence, audit and rollback remain untouched. Cluster proposals are a new research prototype, not a production feature.');
