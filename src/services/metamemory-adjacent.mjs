const segmenter=new Intl.Segmenter('zh',{granularity:'word'});
const stop=new Set('今天 昨天 明天 晚上 时候 上次 这次 一起 自己 已经 准备 那个 这个 我们 还是 可以 以前'.split(' '));
const norm=s=>s.normalize('NFKC').toLowerCase().trim();
export function terms(s){
  return new Set([...segmenter.segment(norm(s))]
    .filter(x=>x.isWordLike&&[...x.segment].length>=2&&!stop.has(x.segment))
    .map(x=>x.segment));
}

const reference=/那里|那儿|那边|那次|那天|那件事|那个地方|刚才那个|同一个地方|上次那个|那一回|那封信|那张照片|这件事/u;
const bare=/^(?:还记得|记得|想起|再说说|聊聊|说说|想再去|就去|还是)?(?:那件事|那次|那天|那儿|那里|那边|那个地方|刚才那个|那一回|上次那个|这件事)(?:呢|吗|吧|呀|啊|嘛)?[？?。！!]*$/u;
const clarify=/^(?:我指的是|我说的是|我是说|具体是|具体指|刚才说的是|指的是|就是指|说的是)[，,：:\s]*/u;
const correction=/^(?:我)?(?:刚才|刚)?(?:说错|说反|讲反|讲错|记错|弄错|弄反|更正一下|不对)(?:了|啦|咯)?[，,：:\s]*(?:我指的是|我说的是|应该[是在]|其实是|是)?/u;
const contrast=/^(?:我指的|我说的)?不是[^，,。！？]{1,36}[，,]\s*(?:而是|是|应该是)/u;
const cancel=/^(?:算了|别提了|忘掉刚才|别再提|撤回|先不聊|不用想了|不要回忆|不是这个意思)/u;
const reset=/换个话题|另外一件事|说点别的|先不说|不聊这个|话说回来|顺便问|再说别的/u;
const denial=/没(?:有)?(?:说|打算|想|要|让|提过|答应|计划)|(?:并|才|可)不(?:是|想|打算|要|会)|无意|从未说/u;
const unsafe=/不想|不愿|不去|别去|不要|没去|从未|没有|不是|并非|不记得|不再|拒绝|取消|误会|忘掉|或者|还是去|二选一|坏了|断了|松了|维修|故障|收费|邮费|价格|多少钱|开胶|施工|停业|不打算|改期|改天|延期|暂停/u;
// A location must not make a different action look similar. Refuse
// unsupported or multi-activity fragments rather than borrow an activity.
const actions=[
  /散步|遛弯|走走|漫步/u, /拍照|拍摄|拍.*照片|快门|留影/u,
  /浇水|补水|浇花|补点水/u, /描绘|画画|画了|作画|绘制|画笔/u,
  /练琴|弹琴|弹奏|练习钢琴/u, /写信|寄信|寄.*信|寄.*明信片/u,
  /看星|观星|观测/u, /下厨|做饭|烧菜/u, /整理|归类|放回/u,
  /午睡|午休|打盹|眯一会/u, /接人|接站|迎接/u, /听雨|雨声|听.*雨点/u,
];
function action(s){
  const found=actions.filter(re=>re.test(s));
  return found.length===1?found[0]:null;
}
const clean=s=>s.normalize('NFKC').trim();
const ambiguous=/[或、]|还是.{1,8}[？?]/u;

// Resolve one source at a time. An ordinary later remark never supplies
// context. The host must have already observed a clarification or correction.
export function resolveTurn({previous='',focus,following=''},rows,rank,encode){
  const split=s=>clean(s).split(/[。！？!?；;\n]+/u).map(x=>x.trim()).filter(Boolean);
  // Prefer the final sentence, unless it is a correction of its predecessor.
  const parts=split(focus);
  if(!parts.length)return null;
  const last=parts.at(-1);
  const followUp=parts.length>1&&(contrast.test(last)||correction.test(last)||clarify.test(last)||cancel.test(last));
  const i=parts.length-(followUp?2:1);
  const q=parts[i],prev=parts[i-1]??split(previous).at(-1)??'';
  const next=parts[i+1]??split(following)[0]??'';
  if(cancel.test(next)||cancel.test(q)||denial.test(q)||denial.test(next))return null;
  if(/^不是/u.test(next)&&!contrast.test(next))return null;
  const fix=contrast.test(next)||correction.test(next),clarified=clarify.test(next);
  const linked=reference.test(q)||/^(?:也|想|想再|还想|再)?(?:去)?(?:散步|遛弯|拍照|练琴|浇花|写信)(?:吧|呢|吗)?$/u.test(q);
  if(!linked&&!fix&&!clarified)return rank(q,rows,encode);
  if(reset.test(q)||unsafe.test(q)||ambiguous.test(q))return null;
  const hint=fix?next.replace(contrast,'').replace(correction,''):clarified?next.replace(clarify,''):prev;
  if(!hint||hint.length>160||q.length>256||reset.test(hint)||unsafe.test(hint)||denial.test(hint)||
      ambiguous.test(hint)||cancel.test(hint))return null;

  // Identify discriminating terms in the already-authorized candidates.
  const tokens=terms(hint);
  const anchors=rows.map(row=>[row,[...terms(row.text)].filter(w=>tokens.has(w))]);
  const useful=anchors.map(([row,words])=>[row,words.filter(w=>
    !anchors.some(([other,keys])=>other.id!==row.id&&keys.includes(w)))])
    .filter(([,keys])=>keys.length);
  if(useful.length!==1)return null;
  const [[row,keys]]=useful;
  const fragment=bare.test(q)?hint:q;
  const activity=action(fragment);
  if(!activity||activity!==action(row.text))return null;
  if(actions.some(re=>re!==activity&&re.test(hint)))return null;
  const cue=bare.test(q)?hint:q+' '+keys.join(' ');
  if(cue.length>512)return null;
  // Never let a location match alone override the activity check.
  return rank(cue,[row],encode,{comparisonRows:rows,groundedId:row.id});
}

export function freezeTurns(ids){
  if(!Array.isArray(ids)||ids.length>32||
      ids.some(x=>x!==null&&(typeof x!=='string'||!x.trim()||x.length>128)))throw TypeError('Invalid turn window');
  const present=ids.filter(x=>x!==null);
  if(new Set(present).size!==present.length)throw TypeError('Duplicate turn');
  return Object.freeze([...ids]);
}

// Trusted host supplies an ordered contiguous slice, with nulls marking
// skipped/foreign turns. Also verify adjacency in the newest-first buffer.
export function adjacentWindow(ids,id,buffer,scope){
  const index=ids.indexOf(id);
  const empty={valid:()=>false,rank:()=>null};
  if(index<0)return empty;
  const previous=ids[index-1]??null,following=ids[index+1]??null;
  function read(){
    const view=buffer.list({...scope,order:'recent',limit:32});
    if(!view?.ok)return null;
    const k=view.items.findIndex(x=>x.id===id);
    if(k<0)return null;
    const focus=view.items[k];
    const human=x=>x?.origin==='ingest'&&x.kind==='message';
    if(!human(focus))return null;
    const parts={focus:focus.text};
    for(const [key,neighbor,pos] of [['previous',previous,k+1],['following',following,k-1]]){
      if(!neighbor)continue;
      const x=view.items[pos];
      if(x?.id!==neighbor||!human(x))return null;
      const delta=Math.abs(Date.parse(x.capturedAt)-Date.parse(focus.capturedAt));
      if(!Number.isFinite(delta)||delta>120000)return null;
      parts[key]=x.text;
    }
    return parts;
  }
  const start=read();
  if(!start)return empty;
  const valid=()=>{
    const fresh=read();
    return !!fresh&&fresh.focus===start.focus&&fresh.previous===start.previous&&fresh.following===start.following;
  };
  return {valid,rank:(text,rows,rank,encode)=>{
    if(text!==start.focus||!valid())return null;
    return resolveTurn(start,rows,rank,encode);
  }};
}

// Optional bounded look-back. Allow a short, unambiguous continuation to
// bridge turns. Unknown remarks are endpoints, never stepping stones.
const continuation=/^(?:嗯+|对|对的|没错|是呀|是的|然后呢|接着说|继续说|还记得吗|记得吧|就是(?:刚才说的)?(?:那里|那儿|那边|那个地方|那次|那件事)|我们刚才说的那个地方|我说的就是那个地方)[。！!？?，,~～]*$/u;
const canExtend=s=>reference.test(s)||/^(?:也|想|想再|还想|再)?(?:去)?(?:散步|遛弯|拍照|练琴|浇花|写信)(?:吧|呢|吗)?[?？。!！]*$/u.test(s);
const MAX_BACK=4,MAX_GAP=120000,MAX_SPAN=300000;
export function dynamicWindow(ids,id,buffer,scope){
  const index=ids.indexOf(id);
  const empty={valid:()=>false,rank:()=>null};
  if(index<0)return empty;
  function read(){
    const view=buffer.list({...scope,order:'recent',limit:32});
    if(!view?.ok)return null;
    const k=view.items.findIndex(x=>x.id===id);
    const focus=view.items[k];
    const human=x=>x?.origin==='ingest'&&x.kind==='message';
    if(k<0||!human(focus))return null;
    const used=[focus];
    const anchorTime=Date.parse(focus.capturedAt);
    if(!Number.isFinite(anchorTime))return null;
    const parts={focus:focus.text};
    const afterId=ids[index+1];
    if(afterId){
      const after=view.items[k-1];
      if(!human(after)||after.id!==afterId)return null;
      const gap=Date.parse(after.capturedAt)-anchorTime;
      if(!Number.isFinite(gap)||gap<0)return null;
      if(gap<=MAX_GAP){
        used.push(after);
        parts.following=after.text;
      }
    }
    const next=clean(parts.following??'');
    const explicit=clarify.test(next)||correction.test(next)||contrast.test(next)||cancel.test(next);
    const q=clean(focus.text);
    const sentences=q.split(/[。！？!?；;\n]+/u).filter(x=>x.trim());
    if(!explicit&&sentences.length===1&&canExtend(q)&&!reset.test(q)&&!denial.test(q)){
      let nearer=anchorTime;
      for(let distance=1;distance<=MAX_BACK;distance++){
        const expected=ids[index-distance];
        if(!expected)break;
        const prior=view.items[k+distance];
        // A missing or reordered ID means context was lost. Do not bridge it.
        if(!human(prior)||prior.id!==expected)return null;
        const time=Date.parse(prior.capturedAt);
        if(!Number.isFinite(time)||time>nearer)return null;
        if(nearer-time>MAX_GAP||anchorTime-time>MAX_SPAN)break;
        nearer=time;
        used.push(prior);
        const text=clean(prior.text);
        if(!text||text.length>160||reset.test(text)||cancel.test(text)||denial.test(text))break;
        if(continuation.test(text))continue;
        parts.previous=text;
        break;
      }
    }
    return {parts,used};
  }
  const start=read();
  if(!start)return empty;
  const valid=()=>{
    const fresh=read();
    return !!fresh&&fresh.used.length===start.used.length&&fresh.used.every((x,i)=>
      x.id===start.used[i].id&&x.text===start.used[i].text&&x.capturedAt===start.used[i].capturedAt);
  };
  return {valid,rank:(text,rows,rank,encode)=>{
    if(text!==start.parts.focus||!valid())return null;
    return resolveTurn(start.parts,rows,rank,encode);
  }};
}
