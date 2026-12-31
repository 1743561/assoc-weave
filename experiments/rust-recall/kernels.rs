// Apache-2.0. Experimental, isolated, pure compute. Never loaded by Fish.
// All ABI cells are f64 for exact JS number transfer; indices are bounded
// integers. No filesystem, text, database, identity, time, or persistent state.
const MAX: usize = 8_000_000;
fn index(x: f64, max: usize) -> Option<usize> {
    if x.is_finite() && x >= 0.0 && x.fract() == 0.0 && x < max as f64 {
        Some(x as usize)
    } else { None }
}
fn count(x: f64) -> Option<usize> { index(x, MAX + 1) }
fn graph(a: &[f64], out: &mut [f64]) -> Option<usize> {
    let n = count(*a.first()?)?;
    let edges = count(*a.get(1)?)?;
    if a.len() != 2 + edges.checked_mul(2)? { return None; }
    let mut offsets = vec![0usize; n+1];
    for p in a[2..].chunks_exact(2) {
        if p[0] == p[1] { continue; }
        for &v in p {
            if let Some(i) = index(v,n) { offsets[i+1] += 1; }
            else if v != -1.0 { return None; }
        }
    }
    for i in 0..n { offsets[i+1] += offsets[i]; }
    let total = offsets[n].checked_mul(2)?;
    if out.len() < total { return None; }
    let mut cursor = offsets[..n].to_vec();
    for (e,p) in a[2..].chunks_exact(2).enumerate() {
        if p[0] == p[1] { continue; }
        for &v in p {
            if let Some(i) = index(v,n) {
                let k = cursor[i]*2;
                out[k] = i as f64;
                out[k+1] = e as f64;
                cursor[i] += 1;
            }
        }
    }
    Some(total)
}
fn score(a: &[f64], out: &mut [f64]) -> Option<usize> {
    let n = count(*a.first()?)?;
    let total = *a.get(1)?;
    let strong_cue = *a.get(2)? == 1.0;
    if !total.is_finite() || total <= 0.0 || out.len() < n.checked_mul(2)? { return None; }
    let mut at=3;
    for i in 0..n {
        let h=a.get(at..at+6)?;
        let len=count(h[0])?;
        let dormant=h[1]==1.0;
        let window=h[2]==1.0;
        let (imp, strength, affinity)=(h[3],h[4],h[5]);
        if [imp,strength,affinity].iter().any(|x| !x.is_finite()) {return None;}
        at+=6;
        let w=a.get(at..at+len)?;
        at+=len;
        if w.iter().any(|v| !v.is_finite() || *v<0.0) {return None;}
        let mut sum=0.0;
        let mut strong=strong_cue;
        for &x in w {sum+=x; strong |= x>=2.2;}
        let relevance=(sum/total).min(1.0);
        strong |= len>=3 && relevance>=0.5;
        if len==0 || (dormant && !strong) {
            out[2*i]=f64::NAN;out[2*i+1]=f64::NAN;continue;
        }
        let mut value=(0.60*relevance+0.22*imp+0.18*strength)*affinity;
        if dormant {value*=0.3;}
        if window {value+=0.03;}
        out[2*i]=relevance;out[2*i+1]=value;
    }
    if at != a.len() {return None;}
    Some(n*2)
}
fn union(a:&[f64],out:&mut [f64])->Option<usize>{
    let distinct=count(*a.first()?)?;
    let keep=count(*a.get(1)?)?;
    let ids=&a[2..];
    if keep>ids.len() || out.len()<ids.len() {return None;}
    let mut seen=vec![false;distinct];
    let mut k=0;
    for (i,&v) in ids.iter().enumerate(){
        let id=index(v,distinct)?;
        if i<keep || !seen[id] {out[k]=v;k+=1;}
        seen[id]=true;
    }
    Some(k)
}
fn root(parent:&mut [usize],mut x:usize)->usize{
    while parent[x]!=x {parent[x]=parent[parent[x]];x=parent[x];}
    x
}
fn clusters(a:&[f64],out:&mut [f64])->Option<usize>{
    let n=count(*a.first()?)?;
    if (a.len()-1)%2!=0 || out.len()<n{return None;}
    let mut parent:Vec<usize>=(0..n).collect();
    let mut size=vec![1usize;n];
    let mut min:Vec<usize>=(0..n).collect();
    for e in a[1..].chunks_exact(2){
        let mut p=root(&mut parent,index(e[0],n)?);
        let mut q=root(&mut parent,index(e[1],n)?);
        if p==q {continue;}
        if size[p]<size[q]{std::mem::swap(&mut p,&mut q);}
        parent[q]=p;size[p]+=size[q];min[p]=min[p].min(min[q]);
    }
    for i in 0..n {out[i]=min[root(&mut parent,i)] as f64;}
    Some(n)
}
fn kernel(kind:u32,a:&[f64],out:&mut [f64])->Option<usize>{
    match kind {1=>graph(a,out),2=>score(a,out),3=>union(a,out),4=>clusters(a,out),_=>None}
}
#[no_mangle]
pub extern "C" fn alloc(n:usize)->*mut f64 {
    if n==0 || n>MAX{return std::ptr::null_mut();}
    Box::into_raw(vec![0.0;n].into_boxed_slice()) as *mut f64
}
// SAFETY: only for an exact non-overlapping allocation returned by alloc;
// JS wrapper owns both buffers. Never expose the raw ABI to untrusted callers.
#[no_mangle]
pub unsafe extern "C" fn dealloc(p:*mut f64,n:usize){
    if !p.is_null() && n>0 && n<=MAX {
        let mut b=Box::from_raw(std::ptr::slice_from_raw_parts_mut(p,n));
        b.fill(0.0);
        drop(b);
    }
}
#[no_mangle]
pub unsafe extern "C" fn run(kind:u32,p:*const f64,n:usize,q:*mut f64,m:usize)->i32 {
    if p.is_null() || q.is_null() || n==0 || m==0 || n>MAX || m>MAX {return -1;}
    let a=std::slice::from_raw_parts(p,n);
    let out=std::slice::from_raw_parts_mut(q,m);
    kernel(kind,a,out).map(|k|k as i32).unwrap_or(-1)
}
#[cfg(test)]
mod tests{
    use super::*;
    #[test] fn graph_order(){
        let mut o=[0.0;8];
        assert_eq!(graph(&[2.,3.,1.,0.,0.,-1.,1.,1.],&mut o),Some(6));
        assert_eq!(&o[..6],&[0.,0.,0.,1.,1.,0.]);
    }
    #[test] fn score_edges(){
        let mut o=[0.;4];
        assert_eq!(score(&[2.,2.,0., 1.,1.,0.,0.5,0.5,1.,1., 0.,0.,0.,0.5,0.5,1.],&mut o),Some(4));
        assert!(o.iter().all(|x|x.is_nan()));
        assert_eq!(score(&[1.,2.,1.,1.,1.,1.,0.5,0.5,1.,1.],&mut o),Some(2));
        assert_eq!(o[0],0.5);
    }
    #[test] fn evidence_order(){
        let mut o=[0.;5];
        assert_eq!(union(&[3.,2.,0.,0.,1.,0.,2.],&mut o),Some(4));
        assert_eq!(&o[..4],&[0.,0.,1.,2.]);
    }
    #[test] fn grouping(){
        let mut o=[0.;5];
        assert_eq!(clusters(&[5.,2.,4.,1.,2.,3.,3.],&mut o),Some(5));
        assert_eq!(o,[0.,1.,1.,3.,1.]);
        assert_eq!(clusters(&[1.,0.,9.],&mut o),None);
    }
}
