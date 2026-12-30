# FM-01..FM-11 修复复查 · 独立 bug hunt

日期：2026-12-31（本地）
范围：只读审查四份 `design/fm-*-fix-report.md` 与对应实现；未改 source，真实数据/profile/config 未碰。
新增：`test/bug-hunt-fm-fixes.test.mjs`（5 条可执行 repro，均以"正确行为"为断言，当前全部失败）。

验证命令：

```powershell
cd fish-memory-m0-sandbox
node --test --test-concurrency=1 --test-isolation=none test/bug-hunt-fm-fixes.test.mjs
# tests 5 / pass 0 / fail 5
npm test
# tests 819 / pass 814 / fail 5 / skipped 0   （5 条失败均为本文件新增 repro）
```

结论：**5 条 repro，4 类问题**（P1 ×3 类、P2 ×1 类，另有两条低风险观察）。主要问题集中在
FM-03 新增的 event ledger：它仍不是"失败即不推进游标"的可靠契约，而且新开了一条绕开写门、
绕开遗忘的原文副本。FM-11 的 dirty 队列在控制面遗忘后无人对账，热路径在常见操作后失效。

---

## BH1（P1 · FM-03）gate 拒绝仍然 `{ok:false}` 不 throw，fish 仍会推进游标

**证据（代码）**

- `src/provider/handle.mjs:2803-2805`（`project`）和 `2822-2824`（`ingest`）：
  `if (!verdict.allowed) return deniedWrite(verdict)`。只有传参错误/ledger 未配置/持久化异常才
  throw；未绑定会话、已释放会话、共享策略拒绝、transfer-frozen、disposed 等任何
  `authorize()` 失败都仍是 `{ok:false}` 返回值，不 throw。
- fish 1.3.5 `memory-provider.js:437-441` 的 replay 不检查该返回值：
  `await project(event); cursor.after = event.id; writeAtomic(memory-sync.json)`。

**复现**

- 未 `bindSession` 的 handle 调 `project(event)`，实测返回
  `{ok:false, code:'NOT_OWNER', reason:'not-bound'}`；按上游 replay 形状 `await` 后写游标时，
  `event_ledger.v1:<eventId>` 为 null、`fm_record` 为 0，事件永久丢失（`memory-sync.json`
  已越过它）。
- `test/bug-hunt-fm-fixes.test.mjs` 的 BH1 断言此路径必须 reject；当前失败（没有异常）。
- 既有 FM-03 回归只注入了 `repo.insertRecord` 抛错，没有覆盖 gate 拒绝路径。

**建议**：`project`/`ingest` 除明确 `status:'skipped'`（缺 id/空文本的确定性 no-op）外，任一
拒绝都改为抛可重试错误（`retry:true`），或让上游先校验 return。用"未绑定/已释放/共享拒绝/
冻结"驱动真实 replay 形状的测试覆盖，不只测磁盘写失败。

---

## BH2（P1 · FM-03）`project()/ingest()` 绕过写门：全局暂停无效、敏感文本直写并立即可召回

**证据（代码）**

- `src/provider/handle.mjs:2803-2819` 的 `project` 只做 `authorize()`（Session Gate）；
  未调用 `isGlobalAutoPaused(repository)`。同一文件其它自动写路径（write/recall/touch/
  maintenance 等）都显式检查该标志；`write-service.mjs:462` 也在全局暂停时拒绝。
- `src/services/event-ledger.mjs:263-274` 直接 `newCuriosityRecord(...)` +
  `repository.insertRecord(record)`，没有经过 `writeService` 的敏感分类/敏感卡门：
  `sensitivity` 落成默认 `none`、`state:'provisional'`、无 `fm_record_evidence` 关联。

**复现（BH2/BH5）**

- 绑定会话后调用 `internal.control.pauseGlobal`（ok:true）再 `project(event)`：一条
  `fm_record` 和一条 event ledger 照常写入（BH5 断言应 0 条 / 应 reject，当前失败）。
- `project` 的正文取既有测试用的敏感句 `最近总是焦虑失眠，情绪很低落。`：
  `classifySensitivity({herWords:...})` 返回 `{sensitive:true, categories:['emotion']}`，
  但落库记录 `sensitivity:'none'`、`gist/heWords` 为原文；`index.whenIdle()` 后
  `handle.recall({query:'焦虑 失眠'})` 直接命中（BH2 断言当前失败）。
- 也就是说正常 `handle.write` 会进敏感卡待确认的文本，新事件入口不经确认就进入
  recall/projection 候选；事件写入也没有对应的 evidence 来源记录。

**建议**：event ledger 的 record 写入应复用写门（至少：先检查 global pause；先
`classifySensitivity`，敏感文本走 `sensitiveCards` 待确认、不先插入可召回记录；或者把
ledger 作为无正文候选，等主人接受后再物化 record/evidence）。补"全局暂停仍写"与
"敏感句绕过卡片"两条测试。

---

## BH3（P1 · FM-03）`forget` 不清 event ledger 原文；FM-08 只是把残留报出来，仍没有清除路径

**证据**

- `event-ledger.mjs:275-292` 把完整 `text` 作为 `event_ledger.v1:<eventId>` 的 fm_meta
  值写入。全仓只有 `event-ledger.mjs` / handle / provider 引用此前缀；`control-service.mjs`
  的 `deleteInner`（906-987）只更新 fm_record、tombstone、FTS、deletion_residual 状态，
  完全不碰该 meta。
- 复现（BH3）：project 一条合成正文 → `deleteRecord` ok:true → 扫描 `repo.listMeta()`，
  `event_ledger.v1:evt_bh_forget_0001` 的整个 JSON 仍含原文；`forget` 回执为
  `deletion_residual:1, deletion_residual_status:'complete_scan_residual'`；
  新 opKey 复查仍是 `previous_scan_residual_unverified:1`。
- 这不是 24h 敏感卡那种有 TTL 的暂存；没有 TTL、没有清理 API，会随 fm_meta 进入
  transfer 快照/备份。

**建议**：forget 同事务按 `recordId` 找到 ledger 行，删除/覆盖 `text`（保留 eventId、
payloadHash、recordId 等定位字段即可），或一开始就不复制正文（只存 hash+record 链接）。
把"forget 后不留原文"加入清理验收；注意同一记录可能由 project/ingest 两种 eventId 渠道
写入。

---

## BH4（P2 · FM-11）控制面 `forget`/`retract` 后 dirty 队列无人对账，pending 永久 >0，召回退化全表扫

**证据**

- FM-11 新增 `record_index_dirty` 由 fm_record UPDATE（state 等）、tombstone INSERT 触发器
  入队（`indexer.mjs:133-147`）。`control-service.deleteInner` 的 `updateRecord(state:
  'forgotten')` + `insertTombstone` 因此入队；但该路径没有 FM-11 的
  `indexAfterWrite`/`indexScheduler.schedule()`（只在 handle.write/project/ingest 的 3 个调用点），
  `runMaintenanceBatch` 也不含 index 子项。
- 复现（BH4）：插入记录 → `internal.maintenance.runIndex`（catchUp）后 `getStatus().pending=0`
  → `internal.control.deleteRecord` 成功 → `getStatus().pending=1`（`pendingToIndex:null`）。
  只有再一次 write/project/ingest 或显式 runIndex/catchUp 才会清 queue。
- 双记录复验：after forget + 另一条可命中记录，`handle.recall` 返回
  `candidateSource:'indexer+scan'`, `indexPending:1`（即召回额外 `store.findRecords({})`
  整表扫描）；`whenIdle()` 不会清它，因为根本没有 scheduled drain。
- `retractRecord` 同样把 state 置 retracted、无 catchUp（同根因）。这与 FM-11 的
  "同步后热路径稳定 O(1)"目标相反，且是常见 owner 操作后立即发生。

**建议**：control 的 state 变更成功后统一走 index catchUp（可注入回调，或 handle.internal.
control 的 wrapper 里在成功后 schedule）；或至少在 `getStatus()` 发现"dirty 只含已遗忘/
已不可索引 id"时触发一次 catchUp 不落读路径。`retract`/`reviewAnchor.retract` 同类路径一起覆盖。
补"forget 后 pending=0 / 再召回不 union scan"的测试。

---

## 其他低风险观察（未单列 repro）

- **FM-11 热路径仍读全量 fm_meta**：`indexer.mjs:327-333` 的 `readMeta()` 是
  `SELECT key, value FROM fm_meta`（无 WHERE），`getStatus()` 每次都调用。
  FM-03 的 `event_ledger.v1:*` 全是正文 JSON，FM-02 的 `transfer.backup.*` /
  `transfer.target-original.*` 是整库快照；数据放大后这条"廉价"路径仍是 O(ledger+snapshot)。
  建议只查 `key LIKE 'index_%'` 的水位字段。当前测试只计 `FROM fm_record` 的扫描，看不到
  这项放大。
- **FM-05**：`handle.mjs:1924-1947` 的 `runSensitiveCardSweep(input)` 接收并忽略
  `input.now`，直接 `cardSweepService.sweepExpired()`（用卡服务内建时钟）。生产同钟时
  无害，但显式 `{now:未来}` 的维护轮不会按该 now 过期卡片，和 decay/encounter/contradiction
  的 now 语义不一致。可在 sweep 时传入 now 或适配器支持。
- **FM-06**：`settings-service.mjs:1124-1125` 把 offset 夹到 1,000,000，但
  `control-service.mjs:581` 再夹到 100,000；offset 在 (100000, 1e6] 时 view 回显大 offset
  却返回 100000 起的那页，`hasMore/hasPrevious` 和"第 x–y 条"提示会错位。建议统一上限。
- **FM-02 已知边界确认**：fish 1.3.5 协调器不传 `confirmOverwrite`；因此任何非空目标的
  真实 fish→本 provider 迁移会被默认拒绝并停在 prepared（可重试但不能从 fish UI 继续）。
  这是报告已声明的安全默认，不是新回归；确认输入只有绕过协调器的程序调用面。
- **FM-04**：未接 hostPolicy 时自动投影整体关闭（beforeMemoryStep 绑定/ingest 仍运行）；
  与报告说明一致。hostPolicy 是 plugin config 传入的函数，无签名/不可伪造性——但配置本身
  是 owner 权限，未把它当越权。
- **FM-01**：默认 `dataDir/transfer-backups` 可写、会 mkdir、三步失败都 throw、同一 tx
  重试通过（交付 7 测通过），未找到新回归。
- **FM-07**：四动作 owner gate、opKey 幂等、过期/已结算路径、descriptor paused 拒绝按交付
  测试成立；未见新问题。
- **FM-08**：residual status/previousScan 的完整扫描语义与文件库重启路径按交付测试成立
  （但见 BH3：真实残留来源 event ledger 没有被它清）。
- **FM-09**：close/repeat/startup-fail/drain 用例成立；`whenIdle()` 未受 dispose 门禁，
  真实 fish off 先 dispose 再排空仍可 await。未复现新失败。
- **FM-10**：dispose 删除 handles/recallBridges、重复 dispose 不重复计数、provider.close
  清空，按交付测试成立。

---

## 复现文件声明

`test/bug-hunt-fm-fixes.test.mjs` 顶部注释说明 5 个 BH 编号。当前 `npm test` 因这 5 条新增
断言失败（814 pass / 5 fail），其余基线测试未受影响。若只需维持 814 绿，可在修复前不要
纳入该文件；但建议将它作为修复后验收测试保留。
