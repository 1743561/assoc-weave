"""Conservative typed evidence gate. A detectable missing field is a veto;
a matched shape is NOT semantic entailment. No text generation or evidence
creation. Unknown types remain unknown, not claimed as verified facts.
"""
import re,unicodedata
NUM=r'(?:\d+(?:\.\d+)?|[零一二两三四五六七八九十百千万半]+)'
RULES=[
 ('mass',r'(?:多少|几)[克斤]|(?:多少|几)\s*(?:kg|g|公斤|千克)',NUM+r'\s*(?:公斤|千克|克|斤|kg|g)(?![a-z])'),
 ('volume',r'(?:多少|几)\s*(?:毫升|升|ml|l)(?![a-z])',NUM+r'\s*(?:毫升|升|ml|l)(?![a-z])'),
 ('distance',r'(?:多少|几)\s*(?:公里|千米|米|厘米|毫米|km|m|cm|mm)(?![a-z])',NUM+r'\s*(?:公里|千米|厘米|毫米|米|km|cm|mm|m)(?![a-z])'),
 ('money',r'多少钱|(?:多少|几)\s*(?:元|块|人民币|美元)|价格.{0,5}多少|预算.{0,5}多少|(?:月钱|工资|费用).{0,4}多少|多少.{0,3}(?:月钱|工资|费用)',NUM+r'\s*(?:元|块钱|块|人民币|美元|欧元|文|两银子)'),
 ('people',r'(?:多少|几)(?:个)?人',NUM+r'\s*(?:个人|人|位)'),
 ('count',r'(?:多少|几)(?:个|次|份|张|件|盒|本|条|杯|套|台|包|支|枚|只|瓶|双|门|首|部|架)',NUM+r'\s*(?:个|次|份|张|件|盒|本|条|杯|套|台|包|支|枚|只|瓶|双|门|首|部|架)'),
 ('clock',r'几点|几时|什么时刻',NUM+r'\s*(?:点(?:半|钟|'+NUM+r'分)?|时(?:'+NUM+r'分)?)|\b\d{1,2}:\d{2}\b'),
 ('date',r'哪天|哪一日|哪一天|几月几[号日]|哪一年的|日期.{0,5}(?:哪|多少|什么)|(?:哪|几)年(?:哪|几)月',r'\d{4}[-/]\d{1,2}[-/]\d{1,2}|'+NUM+r'月'+NUM+r'[日号]|(?:昨天|前天|今天|明天|后天|周[一二三四五六日天]|星期[一二三四五六日天])'),
 ('duration',r'多久|多长时间|(?:多少|几)(?:分钟|小时|天|周|个月|年|秒)',NUM+r'\s*(?:秒钟|分钟|小时|天|周|个月|月|年|秒)|每天|每周|每月|每年|隔日|隔天'),
 ('version',r'什么版本|哪个版本|版本(?:号)?(?:是)?多少|版本号|版本(?:是)?什么',r'(?i:v(?:ersion)?\s*\d+(?:\.\d+){0,3}|\d+\.\d+(?:\.\d+)?(?:[-+][a-z0-9.]+)?)(?![\d.])'),
 ('compression',r'(?:哪种|什么|哪个)压缩(?:算法|格式)|压缩(?:算法|格式)(?:是)?(?:什么|哪种)',r'(?i:gzip|zstd|brotli|lz4|lzma|deflate|bzip2|zip|xz|snappy)'),
 ('generic_number',r'(?:目标|数量|总数|金额|尺寸|利率).{0,5}多少|多少(?:数量|总数|金额)',NUM)
]
COMPLETION=r'已经(?:完成|练熟|交付|安装|修好|学会)|(?:完成|练熟|交付|安装|修好|学会)了'
INTENTION=r'计划|打算|想(?:要|去|用|做|练|学)|准备|尚未|还没|未完成|没有完成|还未'
POSDONE=r'已(?:经)?(?:完成|练熟|交付|安装|修好|学会)|(?:完成|练熟|交付|安装|修好|学会)了'
def norm(s):return unicodedata.normalize('NFKC',s).lower()
def requested(q):
    q=norm(q);out=[]
    for name,pat,match in RULES:
        if re.search(pat,q,re.I):
            if name=='generic_number' and out:continue
            if name=='count' and 'people' in out:continue
            out.append(name)
    if re.search(COMPLETION,q):out.append('complete')
    return tuple(out)
def values(slot,text):
    t=norm(text)
    if slot=='complete':
        return {'done'} if re.search(POSDONE,t) and not re.search(INTENTION,t) else set()
    pattern=next((m for n,p,m in RULES if n==slot),None)
    if pattern is None:return set()
    return {re.sub(r'\s+','',m.group()) for m in re.finditer(pattern,t,re.I)}
def evidence(q,text):
    req=requested(q)
    return {'slots':req,'present':tuple(s for s in req if values(s,text)),
            'missing':tuple(s for s in req if not values(s,text))}
def joint_slots(q):
    # Explicit two complete interrogatives only. Require a literal repeated
    # subject (not an inferred identity) and distinct, typed fact slots.
    parts=[p.strip() for p in re.split(r'[?？；;]',norm(q)) if p.strip()]
    if len(parts)!=2:return None
    a,b=parts
    prefix=''
    for x,y in zip(a,b):
        if x!=y:break
        prefix+=x
    prefix=prefix.rstrip('的在是：: ，,')
    if not 3<=len(prefix)<=32:return None
    if not re.search(r'[\u3400-\u9fff]{2,}|[a-z0-9]{3,}',prefix):return None
    if re.search(r'^请问|^你|^我|^我们|^这个|^那个|^它|^她|^他|^记得',prefix):return None
    sa,sb=requested(a),requested(b)
    if len(sa)!=1 or len(sb)!=1 or sa==sb or 'generic_number' in sa+sb:return None
    return prefix,(sa[0],sb[0])
def combine(q,docs,order,confidence,min_score):
    """Return only two separately supported evidence IDs, not merged prose.
    Reject conflicts or ambiguity. Confidence must be independently scored per row.
    """
    spec=joint_slots(q)
    if spec is None:return []
    anchor,slots=spec
    relevant=[i for i in order if anchor in norm(docs[i])]
    if len(relevant)<2:return []
    choices=[]
    for slot in slots:
        matches=[(i,values(slot,docs[i])) for i in relevant]
        matches=[(i,v) for i,v in matches if v]
        if not matches or len(set().union(*(v for i,v in matches)))!=1:return []
        # Avoid attributing a number from a different entity in an ambiguous
        # document. Here only short single-statement synthetic facts qualify.
        ok=[i for i,v in matches if confidence[i]>=min_score and len(v)==1
            and len(norm(docs[i]))<=240 and not re.search(r'但是|而是|不是|原来|改成|取消|否认|不再',norm(docs[i]))]
        if not ok:return []
        choices.append(ok[0])
    return choices if choices[0]!=choices[1] else []
