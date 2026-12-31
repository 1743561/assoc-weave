"""Text-only rerank features shared by offline experiments and local inference."""
from collections import Counter
import math,re,unicodedata
import numpy as np

def tokens(text):
    text=unicodedata.normalize('NFKC',text).lower()
    spans=re.findall(r'[\u3400-\u9fff]+',text)
    return [c for s in spans for n in (1,2,3) for i in range(len(s)-n+1) for c in [s[i:i+n]]]+re.findall(r'[a-z0-9_.:/-]+',text)

def lexical(q,docs):
    qs=set(tokens(q))
    counts=[Counter(tokens(d)) for d in docs]
    length=np.array([sum(c.values()) for c in counts]);avg=max(1,length.mean())
    df=Counter(t for c in counts for t in c)
    n=len(docs)
    idf={t:math.log(1+(n-df[t]+.5)/(df[t]+.5)) for t in qs}
    total=sum(idf.values()) or 1.
    def groups(t):
        return 0 if len(t)==1 and re.fullmatch('[\u3400-\u9fff]',t) else 1 if re.fullmatch('[\u3400-\u9fff]+',t) and len(t)==2 else 2
    denom=[sum(v for t,v in idf.items() if groups(t)==g) or 1 for g in range(3)]
    out=[]
    for i,c in enumerate(counts):
        hits=[t for t in qs if c[t]]
        bm=sum(idf[t]*c[t]*2.2/(c[t]+1.2*(.25+.75*length[i]/avg)) for t in hits)
        coverage=sum(idf[t] for t in hits)/total
        exact=[sum(idf[t] for t in hits if groups(t)==g)/denom[g] for g in range(3)]
        out.append([bm,coverage,*exact,math.log1p(length[i])])
    return np.asarray(out,dtype=np.float64)

def ranks(vals):
    order=np.argsort(-vals,kind='stable'); r=np.empty(len(vals))
    # Equal values receive equal rank, no text/ID order advantage.
    previous=None;rank=0
    for i,k in enumerate(order):
        if i==0 or vals[k]!=previous:rank=i+1;previous=vals[k]
        r[k]=rank
    return r

def shortlist(q,docs,cosine,limit=32):
    bm=lexical(q,docs)[:,0]
    semantic=1/(10+ranks(cosine)); lex=np.where(bm>0,1/(10+ranks(bm)),0)
    return np.argsort(-(semantic+lex),kind='stable')[:limit]

def features(q,docs,cosine):
    cos=np.asarray(cosine,dtype=np.float64);lex=lexical(q,docs);bm=lex[:,0]
    if len(docs)!=len(cos) or not np.isfinite(cos).all():raise ValueError('invalid features')
    bmmax=max(bm.max(),1e-8);bmratio=bm/bmmax
    v_rank=1/ranks(cos);b_rank=np.where(bm>0,1/ranks(bm),0)
    return np.column_stack([cos,cos-cos.max(),(cos-cos.mean())/max(cos.std(),.005),
      np.log1p(bm),bmratio,v_rank,b_rank,lex[:,1:],np.full(len(docs),math.log1p(len(tokens(q)))),np.full(len(docs),math.log1p(len(docs)))])

def logistic(z):
    return 1/(1+np.exp(-np.clip(z,-40,40)))

def predict(x,model):
    return ((x-np.array(model['mean']))/np.array(model['scale']))@np.array(model['coefs'])+model['bias']

def confidence_features(x,scores):
    order=np.argsort(-scores,kind='stable');i=order[0]
    # Competitor absence is not evidence for relevance.
    lead=scores[i]-scores[order[1]] if len(order)>1 else 0.
    return np.r_[x[i],scores[i],lead,float(len(order)>1),float(x[i,5]==1 and x[i,6]==1)]

def choose(q,docs,cosine,model):
    if not docs:return None
    x=features(q,docs,cosine);s=predict(x,model['rank'])
    order=np.argsort(-s,kind='stable')
    if len(order)>1 and s[order[0]]-s[order[1]]<=1e-8:return None
    p=float(logistic(predict(confidence_features(x,s),model['confidence'])))
    threshold=model['threshold']
    if len(order)<2 or threshold is None or not math.isfinite(p) or p<threshold:return None
    return int(order[0])
