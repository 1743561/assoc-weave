# M15 round 8 独立 bug hunt — G1 自动维护 / G3 接线

日期：2026-12-27。范围：本轮新增的 `maintenance-scheduler.mjs`、handle 的
`autoMaintenanceAfterRound` / `afterInquirySuccess` / `associationCallbacksFor` 接线
（并与 `evidence-lifecycle`、`consolidate-service`、`m15-exit e2e` 对读）。
**只新增** `test/bug-hunt-m15-round8.test.mjs` 与本报告，未改 source/旧测试。

- 加复现前实跑：`npm test` → **604 tests / 604 pass / 0 fail**（开局 602；18:49
  `m15-04` lane 补了 2 条 recall evidenceIds 测试，与 `design/m15-gap-review.md`
  一致）。加本文件 2 条复现后：**606 tests / 604 pass / 2 fail**。
- 同窗口另一路 `m15-gap-review.md` 已报 B1–B5。这里**不重报**；下文只报新增的
  R8-1（新 bug）与 R8-2（B4 的补充副作用）。

## R8-1【中低】显式维护的 caller `now` 直接写进水位：未来 now 会把自动 lazy 轮关掉

- 位置：`src/provider/maintenance-scheduler.mjs` `plan()`（`lazy = nowMs - lastLazyMs
  >= interval`，不处理 future）＋ `mark(plan)`（把 `planValue.now` 原样写
  `maintenance.lazy_at`）＋ handle `runMaintenanceBatch`（`plan = plan(args.now)`，
  成功后 `maintenanceScheduler.mark(plan)`）。
- 复现（test `R8-1`）：T0=2027-06-01T12:00Z，老 record；调
  `handle.internal.maintenance.runDue({...scope, now:'2099-01-01T03:00:00Z'})` →
  `ok:true, ran:true`，并写 `maintenance.lazy_at='2099-01-01T03:00Z'`、
  `maintenance.sweep_day='2099-01-01'`。随后真实时钟 2027-06-01T14:00Z（>1h），
  新老 record + 普通 owner:desk `handle.recall` → `lastAuto.ran=false`
  （reason not-due），新 record 仍 `fresh`（期望 dormant）。
- 影响：一个**有维护权限的调用方**传一个未来 `now`（或系统时钟回拨，NTP/时区
  修正）即可让 1h lazy 轮在**下一个低峰窗口之前**全部被跳过（默认配置下一次
  sweep 会以真实 now 打水位而自愈，最多约 24h）。若部署把
  `maintenanceLowPeakHoursUtc` 设为 `[]`（合法配置），则直到 2099 都不会再自动
  维护。`provider.runMaintenance({now: future})` 同一路径可达。水位是持久
  fm_meta，重开仍带毒。
- 建议：`mark` 的 lazy_at/sweep_day 用 **provider 自己注入的 now（或
  `min(plan.now, providerNow)`）**，不要用调用方时间；或用 plan 里记
  `providerNow` 做 future clamp / 拒绝比 provider 时钟晚的 `now`（至少 watermarks
  不加前）。补“显式未来 now 后下一轮 recall 仍 due”“时钟回拨不锁死”的回归。
- 小注（未加测试）：`runMaintenanceBatch` 只把 `now/sessionId/context` 交给三个子
  服务，**caller 的 `opKey` 被丢掉**（子服务各自走 auto key）。即
  `runDue({opKey})` / `runAllMaintenance({opKey})` 没有调用方语义的幂等回放，
  与 `runDecay({opKey})` 的单入口承诺不一致。

## R8-2（B4 的补充证据，不另计新 bug）replay 的 begin_inquiry 还会把**新 turn**的 followed 候选标 searched

- `afterInquirySuccess`（handle.mjs:674-737）对 `out.replayed===true` 同样执行：
  除了 `addTurnContext` 把旧 inquiryId 塞进当前 turn，还遍历当前 turn
  association state 的所有 `followed` 候选 → `markCandidate(status:'searched')`。
- 复现（test `R8-2`）：turn A projectForStep → `begin_inquiry(opKey='K')`；
  turn B projectForStep → `associate(cue='渡鸦')` 得候选 → `record_understanding
  (followed:true)` → 在 turn B 原样重放 `begin_inquiry(opKey='K')`
  (`replayed:true`) → `association.state(scope).candidates[...].status ===
  'searched'`（应为 `followed`）。
- 影响：重放一条旧成功回执即可“免做新搜索”把新 turn 的候选推进到 searched，
  explore touch 的事实依据也被旧 inquiryId 满足（B4）。修法同 B4：
  `afterInquirySuccess` 只对 `out.replayed !== true` 执行；或把 turn context /
  searched 副作用绑定到“本次实际写入”的 turn。

## 已核实（未发现新问题）

- 维护 gate：`maintenanceAuthorized` 在 wrong channel / 未绑定 / released /
  descriptor paused / global pause 都拒绝；`autoMaintenanceAfterRound` 只在
  recall/write 已 authorize 后的成功分支；异常在内部吞掉，不改变 recall/write
  结果；子服务失败不 mark 水位（下轮重试）；`projectForStep` 无钩子，50 次投影
  仍全等。
- UTC/低峰：`toIsoTime` 规范化 UTC，`getUTCHours` + ISO 日期；sweep 只在窗口内且
  同日一次；跨日恢复（与 G1 测试一致）。无 timer（grep 无 setInterval/setTimeout）。
- G3 trigger：internal 入口 `manual` 归一（含 nested request）→ interest-gate；
  日限按 UTC 日（`autoInquiryUsedToday`）重置。host `handle.write` 保留 manual 是
  已文档化边界（B5 已提）。
- G3 callback：association callbacks 只在当前权威具名 turn、status=suggested、
  canonical record 存在时给出；Projection 自己的 DNM/recordFilter/callbackAllowance
  （task 0 / mixed,companion 1 / 同 turn 不重复）仍生效；被展示不改候选状态。
- evidence-lifecycle：retract active→provisional、confidence 重算、audit、同态
  no-op、opKey replay/STALE、同事务失败回滚、touch/edge/confidence 未越权改动；
  disputed 的“resolve 回来 active”复合缺口属 B1（已报）。
- consolidate：dryRun 真 rollback（逐表全等）、apply 单 executeOperation 事务
  （中途抛错全回滚、opKey 占位回滚）、不改 confidence/edge/touch、merge 保留
  herWords/证据、LIFO rollback + revision + 状态核对 + generation/owner/session
  校验。未发现新的状态绕过。
- m15-exit e2e：真 file-SQLite Repository + 真 provider + `registerConsumer`/
  `bindSession`；无 skip/todo/容错断言；#4 真走 `begin_inquiry→record_evidence→
  explore touch`；无 missing 容忍。

## 复现

```text
cd fish-memory-m0-sandbox
npm test                                  # 606 tests / 604 pass / 2 fail（加入本文件后）
node --test --test-concurrency=1 --test-isolation=none test/bug-hunt-m15-round8.test.mjs
# → R8-1 fail (lastAuto.ran false) ; R8-2 fail (followed → searched)
```
