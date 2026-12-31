# M15-06 Encounter / record_encounter / TTL — 实现报告

日期：2026-12-27；范围：M15-06（依赖 M1-03、M15-01）。仅本地隔离层：
无真实 fish 接入、无新表/新迁移、无第三方依赖、未新增定时器。

## 改动文件

- 新增 `src/services/encounter-service.mjs`：Encounter inbox 服务（record / spark / ignore / TTL sweep）。
- 新增 `src/services/encounter-limit.mjs`：所有 origin='encounter' open_question 共用
  的 UTC 日限额 helper（`utcDayWindow` / `withinUtcDayWindow` / `encounterQuestionUsedToday`
  / `ENCOUNTER_SPARKED_AUDIT`）。
- 修改 `src/services/write-service.mjs`：openQuestion 的 origin='encounter' 分支在
  同一事务内用 encounter-limit helper 强执日限；成功（新题或 dedupe）写
  `encounter_sparked` audit；新增 `WRITE_SERVICE_CODES.DAILY_LIMIT`。
- 修改 `src/core/encounter.mjs`：`createEncounter` 接受 `ttlMs`（默认 24h；非法
  -> INVALID），service 的 ttlMs 真的落到 ttlAt。
- 修改 `src/provider/handle.mjs`：新增 Session Gate 约束的 `internal.record_encounter` /
  `internal.encounter.*` 与 `internal.maintenance.runEncounterSweep` 入口；不改 11 个 fish
  contract 方法，也不改 `Object.keys(handle)`。
- 修改 `src/provider/associative-memory-provider.mjs`：每 provider 建一个共享 `encounterService`
  （与 write-service 同一 repository / 同一 `opts.now`），传给 handle；新增
  `provider.runEncounterMaintenance(input)` 与返回字段 `encounterService`。
- 新增 `test/encounter-service.test.mjs` 26 条（全部真 `Repository` + SQLite）。
- 修改 `test/write-service.test.mjs`：旧「同日两个 encounter 题都成功」的用例改成
  同日第二题 DAILY_LIMIT、跨UTC日再开（M15-06 日限落地后的正确期望）。
- 更新 `README.md`（M15-06 章节 + 测试计数）。

未改：recall-service、projection、indexer、repository、schema/migration、package.json、
isolation.test.mjs。

## Service API

```js
const encounter = createEncounterService({
  store,                 // Repository（也可用 repository 字段）
  writeService,          // 必须有 openQuestion()
  now, newId,            // 可注入；now 是 provider now
  policyVersion, ttlMs,  // ttlMs 默认 core 的 ENCOUNTER_TTL_MS = 24h
});
```

返回 `{ recordEncounter, record_encounter, sparkEncounter, spark_encounter, spark,
ignoreEncounter, ignore, sweepExpired, sweep, expireDue, ttlMs, policyVersion }`。

### recordEncounter(request) / record_encounter

```js
recordEncounter({ opKey, sourceKind, sourceRef, observedCue,
                  contextSnippet?, occurredAt?, entityKeys?, noveltySignal? })
// -> { ok:true, encounter, encounterId, replayed }
//  | { ok:false, code:'INVALID'|'STALE'|'UNAVAILABLE', detail, replayed:false }
```

- 先 `store.executeOperation({ opKey, method:'record_encounter', payload, at: now })`：
  同 key 同 payload → 回放同一 `encounterId`（`replayed:true`）；同 key 改 payload → `STALE`。
  校验失败在事务内抛 `INVALID` → 占位回滚，不污染该 opKey。
- 行由 core `createEncounter` 构造：`state='noticed'`、`ttlAt = provider now + ttlMs`
  （默认 24h）
  （不是 occurredAt+24h）、`createdAt/updatedAt=now`、`occurredAt` 缺省 now、
  `contextSnippet` 缺省 null、`entityKeys` 缺省 []、`noveltySignal` 缺省全零五键。
- 必填/枚举校验全部复用 core：`sourceKind ∈ {world_look, ambient_event,
  conversation_mention, tool_output, read_snippet}`、非空 `sourceRef` / `observedCue` /
  `opKey`；可选字段类型也由 core 校验（noveltySignal 只允许五个 0..1 数字）。
- 只写 `am_encounter` + 1 条 `am_audit`（`action='encounter_noticed'`, actor=`provider`,
  `policyVersion`, note=`sourceKind=...`）。**不**写 `am_record` / `am_evidence` /
  `am_touch` / `am_inquiry` / `am_question` / `am_interest`；**没有**搜索或 index 调用。
- `contextSnippet` / `observedCue` 按 untrusted cue 原文存储，不提升为 Evidence；
  审计 note 只放枚举/id，不放原文。

### sparkEncounter(request) / spark

```js
sparkEncounter({ opKey, encounterId, curious, herWords, whyNow, gap,
                 whyInteresting?, text?, fromEventIds? })
// -> { ok:true, encounter, encounterId, question, questionId, interestId,
//      interest, deduped, replayed }
//  | { ok:false, code, detail?, encounterId?, encounter?, replayed }
```

- 外层 opKey（method=`encounter_spark`）包住内层 `writeService.openQuestion`
  （内层 opKey = `<外层 opKey>::open_question`）；同一外层 key+payload 直接回放，
  不会因为第二次检查时 encounter 已 sparked 而变成 `NOT_NOTICED`。
- 判定顺序完全复用 core `sparkEncounter`：`state!==noticed → NOT_NOTICED`；
  `now>=ttlAt → EXPIRED`；`curious!==true → NOT_CURIOUS`；`herWords` 空白 →
  `NO_HER_WORDS`。`EXPIRED` 会把 state 持久化成 `expired`，`NOT_CURIOUS` /
  `NO_HER_WORDS` 会持久化成 `ignored` 并各写一条 `encounter_expired` /
  `encounter_ignored` 审计；`ignored` 是终态（以后不能复活）。
- 成功：调用 `writeService.openQuestion({ ..., origin:'encounter',
  originEncounterId:encounterId, channelId:'owner:desk' })`（由它校验 whyNow/gap、
  生成 Interest/OpenQuestion，并把 Encounter 置 sparked；成功时由 writeService 写
  `encounter_sparked` 审计，note 只放 questionId / deduped）。返回的 question 带
  `origin:'encounter'`、`originRef/ originEncounterId = encounterId`。
  之后仍照常 `recall → begin_inquiry → record_evidence → appraise`（M15-09 等后续）。
- **不**写 MemoryRecord / Evidence / Touch / Inquiry；不调用 recall / index / 搜索。
  即使 `delete` 什么都不做，算作一个 touch 的字段（lastTouchedAt/touchCount/
  curiosityState）也完全不动。
- open_question 的字段校验失败（如缺 whyNow / gap）→ 本次 `ok:false, code:'INVALID'`，
  encounter 保持 `noticed`（可以用新 opKey 改正后重试），并写一条
  `encounter_spark_rejected` 审计（note=`code=INVALID`）。
- 额度拒绝 → `ok:false, code:'DAILY_LIMIT'`，encounter 保持 `noticed`（仍可等到
  TTL / 次日），并写 `encounter_spark_rejected` 审计（note=`code=DAILY_LIMIT`）。

### 每日上限（DEC-05 工程默认）

- **全局**每 UTC 日最多 1 个 encounter spark（不是每个 Encounter 各 1 个；design
  §4.6 原文为“由 encounter 带来的新问题每天最多 1 个”）。“日”= UTC 自然日
  `[floor(now/24h)*24h, +24h)`，由 `now` 的 epoch 毫秒算；不用本机时区。
- **单闸在所有入口**：判断在 `writeService.openQuestion` 的 `origin==='encounter'`
  分支、与 `insertQuestion`/`updateEncounter` 同一 `executeOperation` 事务里；
  helper 是 `encounter-limit.mjs` 的 `encounterQuestionUsedToday(tx, now)`。
  `writeService.openQuestion`、`handle.write({action:'open_question'})`、
  `handle.internal.open_question`、`encounter-service.sparkEncounter` 全部走这一个
  函数；encounter-service 不再有自己的日限检查或计数（没有第二条账）。
- helper 读两种 durable 证据（OR，同一 gate）：
  1. 当日 `am_question` 中 `origin='encounter'` 的 `createdAt` 落在窗口内；
  2. 当日 `am_audit.action='encounter_sparked'`（由 writeService 在每次成功
     encounter open 时写：新题 `deduped=false`，复用既有 live question 的
     `deduped=true` 也写，因此 dedupe 也占当日额度）。
- 因此同一 UTC 日第二次，从任意入口（writeService / handle.write / 内部入口 /
  spark）→ `DAILY_LIMIT`（不写 question，encounter 保持 noticed）；跨到下一 UTC
  日后可再（只要 encounter 的 TTL 还没到，或者有新的 encounter）。
- 缺 originEncounterId、伪造 originEncounterId、originEncounterId/originRef 不一致
  → 依旧 `INVALID`（不落行、不占额度）；这些失败不会绕过同一 gate：此后合法的当日
  请求仍是 `DAILY_LIMIT`。`handle.write` 的 `open_question` 仍要求 writable 的
  owner:desk Session Gate。
- 兼容：旧 fake store（M1-04 测试的 Map store）没有 findQuestions/findAudits，
  helper 会退到 `tx.questions` / `tx.audits` Map，所以 gate 在那也能生效；
  `test/write-service.test.mjs` 旧期望已随语义更新（次日可再开）。

### curious===true 前置（全入口统一，复验补）

- `writeService.openQuestion` 在 origin 归一后、`origin='encounter'` 分支要求
  `request.curious === true`：缺 / `false` / 非 true → `NOT_CURIOUS`（不建行）；
  `herWords` 的顶层 `isNonEmptyString` 校验（所有 origin）→ `NO_HER_WORDS`。
  因此 `writeService.openQuestion`、`handle.write({action:'open_question'})`、
  `handle.internal.open_question` 与 `encounter-service.sparkEncounter` 都必须过
  同一道 curious 闸；spark 调 openQuestion 时显式带上 `curious: true`。
- 被拒的 curious/herWords 请求不占当日额度（gate 在成功写入之前 return），随后
  合法的 `curious===true` 请求仍能开当日第一题。
- R6 复验新增 2 条回归（本文件 24 → 26 条）：writeService 路径 curious 缺/false/1 →
  NOT_CURIOUS、herWords 空 → NO_HER_WORDS、之后正确 true 仍成功；handle.write /
  handle.internal.open_question 同一闸（false/缺 → NOT_CURIOUS、herWords 空 →
  NO_HER_WORDS、正常 true 过）。

### ignoreEncounter(request) / ignore

```js
ignoreEncounter({ opKey, encounterId })
```

显式的 `noticed → ignored`：opKey 幂等；非 noticed → `NOT_NOTICED`；已到 ttlAt →
`EXPIRED` 且置 expired（过期优先）；写 `encounter_ignored` / `encounter_expired` 审计。

### sweepExpired(input) / sweep

```js
sweepExpired({ now?, opKey? } | Time)
// -> { ok:true, expired:Id[], skipped:Id[], errors:[{encounterId,code,field}],
//      scanned, replayed }
//  | { ok:false, code, detail, expired:[], skipped:[], errors:[], scanned:0, replayed:false }
```

- 只扫 `state='noticed'` 的 `am_encounter`；`now >= ttlAt`（等号算到期）→
  `state='expired'`, `updatedAt=now`，各写一条 `encounter_expired` 审计；
  `sparked` / `ignored` 不动。不写任何长期对象 / Evidence / Touch / question。
- 坏 `ttlAt` 逐行隔离：该行进 `skipped`，`errors` 带 `{encounterId, code:'INVALID',
  field:'ttlAt'}`；同行健康到期照常。**不**因一行坏数据回滚整轮。
- 幂等沿用 M15-01 `curiosity_decay` 风格：显式 `opKey` 同 payload 回放、改 payload
  → `STALE`；不传 opKey 时 `encounter_ttl_sweep:auto:<sha256(payload)>`。**完全没有
  状态变化的 sweep 抛内部回滚信号：不留 am_idempotency 行**（避免每个新 now 的
  no-op scan 扩表）。有变化的一轮写一条 safe receipt（ids/codes/numbers only）。
- 不创建定时器；`now` 由调用方（provider 维护轮）给。`scanned` = 本轮看到的
  `noticed` 行数。

### 审计

| action | 触发 |
|---|---|
| `encounter_noticed` | record_encounter 成功 |
| `encounter_sparked` | spark 成功（含 deduped） |
| `encounter_spark_rejected` | DAILY_LIMIT 或 open_question 校验失败 |
| `encounter_ignored` | NOT_CURIOUS / NO_HER_WORDS / 显式 ignore |
| `encounter_expired` | TTL sweep 或到期时 spark / ignore |

全部 `objectType='am_encounter'`、带 `policyVersion`、note 只有枚举/id（无 herWords、
observedCue、contextSnippet 原文）。

## Provider / handle 内部入口（全部重验 Session Gate + 全局 pause）

- `handle.internal.record_encounter(args)` / `handle.internal.recordEncounter(args)`
- `handle.internal.encounter.{recordEncounter, record_encounter, sparkEncounter,
  spark_encounter, spark, ignoreEncounter, ignore_encounter, ignore, sweep,
  sweepExpired, sweep_encounter_ttl}`
- `handle.internal.maintenance.{runEncounterSweep, sweepEncounters, expireEncounters,
  runEncounterTtl}`（同 runDecay 的 maintenanceAuthorized：显式 session 或任一已授权
  绑定；`now` 由调用方；遵守 disabled/paused/global pause/disposed）
- `handle.internal.runEncounterSweep`
- `provider.runEncounterMaintenance(input)`（遍历 handles；同 runIndexMaintenance 形状）
- provider 返回字段 `encounterService`（调试/注入用）

args 支持 write 风格：`{sessionId, context, request:{...}}` 或平铺
`{sessionId, context, opKey, ...}`。每个入口都先 `gate.authorize(args.sessionId,
args.context)`，再由 provider 强制 `channelId='owner:desk'`（spark 的
open_question 请求）；释放 session / dispose / 非 owner:desk / global pause →
`NOT_OWNER`，不写。**encounter 的内部入口从不调用 handle.write 的 `indexAfterWrite`，
也不触发 indexer catchUp**（有测试 spy 验证 catchUp=0、scheduler.runs=0）。
manifest.tools 仍只有 assocmem_touch（design 未给 M15-06 工具名；未改）。

## 测试（`test/encounter-service.test.mjs`，26 条，真 Repository + `openDb(':memory:')`）

1. `record_encounter` 字段/noticed/TTL now+24h/occurredAt 不影响 TTL/audit/无长期写入/
   可选默认（缺省 occurredAt=now, snippet=null, keys=[], novelty 全零）。
2. 必填 sourceKind/sourceRef/observedCue 缺失或空白、未知 sourceKind、缺 opKey、
   可选字段类型错 → INVALID；无行、无 audit、无 am_idempotency（失败回滚占位）。
3. record opKey 回放同 encounter、改 payload → STALE、原 payload 仍可回放；新 key 新行。
4. TTL sweep 边界（T−1ms 不到期；=ttlAt 到期）、expired 后重放、后续无变化。
5. spark TTL 边界（T−1ms 可 spark；=ttlAt → EXPIRED+expired、无 question）；
   expired 后不能复活。
6. sweep 只动 noticed；sparked/ignored 不动。
7. sweep 幂等：no-op 不增 am_idempotency、显式 no-op 不留回执、显式 opKey 回放/STALE、
   坏 ttlAt 行隔离（healthy 照常到期）。
8. spark 成功：question origin='encounter' / originRef=originEncounterId / 字段透传、
   Interest、encounter→sparked、两条 encounter audit、question_opened、无长期/证据/
   touch/inquiry；同 opKey 回放；再 spark → NOT_NOTICED。
9. curious=false / 缺 curious → NOT_CURIOUS；herWords 空白/缺失 → NO_HER_WORDS；
   均置 ignored、无 question；ignored 后不能复活。4 条 audit。
10. spark 的 open_question 校验透传：缺 whyNow / 缺 gap → INVALID；encounter 保持
    noticed；改正（新 opKey）后成功。
11. 每日上限：同 UTC 日第二次 → DAILY_LIMIT（有 rejected 审计、encounter 仍 noticed）；
   恰跨 UTC 零点后可再（TTL 未到）；新的一天额度也会用尽。
12. 每日计数包含直接 `writeService.openQuestion(origin='encounter')` 产生的题：
    之后 encounter-service spark 被 DAILY_LIMIT 拒。
13. deduped spark 复用既有 live question 且仍消耗当日额度（audit 计数）；第二次拒。
14. ignoreEncounter：noticed→ignored、幂等回放、再 ignore → NOT_NOTICED；TTL 到期后
    ignore → EXPIRED 且置 expired。
15. 不产生 MemoryRecord / Evidence / Touch / Inquiry / Appraisal；预先存在的 record
    前后 JSON 完全一致（lastTouchedAt / touchCount / curiosityState 不变）；
    record_evidence 空。
16. provider handle：record_encounter 各别名存在；未绑定 → NOT_OWNER；绑定后平铺与
    `{request}` 都成功；错误 channel → NOT_OWNER；global pause → NOT_OWNER；
    release 后 → NOT_OWNER。
17. provider handle：spark 门控成功 + encounter 题；indexer spy 在 record/spark/sweep
    后 `catchUps=0`、schedulerStats().runs=0；maintenance.runEncounterSweep 与
    provider.runEncounterMaintenance 可用；global pause / release 拒绝。
18. provider maintenance：未绑定 / disabled / paused → NOT_OWNER 且无写入；
    允许后 sweep 到期并正常写 audit。
19. **R6-1**：`writeService.openQuestion` 与 spark 共用同一 UTC 日闸：direct 第一次
    ok，第二次 DAILY_LIMIT；encounter-service.spark 也 DAILY_LIMIT；跨 UTC 零点后用
    新 opKey 可再开。
20. **R6-1**：缺 / 伪造 / 冲突的 originEncounterId → INVALID（不写、不占额度），
    之后合法的同日请求仍 DAILY_LIMIT（共享闸）。
21. **R6-1**：direct writeService 的 dedupe（origin='encounter' 复用 live question）
    也写 encounter_sparked 并占当日额度，第二题 DAILY_LIMIT。
22. **R6-1**：`handle.write({action:'open_question'})` 与
    `handle.internal.open_question` 同一闸：同日第二次 + internal 均 DAILY_LIMIT，
    跨 UTC 日可开。
23. **R6-2**：ttlMs 生效：core createEncounter 与 service ttlMs=1000 →
    ttlAt=now+1000；T+999 不到期、T+1000 sweep 到期、spark 过期 EXPIRED；
    非法 ttlMs（0/-1/NaN/Infinity/'1000'/null）→ TypeError；core 非法 → INVALID。
24. **R6-2**：provider encounterTtlMs=1000 生效（encounterService.ttlMs /
    record_encounter ttlAt）；encounterTtlMs=0 → TypeError。
25. **复验 curious**：writeService.openQuestion origin='encounter' 缺/false/1 →
    NOT_CURIOUS；herWords 空 → NO_HER_WORDS；被拒不占额度；随后 curious:true 正常开题。
26. **复验 curious**：handle.write({action:'open_question'}) 与
    handle.internal.open_question 的 curious false / 缺 → NOT_CURIOUS，herWords 空 →
    NO_HER_WORDS，正常 curious:true 过。

全量：`npm test` **501/501 绿**（含 parallel dnm-fullpath 11 + cleanup 16 +
cleanup-wiring 2 + bug-hunt-m15-round6 7；本轮 M15-06 26 条在
encounter-service.test.mjs，R6 加测 6 + 复验 2 条）。
`test/encounter-service.test.mjs` 单跑 26/26。无 `Date.now()`/`new Date()` 环境时钟、
无文件写入、全部 `:memory:` SQLite（isolation.test 仍绿）。

## 未解 / 限制

1. 每日 “day” 按 UTC（不是本机/主人时区）。若产品要按本地日，需另定边界规则；
   本轮按现有时区口径（全部存储 UTC）实现。
2. TTL sweeper 没有定时器：由宿主在 owner:desk 的 lazy / 日低峰维护轮调用
   `handle.internal.maintenance.runEncounterSweep` 或 `provider.runEncounterMaintenance`。
   spark / ignore 触到到期时也会就地置 expired（保证过期不能 spark），无 sweep 也不漏。
3. `noveltySignal` / `entityKeys` 只存储，未做 novelty 排名 / 候选 listing
   （M15-06 验收不要求；没有新的 Novelty Gate 候选接口）。
4. 每日上限用 `am_audit` 的 encounter_sparked 行 + am_question 的 origin 计数，
   没有新增配额表/迁移。若以后清理 audit（如 M2-03 清理策略），deduped-spark 的
   当日计数会丢失；届时可改为显式配额 key 或保留最小审计。
5. `ignoreEncounter` 为方便状态机测试的显式入口（design 签名只列 record_encounter）。
   spark 失败（curious 非真 / herWords 空）会自动置 ignored，与 core 规则一致。

## Review 修复（bug-hunt m15 round6，BH-R6-1 / BH-R6-2）

- **BH-R6-1（高）**：日限从只在 encounter-service.spark 下沉到
  `writeService.openQuestion` 的 origin='encounter' 分支（同一事务、共用
  `encounter-limit.mjs` 的 `encounterQuestionUsedToday` helper），所有入口统一 →
  `DAILY_LIMIT`；encounter-service 不再做第二份日限判断/计数。成功 open（新题与
  dedupe）由 writeService 写 `encounter_sparked` audit 作为当日用量；
  `encounter-service` 只在 openQuestion 返回失败时补 `encounter_spark_rejected`
  audit。`handle.write({action:'open_question'})`、`handle.internal.open_question`
  与 `writeService.openQuestion` 现在都会拒同日第二题。`test/write-service.test.mjs`
  里旧的「同日两个 encounter 题都 ok」断言改成 DAILY_LIMIT + 跨日可再。
- **BH-R6-2（低）**：core `createEncounter` 接受 `ttlMs`（默认 24h，非法 →
  INVALID）；encounter-service 把已校验的 `ttlMs` 传入；provider 的
  `encounterTtlMs` 也真正落到 ttlAt。service 构造器/ provider 的非法 ttlMs →
  TypeError（拒），不再静默忽略。
- 新增回归 6 条（本文件 18 → 24 条）：多入口同日被拒、跨日可再、缺/伪造/冲突
  originEncounterId 仍 INVALID 且不绕过 gate、direct writeService dedupe 占额度、
  handle.write / internal 同闸、ttlMs 正反例 + provider encounterTtlMs。
- **复验补（curious 闸统一）**：`writeService.openQuestion` 的 encounter 分支要求
  `request.curious === true`（`NOT_CURIOUS`），herWords 非空沿用顶层
  `NO_HER_WORDS`；`encounter-service.spark` 调 openQuestion 时带 `curious: true`。
  新增 2 条回归（24 → 26 条）；`test/bug-hunt-m15-round6.test.mjs` 与
  `test/write-service.test.mjs` / `test/bug-hunt-round2.test.mjs` 的 encounter 成功
  调用补上 `curious: true`（旧请求本就没写 curious，现在按新闸必需）。
