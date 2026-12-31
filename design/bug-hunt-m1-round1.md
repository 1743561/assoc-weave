# associative-memory 独立 bug hunt · round 1

日期：2026-12-27；角色：独立 bug 查找者（非 builder，只读源码，只新增 `design/` 下本报告与复现脚本）。
范围：`src/core/lifecycle.mjs`、`write-gates.mjs`、`encounter.mjs`、`idempotency.mjs`、`time.mjs`、`src/storage/sqlite.mjs`、`migrations/001_initial.sql`、`test/*`、`scripts/probe-contract.mjs`。

复现脚本：`design/bug-hunt-m1-round1-repro.mjs`（在 sandbox 根目录 `node design/bug-hunt-m1-round1-repro.mjs`，只用 `:memory:` SQLite，不写磁盘）。
设计依据：`../design/associative-memory-design-v1.0.md`（含 v1.1 修订，下文只写 § 与行号）。
**没有改动任何现有 source/schema/test/package。**

## 0. 基线 / 旧问题确认

- **开始时** `npm test`（Node v24.22.2，`node --test --test-concurrency=1 --test-isolation=none`）：**tests 142 / pass 142 / fail 0 / skipped 0**。
  - `npm run test:core` = 104；`npm run test:schema` = 17；isolation 6；contract 15（真实 contract 已加载）。
  - 与 README 的“142 = 核心 104 + isolation 6 + contract 15 + schema 17”一致。
- **评审期间 builder 并发落盘了新文件**（`src/services/confidence.mjs`、`src/services/write-service.mjs`、`src/storage/repository.mjs`、`test/confidence.test.mjs`、`test/repository.test.mjs`，并改了 `test/isolation.test.mjs`）。我收尾时再跑 `npm test`：**tests 184 / pass 184 / fail 0**（新增 31+11 项左右，均为新 builder 的测试）。本报告 7 个发现都在我评审过的原 142 项对应的 core / schema 代码中；这些文件在我评审期间未被 builder 改（最后一次修改仍 13:43–14:16）。下面的计数（142）是我开始时的基线，最新全量为 184 全绿。
- **旧问题 1（state 不做校验）已修**：`lifecycle.mjs:61-63` 的 `isTouchableState` 只认严格 `'active' | 'provisional'`；`applyDecay` / `applyCuriosityTouch` 对缺失/null/空串/非字符串/其他 state 均 fail-closed。对应 `test/lifecycle.test.mjs:304-311, 655-671` 有真实断言（不是假对象自测）。
- **旧问题 2（缺真实 contract 默认不失败）已修**：`contract.test.mjs:32-56` 的 `contractTest` 在 `loaded===null` 且未设 `M0_ALLOW_MISSING_CONTRACT=1` 时用 `assert.fail` 注册成真正失败。
  - 实测：把 `DSH_PROFILE_DIR/DSH_HOME/USERPROFILE/HOME` 指向空临时目录后跑 `node --test ... test/contract.test.mjs` → 3 pass / **12 fail**（每条带 missing 提示）。
  - 实测：同一空环境加 `M0_ALLOW_MISSING_CONTRACT=1` → 3 pass / **12 skipped**（skip 文案含 missing gate），说明 skip env 真的 work，且只在该显式 opt-in 下走降级。
- **真实 contract 确实被 import**：`loadAssociativeMemoryContract()` → `C:\Users\admin\.dsh\profiles\desktop\node_modules\@ssamurias\dsh-fish\lib\memory-contract.js`（1069 bytes，SHA-256 `3F5195EA935CB4E520B56CBAC7C33BCC4E95BD457060E61F29AC86CA4CDF8B50`，mtime 2026-12-14 13:05:21 UTC，早于本轮全部 sandbox 文件）。全程只读，未被改。
- 没有 `assert.ok(true)` 空转；默认运行没有 skip/todo；测试都 import 真实 `src/*`；无只跑一部分的情况（`npm test` 不传文件、Node 发现全部 7 个测试文件）。

## 1. 发现（7 项 + 低危补充）

### F1【中】`createEncounter` 的 `noveltySignal` 默认值与校验违背设计 v1.1，且返回值无法写进 schema
- 位置：`src/core/encounter.mjs:52`（默认 `noveltySignal = null`）、`:73-78`（只拒非对象/数组）、`:89`（浅拷贝）；`test/encounter.test.mjs:96` 把这个默认值断言成“safe defaults”。
- 设计：§3.1 Encounter 表 `noveltySignal | object | {unfamiliarity, surprise, partialFamiliarity, learnability, cost}，0..1 ... | 全为 0`（`associative-memory-design-v1.0.md:261`）。
- 证据（repro F1）：
  - `createEncounter({...}).noveltySignal === null`；
  - `noveltySignal:{unfamiliarity:99, extra:'x', cost:'free'}` 被原样接受（无 0..1、无键校验）；
  - `am_encounter.novelty_signal` 是 `TEXT NOT NULL DEFAULT '{"unfamiliarity":0,...}'`，且 CHECK 还写了 `novelty_signal IS NULL OR (... json_type='object')`（`migrations/001_initial.sql:325-326`，NOT NULL 让 `IS NULL` 分支永远走不到）。
  - 用默认值入库报 **NOT NULL constraint failed**；传 JSON 文本 `'null'` 报 **CHECK constraint failed**；只有全零对象能成功。`createEncounter()` 的默认输出因此无法落库。
- 建议：默认改为全零五键对象；校验五个键为 0..1 数字（拒绝额外键或明确允许）；schema 去掉不可能命中的 `IS NULL` 分支。把 `encounter.test.mjs:96` 的断言改成设计值，并补“默认输出能插入 am_encounter”的交叉测试。

### F2【中】`applyCuriosityTouch` 放行缺失/空白 `opKey`，返回的 “Touch” 不合设计也不合 schema
- 位置：`src/core/lifecycle.mjs:312-323`（`opKey` 只在 `touch.opKey !== undefined` 时复制，从未要求非空）；`:193-201` 注释说返回值是 Touch。
- 设计：§3.1 Touch 表 `opKey / sourceRef? | string | 幂等键 ... | 必填`（`:203`）；schema `am_touch.op_key TEXT NOT NULL CHECK(length(trim(op_key))>0)` + UNIQUE（`001_initial.sql:259, 266`）。
- 证据（repro F2）：`applyCuriosityTouch(base, {via:'self_recall',success:true,sourceRef:'turn-1'}, {now})` 返回 `applied:true`，`touch` 没有 `opKey` 属性；`opKey:'   '` 也 `applied:true` 且被复制进 `appliedTouch`。现有所有 lifecycle 测试的 touch fixture 都不带 opKey（只测 applied），从未覆盖设计必填字段。
- 影响：本层产出的 Touch 不能插 `am_touch`（NOT NULL / CHECK）；上层若忘记补，就破坏幂等/审计键。
- 建议：成功路径要求 `opKey` 为非空白字符串（否则返回独立拒绝码，如 `OPKEY_REQUIRED`），或明确把 opKey 归属下沉并改文档/类型/schema 口径。补 `opKey` 缺失、空白、重复、合法传递的测试。若 opKey 是幂等层负责，至少不要在 core 返回一个标称 Touch 却缺必填字段的对象。
- 口径注意：设计公共类型段也说“opKey 归幂等层”，但 §3.1 的 Touch 表明列 `opKey 必填`，schema 也这么建。若团队决定“opKey 由 provider 幂等层补”，请把 `lifecycle.mjs` 的 JSDoc `Touch` typedef 与 README 明确写成可选，并避免把 `appliedTouch` 称归一化 Touch；否则这就是一个实缺口。

### F3【中】`newCuriosityRecord` 缺 `validFrom`，输出同样不能直接落 `am_record`
- 位置：`src/core/lifecycle.mjs:376-400` 返回字段清单；`migrations/001_initial.sql:198` `valid_from TEXT NOT NULL`（无默认）。
- 设计：§3.1 MemoryRecord `validFrom / validTo? / expiresAt? | ... | validFrom=写入时，其余 null`（`:180`）。
- 证据（repro F3）：`Object.hasOwn(newCuriosityRecord(...),'validFrom') === false`；PRAGMA 显示 `valid_from notnull=1 dflt_value=null`。测试只断言 `createdAt/lastTouchedAt` 等（`lifecycle.test.mjs:723-737`），没有 validFrom。
- 建议：工厂默认 `validFrom: nowIso`（并给出 `validTo:null / expiresAt:null`）；补“工厂输出满足 schema 必需列”的交叉测试。若将来由 repository 层统一填 `validFrom`，那至少是“工厂声称返回 MemoryRecord 但缺设计必需字段”的文档/一致性缺口（严重度可降为低）。

### F4【低】“非空白”检查只做 `trim()`，零宽字符（U+200B 等）可通过全部 gate
- 位置：`lifecycle.mjs:38-40, 256-258`；`write-gates.mjs:47, 77`；`encounter.mjs:18-20, 60-61`。
- 证据（repro F4）：`gateCuriosity({curious:true, herWords:'\u200b'})` → `{ok:true}`；`gateAnchor({...anchorSourceRef:'\u200b',...})` → `{ok:true}`；`applyCuriosityTouch` 的 `sourceRef:'\u200b'` → `applied:true`；`createEncounter` 的 `observedCue:'\u200b'` 接受。
- 影响：UI 上完全看不见的字符串可让“herWords 非空”“sourceRef 非空白”这些写入门条件形同虚设（Write Gate 只靠文本判断时尤其糟）。
- 建议：判“有内容”前去掉 Unicode 格式符（`\p{Cf}`）/零宽字符，再要求存在非空白字符；或统一一个 `hasVisibleText()` 工具。补 U+200B/U+FEFF/组合符的用例。

### F5【低】返回值是浅拷贝，数组/嵌套对象与调用方输入共享引用（“新对象”并不独立）
- 位置：`lifecycle.mjs:175`（applyDecay 无变化 `return {...record}`）、`:72-74`（rejectTouch）、`:303-310`（成功时只新建了 `touchKinds`，`evidenceIds` 等仍是原引用）；`encounter.mjs:89`（`noveltySignal` 只展开一层）。
- 证据（repro F5）：`applyDecay(base,{now:LAST}).evidenceIds === base.evidenceIds` true，`touchKinds` 也 true；被拒 touch 的 `result.record.evidenceIds === base.evidenceIds` true；`createEncounter({noveltySignal:{unfamiliarity:{deep:1}}})` 后 `encounter.noveltySignal.unfamiliarity === 输入.unfamiliarity` true。
- 影响：调用方只要 `next.evidenceIds.push(...)` / 改嵌套 signal，就会改到原记录；pure-rule 层承诺的“原对象不改”被返回别名绕过（尤其未来 repository 写回时）。
- 建议：至少复制数组字段（`evidenceIds`、`touchKinds`）；`noveltySignal` 深拷贝。或在文档里明确只是浅拷贝并禁止调用方修改。测试应加“修改返回值不影响输入”的断言。

### F6【低】`stableStringify` 把 boxed primitive / 顶层 function·symbol 折叠成会碰撞的字符串（与其 JSDoc 冲突）
- 位置：`src/core/idempotency.mjs:46-52`（`undefined/function/symbol` 都 `return 'null'`）、`:54-61`（只特别处理 Date，未处理包装对象）；JSDoc `:11-14` 明说“functions-as-top-level ... rejected with MemoryRuleError(INVALID)”；`test/idempotency.test.mjs:42-44` 把 `undefined → 'null'` 固化了。
- 证据（repro F6）：`stableStringify(new Number(1)) === '{}'`（JSON 是 `'1'`）、`new String('x') === '{"0":"x"}'`（JSON 是 `'"x"'`）、`new Boolean(true) === '{}'`；`stableStringify(function(){}) === stableStringify(Symbol('x')) === stableStringify(undefined) === stableStringify(null) === 'null'`。
- 影响：`IdempotencyLedger` 用该 key 判“同 payload”，`payload:null` 与 `payload:undefined`（或函数）会得到同一个 `payloadKey` → 可能错误 replay 或把本应冲突的调用当同一请求；JSDoc 行为与实际相反。
- 建议：按 JSDoc 拒绝顶层 function/symbol；对 boxed Number/String/Boolean 显式 `valueOf()`（或直接拒绝非 plain object）；`undefined` 顶层可按 JSON 语义处理但要写清且别与 null 共用 key。补这三个用例。

### F7【低】schema 的 JSON 列只校验“是 array/object”，不校验元素类型（Id[] / string[] / 数字范围）
- 位置：`migrations/001_initial.sql:323-324`（`entity_keys` 只 `json_type='array'`）、`:278-286`（`record_ids` 只要长度 >0 的 array）、`:49-53`（`gap.missing` 用 `json_extract` + `trim()`，数字会被隐式转成文本而通过）。
- 证据（repro F7）：`am_encounter.entity_keys='[1,2]'` 插入成功；`am_contradiction.record_ids='[1,2]'` 插入成功；先建 am_interest 后 `am_question.gap='{"missing":123}'` 插入成功。设计写的是 Id[] / string[] / missing: string。
- 建议：用 `json_each` + `type='text'`（并可加 `length(trim(value))>0`）约束；gap 用 `json_type(gap,'$.missing')='text'`。注意 SQLite CHECK 里的子查询不支持/有限，若不能用触发器或生成列。

### 低危补充（不计入上面 7 条）
- `applyDecay` 的 `coolingFloorEnabled` 只判 `!== false`（`lifecycle.mjs:161-164`）：`0`、`''`、`null` 都仍启用 floor（repro：`coolingFloorEnabled:0` 的高 importance 记录仍停 cooling）。与 write-gate 的严格布尔口径不一致；建议 `=== true` 或仅接受 boolean / 显式 throw。
- `toEpochMs('0050-01-01')` 抛 INVALID：`isRealCalendarDate` 用 `Date.UTC(year,...)`，JS 把 0–99 年映射到 1900–1999，误拒合法 ISO 年份（`time.mjs:18-25`，repro 实测）。建议用 `setUTCFullYear` 或纯算术校验。另有限数字 > `8.64e15` 通过 `toEpochMs` 后 `toIsoTime` 会抛 RangeError 而不是 MemoryRuleError。
- `am_record` 的 anchor CHECK 只看 `review_at IS NOT NULL`，空串 `review_at=''` 能过（repro 已有）；`am_contradiction` 允许 `state='resolved'` 且 `resolution IS NULL`、`dismissed` + `superseded`。DB CHECK 是最后防线，但可再收紧。

## 2. 测试质量观察（不是源码 bug，但影响“142 全绿”的可信度）

- `contract.test.mjs:658-688` 的 mtime/size 检查只在**同一个测试内**取前后两次；没有安装初始基线/hash（仓库里也没有保存预期 sha）。因此“被测前文件已被改”不会被抓；一次等长同 mtime 的改写也能逃过。真正的只读证明来自本次独立核验：mtime 早于本轮、sha256 `3F51…F8B50`、文件 1069 bytes（可用作基线）。另外 `if (loaded)` 内才做这个检查；走 skip 路线时无此断言。
- `schema.test.mjs:526-554` 用 `PRAGMA index_info` 只验索引列名，**没有验方向**：设计要求 `idx_am_touch_record_at(record_id, at DESC)`，迁移也写了 DESC，但把 DESC 改成 ASC 测试仍全绿（`index_xinfo` 的 desc 才有）。`idx_am_touch_record_success_at` 同理未验顺序。`uq_am_question_live_per_interest` 的 WHERE 子句是用 SQL 文本 regex 验的（可被格式绕过，但当前没问题）。
- 测试把一些**与设计冲突的行为固化成了断言**：`encounter.test.mjs:96`（noveltySignal null）即 F1；lifecycle 全部 touch fixture 缺 opKey 即 F2；从未断言 newCuriosityRecord 的 validFrom 即 F3。修 bug 时需要同步改这些断言。
- 未发现 `assert.ok(true)`、`test.skip` 无条件跳过、或只断言自己造的假对象而绕开真实实现的“假测试”。所有规则测试都 import `../src/index.mjs`；schema 测试真实开 `node:sqlite`；contract 测试拿真实模块比对 `fixtures/contract-vector.json`（且比对了 `Object.keys(module)` 全集）。

## 3. 重点检查过、未发现问题的部分（防止误报）

- 时间：14/28 边界用绝对毫秒、闭区间（`≥`）；`curiosityStateAt` 用 epoch 差，无本机时区/DST 依赖；无时区 date-time 被拒；带 offset/裸日期归一化正确；明显非法日期（02-30、13 月）被拒。
- 只降不升、floor（`importance ≥` 默认 0.8、可关/改阈值）、anchor 不进 14/28、state 白名单、`at` 入参拒绝；实测符合 README/设计。
- injected/inquiryIds/evidenceIds：array 和 Set 都支持，重复 id 的 Set 去重，空白 id 不算 id，explore 同时带 inquiry+evidence 任一不匹配即拒；self_recall 只受 injected 约束，explore 不受 injected 约束。
- write-gates：extra 字段无法救 curiosity/anchor 任一失败；`Object.create(null)` 对象可以正常路由；`reviewAt===now` 拒绝、严格 >；`now` 缺失/坏会 throw INVALID。
- encounter：`now >= ttlAt` 即过期（含等号）；`occurredAt` 不参与 TTL；success 需要 `curious===true` 且 herWords 非空白 + questionId；拒绝时不改原对象；expired 优先于 curious。
- idempotency：并发同 key 同 payload 只跑一次（含 7 路并发）；完成后 replay；不同 method/payload conflict；fn throw/reject 后条目不缓存，等待者都收到错，重试可重新跑；失败不会误删后来的新条目（有 `this.#entries.get(opKey)===entry` 判断）；同步 throw 也被 async IIFE 的 try/catch 接住。`stableStringify` 的 key 排序/数组顺序/循环/NaN/Infinity/BigInt/Map/Set 拒绝都符合文档。
- SQLite：`openDb` 的 WAL / `foreign_keys=ON` / busy_timeout=5000 实测；16 表 + `schema_migrations`；24 个 FK 全 `ON DELETE RESTRICT`；`PRAGMA foreign_key_check/integrity_check` 通过；删除被引用行被拒；重复 apply 幂等；失败迁移整条回滚并留下可重试；checksum 漂移抛错；`learned_at` 虚拟生成列；部分唯一索引真的拦第二个 open/in_check。
