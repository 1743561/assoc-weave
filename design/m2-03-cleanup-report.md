# M2-03 导出／删除清理报告（2026-12-27）

任务：`design/associative-memory-tasks-v1.0.md` M2-03 — `forget` 同事务清 canonical 正文＋FTS；
向量回 canonical 查 tombstone；回执/审计只 id/hash；备份/snapshot 按保留期轮转；导出需
owner 授权并脱敏；`deletion_residual=0`（可检索现场）；retract 保留版本链但不再作依据。

## 结果

- 本任务新增 **16 个 `cleanup.test.mjs` + 2 个 `cleanup-wiring.test.mjs` 用例，18/18
  通过**（另 `test/bug-hunt-m15-round6.test.mjs` 7 条含本任务 BH-R6-5/6/7，全过）。
- 全量 `npm test`：**499 / 499 通过**（含并行 builder 的 encounter / DNM 新增；本轮开始时
  基线为 439/439，review 前 480/480）。
- 新增：`src/services/cleanup-service.mjs`、`test/cleanup.test.mjs`、
  `test/cleanup-wiring.test.mjs`、`migrations/002_cleanup_forget.sql`、本报告。
- 修改：`src/services/control-service.mjs`（只改 `deleteInner` 删除路径＋两处 import）、
  `src/services/association-service.mjs`（forget 后 canonical guard + `exposesRecord`）、
  `src/provider/handle.mjs` / `associative-memory-provider.mjs`（`internal.cleanup` 接线）、
  `test/schema.test.mjs` / `test/indexer.test.mjs`（迁移版本旧断言）、
  `test/isolation.test.mjs`（cleanup 临时文件白名单）。

## 独立 review 后修复（2026-12-27）

1. **forget 后 association 内存态**（review ①，中/高）：`association-service.mjs` 的
   `candidateBlocked()` 先过 `endpointIsLive()`（canonical `getTombstone` / state 必须
   active|provisional），不看 DNM matcher 是否存在；`noteBlocked()` 同样按 canonical
   state/tombstone 检查候选、`note.sourceIds` 与 claim.sourceIds。因此同轮
   `associationState` 的 candidateIds/candidates/notes/usedAssociationIds 都不再含被
   forget 的端点；`getCandidate`、`consumeCandidate`、`record_understanding`、
   `markCandidate` 也拒绝（`CANDIDATE_NOT_FOUND`）；之后的重放/原 opKey 同样被挡。
   新增 `associationService.exposesRecord(recordId)` 只读探针；provider 把它作为
   `visibilityProbe` 自动传给 cleanup service，所以 `deletion_residual.checks.visibility`
   在 forget 前为 1、forget 后为 0（不是常数）。真 Repository＋provider→handle 的回归
   在 `cleanup-wiring.test.mjs`：associate→record_understanding→forget→state 空→
   record_understanding/markCandidate 拒→recall/read/export/projection 全无→residual 0。
2. **export / backup / rotate 接到 owner 可达入口**（review ②，中）：每个 handle 建一个
   `cleanupService`（`authorize` = 本 handle 的 Session Gate）；新增
   `handle.internal.cleanup.{exportData,exportRecords,createBackup,backup,rotateBackups,
   rotate,listBackups,deletionResidual,scrubLegacyForgotten}`，全部重新过 Session Gate。
   provider 新选项 `backupDirectory` / `backupKeep` / `backupMaxAgeDays`；handle 丢弃请求
   里的 `directory` / `prefix`，备份根与文件名前缀由 provider 固定（路径边界回归：给
   escape 目录的 rotate/createBackup 只作用于配置根、外部文件不动）。请求顶层 `channelId`
   被归一为 gate 验证过的 context.channelId，防绕 DNM scope。全局暂停属控制面语义：owner
   的 export/list/backup 仍可用（与 control 的 list/pause/delete 一致），自动 recall 仍被
   block。端到端回归 `cleanup-wiring.test.mjs`：未绑/错频道/错 session 全 NOT_OWNER；
   owner export 脱敏、VACUUM backup、两次备份 list、rotation、跨 session 拒绝。
3. **deletion_residual 短正文误报**（review ③，低 / BH-R6-7）：不再对整条 receipt /
   audit / meta 的 JSON 做 substring。receipt 解析后只扫非 id/hash/enum 键的字符串值；
   audit 只扫 `note`；meta 只扫 JSON value（JSON 中的自由文本键，plain scalar 内部标志
   不扫）；ASCII 字母数字正文按 token 边界匹配（`a` 不会命中 `state` / sha256 / id），
   非 ASCII 正文仍 substring。一字正文 forget 后 residual=0；把 `oops a` 塞回 audit
   note 仍能检出。`cleanup.test.mjs` 第 16 条 + bug-hunt BH-R6-7 双回归。
4. **向量闸边界**（BH-R6-5/6）：`validTo === now` 现在隐藏（改用共享 `dnmTimeValid`，
   与 recall 一致）；`now` 不能解析时 fail closed（所有候选 `bad-time`；measure 的
   vector check 记 1 并记录 `time:bad-time`，不再跳过有效期检查）。

## 可删单元（已定义）

`forget` 的**可删单元 = `am_record` 的两列可检索正文 `gist` / `her_words` ＋ 该 record 的
FTS5 派生行**。

- 同一 `store.executeOperation(...)` 事务内：`UPDATE am_record SET state='forgotten',
  gist='', her_words=NULL` → 写 tombstone → 写 hash/id-only audit → `DELETE FROM
  record_index_fts WHERE record_id = ?`。
- **不 DELETE 行**；`am_tombstone` 留下 `record_id/action/at/reason_hash`（reason 只存
  sha256，不存原文）。
- **保留**：审计、tombstone、`supersedes` / `superseded_by`（版本链 id）、`am_touch`、
  `am_evidence` / `quote` / `am_question` / `am_appraisal` 等来路账本（设计：
  "审计与证据不能随记录消失"；它们不在 recall/read/search 检索面上；forgotten 的
  `whyRemembered` 也已被 control 拒绝）。
- **不碰** fish 原始 `events.jsonl`（不属于 provider；设计明确 forget 不删它）。本仓库
  也不读写任何真实 fish 数据。
- `anchor_source_ref`、`from_question_id`、`proposition_id` 等是来源指针/id，非正文，保留。
  anchor 行的 gist 可以抹（只对 forgotten 放宽 CHECK），anchor 校验约束对非 forgotten 仍生效。
- 重放/二次 forget：同 opKey 由 `am_idempotency` 回放（replayed=true）；新 opKey 且已
  forgotten+tombstone → 纯 no-op（changed=false，不再写第二条审计）。**升级兼容**：若旧库
  的 forgotten 行仍有正文/FTS 行，重复 forget 会在事务里补抹；另提供
  `cleanup.scrubLegacyForgotten()` 显式清扫（不加 tombstone/audit，幂等）。

## Schema 最小迁移 `002_cleanup_forget.sql`

001 的两个 CHECK 使"真正清空正文"不可能：`gist` 必须非空，`entry='curiosity'` 必须
非空 `her_words`；SQLite 不能改 CHECK。因此 002 在迁移事务内原地重建 `am_record`：

- 只把这两条 CHECK 改为 `state='forgotten' OR …` 才放宽；非 forgotten 仍拒绝空正文。
- 列清单/顺序/类型/默认值、`learned_at` 生成列、自 FK、4 个索引、24 个 FK 全保留；
  **canonical am_* 表数仍是 16**（`schema.test` 的原断言原样通过）。
- 用 `PRAGMA defer_foreign_keys=ON`（迁移事务内）让有子行的旧表可 DROP，再 rename 新表；
  COMMIT 由 SQLite 复查 FK。已在"001 库有数据（record + tombstone + touch）后升级"的测试里
  验证行保留、foreign_key_check 空、integrity_check ok、RESTRICT 仍生效。
- `schema_migrations` 从 1 行变 2 行、`schemaVersion` 从 1 变 2；`am_meta.schema_version`
  **保持 '1'**（设计 schema 标记；`indexer.test` 对此有断言）。这是随之更新的陈旧断言：
  `test/schema.test.mjs` 的首次 apply / 幂等 / reopen 三处、`test/indexer.test.mjs:210`
  的迁移计数（1→2）。
- 迁移只复制旧行，不主动改正文；旧 forgotten 行用上面的 `scrubLegacyForgotten()` / 重复
  forget 补抹。

## FTS / 向量 / 回执 / 审计

- **同事务 FTS**：`removeRecordFromFts()` 在该事务的同一条 `node:sqlite` 连接上 DELETE 派生
  行；`catchUp` 不用先跑。若 DELETE 失败（损坏/形状不对的派生 FTS 表）→ 直接 `DROP TABLE
  record_index_fts`（可重建的派生数据）再提交，绝不让已抹正文继续可搜；DROP 也失败则整笔
  forget 回滚（fail closed）。单测：正常删、坏表回退、从未建索引、tombstone 插入失败时
  record 正文/FTS/opKey 全部回滚。
- **rebuild 不复活**：`indexer.analyzeIndex` 本来就排除 tombstone / 非 active|provisional；
  forget 后 `catchUp`/`rebuild` 的 indexed 都不含它。测试还手工塞回一条 ghost FTS 行：查询
  仍因 canonical 状态/tombstone 过滤而不可见，随后 catchUp 把它删掉。
- **向量**：本环境 `sqlite-vec` 不可用（`detectVectorSupport().available === false`），
  FTS5 + keyword fallback 是 active path（M15-03 原样）。新增
  `filterVectorCandidateIds(store, candidates, opts)` / `cleanup.filterVectorCandidates(...)`:
  每个向量候选先回 canonical `getRecord` 查 `getTombstone`，并要求
  active/provisional、未 paused、scope/有效期通过、且（M15-07）DoNotMention 不挡；返回
  `{visible, filtered:[{recordId, reason}]}`。reason 含 `tombstone` / `state:retracted` /
  `missing` / `do-not-mention` 等。未来真向量路径必须先过这道闸。
- **回执/审计**：现有 `safeResultSummary`（只 id/enum/数字/摘要）与 `auditChange`（只
  before/after sha256＋枚举 note）不存正文。`deletion_residual` 用**删除前抓到的
  gist/herWords 原文**去扫 `am_idempotency.result_json`、`am_audit`、`am_meta`，还扫
  canonical 行、FTS 行（按 id + 正文命中）。测试覆盖：receipt 无 gist/herWords 键、无正文、
  只 64 位 hash / id；reason 只 reasonHash；forget 结果里的 `deletion_residual` 是数字
  0（也进 receipt，是安全摘要）。

## deletion_residual（自动算）

`cleanup.deletionResidual(recordIdOrReq, options)`（或导出的纯函数
`measureDeletionResidual(store, recordId, {bodyTexts})`）返回：

```
{ residual, deletion_residual, checks: { canonical, fts, vector, receipts, audit, meta,
  [indexSearch], [visibility] }, scanned, bodyScanned, tombstoned, state, vector:{...}, note }
```

- `canonical` = forgotten 状态 / tombstone / gist 空 / herWords null 中不满足的项数；
- `fts` = 该 id 的 FTS 行 + 正文命中行（存在 FTS 表时）；FTS 读错记 1（fail closed）；
- `vector` = canonical 闸是否仍判它可见（1/0）；
- `receipts` / `audit` / `meta` = 自由文本里命中原文的行数（只扫 note / JSON 非
  id-hash 字符串值；ASCII 短正文按 token 边界，防 `a` 命中 `state`/sha256/id 的
  假阳性，见 BH-R6-7）；
- `indexSearch`（service 带 indexer 时）＝ `indexer.search(原正文)` 是否还有该 id 命中；
- `visibility`＝ 宿主注入的 probe（provider 自动传 association `exposesRecord`）判是否
  还能从同轮 association 状态读到；forget 前 1、forget 后 0。
- Service 在 delete 的同事务里把 `deletion_residual` 写进 `deleteRecord` 返回（正常为 0）；
  也可事后用 `cleanup.deletionResidual(id, {bodyTexts:[原 gist, 原 herWords]})` 复算
  （不带 bodyTexts 时只做结构化检查，`bodyScanned=false`）。
- **边界（设计原文）**：`deletion_residual` 只算"清理完成后可检索的现场"，**不表示备份
  瞬时为 0**。旧备份在保留期内仍含当时正文（测试特意验证：forget 前的 backup 仍有原文，
  轮转后才删）；备份不进入 residual 的 checks，结果里 `note` 明说。
- 测试证明它不是常数 0：往 audit note / receipt result_json / am_meta / ghost FTS 行塞回
  正文，checks 对应项变 1、residual>0；清掉后回到 0。

## 导出（owner 授权＋脱敏）

`createCleanupService({store, indexer?, now?, authorize?, isEnabled?, ...})` 提供：

- `exportData(req)` / `exportRecords`：默认 owner gate 与 control-service 相同
  （`sessionId` 非空且 `context.channelId ?? channelId === 'owner:desk'`；可注入
  authorize，异步 authorize 判否）。非 owner → `{ok:false, code:'NOT_OWNER', records:[]}`。
- 只导出非 forgotten / 非 tombstoned、scope 匹配 channel 的记录；`recordIds` 可选收窄。
  输出 `{ok, format:'associative-memory-export.v1', exportedAt, redacted, counts, records}`。
- **M15-07 接线**：直接 import 共享 `src/services/dnm.mjs` 的
  `loadDoNotMentionMatcher(store,{nowMs,sessionId,channelId})`；逐条 `dnm.blocksRecord(record)`
  过滤（scope/expiresAt/revoked 全在共享 matcher 里）。DNM 读取抛错时 **fail closed**：
  返回 `{ok:false,code:'UNAVAILABLE',records:[]}`，不回落成未过滤导出。
- 默认 `redact:true`：`sensitivity !== 'none'` 的 gist/herWords 整段 →
  `[redacted:sensitive]`；其余文本去 email、手机号、Windows/Unix 路径、常见 token
  （sk-/ghp_/Bearer/api_key=…/长 base64 串）、IP；URL 只留 origin+path，query 打码。
  输出不含 evidence quote、问题/appraisal 文本、来源内部字段。测试覆盖含 email/手机/
  路径/token 的 gist、health 记录的 gist 全打码、forgotten 与 DNM 不在 records 里。
- `redact:false` 是显式 owner-only 全量导出（仍必须 owner:desk）。`recordIds` 收窄仍过
  owner / forgotten / DNM 闸。

## 备份／snapshot 轮转

- `rotateBackupFiles({directory, prefix='associative-memory-backup-', keep=5, maxAgeDays=30, now,
  dryRun})`（也导出）：只处理该目录下前缀匹配的 regular file（按 mtime 新→旧）；保留
  同时满足"最前 keep 份"且"未超 maxAgeDays"的文件，其余 unlink；不碰任何非前缀文件。
  `dryRun:true` 只报告。无效参数/目录返回 `{ok:false, code:'INVALID'}`。
- `createCleanupService(...).createBackup(req)`：owner gate；`VACUUM INTO` 生成一致的
  SQLite 快照到 `associative-memory-backup-<UTC compact>.sqlite`（重名加序号），回
  `{file,name,bytes,sha256 (64 hex),at}`；成功后默认按 keep/maxAgeDays 轮转（`rotate:false`
  可关）。`rotateBackups` 也 owner gate。`listBackups` 只列名字/大小/mtime（无正文）。
- 测试在 os.tmpdir() 临时目录：keep+maxAgeDays 轮转、前缀隔离、dryRun；VACUUM 备份能打开
  且行数/record 一致；**forget 前备份仍含原正文**（不宣称备份瞬时 0），轮转后才删；
  forget 后新备份已是 `gist='' / her_words=null`。非 owner 不能 create/rotate。
- 没有新建定时器（遵守"不新增 fish 定时器"）：调用方（后续设置页 / transfer / 运维入口）
  负责触发轮转；`createBackup` 默认自动轮转一次。`fx` 只写了本地文件，无网络/第三方依赖。

## Retract

未改 retract 的语义；测试确认：`state='retracted'` 后 gist/herWords、证据/来路、
`supersedes`/`superseded_by` 版本链、`whyRemembered` 都保留（tombstone 无），但
recall.read/recall、indexer.search 均不可见；catchUp 会移掉 FTS 行、rebuild 也不收录。
retract 之后再 forget：正文抹掉、tombstone 写、版本链 id 保留。

## 测试清单（test/cleanup.test.mjs 16 项 + test/cleanup-wiring.test.mjs 2 项）

1. forget 同事务抹 gist/herWords＋FTS；read/recall/control.search 全不可见；audit 只 hash/id；
   deletion_residual=0；全库可检索面扫不到原正文。
2. 重复 forget（同 opKey 回放 / 新 opKey no-op）幂等；receipt 只有 id/数字，无 gist/herWords。
3. 删后立刻"杀进程"重开（不跑 catchUp）：仍不可见；ghost FTS 行不浮出；catchUp 清鬼、
   rebuild 不复活。
4. tombstone 插入失败 → record 正文/FTS/opKey/audit 全部回滚；同 opKey 重试成功。
5. 坏 FTS 表被 drop（ftsDropped=true）后 forget 仍成；keyword fallback 不可见；rebuild 干净。
6. 从未建过索引的库 forget 也能成；之后 rebuild 不收录。
7. retract 保留正文/版本链/whyRemembered，但 recall/search 不再用；随后 forget 仍保留版本链。
8. vector 候选闸：tombstone / state:retracted / missing / do-not-mention 均被挡；回报
   `available:false, fallback:'fts5+keyword'`。
9. deletion_residual 能检测 audit / receipt / meta / ghost FTS / probe 的残留并回到 0。
10. M2-03 之前的 forgotten 行（有正文、有 FTS）：重复 forget 修复；`scrubLegacyForgotten` 幂等。
11. 备份文件轮转：keep、maxAgeDays、前缀隔离、dryRun、非法参数。
12. createBackup owner gate、VACUUM 快照可读、sha256、轮转；旧备份保留正文直到轮转。
13. exportData owner gate；DNM/forgotten 不出；PII 打码；sensitivity 打码；redact:false。
14. anchor 记录也能 forget（gist 抹、anchor 来源指针保留）。
15. 迁移 002：001 有数据后升级保留行/FK/索引/16 表数；非 forgotten 仍拒绝空 gist /
    空 herWords；forgotten 允许；RESTRICT 仍生效。
16. 一字正文（`gist:'a'`）forget 后 deletion_residual=0（不误报 id/hash/enum）；
    把 `oops a` 塞回 audit note 仍能检出。
17. wiring：provider→handle.internal.cleanup 的 Session Gate（错频道/错 session/未绑）、
    owner export 脱敏、VACUUM backup、list、rotate、directory/prefix 路径边界、顶层
    channelId 不越权、全局暂停下 owner 治理仍可用、跨 session 拒绝。
18. wiring：真实 Repository 上 associate→record_understanding→forget→
    associationState 空、record_understanding/markCandidate 被拒、recall/read/export/
    projection 全无、`deletion_residual` 的 visibility 探针 1→0、residual=0。

## 未解 / 后续

- `handle.internal.cleanup.*` 已可供 provider→handle 端到端调用；完整设置页 / 审计视图
  （M2-04）仍需接 UI；`transfer.exportSnapshot` 的 M2-02 保底仍是另一任务（未改）。
- 备份目录需 provider 选项 `backupDirectory`（未配置时 create/rotate 返回 INVALID）；
  `listBackups` 也是 gated handle 入口（service 级的 listBackups 本身只读元数据）。
- sqlite-vec 仍不可用（按 M15-03 设计只做检测 + fallback，未建向量表）。向量闸已可注入
  测试；真向量接入时必须在消费候选前调用 `filterVectorCandidates` / `filterVectorCandidateIds`。
- 备份/快照轮转需调用方在合适时间触发（没有后台 timer）；M2-02 transfer 的
  snapshot/backup 六步若要纳入同一保留期策略，可直接复用 `rotateBackupFiles`。
- 导出脱敏是确定性的模式匹配（email/手机/路径/token/URL query/sensitive 全段打码），
  不保证覆盖所有自由文本 PII；`redact:false` 明示为 owner-only 全量导出，后续 UI
  应默认走 redacted。
- 按设计保留的 evidence quote / question / appraisal / touch 来路文本未纳入
  `deletion_residual`（设计说审计与证据不能随记录消失；这些不是检索面）。若后续
  业务要"连来路一起抹"，需另立任务，不在 M2-03 的 forget 单元内。
