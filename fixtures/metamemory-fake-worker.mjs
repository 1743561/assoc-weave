#!/usr/bin/env node
// Synthetic test process only. No network, file reads or writes.
let data=''; process.stdin.setEncoding('utf8'); process.stdin.on('data',s=>data+=s);
process.stdin.on('end',()=>{
 const p=JSON.parse(data),args=process.argv.slice(2);
 if(args.length<3||args[0]!=='-B'||!args[1].endsWith('/asw_metamemory_worker.py')||args[2]!=='/synthetic-asw-model'||Object.keys(p).sort().join(',')!=='cue,docs,intent,openness'||p.docs.some(s=>s.includes('approved-')))process.exit(7);
 const mode=args[3];if(mode!==undefined&&mode!=='r03g')process.exit(10);
 if(p.cue==='invalid-output')return console.log(JSON.stringify({tier:'tentative',indices:[0,1],extra:'forged'}));
 if(p.cue==='invalid-indices')return console.log(JSON.stringify({tier:'tentative',indices:[0,2]}));
 if(p.cue==='duplicates')return console.log(JSON.stringify({tier:'tentative',indices:[0,0]}));
 if(p.cue==='forged-strong')return console.log(JSON.stringify({tier:'strong',indices:[0,1]}));
 if(p.cue==='float')return console.log(JSON.stringify({tier:'tentative',indices:[0.5]}));
 if(p.intent==='fact'){if(mode)process.exit(8);return console.log(JSON.stringify({tier:'clear',indices:[0,1]}));}
 if(p.openness==='strict'){if(mode)process.exit(9);return console.log(JSON.stringify({tier:'strong',indices:[0]}));}
 return console.log(JSON.stringify({tier:'tentative',indices:mode==='r03g'?[1,0]:[0]}));
});
