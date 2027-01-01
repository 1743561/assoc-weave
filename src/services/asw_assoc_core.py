"""Experimental text-only association decision, not production authorization.
The caller MUST supply an already authorized pool + bounded trusted human context.
No inference of facts, no writes, no global state, no cross-scope candidate expansion.
"""
import re, unicodedata, math
from collections import Counter
import numpy as np

STICKER=re.compile(r'\[表情:[^\]]*\]')
PUNCT=re.compile(r'[\s~～…，,。！？!?、;；:：]+')
ACK=re.compile(r'^(?:嗯+|唔+|喵+|嘿嘿+|啊+|哦+|好(?:的|吧|啦)?|行(?:吧|啦)?|是的|对的?|ok|晚安|早安|知道了|知道啦|没想过|还真没想过|我都还没说呢|不是说这个|那就先这样|先这样|和你聊聊天吧)$',re.I)
DISCARD=re.compile(r'不(?:用|必|需要)(?:再)?(?:回忆|回想|想起|记起)|先不(?:用|必)(?:想起|回想)|(?:不是说这个|我都还没说呢)$')
REF=re.compile(r'那(?:个|件|次|里|边|些|位|趟|本|枚)|这(?:个|件|次|里|边|些)|之前|先前|上次|以前|还记得|刚才|又不是不知道|不像|也是|还有|它的|它最|来着')
CRED=re.compile(r'密码|密钥|验证码|私钥|银行卡号|password|api[ _-]?key|access[ _-]?token',re.I)
# Remove conversational scaffolding only for search; keep content-bearing text.
BOILER=re.compile(r'还记得|你(?:还|可|能)?记得|你印象怎么样|想(?:再|重新)?(?:看看|看一下|拿出来)|我又想起|又想起|想起来|想起|记得|来着|那个|那件|这件|那次|上次|之前|先前|刚才|以前|你|我|呢|吗|嘛|呀|啦')
FILLER=re.compile(r'^(?:嗯+|喵+|唔+|嘿嘿+|诶+|哦+|啊+|呀+|哎+|呃+)[~～…，,。！!？?\s]+')
STOP=set('什么 怎么 为什么 哪儿 哪个 事情 时候 东西 还是 还有 已经 现在 今天 之前 以前 刚才 那次 那个 这个 可以 知道 觉得 想要 想再 说的 告诉 说到 想到 想起 想看 记得 很好 然后 一下 一点 不是 这样 那样 一些 这个 有点 里面 那么 好像 感觉 还会 一起 那些 前阵 最近 准备 喜欢 就是'.split())
def norm(s):return unicodedata.normalize('NFKC',STICKER.sub('',s)).strip().lower()
def clean(s):return FILLER.sub('',norm(s)).strip()
def search_cue(s):
    t=BOILER.sub(' ',clean(s))
    return t.strip() or clean(s)
def compact(s):return PUNCT.sub('',norm(s))
def reject(q):
    s=compact(q)
    if not s or ACK.fullmatch(s) or DISCARD.search(s):return True
    # Only common acknowledgement sequences; don't reject content-bearing terms.
    chunks=[x for x in PUNCT.split(norm(q)) if x]
    return bool(chunks) and all(ACK.fullmatch(x) for x in chunks)
def grams(text):
    t=norm(text)
    out=set(re.findall(r'[a-z0-9][a-z0-9_.-]{1,}',t))
    for span in re.findall(r'[\u3400-\u9fff]+',t):
        for n in (2,3,4):
            out.update(span[i:i+n] for i in range(len(span)-n+1))
    return out-STOP
def exact_terms(text):return grams(search_cue(text))
class Index:
    def __init__(self,docs,vec):
        self.docs=docs;self.vec=vec;self.n=len(docs)
        self.g=[grams(d) for d in docs]
        self.df=Counter(t for g in self.g for t in g)
    def evidence(self,text):
        qs=exact_terms(text)
        # Longer exact spans have extra weight, but avoid multiplying evidence
        # for nested substrings. Only observed docs establish specificity.
        weights={t:math.log1p((self.n-self.df[t]+.5)/(self.df[t]+.5))*(1+.27*(min(len(t),4)-2)) for t in qs if self.df[t]}
        # Include absent terms in coverage denominator, so unknown entity doesn't
        # look like perfect match from one generic shared fragment.
        denom=sum(weights.values())+sum(math.log1p(self.n)*1.15 for t in qs if not self.df[t])
        den=max(denom,1)
        lex=[];anchor=[]
        for g in self.g:
            hits=g&weights.keys()
            lex.append(sum(weights[t] for t in hits)/den)
            # Strongest rare exact span. Two-char anchors require rarity;
            # longer spans retain support. A single lexical signal is never factual.
            strength=max((min(1.,weights[t]/max(1.,math.log1p(self.n)))*(.69 if len(t)==2 else .9 if len(t)==3 else 1.) for t in hits),default=0.)
            anchor.append(strength)
        return np.asarray(lex),np.asarray(anchor),qs
def top(v,k):return [int(i) for i in np.argsort(-v,kind='stable')[:k]]
def semantic(enc,vec,q):
    v,_=enc.encode([q],True);return vec@v[0]
def decide(raw,prev,idx,enc,mode='r02'):
    """Return tentative association or none, with a bounded shortlist.
    'multi' uses same retrieval but no clustering/decision improvements (ablation).
    'r02' uses context-aware evidence, duplicate-aware comparison and rejection.
    """
    q=clean(raw); nq=search_cue(q)
    if reject(q) or CRED.search(q):return None,[],False,'intent-reject',None
    if not idx.n:return None,[],False,'empty',None
    v=idx.vec; direct=semantic(enc,v,nq); rawsem=semantic(enc,v,q)
    direct=np.maximum(direct,rawsem-.005)
    lex,anchor,qs=idx.evidence(q)
    # Context is a separate view and only on a discourse reference or direct
    # lexical continuity. No use of an arbitrary previous turn for a topic switch.
    prev=clean(prev or '')
    pqs=exact_terms(prev)
    ref=bool(REF.search(q))
    context=bool(prev and len(prev)<=160 and not CRED.search(prev) and not reject(prev) and (ref or bool(qs&pqs)))
    if context:
        pc=semantic(enc,v,search_cue(prev)); joint=semantic(enc,v,search_cue(prev)+'；'+nq)
        pl,pa,_=idx.evidence(prev)
    else:
        pc=joint=direct;pl=pa=np.zeros(idx.n)
    # Fused routes. Exactly 32 bounded candidates after independent routes.
    semnorm=np.clip((direct-.72)/.24,0,1)
    lscore=.48*lex+.52*anchor
    direct_score=.58*semnorm+.42*lscore
    context_score=.44*np.clip((joint-.72)/.24,0,1)+.22*np.clip((pc-.72)/.24,0,1)+.34*(.5*pl+.5*pa)
    fused=direct_score if not context else (.76*direct_score+.24*context_score)
    # Pronoun-only cue: uncertainty is higher; context route needs lexical and
    # semantic anchoring of the previous human statement and remains tentative.
    if context and ref and len(qs)<=2:
        fused=.45*direct_score+.55*context_score
    # round robin retains independent source routes, not just a blended score.
    routes=[top(fused,32),top(direct,32),top(lscore,32)]
    if context:routes.extend([top(context_score,32),top(joint,32)])
    pool=[]
    for k in range(32):
        for route in routes:
            if k<len(route) and route[k] not in pool:pool.append(route[k])
        if len(pool)>=32:break
    pool=pool[:32]
    # Do not turn absent evidence into a positive just because the pool has a top
    # result. Context alone isn't evidence for concrete content in the current cue.
    if mode=='multi':
        i=max(pool,key=lambda j:fused[j])
        return (i if direct[i]>=.84 else None),pool,context,'ablation-score',None
    # Qualify a strong direct semantic-plus-lexical pair, or meaningful context
    # support with direct semantic compatibility; never use context as a fact.
    def qualifies(i):
        direct_ok=(direct[i]>=.825 and (lex[i]>=.10 or anchor[i]>=.48)) or (direct[i]>=.905 and anchor[i]>=.25)
        context_ok=context and ref and joint[i]>=.85 and pc[i]>=.84 and pa[i]>=.50 and ((direct[i]>=.79 and anchor[i]>=.30) or (len(qs)<=2 and direct[i]>=.74))
        return direct_ok or context_ok
    potential=[i for i in pool if qualifies(i)]
    if not potential:return None,pool,context,'insufficient-evidence',None
    i=max(potential,key=lambda j:fused[j])
    # Comparison to best competitor independent of exact/near duplicate episodes.
    # No count-based boost, no transitive cluster chain. Separate lexical overlap
    # guards topical neighbors from being merged merely by high E5 cosine.
    def duplicate(j):
        if compact(idx.docs[i])==compact(idx.docs[j]):return True
        g,h=idx.g[i],idx.g[j]
        return float(v[i]@v[j])>=.965 and len(g&h)/max(1,min(len(g),len(h)))>=.6
    competitors=[j for j in potential if j!=i and not duplicate(j)]
    lead=float(fused[i]-max(fused[j] for j in competitors)) if competitors else None
    # Margin does not get manufactured from a single candidate. A singleton
    # must satisfy an absolute evidence floor, just like multi-candidate set.
    abs_strong=direct[i]>=.88 and (anchor[i]>=.60 or lex[i]>=.22)
    context_strong=context and ref and joint[i]>=.88 and pc[i]>=.88 and pa[i]>=.55 and (anchor[i]>=.30 or len(qs)<=2)
    if lead is None and not(abs_strong or context_strong):
        return None,pool,context,'weak-singleton',None
    if lead is not None and lead<.025 and not (abs_strong and lead>=.008):
        return None,pool,context,'ambiguous-competition',round(lead,4)
    return i,pool,context,'tentative-association',None if lead is None else round(lead,4)
