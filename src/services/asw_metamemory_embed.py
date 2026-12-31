"""CPU-only local encoder for the isolated synthetic benchmark. No network."""
import hashlib
import json
import sys
import time
from pathlib import Path
import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

REV='761b726dd34fb83930e26aab4e9ac3899aa1fa78'
HASH={'model_quantized.onnx':'f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193',
      'tokenizer.json':'0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39'}
def check(path):
    for name,digest in HASH.items():
        if hashlib.sha256((path/name).read_bytes()).hexdigest()!=digest:
            raise ValueError('Unexpected model file: '+name)

class Encoder:
    def __init__(self,model):
        check(model)
        self.tokenizer=Tokenizer.from_file(str(model/'tokenizer.json'))
        self.tokenizer.no_padding()
        self.tokenizer.no_truncation()
        self.tokenizer.enable_truncation(max_length=512)
        opts=ort.SessionOptions()
        opts.intra_op_num_threads=4
        opts.inter_op_num_threads=1
        self.session=ort.InferenceSession(str(model/'model_quantized.onnx'),sess_options=opts,providers=['CPUExecutionProvider'])
    def encode(self,texts,query):
        prefix='query: ' if query else 'passage: '
        tokens=self.tokenizer.encode_batch([prefix+x for x in texts])
        ids=sorted(range(len(texts)),key=lambda i:len(tokens[i].ids))
        vectors=np.empty((len(ids),384),dtype=np.float32)
        for j in range(0,len(ids),16):
            batch=ids[j:j+16]
            width=len(tokens[batch[-1]].ids)
            x=np.full((len(batch),width),1,dtype=np.int64)
            mask=np.zeros_like(x)
            for row,i in enumerate(batch):
                seq=tokens[i].ids
                x[row,:len(seq)]=seq
                mask[row,:len(seq)]=1
            hid=self.session.run(['last_hidden_state'],dict(input_ids=x,attention_mask=mask,token_type_ids=np.zeros_like(x)))[0]
            mean=(hid*mask[:,:,None].astype('f')).sum(1)/mask.sum(1,keepdims=True)
            vectors[batch]=mean/np.linalg.norm(mean,axis=1,keepdims=True)
        if not np.isfinite(vectors).all():raise ValueError('Non-finite vectors')
        return vectors,sum(bool(x.overflowing) for x in tokens)

