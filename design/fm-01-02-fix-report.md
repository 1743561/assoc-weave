# FM-01 / FM-02 修复报告（2026-12-31）

范围：只处理内部审查清单的 P1 **FM-01**（迁移步骤失败仍被 fish 标 `complete`）与
**FM-02**（激活覆盖非空目标、删掉 `am_meta` 内迁移备份、回滚 UNAVAILABLE）。
未改 FM-06/07/08 的 settings / control / cleanup 文件，未改任何旧报告。

改动文件：

| 文件 | 改动 |
|---|---|
| `harness/dsh-plugin-associative-memory/index.mjs` | 默认包向 provider 传 `transferBackupDirectory`（默认 `dataDir/transfer-backups`，可由 `config.transferBackupDirectory` 覆盖） |
| `src/provider/handle.mjs` | fish 契约面 `handle.transfer.*` 在 `{ok:false}` 时抛 `AssociativeMemoryTransferError`（带 `code/detail/method/result`）；`handle.internal.transfer` 仍返回结构化失败 |
| `src/services/transfer-service.mjs` | 非空目标默认拒绝；显式确认时持久化目标原状态；激活保留 `transfer.*` 元数据；target 回滚恢复原目标 |
| `test/fm-01-02-transfer-safety.test.mjs` | 新增 7 条 FM-01/02 回归（默认打包入口 + 真实 fish 1.3.5 协调器） |
| `test/transfer-service.test.mjs`、`test/bug-hunt-m2-round2.test.mjs`、`test/provider-handle.test.mjs` | 按 `handle.transfer` 失败即 throw 的新契约调整既有断言；第二轮非空目标迁移传 `confirmOverwrite:true` |
| `test/isolation.test.mjs` | 将新回归测试加入可写 `os.tmpdir()` 的临时 SQLite 测试白名单 |

## FM-01 — 迁移步骤失败仍被上游标 `complete`

### 原问题

- 默认打包入口没有给 provider 传 `transferBackupDirectory` / `backupDirectory`；provider 的
  `backup()` 在 source 角色返回 `UNAVAILABLE: transfer backupDirectory is not configured`。
- `handle.transferCall()` 把失败作为 `{ok:false}` 返回值交给 fish；fish 1.3.5
  `memory-transaction.js` 只 `await` 各步骤，除 `stage` 外不检查 `ok === false`，
  因而仍调用 `commit()` 并写 `phase:'complete'`。

### 修法

1. **默认包可用且可验证的备份目录**：`harness/dsh-plugin-associative-memory/index.mjs` 计算
   `transferBackupDirectory = path.resolve(cfg.transferBackupDirectory || path.join(dataDir, 'transfer-backups'))`
   并传给 `createAssociativeMemoryProvider`；`backup()` 本来就会 `mkdirSync`、写临时文件、
   原子 rename、读回校验 hash/snapshot，回归测试还验证目录内生成了
   `memory-transfer-*.json`。显式配置路径也经过验证。
2. **fish 契约边界失败即 throw**：`src/provider/handle.mjs` 新增
   `contractTransferCall()`，对六个 fish 转账方法（`freeze/exportSnapshot/backup/stage/
   removeSource/activate`）的 `{ok:false}` 构造并抛出 `AssociativeMemoryTransferError`
   （`name`、`code`、`detail`、`method`、`result`）；`handle.internal.transfer.*`
   （status/rollback）保持原有结构化返回值，不改变 owner 私有面的语义。
   fish 协调器的 `try/catch` 因此保存 `journal.error`、跳过 `commit()` 且不写
   `complete`。`stage` 原有的 hash/count 校验保留。
3. **失败后事务可重试**：`backup` / `removeSource` / `activate` 失败均不推进本轮
   journal phase（服务内事务回滚；catch → `toFailure` → 契约边界 throw）。
   协调器 journal 保留在 failure 之前的 phase（prepared / staged / source-removed），
   之后用同一 transactionId 重试可继续完成。

### 证据 / 测试

`test/fm-01-02-transfer-safety.test.mjs` 用**默认打包入口**（临时目录按
`scripts/build-harness-pack.mjs` 的布局复制 `harness/dsh-plugin-associative-memory/index.mjs`
+ `src` + `migrations`，再动态 import）注册 provider；协调器直接 import 本机已安装的
`@ssamurias/dsh-fish@1.3.5` 的 `lib/memory-transaction.js`（测试顶部还断言包版本是
1.3.5）；native 端用真实 `lib/memory-portable.js` 的 `nativeMemoryTransfer`。

- `FM-01 default packaged entry: real fish 1.3.5 coordinator runs provider→native→provider and uses the default transfer backup directory`
  - `provider→native→provider` 两向都经真实 `transferMemory` 走完；两次
    `phase:'complete'`、`error:null`、`commit` 分别被调用一次；
  - 未显式配置时 `dataDir/transfer-backups` 内出现 `memory-transfer-*.json`；
  - 迁移后 native 的 `daily-memory.json` 与目标 provider SQLite 都有原记录。
- `FM-01 default packaged entry: transferBackupDirectory is configurable and the backup file is written there`
  - 显式 `config.transferBackupDirectory` 生效，`backup.file` 在该目录下，默认目录不被使用。
- `FM-01 backup failure: ...`：把默认备份目录位置放成普通文件使 `mkdirSync` 失败 →
  `UNAVAILABLE` throw；`commit` 0 次、协调器 journal 停在 `prepared` 且 `error` 有值、
  provider source journal 停在 `prepared`；删除障碍后同一事务重试 `complete`、`commit` 1 次。
- `FM-01 removeSource failure: ...`：在首次 `removeSource` 时篡改源记录 → `STALE` throw；
  `commit` 0 次、协调器 journal `staged`、source journal `backed-up`、源记录仍在；
  还原源记录后同一事务重试 `complete`、`commit` 1 次。
- `FM-01 activate failure: ...`：目标 SQLite 临时触发器在 restore 的 `am_record` 插入时
  `RAISE(ABORT)` → 激活事务回滚并 throw；`commit` 0 次、协调器 journal
  `source-removed`、目标 journal 仍 `staged`、目标表未被半恢复；移除触发器后同一事务重试
  `complete`、`commit` 1 次且目标有记录。

> 原有 787 项测试中依赖 `handle.transfer.*` 返回 `{ok:false}` 的断言已改为
> `assert.throws`（辅助 `transferFailure`），并保留原 `code` 断言；非空目标第二轮迁移
> 用例显式传 `confirmOverwrite:true`。其他安全断言未删减。

## FM-02 — 激活覆盖非空目标并删掉数据库内迁移备份

### 原问题

- 目标 `backup()` 只保存**传入快照**，没有保存目标原状态；激活
  `restoreFromSnapshot()` 调 `clearCanonicalTables(conn,{keepTransferMeta:false})`
  删除整个 `am_meta`（包括 `transfer.backup.*` 与目标 journal 依赖）后恢复传入表；
  target journal 被重写为 `complete`、stage 被删，但 `backupMetaKey`/`backupFile`
  指向的恢复材料已不在原处；`rollback()` 找不到 verified backup → `UNAVAILABLE`。
  即使找得到，原逻辑对 target 回滚恢复的也是传入快照，不是被覆盖的原目标。

### 修法

1. **默认拒绝覆盖非空目标**：`transfer-service.mjs` 的 `adoptTargetJournal()` 在采纳
   target journal（首次 `backup` 或 `stage` 采纳）时读取当前 canonical 表；`targetHasData`
   把非 `am_meta` 表的任何行、以及 `am_meta` 中除 `schema_version`/`policy_version`、
   `index_*`、`maintenance.*` 派生水位之外的键都算「有数据」。非空且没有显式确认时返回
   `STALE: target memory is not empty; refusing to overwrite it without explicit confirmation
   (pass confirmOverwrite: true)`，**在任何 target journal/am_meta 写入之前**返回。
   `backup`/`stage`/`activate` 都再调用 `targetOverwriteRefusal()` 防守。显式确认为
   `input.confirmOverwrite === true`（别名 `overwriteTarget:true`），并随 target journal
   持久化 `targetOverwriteConfirmed`。`confirmOverwrite` 只能由有权限的
   session/receipt 调用方传入；fish 1.3.5 协调器自身不传 → 上游非空目标默认安全拒绝。
2. **分别持久化目标原状态与传入快照**：确认覆盖时，`adoptTargetJournal()` 在删除/替换
   前用 `buildBaseSnapshot()` 生成目标原状态快照，存到独立 key
   `transfer.target-original.<ownerTag>:<txId>`（含
   `hash/contentHash/count/snapshot`），journal 记 `targetOriginalMetaKey/Hash/
   ContentHash/Count/targetWasEmpty`；传入快照仍按原路径保存——有外部目录时在文件里，
   无外部目录时在 `transfer.backup.<ownerTag>:<txId>`。两者互不覆盖。
3. **激活不再删恢复材料**：`restoreFromSnapshot()` 的 clear 改为
   `keepTransferMeta:true`（保留本端 `transfer.*` 控制行；传入快照的 `transfer.*` 行本来
   就在 `restoreCanonicalTables()` 里被跳过）。激活前还会验证
   `transfer.target-original.*` 存在、hash/contentHash 与 journal 一致，否则以
   `UNAVAILABLE ... activation blocked` 拒绝，避免产生不可回滚的覆盖。
4. **回滚恢复原目标**：`rollback()` 在 `journal.role === 'target'` 时读取
   `transfer.target-original.<ownerTag>:<txId>`（先校验 hash/contentHash），用
   `expectedContentHash` 恢复**目标原状态**，而不是再次恢复传入快照；`restoreFromSnapshot`
   现在接受显式 `expectedContentHash`。原状态和 journal 都在 `am_meta` 中，重启后
   （新建 Repository/provider/handle）仍可回滚，不再是 `UNAVAILABLE`。
5. 既有同仓库 source-role 的流程（同一 handle freeze→…→activate、源备份回滚）保持原语义，
   未削弱原有 hash、owner、auth、冻结、tombstone 等校验。

### 证据 / 测试

- `FM-02 non-empty target is refused by default through the real coordinator: no commit,
  no complete, target data untouched`
  - 目标有 1 条合成原记录、无 `transferBackupDirectory`；真实 `transferMemory`（provider→
    provider）在 target.backup 处 rejected（`code:STALE`、message 含 `target memory is
    not empty`）；`commit` 0 次、协调器 journal 仍 `prepared`、`error` 有值；target journal
    仍是 `null`（未采纳）、target 无 `transfer.target-original.*`、canonical 摘要前后相等、
    源记录仍在。
- `FM-02 explicit confirmation + no external backup directory: activation keeps
  target-original + incoming snapshots; after restart rollback restores the original target
  (not UNAVAILABLE)`
  - 非空 target、无外部备份目录；无确认 `backup` 先抛 `STALE` 且不改数据；
  - `backup(..., {confirmOverwrite:true})` → `stage` → 源 `removeSource` → `activate`
    成功，target 变为传入记录；
  - 激活后 `am_meta` 同时存在 1 个 `transfer.target-original.*` 与 1 个 `transfer.backup.*`；
  - 关闭 provider/repository 后对同一 SQLite 文件重新建立 Repository/provider/handle；
    `internal.transfer.status` 为 `complete`，`internal.transfer.rollback` 返回
    `ok:true, phase:'rolled-back'`（不是 UNAVAILABLE），canonical 摘要等于覆盖前原目标，
    原记录 id/gist（`rec_fm12_original` / `目标原有记忆 fm12`）回来，传入记录不再存在。
- 原有 `transfer-service.test.mjs`（含 fish dual、restart、rollback、unknown fields 等）
  以及 `bug-hunt-m2-round2.test.mjs` / `provider-handle.test.mjs` 相关断言均在此新语义下通过。

## 测试结果

- 原始基线：**787/787**。
- 本次新增：`test/fm-01-02-transfer-safety.test.mjs` **7 条**（全部通过）。
- 完整 `npm test`（当前工作区，含同期 FM-06/07/08 worker 的 5 条回归）：
  **799 tests / 799 pass / 0 fail / 0 skipped**（18s 左右）。
  即原始 787 + 本次 7 + 另一 worker 5 = 799。
- 单跑新回归：7/7；单跑 `transfer-service` / `bug-hunt-m2-round2` / `provider-handle` /
  `associative-memory-plugin-bridge` 均通过；`isolation` 6/6。

## 是否复现已修 / 遗留

- **FM-01 已修**：默认打包入口 source.backup 不再 `UNAVAILABLE`；把 backup、removeSource、
  activate 分别注入失败时，真实 fish 1.3.5 协调器均抛出并保留 phase，`commit` 0 次、
  无 `complete`，修复故障后同一 transactionId 重试完成。
- **FM-02 已修**：非空目标默认拒绝（未写 target journal / 未改数据）；显式确认后目标原状态
  与传入快照分别持久化，激活后（包括重启）rollback 返回 `ok:true` 并恢复原目标，不再
  UNAVAILABLE，原「覆盖 + 删除 am_meta 备份」复现路径关闭。
- 遗留 / 边界：
  - fish 1.3.5 的协调器接口没有「确认覆盖非空目标」参数，所以从真实 fish 设置流程向非空
    provider 迁移会安全失败（STALE）而不是自动继续；显式确认目前只存在于 provider
    的 `confirmOverwrite:true` 输入面，要由 fish 上游补确认通道才能从 UI 走通。
  - 本次证据均为临时目录 + 合成记录 + 本机已装 fish 1.3.5 包；未跑真实 DSH/fish profile
    或真实迁移，也未改真实数据。
  - 激活后保留的 `transfer.target-original.*` / `transfer.backup.*` 恢复材料在 rollback
    后未回收（延续原有备份保留行为），后续如需可按保留策略清理。
  - FM-09（插件入口不关闭自有 SQLite 连接）不在本次范围，未改；新回归测试在清理时捕获并
    关闭打包入口创建的 Repository，以免临时目录被锁。
