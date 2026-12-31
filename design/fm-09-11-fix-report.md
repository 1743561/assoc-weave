# FM-09 / FM-10 / FM-11 修复报告

日期：2026-12-30（本地时间 2026-12-31）
范围：内部审查清单 P2 FM-09、FM-10、FM-11。未回退 FM-01/02/03/04/05/06/07/08 的既有修复。

## 结果

- 首次交付：`npm test` **814 / 814 pass，0 fail**（修复前 805/805；新增回归 9 条，既有 805 条全部保留并通过）。2026-12-31 bug-hunt 复审后本文件 12 条回归通过；合并 FM-03 修复后最终 `npm test` **823 / 823 pass，0 fail**。
- 新增测试文件 `test/fm-09-11-regression.test.mjs`（初审 9 条 + 复审 3 条 = 12 条），`test/isolation.test.mjs` 只把该文件加入「允许临时 SQLite/临时目录」的清单，未改任何既有断言。
- 性能对照（本机内存库合成文本，**不是生产压测**）见下表。
- 无已知阻塞遗留；边界见文末。

---

## FM-09｜插件入口关闭自己创建的 Repository

**问题**：`harness/dsh-plugin-associative-memory/index.mjs` 自己 `new Repository(...)` 后交给 provider；provider 按约定不关闭调用方传入的 Repository，而入口的清理只调用 `bridge.close()` + `provider.close()`，导致卸载后 SQLite 连接仍在。

**修复**（`harness/dsh-plugin-associative-memory/index.mjs`）：

1. 入口保存自己打开的 `repository`，清理流程改为：
   1. 取消 `fishMemory` provider 注册（幂等 `disconnectProvider`）；
   2. `bridge.close()`，并捕获 `bridge.listConsumers()` 的 handle；
   3. 对仍有待执行索引任务的 handle 调用 `handle.internal.index.whenIdle()`，**排空延迟的 catchUp 后**；
   4. `provider.close()`（dispose 所有 handle，外部 Repository 仍由入口负责）；
   5. `repository.close()`（入口自己开的连接由入口关闭）。
2. 清理返回同一个 Promise（`closePromise` 缓存），重复卸载不会重复计数、不会抛错。
3. `apply()` 中把 Repository 创建、provider 创建、host bridge 安装放进 `try/catch`：任一步失败会关闭已创建的 bridge/provider/Repository 后再抛出，修掉启动失败时的连接泄漏。
4. 若 handle 的延迟 index scheduler 处于空闲状态（`handle.__debug().indexScheduler` 给出 `pending=false, scheduled=false`），入口跳过 `await`，空闲卸载仍同步走到 `repository.close()`；有待索引任务才等待排空。
5. 为避免 provider 在 `provider.close()` 前已无 handle 可等，`handle.__debug()` 增加只读的 `indexScheduler` 统计（不影响公开 handle 契约）。

**新增验收**（`test/fm-09-11-regression.test.mjs`，使用打包布局副本：插件入口 + src + migrations 原样复制）：

- 正常卸载：`provider.__debug().repositoryOpen` 从 true→false，捕获的 Repository `isOpen=false`，provider 已关闭；
- 重复卸载 3 次：仍为 closed，unregister 只发生 1 次，无异常；
- 启动失败（provider 创建后、读取配置时抛错）：`apply` 重新抛出，已打开的 Repository 被关闭，无连接残留；
- 连续 5 次热重载（apply → cleanup → apply…）：5 个捕获的 Repository 全部 `isOpen=false`，每轮新实例可正常打开；
- 卸载排空：`handle.write` 触发延迟 catchUp 后立刻 cleanup，未等待时 `schedulerStats().pending=true`；cleanup 后再开同一 DB，可查到该记录的 FTS 行（证明排空在关闭连接前完成）。

---

## FM-10｜provider dispose 后移除 handle / recall bridge 引用

**问题**：`associative-memory-provider.mjs` 的 `handles`、`recallBridges` 两个 Set 只增不删；handle.dispose 只清会话状态，不把自己从 provider 的集合里移除。审查复现：1 个活跃 + 30 次注册/释放后 `handles=31, disposedHandles=30, recallBridges=31`。

**修复**（`src/provider/associative-memory-provider.mjs`）：

- 在 `registerConsumer` 返回 handle 前包装其 `dispose`：调用原 dispose 后在 `finally` 中只做一次释放：
  - `handles.delete(handle)`；
  - `recallBridges.delete(recallBridge)`；
  - 累加 `disposedHandles` / `disposedRecallBridges` 累计计数（重复 dispose 不重复累加）。
- `__debug()` 的 `handles` 仍是活跃集合大小，`recallBridges` 只列活跃 bridge，`recall` 指向最后一个活跃 bridge（全释放后为 null）；新增/保留累计值 `registrations`、`disposedHandles`、`disposedRecallBridges`。`provider.close()` 逐个 dispose 活跃 handle 后集合同样归零。

**验收**（新增测试）：

- 保留 1 个活跃 handle，再注册并释放 30 次：`handles=1`、`recallBridges.length=1`、`disposedHandles=30`、`disposedRecallBridges=30`、`registrations=31`；并释放基线 handle 后 `handles=0`、`recallBridges=[]`，重复 dispose 不增加计数（最终 `disposedHandles=31`）。
- `provider.close()` 后两个活跃集合为空，累计 dispose 计数保留。

---

## FM-11｜召回热路径不再每次全量 analyzeIndex；投影遥测抽样 + 只读必要字段

### 1. 索引待处理判定：事务内脏记录队列 + 廉价不变量

**原问题**：已同步时 `recall-service` 每次命中仍调用 `indexer.getStatus()`，后者无条件 `analyzeIndex()`：读全表 `am_record` 正文、重算 grams、读/比对整张 FTS，然后才知道 `pending=0`。

**修复**（`src/indexer/indexer.mjs`）：

- 新增派生表 `record_index_dirty(record_id TEXT PRIMARY KEY)`（不是 `am_*`，不改变 16 张 canonical 表和迁移）与 6 个 SQLite trigger：
  - `am_record` INSERT/DELETE 入队；`am_record` 的 `id, gist, her_words, state` 更新入队（`AFTER UPDATE OF ...`；不把 touch 只改的 `last_touched_at/touch_count/updated_at` 拉进来，避免每次 touch 又退化成全库扫描）；
  - `am_tombstone` INSERT/UPDATE/DELETE 入队。
  - 队列与 canonical 写入在**同一个事务**里提交，所以「提交后立即召回」不依赖缓存刷新；`catchUp()/rebuild()` 在同一事务中清空队列并写成功水位。
- `createIndexer` 构造时只安装这份小 schema（best effort）；重开旧库首次安装时把当前 `am_record`/`am_tombstone` id 全部入队，让下一次 catchUp 做一次全量校验（一次性的升级成本），不把旧索引当作已验证同步。
- `getStatus()` 新的快速判定：只有在 FTS 存在、有成功 watermark、meta `index_pending==0`、dirty 表和 6 个 trigger 都在、dirty 表为空、且 FTS 行数与 meta `index_indexed` 一致时，才直接返回 `pending=0`（`pendingToIndex/pendingToRemove=0`）。
  - 队列有 id 时：直接以队列数量作为 `pending`，不再为报告而做全量 diff；`pendingToIndex/pendingToRemove` 为 null（此时还不知道插入/删除拆分）。
  - 任何异常（缺 FTS、缺 dirty 表/trigger、watermark 缺失、meta pending 非 0、FTS 行数不一致等）回退到原 `analyzeIndex()` 全量校验。
- `catchUp()`/`rebuild()` 内部仍用 `analyzeIndex()` 做权威 diff，因此正确性和失败回滚行为不变（索引写失败时 `DELETE dirty` 与 FTS/水位一起回滚，队列仍留有待重试项）。
- `recall-service.mjs` 无需改语义：它仍调用 `getStatus()`，只是该调用现在走快速路径；`pending>0` 时仍 union 全量 canonical 扫描。

**新增验收**：

- 40 条已同步记录：`getStatus()` 返回 pending=0 且没有任何 `FROM am_record ORDER BY id` 的全量扫描（对 `db.prepare` 计数）；touch-only 更新不入队、仍走快速路径；
- 新写入后：`getStatus()` 只报队列计数（`pending=1`、`pendingToIndex=null`），仍不触发全量扫描；`catchUp()` 后回到 0；
- 从 FTS 手工删一行（行数与 meta 不一致）：`getStatus()` 检测异常并回退到全量 analyze，报告 pending=1；
- **保留并强化正确性**：commit 新记录后**不等待 catchUp** 立即 recall 命中新记录；`am_record` 置 forgotten + 插入 tombstone 后**不等待 catchUp** 立即 recall 不再命中（旧 FTS 候选被 canonical 硬过滤挡住）；catchUp 后依然不命中。既有 recall-router 的「提交后立即召回」测试全部保留通过。

**性能对照**（`design/fm-11-hotpath-bench.mjs`；内存 SQLite、合成短文本、单一命中、索引已同步 pending=0；每组预热 2 次取 5 次中位数；本机结果，**不是生产压测，不可外推为生产承诺**）：

| 条数 | 指标 | 修复前 ms | 修复后 ms |
|---:|---|---:|---:|
| 1,000 | `indexer.getStatus()` | 8.322 | 0.207 |
| 1,000 | `recall.recall()` | 8.905 | 0.567 |
| 1,000 | 投影遥测读取对（旧：两次全量 findRecords → 新：24 条窄字段抽样前后各一次） | 9.043 | 0.084 |
| 5,000 | `indexer.getStatus()` | 41.444 | 0.556 |
| 5,000 | `recall.recall()` | 42.953 | 0.819 |
| 5,000 | 投影遥测读取对（旧→新） | 45.445 | 0.092 |

- `indexer.search()` 对照约 0.13–0.17 ms（两侧同量级，非本次改动项）。
- 原始 JSON：`design/fm-11-hotpath-before.json`（修改前运行）与 `design/fm-11-hotpath-after.json`（最终代码运行）。两次运行是分别的进程，绝对数值有正常波动；结论只看同机大致量级。

### 2. 投影遥测：有界抽样 + 只读必要字段

**原问题**：默认 telemetry 开启时，`handle.projectForStep` 在投影前后各调用一次 `touchFieldSnapshot()`，后者 `repository.findRecords({})` 读取整张 `am_record`（`SELECT *`、含 gist/herWords 全文）并构造全部记录。

**修复**：

- `src/storage/repository.mjs` 新增窄读接口 `findRecordTouchFields({ limit, offset, ids })`：只 `SELECT id, last_touched_at, touch_count, curiosity_state, touch_kinds`（不返回 gist/herWords），支持按 rowid 顺序的有界窗口和按 id 集合回读。
- `src/provider/handle.mjs` 的 `touchFieldSnapshot()` 改为：每次投影前读取一个 **最多 24 条、按窗口轮转** 的样本（`TOUCH_SAMPLE_SIZE=24`）；投影后按**同一批 recordId** 回读，只比较这五个字段，避免采样窗口变化造成 added/removed 假象。若 repository 没有窄接口（测试 fake）则退回 `findRecords({limit,offset})` 并本地截断。
- 仍每次投影发一条 `touch_side_effects_check` 事件（不改变 X-07 指标语义和既有测试），但 `value`（checked records）现在最多 24；这是抽样遥测，不再宣称覆盖全库每条记录。
- 新增测试：60 条记录下，窄读只返回五个字段、无 gist/herWords；rowid 窗口会推进轮转；3 次投影产生 3 条 check 事件、每条 `value ≤ 24`；窄读调用数正好为 6（每次投影一次 before + 一次按同 id after）。

---

## 修改文件

- `harness/dsh-plugin-associative-memory/index.mjs` — FM-09 入口关闭、排空、启动失败清理、幂等卸载。
- `src/provider/associative-memory-provider.mjs` — FM-10 引用释放 + 累计计数；相关注释更新。
- `src/provider/handle.mjs` — FM-11 遥测抽样/窄读；FM-09 `__debug().indexScheduler`。
- `src/indexer/indexer.mjs` — FM-11 dirty queue/trigger、快速 getStatus、异常回退、catchUp/rebuild 清队列入事务。
- `src/storage/repository.mjs` — `findRecordTouchFields()` 窄读接口。
- `test/fm-09-11-regression.test.mjs` — 新增 12 条回归（初审 9：FM-09 4、FM-10 2、FM-11 3；复审 3：BH4 control/retract、BH4 reviewAnchor、index_* meta 窄读）。
- `test/isolation.test.mjs` — 只把新回归加入临时 SQLite 例外清单。
- `design/fm-11-hotpath-bench.mjs`、`design/fm-11-hotpath-before.json`、`design/fm-11-hotpath-after.json` — 本机对照脚本与原始结果。
- 本报告。

## 复验

```powershell
cd D:\Documents\deepseek-harness\default-workspace\associative-memory
npm test
node design\fm-11-hotpath-bench.mjs --json
```

## 边界 / 遗留

- **非生产结论**：性能表是内存 SQLite、合成短文本、单命中的本机微基准，不含磁盘 I/O、并发、真实数据分布、进程抖动；不能当作生产压测或生产 SLO 证据。
- **dirty 队列是派生判定**：快速路径依赖 canonical 写入发生在安装 trigger 之后。若有人绕过 SQLite 直接改 `sqlite_master` 删 trigger，下一次 `getStatus()` 会发现 trigger 缺失并回退全量 analyze；若手工篡改 FTS 但保持总行数不变，廉价路径可能看不出内容差异（`catchUp()/rebuild()` 仍会权威修复）。常规 Repository 写入均被 trigger 覆盖，包括事务回滚与失败重试。
- **升级一次性成本**：旧库首次安装 dirty 表时会把现有 id 全部入队，直到下一次 catchUp 前 `getStatus().pending` 可能报较大的值，recall 会走一次 canonical 扫描（正确性不变，性能收益在 catchUp 后恢复）。
- **遥测是抽样**：每次投影只检查最多 24 条、按行窗口轮转的 touch 字段；它不是全库无副作用证明，也没有额外保存 gist/herWords。
- **卸载是幂等 Promise**：`closeProvider()` 返回同一 Promise；空闲 handle 时清理可同步走到 `repository.close()`，有待排空索引时由调用方等待该 Promise（Cordis cleanup 或测试 await）完成。没有 timer/轮询，不依赖进程退出。

---

## 2026-12-31 bug-hunt 复审补丁（FM-11）

`design/bug-hunt-fm-fixes.md` 中 FM-11 的两点已修：

- **BH4 控制面 forget/retract 不触发 catchUp**：`src/provider/handle.mjs` 在创建 handle 时把共享 `controlService` 的 `deleteRecord/forget/delete/retractRecord/retract` 包一层：`ok === true` 时同步调用 `indexer.catchUp()`，所以 `deleteRecord` / `retractRecord` 返回后 `getStatus().pending === 0`（不再等下一次 write 才清 dirty 队列）。index 失败只记 `lastError` / 重试 meta，不改变已提交的控制面结果。`settings.reviewAnchor` 的 retract/delete 复用同一个 control 对象，同样覆盖；已释放状态的重放也重新对账。
- **getStatus 仍读全量 am_meta**：`src/indexer/indexer.mjs` 的 `readMeta()` 改为主键范围查询，只读 `index_*` 水位，不再把 `event_ledger.v1:*` 正文或 `transfer.backup.*` 整库快照读进内存：

  ```sql
  SELECT key, value FROM am_meta
  WHERE key >= 'index_' AND key < 'index`' ORDER BY key
  ```

  失败审计需要的非 index 字段 `policy_version` 只按该 key 单取，不在热路径。

- 新增 3 条回归（`test/fm-09-11-regression.test.mjs` 现 12 条）：forget/retract 后 pending 立即为 0，后续 recall `candidateSource:'indexer'`、`indexPending:0`、不调用 `findRecords` 全表 union；`settings.reviewAnchor` retract 同样同步对账；写入 2×200,000 字符的非 index meta 后，`getStatus()` 实际读到的 am_meta 值总长 < 4096 字符。
- `test/bug-hunt-fm-fixes.test.mjs` 的 BH4 repro 通过；合并 FM-03 修复后全量 `npm test` **823 / 823 pass，0 fail**。
