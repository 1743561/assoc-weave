"""Offline one-shot worker for an authorized opt-in thought session.
Only cue and already-readable summaries; no IDs, workspace paths, user files,
network, DB, or writable cache. Frozen phase 4-E model/policy, not deployment.
"""
import hashlib,json,sys
from pathlib import Path
import numpy as np
P=Path(__file__).resolve().parents[1]
from asw_metamemory_embed import Encoder
from asw_metamemory_joint import Joint
from asw_metamemory_features import features,shortlist,predict,confidence_features,logistic
from asw_metamemory_routes import exact_route
from asw_metamemory_evidence import evidence

PIN={'coarse.json':'2c088ed9918a095081779df3f446a26e3f56d84112a2dbf2e4b5be27dc582a8c','fact.json':'74014ef09c4be73a3f4a192f151b880b52ecfd2977947c96f199ba8328d1558f'}
def load(name):
    raw=(Path(__file__).resolve().parent/('metamemory-'+name)).read_bytes()
    if hashlib.sha256(raw).hexdigest()!=PIN[name]:raise ValueError('policy checksum')
    return json.loads(raw)
def result(tier='none',indices=()):return {'tier':tier,'indices':[int(i) for i in indices]}
def association(cos,x,order,openness):
    if not len(order):return result()
    i=order[0];lead=float(cos[i]-max(cos[k] for k in range(len(cos)) if k!=i)) if len(cos)>1 else 0.
    lex=float(x[0,9])
    def qualifies(t):a,b,c=t;return cos[i]>=a and lead>=b and (lex>=c or lead>=.025)
    if qualifies((.88,.02,.12)):return result('strong',[i])
    if openness=='relaxed' and qualifies((.84,0.,.04)):return result('tentative',[i])
    return result()
def main():
    raw=sys.stdin.buffer.read(131073)
    if len(raw)>131072:raise ValueError('request size')
    req=json.loads(raw)
    if not isinstance(req,dict) or set(req)!={'cue','docs','intent','openness'}:raise ValueError('schema')
    cue,docs,intent,openness=(req[k] for k in ('cue','docs','intent','openness'))
    if intent not in ('fact','association') or openness not in ('strict','relaxed') or not isinstance(cue,str) or not cue.strip() or len(cue)>512 or not isinstance(docs,list) or not 1<=len(docs)<=32 or any(not isinstance(d,str) or not d.strip() or len(d)>512 for d in docs):raise ValueError('bounds')
    if len(sys.argv) not in (2,3):raise ValueError('arguments')
    policy=sys.argv[2] if len(sys.argv)==3 else 'legacy'
    if policy!='legacy' and (policy!='r03g' or intent!='association' or openness!='relaxed'):raise ValueError('association policy')
    path=Path(sys.argv[1]);enc=Encoder(path)
    if policy!='legacy':
        # Fixed local import; no caller-selected module, executable or file.
        from asw_metamemory_association_v2 import rank_association
        xs=rank_association(cue,docs,enc,Joint(path),policy)
        if type(xs) is not list or len(xs)>2 or any(type(i) is not int or not 0<=i<len(docs) for i in xs) or len(set(xs))!=len(xs):raise ValueError('association output')
        print(json.dumps(result('tentative',xs) if xs else result(),allow_nan=False));return
    d,_=enc.encode(docs,False);q,_=enc.encode([cue],True);cos=d@q[0]
    order=shortlist(cue,docs,cos,32).tolist()
    text=[docs[i] for i in order];x=features(cue,text,cos[order])
    if intent=='association':ans=association(cos,x,order,openness)
    else:
        # Same frozen global factual threshold .90 and typed exact branch;
        # openness cannot affect factual delivery. Approved set only.
        coarse=load('coarse.json');model=load('fact.json')
        ids=list(range(min(len(order),8)))
        for v in (predict(x,coarse),x[:,0],x[:,3]):
            for i in np.argsort(-v,kind='stable')[:4]:
                if int(i) not in ids:ids.append(int(i))
        joint=Joint(path)
        z=np.column_stack([x[ids],joint.encode([(cue,text[i]) for i in ids])])
        s=predict(z,model['rank']);rank=np.argsort(-s,kind='stable').tolist()
        # Audit all approved docs for recognized exact-field conflicts, not
        # only the expensive pair subset. No inference for a missing field.
        poolorder=[ids[i] for i in rank];poolorder += [i for i in range(len(order)) if i not in poolorder]
        exact=exact_route(cue,order,text,docs,poolorder)
        if exact is not None:ans=result('clear',exact) if exact else result()
        else:
            p=float(logistic(predict(confidence_features(z,s),model['confidence'])))
            ok=len(rank)>1 and s[rank[0]]-s[rank[1]]>1e-8 and p>=.90 and not evidence(cue,text[ids[rank[0]]])['missing']
            ans=result('clear',[order[ids[rank[0]]]]) if ok else result()
    print(json.dumps(ans,allow_nan=False))
if __name__=='__main__':main()
