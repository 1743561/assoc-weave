# associative-memory 独立 bug hunt · round 2

日期：2026-12-27；角色：第二轮独立 bug 查找者（非 builder，只读 source，只新增报告/复现测试）。
范围（只新代码）：`src/storage/repository.mjs`、`src/services/write-service.mjs`、`src/services/confidence.mjs` 及其新增测试；
并用真实 `Repository` 做了写服务集成探针。旧 findings 没有重报；只有旧 F6 对新 repository 有直接影响时在文末标注。

复现测试：`test/bug-hunt-round2.test.mjs`（5 条，断言的是**设计要求的正确行为**，当前 5 条全红；全用 `:memory:`
SQLite，不写盘）。单跑：`node --test --test-concurrency=1 --test-isolation=none test/bug-hunt-round2.test.mjs`。
未改动任何既有 source/test/package。

## 0. 基线、测试数与边界

- **未加入本轮复现测试前，`npm test` = tests 205 / pass 205 / fail 0**（Node v24.22.2）；builder 的 205/205 自报属实。
  加入本报告 5 条复现测试后：**tests 210 / pass 205 / fail 5**，5 条均来自 `test/bug-hunt-round2.test.mjs`。
- `npm run test:isolated` 在本沙箱**没有跑完**：Node 默认的 per-file isolation 要 spawn 子进程/管道，得到 `spawn EPERM`。
  所以只能认证 `npm test` 的 `--test-isolation=none` 路径。该模式下 test 文件共用一个进程；我读了新旧测试的
  module-level 状态，新测试无全局 clock/随机数/可变模块状态，没发现串话；但“每文件隔离版”全绿未能实证。
- 真实集成探针：用真实 `Repository(':memory:')` + `createWriteService` 跑通 open → 去重 → 带 evidence 的
  appraise → 同 opKey replay → curious=false → anchor。**FakeStore 与 Repository 的主要 camelCase/JSON/boolean
  读回没有发现字段错位**；但真实集成也暴露出 F4（FakeStore 不 enforce FK，所以 205 绿掩盖了它）。
- 读码确认（未发现新问题）：两连接同 key 由 `BEGIN IMMEDIATE` 排序，锁内读/占 key 且 worker race 用例确实双连接；
  顶层失败/嵌套 savepoint 失败会 rollback；payload 对象 key 顺序不影响 hash；`get`/`set` 字段、JSON parse、
  boolean 转换、`learnedAt` 只读、`close()` 幂等都和 schema 对上；`computeConfidence` 的空数组默认 0.3 /
  provisional，纯函数在默认配置下不会把自证、重复、unknown kind 或空证据推成 active。

## 1. Findings

### R2-F1【高】`am_idempotency.result_json` 存下完整业务正文，违背“只存 id / 摘要不存正文”
- 位置：`src/storage/repository.mjs:600-610` 把 `fn` 的整个结果 `JSON.stringify` 后写入 `result_json`，
  `:587` replay 原样 `JSON.parse`；`getIdempotency()`（`:614-631`）注释写“never stores body text”，实际返回完整正文。
  `src/services/write-service.mjs:807-817` 的成功结果含完整 `record`、`appraisal`，`:682-694` 的拒绝结果也含
  `appraisal`。`record` 里有 `herWords`/`gist`，`appraisal` 里有 `herWords`/`candidate`，`question`/`interest`
  里还有原话与 gap。
- 证据（R2-F1，真实 Repository）：`appraiseAndCommit` 的 `result_json` 中直接能 grep 到
  `"herWords":"只该留在 canonical 里的私密原话"`、
  `"gist":"只该留在 canonical 里的候选 gist"` 及整个 `record`/`appraisal`；
  测试失败输出完整打印了这份 `result_json`。这不是只存 id。
- 违背：设计 v1.1 `:467`、`:511`；architecture `:253`、`:256`；tasks M1-02 `:64` 都明确写
  “`am_idempotency.result_json`／`am_audit` 只存 id／摘要不留正文”。而且 `getIdempotency()` 把正文原样交回
  control surface。后续 `forget` 只清 canonical 正文时，这份回执仍是残留副本（包括 health anchor 的原话）。
- 建议：回执只落 id / digest / revision（拒绝结果只存 code + appraisalId 等），replay 时按 id 从 canonical
  重建对外结果；至少给 result_json 建白名单并保证 `forget` 同事务清回执。回归断言应检查原始 `result_json`
  不含 `herWords`/`gist`/`candidate`，而不只是深比较对象。

### R2-F2【中】瞬态 confidence UNAVAILABLE 被当成“已完成结果”提交并缓存；同一 opKey 永远重放失败，且题已被改成 answered
- 位置：`src/services/write-service.mjs:326-361` 的 `evaluateConfidence` 把 policy throw / 非法结果收成
  `fail(UNAVAILABLE)`；`appraiseCuriosity` `:717-738` 返回这个普通对象而非 throw。`runOperation` 仍走
  `executeOperation`，于是 `repository.mjs:595-610` 把这个 `ok:false` 当成功结果写回执并 COMMIT。
  更早 `:641-671` 已先把 Question/Interest 状态改了（此路径在 confidence 之前）。
- 证据（R2-F2，真实 Repository）：policy 第一次 throw、之后恢复。
  第一次 `appraiseAndCommit` 返回 `{ok:false, code:'UNAVAILABLE', replayed:false}`，但
  question/interest 已是 `answered/answered`，`am_appraisal`=1、`am_record`=0；
  policy 恢复后用**同一 opKey**重试：`{ok:false, code:'UNAVAILABLE', replayed:true}`，policyCalls 仍为 1，
  永远不写 record。换新 opKey 才会成功，并产生第二条 appraisal。
- 影响：UNAVAILABLE 本应是内部失败/可重试（architecture `:243` 任何一步失败全回滚；tasks M1-02 `:64` 失败回滚占位、可重试）。
  现在一次瞬态故障把失败永久烘焙成成功幂等回执，还把题改为已答但并没有 MemoryRecord。policy 失败时保留
  Appraisal 的既有测试（`write-service.test.mjs:921-947`）没有覆盖 state 和同 opKey 重试。
- 建议：把 confidence 基础设施失败改为在 tx 内 throw（整事务 rollback，含 placeholder/状态），或走不缓存
  `UNAVAILABLE` 的显式可重试路径；先写 appraisal 的特殊需求只适用于 gate 拒绝，不应扩大到内部错误。
  增加“恢复后同 key 可成功、状态未提前改变”的回归。

### R2-F3【中】`appraise_and_commit` 不校验 OpenQuestion 状态，能把 answered/retired 题原地改回 open
- 位置：`src/services/write-service.mjs:531-537` 只 `getQuestion` 判存在；`:641-671` 直接按 `nextStates`
  `updateQuestion` / `updateInterest`，没有 allowed state guard。`resolved:false` + `decision:'skip'` 的
  next 是 open/open，因此终态也会被改回 live。
- 证据（R2-F3）：先合法 `resolved:true` → question/interest 都 `answered`（question 已是好奇饱和）。
  再用新 opKey 对**同一 questionId**调用 `curious:true, decision:'skip'`（未带新证据）→ `ok:true`，
  `getQuestion(id).state === 'open'`，interest 也回 `open`，并又写一条 record。
- 违背：设计 v1.1 状态表 `:277-278`、`:292` 只允许 `open ↔ in_check ↔ parked → answered/retired`；
  `:295` 明确“想继续追问就新建一条问题”、重开要新建 OpenQuestion 并把 `reopenedFrom` 指回旧题；
  architecture `:249` 要求状态校验。现在 answered 的“不再主动提示”被普通 appraise 永久推翻。
- 建议：载入后校验当前 state，只放行合法源状态（终态 answered/retired 拒绝并返回 STALE/INVALID；重开另建
  question + `reopenedFrom`）；同步修 `nextStates` 不应有从 answered/retired 回 open 的边，并补终态保护测试。

### R2-F4【低】`openQuestion(origin='encounter')` 的未知 encounterId 透出原始 `ERR_SQLITE_ERROR`；FakeStore/FK 约束掩盖
- 位置：`src/services/write-service.mjs:427-457` 只校验 originRef 是非空字符串，没查 encounter 存在；
  `Repository.insertQuestion` 的 FK 抛 SQLite 错，`runOperation` `:309-318` 直接把任意 `error.code` 透出。
- 证据（R2-F4，真实 Repository）：`origin:'encounter', originEncounterId:'encounter-does-not-exist'` →
  `{ok:false, code:'ERR_SQLITE_ERROR', detail:'FOREIGN KEY constraint failed'}`。无题/无回执（事务确实回了）。
  假 store 没有 FK，`write-service.test.mjs:359-405` 只用 FakeStore 就看不到；205 绿不代表真实集成全覆盖。
- 违背：设计错误面只保留六类，非法字段应是 `INVALID`；现在客户端拿 SQLite 内部错误码。
- 建议：tx 内先 `getEncounter(originRef)` 判存在并返回 INVALID；`runOperation` 对非预期存储错误映射
  UNAVAILABLE，不要让任意 `error.code` 泄漏。加一条真实 Repository 的 origin=encounter 拒绝测试。

### R2-F5【中】一条 snapshot_verified + 一条 attested 就能凑成 0.7 并 `activeEligible=true`，弱证据实际抬了 active
- 位置：`src/services/confidence.mjs:398-402` 把强/弱证据合并成 group 数；`:421-426` 的
  `activeEligible = !disputed && snapshotVerified > 0 && confidence >= activeThreshold` 只要求“至少一条强”，
  `:442-448` 因此给了 `active_eligible_by_snapshot_verified`。`allowActive:true` 时 `:426` 直接推荐 active。
- 证据（R2-F5，直接调用）：`[一条 snapshot_verified web, 一条 attested_by_her said]`，
  `counts={counted:2,snapshotVerified:1,attested:1}`、`confidence:0.7`、`activeEligible:true`；
  `allowActive:true` → `recommendedState:'active'`。没有那条 attested，单条 snapshot 只有 0.5、
  `activeEligible:false`——所以 weak evidence 正是跨阈值的那一条。
- 当前默认 `allowActive:false`，所以推荐态仍是 provisional、不会立刻写 active；错的是 activeEligible /
  eligibleStates 资格与显式开启后的推荐态，仍违反“attested 不抬 active”的口径。
- 违背：设计 v1.1 I4、`:495` 的 active 阈值行及 M1-08 反复写“只有 snapshot_verified 可支撑 active，
  attested_by_her / 自引 / 口述不抬 active”。现有测试只测“全是 attested”与“全是 snapshot”，没测混合。
- 建议：active 资格不能由弱证据凑数。可要求参与 counted 的证据全部 strong（或另定义 snapshot-only 的
  0.5/0.7 计数）；至少 `activeEligible` 不能仅因 `snapshotVerified>0` 且总数达标。若团队口径其实是
  “至少一条强即可”，请在设计/政策注释写清并新增混合口径测试；不能两面都按“attested 不抬 active”宣称。

### 低危 / 口径补充（不改变上面的排序）
- **R2-L1** `recordAnchor` 没有拒绝 `confidence` / `confidenceAfter` 字段：`:539-544` 只在 curiosity 分支
  `hasOwn` 拒绝；`:996-1011` anchor 路径没有。实测 `recordAnchor({..., confidenceAfter:0.99, confidence:0.99})`
  仍 `ok:true`，存成服务端 0.7（数值未信，但违反 write-service 顶部“输入不接受 confidence/confidenceAfter”）。
  建议统一入口拒绝；纯函数 `computeConfidence` 忽略它们是正确行为，不代表 HTTP/service 层可以静默收。
- **R2-L2** `executeOperation` 的通用返回值被 JSON 静默改造：`result === undefined` 被 `:602` 变成 `null`，首调即返回
  `{replayed:false,result:null}`；对象里的 function/undefined 属性被 `JSON.stringify` 丢弃（实测
  `{ok:true, fn(){}, undef:undefined}` → `{replayed:false,result:{ok:true}}`），不报 INVALID。若契约允许任意 T 返回，
  这条“T”已不保真；建议 undefined 用显式 sentinel 或拒绝，并拒绝函数/非有限数，而不是静默降级。
- **R2-L3** `allowActive:false` 只是传给注入 policy 的 advisory；`evaluateConfidence` 只校验
  `recommendedState` 是 provisional/active，未再检查 allowActive。实测 `createWriteService({allowActive:false,
  confidencePolicy:()=>({confidence:0.99,recommendedState:'active'})})` 写出了 state `active`。
  默认 `computeConfidence` 是安全的（不会这样返回）；但“DEC-01 默认不自动升 active”在服务边界没有被硬保证。
  建议 service 在 `allowActive!==true` 时直接拒绝 policy 的 active。
- **R2-L4** `openQuestion` 的 owner 检查可省略：`:386-392` 只在 channelId **已给且**不为 owner:desk 时拒绝，
  channelId=undefined/null 都过；appraise/anchor 完全不看 channelId。M1-03 的 Session Gate 尚未交付，按 scope
  可暂不算 write-service bug；但若这是当前实际写入口，缺/空 channel 绕过与“all writes recheck”冲突，需接好前不当作已授权。
- 旧 F6 仍直接影响新 repository：`payload:undefined` 与 `payload:null` 的 hash 相同，实测第二次会 replay 第一次的
  结果；`function` 顶层也会同样折叠。**这是旧 F6，不另计新 finding。** 它现在会让 `executeOperation` 错判
  payload 冲突，建议随旧 F6 一起修。
- README 仍写着“没有 Repository／查询／写 API、未实现 open_question/appraise/record_anchor”等旧范围，
  与当前新 source 不相符；是文档 stale，不是运行时 bug。

## 2. 测试质量

- 205 数对；无断言空转/全局 skip。新测试文件都 import 真实 source；F1-F5 的确抓住实际 SQLite 行为。
- **主要盲点：`test/write-service.test.mjs` 只用自建 FakeStore，整个 suite 没有 `createWriteService(new Repository(...))`
  的集成测试。** FakeStore 不完整 enforce SQLite 的 FK/CHECK/列类型；R2-F4（未知 encounter）就是被它掩盖的真实差异。
  F1 的持久化正文和 F2 的 idempotency 回放语义也都只有真实 Repository 才看得见。
- `repository.test.mjs` 的 worker race 用例是真实双连接，断言了恰好一个 business effect，且在本机 `npm test` 中通过；
  它不声称验证 service 层。嵌套 savepoint/rollback 用例真实。
- `confidence.test.mjs` 覆盖权重/自证/重复/阈值/未知类型/空数组/allowActive；默认路径没有发现能“dangerously
  active”的输入。其 DEDUPE 只用独立 id 的完整快照 fixture，未测 URL 大小写/query 重排这类归一化边界（未单列 bug）。
- `--test-isolation=none`：205 绿是同进程结果；本环境 `test:isolated` spawn EPERM 无法对照验证，报告不把它当全绿。
- 我发现的所有证据都可复用 `test/bug-hunt-round2.test.mjs`（5 条红）；没有改动任何既有 test/source。

## 3. 本报告外未做的修改

没有修 source，没有改 migration/schema/package，也没有碰真实 provider/profile/旧 memsys 数据。新增仅本报告和
`test/bug-hunt-round2.test.mjs`；所有探针使用 `:memory:` SQLite 或 `os.tmpdir()` 下的临时库，临时库均已清理。
