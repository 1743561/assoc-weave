# Rust/WASM core modules

## associative-memory-core-gates

Replaces `src/core/write-gates.mjs` decision logic and `src/core/text.mjs`
`hasVisibleText` classification. Pure, zero I/O, zero clock, zero Rust
dependencies; compiled to `wasm32-unknown-unknown` and embedded as a local ESM
module at `src/wasm/write-gates-wasm.mjs` by `scripts/build-rust-wasm.mjs`.

Build (requires `rustc`/`cargo` with target `wasm32-unknown-unknown`):

```powershell
cd rust\associative-memory-core-gates
cargo build --release --target wasm32-unknown-unknown
cd ..\..
node scripts/build-rust-wasm.mjs
```

`src/unicode_table.rs` is generated from the original JS Unicode regex
`[\s\p{Cf}\p{M}\p{Cc}\p{Cs}\p{Cn}\p{Co}]` so the WASM classifier matches the
previous JS semantics point-for-point; lone UTF-16 surrogates are stripped
before UTF-8 encoding by the JS wrapper because Rust `char`/UTF-8 cannot carry
them.

The tiny ABI is hand-written (no wasm-bindgen): `alloc`/`dealloc`,
`visible_text`, `gate_curiosity`, `gate_anchor`; return codes are documented in
`src/lib.rs` and mapped to existing `CORE` code strings in
`src/core/write-gates.mjs`.
