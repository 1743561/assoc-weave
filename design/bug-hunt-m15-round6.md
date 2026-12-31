# associative-memory M15-06 / M15-07 / M2-03 独立 bug hunt · round 6

日期：2026-12-27。范围：本轮新增 `encounter-service`（M15-06）、`dnm.mjs` 共享
DoNotMention（M15-07）、`cleanup-service` + `002_cleanup_forget.sql`（M2-03）。
**只新增** `test/bug-hunt-m15-round6.test.mjs`（7 条）与本报告；未改 source / 既有测试。
全部 repro 用私有 `:memory:` Repository（固定时间，无文件写入）；`isolation` 仍绿。

## 0. 计数

- 审计前：`npm test` → **480 / 480 pass**。
- 加 repro 后：**487 tests / 480 pass / 7 fail**（7 fail 全是下面的期望正确行为）。
- 单跑：`node --test --test-concurrency=1 --test-isolation=none test/bug-hunt-m15-round6.test.mjs`
  → 7 tests / 0 pass / 7 fail。

## 1. 发现

### BH-R6-1【中】encounter 每日 1 问只写在 encounter-service；直接走
`writeService.openQuestion({origin:'encounter'})` / `handle.write(action:'open_question')`
同 UTC 日可无限开 encounter 题（builder 报告已自陈为“未解#1”，但仍是实现层绕过）

- 位置：`encounter-service.mjs:526` `sparkUsedToday()` 只在 `sparkInTransaction` 里查；
  `write-service.mjs:603 openQuestion()` 对 `origin==='encounter'` 只查 encounter 是否存在 /
  noticed / 未过 TTL，然后直接 `insertQuestion`，**没有日限**。`handle.mjs:1091` 的
  `handle.write({action:'open_question'})` 与 `handle.internal.open_question` 都直达它。
- 复现（tests:96-147）：同 UTC 日 `recordEncounter` 两次 → 对两个 noticed encounter 各调
  `write.openQuestion({...,origin:'encounter',originEncounterId})` → **两次都 `ok:true`**
  （断言第二次应为 `DAILY_LIMIT` 失败），实际当天 `origin='encounter'` question 变成 2 条。
- 影响：设计“由 encounter 带来的新问题每天最多 1 个”被绕过。日限检查本身其实已把
  `am_question.origin='encounter'` 的当日行算入（所以之后再经 encounter-service spark 会被
  DAILY_LIMIT），但 write 路径从不拒绝第三次/第二次 open。`handle.write` 还是公开
  write 动作（open_question），不是私有 debug 口。
- 建议：把 `origin==='encounter'` 的日限判断下沉到 `writeService.openQuestion` 的同一事务
  （或 write-service 的 origin-encounter 分支），和 `sparkUsedToday` 共用一个 helper；
  deduped 也要计入（已有 `encounter_sparked` audit 的计数可保留）。回归：同一 UTC 日
  encounter-service 与 direct openQuestion 混用，当天 encounter 题总数 ≤1。

### BH-R6-2【低】`createEncounterService({ttlMs})` / provider `encounterTtlMs` 选项是死配置：
record_encounter 始终写 24h

- 位置：`encounter-service.mjs:262` 接受并校验 `ttlMs`、`:767` 暴露 `ttlMs`；但 `:349-359`
  调 core `createEncounter({...})` 时不传它，core `encounter.mjs:157` 硬写
  `ENCOUNTER_TTL_MS`（24h）。`associative-memory-provider.mjs:202` 把 `encounterTtlMs` 传成 `ttlMs`。
- 复现（tests:149-179）：`ttlMs:1000` → `ttlAt` 仍为 `T0+24h`（断言应为 `T0+1000ms` 失败）；
  `encounter.ttlMs===1000` 却和实际行不符。
- 建议：core `createEncounter` 接受 `ttlMs`（默认 24h）并让 service 传入；或删除该选项、
  provider 的 `encounterTtlMs`，不要暴露无效配置。回归：配置 1s 后第 2 秒 spark 应 EXPIRED、
  sweep 应到期。

### BH-R6-3【中】DoNotMention term 的 question haystack 只有 text/herWords/gap.missing；
`recall.questions` 返回的是**完整** question 对象，term 若只在 whyNow / gap.known / gap.guesses
→ 禁词原样读出

- 位置：`dnm.mjs:115-118 questionDnmHaystack()` 只拼 `text`、`herWords`、`gap.missing`；
  `recall-service.mjs:643-648` 把 `{question: candidate, ...}`（整个 hydration）放进
  `questions` 返回；`projection` 的 clue 只显示 text/herWords，所以只漏 recall.questions。
- 复现（tests:181-224）：question 的 text/herWords/gap.missing 都不含 term，`gap.known=[term]`、
  `gap.guesses=[term]`、`whyNow='因为'+term`；control 用 term 加 DNM 后
  `recall.recall({query:''})` 仍返回 1 条 question，`JSON.stringify(out.questions)` 含 term。
- 影响：DoNotMention 硬过滤被绕过（“别提”的词仍进入 recall 的 OpenQuestion 结果对象）。
- 建议：`questionDnmHaystack` 加 whyNow、gap.known/guesses（或改为任何会被序列化返回的
  文本字段都过 term）；或 recall.questions 只返回白名单纯字段（id/text/herWords/gap.missing）。
  同口径的 `recordDnmHaystack` 见 BH-R6-4。

### BH-R6-4【低-中】record term haystack 只查 gist/herWords；`recall.hits[].record` 是完整 record，
term 只在 `anchorSourceRef` 仍原样返回

- 位置：`dnm.mjs:111-113 recordDnmHaystack()` 仅 gist/herWords；`recall-service.mjs:571-612`
  hit 里放 hydrated `record`（含 anchorSourceRef 等）。
- 复现（tests:226-250）：anchor record 的 gist/herWords 不含 term，`anchorSourceRef` 含 term；
  term DNM 后 `recall({query:'普通'})` 命中该 record，`JSON.stringify(out.hits)` 含 term。
- 建议：term haystack 纳入 anchorSourceRef（及任何 `read`/hit 会返回的文本字段），
  或把 hit/read 的 record 投影收敛到 clue 已脱敏字段。

### BH-R6-5【低】cleanup 的向量闸 validTo 边界写反：`validTo < now` 放过了
`validTo === now`（recall/硬过滤是 `<=`）

- 位置：`cleanup-service.mjs:213 vectorVisibility()`：`if (record.validTo && toEpochMs(...) < nowMs)`。
  对比 `dnm.mjs:219 dnmTimeValid`（`validTo.ms <= nowMs` 隐藏）与
  `indexer.mjs:366 recordTimeValid` 同 `<=`。
- 复现（tests:252-270）：`validTo === T0` 的 active record，`filterVectorCandidateIds(...,
  {now:T0})` → `visible:['r6-rec-validto']`（断言应为 filtered）；同一时刻 recall 已隐藏它。
- 建议：复用 `dnmTimeValid` 的时间判定或改成 `<=`。边界同理核对 validFrom。

### BH-R6-6【低】cleanup 向量闸在 `now` 不可解析时 fail-open：所有有效期检查被跳过

- 位置：`cleanup-service.mjs:243-251` `toEpochMs` 抛错 → `nowMs=undefined`；`:288` 传
  `nowMs: undefined` 给 `vectorVisibility`，后者 `:208 if (options.nowMs !== undefined)` 为
  false → validFrom/validTo/expiresAt 全部跳过，返回 `visible`。DNM 的 nowMs 此时却回退到
  `Date.now()`（`:259`），口径也不一致。recall 遇坏时钟会抛 → UNAVAILABLE（R3-F2 的修复）。
- 复现（tests:272-291）：`now:'not-a-time'` → `visible:['r6-rec-badtime']`（断言应空）。
- 建议：坏 `now` 直接 fail closed（全部 filtered / `ok:false, code:'UNAVAILABLE'`），
  并让 DNM 的 now 同源；不要用 `Date.now()` 悄悄换时钟。

### BH-R6-7【低】`deletion_residual` 用子串扫 receipt/audit/meta 的**整个 JSON**（含 id/hash/meta key）；
一字正文 `gist:'a'` 的清白 forget 也报 residual=2

- 位置：`cleanup-service.mjs:425-467 measureDeletionResidual()`：receipt 扫 `result_json` 全串、
  audit `JSON.stringify(row)`（含 id、before/after sha256、action 名）、meta 的 `${key}\n${value}`。
- 复现（tests:293-304）：直接插 `gist:'a', herWords:'b'` → `control.deleteRecord` 成功、state
  forgotten、正文已空、无 FTS 行，但返回 `deletion_residual:2`。之前的手工复算：
  `checks={canonical:0,fts:0,vector:0,receipts:1,audit:1,meta:1}`，全是 'a'/'b' 恰好出现在
  随机 id/hex hash/meta key（如 `schema_version`）里的假命中。
- 影响：M2-03 的验收值 `deletion_residual=0` 对合法短正文不稳定（误报），也会掩盖真正的
  残留读数；当前实现无法区分“正文仍在”与“hex/id 巧合”。
- 建议：文本命中只扫真实自由文本字段（audit.note、meta 的 value、receipt 的非 id/hash 值），
  或先排除标识符/摘要字段 / 用边界分词；至少对单/双字符正文不要做全串 substring。
  回归：一字正文 forget 后 residual 0；真把正文塞回 audit note 仍 >0。

## 2. 已核、本轮未见新 bug（对 lead 清单的答复）

- encounter：TTL `now>=ttlAt`（含等号）、`occurredAt` 不参与 TTL、sweep 只动 noticed、坏 ttlAt
  逐行隔离、no-op sweep 不落回执、spark 后/expired 不能复活、await 回放同一 encounter、
  **不写** record/evidence/touch/question（spark 成功只经 writeService 建 Interest+Question）、
  record 的 audit 只 `sourceKind` 枚举、provider 入口重新 gate（unbound/channel/pause/release/
  disposed）——复验与既有 18 测一致；record 的 `sourceRef` 重复不成新漏洞（日限只数问题）。
- DNM：`scopeApplies` 的 session/channel/`*`/裸 session 语义、`expiresAt<=now` 边界、revoked、
  invalid expiry fail-closed、add/revoke 恢复可见；forget 不动 DNM 行；export 已按 scope+DNM
  过滤；没找到 supersede/restore 类绕过（仓库没有 restore 路径）；`control.list` 属 owner 管理面。
- cleanup：forget 同事务抹 gist/herWords + 删 FTS 行（坏 FTS DROP 的 fail-closed）、tombstone、
  reopen/rebuild 不复活、tombstone 写失败整笔回滚、002 列/索引/FK/数据保持（我另按 001 vs
  002 schema diff 复查：表/索引/FK 名单一致，只有 am_record 的 SQL 引号差异）；
  export 的 forgotten/DNM/PII/敏感整段脱敏；backup 明文是 owner 授权与保留期语义（报告已声明
  residual 不把旧备份算 0）。DNM 与 forget 无互相绕过。
- 未复现：跨 owner（本轮 encounter 表本无 owner 列，ownerId 隔离只是敏感卡的既有边界；
  不是新回归）；没有 restore 接口。

## 3. 建议修复顺序

1. BH-R6-1（日限实现层绕过）与 BH-R6-3/R6-4（DNM term 又漏两个字段）——都是隐私/预算。
2. BH-R6-2（ttlMs 选项失效）——改一句话。
3. BH-R6-5/R6-6（向量闸边界/fail-open）→ 复用 dnmTimeValid。
4. BH-R6-7（residual 误报）——清下噪声，别让验收指标失真。

修复 7 条后：`npm test` 应为 **487 / 487 pass**。

## 4. 复验（builder 修复后）

三 builder 修复 R6 后重跑：`test/bug-hunt-m15-round6.test.mjs` **7 / 7 pass**（BH-R6-1…7 全过）；
`npm test` → **499 / 499 pass**。上文 7 条原 repro 未改动。
