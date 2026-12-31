# Associative Memory · 可执行任务清单 v1.0

> **要目**：把已定设计、架构、外审处置与 M0 现状压成可直接开 PR、写测试、过 gate 的项目看板；只排任务，不写新设计。
> **日期**：2026-12-27（Asia/Shanghai）　**维护**：lead；证据与状态由接手人回填。
> **来源**：`design/associative-memory-design-v1.0.md`（v1.1 修订）、`design/associative-memory-architecture-v1.0.md`（v1.1 修订）、`design/associative-memory-external-audit-v1.0.md`、`associative-memory/README.md` 与 `package.json`、实跑 642 tests 的记录、`associative-memory/.isolated/REPORT.md`、`associative-memory/design/` 的 bug-hunt round1–7、`m15-01-bughunt.md`、`m15-02-touch-report.md`、`m15-03-indexer-report.md`、`m15-04-recall-router-report.md`、`m15-05-association-report.md`、`m15-06-encounter-report.md`、`m15-07-dnm-report.md`、`m15-08-shared-report.md`、`m15-09-web-report.md`、`m15-10-contradiction-report.md`、`m2-03-cleanup-report.md`、`bug-hunt-m15-round6.md`、`bug-hunt-m15-round7.md`、`m15-wave-review.md`、`m15-round3-review.md`、`m15-gap-review.md`、`m15-gaps-provider-report.md`、`m15-gaps-evidence-report.md`、`m15-gaps-e2e-report.md`、`m2-01-consolidate-report.md`、`m2-04-settings-report.md`、`bug-hunt-m15-round8.md`、`bug-hunt-m2-round1.md`、review reports、`m1-gate-report.md`、`m1-acceptance-matrix.csv`、`m1-gate-evidence.json`、`m15-gate-report.md`、`m15-acceptance-matrix.csv`、`m15-gate-evidence.json`。
> **状态记号**：`[x]` 已完成（有证据）／`[~]` 进行中／`[ ]` 未开始／`[!]` 被阻塞／`[i]` 待主人或外部拍板。
> **当前快照**：npm test 642/642（2026-12-27）＝ 614 基线 + `consolidate-provider-wiring.test.mjs` 12 + `settings-service.test.mjs` 10 + `bug-hunt-m2-round1.test.mjs` 6；**M1-01…09、C1、M15-01…11、M2-01、M2-03 [x]；M1 gate PASS（owner:desk 隔离实现层）**；**M15-11 PASS（本地／隔离；77 PASS／8 NOT_VERIFIED／1 GATE_PENDING／0 GAP）**；**M2-04 [~]（后端 settings/audit 完成，无真实 UI）**；**M0-05 [~]（隔离 host 部分验证）**；M0 gate 仍未过。
> **记录 1（2026-12-27）**：M1-02 Repository/事务/opKey（`src/storage/repository.mjs`；STALE 映射、只存 ids 回执）[x]；M1-08 服务端 confidence（强证据才 active；阈值 0.7 待 DEC-01）[x]；M1-04 write-service＋真 Repository 集成 28 测但缺 M1-03，故 [~]；bug hunt round1/2 修复后 npm test 235/235、独立 reviewer 复验可交付；下一轮首选 M1-03，随后 M1-05、M1-06。
> **记录 2（2026-12-27）**：M1-03 Provider/Session Gate/handle（已过独立审查）[x]；M1-04 Write Gate/anchor/appraise（M1-03 依赖已好）[x]；M1-05 recall+Projection（Projection 已接 projectForStep，原 5 项闭环）[x]；M1-06 最小控制面（独立复查无阻断，10 测）[x]；M1-07 敏感卡 [~]（sensitive-card 服务＋20 测已有，未接 write 入口，敏感写入仍可绕到库，核心验收未达；下一步接 write-service／record_anchor＋control 四按钮）；npm test 324/324；bug-hunt round1–3 与 review reports 在 sandbox design/；next: M1-07 接线，然后 M1-09 gate。
> **记录 3（2026-12-27）**：M1-07 敏感卡已接线并复验可交付 [x]（敏感门在 appraiseAndCommit／recordAnchor；control 四按钮；pending 不落 record；pause／owner 隔离；round4 5 条全修）；**M1-09 gate：CONDITIONAL PASS**（`associative-memory/design/m1-gate-report.md`、`m1-acceptance-matrix.csv`、`m1-gate-evidence.json`；342/342；exit replay 19/19；60 PASS／1 GAP／1 NOT_VERIFIED／1 GATE_PENDING；允许 M15-01 本地层）；条件：补一条 committed M1 exit e2e、真实 DSH／fish host／projectForStep 消费仍待验、旧 round1 repro 漂移与 test:isolated EPERM 两注记；round4 5 findings 全修（最重跨 owner 同 opKey 回放泄漏：ownerId 入 payload＋hydrate owner 过滤）；next: C1 committed e2e＋M15-01 decay scheduler（并行）。
> **记录 4（2026-12-27）**：C1 committed M1 exit e2e 完成（`test/m1-exit.e2e.test.mjs`；gate lead 复核 1 test／337 assert、19/19 replay；**M1-09 gate：PASS**；gate 三文件已更新）；M15-01 decay 完成并经独立 review／bug hunt 复验（21 测；全量 368/368；坏时间逐条跳过、no-op scan 不增 am_idempotency）；下一步 M15-02 touch 合约绑定 或 M15-03。
> **记录 5（2026-12-27）**：M15-02 touch 合约绑定 [x]（`touch-service`＋`assocmem_touch`；turn-state 只认权威 turn；shown 拒 self_recall；attemptId；审计；边只加强已有边；review bug 修完，含 looseStates 回归）；M15-03 Indexer [x]（FTS5／rebuild／catchUp／水位／可选 vec fallback；搜索过滤；异步单飞＋日志；review 通过）；全量 403/403。仍未接：真宿主 assocmem_touch dispatch／noteTurnContext（M15-09）、recall 用索引（M15-04）；下一步 M15-04 或 M15-05。
> **记录 6（2026-12-27）**：M15-04 Recall Router＋Mode Router [x]（mode-router；recall 接 indexer＋pending scan；routeMode、配额；审阅修完）；M15-05 Association／UnderstandingNote [x]（association-service＋write-service 边校验＋内部 gated 入口；修完高/中：candidate 同 owner+session+本轮 followed/未消费、mode 只 beginTurn、DNM scope、无 turnId 清态；独立 reviewer 判可交付）；全量 439/439；下一步 M15-06 或 M15-07。
> **记录 7（2026-12-27）**：M15-06 Encounter/TTL [x]（encounter-service 26 测；日限/curious 全入口统一；TTL/ttlMs；不写长期/touch）；M15-07 DoNotMention 全路径 [x]（11 测；权威 channelId、全字段扫描、scope/expiry/revoke、validTo fail-closed）；M2-03 导出/删除清理 [x]（cleanup 16＋wiring 2、002 迁移；forget 清正文/FTS、tombstone、deletion_residual、handle.internal.cleanup）；独立 review＋bug hunt 第 6 轮 7 条全修；全量 501/501；下一步 M15-08／09／10 可并行，M15-11 gate 等它们。
> **记录 8（2026-12-27）**：M15-08、M15-09、M15-10 [x]（shared-policy 12＋inquiry-service 15＋contradiction-service 19＋round7 7）；全量 554/554；独立 review＋bug hunt round7 问题全闭合（shared fail-closed、web snapshot 真实回执、预算原子、contradiction restore/resolution/followUp/expireDue 等）；下一步 M15-11 gate（[~]，gate lead 已开跑）。
> **记录 9（2026-12-27）**：**M15-11 gate [~] CONDITIONAL PASS**（`m15-gate-report.md`、`m15-acceptance-matrix.csv`、`m15-gate-evidence.json`；554/554 exit0；86 行 69 PASS／8 GAP／8 NOT_VERIFIED／1 GATE_PENDING）；**M1.5 不标完成**；Top5：①自动 lazy／维护未接 ②M0-06/07、真实 host、vec 未验 ③turn context／trigger／callback 接线缺 ④evidence retract 等架构残留 ⑤无 committed M1.5 全链 e2e；M2-01 仅隔离开工。
> **记录 10（2026-12-27）**：M15 gate 缺口波次完成（自动维护／接线／evidence retract／M15 committed e2e＋M2-01 隔离 consolidate）；review 修 B1–B5；复查后 **M15-11 gate PASS（本地／隔离；matrix 77 PASS／8 NOT_VERIFIED／1 GATE_PENDING／0 GAP）**，允许 M2 仅隔离／本地继续；全量 614/614；残余：G2 真 host／shared／pre-tool／vec、reviewAt／tone-tool；**M2-01 [~]（隔离 consolidate 已落，未接 provider），下一项 M2-01 接 provider／本地**。
> **本轮记录（2026-12-27）**：M2-01 接 provider 完成并独立 review 判可交 [x]（修 rollback 后旧 apply STALE、changeSet session 过滤）；M2-04 后端 settings/audit 完成但无真实 UI [~]（修 export channel 归一、anchor 验证、now 固定）；M0-05 隔离 host 部分验证 [~]（首绑无 projection、wake-now、释放门；release 后纯读 helper 仍未实证）；全量 642/642；下一步 M2-02 transfer／M2-05 灰度／M2-06 exit。

## 1. 现在在哪

**已完成（27 条，按证据）**

- `[x] C-01 设计 v1.1／架构 v1.1`：外审修订与“邂逅好奇”已写入 `design/associative-memory-design-v1.0.md` 和 `design/associative-memory-architecture-v1.0.md`。边界：文档定稿候选，不是实装。
- `[x] C-02 外审修复（文档处置）`：P0/P1 在 v1.1 有逐项落点（anchor 第二入口、服务端 confidence、M1 最小控制面、touch 自评口径等）。边界：**设计已回 ≠ 审计项关闭**；实装关闭由 X-01…X-06 跟踪。
- `[x] C-03 M0 sandbox（原始部分）`：`associative-memory/` 的 core 纯规则（write-gates、anchor、decay、touch、Encounter、幂等）＋假 fishMemory 服务／provider stub／真实 contract import 探针；原始 125 tests pass。边界：这些探针本身**不是 actual DSH 注册、不是数据库、不是真实 provider**。
- `[x] C-04 M0-04 隔离 headless e2e`：`associative-memory/.isolated/REPORT.md`：真实 DSH headless ctx（假 LLM）读真 fish memory-provider；registerProvider→registerConsumer→requestConnection pending→owner.confirm→backend m0-e2e-fake→bindSession(owner:desk, projectionVersion=1)→transfer complete；真实 profile／backend 未动。残余：未做 UI／设置页、未加载真 fish index.js.apply、未测 write／recall／shared／pre-tool。
- `[x] C-05 M1-01 schema`：`migrations/001_initial.sql` 16 张 canonical 表＋`schema_migrations` 基础设施表；`src/storage/sqlite.mjs`；`test/schema.test.mjs` 17 项；当时 `npm test` 142/142（现 501/501）。范围：只 DDL／迁移（WAL、FK RESTRICT、UNIQUE／CHECK、checksum），无 Repository／查询／业务写入／FTS／向量，不接真实库。
- `[x] C-06 M1-02 Repository／事务／opKey`：`src/storage/repository.mjs`＋`test/repository.test.mjs`；事务、opKey 占位与回放、`STALE` 映射、只存 ids 回执；bug hunt R2-F1 等已修，当时 235/235（现 501/501）。范围：存储与幂等事务；不含 provider handle。
- `[x] C-07 M1-08 服务端 confidence`：`src/services/confidence.mjs`＋`test/confidence.test.mjs`；无证据 0.3／单条 0.5／多条一致 0.7；只有强证据（`snapshot_verified`）才支撑 active，阈值 0.7 工程默认、DEC-01 待定；`allowActive` 默认 false。范围：纯服务端计算；调用路径等 M1-03／04 接入。
- [x] **C-08 M1-04 Write Gate＋Anchor Gate＋`appraise_and_commit`**：逻辑已落 `src/services/write-service.mjs`＋真实 Repository 集成（`test/write-service.test.mjs` 28 项）；M1-03 Session Gate 依赖已闭环。
- `[x] C-09 M1-03 Provider／Session Gate／handle`：`src/provider/*` 已接真 Repository；provider 25 项；已过独立审查。
- `[x] C-10 M1-05 recall＋Projection`：`src/services/recall-service.mjs`／`projection.mjs`＋`src/provider/projection-runtime.mjs`；Projection 已接 `projectForStep`，原 5 项已闭环。
- `[x] C-11 M1-06 M1 控制面（最小）`：`src/services/control-service.mjs`＋`test/control-service.test.mjs` 10 项；独立复查无阻断。
- `[x] C-12 M1-07 敏感卡`：`src/services/sensitive-card.mjs`＋`test/sensitive-card.test.mjs` 20 项；已接 `appraiseAndCommit`／`recordAnchor` 敏感门、control 四按钮、pending 不落 record、pause／owner 隔离；`sensitive-card-integration` 13＋round4 5；独立复验可交付。
- `[x] C-13 M1-09-C1 committed M1 exit e2e`：`test/m1-exit.e2e.test.mjs`（1 test／337 assert）＋`scripts/m1-exit-harness.mjs`；gate lead 复核 19/19 replay。
- `[x] C-14 M1-09 gate PASS（owner:desk 隔离实现层）`：`m1-gate-report.md`／`m1-acceptance-matrix.csv`／`m1-gate-evidence.json` 已更新；真实 DSH／fish host／projectForStep 仍未验证，M0 gate 未过。
- `[x] C-15 M15-01 decay`：`src/services/curiosity-decay.mjs`＋`test/curiosity-decay.test.mjs` 21＋`test/bug-hunt-m15-01.test.mjs` 4；独立 review／bug hunt 复验；坏时间逐条跳过；no-op scan 不增 am_idempotency；全量 368/368。
- `[x] C-16 M15-02 touch 合约绑定`：`src/services/touch-service.mjs`＋`test/touch-service.test.mjs` 16；`assocmem_touch`；turn-state 只认权威 turn；shown 拒 self_recall；attemptId；审计；边只加强已有边；round5 修复含 looseStates 回归。未接真宿主 dispatch／noteTurnContext（M15-09）。
- `[x] C-17 M15-03 Indexer`：`src/indexer/indexer.mjs`／`scheduler.mjs`；FTS5／rebuild／catchUp／水位／可选 vec fallback；搜索过滤；异步单飞＋日志；`test/indexer.test.mjs` 10；review 通过。未接 recall 使用索引（M15-04）。
- `[x] C-18 M15-04 Recall Router＋Mode Router`：`src/services/mode-router.mjs`；recall 接 indexer＋pending scan；routeMode、配额；`test/recall-router.test.mjs` 13；审阅修完。
- `[x] C-19 M15-05 Association／UnderstandingNote`：`src/services/association-service.mjs`＋`test/association-service.test.mjs` 18＋bug-hunt 5；write-service 边校验＋内部 gated 入口；高/中修复（owner+session+本轮 followed/未消费、mode 只 beginTurn、DNM scope、无 turnId 清态）；独立 reviewer 判可交付。
- `[x] C-20 M15-06 Encounter/TTL`：`src/services/encounter-service.mjs`＋`encounter-limit`；`test/encounter-service.test.mjs` 26；日限/curious 全入口统一；TTL/ttlMs；不写长期/touch。
- `[x] C-21 M15-07 DoNotMention 全路径`：`src/services/dnm.mjs`＋`test/dnm-fullpath.test.mjs` 11；权威 channelId、全字段扫描、scope/expiry/revoke、validTo fail-closed。
- `[x] C-22 M2-03 导出/删除清理`：`src/services/cleanup-service.mjs`＋`migrations/002_cleanup_forget.sql`；`cleanup.test.mjs` 16＋`cleanup-wiring.test.mjs` 2；forget 清正文/FTS、tombstone、deletion_residual、handle.internal.cleanup。
- `[x] C-23 M15-08 shared 判定／fallback`：`shared-policy.test.mjs` 12；shared fail-closed；可注入 reader；未宣称实机 shared 已判。
- `[x] C-24 M15-09 web 证据与预算`：`inquiry-service.test.mjs` 15；snapshot 真实回执、预算原子、BUDGET/STALE、脱敏。
- `[x] C-25 M15-10 矛盾／到期／supersede`：`contradiction-service.test.mjs` 19；restore／resolution／followUp／expireDue。
- `[x] C-26 M2-01 consolidate＋回滚`：`consolidate-service` 24＋`consolidate-provider-wiring` 12；`handle.consolidate` 接 provider／Session Gate；修 rollback 后旧 apply STALE、changeSet session 过滤；独立 review 可交。

**M1.5 gate（PASS，本地／隔离）**

- [x] M15-11 gate：`associative-memory/design/m15-gate-report.md`、`m15-acceptance-matrix.csv`、`m15-gate-evidence.json`；614/614 exit0；matrix 77 PASS／8 NOT_VERIFIED／1 GATE_PENDING／0 GAP；G1–G5 关闭；残余：G2 真 host／shared／pre-tool／vec、reviewAt／tone-tool；允许 M2 仅隔离／本地继续。

**进行中**

- [~] M2-04 设置／审计视图：后端 settings/audit 完成（`settings-service.test.mjs` 10），无真实 UI；修 export channel 归一、anchor 验证、now 固定。
- [~] M0-05 bindSession／projection：隔离 host 部分验证（首绑无 projection、wake-now、释放门）；release 后纯读 helper 仍未实证。

**下一步队列**（依赖已核对，状态见任务表）

1. `M2-02` transfer 六步（M2-01 已 [x]，可开）。
2. `M2-05` 灰度切换与回滚（等 M0-09、M2-04）。
3. `M2-06` 双模验收／M2 exit（等 M2-01…05、X-08）。

> **下一步：M2-02／M2-05／M2-06 exit。**

## 2. 里程碑顺序与 gate

| 阶段 | exit 条件（全部有证据才能过 gate） |
|---|---|
| **M0** 契约／隔离验证 | 隔离 profile 副本中 actual DSH 注册 fake provider 成功且可 unregister；设置页有 pending 请求（M0-04 只验 headless owner.confirm，UI 仍待验），只有主人确认才启用、可撤销，工具授权清单可见；`bindSession(sessionId, context)` 真实入参（含首次无 projection）、projection.turnId／sections／context、`fish:wake-now` 有实测结论；shared/generation 读数、pre-tool hook 两项安全门槛有明确结论；write／update／consolidate 入参返回已实测并冻结；拿不到 shared 时真实 shared 路径 fail-closed；probe report 写明已证实／未证实／被阻塞，未动真数据和 backend，contract vector 冻结。 |
| **M1** owner:desk 最小读写＋控制面 | 一条 owner:desk 流程可回放：`open_question → recall → appraise_and_commit`（`inquiryId?` 可空）→ 过写入门写 `MemoryRecord`；重启后记录仍在；M1 控制面可看／暂停／删除或撤回／why remembered／DoNotMention／全局暂停；敏感卡、服务端 confidence、拒绝与幂等测试通过；默认仍 native。 |
| **M1.5** lifecycle／联想／双模／Encounter | 14/28 按 lastTouchedAt 绝对年龄自动调度；touch 绑定注入名单与 attestation；indexer／rebuild（sqlite-vec 可选，缺则回退）；Recall Router + Mode Router、Association／UnderstandingNote、Encounter TTL、DoNotMention 全路径、shared 判定或回退均有测试；touch 不靠注入、self_recall 抽检、拒绝分支可审计。 |
| **M2** consolidate／transfer／设置页 | consolidate gate 可回滚；transfer 六步可重试、可核对、不丢字段；导出／删除清理覆盖 FTS／向量／回执／备份并有 deletion_residual 证据；完整设置页与审计视图让主人能看／删／断开；灰度切换与回滚演练通过。 |

- **顺序不可越级**：M0 → M1 → M1.5 → M2。下一阶段交付物不得计作上一阶段完成；证据齐了才改 `[x]`。
- 允许并行的只有**不触真实数据、不碰真实注册／backend**的本地数据层（M1-01、M1-02）；真实接入与灰度仍等对应 gate。
- gate 结论写进任务表或单独 probe report，标明“已证实／未证实／被阻塞”；未过安全门槛只能 owner:desk，不写“已判 shared”“全部脱敏已保证”。
- 当前：M0-04、M1-01…09 已完成；**M1 gate PASS（owner:desk 隔离实现层）**；M15-01…11、M2-01、M2-03 [x]；**M2-04 [~]（后端 settings/audit 完成，无真实 UI）**；**M0-05 [~]（隔离 host 部分验证；release 后纯读 helper 未实证）**；下一项 M2-02／M2-05／M2-06 exit。**M0-06／07 仍未完成**，**M0 gate 仍未过**（UI／真 fish index.js.apply／write·recall／shared／pre-tool 未做，M0-05…09 未完成）。M1.5 gate PASS 不等于实机接入／灰度已完成。

## 3. 任务表

每条可直接拆 PR；验收列尽量给测试场景或报告；依赖写任务 ID，`DEC-xx` 表示待拍板。**未开始就是未开始，文档与假探针不算下一阶段完成。**

### 3.1 M0 — 契约／隔离验证

| ID | 任务 | 交付物／验收 | 依赖 | 状态 |
|---|---|---|---|---|
| M0-01 | core 纯规则 | `src/core`：write-gates／anchor、curiosity lifecycle（14/28、cooling floor）、touch、Encounter、幂等；无 I/O、无真实时钟；core 104 tests 过。 | — | [x] |
| M0-02 | contract probe | 真实 `lib/memory-contract.js` 只读 import 与快照；provider stub 过真实 `compatibleProvider`；假 fishMemory 服务含 pending 主人确认、descriptor、session ledger、transfer stub；15 contract tests。**不是真实注册**。 | — | [x] |
| M0-03 | 回归基线与隔离 | `package.json` scripts；`npm test` 原 125 pass（后 142，现 501/501）；缺 contract 默认失败、仅 `M0_ALLOW_MISSING_CONTRACT=1` 可 skip；6 项 isolation 静态检查。 | M0-01/02 | [x] |
| M0-04 | 隔离 profile 的 actual registration e2e | **已完成（headless）**：`associative-memory/.isolated/REPORT.md`；真实 DSH headless ctx（假 LLM）读真 fish memory-provider：registerProvider→registerConsumer→requestConnection pending→owner.confirm→backend m0-e2e-fake→bindSession(owner:desk, projectionVersion=1)→transfer complete；真 profile／backend 未动。**残余未做**：UI／设置页（owner.confirm 非 UI 点击）、真 fish index.js.apply、write／recall、shared／pre-tool。 | M0-02 | [x] |
| M0-05 | bindSession／projection 实测 | **进行中 [~]**：隔离 host 部分验证（`m0-05-report.json`）：首绑无 projection→contextForStep／sessionContext、turnId、wake-now、release 门；fake provider 接 fish 真 registerMemoryProvider。**未证**：release 后纯读 helper、真 `createAssociativeMemoryProvider` Session Gate／projection-runtime、handle.manifest／status（仅 fake）。原验收：捕获完整真实 `bindSession(sessionId, context)`（含首次无 projection）、`contextForStep`／`beforeMemoryStep`／`sessionContext`、`projection.turnId`／sections／context；首绑无 projection 不崩；验证 handle.manifest／status；`fish:wake-now` 是否稳定有结论；release 后拒绝。 | M0-04 | [~] |
| M0-06 | shared／generation 读数与真实 shared fail-closed | 查公开接口或证其不存在：`privacy.sharedSession`／generation 是否可读；能读则做切换／撤权后旧绑定立即失效的测试；拿不到则把 owner:desk-only 与“不能宣称已判 shared”写成结论和测试；group／private／session／其他 owner:* 全部 fail-closed。 | M0-04 | [ ] |
| M0-07 | pre-tool hook／检索通路 | 验证 fish 是否有 web pre-tool hook；没有则确认 `curiosity_search`／`curiosity_fetch` 作为唯一受预算／脱敏的 provider 通路，并记录可批准工具；测拦截／不可拦截边界，未过只承诺 provider 自己通路，不写“全部已保证”。 | M0-04 | [ ] |
| M0-08 | write／update／consolidate 真实签名 | 实测并记录 1.3.5 真实入参、返回、错误码与调用点（含其余 handle 方法形状）；写进 fixture 契约向量；测真实向量漂移会失败。无调用点就记“未证实”，由 provider 自定义签名后冻结。 | M0-05 | [ ] |
| M0-09 | M0 停止门／契约向量冻结 | 汇总 M0-04…08 的已证实／未证实／被阻塞；冻结 `contract-vector.json` 与版本；逐项判安全门槛；未冻结不得进真实 M1 接入与 backend 切换。写出 stop／go 报告并让 lead 复核。 | M0-04…08 | [ ] |

### 3.2 M1 — owner:desk 最小读写与控制面

| ID | 任务 | 交付物／验收 | 依赖 | 状态 |
|---|---|---|---|---|
| M1-01 | 16 表 SQLite schema 与迁移 | **已完成 [x]**：`migrations/001_initial.sql` 16 张 canonical `am_*`（`am_meta`、`am_interest`、`am_question`、`am_inquiry`、`am_evidence`、`am_appraisal`、`am_record`、`am_record_evidence`、`am_touch`、`am_contradiction`、`am_association_edge`、`am_encounter`、`am_do_not_mention`、`am_idempotency`、`am_audit`、`am_tombstone`）＋`schema_migrations` 基础设施表；`src/storage/sqlite.mjs`（`openDb` WAL／FK ON／busy_timeout、`applyMigrations` 逐条原子＋checksum、`closeDb`）；`test/schema.test.mjs` 17 项（约束／索引／CHECK／RESTRICT／重开／迁移幂等／失败回滚）；当时 `npm test` 142/142。**范围**：只 DDL／迁移；无 Repository／查询／业务写入／FTS／向量，不接真实库。 | — | [x] |
| M1-02 | Repository／事务／opKey | **已完成 [x]**：`src/storage/repository.mjs`＋`test/repository.test.mjs`；`STALE` 映射、只存 ids 回执；当前全量 501/501。仓储边界＋六类错误码映射；写 API 均 `BEGIN IMMEDIATE`；`opKey = ownerId + sessionId + method + operationId／attemptId`，调用前生成；锁内占位、payload hash 复查；同 key 同 payload 回放旧结果，不同 payload → `STALE`；失败回滚占位、可重试；`am_idempotency.result_json`／`am_audit` 只存 id／摘要不留正文；提交后才索引。验收：双连接同 key 只生效一次；提交后索引前崩溃可恢复；touch 的 op_key 唯一。 | M1-01；真实接入等 M0-09 | [x] |
| M1-03 | Session Gate＋provider handle 骨架＋`open_question` | **已完成 [x]（已过独立审查）**：`src/provider/session-gate.mjs`、`handle.mjs`、`associative-memory-provider.mjs`、`recall-bridge.mjs` 已接真 Repository；provider 25 项。实现 `status`／`bindSession`／`releaseSession`／`dispose` 与 `open_question`：每写重验绑定、isEnabled、未 paused、sessions、ownsSession、channel=`owner:desk`；其他 owner:*／group／private／session → `NOT_OWNER`；`open_question` 校验非空 herWords、`gap.missing`、whyNow，建 Interest＋OpenQuestion，同兴趣未闭复用/dedup；返回 `{question, interest?, deduped}`。 | M1-02；真实接入等 M0-09 | [x] |
| M1-04 | Write Gate＋Anchor Gate＋`appraise_and_commit` | **已完成 [x]**：逻辑已落 `src/services/write-service.mjs`＋真实 Repository 集成（`test/write-service.test.mjs` 28 项）；M1-03 的 Session Gate＋handle skeleton 已闭环。`inquiryId?` 可空；`am_appraisal` 与审计无论 curious 真假／herWords 是否为空都留档；仅 `curious===true` 且 herWords 非空过写入门 → 写 `MemoryRecord`；`skip`／`park`／`retry` 不否决已过门写入，`commit` 才采用 candidate，否则记好奇 episodic；无证据只能低 confidence／provisional；状态落 answered／open／parked／in_check。`record_anchor` 校验 anchorKind／anchorSourceRef／ownerConfirmed／reviewAt，entry=anchor，不要求 curious；不写 belief。验收：全边界正反例＋anchor 拒绝分支。 | M1-02/03；M1-08 | [x] |
| M1-05 | recall＋Projection（owner:desk only） | **已完成 [x]**：`recall-service.mjs`＋`projection.mjs`＋`projection-runtime.mjs`，Projection 已接 `projectForStep`（原 5 项已闭环）；`recall` 返回 hits（record＋matchedWhy）与 gaps，并映射 fish 的 files／errors；`read` 按 id；topK 5／8；只读不写 touch；过滤 paused、DoNotMention、状态、scope；`lastShownTurnId`／shownRecordIds 仅 turn-scope meta；每轮最多 1 条 open question，扫 projection.sections／context 去重；`sanitizeMemory`；provider 自有标记，不冒充 `fish:cue`、不回流 `ingest`；权限失败／超时返回空，不阻塞本轮。验收：50 次 recall／注入不改 lastTouchedAt／touchCount／curiosityState；DoNotMention、暂停、非书房拒绝。 | M1-03/04；M0-05（实机 gate） | [x] |
| M1-06 | M1 控制面（最小） | **已完成 [x]**：`src/services/control-service.mjs`＋`test/control-service.test.mjs` 10 项；独立复查无阻断。最小操作面（API＋最小可见入口）：记忆清单（gist、herWords、来源、confidence、curiosityState、最近 touch、sensitivity）、单条暂停／恢复、删除／撤回、why remembered（question→appraisal→evidence→touch 链）、DoNotMention add／revoke、全局暂停。验收：主人可看／可删／可暂停；暂停跳过自动 recall／注入但不是删除、不算 touch；全局暂停阻断自动读写、控制面仍可用；删除后 tombstone 生效且 read／recall 不可见；每动作写审计；完整清理面留 M2-03。 | M1-01/02/04/05 | [x] |
| M1-07 | 敏感卡 | **已完成 [x]（独立复验可交付）**：敏感门在 `appraiseAndCommit`／`recordAnchor`；`sensitive-card` 服务＋20 测、`sensitive-card-integration` 13 项、round4 5；control 四按钮；pending 不落 record；pause／owner 隔离。原要求：对 health／emotion／family／third_party，在长期化前出可见卡并给四个选择：接受（写）、别提（DoNotMention、不删）、别记（不写）、删（forget）；无确认不得不可逆长期化；分支各有用例与审计。验收：敏感类自动写不能静默落库；四按钮路径语义可测。 | M1-04/06 | [x] |
| M1-08 | confidence 服务端计算 | **已完成 [x]**：`src/services/confidence.mjs`＋`test/confidence.test.mjs`（全量 324 中计 35 项）；无证据 0.3、单条 0.5、多条一致 0.7；只有强证据 `snapshot_verified` 可支撑 active，`attested_by_her`／自引／重复／好奇不抬高；API 不接受 `confidenceAfter` 入参，服务端在 appraisal 快照写 confidence；active 阈值工程默认 0.7（DEC-01 待定），`allowActive` 默认 false。验收：各输入/拒绝路径测试。 | M1-04；DEC-01 | [x] |
| M1-09 | M1 用例测试与 gate 证据 | **已完成 [x] — PASS（owner:desk 隔离实现层）**：C1 committed e2e 关闭（`test/m1-exit.e2e.test.mjs`，1 test／337 assert，19/19）；`associative-memory/design/m1-gate-report.md`、`m1-acceptance-matrix.csv`、`m1-gate-evidence.json` 已更新；验收矩阵 61 PASS／1 NOT_VERIFIED／1 GATE_PENDING／0 GAP；全量 368/368；真实 DSH／fish host／projectForStep 仍待验（M0 gate 未过）；旧 round1 repro 漂移、test:isolated EPERM 注记。原验收：用例矩阵覆盖：写入门真／假、herWords 空、decision=skip/park/retry、inquiryId 空、anchor 缺字段、非 owner／release／停用／暂停／不在 sessions、opKey 并发与崩溃、DoNotMention、敏感卡、重启持久。用隔离 fixture 回放 M1 exit 流程并把结果写报告；未全过不得改 M1 gate。 | M1-01…08 | [x] |
| M1-09-C1 | C1：committed M1 exit e2e | **已完成 [x]**：`test/m1-exit.e2e.test.mjs`（1 test／337 assert）＋`scripts/m1-exit-harness.mjs`；gate lead 复核 19/19 replay；真实 Repository＋`createAssociativeMemoryProvider` 的 open→recall→appraise→write→recall→projection→control→restart；作为 M15-01 首交付已关闭。 | M1-01…08 | [x] |

### 3.3 M1.5 — lifecycle／联想／双模／Encounter

| ID | 任务 | 交付物／验收 | 依赖 | 状态 |
|---|---|---|---|---|
| M15-01 | 14/28 curiosity_decay 调度器 | **已完成 [x]**：`src/services/curiosity-decay.mjs`、`test/curiosity-decay.test.mjs` 21＋`test/bug-hunt-m15-01.test.mjs` 4；独立 review／bug hunt 复验；坏时间逐条跳过、no-op scan 不增 am_idempotency。`curiosity_decay`＋provider 自有维护（下一轮 lazy 补算＋每日低峰 sweep，不新增 fish 定时器）：仅 `entry=curiosity` 的 active／provisional，按 lastTouchedAt 绝对年龄 ≥14d→cooling、≥28d→dormant；importance≥floor 0.8 止于 cooling；anchor 不参与，reviewAt 到期只进复核队列；expiresAt／validTo 到期→expired；幂等。测 13.99／14／27.99／28／40 天、跨档补降、confidence／证据不变、重启不漂。 | M1-01/02/04 | [x] |
| M15-02 | touch 合约绑定 | **已完成 [x]**：`src/services/touch-service.mjs`＋`test/touch-service.test.mjs` 16；`assocmem_touch`；turn-state 只认权威 turn；shown 拒 self_recall；attemptId；审计；边只加强已有边；review bug 修完（含 looseStates 回归）。**未接**：真宿主 assocmem_touch dispatch／noteTurnContext（M15-09）。原验收：`curiosity_touch`＋`assocmem_touch`：provider now，不接受 at；success 需 sourceRef；via=explore／self_recall；explore 要 inquiry／evidence 在本轮上下文；本轮 injectedRecordIds＝shownRecordIds 命中则 self_recall 拒绝且不改状态；attestation 分别 self_report／instrumented；success=false 留审计不改时间／计数；成功置 fresh、lastTouchedAt、touchCount、touchKinds；attemptId 级 opKey；成功 self_recall 带 associationId 只加强已有边。测 50 次注入零改动、注入后自称想起被拒、重放只计一次。 | M1-02/05；DEC-02 | [x] |
| M15-03 | Indexer／rebuild／可选 embedding | **已完成 [x]（review 通过）**：`src/indexer/indexer.mjs`／`scheduler.mjs`；FTS5／rebuild／catchUp／水位／可选 vec fallback；搜索过滤；异步单飞＋日志；`test/indexer.test.mjs` 10。**未接**：recall 使用索引（M15-04）。原验收：FTS5 建在 am_record（gist、her_words）上，可重建；sqlite-vec 仅可用时启用，缺则回退 FTS5＋关键词＋邻接表；水位写 am_meta；提交后异步索引，失败重试不回滚 canonical；全量重建结果一致；测提交后索引前崩溃、重建、无向量依赖；埋 index_lag／index_retry；不接外部向量或图服务。 | M1-01/02 | [x] |
| M15-04 | Recall Router＋Mode Router | **已完成 [x]**：`src/services/mode-router.mjs`、`test/recall-router.test.mjs` 13；recall 接 indexer＋pending scan；`routeMode`、配额；审阅修完。原验收：mode=companion／task／mixed，歧义默认 mixed，在 Session Gate 之后只改排序／工具／口吻，不扩权；同一库按 domain 加权；过滤 disputed／expired／retracted／forgotten，dormant 默认不普通召回、强线索可低优先候选；排序用 retrievalStrength／importance／modeAffinity，OpenQuestion 用 expectedInfoGain×learnability÷(cost+1)；不用 raw novelty；task callback=0、mixed 至多 1；tool_share 只描述性；派生视图只读可重建。测跨 mode 同事实同 confidence／证据／validFrom、只排序变。 | M15-03；M1-05 | [x] |
| M15-05 | Association／UnderstandingNote | **已完成 [x]（独立 reviewer 判可交付）**：`src/services/association-service.mjs`＋`test/association-service.test.mjs` 18＋bug-hunt 5；write-service 边校验＋内部 gated 入口；高/中修复（candidate 同 owner+session+本轮 followed/未消费、mode 只 beginTurn、DNM scope、无 turnId 清态）。原验收：`associate(opKey, cue, limit)` 一步扩散，至多 2 个 turn-scope 候选，当轮结束清；`record_understanding` 只写当轮 UnderstandingNote 与 used-association trace，claims 分层 memory／lookup／association；不算 touch、不落长期；候选状态 suggested→mentioned／followed／searched／dropped；长期 AssociationEdge 只由过门 appraise（两端都是 MemoryRecord、why=herWords）创建或加强，成功 self_recall touch 只加强已有边。候选／Note 不建长期表。 | M15-04；M1-04 | [x] |
| M15-06 | Encounter／record_encounter／TTL 扫 | **已完成 [x]**：`src/services/encounter-service.mjs`＋`encounter-limit`；`test/encounter-service.test.mjs` 26；日限/curious 全入口统一；TTL/ttlMs；不写长期/touch；round6 修完。原验收：`record_encounter`（含 opKey）写 am_encounter=noticed，ttlAt=provider now+24h，校验 sourceKind；TTL sweeper 置 expired；状态 noticed→sparked／ignored／expired；只有 curious===true 且 herWords 非空才 `open_question(origin='encounter', originRef)`；每个 Encounter 带出的新问题每天最多 1 个；不搜索、不写长期、不算 touch；snippet 为不可信 cue，不自动进 Evidence。测 TTL 边界、过期无 record／evidence／touch、每日上限。 | M1-03；M15-01 | [x] |
| M15-07 | DoNotMention 全路径 | **已完成 [x]**：`src/services/dnm.mjs`＋`test/dnm-fullpath.test.mjs` 11；权威 channelId、全字段扫描、scope/expiry/revoke、validTo fail-closed；round6 修完。原验收：对 read／recall／Projection／association／callback／注入及导出路径全量硬过滤；认 scope／source／expiresAt／revoked；优先于相关性和 mode／callback；测 add→隐藏→到期→撤销→可见，确认只过滤不删记录；M1 的 add／revoke 入口接上。 | M1-05/06；M15-04/05 | [x] |
| M15-08 | shared 判定／fallback | **已完成 [x]**：`shared-policy.test.mjs` 12；shared fail-closed；可注入 reader／generation；round7 修完；仍不宣称实机 shared 已判。原验收：按 M0-06 结论：若能读 shared／generation，运行期每次重验并在切换／撤权时立即 fail-closed，配测试；若不可读，owner:desk-only 硬门，记录限制、永不宣称已判 shared；等待 fish 与否按 DEC-08。可先做 owner:desk-only fallback／可注入读数接口，但不得宣称 shared 已判。 | M0-06；DEC-08 | [x] |
| M15-09 | web 证据与预算 | **已完成 [x]**：`inquiry-service.test.mjs` 15；`begin_inquiry`、2q/3f、每日≤1、预算原子、snapshot 真实回执、BUDGET/STALE、脱敏；round7 修完。原验收：`begin_inquiry` 仅 open／parked 可开；预算 2 query／3 fetch、每日最多 1 次自动 inquiry；调用即扣，失败也扣；`record_evidence` 校验 url＋逐字 quote＋accessedAt；snapshot_verified 必须有 snapshotHash／snapshotRef，否则 attested_by_her 不抬 active；query 走 M0-07 已批准的唯一受控通路并脱敏；BUDGET／STALE 分支与 step 留痕。可先做本地预算／证据校验／step 的接口层，真实通路验收等 M0-07。 | M0-07；M15-02 | [x] |
| M15-10 | 矛盾／到期／supersede | **已完成 [x]**：`contradiction-service.test.mjs` 19；restore／resolution／followUp／expireDue；round7 修完。原验收：与旧记录冲突时建 Contradiction(open) 并把相关记录置 disputed；按 resolution superseded／provisional／retracted／needs_more／dismissed 落状态；followUpQuestionId 另开问题并重开 Interest；expiresAt／validTo→expired 可复核恢复；supersedes／supersededBy 链保留；不静默覆盖、不写 belief。测各转移与证据保留。可先用本地状态机开工，web Evidence 联调后置。 | M15-01；M1-04（M15-09 联调后置） | [x] |
| M15-11 | M1.5 gate 验收 | **已完成 [x] — PASS（本地／隔离）**：`associative-memory/design/m15-gate-report.md`／`m15-acceptance-matrix.csv`／`m15-gate-evidence.json`；614/614 exit0；matrix 77 PASS／8 NOT_VERIFIED／1 GATE_PENDING／0 GAP；G1–G5 关闭；残余：G2 真 host／shared／pre-tool／vec、reviewAt／tone-tool；允许 M2 仅隔离／本地继续。原验收：跑架构验收中 M1.5 适用项：注入不改 touch、Write Gate 边界、幂等与恢复、跨模式一致、Anchor／Encounter 闸门；产出 gate report；未过不得标 M1.5 完成。 | M15-01…10 | [x] |

### 3.4 M2 — consolidate／transfer／设置页

| ID | 任务 | 交付物／验收 | 依赖 | 状态 |
|---|---|---|---|---|
| M2-01 | consolidate gate＋回滚 | **已完成 [x]（独立 review 判可交）**：`consolidate-service` 24＋`consolidate-provider-wiring` 12；`handle.consolidate` 接 provider／Session Gate；修 rollback 后旧 apply STALE、changeSet session 过滤；索引/FTS 刷新。原验收：dry-run＋apply＋可回滚：只去重、合并、过期、supersede、落 Contradiction.resolution；保留每组原 herWords 与证据；不造新事实、不升 confidence、不建／不加强 AssociationEdge、不 touch；中途失败整批回滚；可核对回滚上一笔；测幂等、冲突、回滚、权限代际。 | M15-10 | [x] |
| M2-02 | transfer 六步 | 实装 `freeze → exportSnapshot → backup → stage → removeSource → activate`；快照保留 id、来源、scope、anchor、curiosity／touch、tombstone、未知字段；失败保持暂停并重试同一目标；不复活 forgotten；校验和与状态链（prepared→…→complete）；测每步失败、重试、激活；不自行切换。 | M2-01 | [ ] |
| M2-03 | 导出／删除清理（FTS／向量／回执／备份） | **已完成 [x]**：`src/services/cleanup-service.mjs`＋`migrations/002_cleanup_forget.sql`；`test/cleanup.test.mjs` 16＋`test/cleanup-wiring.test.mjs` 2；forget 清正文/FTS、tombstone、deletion_residual、handle.internal.cleanup；round6 修完。原验收：`forget` 同事务清 canonical 正文＋FTS 删除/触发器；向量查询先回 canonical 查 tombstone；`am_idempotency` 只 id／摘要；`am_audit` 只 hash／id；备份／snapshot 按保留期轮转；导出需 owner 授权并脱敏。验收：删后、索引前杀进程测试；自动算 deletion_residual=0（可检索现场），不误称备份瞬时 0；retract 保留版本链但不再作依据。 | M15-03（X-05 关闭证据） | [x] |
| M2-04 | 完整设置／审计视图 | **进行中 [~]（后端 settings/audit 完成，无真实 UI）**：`settings-service.test.mjs` 10；修 export channel 归一、anchor 验证、now 固定；**无真实 UI，不能标 [x]**。原验收：主人界面：连接状态、记忆清单、暂停、删除／撤回、why remembered、DoNotMention 管理、全局暂停、anchor review 队列、审计记录、导出、断开；显示数据路径与 shared 限制；可访问与最小权限测试；不能伪造 curious／touch。 | M1-06；M15-08 | [~] |
| M2-05 | 灰度切换与回滚 | 隔离／影子读到 owner:desk 副本；owner 在 fish 设置页确认后切换；观察 native／dsh-self-improved 是否同时注入；默认 native 不动；切换、断开、回滚有备份与审计；故障即停回 native；有 checklist 与演练记录。 | M0-09；M2-04 | [ ] |
| M2-06 | 双模验收与 M2 exit | 跨模式一致、关系连续性、同一天 companion／task 场景验收；六条架构验收测试＋transfer／consolidate／delete 回归；收集依赖／自主观察；M2 gate 报告。 | M2-01…05；X-08 | [ ] |

### 3.5 横切 — 审查关闭、指标、用户研究、文档

| ID | 任务 | 交付物／验收 | 依赖 | 状态 |
|---|---|---|---|---|
| X-01 | 外审 P0-1 关闭：好奇硬门与陪聊／任务刚需 | v1.1 已加 anchor 第二入口；关闭证据：M1-04 测试证明 anchor 不要求 curious、不计好奇统计、不能绕过好奇门；写审计台账。 | M1-04 | [~] 设计已回 |
| X-02 | 外审 P0-2 关闭：self_recall 可证性 | v1.1 已定 provider now、注入不续期、sourceRef、attestation；关闭证据：M15-02 测试＋X-08 抽检记录；不把 self_report 宣称成客观证明。 | M15-02；DEC-06 | [~] 设计已回 |
| X-03 | 外审 P0-3 关闭：安全／预算／隐私执行点 | 关闭证据：M0-06／07 结论＋M15-07／09 测试；fish 不提供 hook／shared 时，把 owner:desk-only 与 provider 自有通路的限制写清。 | M0-06/07；M15-07/09；DEC-08/09 | [~] 设计已回 |
| X-04 | 外审 P0-4 关闭：知情、暂停、删除晚于写入 | 关闭证据：M1-06 控制面＋M1-07 写前敏感卡：可见、可拒、可删；why remembered、DoNotMention、全局暂停均有测试。 | M1-06/07 | [~] 设计已回 |
| X-05 | 外审 P0-5 关闭：最小写链缺口 | 关闭证据：inquiryId? 可空、锁内占 key、attempt 级 key、forget 清 FTS／向量／回执／审计／备份的测试（M1-02/04、M2-03）。 | M1-02/04；M2-03 | [~] 设计已回 |
| X-06 | 外审 P1 组关闭或列已知限制 | 逐项矩阵：confidence 服务端→M1-08；tool_share 描述性→M15-04；派生视图只读可重建→M15-04；契约不过度声明→M0-05/08；年度记忆 floor→M15-01；callback_hit 仅诊断、禁操控话术→X-07；依赖／自主→X-08。每项有证据或已知限制结论。 | M0-05/08；M1-08；M15-01/04；X-08 | [~] 设计已回 |
| X-07 | 指标字典与埋点 | 指标名、单位、分母、观察窗、判定者成文并接事件（recordId／opKey／turnId／mode）：write_gate_pass_rate、recall_success、callback_hit（仅诊断，另记 callback_said／dropped）、encounter_spark_rate、encounter_distraction_rate、mode_misroute、dormant_revive、contradiction_age、provenance_coverage、deletion_residual、index_lag、index_retry、touch_side_effects、touch_attestation、anchor_stats、dependency_autonomy。以 fixture 验分母；不把观察指标当硬验收（tool_share 亦然）。 | M1-02；随 M1.5 接线 | [ ] |
| X-08 | 用户研究与验收 | 方案与报告：30 天后回访、未见线索延迟回忆、主人盲评 20 条自动写入＋10 条 answered、依赖／自主问卷、敏感卡选择率与信任、可选 15–20 人「想记／愿好奇」召回对比、callback 高低频随机周、稳定后 30 天分层 A/B；写清知情、样本、停损与判定。 | M1.5 exit／M2 | [ ] |
| X-09 | 文档与决策台账 | 建立 v1.1 条款→任务的追溯表；DEC 拍板后只回填设计／架构，不重写规则；每 gate 把 probe report／测试证据挂回本表；README 只按实测结果更新；新问题回 lead，不私改范围。 | 全程 | [ ] |

## 4. 当前 Sprint 建议（M2 本地：transfer／灰度／exit）

**M2-01 [x]；M2-04 后端 [~]；M0-05 [~]。** 全量 642/642；**下一步：M2-02 transfer／M2-05 灰度／M2-06 exit。** M2-02 现可开；M2-05 等 M0-09、M2-04；M2-06 等 M2-01…05、X-08。

残余：G2 真 host／shared／pre-tool／vec、reviewAt／tone-tool；M0 gate 仍未过，只做本地层。

## 5. 待主人／外部拍板（只列未定）

| ID | 待定问题 | 卡到哪 | 未拍板前的工程默认 | 状态 |
|---|---|---|---|---|
| DEC-01 | confidence 的 active 阈值（工程暂用 0.7，待定）与 provisional 的 expiresAt | M1-08、M15-09 | 不自动升 active（allowActive=false）；expiresAt 留空；阈值 0.7 只是工程默认；按证据类型保守处理。 | [i] |
| DEC-02 | 失败搜索（超时／403／空结果）是否算 touch | M15-02 | 不算，只留痕；只有 success=true 续期。 | [i] |
| DEC-03 | anchor 各类默认 reviewAt 周期 | M1-04、M2-04 | 写入者必须显式给 reviewAt，不设默认周期。 | [i] |
| DEC-04 | 是否用连续 retrievalStrength 曲线替代仅 14/28 日期阈值 | M15-01、M15-04 | 只用 14/28 日期阈值；strength 仅排序。 | [i] |
| DEC-05 | Encounter TTL 24h、每天最多 1 个 encounter 新问题是否照用 | M15-06 | 先按 24h／每日 1 问，用日志校准。 | [i] |
| DEC-06 | self_recall 的 self_report 能否进统计，还是只作抽检／诊断 | X-02、M15-02、X-07 | 只作带抽检的观测，不作客观证明、不设硬验收。 | [i] |
| DEC-07 | 是否仍投入 tool_share 描述性埋点（已定不作验收／硬配额） | M15-04、X-07 | 可以测但不验收、不阻断；不测需明说。 | [i] |
| DEC-08 | 若 M0-06 证明确无 shared API：先 owner:desk-only 上线，还是等 fish | M15-08、M2-05 | 先只开 owner:desk，不宣称已判 shared。 | [i] |
| DEC-09 | 若 M0-07 证明确无 pre-tool hook：等 fish，还是接受 provider 自有检索通路并写明覆盖边界 | M0-07、M15-09 | 只承诺 provider 自有通路的预算／脱敏。 | [i] |

v1.1 已关闭项（高 importance cooling floor、M1 最小控制面、anchor 入口）不再列入，不重开；要推翻另开 DEC。

## 6. DoD / 不做什么

**DoD（每项任务）**

- 有实现或探针产物＋可复现的验收命令／测试名；只说“已设计”“有文档”不算 done。
- 正例、反例、权限／拒绝分支都测；写操作带审计；有指标定义的按 X-07 口径埋点。
- 依赖未满足就不开或记 `[!]`；证据回填到状态，gate 项需 lead 复核。
- 不新增设计决策：阻塞或冲突回 lead，按 DEC 拍板；不偷偷改范围、不提前领下一阶段任务。

**不做什么（硬边界）**

- 不写新设计、不重开 v1.1 已定规则（含 anchor 入口、M1 控制面、cooling floor）；不重写设计／架构文档来掩盖缺口。
- 不改 fish 插件、真实 DSH profile、真实 `memory.backend`、native 记忆、dsh-self-improved、events.jsonl 或 memsys；M0 只在隔离副本验证。
- 不写 beliefs／人格／成长账本；不调 growth_commit；不做群共享记忆、不自动改价值观或参数。
- 不把 642 tests、schema、write-service 单测、隔离 headless e2e 或文档说成完整 provider／真实写入／真实用户验收。
- M1 不做 web、decay、consolidate、transfer、Encounter、联想长期对象；M1.5 不提前实现 M2；AssociationCandidate／UnderstandingNote 不建长期表。
- 不收 `confidenceAfter` 入参；不在幂等／opKey 回执／审计里留原文；不无 tombstone 删除；不以“用户没投诉”代替 0 事故。
- 不新增 fish 定时器；不双写 memsys；不接外部向量／图服务；派生索引不能当唯一备份或第二真相源。
- 不宣称已判 shared、不宣称 fish 原生 web 工具的脱敏／预算被覆盖（除非 M0 实证）；不写“全部已保证”。
- 不用愧疚／排他／付费特权话术；不用 callback_hit 当成功验收；mode 不能扩权，主人不能伪造 curious／touch。

## next 3

- `next 1` — **M2-02**：transfer 六步（M2-01 已 [x]，可开）。
- `next 2` — **M2-05**：灰度切换与回滚（等 M0-09、M2-04）。
- `next 3` — **M2-06**：双模验收／M2 exit（等 M2-01…05、X-08）。
