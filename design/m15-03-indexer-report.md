# M15-03 Indexer / rebuild / 可选 embedding — 交付报告

日期：2026-12-27　范围：associative-memory 本地层（owner:desk）

## 1. 结论

M15-03 本地层已实现并验证：

- FTS5 派生索引只来自 canonical `am_record(gist, her_words)`，可 `catchUp()` 增量对账，也可 `rebuild()` 全量重建；重复重建内容/rowid 一致。
- canonical 提交后没有同步索引（崩溃/关闭重开）会在新实例 `catchUp()` 时补齐；FTS 表被 drop 也可 `catchUp()`/`rebuild()` 重建。
- 索引失败在独立事务回滚，canonical 已提交行不受影响；`index_retry` 累加、`index_last_error` 记录、`index_pending` 保留，下一次 `catchUp()` 重试成功（测试用 am_meta trigger 注入失败）。
- `index_lag` / `index_retry` 既在 `getStatus()` / `metrics()` 顶层，也持久化在 am_meta；`index_lag` 是最近一次实际索引新行批次的“提交 → 可见”max 毫秒，`pending` 是当前待处理 diff。
- sqlite-vec 仅做只读探测 (`SELECT vec_version()`)；当前 node:sqlite 无 sqlite-vec，不 import、不 loadExtension、不联网、无新依赖，`vector={available:false,loaded:false,used:false,fallback:'fts5+keyword',reason}`。查询走 FTS5，FTS 表缺失/查询失败或 FTS 无可见命中时走 canonical keyword fallback；搜索严格只读。
- 未新增 migration，canonical 仍是 16 张 `am_*` 表 + schema_migrations；派生 FTS 表及其 SQLite 自有的 5 张 shadow 表都用 `record_index_fts*` 命名，不算 canonical。`schema.test` 的 16 表计数未被破坏。
- **`npm test` 全量 402/402 绿**（round5 审查修复后：`test/indexer.test.mjs` 10 条；另有 round5 9 条）。最初交付时为 385/385（indexer 7 条）。
- Round5 修复已并入（详 §12）：search 与 recall 同一套硬过滤（DoNotMention / validFrom / validTo / expiresAt / paused / state / scope / tombstone）且 hits 不再返回整条 record；FTS 候选先过滤后配额；`handle.write` 的自动 catchUp 改为 `setImmediate` 延后、单飞、可 `whenIdle()`，失败写 `am_audit index_failed`、`index_last_error`、调度器 onError → `handle.lastError`。
- 没有读写真实 fish/DSH profile 或真实记忆库；测试库都在 `os.tmpdir()` 的 mkdtemp 目录中并在 `t.after` 清理。

## 2. 新增/修改文件

新增：

- `src/indexer/indexer.mjs`
- `src/indexer/scheduler.mjs`（round5：延后单飞 auto catch-up）
- `test/indexer.test.mjs`
- `design/m15-03-indexer-report.md`（本文件）

最小修改（理由）：

- `src/storage/repository.mjs`：新增窄接口 `getRawConnection()`（返回同一 `DatabaseSync`，所有权仍归 Repository，调用方不得 close；不是通用 SQL 入口）。理由：M15-03 的 FTS5 表和 `index_*` am_meta 指标必须在 Repository 同一个同步连接/同一 WAL 文件上；`createIndexer({repository})` 需要它。`createIndexer({repository, db})` 仍可显式传同连接（独立测试用）。
- `src/provider/handle.mjs`：`createHandle` 接收可选 `indexer`，内部创建 `createIndexScheduler`；成功且非 replay 的 `handle.write` 只 `schedule()`（`setImmediate` 延后，不阻塞 write 返回），失败经 onError → `noteError(state,...)`；内部 `maintenance.{runIndex,catchUpIndex,syncIndex,rebuildIndex,indexStatus,indexMetrics}`、`index.{search,status,metrics,whenIdle,schedulerStats}` 全部复用 Session Gate / 禁用 / paused / 全局暂停检查（whenIdle/schedulerStats 仅等待/诊断，不暴露数据）；把 runDecay 原有的授权段落抽成 `maintenanceAuthorized()` 供新入口复用（行为不变）；`indexSearch` 只传 gate 绑定的 sessionId/channelId，不接受 caller 的 includePaused/scope/now 绕过，search 硬过滤与 recall 相同。
- `src/provider/associative-memory-provider.mjs`：真实 Repository（有 `getRawConnection`）自动创建一个共享 indexer；`opts.indexer` 可注入测试 double，`null` 禁用；创建时不做 DB 写（FTS DDL 惰性），失败不阻塞 provider；createHandle 传 indexer；新增 `provider.runIndexMaintenance(input)`；`__debug().indexerConfigured`。
- `test/isolation.test.mjs`：把 `test/indexer.test.mjs` 加入唯一允许 `os.tmpdir()` 临时 SQLite 的集成测试白名单（同样的 `mkdtempSync(path.join(os.tmpdir(), ...))` + `rmSync` 约束），并更新注释。理由：崩溃/重开与 FTS 表 drop 的测试需要真实文件 SQLite。
- `README.md`：顶部测试结果/实现清单更新（当前 402），新增并更新 M15-03 小节（API、am_meta keys、硬过滤、失败/回退/异步单飞接线）。

未改：`migrations/001_initial.sql`、`test/schema.test.mjs`、`src/services/recall-service.mjs`、`src/services/curiosity-decay.mjs`、`src/services/touch-service.mjs`、`src/services/write-service.mjs`、`package.json`（零依赖）。

## 3. API

```js
import { createIndexer, INDEX_AUDIT_ACTIONS, INDEX_META, RECORD_INDEX_FTS_TABLE } from './src/indexer/indexer.mjs';

const indexer = createIndexer({ repository, db?, now? });
// repository: Repository（需 transaction/getRecord/findRecords；有 getRawConnection 时 db 可省）
// db: 与 repository 同一个 DatabaseSync（可选，注入时优先）
// now: 固定值或 () => Time；也可每次 catchUp/rebuild 传 { now } 或裸 Time

indexer.catchUp(request?)   // 同 syncPending；返回 { ok, kind:'catchUp', indexed:[ids], removed:[ids], unchanged, scanned, eligible, pending:0, index_lag, index_lag_max, index_retry, watermark, watermark_revision, indexed_count }
indexer.syncPending         // 同函数引用
indexer.rebuild(request?)   // { ok, kind:'rebuild', rebuilt:true, indexed:[ids], removed:[], ... }
indexer.search(cue, opts?)  // 只读；{ ok, backend:'fts5'|'keyword', ftsUsed, ftsError, fallback, vector, terms:[...], hits:[...], total }
indexer.getStatus()         // 只读；见下
indexer.metrics()           // 只读；{ok, index_lag, index_retry, index_lag_max, pending, pending_to_index, pending_to_remove, indexed, eligible, canonical, rebuild_count, last_success_at, last_attempt_at, last_error, watermark_at, backend, vector_available, rebuildable:true, rebuildable_ratio:1}
indexer.detectVectorSupport()
```

`search(cue, opts)`：`cue` 可 string / string[] / `{query|text|herWords, clues:{herWords,entities}, entities}`；`opts={limit|topK(默认10,上限100), now?, sessionId?, channelId?(或旧 scope 别名)}`。**没有 includePaused/includeExpired 绕过项。** hits 只含 `{recordId, score, relevance, matchedTerms, via:'fts5'|'keyword', dormant}`，**不返回 hydrated record / gist / herWords**。搜索先用 FTS5（`grams` 前缀 MATCH，bm25 只用于取候选），**取完整候选集（不前置 LIMIT）→ 应用与 recall 相同的硬过滤**：canonical `state∈{active,provisional}`、`paused !== true`、`record.scope === channelId`、validFrom/validTo/expiresAt 在 now 有效（时间非法 fail-closed）、无 tombstone、无适用 DoNotMention（record-id / term，active、未撤销、未过期、scope 匹配 session/channel）→ 以命中词权重+importance+retrievalStrength 排序 → 最后才按 limit 截断；total 是过滤后的可见匹配数。FTS 表不存在、查询异常、或 FTS 无可见命中时自动改用 canonical keyword scan（同样硬过滤，返回 backend:'keyword'）。它不写任何表/不写 am_meta，不调用 catchUp。mode 加权、dormant 强线索、最终注入留给 M15-04 Recall Router。`recall-service.mjs` 的既有 recall/read 路径完全没有改动。

## 4. 派生表与同步语义

```sql
CREATE VIRTUAL TABLE record_index_fts USING fts5(
  record_id UNINDEXED, gist, her_words, grams, tokenize='unicode61'
);
```

- `gist`/`her_words` 按 canonical 原文存入（her_words 可为 NULL；anchor 支持）。`grams` 是 gist+her_words 归一化后的 CJK 单字+双字 token、短 Han 整段、拉丁词（空格分隔），解决 unicode61 把整段中文当一个 token 的问题；查询词/整段也按同一规则切。
- 可索引条件：`am_record.state ∈ ('active','provisional')` 且该 id 不在 `am_tombstone`。其余状态/墓碑行从 FTS 移除；`search` 还会按 canonical 再验一次，所以墓碑刚插入而 catchUp 未跑时也不会命中。
- `catchUp()` 在**一个 Repository.transaction** 内：读全部 am_record + am_tombstone + 现有 FTS 行 → 逐 id 比较 gist/her_words/grams（并处理重复 FTS id）→ 只 DELETE/INSERT 发生变化的行、删除孤儿/不再合格行 → 更新水位/lag/retry 等 am_meta → commit。FTS 与 am_meta 一起回滚。
- 这是**全量 diff 对账**而不是“只信 rowid/updatedAt 的水位增量”：`index_watermark` 只作观测/恢复标记。这样即使 canonical 的 `updatedAt` 倒退、同刻更新、直接写库、旧实例没同步或上次失败，下一次 catchUp 仍能收敛到 canonical。代价是 O(记录数 + 索引行数) 扫描；对当前本地规模是有意取舍，已写注释/报告。
- `rebuild()` 在同一事务内 DROP（若存在）+ CREATE FTS 表，再按 `ORDER BY am_record.id` 全量插入并写水位；所以被 drop/损坏/错 schema 的派生表都能恢复，重复 rebuild 的结果内容与 rowid 顺序确定（`rebuild_count`/`revision` 每次递增，属观测元数据）。重建失败回滚会恢复旧 FTS（SQLite DDL 事务性已验证）。
- 崩溃窗口：canonical 事务提交后、索引 catchUp 前进程死掉 → 重开（新 Repository + 新 Indexer）→ `getStatus().pending>0` → `catchUp()` 从 canonical 补。catchUp 自己在事务中，要么全部写入要么全部回滚。
- 关闭/重启后若 FTS 表还在，状态（FTS 行、am_meta）都在同一库文件；不需要内存状态。

## 5. am_meta 观测键

| key | 含义 |
|---|---|
| `index_watermark` | 最近一次成功 catchUp/rebuild 的时间（ISO） |
| `index_watermark_revision` | 成功对账次数（每次成功 +1，含 rebuild） |
| `index_watermark_records` | 该次扫描到的 am_record 总数（含不可索引/墓碑行） |
| `index_watermark_max_rowid` | 该次 am_record 的 max(rowid)（0 表示空） |
| `index_indexed` | 成功后的 FTS 行数 |
| `index_pending` | 该次成功=0；失败时记录当时算出的待处理数（getStatus 会实时另算） |
| `index_lag` | 最近一次实际索引了行的成功批次，`max(0, now - 行 updatedAt)` 的 max（毫秒）；无新行则保持旧值；失败不改 |
| `index_lag_max` | `index_lag` 历史最大值 |
| `index_retry` | 失败的索引尝试累计次数（失败一次 +1；成功后不回退） |
| `index_last_attempt_at` / `index_last_success_at` | 最近尝试 / 最近成功时间（ISO） |
| `index_last_error` | 最近失败详情（截断 300 字符）；成功后置 `''` |
| `index_rebuild_count` | 成功 rebuild 次数 |
| `index_backend` | `'fts5'` |
| `index_schema_version` | `1` |

`getStatus()`（只读）返回：`ok, initialized, backend, primaryBackend, fallbackBackend, vector, watermark{at,revision,records,maxRowId}, canonical, eligible, indexed, pending, pendingToIndex, pendingToRemove, index_lag, index_retry, index_lag_max, rebuild_count, last_success_at, last_attempt_at, last_error, metrics{...}`。其中 `pending` 是实时 diff 的 `toIndex+toRemove` 数；若 FTS 表不在，pending=可索引 canonical 行数。`metrics()` 是扁平 version（含 `ok`）。

## 6. 可选 sqlite-vec / 回退

- 探测：`detectVectorSupport(db)` 用 `SELECT vec_version() AS version`；成功 → `{available:true, loaded:true, used:false, version, fallback:'fts5+keyword', reason:'...M15-03 不写向量表...'}`；失败 → `{available:false, loaded:false, used:false, version:null, fallback:'fts5+keyword', reason:'...not available...optional extension not loaded...'}`。
- **不**动态 import、**不**调用 `loadExtension`/`enableLoadExtension`、**不**联网、**不**增加依赖。当前环境（Node v24.22.2, SQLite 3.53.4, FTS5 enabled）`vec_version()` 报 no such function，所以 `available=false`。
- 无向量时 `search` 正常用 FTS5；FTS 表缺失或被 drop 时 keyword scan 照常可用（测试连做 50 次 keyword fallback，am_meta/records/audit/touch 零变化）。所以向量/外部服务不是启动、写入或查询依赖。
- 即使未来扩展被静态加载，本轮也不会把它当唯一召回路径（仍 FTS5 + keyword；`used:false` 且 reason 明确）。真正向量召回/建向量表不在 M15-03，留给 M15-04/后续。
- 实现里没有 embedding/向量表，也没有外部 embed API 调用；这是“至少清晰报告 unsupported”的路线，README/状态会明确给出 `available:false`。

## 7. 失败、重试与 canonical 不回滚

- 索引写入（ensure DDL + FTS + 成功 meta）在一个 `repository.transaction` 内。失败抛到外层被 `catchUp`/`rebuild` 捕获：该事务回滚（FTS/水位不变），然后另起一小事务写 `index_retry+1`、`index_last_attempt_at`、`index_last_error`、可算出的 `index_pending`，以及一条 `am_audit`（action=`index_failed`，`object_type='index'`，`after_hash=sha256(error)`，note 只含 kind/retry/摘要哈希；无正文）。canonical 记忆行完全未参与该事务，已提交行保持原样。
- 测试注入：`CREATE TRIGGER am_test_fail_index_watermark BEFORE UPDATE ON am_meta WHEN NEW.key='index_watermark' BEGIN SELECT RAISE(ABORT,'injected index failure'); END`。catchUp 失败、r2 未进 FTS、watermark 保持旧值、canonical r2 deepEqual 不变、retry=1；DROP TRIGGER 后同一 catchUp 成功、r2 入 FTS、last_error 清空、retry 仍保留 1、lag=1500/max=2500。
- `catchUp`/`rebuild` 不抛操作异常（返回 `{ok:false, code:'INDEX_FAILED', retryable:true, detail, pending, index_retry, index_lag, ...}`）；参数 `now` 非法仍是编程错误会 throw（和 core 一致）。
- 无自动重试定时器；宿主 provider 维护轮（`runIndexMaintenance` / `handle.internal.maintenance.runIndex`）或下一次成功 handle.write 后的 catchUp 会再试。

## 8. Provider 最小接线

- 自动：真实 Repository 有 `getRawConnection()` → `createAssociativeMemoryProvider` 用同一连接/同一 repository 创建 indexer（不创建表，不产生 I/O 写入）；fake Repository（无 getRawConnection）→ indexer=null，旧测试仍通过。`opts.indexer` 可注入自定义端口（需 `catchUp`+`search`），`opts.indexer:null` 禁用。
- `handle.write`：把原先的 4 个 return 改为 `out = ...`，仅当 `out.ok===true && out.replayed!==true` 时在返回前 `indexScheduler.schedule()`。`src/indexer/scheduler.mjs` 用 `setImmediate` 把实际 catchUp 延后到下一个事件轮；**write 返回不等待全量 catchUp**。同一轮多次成功写只合并为一次 catchUp；若 catchUp 返回的 Promise 还在进行中又有写入，则只标记一次 follow-up（单飞，不重叠；测试用包装 indexer 的 active/maxActive 可证）。失败不吞：`indexer.catchUp()` 返回 `{ok:false}` 或 throw → scheduler onError → `noteError(state,'index.autoCatchUp',...)`（handle.status().lastError 可查）；indexer 同时写 index_retry/index_last_error/am_audit。`await handle.internal.index.whenIdle()` 等已安排的 drain 结束。**没有 setInterval，没有后台队列**。
- 维护入口（都过 Session Gate + 禁用/paused/全局暂停；与 runDecay 同一套 `maintenanceAuthorized`，可显式 `{sessionId,context}` 或省略 sessionId 用任一已绑定授权会话）：
  - `handle.internal.maintenance.runIndex(input)`（别名 `catchUpIndex`/`syncIndex`）→ `indexer.catchUp`（`{now}` 可传）。
  - `handle.internal.maintenance.rebuildIndex(input)` → `indexer.rebuild`。
  - `handle.internal.maintenance.indexStatus(input)` → `indexer.getStatus()`。
  - `handle.internal.maintenance.indexMetrics(input)` → `indexer.metrics()`。
  - `provider.runIndexMaintenance(input)`：遍历 handles 调 gated runIndex，未绑定返回 NOT_OWNER（与 runMaintenance 同形）。
  - 只读候选：`handle.internal.index.search(args)`（gate + global pause；args 里 `cue`/`query`、`limit`/`topK`；sessionId/channelId 从已授权 context 传给 indexer 的 DoNotMention filter，caller 的 includePaused/scope/now 被忽略；返回候选 id + 分数，不含 record 正文）。`index.status` / `index.metrics` 同函数；`index.whenIdle()` / `index.schedulerStats()` 只等待/诊断。没有添加 fish 的 11 个契约方法，也不暴露在 `Object.keys(handle)`。
- `recall-service` 未改；`handle.recall`/`read` 行为没变。M15-04 Recall Router 可消费 `handle.internal.index.search`/`indexer.search`；现有 50 次只读验收在 provider 接线后重跑通过（新增 provider 测试 50 次 recall + 既有 m1-exit 50 次 recall 都过）。
- `handle.__debug()`/`provider.__debug()` 未改结构（provider debug 多 `indexerConfigured`）。

## 9. 测试覆盖（test/indexer.test.mjs，10 条）

1. **rebuild 来自 canonical / 幂等 / 对比 / canonical 与 schema 不变**：3 条 canonical（含 1 条 forgotten）、重建后 FTS 文本行 == 可索引 canonical 快照、重复 rebuild 后 rows+rowid 相同、重建前后 canonical `findRecords` deepEqual；`sqlite_master` 里 `am_*` 仍 16 张、schema_version=1、schema_migrations 仍 1 条；search 对“渡鸦/爵士”命中、“找不到的词”空。
2. **插入/更新后 catch-up**：插入 r1 → index_lag 1000；改 gist/her_words → 同 id 只 1 行、旧词不命中新词命中；只插 r2 时 indexed=[r2], unchanged=1；再 catchUp 无变化（indexed=[]）且 lag 保持 500；只改 importance 不重写；state→expired 移除→再回 provisional 重新加入。
3. **tombstone / forgotten / raw delete**：墓碑插入后 catchUp 前 search 立刻不命中；catchUp removed=[r1] 且 FTS 行 0；state=forgotten 移除；raw DELETE canonical 行形成 orphan FTS，下一 catchUp 移除；pending 归零。
4. **crash before index / 关库重开 / drop FTS**：catchUp 后直接插 r3→`repo.close()`（未 catchUp）→reopen 新 Repository/Indexer：pending=1，catchUp indexed=[r3]，FTS==canonical 快照；drop FTS 表 → status.initialized false, pending=3, search 降 keyword 仍命中；rebuild 恢复 3 行；再 drop 后普通 catchUp 也恢复。
5. **无 sqlite-vec fallback / 只读**：`vec_version()` throws；status.vector.available/loaded/used=false, fallback='fts5+keyword'；catchUp 后 FTS 搜索命中；drop FTS 后 50 次 search 都 backend keyword 且命中；50 次前后 `listMeta()` 与 `findRecords()` deepEqual；空/null cue 返回 ok 空，不抛。
6. **index_lag / index_retry / 失败回滚重试**：固定 now=+2500ms 时 first catchUp lag=2500，am_meta index_lag='2500'、index_retry='0'、watermark=isoAt(2500)、watermark.revision=1/records=1；r2 提交后 am_meta trigger 令 catchUp 失败：ok=false/INDEX_FAILED/retryable，r2 canonical 不变、FTS 无 r2、watermark 仍是旧值、index_retry=1、last_error 有注入文、pending=1；drop trigger 后重试成功 indexed=[r2]、lag=1500、max=2500、retry=1、last_error null、retry am_meta 仍 '1'、r2 search 命中。
7. **provider 接线**：provider 自动创建 indexer（`__debug().indexerConfigured`）；未 bind 的 runIndex 返回 NOT_OWNER 且 FTS 表不存在；bind 后 write open_question + appraise_and_commit → FTS 1 行、watermark=T0、indexStatus initialized/indexed=1/pending=0/retry=0/vector.available=false；replay 同 opKey → replayed true 且 `listMeta` 不变；`handle.internal.index.search` 命中、错 channel NOT_OWNER、hits=[]；直接 repo.insertRecord 后 pending=1 → `maintenance.runIndex` 补齐；`runIndexMaintenance` ok；`rebuildIndex` 后 FTS==canonical；disabled/paused/global_paused 都 NOT_OWNER；之后 50 次 `await handle.recall` 真 recall-service（companion/task/mixed）有命中，records/listMeta/touches/audits 全部 deepEqual 之前快照。
8. **search 硬过滤（round5）**：live + validTo 过期 + expiresAt 过期 + future validFrom + state=retracted + paused + tombstone + record-DoNotMention + term-DoNotMention + 其他 channel 的 DMN（不应生效）；结果只含 live（total=1）。revoke record-DoNotMention 后 dm-record 恢复可见、term DMN 仍挡住 dm-term、跨 channel DMN 不挡 live。每个 hit 只有 `dormant/matchedTerms/recordId/relevance/score/via`，`record`/gist/herWords 不在结果里。
9. **limit-after-filter（R5-F3）**：49 条 tombstone ghost + 2 条 live，`limit=1` 仍得到 1 条可见命中且 total=2；`limit=5` 得 v1/v2；catchUp 后同。另 49 条 paused + 2 条 live（catchUp 仍索引 51 行），limit=1/5 只返回 2 条可见，paused 不占窗口。
10. **异步单飞 + 失败可查**：注入包装 indexer，handle.write 返回时 `calls===0`（setImmediate 延后）；当第一 catchUp 被 promise 卡住时再成功写一条：`calls` 仍 1、`active===1`、`maxActive===1`，释放后只补跑一次（calls=2，无重叠），FTS 行数正确、pending=0。随后 trigger 令自动 catchUp 失败：write 仍 ok、canonical 在、FTS 回滚、last_error/pending/index_retry 可查、`handle.status().lastError` 有错误、`schedulerStats().lastError` 有错误、am_audit index_failed=1；drop trigger 后用维护 runIndex 重试成功，pending=0、last_error=null、retry 保留 1。

全部临时 SQLite 位于 `mkdtempSync(path.join(os.tmpdir(), 'associative-memory-m15-03-'))`，`t.after` 里 close + `rmSync`；测试不用 `Date.now()`/`new Date()`，用 `isoAt(ms)` 固定时钟。

## 10. 边界与未做

- **sqlite-vec 不可用**：没有向量表/没有 embedding；`vector.available=false`，搜索走 FTS5+keyword。若未来扩展可用，需要另做向量索引与 `used:true` 的路径（当前仅报告 detected-not-used）。
- **Recall Router 排序**属于 M15-04：`search` 只是候选源（只返回 id/分数），**DoNotMention、validFrom/validTo/expiresAt、paused、state、scope、tombstone 的硬过滤已与 recall 对齐**；dormant 默认不召回/强线索低优先、mode/domain 加权、Context Projection 不在此模块实现。`recall-service` 原 read 路径未切换为 FTS，避免破坏 50 次只读验收。
- **索引范围**只含 state active/provisional 且无 tombstone；disputed/expired/retracted/superseded 不进 FTS（M15-04 若需要这些候选需扩展策略并更新测试）。anchor 与 curiosity 一视同仁（state 合格即可索引）。
- **`index_lag`** 取自 canonical 行的 updatedAt（fallback createdAt）与索引成功时刻的差；系统时钟倒退/缺字段 clamp 到 0，不保证是真实 commit 墙钟。它是“最近一批索引的可见延迟”，不是 backlog 年龄；backlog 看 `getStatus().pending`。`index_retry` 是失败尝试累计，不自动退避/不自动清历史。
- **catchUp 全量扫描** O(canonical + FTS 行) 而非 rowid-only 增量；规模大时应加 dirty 触发器/队列（本轮为不改变 canonical schema、保证崩溃/时钟异常下仍收敛而刻意选择）。
- **重试**只由下一次 catchUp/rebuild 或 provider 维护轮触发；没有自动重试 timer（架构规定不新增 fish 定时器）。
- **写入后自动索引**只在 provider 的 `handle.write` 成功且非 replay 时触发；control-service 的 delete/pause 或其他直接 Repository 写入不自动索引（读到的是 canonical 过滤后的结果；下一次 catchUp/维护补齐）。handle.write 的 catchUp 是 `setImmediate` 延后、单飞（同轮写合并，in-flight 写只排一次 follow-up）、提交后 best-effort；成功/失败都不阻塞 write 返回，失败经审计/last_error 可查。没有后台常驻队列/定时器。
- **`getRawConnection()`** 是给受信任进程内服务的窄接口，不是通用查询 API；未改 Repository 其他行为/测试。
- **schema** 未加迁移：派生表由 indexer 惰性创建/重建，`applyMigrations` 结果仍 `{applied:[], schemaVersion:1}`；如果将来把派生 DDL 放进 migration，需要同时改 schema.test 的表计数（当前刻意避免）。
- **provider 自动 indexer 仅对真实 Repository（有 getRawConnection）生效**；fake/极简 Repository 形状仍构造成功但 indexer=null，handle.internal.index.* 返回 UNAVAILABLE 而不是抛。

## 11. 证据/复现

```powershell
cd associative-memory
node --test --test-concurrency=1 --test-isolation=none test/indexer.test.mjs   # 10/10
npm test                                                                      # 402/402（含 round5 9 条）
```

`npm test` 结果：tests 402 / pass 402 / fail 0 / cancelled 0 / skipped 0 / todo 0（2026-12-27，Node v24.22.2）。

## 12. Round5 审查修复（同日）

- **R5-F3 / limit-after-filter**：旧 search 先 `LIMIT max(limit*4,50)` 再过滤，49 条 tombstone ghost 或 paused 行能挤掉 v1/v2（只回 1 条）。现在 FTS MATCH 不带 LIMIT 取全量候选 → 同一套 canonical 硬过滤 → 排序 → 才按 limit 截断；`total` 是过滤后的候选数。R5-F3/R5-F3b 两个 repro 已绿，另加自有测试（上面第 9 条）。
- **search 硬过滤 + 不返回整条 record**：旧 search 只 filter state/paused/tombstone/可选 scope；现在与 recall-service 同规则：DoNotMention（active / 未撤销 / 未过期 / scope 匹配 session+channel；record-id 或规范化 term 命中 gist/herWords）、validFrom/validTo/expiresAt（非法时间 fail-closed）、paused（无 includePaused 绕过）、record.scope === channelId、state active/provisional、tombstone。DoNotMention 通过 raw `am_do_not_mention` 读取，不写任何表。hits 仅 `{recordId, score, relevance, matchedTerms, via, dormant}`，已移除 `record`/`id` 字段。handle.internal.index.search 从 gate 绑定的 context 派 sessionId/channelId，caller 不能传 includePaused/scope/now 绕过。
- **异步单飞**：`src/indexer/scheduler.mjs`（新增）`createIndexScheduler({indexer,onError,nextTurn?})` → `{schedule,whenIdle,stats}`。`schedule()` 只置 pending，`setImmediate` 开一次 drain；同轮多次 schedule 合并；async catchUp 进行中的 schedule 只置 pending → 现一次结束后只再跑一次，不会并发/重复；`whenIdle()` 等所有 drain 结束。handle 通过它做 `indexAfterWrite`，write 返回不阻塞。`handle.internal.index.whenIdle()`/`schedulerStats()` 可用于测试/诊断。
- **不吞错**：indexer failure bookkeeping 现在同事务写 `am_audit(index_failed, after_hash=sha256(error), note=kind;retry;detailHash)`、`index_retry+1`、`index_last_error`（错误全文，≤300 字符）；scheduler onError → `noteError(state,'index.autoCatchUp',error)`，所以 `handle.status().lastError` 与 `schedulerStats().lastError` 也查得到。原 `catch{}` 已移除（只保留 onError 调用保护与 best-effort 报告，不再静默丢错）。失败测试检查 audit/pending/last_error/retry，并验证 canonical 与 write 结果不变。

未使用真实 fish/DSH profile、真实数据库或旧记忆数据；只读参考了 `design/associative-memory-design-v1.0.md`、`design/associative-memory-architecture-v1.0.md`、`design/associative-memory-tasks-v1.0.md` 的 M15-03 段。
