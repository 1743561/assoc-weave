# associative-memory 内部审查问题清单

**审查版本：** [`1743561/associative-memory` · `d9a28907eba4d227392f49f8a28001043c014ed5`][commit]  
**核查环境：** Windows、Node.js `v24.22.2`、npm 发布的 `@ssamurias/dsh-fish@1.3.5`。使用临时目录、合成记录及隔离数据库；未安装到真实 DSH profile，未读取真实记忆库，未改插件源码。

**结论：11 项问题，其中 P1 5 项、P2 6 项。** 最优先修迁移错误回执和目标端回滚，其次修新事件同步、自动注入的隐私判断和敏感草稿清理。标准测试重新跑过 **787 通过、0 失败、0 跳过**；下列专项核查覆盖的是标准测试没有验到的默认打包配置、失败回执、非空目标库及控制面行为。

- **已复现**：通过合成数据运行现有生产入口或实际使用的模块，观察到问题。
- **代码确认**：行为可从当前调用链推出，未在真实会话中触发或观察后果。
- **P1**：影响数据完整性、隐私控制或恢复，应在扩大试用前修复。**P2**：影响日常操作、验证可信度或长期稳定性。

## 问题索引

| 编号 | 级别 | 结论 | 问题 |
|---|---|---|---|
| FM-01 | P1 | 已复现 | 源端清理或目标激活失败，迁移仍可被标记完成 |
| FM-02 | P1 | 已复现 | 激活会覆盖已有目标数据，并删掉目标端的数据库内备份 |
| FM-03 | P1 | 代码确认 | 新事件未入库，fish 同步游标仍前移 |
| FM-04 | P1 | 代码确认 | 自动投影不遵守上游预取开关和当前受众判断 |
| FM-05 | P1 | 已复现 | 敏感草稿过期后仍保留全文，常规维护不清理 |
| FM-06 | P2 | 已复现 | 设置页只能操作最近 50 条记忆 |
| FM-07 | P2 | 代码确认 | 设置服务能统计敏感卡，页面却不能审阅或处理 |
| FM-08 | P2 | 已复现 | 重试“遗忘”可把未清理的残留显示为 `0` |
| FM-09 | P2 | 已复现 | 插件卸载后 SQLite 连接仍打开 |
| FM-10 | P2 | 已复现 | 反复注册、释放 consumer 时，已释放对象持续累积 |
| FM-11 | P2 | 已复现 | 索引已同步时，普通召回仍会扫描并比对整库 |

## P1：数据与隐私

### FM-01｜迁移步骤返回失败，上游仍可标记 `complete` — 已复现

- **证据：** [插件入口][plugin]未把备份目录传给 provider；[provider][provider-transfer]只读取 `transferBackupDirectory` / `backupDirectory`，因此默认打包版本作为源端时，[`backup()`][transfer-backup]会返回 `UNAVAILABLE`。插件的 [`transferCall()`][handle-transfer]把失败作为返回值交出去，而 fish 1.3.5 [迁移协调器][upstream-tx]只 `await` 源端备份、源清理、目标激活等步骤，没有统一校验 `ok === false`，其中 `stage` 单独核对了哈希及条数。
- **实测：** 打包后的真实插件作为源端，真实 fish 1.3.5 协调器配合合成目标。`source.backup` 返回 `UNAVAILABLE: transfer backupDirectory is not configured`；`source.removeSource` 返回 `STALE: removeSource is not valid at phase prepared`；最终协调器仍返回 `phase: "complete"`，源端仍有原来的 1 条记录。另单独给目标端注入普通激活写入失败，协调器仍调用 `commit()` 1 次、最终 `error: null`。
- **影响：** 后端状态显示已切换，数据可能仍留在旧端；目标激活失败时，也可能切到没有成功激活的目标。当前全绿的反向迁移用例[显式配置了备份目录][transfer-test]，不能代表默认打包入口。
- **修复及验收：** 用可验证的备份目录启动默认包；在插件的 fish 契约边界把步骤失败变成上游能识别的失败，或随上游一起修复回执校验。用默认产物跑双向迁移；分别让备份、删源、激活失败，断言不提交后端、不报完成，并保留可重试的事务状态。

### FM-02｜目标激活会覆盖原库，并删除数据库内迁移备份 — 已复现

- **证据：** [目标端备份][transfer-backup]保存的是**传入快照**，没有先保存目标原状态。没有备份目录时，备份写入 `am_meta`；[激活][transfer-restore]调用 `clearCanonicalTables(..., { keepTransferMeta: false })` 后才恢复传入数据，目标原记录和 `transfer.backup.*` 都被清掉。激活还删除暂存快照；[本地回滚][transfer-rollback]仍尝试从日志指向的备份位置读数据。
- **实测：** 目标初始有 1 条合成记录。`backup → stage → activate` 均成功，原目标记录消失，只剩 1 条传入记录；`transfer.backup.*` 从 1 条变 0 条。再调用 provider 本地回滚，返回 `UNAVAILABLE: verified backup snapshot is missing; rollback blocked`。
- **影响：** 非空目标库可被覆盖且无法用这条回滚链恢复。上游如果另有源端备份，可能恢复传入数据，但该备份不等于被覆盖的目标原库。
- **修复及验收：** 默认拒绝覆盖非空目标，或在确认覆盖前分别持久化「目标原库」与「传入快照」，将恢复材料与激活时重建的业务表隔离。用非空目标、无外部备份目录、激活后重启的组合验证确实能恢复原目标状态。

### FM-03｜新事件未入库，fish 同步游标仍前移 — 代码确认

- **证据：** [`handle.project()` / `handle.ingest()`][handle-ingest]通过权限检查后回 `ok: true, stored: false`；fish 1.3.5 的 [`memory-provider.js`][upstream-provider] `project/replay`（第 409–441 行）在 `await project(event)` 后不检查处理结果就写 `memory-sync.json`。
- **影响：** fish 原始事件仍在；但 provider 没有建立可从自身数据库恢复的数据，同一段事件也不会被常规增量重放再处理。读取已有迁移记录和接住迁移后的新记忆是两条不同链路。
- **修复及验收：** 区分「已持久化」「确定跳过」「应重试」；先提交有事件 ID 的幂等写入，再推进对应游标。补一条新事件 → 中途失败 → 重启 → 不丢、不重写 → 可召回的测试。

### FM-04｜自动投影未沿用宿主预取开关和受众裁决 — 代码确认

- **证据：** fish 1.3.5 的[原生注入][upstream-provider]在第 358–389 行检查 `memory.prefetch` 和 `audienceVerdict(...).ownerOnly`；仓内[自动投影桥][host-projection]不读取这两项，直接调用 provider。未配置 shared 读取器时，[provider 策略][shared-fallback]只证明会话频道是 `owner:desk`，并把 shared 状态保留为未知。
- **影响：** 插件开启后，不能保证 fish 的「关闭预取」继续约束自动注入，也不能把 `owner:desk` 当成当前回合/当前受众只包含主人的证明。未在真实会话中观察到泄露。
- **修复及验收：** 在输出投影前复用宿主的预取开关和当轮受众判定，取不到有效判定时跳过自动注入。分别验纯主人回合、关闭预取、共享/来宾、判定不可用四种情况。

### FM-05｜敏感草稿超过 24 小时仍留在 SQLite — 已复现

- **证据：** [敏感卡暂存][card-store]把完整 `writeRequest` 和预览写入 `am_meta`，默认 TTL 为 24 小时。卡服务的[读卡、列卡和清扫][card-sweep]会处理超时；provider 的[常规维护批次][maintenance]只调用衰减、Encounter、矛盾处理，未调用敏感卡清扫。
- **实测：** `2026-12-30 12:00 UTC` 暂存合成卡，到期 `2026-12-31 12:00 UTC`。把时钟移至 `2027-01-03 12:00 UTC`，强制运行维护，结果为成功，但原始库中卡仍是 `pending`，`writeRequest` 仍在；打开设置视图后才转 `expired` 并清掉草稿。
- **影响：** 24 小时是卡的逻辑有效期，不是草稿在盘上的保留上限。长期不打开设置页、不读取这张卡时，正文会继续保留。
- **修复及验收：** 在已存在的启动恢复或低频维护路径接上可观测的过期清扫，不让清理依赖打开设置页。用文件库测：关闭并过期后重启，即使没有打开设置页，也应在约定时限内清掉草稿。

## P2：控制面、验证与运行稳定性

### FM-06｜设置页只能操作最近 50 条记忆 — 已复现

- **证据：** [控制服务][control-page]支持查询、分页；[视图模型][settings-view]默认取 50 条，独立页和 DSH 桥的 `/api/view` 都只传固定 owner 请求，不转发分页/查询参数。[前端][settings-memory-ui]只给返回的记录画按钮，没有记忆分页或搜索控件。
- **实测：** 写入 51 条合成记录，HTTP 结果 `total=51、count=50`，找不到最旧一条；追加 `offset`、`recordLimit`、`query` 结果仍一样；直接调用同一 `settings.list` 能取到第 51 条。
- **修复及验收：** 在 owner gate 后接入有限分页和查询，前端提供定位入口。验 51 条以上能从 UI 找到旧记录，完成暂停、恢复、查看来源或删除，并验证翻页稳定。

### FM-07｜敏感卡四个处理动作没有接到设置界面 — 代码确认

- **证据：** [服务层][settings-cards]提供了 `listSensitiveCards/resolveSensitiveCard`，但 [视图模型][settings-view]只暴露 `pendingSensitiveCards` 计数；[独立设置页 action][standalone-actions]和 [DSH 设置桥 action][dsh-actions]均未接列卡及解决卡，公共页面也没有敏感卡队列。安全锚点告知的「确认/撤销」是另一套功能。
- **影响：** 底层四分支有测试，但从仓内提供的设置界面无法检视待确认草稿或选择「接受 / 别提 / 别记 / 删除」。
- **修复及验收：** 在现有 owner 路由下接入队列和四个动作，校验暂停、撤权、过期及重复确认；用最终打包入口验证页面操作确实改变卡状态。

### FM-08｜重复“遗忘”把仍存在的残留报成 `0` — 已复现

- **证据：** [`deleteInner()`][control-forget]第一次保留清除前的正文作为查找依据；使用新操作键再次删除已遗忘记录时，`gist/herWords` 已空。此时 [`measureDeletionResidual()`][residual-scan]会跳过回执、审计和 `am_meta` 的正文扫描，但仍返回数值。
- **实测：** 在隔离库预置一份合成正文残留。首次删除返回 `ok: true, deletion_residual: 1`；新操作键重试返回 `ok: true, deletion_residual: 0`；向诊断显式提供相同合成文本复查，仍返回 `residual: 1`，残留仍在 `am_meta`。
- **修复及验收：** 区分「完整扫描为零」「缺少依据，只做了结构检查」；保留可用于定位的非正文标识或残留处置状态。用首次删除、同键重放、新键复查、进程重启四条路径验收，不能把未扫描显示成已清干净。

### FM-09｜插件关闭时没有释放它自己打开的 SQLite — 已复现

- **证据：** [插件入口][plugin]自行创建 `Repository` 后传给 provider，卸载只调用 `bridge.close()` 和 `provider.close()`。[provider][provider-close]只关闭它自行创建的仓储，正确地将外部仓储留给调用者；插件入口没有履行这部分职责。
- **实测：** 运行打包版 `apply()` 并执行 Cordis 清理回调后，诊断为 `closed: true, ownsRepository: false, repositoryOpen: true`。
- **影响：** 热重载不能确定释放旧连接，可能积累 SQLite 资源，也可能妨碍备份或 Windows 上的文件维护。未测具体句柄数量。
- **修复及验收：** 由入口在注销、排空待处理索引任务后关闭自己打开的仓储，或统一由 provider 持有数据库。验证启动失败、正常卸载、重复卸载以及连续热重载，连接都能关闭。

### FM-10｜同一 provider 保留所有已释放 handle 和 recall bridge — 已复现

- **证据：** [注册流程][provider-handles]将对象加入 `handles` 与 `recallBridges`；`handle.dispose()` [会清会话状态][handle-dispose]，但没有把对象从 provider 的集合中移除。
- **实测：** 保留 1 个活跃 handle，另外注册并释放 30 次。最终 `handles=31、disposedHandles=30、recallBridges=31`。这是对象保留计数，未把它换算为内存字节数。
- **修复及验收：** dispose 时移除对应注册对象，仅保留必要的历史计数。循环注册/注销后，活跃集合应回到基线，仍可查看累计次数。

### FM-11｜召回热路径在索引已同步时仍扫描整库 — 已复现

- **证据：** [`recall-service`][recall-status]为了照顾刚提交但还没更新索引的记录，在命中后调用 `indexer.getStatus()`；该接口每次调用 [`analyzeIndex()`][index-analyze]全量读取主表正文、生成分词并读取全文索引比对。另外，打包插件默认开启 telemetry，[投影前后][projection-metrics]各做一次全记录 touch 字段快照，读取层实际使用 `SELECT *`。
- **实测：** 内存库、合成短文本、索引已同步 `pending=0`、单一命中、每组预热后取 5 次中位数。1,000 条时，FTS 查询约 `0.2 ms`、`getStatus()` 约 `11.2 ms`、完整召回约 `12.2 ms`；5,000 条时分别约 `0.1 / 58.8 / 58.1 ms`。这些是本机对照值，不是生产压测；不含投影遥测开销。
- **修复及验收：** 用事务内脏记录队列或廉价水位读取判断待索引状态，异常时才做全量校验；投影遥测改为抽样或只读取必要字段。性能验收同时保留「提交后立即召回」与「删掉的记录不再命中」的正确性测试。

## 已知边界与未验项

- **删除覆盖范围：** `forget` 同事务清主记录正文和 FTS；[清理设计][cleanup-boundary]保留证据引文、问题、自评、touch 来源文本，并依赖后续备份轮转。fish 原始事件、宿主会话日志和此前导出的副本不在 provider 的删除事务内。页面应公开这个范围，与 FM-08 的「残留误报为零」分别修。
- **联网与用户体验：** 当前打包入口不注入联网 transport；[查询服务][inquiry-transport]要求同步 transport，且在 SQLite 事务中调用它。若后续接真实网络，需单独设计扣预算、超时与失败后的对账，不应把现有夹具测试当作真联网验收。`self_recall` 仍是自报，不能替代真人盲评。
- **已核对的现有防线：** 正常读写有 Session Gate，仓储幂等操作有 `BEGIN IMMEDIATE` 和安全回执投影，整理回滚遇到 tombstone 会拒绝恢复已遗忘记录。此次标准测试与专项测试均在隔离环境完成。真实 DSH 的设置页点击、共享受众切换、真实迁移中断和跨平台运行，仍需以最终产物另验。

**建议修复顺序：** `FM-01/02` 保住迁移和恢复 → `FM-03/04/05` 避免同步漏记和隐私控制落空 → `FM-06/07/08` 补齐用户能操作、结果可验证的控制面 → `FM-09/10/11` 处理长期运行。

[commit]: https://github.com/1743561/associative-memory/commit/d9a28907eba4d227392f49f8a28001043c014ed5
[plugin]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/harness/dsh-plugin-associative-memory/index.mjs#L25-L54
[provider-transfer]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/provider/associative-memory-provider.mjs#L647-L669
[provider-close]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/provider/associative-memory-provider.mjs#L695-L746
[provider-handles]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/provider/associative-memory-provider.mjs#L442-L500
[transfer-backup]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/services/transfer-service.mjs#L1120-L1179
[transfer-restore]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/services/transfer-service.mjs#L1350-L1398
[transfer-rollback]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/services/transfer-service.mjs#L1480-L1507
[transfer-test]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/test/transfer-service.test.mjs#L82-L107
[handle-transfer]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/provider/handle.mjs#L2914-L2933
[handle-ingest]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/provider/handle.mjs#L2673-L2693
[handle-dispose]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/provider/handle.mjs#L2960-L2973
[upstream-tx]: https://cdn.jsdelivr.net/npm/@ssamurias/dsh-fish@1.3.5/lib/memory-transaction.js
[upstream-provider]: https://cdn.jsdelivr.net/npm/@ssamurias/dsh-fish@1.3.5/lib/memory-provider.js
[host-projection]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/plugin/host-bridge.mjs#L248-L301
[shared-fallback]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/services/shared-policy.mjs#L149-L188
[card-store]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/services/sensitive-card.mjs#L920-L947
[card-sweep]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/services/sensitive-card.mjs#L1259-L1352
[maintenance]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/provider/handle.mjs#L1508-L1538
[control-page]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/services/control-service.mjs#L525-L582
[settings-view]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/services/settings-service.mjs#L1108-L1179
[settings-cards]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/services/settings-service.mjs#L1252-L1257
[settings-memory-ui]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/ui/settings-page.mjs#L238-L265
[standalone-actions]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/ui/settings-server.mjs#L331-L450
[dsh-actions]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/plugin/settings-ui-bridge.mjs#L184-L293
[control-forget]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/services/control-service.mjs#L876-L949
[residual-scan]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/services/cleanup-service.mjs#L527-L583
[recall-status]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/services/recall-service.mjs#L587-L631
[index-analyze]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/indexer/indexer.mjs#L428-L487
[projection-metrics]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/provider/handle.mjs#L294-L336
[cleanup-boundary]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/design/m2-03-cleanup-report.md#L223-L238
[inquiry-transport]: https://github.com/1743561/associative-memory/blob/d9a28907eba4d227392f49f8a28001043c014ed5/src/services/inquiry-service.mjs#L946-L989
