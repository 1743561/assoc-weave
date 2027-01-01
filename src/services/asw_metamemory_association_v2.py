"""Opt-in R03-G: local uncertain association over already approved summaries.
No policy changes, user model, authorization, facts, or memory writes.
"""
from asw_assoc_core import Index,CRED
from asw_assoc_pair import bundle
from asw_assoc_intent import _cue

def rank_association(cue,docs,enc,joint,policy):
    # Only the chosen fallback is shipped; calibration stays in the lab.
    if policy!='r03g':return []
    if not isinstance(cue,str) or not cue.strip() or len(cue)>512 or not isinstance(docs,list) or not 1<=len(docs)<=32 or any(not isinstance(d,str) or not d.strip() or len(d)>512 for d in docs):
        return []
    q,p,_,err=_cue(cue,'')
    if err:return []
    # Defense in depth: a secret-like approved summary does not become an
    # association even if older record classification missed it. Preserve
    # the index-to-original approved row mapping after excluding it.
    approved=[i for i,d in enumerate(docs) if not CRED.search(d)]
    if not approved:return []
    texts=[docs[i] for i in approved]
    vec,_=enc.encode(texts,False);idx=Index(texts,vec)
    xs,_,_,_=bundle(q,p,idx,enc,joint)
    return [int(approved[i]) for i in xs]
