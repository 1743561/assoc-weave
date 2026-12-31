//! Rust/WASM write-gate engine for associative-memory (`src/core/write-gates.mjs`).
//!
//! Pure, no I/O, no clock. Exposes a tiny hand-written wasm ABI so Node can
//! load it synchronously without native builds or third-party JS packages.
//!
//! Return codes (shared with src/wasm/write-gates-wasm.mjs):
//!   curiosity: 0 ok, 1 NOT_CURIOUS, 2 NO_HER_WORDS
//!   anchor:    0 ok, 1 INVALID_ANCHOR_KIND, 2 ANCHOR_SOURCE_REQUIRED,
//!              3 OWNER_CONFIRMATION_REQUIRED, 4 INVALID_REVIEW_AT,
//!              5 REVIEW_AT_NOT_FUTURE
//!   visible_text: 1 visible, 0 not visible / invalid UTF-8 / null+len>0

mod unicode_table;

/// Mirrors the JS regex class [\s\p{Cf}\p{M}\p{Cc}\p{Cs}\p{Cn}\p{Co}] using
/// a generated sorted range table (see unicode_table.rs). Surrogates cannot
/// appear in a Rust `char` (and JS strips lone surrogates before encoding).
fn is_non_visible(c: char) -> bool {
    let cp = c as u32;
    let table = unicode_table::NON_VISIBLE_RANGES;
    let mut lo = 0usize;
    let mut hi = table.len();
    while lo < hi {
        let mid = (lo + hi) / 2;
        let (a, b) = table[mid];
        if cp < a {
            hi = mid;
        } else if cp > b {
            lo = mid + 1;
        } else {
            return true;
        }
    }
    false
}

/// Allocate a zeroed byte buffer in wasm linear memory for JS string encoding.
/// Must be freed with `dealloc(ptr, len)` using the same len.
#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return std::ptr::null_mut();
    }
    let mut boxed = vec![0u8; len].into_boxed_slice();
    let ptr = boxed.as_mut_ptr();
    std::mem::forget(boxed);
    ptr
}

/// Free a buffer allocated by `alloc`.
#[no_mangle]
pub unsafe extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    let _ = Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len));
}

/// 1 iff the UTF-8 bytes contain at least one visible char.
#[no_mangle]
pub unsafe extern "C" fn visible_text(ptr: *const u8, len: usize) -> i32 {
    if ptr.is_null() && len > 0 {
        return 0;
    }
    let bytes: &[u8] = if len == 0 {
        &[]
    } else {
        std::slice::from_raw_parts(ptr, len)
    };
    match std::str::from_utf8(bytes) {
        Ok(s) => {
            if s.chars().any(|c| !is_non_visible(c)) {
                1
            } else {
                0
            }
        }
        Err(_) => 0,
    }
}

/// Curiosity gate: strict `curious === true` + non-blank herWords string.
#[no_mangle]
pub extern "C" fn gate_curiosity(
    curious: i32,
    words_is_string: i32,
    words_ptr: *const u8,
    words_len: usize,
) -> i32 {
    if curious != 1 {
        return 1;
    }
    if words_is_string != 1 {
        return 2;
    }
    if unsafe { visible_text(words_ptr, words_len) } == 1 {
        0
    } else {
        2
    }
}

/// Anchor gate: known anchor kind, visible source ref, strict ownerConfirmed,
/// valid reviewAt, and reviewAt strictly after now (both epoch ms as f64;
/// epoch millisecond integers are exact in f64 well beyond year 9999).
#[no_mangle]
pub extern "C" fn gate_anchor(
    kind_code: i32,
    source_is_string: i32,
    source_ptr: *const u8,
    source_len: usize,
    owner_confirmed: i32,
    review_valid: i32,
    review_ms: f64,
    now_ms: f64,
) -> i32 {
    if !(0..=5).contains(&kind_code) {
        return 1;
    }
    if source_is_string != 1 || unsafe { visible_text(source_ptr, source_len) } != 1 {
        return 2;
    }
    if owner_confirmed != 1 {
        return 3;
    }
    if review_valid != 1 {
        return 4;
    }
    if !(review_ms > now_ms) {
        return 5;
    }
    0
}

/// Curiosity lifecycle state from absolute age: 0 fresh, 1 cooling, 2 dormant;
/// -1 on invalid inputs (non-finite, negative durations, dormant < cooling).
#[no_mangle]
pub extern "C" fn curiosity_state(
    last_ms: f64,
    now_ms: f64,
    cooling_ms: f64,
    dormant_ms: f64,
) -> i32 {
    if !(last_ms.is_finite()
        && now_ms.is_finite()
        && cooling_ms.is_finite()
        && dormant_ms.is_finite())
    {
        return -1;
    }
    if cooling_ms < 0.0 || dormant_ms < 0.0 || dormant_ms < cooling_ms {
        return -1;
    }
    let age_ms = now_ms - last_ms;
    if age_ms >= dormant_ms {
        2
    } else if age_ms >= cooling_ms {
        1
    } else {
        0
    }
}

/// Apply the cooling floor and one-way state rank rule.
/// `current`/`target` are 0 fresh, 1 cooling, 2 dormant. Returns the new state
/// code (target when it is deeper than current, else current); -1 if invalid.
#[no_mangle]
pub extern "C" fn decay_target(
    current: i32,
    target: i32,
    floor_applies: i32,
    importance_valid: i32,
    importance: f64,
    floor_threshold: f64,
) -> i32 {
    if !(0..=2).contains(&current) || !(0..=2).contains(&target) {
        return -1;
    }
    let mut next = target;
    if floor_applies == 1
        && next == 2
        && importance_valid == 1
        && importance.is_finite()
        && floor_threshold.is_finite()
        && importance >= floor_threshold
    {
        next = 1;
    }
    if next > current {
        next
    } else {
        current
    }
}
