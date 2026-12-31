# M15 gate 缺口补齐 — provider 侧 G1 自动维护 + G3 接线（2026-12-27）

- 执行：m15-gaps-provider-builder
- 范围：`src/provider/{maintenance-scheduler,handle,associative-memory-provider}.mjs` 的接线，加一份新的
  provider 集成测试。**没有改 consolidate / evidence-lifecycle / contradiction / inquiry / touch
  service 本体**，没有改 schema、迁移或 `package.json`。
- 对应 gate：[`m15-gate-report.md`](m15-gate-report.md) 的 G1 与 G3（M15-01-08、M15-02-08、
  M15-05-08、M15-06-07、M15-09-08、M15-10-07 的 GAP 行）；M15-11 的 evidence retract 与
  M1.5 全链 e2e 由其它 lane 交，见其报告。
- 验证（round-8 修复后本机，含其它 lane 的并行新增）：**`npm test` → tests 614 / pass 614 /
  fail 0 / skipped 0**；本 lane 新文件 `test/m15-gaps-provider-wiring.test.mjs` **14/14**。全部
  `openDb(':memory:')` 真 Repository + 真 `createAssociativeMemoryProvider` / `createHandle`，无 fake
  repository、无定时器。

## 0. 结论

| gate 缺口 | 本轮交付 | 状态 |
|---|---|---|
| G1 M15-01-08 自动 lazy/低峰 sweep | `maintenance-scheduler.mjs` + `recall` / `write` 自动入口 + `provider.runMaintenance` 组合入口 + am_meta 水位 + 测试 | **关闭（本地层）** |
| G1 M15-06-07 Encounter TTL 自动扫 | 同一自动轮：`sweepExpired` | **关闭（本地层）** |
| G1/G3 M15-10-07 `expireDue` 接线 + handle 冲突 e2e | provider 建 `contradictionService`；`handle.internal.contradiction.*`（gated）；自动轮调用 `expireDue`；handle `conflictsWith` → `resolve` e2e 测试 | **关闭（本地层）** |
| G3 M15-02-08 turn context 自动写入 | `write()` 的 begin_inquiry / record_evidence 成功后自动 `projectionRuntime.addTurnContext` | **关闭（本地层）** |
| G3 M15-05-08 association → Projection callback；searched 自动 | `projectForStep` 把同轮候选作为 callbacks 传入真实 Projection（配额/DNM/recordFilter 由 projection 强制）；begin_inquiry / record_evidence 成功后自动跟进候选标 searched | **关闭（本地层）** |
| G3 M15-09-08 trigger 权威来源 | 所有 handle `begin_inquiry` 入口（internal + `handle.write` nested/flat）统一归一自报 `manual` → `interest-gate`，占 UTC 日自动额（round-8 补 B5）；仅直接 service 层保留原合同 | **关闭（本地层，见 §4/§8）** |

仍留（不属于本 lane / 未验证，不宣称关闭）：M0-06/07 真实 host / shared / 真实 transport、
sqlite-vec、evidence retract（其它 lane）、anchor reviewAt 复核队列、M1.5 full exit e2e
（其它 lane）、真实 fish 注册与 tool dispatch。

## 1. G1 — 自动维护（owner:desk lazy + 每日低峰 sweep，无 timer）

### 1.1 新文件 `src/provider/maintenance-scheduler.mjs`

`createMaintenanceScheduler({store, now, lazyIntervalMs?, lowPeakHoursUtc?})` →
`{plan(now?), mark(plan), __debug()}`。它**只做 due/水位计算，不做鉴权**（handle 做）：

- `am_meta` 两个字符串键：
  - `maintenance.lazy_at`（ISO）：上次被接受的 lazy/sweep 轮时刻；
  - `maintenance.sweep_day`（UTC `YYYY-MM-DD`）：上次被接受的低峰 sweep 日。
- `lazy` due = 没有 `lazy_at` 或 `now - lazy_at >= 1h`（默认 `DEFAULT_LAZY_INTERVAL_MS`，
  可 `maintenanceLazyIntervalMs` 覆盖）。
- `sweep` due = 当前 UTC 小时在低峰窗口（默认 **02–05 UTC**，可
  `maintenanceLowPeakHoursUtc` 覆盖）且 `sweep_day != 今天`。错过的低峰窗口保持 due，下一次
  低峰轮会补；年龄绝对量使错过扫描不跑偏。
- **没有 setInterval / setTimeout / timer** 依赖；`now` 只用注入的 provider now
  （`now: () => clock.now`）或调用方给的 `now`。
- 不可读/损坏的水位当作「没有」，下次授权轮会重扫并修复。`mark(plan)` 只由 handle 在**授权
  且整批成功**之后调用；force 在非低峰不会写 `sweep_day`。

### 1.2 自动入口：正常 owner:desk 轮

`autoMaintenanceAfterRound(args)` 在 **已通过 Session Gate 与 global-pause 的**
`handle.recall(...)` / `handle.write(...)` 的**正常结果取到之后**调用组合维护
`runMaintenanceBatch(input, 'due')`。它同步、幂等、best-effort：结果与 recall/write 的
返回值无关（异常在内部吞掉，不写 `lastError`），并记录在
`handle.__debug().maintenance.lastAuto` 供观测。**非 owner 根本到不了 hook**（入口先返回
`NOT_OWNER`）。

> 为什么不是 `projectForStep`：M15-02 的「50 次只读」验收要求 50 次真实
> `projectForStep` 后 records / `lastTouchedAt` / `touchCount` / `curiosityState` /
> am_meta 全等；把会改 `curiosityState` 与 am_meta 的 decay 挂进注入读路径会直接破坏该
> 硬验收。本轮把 lazy 轮放在「下一轮真实记忆 round」= recall/write（同样满足
> gate C1 的 “normal owner:desk 路径后自动 decay/sweep”），`projectForStep` 保持纯注入
> 读。round-8 起口径见 §8：50 次 **projectForStep 注入**仍全等；`recall` 是 lazy 维护轮
> （冷启动可时间派生 decay、写水位），但 touch 字段永不变。全量 614 复核 DNM、pause、
> owner gate 全绿。

### 1.3 组合轮与结果

`runMaintenanceBatch(input, 'due' | 'force')` 流程：

1. `maintenanceAuthorized(args)`（同一 Session Gate；可显式 sessionId/context，也可
   任何一个当前可绑定的 owner:desk 会话）→ 否则 `NOT_OWNER`。
2. `scheduler.plan(args.now)` → 未 due：`{ok:true, ran:false, reason:'not-due', due}`；
3. due：依次 `runDecay` → `runEncounterSweep` → `runContradictionExpire`（每个都再走
   owner:desk gate / 全局 pause）；每个子结果放 `out.decay / out.encounter /
   out.contradiction`。为了 M15-01 兼容，顶层 `cooled / dormant / expired / skipped /
   errors / scanned` 是 decay 结果的镜像；`out.replayed` 是**任一子结果** replayed
   （round-8：组合入口没有自己的 receipt，见下）。
4. 三个子结果全 `ok` 才 `scheduler.mark(...)`；任一失败 → `ok:false`、`code`、`failed` 列出
   失败子系统、不写水位（下一轮重试）。**水位一律用 provider-owned now**（不是 caller
   的扫描 `now`，R8-1 修复）；`plan` 对「时钟回拨（now < 上一水位）」也判 due（不锁死）。
5. `reason`：`'lazy' | 'sweep' | 'forced' | 'not-due'`；`due` 带 `{lazy, sweep, lowPeak, hour}`。
6. `force`：`runAllMaintenance(...)`、`runDue({force:true})` / `provider.runMaintenance
   ({force:true})` 都跳过水位检查（round-8 修复：此前 provider.runMaintenance 未转
   force），但仍做同一授权与 scope；成功后仍打水位。subservice 自己的同 payload opKey
   回放仍生效（force 只绕过水位，不绕过 service 幂等）。
7. **caller opKey（R8-1b）**：给了 `opKey` 就派生稳定子 key
   `${opKey}:decay` / `:encounter` / `:contradiction` 传给三个 subservice（一个
   repository opKey 不能对应 3 个不同 method，所以不共用同一 key）；`out.opKeys` 回显。
   同 payload 重放 → 子回执 replay（`out.replayed=true`），不重复写 audit。

### 1.4 对外入口

- 自动：`handle.recall` / `handle.write` 成功路径（无需调用者做什么）。
- 组合显式：`handle.internal.maintenance.runMaintenance(input)` / `.runDue(input)` /
  `.runAllMaintenance(input)`，`handle.internal.runDueMaintenance`、
  `handle.internal.runMaintenance`。
- 旧接口保持不变：`handle.internal.maintenance.runDecay` / `.tick`（decay-only，
  显式调用**不打自动水位**）；`.sweepEncounters` / `.runEncounterSweep`；`.runIndex` 等。
- **`provider.runMaintenance(input)` 现在是组合入口**（经 live handle 的 gated
  `runMaintenance`；watermark-aware，`{force:true}` 可强制）；沿用旧 `cooled/dormant/...`
  顶层字段。新增 `provider.runContradictionMaintenance(input)`（expireDue-only）与
  `provider.contradictionService` / `provider.maintenanceScheduler`。
- 新增 provider options：`maintenanceLazyIntervalMs`、`maintenanceLowPeakHoursUtc`、
  `maintenanceScheduler`、`contradictionService`。

### 1.5 M15-06 / M15-10 细节

- Encounter：组合轮用 `encounterService.sweepExpired({now})`（仅 noticed 且 ttl 到期 →
  expired，一条 expiry 审计）。既有 `spark/ignore` 就地 expiry 不动。
- Contradiction：provider 构造时（真实 Repository 能力齐全）创建一份共享
  `createContradictionService({repository, now, newId, policyVersion})`，传给 handle。
  `runContradictionExpire(input)` 先做与 decay 相同的 Session Gate / disposed /
  global pause，再用 **provider 固定 `scope: 'owner:desk'`** 调 `expireDue`（调用者
  不能把 scope 指向别的 owner 或放大）；可传 `now / opKey / entry / recordIds`。
  没有显式 opKey 时沿用 service 每次 sweep fresh opKey 的语义。
- `handle.internal.contradiction`：`expireDue/expire`（上面的 gated 包装）+
  `open / resolve / openFollowUp / restore / supersede`（`contradictionCall` 每次重验
  Session Gate、disposed、descriptor enabled/paused、global pause，再 strip
  sessionId/context 调 service；**不把 service 生方法裸 spread 到 handle**）。
- `handle.write` 的 `appraise_and_commit + conflictsWith` 本来就走 write-service 的
  in-transaction 冲突路径；本轮补了 handle 级 e2e：open → appraise → conflictsWith →
  disputed + Contradiction(open) → 非 owner / global pause 拒绝 → resolve(provisional)
  → 下一轮 recall 自动 `expireDue` 使到期 anchor expired。

## 2. G3 — turn context 自动写入（M15-02 ↔ M15-09）

`afterInquirySuccess(action, args, out)` 只在 gated `write()` 的
`begin_inquiry` / `record_evidence` 返回 `ok:true` 后执行：

- 成功 begin：`projectionRuntime.addTurnContext(sessionId, undefined, {inquiryIds:[out.inquiryId]})`。
- 成功 evidence：`addTurnContext(..., {evidenceIds:[out.evidenceId]})`。
- 只写 projection-runtime 的 turn context（`addTurnContext` 用当前权威 turn，不创建/
  替换/清 `shownRecordIds`），不落库；`handle.write` 的 action 路由和
  `handle.internal.begin_inquiry / record_evidence`（及 camelCase 别名）都会经过它。
- `handle.internal.noteTurnContext` 仍保留（显式/测试缝，已有测试仍用）；不需要它也能
  `curiosity_touch({via:'explore', inquiryId|evidenceId})`：provider 的
  `curiosityTouch` 本来就读 `projectionRuntime.getTurn(...).inquiryIds/evidenceIds`。
- 新测试：真 provider、先 `projectForStep(turn)`，经 internal begin_inquiry（自报
  manual）→ getTurnContext 有 inquiryId → explore touch 成功；record_evidence 后
  evidenceId 也进 context → 用 evidenceId 的 explore touch 成功。**没有手工
  noteTurnContext**。

## 3. G3 — M15-05 → Projection callback，searched 自动

### 3.1 候选进入真实 Projection

- handle `projectForStep` 在构造 runtime 请求前调用
  `associationCallbacksFor(sessionId, authoritativeTurnId)`：
  - 只接受 **当前权威的具名 turn**（`turnId` 非空且与 association turn state 的 turnId
    一致）；调用者自报的 payload.turnId 不能换 turn。上一轮的候选由 `beginTurn` 清掉；
  - 只取 `status === 'suggested'` 的候选；用 `repository.getRecord(targetMemoryId)`
    回查 canonical record；产出 `{record, matchedWhy: candidate.why}`；
  - 与调用方显式 `payload.callbacks` 合并（按 record.id 去重，显式优先）。
  - Projection 本身继续用同一个 `recordFilter`（状态/暂停/scope/到期/tombstone）+
    `dnm` 硬过滤 + `callbackAllowance`（**task 0 / companion 1 / mixed 1，每 turn 只 1**）；
    配额状态是 projection 的 turnState.callbackUsed。**被展示不会改 candidate 的 status**
    （仍是 suggested；“说出来”才由 record_understanding 改 mentioned/followed）。
- 新测试：real provider + recallPort inert（无 hits）→ projectForStep 无 callback →
  internal.associate(cue='渡鸦') 候选 target=rec_g3_bee → 同 turn 再 projectForStep →
  1 条 `kind:'callback'` clue = rec_g3_bee、state.callbackUsed=1 → 同 turn 第 3 次不再
  有 callback → 新 task turn 有候选但 allowance 0 → callback 0。
- 边界：**不会每次投影都自动跑 associate**（现有 association 测试明确要求「新 turn 投影
  后 candidate 为 0、由调用者 associate」）；callback 注入的是**同一 turn 已存在**的
  候选。跨 turn/跨 session 候选不进。

### 3.2 followed → searched 自动

- `afterInquirySuccess` 在同一轮 state 中：若调用方给了 `associationCandidateId`
  （顶层或 nested request），只标那个；否则把当前 turn 所有 `status==='followed'` 的候选
  用 `associationService.markCandidate(..., status:'searched', sessionId, ownerId,
  channelId:'owner:desk', turnId: state.turnId)`。非法转移（如 dropped）吞掉，不改写结果。
- 新测试：同 turn projectForStep → associate → record_understanding(followed:true) →
  begin_inquiry 成功 → `association.state().candidates[...].status === 'searched'`。
- `handle.record_understanding` 仍只在说的那个 candidate 上做配额 gate；候选/Note 仍只在
  in-memory turn scope，未新增表。

## 4. G3 — M15-09 trigger 权威（round-8 B5 修正）

round-8 复核指出上一版的「host write 保留 host trigger」仍有 manual 免日限漏洞。现改为
**所有 provider handle 入口统一归一**（`write()` 中一处）：

- `begin_inquiry` action 的 `request.trigger`（无论来自 `handle.write` 的 nested request、
  flat/top-level 字段、`op` spelling，还是 `handle.internal.begin_inquiry` /
  `beginInquiry` / `inquiry.*` 别名）都在 `write()` 里过同一个
  `normalizeInquiryTrigger`：`undefined` / `null` / `'manual'` → `'interest-gate'`；
  `'revisit'` 保留（也是自动）；其它非法值原样交给 service（INVALID）。
- 因此任何 handle 入口自报 manual 都占 UTC 日自动 inquiry 名额；同日第二个 → `BUDGET`
  （nested 与 flat 都测）。下一 UTC 日重置。
- `inquiry-service` 的 **直接** service 合同保持原 API（其 15 条 service 测试仍以
  manual 免日限）；它不是 provider 入口。`provider.inquiryService` 也只是底层诊断引用，
  不经过 handle gate。
- 风险边界：本地没有 M0-07 pre-tool / 真实 host 信号；「权威」= provider 层不再接受
  caller 自报。真实 host 仍待 G2。

## 5. 测试

新增 `test/m15-gaps-provider-wiring.test.mjs` **14 条**（`openDb(':memory:')` 真
Repository，注入可变 `clock.now` 与 descriptor；无 date.now / 无文件 I/O，isolation
静态检查通过）：

1. G1 lazy：owner:desk recall 自动 due decay；未 due（水印）不跑；重复不重复；下一小时
   再 due，上次未到期的新旧记录这次 decay；audit 只增一次。
2. G1 日 sweep：低峰 window 内 sweep（03:00 UTC）；同日 12:00 只 lazy（due.sweep
   false，sweep_day 不变）；次日 12:00 仍非低峰不 sweep；再下一个 03:00 sweep
   （sweep_day 更新）。
3. G1 gate：错 channel / 未知 session / global pause / descriptor pause / released
   都拒绝且 **不写任何水位**、不改 record；显式 `runDue` 同样 gated。
4. G1 自动组合：同一次 recall 轮里 Encounter TTL 到期 expired + due anchor 被
   contradiction `expireDue` expired（anchor 不被 decay 动），三个子结果 ok。
5. G1 `provider.runMaintenance`：组合跑 decay+encounter+contradiction 一次（顶层
   dormant 兼容字段），第二次 not-due；`provider.runContradictionMaintenance` gated。
6. G3 turn context：上述 begin→explore touch（无需 noteTurnContext）→
   record_evidence→evidenceId context→explore touch。
7. G3 trigger authority：internal 与 `handle.write`（nested + flat）的
   `trigger:'manual'` 都归一为 interest-gate → 同日 BUDGET；下一 UTC 日自动重置
   （round-8 改为「所有入口」）。
8. G3 callback/searched：同上 §3.1/§3.2 一条串起来（mixed 1、同 turn 不重复、task 0、
   followed→searched）。
9. M15-10 handle e2e：`conflictsWith` 打开矛盾 + 双方 disputed；`contradiction.resolve`
   的错 channel / global pause 拒绝；resolve(provisional) 后双方 provisional；
   下一轮自动 expireDue 使到期 anchor expired。
10. host write `begin_inquiry`（manual，归一 auto）也自动写 turn context。
11. **B4/R8-2 重放**：turn-A begin+evidence 后 turn-B 关联 followed；在 turn-B 重放
    旧 begin/evidence（`replayed:true`）→ turn-B context 仍空、候选仍 followed、用旧
    inquiryId 的 explore 被 `INQUIRY_NOT_IN_CONTEXT` 拒。
12. **R8-1 时钟回拨**：时钟往回拨 2h 后，下一 owner:desk recall 仍 due 并 decay；
    `lazy_at` 用 provider 时钟。另 `bug-hunt-m15-round8.test.mjs` R8-1 改为断言 future
    now 不污染水位（扫描仍用 caller now）。
13. **B3 冷启动**：冷启动首 recall（无预热水位）按维护例外可时间派生 decay、写
    `lazy_at`；`lastTouchedAt/touchCount/touchKinds/am_touch` 不变。随后同小时 50 次
    recall 全等；50 次 `projectForStep` 注入全等。
14. **G4 evidence-lifecycle gated 入口**：真 provider 走 begin→fetch(snapshot)→
    record_evidence→appraise 到 active；`handle.internal.evidence.retract`（actor user→owner）
    使 record→provisional/confidence 降、recall 看到 provisional；`restore(reviewed)` →
    active；`markStale` → provisional；错 channel / global pause → NOT_OWNER 且不改。

## 6. 文件与结果

新增：

- `src/provider/maintenance-scheduler.mjs`
- `test/m15-gaps-provider-wiring.test.mjs`
- `design/m15-gaps-provider-report.md`（本文件）

修改：

- `src/provider/handle.mjs`：deps 加 contradictionService/maintenanceScheduler；
  recall/write 自动轮 hook；`runMaintenanceBatch`/`runDueMaintenance`/
  `runAllMaintenance`/`runContradictionExpire`/`contradictionCall`；`associationCallbacksFor`
  + `projectForStep` callback 合并；`afterInquirySuccess`（turn context + searched）；
  `write()` 里所有 begin_inquiry 入口统一 trigger 归一；`internal.maintenance`/
  `internal.contradiction` 新别名；`__debug().maintenance`。round-8：replay 不执行
  afterInquirySuccess；runMaintenanceBatch force / provider-now 水位 / 回拨 due / opKey
  子 key；`handle.internal.evidence.{retract,markStale,restore}`（evidenceLifecycleCall）。
- `src/provider/associative-memory-provider.mjs`：创建/传递 contradictionService、
  maintenanceScheduler、evidenceLifecycleService；`runMaintenance` 改为组合 watermark-aware 入口；
  新增 `runContradictionMaintenance`；导出 `contradictionService` /
  `maintenanceScheduler` / `evidenceLifecycleService`；新 provider options。
- `README.md`：加本节摘要（见其 G1/G3 provider 接线段）。

**最终命令与输出**（本机 Node v24.22.2）：

```text
node --test --test-concurrency=1 --test-isolation=none test/m15-gaps-provider-wiring.test.mjs
ℹ tests 14  ℹ pass 14  ℹ fail 0

npm test
ℹ tests 614  ℹ pass 614  ℹ fail 0  ℹ skipped 0
```

（614 = gate 时 554 + 其它 lane 的 evidence-lifecycle/consolidate/m15-exit 等新增 +
本文件 14 + round-8 回归；`bug-hunt-m15-round8.test.mjs` 2/2 已转绿，m15-exit e2e 4/4。
round-8 改过 m15-exit e2e 一处 trigger 断言、inquiry-service.test 一处时钟，均属行为
修正后的期望更新。）

## 7. 仍未关闭（不夸大）

- `projectForStep` 仍是纯读：不触发自动维护（见 §1.2 的硬验收理由）；lazy 轮在
  recall/write。**round-8 B3 口径**：50 次「只读」只对注入（projectForStep）字面成立；
  `recall` 是 lazy 维护轮，冷启动首 recall 可时间派生 `curiosityState` 并写 am_meta 水位
  与 decay 审计 —— 但 `lastTouchedAt` / `touchCount` / `touchKinds` / `am_touch` 永不变。
  旧 50 次 recall 断言是「水位已暖」窗口下成立，不能当冷启动零改动证据。已加冷启动测试
  （§5 #13）并在 README 写明这条例外，待 gate 口径采用。
- 触发权威是 provider 入口边界：所有 handle begin_inquiry（含 `handle.write`）归一
  auto；直接 inquiry-service / `provider.inquiryService` 仍是底层 service 合同。
  真实 host 意图仍未验（G2）。
- evidence retract 已从 `handle.internal.evidence.*` gated 可达（round-8）；disputed →
  resolve 后的重算越权（reviewer B1）由 contradiction/evidence lane 修，不在本报告。
- 真实 web transport、snapshot 独立证明、sqlite-vec、anchor reviewAt 队列、
  consolidate → provider/handle 调度仍未接（其它 lane / M2）。
- 低峰窗口默认 UTC 02–05；可按部署用 `maintenanceLowPeakHoursUtc` 覆盖。没有 timer，
  因此长时间没有 owner:desk round 时不会有任何调度（设计上就是 lazy 驱动）。

## 8. round-8 独立 review / bug hunt 修复（2026-12-27 晚）

读 `design/m15-gap-review.md`（B4/B5/B3 的 provider 侧、B2）与
`design/bug-hunt-m15-round8.md`（R8-1/R8-2）。本 lane 修复：

1. **B4/R8-2 replay 不进 turn context**：`write()` 只在 `out.replayed !== true` 时调
   `afterInquirySuccess`；重放的旧 inquiryId / evidenceId 不写当前 turn context，也不把
   当前 turn 的 followed 候选 auto 标 searched。回归：§5 #11（跨 turn 重放 begin +
   evidence → context 仍空、候选仍 followed、旧 inquiryId explore 被拒）。
2. **B5 trigger 全入口归一**：见 §4；`write()` 一处 normalize，host write nested/flat
   都占日限。更新了 m15-exit e2e #1 的 trigger 断言（manual→interest-gate）与
   inquiry-service.test 的 viaWrite（挪到下一 UTC 日再成功），并新增跨入口 BUDGET 测试。
3. **B5 force**：`runDueMaintenance` 识别 `input.force === true` → `runMaintenanceBatch
   (..., 'force')`，`provider.runMaintenance({force:true})` 真强制；`runMaintenanceBatch`
   的 force 分支改用同一水位逻辑。回归：§5 #5 在 not-due 后 force 真跑并 decay 新 due
   记录（新 now +1ms 以避开 subservice 同 payload 回放）；force 后仍 not-due。
4. **R8-1b caller opKey 继承**：子 key 从 caller opKey 派生（§1.3 #7），`out.opKeys`
   回显，同 payload 重放 `out.replayed=true` 且无新 audit。回归 §5 #5。
5. **R8-1 future now 不污染水位**：`runMaintenanceBatch` 把 `maintenanceScheduler.mark`
   的 `now` 换成 **providerNowIso()**（扫描 plan 仍用 caller now；sweep_day 也写
   provider 当天）。`plan()` 对 `now < lastLazyAt`（时钟回拨）判 due。回归：§5 #12 +
   `bug-hunt-m15-round8.test.mjs` R8-1 断言改为「future now 后 lazy_at=T0、
   sweep_day=2027-06-01，2027 的下一轮 recall 仍 due 并 decay」。
6. **B3 冷启动口径**：不假装 50 次 recall 零改动 —— 明确 `recall` 是维护轮。
   已加 §5 #13 冷启动测试：首 recall（无预热水位）可 decay + 写 lazy_at，但 touch 字段
   不动；同小时后续 50 recall 全等；50 次 projectForStep 注入仍全等。README 同步。
7. **B2/G4 evidence provider 入口**：provider 创建共享 `evidenceLifecycleService`
   （options.evidenceLifecycleService 可注入）；`handle.internal.evidence` 暴露 gated
   `retract / retractEvidence / markStale / markEvidenceStale / stale / restore /
   restoreEvidence / review / reviewEvidence`。`evidenceLifecycleCall` 每次重验
   Session Gate、disposed、descriptor enabled/paused、global pause；channelId 固定
   owner:desk；actor 归一（缺省 owner；`user`/`owner:desk`→owner；`her` 保留）。
   回归 §5 #14：真 provider begin→fetch(snapshot)→record_evidence→appraise(active) →
   retract（active→provisional, confidence↓, recall 见 provisional）→ restore(reviewed)
   → active → markStale → provisional；错 channel / global pause 拒绝且不改。
   没有修改 evidence-lifecycle service 本体。

修复后本机：`npm test` → **614 tests / 614 pass / 0 fail / 0 skipped**；
`test/bug-hunt-m15-round8.test.mjs` 2/2；`test/m15-gaps-provider-wiring.test.mjs`
14/14；`test/m15-exit.e2e.test.mjs` 4/4。
