# 决策台账与 v1.1 → 任务 → gate 证据索引（X-09）

> 日期：2026-12-27（20:1x Asia/Shanghai）· 任务 X-09（`../../design/associative-memory-tasks-v1.1.md:154`）
> **只回填、只索引**：不改设计／架构正文，不重写规则，不替 lead 判 gate，不移动未拍板的 DEC。
> 状态基快照：任务母表 v1.1（19:41；与 `associative-memory-tasks-v1.0.pending-update.md` 同内容）。并行 lane 之后若有新证据，**以 lead 母表为准**。
> 配套：`design/metrics-dictionary.md`（X-07）、`design/x-07-metrics-report.md`、`design/x-09-docs-report.md`。

## 1. DEC 决策台账（DEC-01…09，2026-12-29 主人拍板：全部按工程默认，`[x]` 已决）

**当前（2026-12-29 更新）：9/9 已拍板——主人指示「全默认吧，后面我去 harness 上做微调修正」：DEC-01…09 全部按“未拍板前的工程默认”执行（状态 `[x]` 已决·工程默认，日期 2026-12-29，拍板人=主人）。** 当前代码/测试行为本就按这些默认执行，**无需改实现**；以下为回填记录。后续主人在 harness 侧微调某项时，再按“拍板后回填规则”更新对应行/设计注释与证据即可。
**拍板人：主人。** lead 只登记；M0-06/M0-07 的实测事实由工程提供，不替主人决定 DEC-08/09。
**回填规则**：主人拍板后，只在设计／架构对应条款加注「DEC-xx 已决：…（日期）」并更新本表的状态/日期/证据；**不重写规则正文、不重新设计**。工程默认在拍板前照表执行；拍板后按决议改默认并写任务证据。

| ID | 待定问题 | 卡到哪（任务） | 未拍板前的工程默认（照用） | 状态 | 拍板人 |
|---|---|---|---|---|---|
| DEC-01 | confidence 的 active 阈值（工程暂用 0.7，待定）与 provisional 的 expiresAt | M1-08、M15-09 | 不自动升 active（allowActive=false）；expiresAt 留空；阈值 0.7 只是工程默认；按证据类型保守处理。 | `[x]` 已决·工程默认（2026-12-29） | 主人 |
| DEC-02 | 失败搜索（超时／403／空结果）是否算 touch | M15-02 | 不算，只留痕；只有 success=true 续期。 | `[x]` 已决·工程默认（2026-12-29） | 主人 |
| DEC-03 | anchor 各类默认 reviewAt 周期 | M1-04、M2-04 | 写入者必须显式给 reviewAt，不设默认周期。 | `[x]` 已决·工程默认（2026-12-29） | 主人 |
| DEC-04 | 是否用连续 retrievalStrength 曲线替代仅 14/28 日期阈值 | M15-01、M15-04 | 只用 14/28 日期阈值；strength 仅排序。 | `[x]` 已决·工程默认（2026-12-29） | 主人 |
| DEC-05 | Encounter TTL 24h、每天最多 1 个 encounter 新问题是否照用 | M15-06 | 先按 24h／每日 1 问，用日志校准。 | `[x]` 已决·工程默认（2026-12-29） | 主人 |
| DEC-06 | self_recall 的 self_report 能否进统计，还是只作抽检／诊断 | X-02、M15-02、X-07 | 只作带抽检的观测，不作客观证明、不设硬验收。 | `[x]` 已决·工程默认（2026-12-29） | 主人 |
| DEC-07 | 是否仍投入 tool_share 描述性埋点（已定不作验收／硬配额） | M15-04、X-07 | 可以测但不验收、不阻断；不测需明说。 | `[x]` 已决·工程默认（2026-12-29） | 主人 |
| DEC-08 | 若 M0-06 证明确无 shared API：先 owner:desk-only 上线，还是等 fish | M15-08、M2-05 | 先只开 owner:desk，不宣称已判 shared。 | `[x]` 已决·工程默认（2026-12-29） | 主人 |
| DEC-09 | 若 M0-07 证明确无 pre-tool hook：等 fish，还是接受 provider 自有检索通路并写明覆盖边界 | M0-07、M15-09 | 只承诺 provider 自有通路的预算／脱敏。 | `[x]` 已决·工程默认（2026-12-29） | 主人 |

原文逐字来源：`../../design/associative-memory-tasks-v1.1.md:166-174`（DEC 表）与 `:176`（已关闭项）。**v1.1 已关闭、不重开**（高 importance cooling floor、M1 最小控制面、anchor 入口）——要推翻另开 DEC。
本表不新增 DEC；X-07 的观察窗默认与 fixture 口径只是字典级说明，**不是 DEC**。

**拍板回填记录（2026-12-29）**：主人明确「全默认吧，后面我去 harness 上做微调修正」——DEC-01…09 全部采用上表“未拍板前的工程默认”（0.7 工程阈值/allowActive=false/expiresAt 空；失败搜索不算 touch；anchor 写者显式 reviewAt；只用 14/28 日期阈值；Encounter TTL 24h/每日 1 问；self_report 仅抽检观测；tool_share 可测不验收；无 shared 读数时先 owner:desk-only；无 pre-tool hook 时只承诺 provider 自有检索通路）。**不重写设计/架构规则正文**（设计 §12 仅加注）；代码/测试无需改动；主人在 harness 侧微调后另行回填。

## 2. v1.1 条款 → 任务 → gate 证据（短索引）

原文：设计 `../../design/associative-memory-design-v1.0.md`、架构 `../../design/associative-memory-architecture-v1.0.md`。各行只是定位，验收结论以 gate 报告原文为准（见 §3）。

| v1.1 条款 | 主要任务 | 证据入口（test / gate matrix / report） | 本地/隔离状态 |
|---|---|---|---|
| I1 好奇硬门：`curious===true` 且 `herWords` 非空；skip/park/retry 不否决 | M0-01、M1-04、M15-11 | `test/write-gates.test.mjs`; M1 矩阵 `M1-04-01..07`；M15 矩阵架构验收 #2 | PASS（owner:desk 隔离层） |
| I1 / A1 anchor 第二入口：不要求 curious、不计好奇统计、必须 sourceRef/ownerConfirmed/reviewAt | M1-04、M2-04 | write-gates / write-service 测试；M1 矩阵 `M1-04-*`；`m2-04-settings-report.md`（后端口 anchorReviewQueue） | PASS（本地）；review 队列只有后端，无真实 UI |
| I2 14/28 降级、importance cooling floor、只降不升 | M15-01 | `test/curiosity-decay.test.mjs` 21、bug-hunt-m15-01 4；M15 矩阵 `M15-01-01..09` | PASS（本地） |
| I3 touch 只算她自己；注入不续期；self_recall 自评需抽检 | M15-02、M1-05 | `test/touch-service.test.mjs`（含 `:819-866` 50 次注入零改动）；M15 矩阵 `M15-02-*`、`M15-11-*`；架构验收 #1 | PASS（本地）；`self_report` 不是客观证明（DEC-06） |
| I4 好奇不等于真相：服务端 confidence、证据账本、矛盾挂起 / supersede | M1-08、M15-09、M15-10、M15-03 | `test/confidence.test.mjs` 35、`test/inquiry-service.test.mjs` 15、`test/contradiction-service.test.mjs` 21、evidence-lifecycle 12；M15 矩阵 `M15-09/10-*` | PASS（本地）；真实 web 通路未验（G2） |
| I5 排序看 learning progress / information gain，不用 raw novelty；硬预算 | M15-04、M15-09 | `test/recall-router.test.mjs` 15、inquiry-service 15；M15 矩阵 `M15-04-*`、`M15-09-*` | PASS（本地） |
| I6 私有／可审／可删；DoNotMention 全路径；forget 不复活 | M1-03、M1-05、M1-06、M1-07、M15-07、M2-03 | `provider-session-gate.test.mjs`、`dnm-fullpath.test.mjs` 11、`cleanup.test.mjs` 16、`cleanup-wiring.test.mjs` 2；M15 矩阵 `M15-07-*`、架构验收 #4 | PASS（本地）；只能 owner:desk-only fallback，**不得称已判 shared** |
| §4.4 联想支路：一步扩散、当轮 trace、不自动写长期 | M15-05 | `test/association-service.test.mjs` 18、bug-hunt-m15-05 5；M15 矩阵 `M15-05-*` | PASS（本地） |
| §4.5 双模：mode 只改排序／配额／口吻、不扩权；task callback=0；tool_share 只描述性 | M15-04、X-07 | `test/recall-router.test.mjs` 15；M15 矩阵 `M15-04-*`；`design/metrics-dictionary.md` §3.16 | PASS（本地）；tool_share 纯函数有、未接事件；不是硬验收 |
| §4.6 邂逅：TTL、只有 curious 才开题、每日 1 问、没 spark 过期不算成功 | M15-06 | `test/encounter-service.test.mjs` 26；M15 矩阵 `M15-06-*`；架构验收 #6 | PASS（本地）；DEC-05 未拍板 |
| §7 事务 / opKey / 幂等 / 索引水位与重建 | M1-02、M15-03 | `test/repository.test.mjs` 15、`test/idempotency.test.mjs` 18、`test/indexer.test.mjs` 10；M15 矩阵 `M15-03-*`、架构验收 #3 | PASS（本地） |
| §8 安全治理：Session Gate、敏感卡、控制面、DNM、shared fallback | M1-03、M1-06、M1-07、M15-08、M0-06、M0-07 | `test/provider-session-gate.test.mjs`、`test/control-service.test.mjs` 10、`test/sensitive-card*.test.mjs`、`test/shared-policy.test.mjs` 12；M15 矩阵 `M15-08-*` | PASS（本地隔离）；M0-06/07 未完成；真实 host/shared/pre-tool 未验 |
| §10 可观测性：指标名 / 分母 / 窗口 / 判定者；不把观察当硬验收 | X-07 | `design/metrics-dictionary.md`、`src/telemetry/metrics.mjs`、`src/telemetry/collector.mjs`、`test/metrics-fixture.test.mjs`（17）、`test/telemetry-wiring.test.mjs`（8） | 第三/四轮生产埋点**部分接入**：`wiring` 16 个 `PARTIAL` + 3 个 `NOT_WIRED`；per-owner collector；显式 sessionId 的 gated `handle.internal.metrics`；增量 lifetime 聚合（recall distinct cap 256、无无界 key map）；真实 write/recall/projection/touch/decay/DNM/encounter/contradiction/callback_said/forget_cleanup 事件；第四轮 readouts（provenanceCoverage/anchorStats/index）；字典 §5 事件表、§6 未补。仍不硬验收，待 lead 复核 |
| §11 演进：M0 → M1 → M1.5 → M2 的 gate 与退出条件 | M1-09、M15-11、M0-09、M2-06 | 见 §3 gate 表 | M1 PASS（隔离实现层）；M15-11 PASS（本地）；**M0 / M2 gate 未过** |
| 外审 v1.0 P0/P1 处置（设计已回 ≠ 关闭） | X-01…X-06（`[~]`）、X-08 | 任务 v1.1 `:146-153`；X-01…06 仍写「设计已回」 | 仍 `[~]`；本台账不替它们判定关闭 |

## 3. Gate / probe 证据挂回（不改 gate 报告）

> 数字是该 gate 的**冻结快照**，不是当前计数（当前 `npm test` 以 lead/最新报告为准；X-07 交付后的当次实跑见 `x-07-metrics-report.md`）。**M0 gate 仍未过**；M1/M15 的 PASS 都只是本地／隔离实现层，**不得说成实机接入或灰度**。

| Gate | 结论（原文） | 冻结快照 | 报告 | 矩阵 | 证据 JSON | 复现入口 | 残余边界 |
|---|---|---|---|---|---|---|---|
| **M1-09 / M1 gate** | PASS（M1 owner:desk 隔离实现层）；M1-09 gate 关闭（C1 关闭） | 361/361；矩阵 61 PASS / 1 NOT_VERIFIED / 1 GATE_PENDING / 0 GAP | `design/m1-gate-report.md` | `design/m1-acceptance-matrix.csv` | `design/m1-gate-evidence.json` | `test/m1-exit.e2e.test.mjs`（1 test / 337 assert）；`scripts/m1-exit-harness.mjs`；`npm test` | 真实 DSH／fish host、真实 prompt 消费、默认 native 的 committed 断言未验；M0 gate 未过。旧 round1 repro / `test:isolated` 注记仍在 |
| **M15-11 / M1.5 gate** | PASS（M1.5 本地／隔离实现层）；M15-11 gate 关闭（本地／隔离） | 614/614；矩阵 77 PASS / 8 NOT_VERIFIED / 1 GATE_PENDING / 0 GAP | `design/m15-gate-report.md` | `design/m15-acceptance-matrix.csv` | `design/m15-gate-evidence.json` | `test/m15-exit.e2e.test.mjs`（4 tests）；`test/m15-gaps-provider-wiring.test.mjs`；`design/m15-gap-review-repro.mjs`；`design/m15-gap-review-replay-repro.mjs` | G2 真 host/shared/pre-tool/web transport 未验；G4 sqlite-vec 可用路径、reviewAt 队列（现仅 M2-04 后端）、tone/tool 未接；B3 lazy 维护口径；M0 gate 仍未过 |
| **M0 gate** | **未过（没有 gate PASS）**；M0-05 `[~]`，M0-06…09 `[ ]`（19:41 快照） | 隔离 headless / fake provider 部分探针；不是 gate 结论 | — | — | `.isolated/REPORT.md`（M0-04 隔离 e2e）；`.isolated/m0-05/REPORT.md`、`.isolated/m0-05/m0-05-report.json` | `.isolated/run-e2e.ps1`、`.isolated/probe-memory-provider.mjs` | 真实 host/注册、shared/generation、pre-tool、真实 write/update/consolidate 签名、owner confirm UI 未验；**未冻结不得真实接入/切换 backend** |
| **M2 gate** | **未开／未过**（没有 M2-06 exit 报告） | M2-01 `[x]`、M2-03 `[x]`、M2-04 `[~]`（后端 settings/audit 完成，无真实 UI）、M2-02 `[ ]`、M2-05 `[ ]`、M2-06 `[ ]`（19:41 快照） | `design/m2-01-consolidate-report.md`、`design/m2-03-cleanup-report.md`、`design/m2-04-settings-report.md` | — | — | `test/consolidate-provider-wiring.test.mjs`、`test/cleanup-wiring.test.mjs`、`test/settings-service.test.mjs` | 等 M0-09、M2-04 UI、M2-02 transfer、X-08；M2 仅隔离/本地可继续 |

**其它证据挂点**：
- 独立 review：`design/m15-gap-review.md`、`design/m15-round3-review.md`、`design/m15-wave-review.md`、`design/m1-round2-review.md`、`design/bug-hunt-*.md`（各轮 bug hunt）。
- 设计／审计上游：`../../design/associative-memory-external-audit-v1.0.md`（P0/P1 原文）、`../../design/associative-memory-design-v1.0.md`（§9 评估 / §12 待拍板）、`../../design/associative-memory-architecture-v1.0.md`（§10 可观测性 / 验收）。
- 任务母表：`../../design/associative-memory-tasks-v1.1.md`（= 19:41 `pending-update`；本台账不覆盖它）。

## 4. 任务 ID 覆盖索引（45 个编号行，快照 19:41）

> 逐 ID 点名，只为「任务 ID 全覆盖」；状态与证据原文在任务母表。`X-07`/`X-09` 是本次交付项，**待 lead 复核**，本台账不写 `[x]`。

- **M0（9）**：M0-01 `[x]` · M0-02 `[x]` · M0-03 `[x]` · M0-04 `[x]` · M0-05 `[~]` · M0-06 `[ ]` · M0-07 `[ ]` · M0-08 `[ ]` · M0-09 `[ ]`。证据：`../../design/associative-memory-tasks-v1.1.md:90-98`；`.isolated/REPORT.md`、`.isolated/m0-05/REPORT.md`。
- **M1（10，含 C1）**：M1-01…M1-08 `[x]` · M1-09 `[x]` · M1-09-C1 `[x]`。证据：M1 矩阵 + `design/m1-gate-report.md`；`test/m1-exit.e2e.test.mjs`。
- **M1.5（11）**：M15-01…M15-11 全部 `[x]`。证据：M15 矩阵 + `design/m15-gate-report.md`。
- **M2（6）**：M2-01 `[x]` · M2-02 `[ ]` · M2-03 `[x]` · M2-04 `[~]` · M2-05 `[ ]` · M2-06 `[ ]`。证据：§3 的 M2 行 + 三份 m2 report。
- **X（9）**：X-01 `[~]`（closure 报告 21:15 已改判 CLOSED，待 lead 回填）· X-02 `[~]` · X-03 `[~]` · X-04 `[~]` · X-05 `[~]` · X-06 `[~]`（X-02…06 仍「设计已回」；X-04/X-05 closure 报告 20:24 已 CLOSED，待 lead 回填）· X-07 本次交付（字典+事件契约+fixture+生产埋点 **PARTIAL：8 PARTIAL / 11 NOT_WIRED**；待 lead 判）· X-08 `[ ]`（用户研究未做）· X-09 本次交付（本台账；待 lead 复核）。原文：`../../design/associative-memory-tasks-v1.1.md:146-154`。

**X-07 / X-09 交付边界**：X-07 只落 `design/metrics-dictionary.md`、`src/telemetry/metrics.mjs`、`test/metrics-fixture.test.mjs`、`design/x-07-metrics-report.md`；**没有**改 production 逻辑、没有真实埋点／网络。X-09 只落本文件+`design/x-09-docs-report.md`，并更新 README 计数（实测）。是否把这两行改 `[x]` 由 lead 按各自 DoD 判。

## 5. 缺口一眼看板（不新增范围）

- **未拍板**：DEC-01…09 全部 `[i]`（9 项）；DEC-06 影响 touch_attestation / self_recall 口径，DEC-07 影响 tool_share 是否投入；未拍板前按 §1 工程默认。
- **未验**：M0 gate（真实 host/shared/pre-tool/真实签名/owner confirm UI）；sqlite-vec 可用路径；reviewAt 队列只有后端口；tone/tool 白名单；真实 web transport。
- **未做**：X-08 用户研究（所以 `dependency_autonomy` 仅 schema，无数据）；X-01…06 仍「设计已回」待关闭证据；M2-02/M2-05/M2-06。
- **X-01 closure 21:15 收口（历史：20:24 曾改 PARTIAL）**：x-audit-closure 组补了 `handle.update` pin/unpin 与 safety notice→ack→revoke（3 条真 SQLite 测试）后，`design/x-audit-closure-report.md` 已改判 **CLOSED**；X-04/X-05 维持 CLOSED。本台账没有改任务母表状态（快照仍 `[~]`），由 lead 复核回填；本台账不自行判定关闭。详见 `design/x-09-docs-report.md` §5。
- **X-07 接入更正（第三轮 + 2026-12-28 第四轮 + 21:52 BH-X2 修正）**：生产埋点**部分接入**——`src/telemetry/collector.mjs`（**per-owner** in-memory）+ `handle.internal.metrics`（必须显式 sessionId；gated）+ 真实 write/recall/projection/touch/decay/DNM/encounter/contradiction/callback_said/forget_cleanup 事件；第四轮补 8 个原 NOT_WIRED：callback_said/hit、provenance_coverage、deletion_residual、index_lag/retry、anchor_stats、tool_share；`wiring` 16 个 `PARTIAL`、3 个 `NOT_WIRED`（encounter_distraction_rate、touch_side_effects、dependency_autonomy）。BH-X2：anchorStats 只认当前 review 周期并过滤 forgotten/retracted/superseded/tombstoned；deletionResidual 的活记录只读 probe 不发 forget_cleanup。全量 724/724 绿。字典 §5 事件表、§6 未补。50 次注入用真 provider 路径；validator 白名单；非 slug opKey 哈希 join id；counts/summary=lifetime。详见 `design/x-07-metrics-report.md`。
- **本次没做**：不改 gate 状态、不改 task 状态、不改设计／架构正文、不重写规则；不把观察指标当硬验收。

**验证口径**：本台账的 ID、DEC 原文与数字逐项对照 `../../design/associative-memory-tasks-v1.1.md`（19:41 快照）；gate 数字对照三份 gate 报告/矩阵/证据 JSON（§3）。详细验证与实际命令见 `design/x-09-docs-report.md`。
