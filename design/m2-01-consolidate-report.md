# M2-01 consolidate gate＋回滚 报告（2026-12-27）

任务：`design/associative-memory-tasks-v1.0.md` M2-01 — **dry-run＋apply＋可回滚**：只去重、合并、
过期、supersede、落 `Contradiction.resolution`；保留每组原 herWords 与证据；不造新事实、
不升 confidence、不建／不加强 AssociationEdge、不 touch；中途失败整批回滚；可核对回滚上
一笔；测幂等、冲突、回滚、权限代际。

> **2026-12-27 晚更新**：M2-01 已接 provider／handle／index／recall（本地闭环）。第二轮
> 接线见 §0；§1–§8 保留隔离层记录，其中「未接 provider／索引」等已被 §0 取代。

## 0. 第二轮：provider／handle／索引接线（当前，2026-12-27 晚）

### 0.1 改动的文件

| 文件 | 改动 |
|---|---|
| `src/provider/associative-memory-provider.mjs` | `registerConsumer` 为每个 handle 创建 `consolidateService`（同一 Repository、now/newId/policyVersion、`ownerId=descriptor.ownerId`、`isEnabled=descriptor.isEnabled`）。注入 `generation` getter 与 `authorize`：generation 来自 gate 绑定的 `sharedGeneration`（no-reader fallback 为 `owner:desk:unshared`）；authorize 调 `gate.authorize(sessionId,{channelId})`。handle 还拿到同一个 generation helper 与 service。 |
| `src/provider/handle.mjs` | `handle.consolidate` 不再是 stub：Session Gate → global pause → service。支持 dryRun/apply/rollback；新增 `handle.internal.consolidate.{dryRun,dry_run,apply,rollback,getChangeSet,listChangeSets,getRevision,verifyChangeSet}`（全部 gate；read 视图去除 generation）。成功且非重放的 apply/rollback 之后同步 `indexer.catchUp()` 挂在 `result.index`；索引失败不改已提交 canonical。 |
| `src/services/consolidate-service.mjs` | 可选 design 字段 `recordIds`：显式 plan 的 allow-list（任何变更记录／加链的 keep 必须在内，否则 INVALID）；计入 apply payload。隔离层 24 测仍绿。 |
| `test/consolidate-provider-wiring.test.mjs` | 新增 **10 测**＋round1 回归 2 测（共 12），真 in-memory SQLite Repository＋真 `createAssociativeMemoryProvider`／handle／recall-service／indexer。 |

未改 repository / schema / migration / 其它 service。

### 0.2 handle 层 API（字段）

```js
const S = { sessionId, context: { channelId: 'owner:desk' } };
const dry = handle.consolidate({ ...S, dryRun: true, actions, now });   // → revision
const applied = handle.consolidate({ ...S, opKey, baseRevision: dry.revision, actions, now });
const rolled = handle.consolidate({ ...S, mode: 'rollback', changeSetId: applied.changeSetId,
                                    revision: applied.revision, opKey, now });
```

- `actions` 仍是 §2 的 plan actions（`merge` / `expire` / `supersede` /
  `resolveContradiction`）；也可用 `operations` / `ops`。`baseRevision` 为 dryRun 的
  `revision`，apply 必填（旧值 → STALE）；`now` 控制 expire due 与 updatedAt/audit。
- 模式：`mode: 'dryRun' | 'dry_run' | 'dry-run' | 'apply' | 'rollback'`；省略时
  `dryRun:true` → dryRun，带 `changeSetId`（或 `rollback:<id>` 字符串）→ rollback，否则
  apply。rollback 可写成 `rollback(changeSetId, options)` 的 handle 等价格式。
- design 字段：`opKey` 必填于 apply；`scope` 若给出必须是字面量 `owner:desk`（其它 →
  INVALID）；`recordIds` 若给出是 allow-list（不在窗口里的记录将 INVALID）；`now` 透传。
  `actions` 缺省 → INVALID（不做隐式自动生成 plan）。
- **身份以 Session Gate 为准**：handle 覆盖 caller 的 `ownerId/channelId/generation`；
  `sessionId` 走 gate.authorize；`isEnabled`、paused、disposed、global pause（NOT_OWNER,
  reason `global-paused`）均在 service 之前/之内重验。无 session / 未绑定 / 错频道 → NOT_OWNER。
- `handle.internal.consolidate.*` 与 handle.consolidate 同一实现路径，每次调用同样 gate；
  `getChangeSet/listChangeSets/getRevision/verifyChangeSet` 的返回**去掉 generation**
  （bearer 值不外露），无 owner 调用得到 `{ok:false, code:'NOT_OWNER'}`。

### 0.3 索引／recall 接线

- apply／rollback 成功后（`ok:true` 且 `replayed !== true`）：同步调
  `indexer.catchUp()`，结果放在返回的 `index` 字段；catchUp 失败只记 `result.index`
  与 lastError，**不回滚已提交 canonical**。replay 不重复 catchUp。
- 实测（真 provider）：merge 后 `record_index_fts` 只剩 keep（superseded 行被 catch-up
  删除），`handle.internal.index.search` 只返回 keep，`handle.recall` 只返回 keep，
  `handle.read(member) === null`；rollback 后 catch-up 把 provisional 行重新索引，
  recall/read 恢复。expire 的记录 rollback 后 state 恢复 provisional，但其 `expiresAt`
  仍在过去，recall 的既有 validity hard-filter 仍会隐藏它（rollback 恢复快照，不做续期）。
- 没有改 recall-service / indexer 代码：复用 M15-03 catchUp 与 recall 的 canonical 硬过滤。

### 0.4 权限代际（provider 实测）

- generation = gate 绑定的 `sharedGeneration`（`shared:<type>:<value>`）或 no-reader
  fallback `owner:desk:unshared`，由 handle 写入 service 请求（caller 不可伪造）。
- 注入 `sharedReader` 返回 generation `g1` → 绑定、apply 成功；reader 改 `g2` →
  gate.authorize 立即拒（旧绑定代际失效）→ handle.consolidate NOT_OWNER，无写。
  显式 `bindSession` 重新绑定得到 g2 授权后：旧 change set（g1）rollback → NOT_OWNER
  （changeSet.generation 不一致）；同 opKey 重放 → STALE（payload 的 generation 变了）；
  新代际的 dryRun/apply/rollback 正常。14 组共享代际/共享政策测试保持绿。

### 0.5 新增 10 测＋2 回归（`test/consolidate-provider-wiring.test.mjs`）

1. gated：no owner / unbound / 错频道 / disabled / paused / global pause / released / disposed
   （含 internal 读写入口）
2. dryRun 不写；apply merge → FTS catch-up、index search、recall、read 一致；confidence /
   AssociationEdge / touch 不动
3. handle rollback 恢复 canonical+FTS+read/recall；verifyChangeSet / getChangeSet /
   listChangeSets / getRevision；read 视图无 generation
4. 失败批（merge 后未到期 expire）整批回滚、revision 0、opKey 可重試
5. 同 opKey 同载荷 replay；异载荷 STALE；旧 baseRevision STALE；新 dryRun 可续做
6. handle rollback LIFO＋revision 校验，逐笔回滚
7. shared generation `g1→g2` 拒 apply/旧 rollback；rebind 后新的 grant 可做新工作；旧 opKey STALE
8. design 字段 scope / recordIds；缺 actions / 错 mode / 缺 opKey → INVALID；internal 读视图 gated
9. resolveContradiction via handle + 落 resolution；rollback 回 disputed/open
10. cleanup-forgotten/tombstoned 记录 handle rollback → STALE，不复活、不动 tombstone
11. BH-M2-03 回归：rollback 后旧 apply opKey 重放 → replayed:true / ok:false / STALE；无写；
    新 dryRun＋新 opKey 才可重新 apply
12. session 回归：change-set 读视图按调用 session＋owner 过滤（跨 session 不可读）

复核：`node --test ... test/consolidate-provider-wiring.test.mjs` → **12/12 pass**；
`npm test` → **642 / 642 pass, exit 0**（19:35 快照，bug-hunt round1 修复后；本轮 wiring
10 + 回归 2 在内；isolate 24 仍全绿）。

### 0.6 仍未解

- **未接自动维护调度**：`consolidate` 仍需调用方给显式 plan（或 handle 调用）；没有 lazy/
  daily sweep 自动生成 plan，也没有自动去重／冲突检测（近义阈值仍待定）。`maintenance-scheduler`
  不调用本 service。
- 真实 fish host / 真实 shared public API / transport / M0-06…08 仍未验；本轮的 shared
  generation 是注入 reader seam（与 M15-08 相同的测试缝）。
- 无 UI、无 transfer、无跨进程并发；sqlite-vec 未用（FTS5 + keyword）。
- `recordIds` 的语义：显式 plan 的 allow-list（不是自动生成 plan 的输入）。

### 0.7 bug-hunt round 1 修复（2026-12-27 晚）

- **BH-M2-03【低】rollback 后重放旧 apply opKey 仍 `ok:true/replayed:true`**：`apply` 在
  `executeOperation` 回放后读取 change set；`status !== 'applied'` →
  `{ok:false, code:'STALE', replayed:true, changeSetId, changeSet}`，不再把 rolled_back
  旧回执伪装成已应用。回归：apply → rollback → 原 opKey/原载荷重放 → replayed:true 但
  ok:false/STALE；canonical 仍 provisional、全库无写、revision 仍 '2'；新 dryRun＋新 opKey
  才可重新 apply。
- **reviewer：change-set 读视图未按 session 过滤**：handle 的 `getChangeSet` /
  `listChangeSets` / `verifyChangeSet` 现在按调用 session＋owner 过滤
  （`changeSet.sessionId === args.sessionId` 且 `ownerId === descriptor.ownerId`）。
  跨 session → get=null、list=[]、verify=`{ok:false,code:'NOT_OWNER'}`；own session 可读；
  各 session 只看到自己的 change set。新增回归测。
- 回归后：`test/consolidate-provider-wiring.test.mjs` **12/12**；
  `test/bug-hunt-m2-round1.test.mjs` 6/6；全量 `npm test` → **642 / 642 pass，exit 0**
  （19:35 快照）。

---

## 1. 结果

- 新增 `src/services/consolidate-service.mjs`（`createConsolidateService`）。
- 新增 `test/consolidate-service.test.mjs`：**24 tests / 24 pass / 0 fail**（真 Repository＋
  临时 SQLite 文件，`node --test --test-concurrency=1 --test-isolation=none
  test/consolidate-service.test.mjs`，exit 0）。
- 修改 `test/isolation.test.mjs` 的 `tempSqliteTests` 白名单 **+1 行**（本测试需要临时库）。
- 新增本报告。隔离层一轮**未改 provider / handle / associative-memory-provider / repository /
  schema / migration**（第二轮接线见 §0）。
- 全量：`npm test` → **642 / 642 pass，exit 0**（2026-12-27 晚 bug-hunt round1 修复后快照；
  isolate 24 仍全绿）。

### 验收对照

| 验收点 | 实现／证据 |
|---|---|
| dry-run 不写 | 同事务演算后强制 rollback；测试逐表 dump 全等、revision 仍 0 |
| apply＋去重／合并 | merge：keep 原文不动、member→superseded、evidence 并链、changeSet 记 herWords digest |
| 过期 | expire 只对 `expiresAt/validTo ≤ now` 的 active/provisional 生效；未到期 INVALID |
| supersede | old→superseded/supersededBy=new；new.supersedes=old；cycle/disputed/open 拒绝 |
| 落 Contradiction.resolution | 5 种 resolution 全测；needs_more 仍 open 后可再落 |
| 保留每组原 herWords 与证据 | 原行不动原文；证据 union 加链且原链接保留；逐条断言 |
| 不造新事实／不升 confidence | 无新 record；merge/expire/supersede 数值断言不变；resolution 按 B1 共享规则重算（见 §3.5） |
| 不建／不加强 AssociationEdge | 既有 edge 深相等；无新边 |
| 不 touch | 无 am_touch 行；touch 字段／curiosityState 不变 |
| 中途失败整批回滚 | 校验失败＋注入抛错两测：audit/changeSet/revision/idempotency 都不存在 |
| 可核对回滚上一笔 | rollback 顶层 LIFO＋revision＋行状态核对；verifyChangeSet 重验 |
| 幂等／冲突 | 同 opKey 同载荷回放；异载荷 STALE；旧 baseRevision STALE |
| 权限代际 | owner/session/channel/enabled/generation 全拒；代际轮换后旧/新代际回滚均拒；新代际重新授权可 apply |

## 2. API

`createConsolidateService({ repository, now?, newId?, policyVersion?, ownerId?, sessionId?,
channelId?, generation?, authorize?, isEnabled? })`

| 方法 | 说明 |
|---|---|
| `dryRun(plan)` | 在真实事务内走完整校验＋模拟改动，然后**强制 rollback** 返回 preview；数据库零残留（测试逐表比对）。返回 `{ok:true,dryRun:true,revision,planHash,actions,records,contradictionChanges,evidenceLinksAdded,groups,merged,mergedGroups,expired,superseded,contradictions,counts}`。 |
| `apply(plan)` | 单次 `repository.executeOperation` 事务；返回 `{ok:true,changeSetId,revision,baseRevision,replayed,changeSet,merged,mergedGroups,expired,superseded,contradictions,counts}`。同 opKey 同载荷回放旧回执（`replayed:true`，无重复 effect）；同 opKey 异载荷 → `STALE`。 |
| `rollback(changeSetId, {ownerId?,sessionId?,channelId?,generation,opKey?,revision?,now?})` | 只回滚**最新一笔仍 applied** 的 change set；校验 revision、当前行状态、owner/session/generation。成功返回 `{ok:true,changeSetId,revision,previousRevision,replayed,restored:{records,evidenceLinks,contradictions},changeSet}`。 |
| `getChangeSet(id)` / `listChangeSets()` / `getRevision()` / `verifyChangeSet(id)` | 只读核对：`verifyChangeSet` 按 applied→after / rolled_back→before 重验持有状态与 evidence link，返回 `{verified,mismatches}`。 |

`plan` 形状：

```js
{
  opKey, ownerId, sessionId, channelId, generation,  // apply 必须 opKey；其余为身份
  baseRevision,        // dryRun().revision；apply 必填（旧值 → STALE）
  now,                 // 可选 ISO 时间；缺省用服务 now（决定 expire 是否 due 与 updatedAt/audit at）
  actions: [
    { type: 'merge', keepId, memberIds: [...] },      // 别名 dedupe / survivorId
    { type: 'expire', recordId } | { type: 'expire', recordIds: [...] },
    { type: 'supersede', recordId, supersededBy },
    { type: 'resolveContradiction', contradictionId,
      resolution: 'superseded' | 'provisional' | 'retracted' | 'needs_more' | 'dismissed',
      winnerRecordId?, retractedRecordIds? },
  ]
}
```

- `context.channelId` 可替代顶层 `channelId`；`actions` 也可叫 `operations`/`ops`。
- `resolveContradiction` 只落**已存在**的 contradiction：语义沿用 M15-10 的
  `resolve`（`superseded` 的 winner 由 dispute 前审计恢复状态并写 `supersedes`；`retracted`
  只 retract 指定侧并恢复其余侧；`dismissed` 恢复两侧；`provisional` 两侧 provisional；
  `needs_more` 保持 open/resolution=needs_more，记录仍 disputed；之后仍可再落 resolution）。
  **不接受 followUp/followUpQuestionId**（→ INVALID）；不新建 question/record/evidence。
- 错误只回设计六类：`INVALID / STALE / NOT_OWNER / UNAVAILABLE`（无 BUDGET/NO_HER_WORDS 路径）。

## 3. 关键语义

### 3.1 merge（去重／合并）

- `keepId` 的 `gist`、`herWords`、`confidence` **一字节不改**，不重新计算 confidence。
- 被吸收行保留原行：只把 `state → superseded`、`supersededBy → keepId`、`updatedAt → now`；
  **原 herWords、原 gist、原证据链仍在原行**。
- 被吸收行的全部 evidence **加链**到 keep（`am_record_evidence` 只增新行；原链接不移除；
  已存在的相同 link 不重复）。keep 原有 `supersedes/supersededBy` 不动。
- 校验：全员 active/provisional、无 tombstone/forgotten、无 open contradiction；
  `entry/scope/sensitivity` 必须相同（否则 INVALID）。不跨 scope 合并。
- changeSet 的 `groups[].records[]` 记录每行 **herWords 的 sha256 摘要**（`herWordsDigest`）
  与原 evidence id 列表；**不存 herWords 原文**（防 deletion_residual 被 change-set 复制）。
- `merged` = 被吸收的 member id 列表；`mergedGroups` = `[{keepId, memberIds}]`。

### 3.2 expire

- 只接受 active/provisional 且 `expiresAt` 或 `validTo` **≤ plan.now** 的行（due 字段记录在
  audit note）；未到期 / 无期限 → INVALID；已不是 active/provisional → STALE。
- 只改 `state → expired`（+updatedAt）；confidence / 期限字段 / evidence / touch 字段不动；
  有 open contradiction 的行拒绝。不再单独跑第二套到期规则。

### 3.3 supersede

- 与 M15-10 standalone supersede 同门槛：old 允许 active/provisional/expired，new 必须
  active/provisional；disputed / open contradiction 拒绝；旧的 `supersededBy` 只能为新 id、
  新的 `supersedes` 只能为旧 id；沿两条链检查 cycle。
- old：`state=superseded, supersededBy=new`；new：`supersedes=old`（只在尚未指向 old 时写）。
  confidence 不变，`superseded` 返回 `[{from,to}]`（含 resolution=superseded 的 loser 对）。

### 3.4 不碰的东西

- 无 `beliefs` 表（测试断言 `sqlite_master` 无 belief）。
- merge / expire / supersede **不重算** `confidence`；`importance`、`storageStrength`、
  `retrievalStrength` 一律不动（`confidence` 的 resolution 例外见 §3.5）；
- 不改 `lastTouchedAt` / `touchCount` / `touchKinds` / `curiosityState`，不写 `am_touch`；
- 不写 `am_association_edge`（旧边 strength/coActivationCount/lastActivatedAt 原样）；
- 不新建 `am_record`、不改 `gist`/`herWords`，不造新事实；不改 `am_evidence` 行；
- `am_audit` 只追加 id/enum/hash；note 不含正文（测试搜 audit JSON 无 herWords）。

### 3.5 B1（review 后并入）：resolution 按当前证据重算 confidence／钳 active→provisional

- `resolveContradiction` 的 `dismissed` / `superseded`(winner) / `retracted`(其余侧) /
  `provisional` 分支，按 M15-10 同一个 B1 规则调用 `evaluateRecordEligibility(record,
  listEvidenceForRecord(record), { now })`（`evidence-lifecycle.mjs`）：
  - dispute 前是 active 只是**上限**：当前 linked evidence 不再 activeEligible → 钳为
    provisional（旧 opening audit 不得把 active 复活）；前置是 provisional 不会升。
  - `provisional` 分支把全部记录置 provisional，并把当前评估的 confidence 写入。
  - 当前证据合格时 winner 可回 active；confidence 按当前证据重算（可随之变化）。
- 因此「不升 confidence」的准确口径：**merge / expire / supersede 不做任何 confidence
  重算或提升**；只有 contradiction resolution 属 M15-10 状态机＋B1 共享重算路径。这不是
  consolidate 新造事实或凭合并/重复升分。
- `SNAPSHOT_FIELDS` 因此改为 `['state','confidence','supersedes','supersededBy']`：
  rollback 会把 resolution 重算过的 confidence 一并恢复（隔离测试断言逐字段还原）。

## 4. 幂等、revision、权限代际

- **opKey**：`repository.executeOperation`（`consolidate_apply` / `consolidate_rollback`）。
  payload 含有效身份（owner/session/channel/generation）+ baseRevision +（显式）now +
  规范化 actions。同 key 同载荷回放旧回执；同 key 异载荷 → `STALE`（`OPKEY_CONFLICT`）。
  失败时 placeholder 随事务回滚，同 key 修正后可重试（有测）。
- **baseRevision（乐观锁）**：`dryRun` 返回当前 `revision`；`apply` 必填；任何
  apply/rollback 使 revision +1，旧 baseRevision → `STALE`（无写）。`dryRun` 时若带
  baseRevision 且不等于当前 → STALE。
- **revision**：`am_meta['consolidate.revision']` 单调整数串，初始 `'0'`；apply / rollback
  成功各 +1；`getRevision()` 可读。`changeSet.revision` 是该笔 apply 后的值。
- **rollback revision**：可传 `revision`（调用者看到的当前值）；不等 → STALE。且只允许
  **LIFO 顶部**的 applied change set（旧一笔 → STALE；回滚完上一笔后，下一笔旧 change set
  才会成为顶部）。同 opKey 重放不重复 +1；省略 opKey 的第二次调用返回
  `alreadyRolledBack:true`（不写 revision/audit）。
- **权限代际**：每次入口都重新 `authenticate`（不缓存）：
  - `ownerId/sessionId` 必填（service 选项可 pin，pin 后不符 → NOT_OWNER）；
  - `channelId` 必须 `owner:desk`；`isEnabled()` 为假 → NOT_OWNER；
  - `generation` 必须是非空字符串或有限数字；
  - 可注入 `generation: () => token`（当前代际 getter）或 `authorize(request)` 回调
    （返回 true / `{allowed:true, generation?}`）；不符 → NOT_OWNER，且是**调用前**拒绝
    （不占 opKey、不写任何行）；
  - **rollback 必须与 apply 记录的 generation 相同**：代际轮换后旧代际 token 被 getter 拒，
    新代际也因 changeSet.generation 不一致被拒 → NOT_OWNER；用新代际重新 dryRun+apply 是
    新的一笔可正常回滚。
  - rollback 还会核对 changeSet.ownerId/sessionId（另一 session → NOT_OWNER，无写）。
   - **第二轮接线（§0）**：provider 的 generation 已取自本 handle Session Gate 绑定的
     `sharedGeneration`（no-reader fallback `owner:desk:unshared`），并通过同一 gate.authorize
     复验；provider 测试以注入 sharedReader 的 `g1→g2` 代际轮换验证。真实 fish 的
     shared/generation 公开读数仍是 M0-06/07 未验事项，这里用的是与 M15-08 相同的测试缝。

## 5. 回滚与原子性

- **整批事务**：apply 的 validate＋全部 mutation＋audit＋change-set 写入＋revision bump 都在
  同一个 `executeOperation` 事务内。测试：
  - 第二个 action 失败（未到期 expire）→ 第一个 merge 的全部改动、audit、change-set、
    revision、idempotency placeholder 都不存在（逐表 dump 与前一致），同 opKey 修正后可重试；
  - 注入 `repository.linkRecordEvidence` 抛错（mid-batch）→ 返回 `UNAVAILABLE`，状态全回滚、
    revision 0、无 placeholder，之后可重试。
- **可回滚**：change set 记录每行的 `{before,after}`（`state/confidence/supersedes/supersededBy`）+
  contradiction `{state,resolution}` 快照 + 新增 evidence link 列表。
  rollback 先全量核对（当前行状态必须等于 after、contradiction 等于 after、新增 link 仍在），
  任一不符 → `STALE` **不写半条**；全部符合才逐项恢复 before（`updatedAt=rollback now`），
  删除本次新增的 evidence link（原链接不动），恢复 contradiction，写 audit，
  changeSet → `rolled_back`（`rolledBackAt/rollbackOpKey/rollbackRevision`），revision +1。
- **cleanup tombstone**：rollback 前查 `getTombstone`，有 tombstone → STALE；从不改
  `am_tombstone`、不写回 gist/herWords、不复活 forgotten 状态（测试模拟 cleanup forget 后
  断言行/tombstone/正文/revision 全未变）。
- 状态被别的写者改过（如 expired 被 restore 成 provisional）→ rollback STALE 无写。
- **verifyChangeSet**：applied 时对 after、rolled_back 时对 before 重验 records/
  contradictions/evidence links，返回 `{verified,mismatches}`。
- 回滚后 restored 计数：`{records, evidenceLinks, contradictions}`。

## 6. Change-set 谱系（无新 migration）

存放在 `am_meta`（key/value）：

- `consolidate.revision` → 整数串；
- `consolidate.last_change_set_id`；
- `consolidate.change_set.<id>` → JSON：`{id, opKey, ownerId, sessionId, channelId,
  generation, planHash, createdAt, now, baseRevision, revision, status, actions,
  records:[{id,before,after}], contradictions:[{id,before,after}], evidenceLinksAdded,
  groups:[{keepId, memberIds, records:[{recordId,herWordsDigest,evidenceIds}],
  mergedEvidenceIds}], merged, mergedGroups, expired, superseded, contradictionsResolved,
  counts, rolledBackAt, rollbackOpKey, rollbackRevision}`。

只含 id、enum、状态快照和 sha256；**不含 herWords/gist/quote 正文**（因此 M2-03 的
deletion_residual 不受影响）。未新增表／未改迁移；schema.test 的 16 表／2 migration 断言不受
影响。若后续要升为 canonical 表，可在 M2 exit 前迁移，本层无此需求。

## 7. 测试证据（24 条）

`test/consolidate-service.test.mjs`（真 `Repository`＋`os.tmpdir()` 真 SQLite；全部固定时间）：

1. dryRun previews merge + expire and writes absolutely nothing（逐表 dump 全等，revision 0）
2. empty action list / unknown action type is INVALID
3. merge dedupes, preserves every herWords + evidence, keeps confidence and never touches/edges
4. merge refuses cross-scope/sensitivity, forgotten/tombstoned rows and leaves state untouched
5. expire only accepts due rows and preserves confidence/touch/evidence
6. supersede wires supersededBy + supersedes in one apply, unchanged confidence
7. resolveContradiction(superseded)… lands resolution
8. resolveContradiction(provisional)…
9. resolveContradiction(retracted)…
10. resolveContradiction(dismissed)… resolution=null
11. resolveContradiction(needs_more)…后续仍可再落 resolution
12. resolveContradiction refuses a contradiction whose records are not disputed
13. rollback restores exact pre-apply records/links/contradiction and bumps revision
14. rollback is LIFO, checks revision, then works down the stack
15. rollback refuses a cleanup-forgotten record, never touches tombstone/body
16. rollback refuses diverged state (STALE), untouched
17. rollback replay = same receipt；bare repeat = alreadyRolledBack no-op
18. same opKey + same plan replays; changed payload / old baseRevision STALE
19. mid-batch validation failure = full rollback incl. audit + opKey placeholder；可重试
20. injected mid-batch throw = UNAVAILABLE full rollback；可重试
21. permission checks: owner/session/owner:desk/enabled/generation
22. authorization generation rotation blocks stale apply/rollback；新代际 fresh grant 可用
23. rollback from another session = NOT_OWNER, no write
24. authorize callback verdict (allowed + generation) rechecked every call

复跑：

```
cd associative-memory
node --test --test-concurrency=1 --test-isolation=none test/consolidate-service.test.mjs
# 全量
npm test
```

## 8. 未解／不在本次范围

- **已接 provider/handle（§0）**：每 handle 一个 consolidateService，`handle.consolidate` 与
  `handle.internal.consolidate.*` 全部过 Session Gate；apply/rollback 后同步索引 catch-up。
- **未接维护调度**：没有 lazy 补算 / 每日 sweep / maintenance round 自动调用 consolidate；没有自动生成 plan 的
  重复检测或候选挑选（本层是显式 plan 的执行＋回滚 gate）。`maintenance-scheduler` 的并行
  builder 未接本服务。
- **索引**：已由 handle 在成功 apply/rollback 后同步 catch-up（§0.3）；provider 测试证明
  FTS 表 / index search / recall / read 一致。
- **真实 fish shared generation / host 未验**（M0-06/07、M0-08 未过）；本轮用 injected
  sharedReader seam 与 memory Repository。
- 无 UI、无 transfer、无真实 host e2e；未测跨进程并发（单连接同步 Repository）。
- 未实现自动去重相似度判定（design 的近义阈值仍待定）；merge 组由 plan 明确给出。
- dryRun 的实现方式是「真事务内演算后强制 rollback」，不是纯内存模拟；已用逐表比对证明零落盘。
- 合并会把被吸收行的 evidence 加链到 keep（原链接保留）；merge 本身不改 `confidence` 数值
  也不重算（B1 的 resolution 重算见 §3.5）。
