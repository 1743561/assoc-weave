/**
 * P0 experiment: deliberately conservative, local cue-equivalence adapter.
 * No embeddings, network, external data or learned user preferences. Groups
 * are explicit near-equivalences, NOT related concepts or facts. Retrieved
 * material is still original records; aliases never enter canonical storage.
 * A real on-device encoder can later be evaluated behind the candidate port.
 */
const groups = [
  ['单车','自行车','脚踏车','bicycle'],
  ['马铃薯','土豆','洋芋','potato'],
  ['番茄','西红柿','tomato'],
  ['计算机','电脑','computer'],
  ['出租车','计程车','的士','taxi'],
  ['冰箱','冷藏柜','refrigerator'],
  ['凤梨','菠萝','pineapple'],
  ['移动电话','手机','mobile phone','cellphone'],
  ['垃圾桶','废物箱','trash can','rubbish bin'],
  ['录像机','摄录设备','video recorder'],
  ['公共汽车','公交车','巴士','public transit bus'],
  ['地铁','地下铁路','metro','subway'],
  ['笔记本电脑','手提电脑','laptop'],
  ['咖啡馆','咖啡店','coffee shop','cafe'],
  ['电影院','影城','movie theater','cinema'],
  ['博物馆','museum'],
  ['星期一','周一','monday'],
  ['游泳','swimming'],
  ['海豚','dolphin'],
  ['萤火虫','firefly'],
  ['照片','相片','photograph'],
  ['冰激凌','冰淇淋','ice cream'],
  ['洗衣机','washing machine'],
  ['牙医','dentist'],
  ['邮局','post office'],
  ['火车站','铁路车站','train station'],
  ['滑板','skateboard'],
  ['口琴','harmonica'],
  ['雨伞','umbrella'],
  ['海龟','sea turtle'],
  ['建筑师','architect'],
  ['指南针','compass'],
  ['维生素','维他命','vitamin'],
  ['垃圾邮件','垃圾电邮','spam email'],
  ['停车场','parking lot','car park'],
  ['书签','bookmark'],
  ['光盘','光碟','optical disc'],
];
const normalize = value => typeof value === 'string' ? value.normalize('NFKC').toLowerCase().trim() : '';
const escapeRegex = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function phraseMatcher(phrase) {
  if (/^[\p{Script=Latin}\p{N} ]+$/u.test(phrase)) {
    const re = new RegExp('(?<![\\p{L}\\p{N}])' + escapeRegex(phrase).replace(/ /g,'\\s+') + '(?![\\p{L}\\p{N}])','u');
    return text => re.test(text);
  }
  return text => text.includes(phrase);
}
const compiled = groups.map((group) => group.map(phrase => ({ phrase:normalize(phrase), test:phraseMatcher(normalize(phrase)) })));
const MAX_GROUPS = 6;
const MAX_ALIASES = 24;
/** Query planning is bounded and independent of record content. */
export function planSemanticCues(input) {
  const text = normalize(input).slice(0,8000);
  if (!text) return [];
  const matches = [];
  for (const group of compiled) {
    const hits=group.filter(x=>x.test(text));
    if (!hits.length) continue;
    matches.push({ group, hits, specificity:Math.max(...hits.map(x=>x.phrase.length)) });
  }
  // A longer query phrase wins over nested shorter ones (e.g. laptop vs computer).
  matches.sort((a,b)=>b.specificity-a.specificity);
  const selected=[];
  for(const match of matches) {
    if (selected.some(prev=>match.hits.every(x=>prev.hits.some(y=>y.phrase.includes(x.phrase))))) continue;
    selected.push(match);
    if(selected.length===MAX_GROUPS) break;
  }
  return selected;
}
export function expandedSemanticTerms(plan) {
  return [...new Set(plan.flatMap(({group,hits})=>group.filter(x=>!hits.includes(x)).map(x=>x.phrase)))].slice(0,MAX_ALIASES);
}
/** Match an original record against a query's concept groups; no mutation. */
export function matchSemanticCues(plan, haystack, dnm) {
  const text=normalize(haystack);
  let count=0, denied=false;
  const matched=[];
  for(const {group,hits} of plan) {
    const alternatives=group.filter(x=>!hits.includes(x) && x.test(text));
    const lexical=hits.some(x=>x.test(text));
    if (alternatives.length===0 && !lexical) continue;
    // Concept expansion must never bypass an owner DNM term in another
    // alias, including the text explaining why this record matched.
    if (group.some(x=>dnm?.blocksText(x.phrase))) { denied=true;continue; }
    if (alternatives.length) {
      count++;
      matched.push(...alternatives.map(x=>x.phrase));
    }
  }
  return {count,denied,matched: [...new Set(matched)].slice(0,6)};
}
