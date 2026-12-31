//! Experimental UTF-16 multi-pattern matcher, no storage or host access.
//! Input is little-endian: term count, document count, then each string's
//! UTF-16 unit count followed by units. Output: two u32 words per document.
//! The JS boundary retains NFKC/lowercase, authorization, DNM and scoring.
use std::collections::VecDeque;

const MAX_TERMS: usize = 64;
const MAX_UNITS: usize = 16_777_216;
const MAX_DOCS: usize = 100_000;

#[derive(Default)]
struct Node { edges: Vec<(u16, usize)>, fail: usize, matched: u64 }

fn edge(nodes: &[Node], at: usize, unit: u16) -> Option<usize> {
    nodes[at].edges.iter().find(|&&(key, _)| key == unit).map(|&(_, next)| next)
}

fn step(nodes: &[Node], mut at: usize, unit: u16) -> usize {
    loop {
        if let Some(next) = edge(nodes, at, unit) { return next; }
        if at == 0 { return 0; }
        at = nodes[at].fail;
    }
}

fn build(terms: &[Vec<u16>]) -> Vec<Node> {
    let mut nodes = vec![Node::default()];
    for (i, term) in terms.iter().enumerate() {
        let mut at = 0;
        for &unit in term {
            at = match edge(&nodes, at, unit) {
                Some(next) => next,
                None => {
                    let next = nodes.len();
                    nodes.push(Node::default());
                    nodes[at].edges.push((unit, next));
                    next
                }
            };
        }
        nodes[at].matched |= 1u64 << i;
    }
    let mut queue = VecDeque::new();
    let root_matches = nodes[0].matched;
    for (_, child) in nodes[0].edges.clone() {
        nodes[child].matched |= root_matches;
        queue.push_back(child);
    }
    while let Some(at) = queue.pop_front() {
        for (unit, child) in nodes[at].edges.clone() {
            let fail = step(&nodes, nodes[at].fail, unit);
            nodes[child].fail = fail;
            let inherited = nodes[fail].matched;
            nodes[child].matched |= inherited;
            queue.push_back(child);
        }
    }
    nodes
}

fn match_units(nodes: &[Node], units: impl Iterator<Item = u16>, wanted: u64) -> u64 {
    let mut found = nodes[0].matched;
    let mut at = 0;
    if found == wanted { return found; }
    for unit in units {
        at = step(nodes, at, unit);
        found |= nodes[at].matched;
        if found == wanted { break; }
    }
    found
}

fn take_u32(input: &[u8], cursor: &mut usize) -> Option<u32> {
    let end = cursor.checked_add(4)?;
    let n = u32::from_le_bytes(input.get(*cursor..end)?.try_into().ok()?);
    *cursor = end;
    Some(n)
}

fn take_units<'a>(input: &'a [u8], cursor: &mut usize) -> Option<&'a [u8]> {
    let len = take_u32(input, cursor)? as usize;
    if len > MAX_UNITS { return None; }
    let end = cursor.checked_add(len.checked_mul(2)?)?;
    let bytes = input.get(*cursor..end)?;
    *cursor = end;
    Some(bytes)
}

fn units(bytes: &[u8]) -> impl Iterator<Item = u16> + '_ {
    bytes.chunks_exact(2).map(|chunk| u16::from_le_bytes([chunk[0], chunk[1]]))
}

fn run(input: &[u8], output: &mut [u8]) -> Option<()> {
    if input.len() > MAX_UNITS * 2 { return None; }
    let mut cursor = 0;
    let term_count = take_u32(input, &mut cursor)? as usize;
    let doc_count = take_u32(input, &mut cursor)? as usize;
    if term_count > MAX_TERMS || doc_count > MAX_DOCS || output.len() != doc_count.checked_mul(8)? { return None; }
    let mut patterns = Vec::with_capacity(term_count);
    let mut term_units = 0usize;
    for _ in 0..term_count {
        let data = take_units(input, &mut cursor)?;
        term_units = term_units.checked_add(data.len() / 2)?;
        if term_units > 65_536 { return None; }
        patterns.push(units(data).collect::<Vec<_>>());
    }
    let nodes = build(&patterns);
    let wanted = if term_count == 64 { u64::MAX } else { (1u64 << term_count) - 1 };
    for i in 0..doc_count {
        let data = take_units(input, &mut cursor)?;
        let matched = match_units(&nodes, units(data), wanted);
        output[i * 8..(i + 1) * 8].copy_from_slice(&matched.to_le_bytes());
    }
    if cursor != input.len() { return None; }
    Some(())
}

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut buffer = vec![0u8; len].into_boxed_slice();
    let ptr = buffer.as_mut_ptr();
    std::mem::forget(buffer);
    ptr
}

/// # Safety
/// ptr/len must be an outstanding buffer obtained from alloc(len).
#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if !ptr.is_null() { drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len))); }
}

/// # Safety
/// Both regions must be separate live allocations, sized as declared.
/// 0 = success; 1 = invalid input. Caller never uses output on failure.
#[no_mangle]
pub unsafe extern "C" fn match_batch(input_ptr: *const u8, input_len: usize, output_ptr: *mut u8, output_len: usize) -> u32 {
    if input_ptr.is_null() || output_ptr.is_null() || input_len > MAX_UNITS * 2 || output_len > MAX_DOCS * 8 { return 1; }
    let input = std::slice::from_raw_parts(input_ptr, input_len);
    let output = std::slice::from_raw_parts_mut(output_ptr, output_len);
    if run(input, output).is_some() { 0 } else { 1 }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn suffixes_empty_duplicates_and_surrogates() {
        let patterns = vec![vec![97,98], vec![98], vec![], vec![97,98], vec![0xd800], vec![0xdc00]];
        let nodes = build(&patterns);
        assert_eq!(match_units(&nodes, [97,98,0xd800].into_iter(), 63), 31);
        assert_eq!(match_units(&nodes, [0xdc00].into_iter(), 63), 36);
        assert_eq!(match_units(&nodes, [].into_iter(), 63), 4);
    }
    #[test]
    fn rejects_bad_lengths() {
        assert!(run(&[], &mut []).is_none());
        let mut truncated = vec![1,0,0,0, 1,0,0,0, 2,0,0,0, 97,0];
        assert!(run(&truncated, &mut [0;8]).is_none());
        truncated.extend([98,0, 1,0,0,0, 97,0]);
        assert!(run(&truncated, &mut [0;7]).is_none());
        assert!(run(&truncated, &mut [0;8]).is_some());
        truncated.push(0);
        assert!(run(&truncated, &mut [0;8]).is_none());
    }
}
