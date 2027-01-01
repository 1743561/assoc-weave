"""R02-B exploratory candidate review. No fact tier or auto delivery.
Creates at most two authorized hypotheses for a Fish to appraise. Not proof of
recall success, and never a production or historical-state authorization check.
"""
import re,numpy as np
from asw_assoc_core import clean,search_cue,reject,CRED,REF,exact_terms,semantic,top,compact,decide
def bundle(raw,prev,idx,enc,joint):
    if reject(raw) or CRED.search(raw) or not idx.n:return [],[],None,'intent-reject'
    q=clean(raw);nq=search_cue(q)
    r02pick,pool,used,reason,_=decide(raw,prev,idx,enc)
    if not pool:return [],[],None,reason
    d=np.maximum(semantic(enc,idx.vec,nq),semantic(enc,idx.vec,q)-.005)
    lx,an,qs=idx.evidence(q)
    # Clause route: bound number/length, no invented expansions or model text.
    clauses=[search_cue(x) for x in re.split(r'[，。；！？,;!?]+',q) if len(search_cue(x).strip())>=4 and not reject(x)]
    clauses=list(dict.fromkeys(clauses))[:3]
    clause_best=d.copy(); cl_lex=lx.copy();cl_anchor=an.copy()
    if len(clauses)>1:
        for clause in clauses:
            clause_best=np.maximum(clause_best,semantic(enc,idx.vec,clause)-.015)
            l,a,_=idx.evidence(clause)
            cl_lex=np.maximum(cl_lex,l*.90);cl_anchor=np.maximum(cl_anchor,a*.90)
    # A long compound prompt can mention multiple memories. Add candidates
    # by the strongest actual clause without exceeding 32.
    route=.55*np.clip((clause_best-.72)/.24,0,1)+.45*(.48*cl_lex+.52*cl_anchor)
    direct=.58*np.clip((d-.72)/.24,0,1)+.42*(.48*lx+.52*an)
    score=.72*direct+.28*route
    if used:
        pl,pa,_=idx.evidence(prev)
        pc=semantic(enc,idx.vec,search_cue(prev)); jc=semantic(enc,idx.vec,search_cue(prev)+'；'+nq)
        ctx=.44*np.clip((jc-.72)/.24,0,1)+.22*np.clip((pc-.72)/.24,0,1)+.34*(.5*pl+.5*pa)
        score=(.45*score+.55*ctx) if REF.search(q) and len(qs)<=2 else (.76*score+.24*ctx)
    else:pa=np.zeros(idx.n);pc=jc=d
    ext=[]
    routes=[pool,top(route,32),top(score,32)]
    for k in range(32):
        for xs in routes:
            if k<len(xs) and xs[k] not in ext:ext.append(xs[k])
        if len(ext)>=32:break
    ext=ext[:32]
    # Score the actual query/document pair with token-pair E5 alignment. This
    # is a complementary view of the same encoder, NOT an independent learned
    # cross-encoder or factual confidence. No fact model is used here.
    pairq=(search_cue(prev)+'；'+nq) if used else nq
    pair=joint.encode([(pairq,idx.docs[i]) for i in ext])
    # Rank within this bounded pool, using 96:100 documented alignment features.
    def rank01(x):
        order=np.argsort(-x,kind='stable')
        r=np.empty(len(x));r[order]=np.arange(len(x))
        return 1-r/max(1,len(x)-1)
    pair_rank=.35*rank01(pair[:,96])+.35*rank01(pair[:,97])+.30*rank01(pair[:,98])
    final={i:float(.82*score[i]+.18*pair_rank[j]) for j,i in enumerate(ext)}
    order=sorted(ext,key=lambda x:-final[x])
    # Require direct evidence OR explicitly bounded context evidence.
    def ok(i):
        # Clause only improves retrieval; direct cue must still support review.
        return ((d[i]>=.835 and (lx[i]>=.08 or an[i]>=.48))
                or (used and bool(REF.search(q)) and jc[i]>=.85 and pc[i]>=.84 and pa[i]>=.50 and (an[i]>=.30 or len(qs)<=2)))
    qualified=[i for i in order if ok(i)]
    if not qualified:return [],ext,order[0] if order else None,'insufficient'
    # Reserve uncertain bundle for ambiguous competing grounded candidates, not
    # longer recall for every routine message. No recall if neither old gate nor
    # strong direct/anchored context evidence supports it.
    a=qualified[0]
    absolute=(d[a]>=.88 and (lx[a]>=.20 or an[a]>=.50)) or (used and jc[a]>=.87 and pc[a]>=.86 and pa[a]>=.55 and (an[a]>=.30 or len(qs)<=2))
    if r02pick is None and not absolute:return [],ext,order[0],'weak-ambiguity'
    chosen=[a]
    def duplicate(j):
        g,h=idx.g[a],idx.g[j]
        return compact(idx.docs[a])==compact(idx.docs[j]) or (float(idx.vec[a]@idx.vec[j])>=.95 and len(g&h)/max(1,min(len(g),len(h)))>=.50)
    for b in qualified[1:]:
        if not duplicate(b) and final[a]-final[b]<=.065:
            chosen.append(b);break
    return chosen,ext,order[0],('two-hypotheses' if len(chosen)>1 else 'one-hypothesis')
