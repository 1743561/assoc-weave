# M2-02 transfer 六步 报告（2026-12-27）

任务：`design/associative-memory-tasks-v1.0.md` M2-02 — 实装 `freeze → exportSnapshot → backup →
stage → removeSource → activate`；快照保留 id、来源、scope、anchor、curiosity／touch、
tombstone、未知字段；失败保持暂停并重试同一目标；不复活 forgotten；校验和与状态链
（prepared→…→complete）；测每步失败、重试、激活；不自行切换。

> 第二轮独立审查（同日更晚）：第一版是同一 handle 自环，不符合 fish 1.3.5
> `lib/memory-transaction.js` 的 source/target 两端编排，并有 5 个真实缺陷。以下 §0 是最终
> 口径；§1–§7 保留第一版正文，与 §0 冲突处以此为准。

## 0. 第二轮独立审查后的修订（最终口径，2026-12-27 晚）

### 0.1 真实双端协议与状态

- fish 1.3.5 实际顺序：journal prepared → pause → 只 `await source.freeze()` →
  `source.exportSnapshot()` → `source.backup` 与 `target.backup` → journal
  `{hash,count,backup,phase:'backed-up'}` → `target.stage`（校 hash/count）→
  `source.removeSource` → `target.activate` → commit → journal `phase:'complete'`。
  target 从不 freeze。
- 每端 journal 只按自己 owner 的 am_meta key；target 没有本地 journal 时凭
  `descriptor.transferStatus()` 的 owner-confirmed receipt（id 与 tx 匹配、from/to 含本
  providerId、phase 未完成）在 backup/stage 中 adopt：`role:'target'`，
  snapshotHash=fish 同式 `sha256(JSON.stringify(snapshot))`，contentHash=表内容摘要，
  count=entries.length。target 的 backup 无 backupDirectory 时把 verified copy 存
  am_meta 的 `transfer.backup.<ownerTag>:<tx>`（native→fish 时 fish 的 journal.backup
  取 source.backup 的返回路径，不依赖 target 返回的 file）。
- 双端下 source journal 停在 backed-up（stage 在 target），target journal 停在 staged
  （source.removeSource 在 source）：`removeSource` 允许 backed-up/staged，
  `activate` 允许 staged（仅 role target）/source-removed。
- fish 回执同 id 变 complete → source journal 懒结算为 complete（`readJournalSynced`
  在 status/getJournal/isFrozen/各方法入口触发，completedBy:'fish-receipt'）。
  fish 写下一 tx 新回执后 source journal 仍停在 source-removed：同样懒结算
  completedBy:'fish-receipt-next-transaction'，freeze() 无参改用新 receipt id。

### 0.2 角色/owner 权限（双向）

- receipt 授权加角色：freeze/exportSnapshot/removeSource 仅 `receipt.from===providerId`；
  stage/activate 仅 `receipt.to===providerId`；backup 两端都可；错端 → NOT_OWNER。
  即使带 sessionId/context 的 Session Gate 通过，只要存在同 tx 的 pending receipt，
  按同一角色规则拒绝（旧 self-loop 无 receipt 的 session 路径仍保留为 owner 本地管理）。
- journal/stage/carry 全部 owner 作用域：`transfer.current.<encodeURIComponent(ownerId)>`、
  `transfer.stage.<ownerTag>:<tx>`、`transfer.carry.<ownerTag>`；`transfer.current` 只作
  最后写入兼容镜像。readJournal 只认自身 ownerId；isFrozen/status/rollback 不再读到
  别的 owner journal。第二个 owner handle 不再被 A 冻结连坐、不能 rollback A。
- gate：provider 在 registerConsumer 把该 handle 的 gate.authorize 统一包一层
  （`transferService.isFrozen()` → `{allowed:false,reason:'transfer-frozen'}`），所以
  settings/control/cleanup/touch/maintenance/consolidate 等所有直接 gate.authorize
  入口都被拦；transferService 创建时用 rawGateAuthorize，自身六步继续可用。

### 0.3 其余 bug-hunt round2 修复

- BH-M2R2-01（HIGH）：target backup/stage 无 journal 时不再 STALE；adopt target receipt；
  native 的 generic entries-only dsh.memory-snapshot 被 target 接纳（见 0.4）。
- BH-M2R2-02（MED）：rolled-back 视为 terminal；`freeze()` 无参且现 receipt 为新 id 时
  开新 tx（不再抓旧 rolled-back id）。
- BH-M2R2-03（MED）：见 0.2 的 gate 统一包装（settings.deleteRecord 冻结期 deny）。
- BH-M2R2-04（MED）：见 0.2 的 owner 作用域（跨 owner 的 status=空、rollback 失败）。
- BH-M2R2-05（LOW）：source journal 的 snapshotHash===null（未 export）时 backup → STALE；
  不再允许跳过 export 用任意 snapshot。
- 未知列跨 schema：restoreCanonicalTables 遇到目标不存在的 snapshot 列会
  `ALTER TABLE <表> ADD COLUMN <列>`（无类型）再插值；generated 列（learned_at）不 ALTER
  也不 INSERT。于是双端 unknown future_note 列也往返并进入 digest。

### 0.4 native→fish entries-only 映射

- target 允许无 `extensions.fishMemory.tables` 的 generic dsh.memory-snapshot v1；
  validateSnapshot(snapshot,{allowGeneric:true}) 只在 target 接纳路径（role target）。
- entries[{id,entry:{content,title,...}}] → am_record 行：id 沿用；kind=episodic（若
  entry.kind 合法则用）；entry='curiosity'；gist=herWords=content（无 content 用 title）；
  domain 合法则用否则 world；scope=entry.context.channelId 合法则用否则 owner:desk；
  confidence=clamp(entry.confidence) 否则 DEFAULT_CONFIDENCE=0.3；importance=clamp(
  entry.importance??entry.strength) 否则 0.5；state=provisional；validFrom/createdAt 取
  entry.createdAt/occurredAt/updatedAt，无则固定 1970-01-01T00:00:00.000Z（保证 contentHash
  可重复）；lastTouchedAt=updatedAt??created；policy_version=POLICY_VERSION；
  am_meta 写 schema_version='1'、policy_version='v1.1'。未知 native 字段留在 snapshot
  extras carry（下一轮 export 保留，如 throughEventId）。
- 同 hash: transferSnapshotHash(nativeSnapshot) 与 fish journal hash 一致；count=
  snapshot.entries.length（stage 返回同值给 fish 校）。fish→native 是 source-only 流程，
  已用同一 receipt 走通（source journal 懒结算 complete，见 0.1）。

### 0.5 测试

- `test/transfer-service.test.mjs` 15 条：旧 6（自环/error/restart/owner 等仍保留作
  session 本地管理回归） + 6 条 fish 双端（fish→fish 双 handle 整链全表深等；
  native→fish 用无 backupDirectory 的 target 接纳与映射；fish→native source-only 与
  receipt 角色拒绝；下一 tx 新回执取代上一 tx 的 source-removed journal；target 旧
  complete journal 后二次迁入；source.backup 后 target.backup 失败时 exportSnapshot
  幂等重试） + 3 条 BH 回归（02/03/04）。
- `test/bug-hunt-m2-round2.test.mjs` 7 条全绿：4 条旧“观察旧 bug”断言已改成断言修复后
  行为（BH-01 target backup/stage ok 且 hash/count 对；BH-02 again.ok true；
  BH-03 del.ok false 后整链成功、源未变；BH-04 B recall 正常、journal null、
  rollback false、A 仍 prepared）；05 仍断言 backup.ok false（我们的修复使其成立），
  06/07 由各自 lane 修。
- 最终全量：`npm test` → 687 tests / 687 pass / 0 fail（exit 0，2026-12-27 晚）。

### 0.6 复验补丁（reviewer 二轮复验的两缺口）

- **二次迁入**：target 的旧 journal phase 为 complete/rolled-back 且新调用 txId 不是旧
  journal 的 transactionId 时，`backup`/`stage` 视旧 journal 为 terminal（不再以
  transactionId mismatch 判 STALE），重新按当前 receipt adopt new target journal。
- **export 重试**：source journal phase=backed-up（fish 只有在 source.backup 与
  target.backup 都成功后才把 fish journal 写 backed-up；target.backup 失败时 fish
  journal 仍 prepared，重试会重新 source.freeze → source.exportSnapshot）时，
  `exportSnapshot` 幂等返回 source.backup 文件里 hash 验过的同一 snapshot（不重新 build），
  接着 `source.backup` 走 replayed 幂等，后续 target.backup/stage/removeSource/activate 可继续。
- 新增双端回归：`M2-02 fish dual: a target endpoint with a complete journal admits the next migration`、
  `M2-02 fish dual: exportSnapshot is retryable after source.backup when target.backup failed`。

## 1. 结果

- 新增 `src/services/transfer-service.mjs`（`createTransferService`）。
- 新增 `test/transfer-service.test.mjs`：**初版 6 条；第二轮后 15 tests / 15 pass / 0 fail**（真 Repository 临时
  SQLite 文件 + 真 `createAssociativeMemoryProvider` / handle；`node --test ... test/transfer-service.test.mjs`）。
- 修改 `src/provider/associative-memory-provider.mjs`：每个 handle 创建一个 transferService，
  传 `ownerId=descriptor.ownerId`、`providerId=PROVIDER_ID`、`backupDirectory =
  opts.transferBackupDirectory ?? opts.backupDirectory`、`authorize=gate.authorize`、
  `transferStatus=descriptor.transferStatus`；代 handle 传给 createHandle。
- 修改 `src/provider/handle.mjs`：六个 transfer 方法从 stub 改为真调用；新增
  `handle.internal.transfer.{status, rollback, abort}`；成功 `removeSource` / `activate` /
  `rollback` 后同步 `indexer.catchUp()` 挂 `result.index`；`authorize()` 在 transfer journal
  未完成时附加 `transfer-frozen` 拒绝（冻结两端，见 §5）。
- 修改 `test/provider-handle.test.mjs`：把已过期的 “transfer six placeholder methods”
  contractTest 改为 “六方法已接、无 owner 确认时 NOT_OWNER”（同条数）。
- `test/isolation.test.mjs` 的 `tempSqliteTests` 白名单 **+1 行**（新测试用临时 SQLite/备份）。
- 第一版快照：`npm test` → **668 / 668 pass，exit 0**（2026-12-27 20:12：642 基线 + 本任务
  6 测试 + 并行 lane 20；此前所有测试保持绿）。

## 2. API

`createTransferService({ repository, ownerId, providerId?, backupDirectory?, now?, newId?,
policyVersion?, authorize?, transferStatus? })`

| 方法 | 签名（fish 位置参数） | 返回 |
|---|---|---|
| `freeze(input?)` | `input` 可为 `{sessionId,context,transactionId?,now?}` 或 string tx | `{ok, phase:'prepared', transactionId, frozen:true}` |
| `exportSnapshot(input?)` | 同上；fish 调用无参 | snapshot 对象（失败 `{ok:false,code,detail}`） |
| `backup(snapshot, transactionId, ctx?)` | ctx 可选（`{sessionId,context,now?}`） | `{ok, file, hash, count, phase:'backed-up'}` |
| `stage(snapshot, transactionId, ctx?)` | | `{ok, hash, count, phase:'staged'}`（fish 校 `hash===journal.hash && count`） |
| `removeSource(snapshot, transactionId, ctx?)` | | `{ok, phase:'source-removed', removed:{table:count}}` |
| `activate(transactionId, ctx?)` | | `{ok, phase:'complete', hash, count, restored}` |
| `rollback(transactionId, ctx?)` | 额外（非 fish 六法） | `{ok, phase:'rolled-back', restored}` |
| `status(ctx?)` / `getJournal()` / `isFrozen()` | 只读 | phase/journal/frozen 视图 |
| 常量 | `TRANSFER_PHASES`, `TRANSFER_STEPS`, `transferSnapshotHash(snapshot)` | |

Handle 层（fish 协议，位置参数）：

```js
handle.transfer.freeze()                         // 或传 {sessionId, context, transactionId, now}
handle.transfer.exportSnapshot()
handle.transfer.backup(snapshot, transactionId)   // 可选第三参 {sessionId, context}
handle.transfer.stage(snapshot, transactionId)
handle.transfer.removeSource(snapshot, transactionId)
handle.transfer.activate(transactionId)
handle.internal.transfer.status({sessionId, context})
handle.internal.transfer.rollback({...scope, transactionId})
```

- `handle.transfer` 的 **Object.keys 仍恰好是** 六个 fish 方法（contract 测试断言）。
  额外恢复/状态入口只在非枚举 `handle.internal.transfer`。
- Slot 授权：每一步都重新校验（无缓存）：
  1. **Session Gate**：调用方带 `sessionId` + `context` → provider 的 `authorize` 调
     `gate.authorize(sessionId, context)`（enabled/paused/绑定/ledger/shared 全查）；
     或 2. **owner 确认的 transfer 回执**：`descriptor.transferStatus()` 返回一个 pending
     的 journal，其 `id` 非空、`from` 或 `to` 等于本 providerId、phase ∈ 迁移链且不是
     `complete`。fish 的迁移期间会把 sessions 暂停清空（gate 会拒），此时由这张
     owner-confirmed 回执作权威；显式提供的 transactionId 与回执 id 不一致 → STALE。
  无任一 → `NOT_OWNER`（无 owner 调用、错 session、错频道、错 provider 回执、已完成回执）。
- **不自行切换**：服务从不调用 `descriptor.setEnabled` / `requestConnection` / commit；
  只实现 provider 的端点步骤。测试 spy 断言整条链 `setEnabled` / `requestConnection`
  调用数为 0、`enabled` 不变（实际切换由 fish 在 owner 确认后的 commit 决定）。
- `transferService` 在每个 handle 的 `registerConsumer` 中创建，共享同一 Repository；
  无 getRawConnection 等的小 fake repository 下构造失败时 `transferService=null`，
  handle.transfer 返回 UNAVAILABLE（既有小 fake provider 测试仍构造成功）。

## 3. 快照（dsh.memory-snapshot v1，全保真）

```js
{
  schema: 'dsh.memory-snapshot', version: 1, ownerId,
  entries: [{ id, entry: { ...hydrated memory record, provenance: {...} } }],
  assets: [],
  extensions: {
    fishMemory: {
      format: 'associative-memory-transfer.v1', providerId, ownerId, exportedAt,
      policyVersion, schemaVersion, tableNames,
      tables: { am_meta:[...], am_interest:[...], ..., am_tombstone:[...] },  // 全 16 张
      counts: { am_record:n, ... }
    }
  }
}
```

- **`extensions.fishMemory.tables` 是 `SELECT *` 的全量 canonical dump（16 张 am_* 表）**：
  - 保留 `id`、`fromQuestionId`/evidence 链接/`anchorSourceRef`（来源）、`scope`、anchor
    字段、`curiosityState`/`lastTouchedAt`/`touchCount`/`touchKinds`、`supersedes`/
    `supersededBy`、touch 行、contradiction、AssociationEdge、encounter、DNM、appraisal、
    inquiry/evidence、tombstone、audit、idempotency、am_meta（schema/policy/consolidate
    等、自定义 meta 也保留）。
  - **tombstone / forgotten**：`am_tombstone` 原样在 tables 和导出/还原；forgotten 的
    `gist=''`/`herWords=null` 的已抹正文原样，不把它变回 active/provisional。测试整链后
    `state='forgotten'`、tombstone 仍在，recall/read 仍看不到（不复活）。
  - **未知字段**：dump 用 `SELECT *`（含 `PRAGMA table_xinfo` 的非 generated 列），
    例如 `ALTER TABLE am_record ADD COLUMN future_note TEXT` 的未知列/值随快照往返
    （真测试）。snapshot 的未知顶层字段、未知 extensions 命名空间、未知 fishMemory 字段、
    entry 未知字段、非空 assets 经 `transfer.carry`（am_meta）跨 activate 保留，下一次
    export 原样再出现（真测试 `unknownTop` / `unknownVendor` / `futureSection` /
    `futureEntryField`）。
  - **provenance**：每个 entry 带 `entry.provenance = {recordId, fromQuestionId,
    evidenceIds, anchorKind, anchorSourceRef, ownerConfirmed, reviewAt, scope,
    policyVersion, state, createdAt, learnedAt}`；重解析不伪造未知字段（未知留在
    tables 的 `future_note`）。
- snapshot 顶层不存在正文外的多余；不含 `transfer.*` 控制 meta。
- ownerId 校验：`ownerId` 为 null 时不匹配限制，否则必须与 descriptor.ownerId 相同。
- **hash**：与 fish 一致 `sha256(JSON.stringify(snapshot))`；`transferSnapshotHash`
  导出该函数。另算 `contentHashOfTables`（不知顺序的内容摘要）用于 source 变更检测。
- `stage` 严格校验：schema、version=1、ownerId、entries 是数组、`extensions.fishMemory.tables`
  必须存在（否则 INVALID）。只接受带 fishMemory tables 的全保真 snapshot（native 的
  generic entries-only 快照未在此轮做映射，见 §7）。

## 4. 状态链、幂等、失败/重试

- journal 持久化在 `am_meta['transfer.current']`：
  `{transactionId, phase, phases:[...], ownerId, providerId, startedAt, updatedAt,
  snapshotHash, contentHash, count, backupFile, backupSha256, exportedAt, removedAt,
  activatedAt, completedAt}`。`transfer.stage.<tx>` 存 staged snapshot；
  `transfer.carry` 存未知字段 extras。
- 官方 phase 链：`prepared → backed-up → staged → source-removed → activated → complete`
  （`phases` 逐阶段追加，测试断言顺序全链）。`rolled-back` 只由显式 rollback 写入。
- **transactionId = opKey**（fish 的 journal id）。重复调用已完成的步骤且同快照 → 幂等
  回执 `replayed:true`，不再写；同一时刻另一 transactionId → STALE；同 tx 不同快照
  hash → STALE；没有 owner 授权 → NOT_OWNER（不占位不写）。transactionId 须
  `[A-Za-z0-9._:-]{1,80}` 且无 `..`（防路径穿越）。
- 每步前置条件（失败 → 返回 `{ok:false,code}`，phase 不变，可重试）：
  - `exportSnapshot` 只在 prepared；`backup` 校验 snapshotHash/contentHash；
  - `stage` 只能在 backed-up；require backup 文件读回 hash 相同；
  - `removeSource` 只能在 staged；重新 dump 当前 canonical 的 contentHash，若与冻结时
    不同 → STALE "source memory changed during transfer; source retained"（测试改动
    gist 后拒绝，恢复后可重试）；通过后单事务清空 canonical（保留 transfer.* meta）。
  - `activate` 只能在 source-removed；读取 staged snapshot、验 hash，单事务清空/还原
    16 张表（`PRAGMA defer_foreign_keys=ON` 允许循环 FK），再验恢复后 contentHash ===
    frozen hash；任何重验失败整个事务回滚（回 source-removed，可重试）。
- 失败测试（`test/transfer-service.test.mjs`）：
  - export before freeze → STALE；stage before backup → STALE；removeSource before
    staged → STALE；
  - 改过 entry 的 snapshot → backup STALE；version=2 / owner 不对 / 删 fishMemory
    extension / schema 错 → stage INVALID；phase 都保持；
  - 源在 staged 后被改 → removeSource STALE、源保留；改回 → 成功；activate 后重放同 tx
    → replayed 不重复写。
- **断点/重启**：journal/stage/backup 都在 am_meta + 文件；新 `createTransferService` 实例
  同一 Repository 读取到 `staged`，继续 `removeSource`/`rollback` 成功（测试）。
- **rollback**：prepared/backed-up/staged 时只置 `rolled-back`（源未清）；source-removed/
  activated/complete 时用 staged 或已验证 backup 文件（hash 必等）恢复 canonical 并置
  `rolled-back`；恢复后 canonical 与转移前全等。complete 后若再有写，可 rollback 到
  backup snapshot（测试）。staged+rollback 之后可新 tx 再整链。

## 5. 冻结（freeze）与索引

- 一旦 `freeze` 创建非终态 journal，handle 的通用 `authorize()`（被 recall/read/write/
  consolidate/control 等共用）返回 `{allowed:false, reason:'transfer-frozen'}` → 普通
  读写被拒（recall 返回 `ok:false, reason:'transfer-frozen'`, read null）。transfer 的
  六步不走该 gate（它们走 service 自己的 owner 授权），所以冻结期间仍可继续/回滚。
  `activate` 到 complete 或 rollback 到 rolled-back 后 `isFrozen()` false，正常读写恢复。
  测试在 freeze 后断言 recall 被 `transfer-frozen` 拒、read null，activate 后 recall 正常。
  （真实 fish 迁移时另由 fish 的 paused 状态使 gate 全拒；这是外层已知设计。）
- **索引**：成功且 `ok:true` 的 `removeSource` / `activate` / `rollback` 之后同步
  `indexer.catchUp()`（与 consolidate 同一 helper，挂在 `result.index`）。removeSource 后
  canonical 为空、FTS 也被 catch-up 清；activate 后重建可检索状态；`handle.recall` /
  `handle.read` 与 canonical 一致，forgotten 不入 recall/read。索引失败 `result.index.ok
  =false` 而不回滚已提交 canonical。

## 6. 第一版测试（6 条，`test/transfer-service.test.mjs`；第二轮增至 15 条见 §0.5）

1. **full six-step chain**：种入 provenance/evidence、scope、anchor、curiosity/touch、
   touch、contradiction、association、encounter、DNM、forgotten+tombstone、未知 SQLite
   列 `future_note` 后 freeze→export→backup→stage→removeSource→activate：逐表除 am_meta
   外深等、unknown 列保留、tombstone=1、forgotten 仍 forgotten、handle.read(forgotten)=null、
   recall 不含 forgotten、entries 带 provenance/anchor/touch 字段、phases 全链、
   `spies.setEnabled=0`、`requestConnection=0`。
2. **unknown snapshot fields**：在 export 上加 unknownTop / unknownVendor / fishMemory
   未知 section / entry 未知字段（并调整 journal hash 模拟外部/旧版快照）→
   backup/stage/removeSource/activate 成功 → 下一 tx 的 export 再看到这些字段（carry）。
3. **failure/retry**：见 §4 的 phase 保持/INVALID/STALE/改源拒绝/重试/重放。
4. **restart/resume + rollback**：新 service 实例接 persisted journal → removeSource →
   rollback 从 staged/backup 还原（整库深等）→ 新 tx 完整 chain → 额外写后 rollback 回
   backup；状态 rolled-back。
5. **owner boundary**：无 session/无 receipt → NOT_OWNER；错 session/频道 → NOT_OWNER；
   fish paused + owner-confirmed receipt → 无参六步全链成功；别的 provider receipt →
   NOT_OWNER；tx 与 receipt 不一致 → STALE；complete receipt 不再授权；dispose 后 →
   NOT_OWNER；`status({})` 在无 journal 时安全返回空。
6. **backup directory/owner**：owner mismatch → INVALID（phase 不变）；没有
   backupDirectory 的 service → backup UNAVAILABLE（phase 仍 prepared）；配置目录后
   同一 snapshot/同一 tx 可成功 retry backup。

复跑：

```
cd associative-memory
node --test --test-concurrency=1 --test-isolation=none test/transfer-service.test.mjs
node --test --test-concurrency=1 --test-isolation=none test/provider-handle.test.mjs
npm test
```

## 7. 未解／不在本次范围

> 注：以下为第一版遗留清单。第二轮 §0 已补上 fish 双端 source/target 编排、native→fish entries-only 映射、目标未知列 ALTER ADD；其余仍有效。

- **未用真实 fish host 跑 `memory-transaction.js` 的跨 provider 编排**：本轮以真 provider/
  handle + 注入的 `descriptor.transferStatus()` seam 走通本地六步（fish paused 时的
  owner-confirmed receipt 与 Session Gate 两条权限路径）；真实 fish 端到端仍属 M0 门槛。
- 单 provider 的全链 / 同库 roundtrip；没有做 **native ↔ associative-memory** 的快照字段映射
  （要求 source 的 `extensions.fishMemory.tables`；不带它的 generic
  dsh.memory-snapshot entries-only 会被 stage 以 INVALID 拒）。两个独立 provider 之间的
  source/target 分端编排未单测（fish 的 transferMemory 扮演该编排）。
- 未写逐步骤的 `am_audit` 行：快照保留既有 audit 行与 provenance，但 transfer 自身不新增
  审计事件（如需，后续可在 service 状态变更处补 hash/id-only 审计）。
- 未知列若目标 schema 不存在会被跳过（同 schema roundtrip 已测 `future_note`）；
  未知表同理（不创建新表）。`transfer.carry` 只保 snapshot 级未知字段/扩展/entry 字段/
  assets，不承诺跨 schema 导入未知列。
- backup 是 `backupDirectory/memory-transfer-<tx>.json`（可配置目录）的 JSON 文件，
  不做加密/压缩/轮转。未接 UI（owner 确认由 fish 设置页/回执给出）。
- 无跨进程并发/迁移中断假死测试（单连接同步 Repository）；sqlite-vec 未用；M0 gate
  仍未过，不是实机灰度完成。
