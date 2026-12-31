# X-06 — 外审 P1 组逐项矩阵（本地可做部分）

> 日期：2026-12-28（Asia/Shanghai）· x-audit-closure-builder
> 任务行：`../../design/associative-memory-tasks-v1.1.md` X-06（外审 P1 组关闭或列已知限制）。
> 上游原文：`../../design/associative-memory-external-audit-v1.0.md` §P1（L59-67）；
> 证据依据：M1-08 / M15-01 / M15-04 / X-07 / M0-06…09 / X-08 的**当前**报告与代码（本文件末尾列）。
>
> **2026-12-28 21:52 更正**：X-07 第四轮已把 8 个原 `NOT_WIRED` 接入；**当前
> 16 PARTIAL / 3 NOT_WIRED**（余 `encounter_distraction_rate`、`touch_side_effects`、
> `dependency_autonomy`）。下方 `tool_share` / `callback_said` / `callback_hit` 的旧“未接”
> 表述已改；`METRIC_DICTIONARY[*].wiring` 是事实源。
>
> **2026-12-29 22:50 更新**：M0-06/07/08/09 已 `[x]`（M0-09 裁决 STOP；M0-05 仍 `[~]`），
> X-08 已 `[~]`（方案+采样工具+隔离干跑；真人数据未做）。故 #4 契约→CLOSED、#7 依自主→PARTIAL。
>
> **2026-12-29 23:05 更新（X-07 第五轮后）**：X-07 wiring 已到 **18 PARTIAL / 1 NOT_WIRED**
> （`encounter_distraction_rate`、`touch_side_effects` 接入；余 `dependency_autonomy` 等 X-08；
> 见 `x-07-metrics-closure-report.md`＋`test/x07-metrics-closure.test.mjs` 5 测）。因此 #2 的
> tool_share 来自真实 summary 的那部分仍只是 PARTIAL（**未做 7 天窗、纯描述、不硬验收**）；
> #3 三条派生视图**仍未实装**（若要做须另立任务：来源/刷新/重建/无写入入口）；
> #6 callback_hit 仍是 `record_understanding` 自报 followed、只诊断；#7 仍等 X-08 真人数据。
> **X-06 总体仍 PARTIAL/`[~]`，不自行关闭；等 X-08 回填后复核。**
>
> **2026-12-29 23:2x 收口更新（`x-06-p1-closure-report.md`）**：#2 tool_share 加 **7 天 UTC 滚动窗**
> （`summary.toolShare.window7d`，`test/x06-tool-share-window.test.mjs` 3 测；仍描述性、不硬验收）；#3 三张
> 只读派生视图**本地实装**（`src/services/derived-views.mjs`＋gated `handle.internal.views`；`test/x06-derived-views.test.mjs` 5 测；
> 无写入入口、不落库、不编造 tone/mood/topic）。故 **#2、#3 → CLOSED（本地）**；#6/#7 仍 PARTIAL。
>
> **X-06 总体：仍 PARTIAL/`[~]`（不自行关闭 #6/#7/待主人项）。** 逐项 **CLOSED 5（#1/#2/#3/#4/#5）·
> PARTIAL 2（#6/#7）· 外等 0**。不把观察指标当硬验收，不把缺证据的项写成已关。

## 0. 一眼结论

| # | 外审 P1 项 | 状态 | 一句话 |
|---|---|---|---|
| 1 | confidence 可被抬高 | **CLOSED**（机制）；阈值 DEC-01 待主人 | 服务端算分、拒客户端 confidence/confidenceAfter、attestation/证据分层有 35 测；0.7 active 阈值仍是工程默认 |
| 2 | “1/3 工具化”不可证伪 → tool_share | **CLOSED（本地，描述性）** | `describeModeShare` 只描述、不配额/不阻断有测；X-07 已接 `summary.toolShare`；**`summary.toolShare.window7d` 7 天 UTC 滚动窗**（日桶有界 31、锚点=collector now 或最新事件日）；仍描述性、不硬验收、DEC-07 待主人；`x-06-p1-closure-report.md`＋3 测 |
| 3 | 派生层无来源 → RelationshipState / FeelingNote / ConcernState | **CLOSED（本地只读重建）** | `src/services/derived-views.mjs` 三张只读视图（纯函数、确定性、不落库、无独立写入入口）；`handle.internal.views.{snapshot,rebuild,derived}` gated（显式 sessionId + Session Gate）；tone/boundaries/mood/topic 无结构化来源保持 null/[] 不编造；未接 Recall/Projection 排序；`x-06-p1-closure-report.md`＋5 测 |
| 4 | 契约过度声明（M0-05/06/07/08/09） | **CLOSED**（本地，12-29） | M0-06/07/08/09 `[x]`、M0-05 `[~]`；M0-09 STOP；write/update/consolidate **无 fish 调用点→未证实**，provider 自定义签名已冻结（`m0-08-frozen-20261229`），不再称“已实测” |
| 5 | 年度人情记忆会被降级 → floor | **CLOSED**（本地机制） | importance≥0.8 默认止于 cooling；anchor 不进 14/28，`key_date` 走 reviewAt；DEC-03 默认周期仍 `[i]` |
| 6 | callback_hit / 算计感 | **PARTIAL** | X-07 已接 callback_said/hit（当前 18 PARTIAL 之一；hit=followed 是自报，不是用户标注）；仍只诊断；task callback=0、mixed/companion≤1 有测；禁操控话术仅设计边界 |
| 7 | 依赖 / 自主没有落到验收 | **PARTIAL**（X-08 `[~]`） | X-08 方案＋`x08-sampling` 8 测＋隔离干跑已交；`dependency_autonomy` 仍 NOT_WIRED，真人 30 天回访/问卷/盲评未做 |

**合计（2026-12-29 23:2x 更新）：CLOSED 5（#1/#2/#3/#4/#5） · PARTIAL 2（#6/#7） · 外等 0。**
所以 X-06 仍只能 **PARTIAL/`[~]`**（#6 callback_hit 自报/只诊断；#7 等 X-08 真人数据；不自行关闭待主人项）。
**注：X-07 wiring 当前 18 PARTIAL / 1 NOT_WIRED；余 `dependency_autonomy` 等 X-08。**

## 1. confidence — CLOSED（机制）

外审原文：设计收 `confidenceAfter?` 入参，Evidence.kind 含自述/记忆；应由**服务端算
confidence**，分开“来源”与“证明力”，自述只证明她说过；active 阈值须在 M1 前定。

- **服务端计算**：`src/services/confidence.mjs` 的 `computeConfidence` 按证据种类/去重给分；
  `write-service.mjs` 在写 `am_record` 前调策略；`confidence` / `confidenceAfter` /
  `recommendedState` 的 caller 输入被拒或忽略（`test/write-service.test.mjs` 的
  “client-supplied confidence…”/“record_anchor: client-supplied…”；`test/confidence.test.mjs`
  35/35）。
- **证据强度分开**：`test/confidence.test.mjs` 的 0.3/0.5/0.7 基线：
  `said`（自述）只算 attestation、不抬 active；`memory` 自引永不计分；只有
  `snapshot_verified` 才按外部证据；`importance`/`curiosity`/`credibility` 不能抬
  confidence（`test/confidence.test.mjs:73-440` 多条）；去重不让人重复加权。
- **allowActive 默认 false**（DEC-01 工程默认）：`computeConfidence` 只有显式 allowActive
  才可能推荐 active；`write-service` 还会在边界拒绝策略越权
  （`test/write-service.test.mjs:1225`；`confidence.test.mjs` active opt-in）。
- **遗留**：active 阈值 0.7 / provisional 的 expiresAt 仍是 DEC-01 `[i]`（工程默认，非
  主人拍板）；置信是规则分不是校准概率。**不**把服务端计算说成“客观可信度”。

## 2. tool_share — PARTIAL

外审原文：“约 1/3 工具化”不可证伪（无单位/分母/窗口/判定者）；`tool_share` 不得逼出
凑比例的主动找活。

- **已做**：`src/services/mode-router.mjs:162` `describeModeShare(turns)`：只统计她的
  self-initiated mode tag；`userRequested:true` 排除；返回 `{total,task,companion,mixed,
  taskShare,target:0.33,descriptiveOnly:true}`；**无配额、无阻断、不影响路由**
  （`test/recall-router.test.mjs:168` “describeModeShare is descriptive only…”）。
  M15-04 当时只交纯函数统计；第四轮 X-07 已补 `summary.toolShare`（见下）。
- **口径**：`design/metrics-dictionary.md` 的 `tool_share` 已写 unit/分母/窗口/判定者（描述性
  观察，不硬验收）；`METRIC_DICTIONARY.tool_share.wiring = PARTIAL`（第四轮已接）。
- **已接（X-07 第四轮）**：`summary.toolShare` 来自 `mode_route`（尊重 selfInitiated/
  userRequested）；`test/telemetry-wiring.test.mjs` 8/8 有 `tool_share` 的实路径测试。
- **仍 PARTIAL 的缺口**：未做 7 天窗（X-07 report 明说）；只要描述，不硬验收；
  `tool_share_target≈0.33` 只是软目标，不可作验收。DEC-07 仍 `[i]`。

## 3. 派生层（RelationshipState / FeelingNote / ConcernState）— PARTIAL（未实装）

外审原文：架构 §3.1 的 RelationshipState / FeelingNote / ConcernState 没有设计定义、来源
字段、刷新与重建者；`am_record` 还漏 domain / valid_from / valid_to。要么先删，要么写清只读
物化视图的来源与重建。

- **设计已回（v1.1）**：`../../design/associative-memory-architecture-v1.0.md` 已把三者写成
  **只读物化视图**：RelationshipState（shared/preference 记录重建）、FeelingNote（shared/
  self episodic）、ConcernState（open/parked 问题 + 未解矛盾），无独立写入口、可重建、
  不是第二真相源；`am_record` 的 domain / valid_from / valid_to 也在 m1 schema / design 中
  （`src/storage/repository.mjs` 的 record 列有 domain/validFrom/validTo）。
- **实现现状**：全 `src/` 与 `test/` 搜索 **没有** RelationshipState/FeelingNote/ConcernState
  的实现、调用、store 或测试；`M15-04` 报告 §未解第 5 条明确“本轮没有新增可重建视图（route
  trace 只在 recall 返回值里，turn 级不落库）”。唯一落地的派生结构是 `record_index_fts`
  （indexer 可从 canonical 全量 rebuild，`test/indexer.test.mjs`）。
- **结论**：设计口径已修；**实现/测试没有交付**，所以不是 CLOSED。当前没有这三张视图，
  也就没有第二真相源可造假；若要做，另立任务（来源、刷新、重建、无写入入口）。不要写
  “派生视图只读可重建已实现”。

## 4. 契约过度声明（M0-05 / M0-06 / M0-07 / M0-08 / M0-09）— CLOSED（本地，12-29）

外审原文：fish 1.3.5 没有 write/update/consolidate 调用点，M0 不能从 fish 实测其签名；
初次 bindSession 不带 projection、handle.manifest 又没在兼容检查里、status 读；provider 需
在 handle 上带 manifest，write/update 入参由 provider 自定义并冻结。

- **2026-12-29 状态**：M0-06 `[x]`（`design/m0-06-shared-report.md`，6 测）、M0-07 `[x]`
  （`design/m0-07-pretool-report.md`，4 测）、M0-08 `[x]`（`design/m0-08-signatures-report.md`，
  7 测）、M0-09 `[x]`（`design/m0-09-stopgo-report.md`）已完成；M0-05 仍 `[~]`（隔离 host
  bind/projection/wake/release 已复验；真 fish `index.js.apply` / 真实 UI 未验）。
- **M0-09 裁决 STOP（NO-GO）**：真实 M1 接入、`memory.backend` 切换、灰度仍不允许；
  只继续本地/隔离层。
- **M0-08 的结论（关键）**：fish 1.3.5 只对 handle 的 11 方法做 `typeof` 存在性检查，
  实际调用 8 个 handle 方法 + 6 个 transfer 方法 + 读 manifest；`write` / `update` /
  `consolidate` **无任何 fish 调用点 → 真实入参/返回“未证实”**，按 provider 自定义签名
  冻结；`fixtures/contract-vector.json` version `m0-08-frozen-20261229`，
  `test/m0-08-signatures-probe.test.mjs` 7 测做源码漂移检测。因此不再有“已按 fish 真实
  签名验证”的过度声明，只能说“未证实＋自定义冻结”。
- **局部已补**：`handle.manifest`/`status` 已有（`test/provider-handle.test.mjs` 检查 11 个
  handle 方法与 manifest）；`test/contract.test.mjs` 只是形状兼容，不是真实注册成功；
  `handle.update` 只对 anchor pin/unpin 最小面开放，其它 update 载荷 INVALID。
- **仍未验（不得说已验）**：真 fish `index.js.apply` 完整加载 / 真实设置页 UI / M0-04
  unregister / shared 真实切换撤权 / `write/update/consolidate` 的 fish 真实语义。

## 5. 年度人情记忆 floor — CLOSED（本地机制）

外审原文：生日一年一次，写入后已 dormant；应有 importance floor 或按类型免降级时钟
（日期、承诺、重要事件），用户确认/被用可续期。

- **importance floor**：`src/services/curiosity-decay.mjs` 默认 `DEFAULT_COOLING_FLOOR=0.8`；
  importance ≥0.8 的 curiosity 记录只降到 cooling，不到 dormant
  （`test/curiosity-decay.test.mjs:386` “0.79 reaches dormant, 0.8 and 1.0 stop at cooling”；
  配置可关 / threshold 可配）。
- **按类型免降级**：anchor 完全不参加 14/28（`test/curiosity-decay.test.mjs:333`；
  `test/lifecycle.test.mjs:312/:682`）；六类 anchor 含 `key_date`（生日/纪念日）、
  `commitment`、`safety`；anchor 按 `reviewAt` 进入复核队列，可 renew/retract/delete
  （`test/settings-service.test.mjs:498/:906`）。
- **遗留**：各类默认 reviewAt 周期 DEC-03 仍 `[i]`（写入者必须显式给）；floor 是工程
  默认不是实测阈值；anchor/floor 都只对本地 entry 生效，没接真实 fish 数据。

## 6. callback_hit / 关系算计感 — PARTIAL

外审原文：callback_hit 会被当成功指标；没有禁止愧疚、排他、付费特权的条款；主动关心日上限/
静默时段/默认关闭未写全。应把 callback_hit 只作诊断、禁操控式话术、关系注记可更正。

- **callback 只诊断**：`src/telemetry/metrics.mjs:499` `callbackFunnel` 的
  `hit = hits / evaluated` 只对“已说出的 callback + 布尔标注”计；**dropped 不进分母**、
  awaiting 单列；`callback_hit` 字典标注“仅诊断，不硬验收”
  （`design/metrics-dictionary.md`；`test/metrics-fixture.test.mjs:283`）。
  `test/metrics-fixture.test.mjs:283` 的 fixture 覆盖 dropped/重复/unknown。
- **配额边界**：`src/services/projection.mjs:458` task callback=0、mixed/companion 每轮
  最多 1；`test/recall-router.test.mjs:445` 有测。callback 只是本轮候选，不写长期。
- **已接（X-07 第四轮，16 PARTIAL 之一）**：`handle.internal.recordUnderstanding` 成功 →
  `callback_said`（`callbackId, hit = status === 'followed'`）；`summary.callbacks`
  （said/evaluated/hits/awaiting/hitRate）由 `callback_said` 聚合。`callback_said` /
  `callback_hit` 的 wiring 均 **PARTIAL**，不是旧快照的 NOT_WIRED。
- **仍 PARTIAL 的缺口**：`callback_hit` 的 hit 是 **self-report `followed`**（她这样答，
  不是 post-output trace / owner 标注）；没有用户标注或抽样；`callback_said`/`hit` 只在
  `record_understanding` 成功路径发。**“禁操控话术”**（愧疚/排他/付费解锁等）目前是设计条款
  （`../../design/associative-memory-design-v1.0.md:507`）与 X-08 观察，没有代码检测或测试强制。
  日上限/静默时段/默认关闭未在代码里完整落地（本轮没新增）。关系注记“可更正”未实现
  （派生视图本身也没实装，见 #3）。
- **所以**：诊断口径和 callback 配额可算 CLOSED 的一部分，但整条 “callback_hit / 算计感”
  仍只能 PARTIAL（wiring 已进，但 hit 只是自报、操控话术无强制）。

## 7. 依赖 / 自主 — PARTIAL（X-08 `[~]`，2026-12-29）

外审原文：体验指标主要是召回/复活/callback_hit，30 天回访没有问“是否更离不开她/是否少找
真人”；加“为什么记得”的说明、一键暂停、依赖/自主量表。

- **已有可测控件**：why remembered（`test/control-service.test.mjs:582`；X-01 报告）、
  单条 pause / resume 与全局 pause（`test/control-service.test.mjs:318/:661`；
  `test/settings-service.test.mjs:446`）；DNM/删除也在。它们是“能否暂停/拒绝”的本地证据。
- **X-08 已有（12-29，`[~]`）**：`design/x-08-user-study-plan.md`（H1–H6、知情/停损/
  样本）、`src/services/x08-sampling.mjs`＋`test/x08-sampling.test.mjs` **8 测**（自动写入
  20/answered 10 盲评包、self_recall 包剥 opKey、四选标签＋Wilson CI、依赖/自主问卷
  schema 与分波汇总、空输入不伪造）、`scripts/x08-sample.mjs`（只读 SQLite）、
  `.isolated/x-08/` 隔离干跑（3 自动写入＋1 answered＋2 self_recall touch；5% 抽到 0 属正常，
  rate=1 演示 sampled 2）。`dependency_autonomy` 仍 NOT_WIRED（无真实数据）。
- **仍未做（所以 PARTIAL）**：30 天回访、主人盲评 20+10、问卷填写、真实抽检标签；
  需要真人；M0-09 STOP 未解除前不在真实库运行。少找真人/是否更依赖等观察均尚未发生。
- **结论**：X-08 `[~]`，本项 **PARTIAL**；不能宣称依赖/自主已验收，也不能拿
  `tool_share`/callback 观察代替。

## 8. 汇总与不可说的话

- **可以关的（本地证据）**：#1 confidence 服务端计算、#4 契约边界（M0-06/07/08/09 已
  `[x]`，M0-09 STOP；M0-05 仍 `[~]`）、#5 importance floor / anchor；DEC-01/03 的阈值与
  默认周期仍待主人（工程默认继续）。
- **仍 PARTIAL**：#2 tool_share（纯函数＋summary.toolShare 已接，未做7天窗、只描述）；
  #3 三条派生视图（设计有口径，代码未实装）；#6 callback_hit/算计感（callback_said/hit
  已接但 hit 是自报；禁操控无强制）；#7 依赖/自主（X-08 `[~]`：方案+8测+隔离干跑已交，
  真人数据未做）。
- **外等**：0 项（原 #4 已随 M0-08/09 关闭；#7 随 X-08 `[~]` 转 PARTIAL）。
- **不要说的话**：不要把 `confidence` 说成“客观校准概率”；不要把 `tool_share` 当配额；
  不要说派生视图已实现；不要说 M0 gate/真实签名已验；不要把 `callback_hit` 当成功验收；
  不要把 `dependency_autonomy` 的 schema 当数据；M0-09 是 STOP，不能称真实接入已放行。

## 9. 证据索引（逐文件，可复跑）

| 项 | 主要文件 / 测试 |
|---|---|
| confidence | `src/services/confidence.mjs`；`test/confidence.test.mjs` 35；`test/write-service.test.mjs` “client-supplied confidence/confidenceAfter” 两条；DEC-01 |
| tool_share | `src/services/mode-router.mjs:162` `describeModeShare`；`test/recall-router.test.mjs:168`；`design/m15-04-recall-router-report.md` §未解；`design/metrics-dictionary.md` `tool_share`；X-07 report（第四轮 `summary.toolShare`，PARTIAL）；`test/telemetry-wiring.test.mjs` 8/8 |
| 派生层 | `../../design/associative-memory-architecture-v1.0.md` §3.1 三张只读视图；全 src/test 无实现；`design/m15-04-recall-router-report.md` §未解 5；`test/indexer.test.mjs` 可 rebuild FTS |
| 契约 | 任务表 M0-06/07/08/09 `[x]`、M0-05 `[~]`；`design/m0-06-shared-report.md`、`m0-07-pretool-report.md`、`m0-08-signatures-report.md`（7测）、`m0-09-stopgo-report.md`（STOP）；`fixtures/contract-vector.json`（`m0-08-frozen-20261229`）；`test/provider-handle.test.mjs` manifest/11 方法；`test/contract.test.mjs` 只是形状 |
| floor | `src/services/curiosity-decay.mjs` `DEFAULT_COOLING_FLOOR`；`test/curiosity-decay.test.mjs:386/:333`；`test/lifecycle.test.mjs:312/:682`；anchor 复核 `test/settings-service.test.mjs:498`；DEC-03 |
| callback | `src/telemetry/metrics.mjs:499` `callbackFunnel`；`test/metrics-fixture.test.mjs:283`；`src/services/projection.mjs:458`；`test/recall-router.test.mjs:445`；X-07 report（第四轮 callback_said/hit → PARTIAL）；设计 `:507` 禁操控仅条款 |
| 依自主 | 任务表 X-08 `[~]`；`design/x-08-user-study-plan.md`；`src/services/x08-sampling.mjs`＋`test/x08-sampling.test.mjs` 8 测；`scripts/x08-sample.mjs`；`.isolated/x-08/` 干跑；`dependency_autonomy` 仍 NOT_WIRED；`test/control-service.test.mjs:318/:661` pause/global pause |

复跑（本地）：

```powershell
node --test --test-concurrency=1 --test-isolation=none test/confidence.test.mjs      # 35
node --test --test-concurrency=1 --test-isolation=none test/recall-router.test.mjs   # 15
node --test --test-concurrency=1 --test-isolation=none test/curiosity-decay.test.mjs # 21
node --test --test-concurrency=1 --test-isolation=none test/metrics-fixture.test.mjs  # 17
node --test --test-concurrency=1 --test-isolation=none test/telemetry-wiring.test.mjs # 8
```
