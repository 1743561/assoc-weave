"""Experimental intent-separated routes. A structured route verifies only
explicit field/value evidence in a subject-leading statement, never creates
text or a new memory. Association remains tagged non-factual.
"""
import re,sys,unicodedata
from pathlib import Path
P=Path(__file__).resolve().parents[1]
from asw_metamemory_evidence import values,requested,evidence

# Explicit property name -> canonical property, typed value, source labels.
FIELDS=[
 ('price','money',r'售价|标价|价格|多少钱',r'售价|标价|价格'),
 ('capacity','volume',r'容量|容积',r'容量|容积'),
 ('weight','mass',r'重量|重',r'重量|重'),
 ('diameter','distance',r'直径',r'直径'),
 ('length','distance',r'长度|长',r'长度|长'),
 ('arrival','date',r'到货日期|到货时间|到货',r'到货日期|到货时间|到货'),
 ('delivery','date',r'交付日期|交付时间|交付',r'交付日期|交付时间|交付'),
 ('release','date',r'发布日期|发布时间|发布',r'发布日期|发布时间|发布'),
 ('format_version','version',r'格式版本号|格式版本',r'格式版本号|格式版本'),
 ('version','version',r'版本号|版本',r'版本号|版本'),
 ('compression','compression',r'压缩算法|压缩格式',r'压缩算法|压缩格式'),
]
BAD=r'原来|预计|计划|可能|大约|约在|不确定|传闻|听说|猜测|不是|并非|未|取消|改成|由.+改为|以前|之前|旧版|折扣|优惠|订金|定金|运费|另一个|其他|而是'
def norm(t):return unicodedata.normalize('NFKC',t).lower().strip()
def parse_clause(q):
    q=norm(q).strip('？?。 ')
    q=re.sub(r'^请问[，,:： ]*','',q)
    if len(q)>100:return None
    for field,slot,pat,source in FIELDS:
        # Subject is literal at the beginning, no pronoun/reference guessing.
        # Explicit field and interrogative must occupy the entire suffix.
        match=re.fullmatch(r'(.{2,32}?)(?:的)?(?:'+pat+r')(?:(?:是|为|有|采用|使用|是在哪|是在哪一)?(?:多少(?:元|块|人民币|毫升|升|克|公斤|厘米|米|毫米|kg|g|cm|mm|ml)?|几(?:元|块|毫升|升|克|公斤|厘米|米|毫米|月几[日号])|(?:在)?哪(?:个|种|天|日|一天|一日|个版本)?|什么(?:版本|算法|格式)?|何时|什么时候)(?:[了呢吗呀])?)?',q)
        if not match:continue
        subject=match.group(1).strip().rstrip('的 ').strip()
        # No ambiguous pronoun, conjunction or embedded question.
        if not 3<=len(subject)<=32 or not re.fullmatch(r'[\u3400-\u9fffa-z0-9 _-]+',subject):continue
        if re.search(r'^(?:我|你|他|她|它|这|那|我们|他们|之前|刚才|最近|买|购买|想|听说|请|能)|(?:和|或|以及|里面|哪个|多少|什么|哪个|是不是|有没有)$',subject):continue
        # Bare 'X价格' without a question word isn't a factual query.
        if not re.search(r'多少|几(?:元|块|毫升|升|克|公斤|厘米|米|毫米|月)|哪|什么|何时',q):continue
        return subject,field,slot,source
    return None

def structured(q):
    parts=[p.strip() for p in re.split(r'[?？；;]',norm(q)) if p.strip()]
    if not 1<=len(parts)<=2:return None
    specs=[parse_clause(p) for p in parts]
    if any(s is None for s in specs):return None
    if len(specs)==2 and (specs[0][0]!=specs[1][0] or specs[0][1]==specs[1][1]):return None
    return specs

def anchored_values(spec,text):
    subject,field,slot,source=spec
    # Match value to explicit property in the SAME clause, not just nearby text.
    result=set();problem=False
    for clause in re.split(r'[。!?！？；;\n]',norm(text)):
        if not clause.startswith(subject):continue
        rest=clause[len(subject):].lstrip('的 ：:')
        m=re.match(r'(?:'+source+r')\s*(?:是|为|约为|采用|使用|用|在|达|为期|是指)?\s*(.+)$',rest)
        if not m:continue
        if re.search(BAD,rest) or re.search(r'[，,、]',m.group(1)):
            problem=True;continue
        val=values(slot,m.group(1))
        if len(val)!=1:problem=True
        else:result.update(val)
    return result,problem

def exact_route(q,ids,docs,all_approved,order):
    specs=structured(q)
    if specs is None:return None  # not in the restricted grammar
    chosen=[]
    for spec in specs:
        allvalues=set();problem=False
        for text in all_approved:
            v,bad=anchored_values(spec,text);allvalues.update(v);problem|=bad
        # Incomplete, conflicting, uncertain, or no available source: abstain.
        if problem or len(allvalues)!=1:return []
        hits=[]
        for i in order:
            val,bad=anchored_values(spec,docs[i])
            if not bad and val==allvalues:hits.append(i)
        if not hits:return []
        chosen.append(ids[hits[0]])
    return list(dict.fromkeys(chosen))
