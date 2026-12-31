# FM-03 / FM-04 / FM-05 修复报告

**日期：** 2026-12-31  
**范围：** 内部审查清单 P1 的三项（新事件同步、自动投影宿主裁决、敏感草稿过期清扫）。未改 transfer-service / settings-service / cleanup-service 的实现，未改真实 profile、真实数据或 config，未做真实灰度。  
**测试：** `npm test` → **805 通过 / 0 失败 / 0 跳过**（原 799 + 新增 6 个回归用例）。  
**新增回归：** `test/fm-03-05-regression.test.mjs`（4 个），`test/associative-memory-plugin-bridge.test.mjs` 追加 2 个 FM-04 用例。

## FM-03：project()/ingest() 先持久化事件，再允许上游推进

### 根因

`handle.project()` / `handle.ingest()` 过 Session Gate 后返回 `{ok:true, stored:false}`。fish 1.3.5 的 `memory-provider.js:409-441` 在 `await project(event)` 之后**不看返回值**就写 `memory-sync.json` 的 `cursor.after`；ingest 则完全没有游标。结果是 provider 没有任何自己数据库里的数据，游标却表示已经同步，重放也不会再从同一事件重试。

### 修法（`src/services/event-ledger.mjs` 新增）

- **存储：** 每个事件在 `am_meta` 写一行 `event_ledger.v1:<eventId>`（JSON：`eventId/method/ownerId/sessionId/channelId/kind/occurredAt/title/text/refs/source/speakerId/payloadHash/recordId/createdAt`）。没有新增第 17 张 canonical 表：design v1.1 把物理表限定在 16 张；而且新 `am_*` 表会进 transfer 的 native→fish 表映射，必须改 transfer-service 才能对齐（试过，回归报 `restored content digest does not match`，故撤回；改走 am_meta 后 transfer 的完整 dump/clear/restore 与快照 digest 自然覆盖它）。
- **同事务先提交：** 一次 `repository.transaction()` 内先按 `getMeta(event_ledger.v1:<id>)` 判重，新事件插入一条 `am_record`，再写 ledger meta 与 `am_audit(action=event_projected|event_ingested)`；全部成功才 COMMIT。`handle.project()` 同步返回持久化结果，fish 的 `await` 之后才能写游标。
- **可重试：** 持久化异常从 `handle.project()` **抛出**（`MemoryRuleError` 带 `retry:true`），不让上游走到写游标那一步；`ingest()` 每条 message 各自事务，失败也抛出。fish 的 replay 是 `await project` 后才写游标，因此失败后重启从同一 eventId 重试。
- **幂等：** 已有同 eventId + 同 payload → `{ok:true, status:'replayed', replayed:true, recordId}`，不插记录、不改正文、不写 audit；同 eventId + 改 payload → `STALE` 抛出，绝不覆盖第一条。`status` 明确区分 `persisted` / `replayed` / `skipped`（缺 eventId 或空文本是确定的 skipped，`stored:false`）；成功/跳过带 `retry:false`，失败抛出的错误带 `retry:true`（`STALE` 为 `retry:false`）。
- **可召回/重建：** 接受的事件在同一事务生成一条 provisional episodic `curiosity` MemoryRecord（gist 与 herWords 均为事件正文，domain=world），走现有 recall/FTS 路径；ledger 里的正文/recordId 也能从 provider 自己的库重放。索引丢失时 `index.rebuildIndex` 可从 canonical 重建后再次召回（回归已验）。
- **老事件不冒充新事件：** 只在 fish 实际调用 `project()` / `ingest()` 时写 ledger；不读 `events.jsonl`、不扫描/回填旧记录。`memory-sync.json` 仍是 fish 的游标，provider 不替它推进。
- **ingest：** 以 `messages[].id` 为事件 ID；`batchId` 只作上下文。`accepted` 仍统计 role=user 的 message 数，另给 `storedCount/persistedCount/replayedCount/skippedCount/events[]`。无 id/空文本为显式 skipped。

### 验收证据（`test/fm-03-05-regression.test.mjs`）

1. 新事件 `evt_fm03_new_0001`：先把 `repo.insertRecord` 改成抛错（模拟事务中途失败）→ `handle.project()` reject，模拟上游的游标仍为 null，ledger/record/audit 都无；恢复并**重启**（关 repo/provider，重开同一文件 SQLite）→ 同一事件成功提交一次，游标才推进。
2. 再提交后模拟「已提交但游标没写成」——再次重启并重放同一 eventId：返回 `status:'replayed'`、`recordId` 不变、记录数 1、`gist/herWords` 与 `updatedAt` 不变、audit 数不增；同 ID 改正文抛 `STALE`，原文不被改写。
3. 重启后 `recall(query)` 命中该 record；`internal.maintenance.rebuildIndex` 后再次 recall 仍命中（从自有库重建/召回）。
4. `ingest`：同 message id 二次调用 `replayedCount:1/persistedCount:0`，record 不重复；缺 id 与空文本是显式 skipped；召回命中 ingest 正文。

## FM-04：自动投影前复用宿主预取开关与当轮受众裁决

### 根因

`src/plugin/host-bridge.mjs` 的 `agent/pre-step` 在调用 `descriptor.beforeMemoryStep` 后直接 `handle.internal.projectForStep(...)` 注入，没有读 fish 的 `memory.prefetch`，也没有拿 `audienceVerdict(...).ownerOnly`。provider gate 的 owner:desk 只证明频道，不是当轮受众。

### 修法

- `installHostBridge(ctx, provider, options)` 新增 `options.hostPolicy`（也接受顶层 `prefetchEnabled` / `audienceVerdict`），每轮在**调用 projectForStep 之前**调用：
  - `prefetchEnabled`: boolean 或 `(payload,{sessionId}) => boolean|Promise<boolean>`；必须 `=== true`（宿主应传入其有效开关，如 fish `config.memory.prefetch !== false`）。
  - `audienceVerdict`: `(payload,{sessionId,tool:'her_recall'}) => {ownerOnly:boolean, room?}`（可 Promise）；必须 `ownerOnly === true`。
  - 拿不到 policy、抛错、返回非对象、`ownerOnly !== true`、prefetch 不是 true → **跳过自动注入**（fail closed），`decision` 原样返回；`descriptor.beforeMemoryStep` 仍照常运行（绑定/ingest 不断）。
- `__debug().stats` 增加 `injectionBlocked / prefetchBlocked / audienceBlocked / audienceUnavailable / hostPolicyMissing / lastBlockedReason`，拒绝原因可观测。
- 打包入口 `harness/dsh-plugin-associative-memory/index.mjs` 允许经插件 config 传 `hostPolicy` 或 `prefetchEnabled`+`audienceVerdict`；未传时按 fail closed 处理，不再无条件自动注入。

### 验收证据（`test/associative-memory-plugin-bridge.test.mjs` 新增 2 测 + 原测试补 policy）

| 情况 | 结果 |
|---|---|
| 纯主人（prefetch=true、verdict `{ownerOnly:true}`） | 注入 1 条 `plugin:dsh-fish-associative-memory` 投影；verdict 收到 `{sessionId, tool:'her_recall'}` |
| 预取关闭（boolean false） | 不注入；`beforeMemoryStep` 仍被调用；`stats.prefetchBlocked` 计数 |
| 共享/来宾（`{ownerOnly:false, room}`） | 不注入；`stats.audienceBlocked` |
| 裁决不可用（抛错 / 返回 null） | 不注入；`audienceUnavailable` / `audienceBlocked` 计数 |
| 没有 hostPolicy | 不注入；`hostPolicyMissing` 计数，`beforeMemoryStep` 仍运行 |

## FM-05：敏感卡 TTL 过期草稿的启动清扫与低频维护

### 根因

敏感卡到期只在 `getCard/listCards/sweepExpired`（设置/读卡路径）里处理；provider 的常规维护只跑 decay / encounter / contradiction，从不调用敏感卡清扫，长期不开设置页就在盘上留全文。

### 修法

- `handle.mjs` 取 `writeService.sensitiveCards`（或注入 `sensitiveCardService`），新增同 Gate 的 `runSensitiveCardSweep(input)`：要求 owner:desk Session Gate + 未全局暂停，调用既有 `sensitiveCards.sweepExpired()`（TTL 语义 `expiresAt <= now` 未改），返回 `{ok, expired[], scanned}`。
- `runMaintenanceBatch()` 增加第 4 个子项 `sensitiveCards`：任何 lazy / low-peak / force 维护轮都清扫，结果进入 `out.sensitiveCards`，失败标签与 `out.opKeys[].sensitiveCards` 同步扩展；`handle.internal.maintenance.runSensitiveCardSweep / sweepSensitiveCards` 与 provider `runSensitiveCardMaintenance(input)` 可显式观察。
- **启动恢复：** `createAssociativeMemoryProvider()` 构造时（插件启动打开 DB 后）立即调用同一 `sensitiveCards.sweepExpired()`，结果存 `provider.__debug().startupSensitiveCardSweep`；不依赖设置页/读卡。
- 过期仍沿用原 `expireCard`：写 `am_audit(action=sensitive_card_expired)`，并清空 `writeRequest/preview/reason/categories`。

### 验收证据（文件 SQLite，`test/fm-03-05-regression.test.mjs`）

1. T0 暂存敏感卡（pending，`expiresAt = T0+24h`，meta 中含 `writeRequest`/正文）→ 关 repo/provider → 时钟到 **到期前 1ms** 重开：仍 pending、草稿在（边界未改）。
2. 时钟到 **expiresAt** 重开：**未开设置页、未调用 control/getCard**，provider 构造时的启动清扫已把卡转 `expired` 并清 `writeRequest/preview/reason/categories`；`am_meta` 不再含正文；`am_audit` 有 1 条 `sensitive_card_expired`；`__debug().startupSensitiveCardSweep.expired` 含卡 id。
3. 不重启场景：过期后一次普通 owner:desk `recall` 触发既有 lazy 维护，`handle.__debug().maintenance.lastAuto.sensitiveCards.expired` 含卡 id、草稿已清、audit 1 条；再调 `provider.runSensitiveCardMaintenance` 返回 `ok:true, expired:[], scanned:1`。

## 修改文件

- `src/services/event-ledger.mjs`（新增：事件台账 + 幂等写入）
- `src/provider/handle.mjs`（project/ingest 实写；sensitive-card sweep + maintenance 子项 + handle internal 入口）
- `src/provider/associative-memory-provider.mjs`（eventLedger 服务注入；启动清扫；provider maintenance 结果/入口/debug）
- `src/plugin/host-bridge.mjs`（hostPolicy 每轮预取+受众裁决，fail-closed，stats）
- `harness/dsh-plugin-associative-memory/index.mjs`（hostPolicy 可由插件 config 传入）
- `test/fm-03-05-regression.test.mjs`（新增 4 个回归）
- `test/associative-memory-plugin-bridge.test.mjs`（既有 world 补 hostPolicy；新增 2 个 FM-04 回归）
- `test/m15-gaps-provider-wiring.test.mjs`（组合 round 的 opKeys 期望补 `sensitiveCards`）
- `test/isolation.test.mjs`（把新文件库回归加入既有临时 SQLite 允许列表）
- `design/fm-03-05-fix-report.md`（本报告）

## 遗留 / 边界

1. **（第一轮状态，已被第二轮取代）FM-04 的 hostPolicy 当时只是宿主接缝。** 第二轮已用 `src/plugin/fish-host-policy.mjs` 接上真实 fish `config.memory.prefetch` 与 fish 自己的 `audienceVerdict`；详见下文 FM-04 小节（第三轮又修正了显式 prefetch=false 的优先级）。
2. **一个已接受事件会写一条 provisional 的 episodic `curiosity` record**（confidence 0.3 默认），以便不另造召回接口即可从自有库召回。尚未实现独立「证据候选」表（design 的 Evidence Ledger 入口），所以大流量事件会增加 am_record 行数；这是本次为满足「可召回」的取舍，后续要单列需迁回证据候选模型。
3. **无新 timer。** 启动时立即清扫；进程长期存活且从无任何 owner:desk recall/write 的情况下，要等下一次 lazy/low-peak 维护轮（默认 lazy 1h 水印；low-peak UTC 02–05 的日扫）才清扫。也就是说「约定时限」= 重启即扫 / 下一次维护轮；完全空闲且不重启的进程没有墙钟保证（沿用架构「不新增 timer」）。第二轮曾加 30min timer，第三轮复验已按设计约定撤回。
4. 新事件测试复刻的是 fish 的调用顺序（await project 之后才写游标），没有启动真实 fish 1.3.5 的 events.jsonl replay 会话，也没有改真实 `memory-sync.json`/profile/config；FM-03 的「老事件不迁移」是代码保证 + 台账 key 只出现新事件 id 的断言，不是真实数据回放实验。

---

## 第二轮复审修复（2026-12-31，`design/bug-hunt-fm-fixes.md` BH1–BH3、FM-04/05 PARTIAL）

`test/bug-hunt-fm-fixes.test.mjs` 的 5 条独立 repro 现全部通过（BH4/FM-11 的 dirty-queue 对账由并发 FM-09-11 修复接收）；`npm test` → **828 通过 / 0 失败 / 0 跳过**。

### BH1：gate 拒绝也一律 throw

- `handle.project()` / `handle.ingest()` 在 `authorize()` 拒绝时不再 `return deniedWrite(verdict)`，改为 `ledgerGateDenied()` 抛 `MemoryRuleError('NOT_OWNER', '<method> denied: <reason>')`，带 `reason` 和 `retry:true`。未绑定/已释放/共享拒绝/transfer-frozen/disposed 都是这个路径；fish replay 在 `await` 处 abort，不会写 `memory-sync.json` 游标。
- `isGlobalAutoPaused(repository)` 也在两个入口先检查，抛 `NOT_OWNER ... global-paused`（retry:true），不写 ledger/card/record。
- 只有缺 eventId / 空文本的**确定性 skipped** 仍返回 `{ok:true,status:'skipped'}`（`stored:false,retry:false`）；其余失败一律 throw。`provider-handle.test.mjs` 原来对 project/ingest 的 `{ok:false}` 断言已改为 `assert.throws`（code NOT_OWNER + retry:true）。
- 新增 hardening 回归：release 后 `project` reject，ledger 与 am_record 为 0；全局 pause 后 reject 且无写；resume 后再写才成功。

### BH2：敏感事件走敏感卡写门（不再直写可召回 record）

- `event-ledger.mjs` 在造 record 前 `classifySensitivity({herWords:text})`（纯规则分类）：
  - 非敏感：维持原路径（同事务 record + ledger + audit）。
  - 敏感：**不插 am_record**；调用既有 `sensitiveCards.stageSensitive(request, 'curiosity')` 生成 owner-only 的 pending 卡（`opKey=event-ledger:<method>:<eventId>`，`eventProjection:true`，带 `herWords/candidate/sensitivity`），ledger 行只留 `text:null, textHash, sensitivity, cardId, recordId:null, status:'pending_sensitive'`，再无私文副本；返回 `{ok:true,status:'pending_sensitive',pending:true,cardId,recordId:null}`。敏感事件不可立即 recall。
  - 敏感分支需要 card 服务但缺服务/阶段化失败 → 抛 retry:true，游标不推进。
- `write-service.mjs` 的 `commitStagedWrite()` 识别 `eventProjection:true` 走新 `commitStagedEvent()`：只有 owner 在敏感卡里 accept/doNotMention 才由 `newCuriosityRecord` 物化 record（保留 sensitivity），并写 audit `event_projection_accepted`、回填 ledger 的 recordId/status accepted；无 questionId 也不需要伪造 question。卡 pending/expired/deleted 不会生成 record。
- 新增回归：敏感句 project 后 `am_record` 为 0、recall 无 hit、ledger.text=null 且有 textHash/cardId；owner accept 后 record.sensitivity != none 且有 recordId、ledger 回填、rebuildIndex 后 recall 命中。

### BH3：forget 同事务清 event ledger 原文

- `event-ledger.mjs` 新增导出 `scrubEventLedgerTextForRecord(store, recordId)`：扫 `event_ledger.v1:*`，匹配 `recordId` 的 ledger 行把 `text/title/preview` 置空（旧行补 `textHash`），保留 eventId/payloadHash/textHash/recordId 等定位字段。
- `control-service.deleteInner()` 在正常遗忘路径与「已 forgotten 重试修复」路径都调用它，位置在 `measureDeletionResidual()` **之前**、同一 `runControlOperation` 事务内。forget 回执 `deletion_residual:0, complete_scan_zero`，am_meta 不再含原文；同 record 可能由 project 或 ingest 写入，两者都按 recordId 命中。
- 新增回归：接受敏感卡后 forget → `deletion_residual===0`、`listMeta()` 无 `SENSITIVE_TEXT`、ledger.text/title 为 null 但 textHash 保留。

### FM-04：接上真实 fish 宿主读数（不再是只能关闭的接缝）

- 新增 `src/plugin/fish-host-policy.mjs`：`createFishHostPolicy({root?,ctx?,...})` 只读 fish 自己的根目录（`cfg.fishRoot` 或 `DSH_FISH_HOME` 或 `~/.dsh-fish`）：
  - `prefetchEnabled()` 读 `config.json` → `config.memory.prefetch !== false`；config 缺失/unreadable → `false`。
  - `audienceVerdict(payload)` 动态加载已安装 fish 的 `lib/shared.js`（经既有 `findAssociativeMemoryContractPath` 定位，不复制逻辑），调用 fish 自己的 `audienceVerdict(ctx,payload,'her_recall',{config,events,root})`；events 读取按 mtime 缓存；模块/config 缺失、抛错、非对象 → `{ownerOnly:false}`。
- `harness/.../index.mjs`：插件 config 未显式给 `hostPolicy` 时**默认接上这个真实 fish host policy**（不再全关）。共享/来宾、hideOnlyInGroup 下 `ctx.bail('dsh-fish/audience')` 无有效回答、prefetch=false、config/shared.js 不可读 → 仍 fail closed；只有显式 prefetch=true 且 ownerOnly=true 才自动注入。
- 新增 `test/fm-04-fish-host-policy.test.mjs` 4 测：纯主人 ownerOnly=true + prefetch=false；显式 shared 与 bridge 自动 shared → false；hideOnlyInGroup 问 ctx.bail（无回答/抛错 false，有效 `{ownerOnly:true}` true）；缺 config/shared module → prefetch=false + ownerOnly=false。测试只用 temp fish root 的合成 config/events，不读真实数据。另对真实 config 做过只读探测（没改）：当前 `prefetch=true`、ownerOnly=true（当前 bridge 口/认领/dirs 全空且无 qq heard，故 fish 判非共享）。
- **复验修正（显式关闭优先）：** `host-bridge` 现在让顶层显式 `prefetchEnabled` / `audienceVerdict` 始终优先于默认 `hostPolicy` 的读数；plugin index 也始终透传 `cfg.prefetchEnabled`（即使同时接上默认 fish policy）。因此显式 `prefetch=false` 不会被 fish config 的 `prefetch=true` 覆盖；有 prefetch 但没有任何 audience verdict → `audience-unavailable` fail closed 不注入。`test/associative-memory-plugin-bridge.test.mjs` 增对应 1 测。

### FM-05：保持“无定时器”；写清“下次维护”边界 + 迁移冻结跳过

- **复验收回 timer：** 插件入口不再注册任何 `setInterval` / timer，回到设计“不新增 fish 定时器 / 无定时器”的约定。上一轮的 30min unref 定时实现与 `sensitiveCardSweepIntervalMs` 选项已删除。
- sweep 仍接在既有两条路径：provider 构造时（启动恢复）与 `runMaintenanceBatch` 的 gated low-frequency round（owner:desk recall/write 触发 lazy 1h 水印 / low-peak 日扫 / force）；`provider.sweepExpiredSensitiveCards()` 保留为**显式 host-callable safety entry**（只返回 counts/ids、不含正文；没有 timer 自动调用它），`__debug().lastSensitiveCardSweep` 可观察。
- **时限边界已写清：** 重启/重新构造 provider 时立即扫；否则**下一次 owner:desk 维护轮**扫。若进程长期空闲且不重启，则不承诺墙钟时限（无 timer，沿用设计约定）；宿主可显式调 entry，但不是自动保证。TTL 仍为 `expiresAt <= now` 的 24h，未改。
- **迁移冻结跳过：** 新增 `transferPhaseBlocksSweep(repository)`：读 `am_meta` 的 `transfer.current` / `transfer.current.*`，任一 journal phase 非 `complete`/`rolled-back`（prepared/backed-up/staged/source-removed/activated）→ 启动 sweep 与显式 `sweepExpiredSensitiveCards()` 返回 `{ok:true,skipped:true,reason:'transfer-frozen'}` 且不写 am_meta；handle 的 gated round 本来就被 `transferService.isFrozen()` 拒。冻结期不改卡/审计元数据，因此不会破坏迁移 snapshot 哈希。
- 新增回归：文件库写入 staged journal → 重启 provider 后 `startupSensitiveCardSweep.skipped===true`、card meta 字节未变；将 journal 改 terminal 后同一 provider entry 才清扫；无绑定会话时显式 entry 仍可清理（此前 idle 测试改名，不再提 timer）。

### 第二轮修改文件

- `src/services/event-ledger.mjs` — BH1/BH2/BH3 的敏感分类、敏感卡 staging 分支、text:null 的 pending ledger、replay 的 pending 处理、scrub 函数、retry 标记。
- `src/services/write-service.mjs` — `commitStagedWrite` 的 `eventProjection` 分支 + `commitStagedEvent`。
- `src/services/control-service.mjs` — forget 两路径调用 ledger scrub（同事务、residual 扫描前）。
- `src/provider/handle.mjs` — gate 拒绝/全局暂停 throw；敏感事件路径（经 event-ledger）。
- `src/provider/associative-memory-provider.mjs` — event ledger 传 sensitiveCards；`sweepExpiredSensitiveCards()` + debug。
- `src/plugin/fish-host-policy.mjs`（新增）— 真实 fish config/audienceVerdict 适配。
- `harness/dsh-plugin-associative-memory/index.mjs` — 默认接真实 host policy；显式 prefetch 透传；**无 timer**。
- `src/plugin/host-bridge.mjs` — 顶层显式 prefetch/audience verdict 优先于默认 hostPolicy。
- `test/fm-03-05-regression.test.mjs` — +hardening（BH1/BH2/BH3）、+显式 sweep、+迁移冻结跳过 2 个。
- `test/fm-04-fish-host-policy.test.mjs`（新增，4 测）
- `test/provider-handle.test.mjs` — 旧 `{ok:false}` 断言改为 throw 期望。
- `test/isolation.test.mjs` — 新 policy 测试加入临时 SQLite/文件允许清单。
- `design/fm-03-05-fix-report.md` — 本节。

**第三轮复验最终数：** `npm test` → **830 通过 / 0 失败 / 0 跳过**（上轮 828 + 本轮新增 2：FM-04 显式 prefetch=false/缺 verdict 1 测、FM-05 迁移冻结跳过 1 测）。
