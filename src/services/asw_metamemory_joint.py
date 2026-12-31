"""Frozen E5 pair self-attention, with small learned ranking head.
E5 is NOT a pretrained cross-encoder reranker; only the head is fitted.
All feature generation is independent of gold labels, using authorized text.
"""
from pathlib import Path
import sys,json,time
import numpy as np
from asw_metamemory_embed import Encoder
from asw_metamemory_features import features,shortlist

# Fixed, nonlearned projection shared by training and runtime.
PROJ=np.random.default_rng(721).standard_normal((384,32)).astype('f')/np.sqrt(384)

class Joint:
    def __init__(self,model):
        self.e=Encoder(model)
    def encode(self,pairs):
        if not pairs:return np.empty((0,102))
        enc=[self.e.tokenizer.encode('query: '+q,'passage: '+d) for q,d in pairs]
        order=sorted(range(len(enc)),key=lambda i:len(enc[i].ids))
        output=np.empty((len(enc),102),dtype=np.float32)
        for j in range(0,len(enc),16):
            ix=order[j:j+16];width=len(enc[ix[-1]].ids)
            a=np.full((len(ix),width),1,dtype=np.int64);m=np.zeros_like(a)
            for k,i in enumerate(ix):
                ids=enc[i].ids;a[k,:len(ids)]=ids;m[k,:len(ids)]=1
            h=self.e.session.run(['last_hidden_state'],dict(input_ids=a,attention_mask=m,token_type_ids=np.zeros_like(a)))[0]
            for k,i in enumerate(ix):
                t=enc[i];seq=t.sequence_ids
                q=h[k,[x for x,s in enumerate(seq) if s==0]]
                d=h[k,[x for x,s in enumerate(seq) if s==1]]
                if len(q)==0 or len(d)==0:raise ValueError('missing pair tokens')
                qn=q/np.maximum(np.linalg.norm(q,axis=1,keepdims=True),1e-8)
                dn=d/np.maximum(np.linalg.norm(d,axis=1,keepdims=True),1e-8)
                sim=qn@dn.T;u=q.mean(0);v=d.mean(0)
                cs=float(u@v/max(np.linalg.norm(u)*np.linalg.norm(v),1e-8))
                output[i]=np.r_[h[k,0]@PROJ,u@PROJ,v@PROJ,cs,sim.max(1).mean(),np.quantile(sim.max(1),.25),sim.max(0).mean(),float(bool(t.overflowing)),min(len(q),len(d))/max(len(q),len(d))]
        if not np.isfinite(output).all():raise ValueError('nonfinite pair features')
        return output

