# Rust/WASM 替换报告 — Core Write Gate + visible-text 分类（2026-12-30）

> 主人 2026-12-30 指示：“能替换成 rust 编程的在隔离环境下替换测试，只要能替代上且没有任何问题就替换到记忆系统上”。
> 本轮选择 **core write-gates + hasVisibleText** 作为首个完整 Rust 替换：纯规则、无 I/O/无时钟、核心且边界清晰，可用 Rust→WASM 在 Node 中**同步**加载（无需 MSVC/native 链接器），不引入第三方 JS 依赖，不破坏 `core` 无 node builtins / 无非 `.mjs` 文件的隔离约束。

## 1. 替换范围

- 新增 Rust crate：`rust/associative-memory-core-gates/`
  - `Cargo.toml`（零依赖，`crate-type=cdylib`）
  - `src/lib.rs`：Rust/WASM ABI — `alloc`/`dealloc`/`visible_text`/`gate_curiosity`/`gate_anchor`
  - `src/unicode_table.rs`：由既有 JS Unicode 正则 `[\s\p{Cf}\p{M}\p{Cc}\p{Cs}\p{Cn}\p{Co}]` 生成的 802 条非可见标量区间表（保证与 JS 语义逐点一致）
- 构建脚本 `scripts/build-rust-wasm.mjs`：`cargo build --release --target wasm32-unknown-unknown` 后把 22,892 bytes wasm 以 base64 嵌入 `src/wasm/write-gates-wasm.mjs`（33,786 bytes ESM；同步 `WebAssembly.Module/Instance`，无 `node:fs`/Buffer 依赖）。
- 替换的核心模块：
  - `src/core/text.mjs`：`hasVisibleText` 委托 `visibleText`（Rust/WASM 引擎的 `visible_text`）；
  - `src/core/write-gates.mjs`：`gateCuriosity`/`gateAnchor` 的规则决策委托 Rust 导出的 `gate_curiosity`/`gate_anchor`；JS 仅保留 `now`/`reviewAt` 的 `toEpochMs` 解析与 `MemoryRuleError` 抛错契约、返回码到既有 code 字符串的映射，以及 `evaluateWriteGate` 的路由/类型检查。
- 未改：其余 core 模块、16 表 schema、provider/handle 契约、真实数据/config；core 仍无 I/O、无时钟、无第三方依赖、全部 `.mjs`。

## 2. 隔离测试与结果

| 验证 | 结果 |
|---|---|
| 既有 `test/write-gates.test.mjs` | 22/22 pass（所有 gate 正反例、严格 boolean、空白/零宽/组合字符、anchorKind、ownerConfirmed、reviewAt/now 错误契约、evaluateWriteGate 路由） |
| 新增 `test/write-gates-wasm.test.mjs`（3 测） | **3/3 pass**：WASM ABI/嵌入字节检查；`visibleText/hasVisibleText` 对空白/零宽/组合/emoji/私用区/未分配/孤立 surrogate 等语料逐点对照 JS 正则；gate code 优先级对照 |
| 隔离 sandbox 全量 `npm test`（workspace） | **784 / 784 pass，0 fail，0 skipped**（原 781 + 3） |
| pack sandbox 全量 `npm test` | **784 / 784 pass，0 fail，0 skipped** |
| 活插件壳 smoke（`plugin-shell-smoke.mjs`，fake ctx） | `ok:true`：providerRegistered=true、preStepHook=1、toolRegistered=true、bindOk=true、telemetryConfigured=true、warnings=[] |
| 活插件 `src/core/write-gates.mjs` 直接检查（从 live 目录 import） | `gateCuriosity({curious:true,herWords:'渡鸦'})→{ok:true}`；全角空格+`\u200B` → `{ok:false,code:'NO_HER_WORDS'}`；合法 anchor → `{ok:true}` |

- 隔离性：测试/构建只在 workspace/pack sandbox 与 Rust target 内；无真实 DB/profile/config 读写；真实库 mtime 不变（未触碰）。
- 无回归：所有原 781 测（含 core 104、write-service、provider、isolation 静态规则）保持通过；`isolation.test.mjs` 的“all source `.mjs` / core no builtins/no paths/no clock”仍通过。

## 3. 替换到记忆系统

- 工作区沙盒 `associative-memory` 与 pack 沙盒已同步 `src/core/text.mjs`、`src/core/write-gates.mjs`、`src/wasm/write-gates-wasm.mjs`、Rust crate 源与构建脚本。
- **已同步到 desktop profile 活插件** `...associative-memory-harness-pack-20261229-extracted\harness-plugin\dsh-plugin-associative-memory` 的 `src/`（备份 `.isolated/live-plugin-backup-before-rust-wasm-20261230`）。活插件 `plugin-shell-smoke` 与直接 gate 检查通过。
- **注意**：DSH 当前运行进程未重启；新 WASM 替换代码在磁盘上的活插件里，需重载/重启 DSH 后才在真实进程生效（与之前 host bridge 一样）；本轮未重启、未改真实 profile/config/DB。
- 构建复现（需 Rust toolchain + wasm32 target；本轮已临时安装 rustup stable 到用户目录）：
  ```powershell
  cd rust\associative-memory-core-gates
  cargo build --release --target wasm32-unknown-unknown
  cd ..\..
  node scripts/build-rust-wasm.mjs
  ```

## 4. 边界 / 后续

- 本轮只替换了 Write Gate + visible-text 分类；Indexer/Repository/Transfer 等仍为 JS，尚未评估性能收益，不宣称加速数据。
- Rust crate 源与生成的 `write-gates-wasm.mjs` 都保留；修改 Rust 后必须重新运行构建脚本生成 WASM ESM，否则运行的是旧嵌入字节。
- 未改 core 规则正文、没有新增阈值/依赖到 JS；WASM 仅执行纯决策，不访问文件、网络、环境或时钟。
- 后续若要把 Indexer/Repository 等也换 Rust，建议沿用“隔离 PoC → 全量契约测试 → 同步活插件（重载生效）”流程；但那些模块涉及 SQLite/文件/异步 I/O，需要 sidecar 或 native N-API，风险与构建复杂度明显更高。
