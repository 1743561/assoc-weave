# X-09 报告 — 决策台账与 v1.1 文档追溯

> 2026-12-27 · 任务原文 `../../design/associative-memory-tasks-v1.1.md:154` · 只回填、只索引，不改设计／架构正文，不替 lead 判 gate。
> 结论：**决策台账 + v1.1 条款→任务→gate 证据索引已交**；DEC 状态未移动（9/9 仍 `[i]`），任务／gate 状态未改。

## 1. 交付物

| 文件 | 内容 |
|---|---|
| `design/decision-ledger.md`（新） | §1 DEC-01…09 台账（状态／卡到哪／未拍板工程默认／谁拍板）；§2 v1.1 条款→任务→证据短索引（15 行）；§3 M1/M15 gate 证据挂回 + M0/M2 未过边界 + 其它证据挂点；§4 任务 ID 覆盖索引；§5 缺口看板。 |
| `design/x-09-docs-report.md` | 本报告。 |
| `README.md` | 追加 X-07/X-09 指针与当次实测计数（不改旧有章节）。 |

没有改设计／架构／任务母表／gate 报告／矩阵／JSON，没有改门状态。本次也没碰 M0-06/07、X-02/X-03/X-06 的成果。

## 2. 台账要点

- **DEC-01…09 全部 `[i]` 待主人拍板（9/9 未拍板）**；谁拍板 = **主人**；lead 只登记。工程默认逐字照 `../../design/associative-memory-tasks-v1.1.md:166-174`：allowActive=false/expiresAt 空（DEC-01）、失败搜索不算 touch（DEC-02）、写者显式 reviewAt（DEC-03）、仅 14/28（DEC-04）、24h/每日 1 问（DEC-05）、self_report 仅抽检观测（DEC-06）、tool_share 可测不验收（DEC-07）、owner:desk-only fallback（DEC-08）、只承诺 provider 自有通路（DEC-09）。
- **拍板后的回填规则**：主人拍板后才在设计／架构对应条款加注 DEC 结论（不改规则正文）并更新台账状态/日期/证据；未拍板前默认照用。
- **v1.1 条款→任务→证据**：I1–I6、A1 anchor、§4.4 联想、§4.5 双模、§4.6 邂逅、§7 事务/索引、§8 安全治理、§10 可观测性、§11 演进 gate、外审 P0/P1（X-01…06 仍「设计已回」）。每条有任务 ID 与 test/matrix/report 入口；无证据的项写「未验／未做」，没有抄成 `[x]`。
- **gate 证据挂回**：
  - **M1 gate：PASS（owner:desk 隔离实现层）** — 冻结 361/361；矩阵 61 PASS/1 NOT_VERIFIED/1 GATE_PENDING/0 GAP。文件：`design/m1-gate-report.md`、`design/m1-acceptance-matrix.csv`、`design/m1-gate-evidence.json`；复现：`test/m1-exit.e2e.test.mjs`（1 test/337 assert）+ `scripts/m1-exit-harness.mjs`。
  - **M15-11：PASS（本地／隔离）** — 冻结 614/614；矩阵 77 PASS/8 NOT_VERIFIED/1 GATE_PENDING/0 GAP。文件：`design/m15-gate-report.md`、`design/m15-acceptance-matrix.csv`、`design/m15-gate-evidence.json`；复现：`test/m15-exit.e2e.test.mjs` 等；残余 G2（真实 host/shared/pre-tool/vec）与 G4（reviewAt/tone-tool）仍在。
  - **M0 gate 未过**（M0-05 `[~]`、M0-06…09 `[ ]`）；挂 `.isolated/REPORT.md`、`.isolated/m0-05/REPORT.md`，没有 gate PASS。**M2 gate 未开／未过**（M2-01/M2-03 `[x]`、M2-04 `[~]` 后端/本地 UI 后更新以母表为准、M2-02/05/06 未完成）。本台账不替 lead 判 gate。
- **任务 ID 覆盖**：§4 点名覆盖 45/45 个编号行（M0 9 + M1 10 含 M1-09-C1 + M15 11 + M2 6 + X 9）及其主证据；X-07/X-09 只写「本次交付，待 lead 复核」，没写 `[x]`。

## 3. 验证（实际命令与结果）

| 检查 | 结果 |
|---|---|
| 台账 DEC 行数 | 9 行（DEC-01…09），均 `[i]`。 |
| DEC 默认逐字比对（`associative-memory-tasks-v1.1.md` 表） | 9/9 默认文案在台账中原样子串命中。 |
| 任务 ID 覆盖（正则取任务表 45 个编号，在台账文本中查） | 45/45 命中；DEC 9/9 命中。 |
| gate 数字 | 与 `m1-gate-report.md` / `m1-gate-evidence.json` / `m1-acceptance-matrix.csv`、`m15-*` 三件套对照一致（361/361 + 61/1/1/0；614/614 + 77/8/1/0）。 |
| 全量测试 | 首交 668/668 exit 0（20:2x）→ 独立 review 修正后 20:28 快照 684/677/7 → **第三轮生产埋点后（21:1x）698/698 exit 0** → **21:30 review 修正后 708 tests / 708 pass / 0 fail / 0 skipped，exit 0**（707 的 9 红全绿：M0-05 4、X-01 2、X-07 3；本卡新增 per-owner 1 测）→ **21:31 复跑 713/713 pass exit 0** → **21:35 内存修正后 714/714 pass exit 0** → **21:38 key-state 收紧后 715/715 pass exit 0** → **21:45 第四轮 8 个原 NOT_WIRED 接入后 721/721 pass exit 0** → **21:52 BH-X2 三项修正后 724/724 pass exit 0**。X-07 的 metrics-fixture 17/17 绿、telemetry-wiring 8/8 绿。 |
| 未改原文 | 只新建 `design/decision-ledger.md`、`design/x-09-docs-report.md` 并追加 README；设计／架构／任务母表 / gate 三件套无改动。 |

（§3 的 45/45、9/9 是本次台账文本的机械核对；不是 reviewer 复读。）

## 4. 未决 / 边界

- **DEC-01…09 全部未拍板**（9/9）；DEC-06 影响 self_report 口径、DEC-07 影响 tool_share 是否投入。未拍板前照工程默认。
- **M0 gate 仍未过**：真实 host、shared/generation、pre-tool hook、真实 write/update/consolidate 签名 / owner confirm UI 未验；只能 owner:desk-only fallback，不能宣称实机接入／灰度或已判 shared。
- **任务母表快照 X-01…X-06 仍 `[~]`**；其中 X-01 的 closure 报告 21:15 已改判 **CLOSED**（lead 未回填母表）；X-04/X-05 closure 报告维持 CLOSED。X-08 用户研究未做（`dependency_autonomy` 仅 schema）；M2-02/M2-05/M2-06 未完成；reviewAt 复核仅后端口、sqlite-vec 路径未验、tone/tool 未接。
- 本台账**不新增 DEC、不设阈值、不重新设计**；X-07 的观察窗默认（7d 等）只在字典层，不是 DEC，也不是验收门槛。是否关闭 X-07/X-09 由 lead 按 DoD 判。
- 并行 lane 仍在动 README／测试计数；本报告记的是 20:2x 当次实测。最终以 lead 母表／最新全量报告为准。

## 5. 独立 review 回填（不替他人改 closure 结论）

- **X-01**：`design/x-audit-closure-report.md` 曾在 20:24 被独立 review 打回为 PARTIAL（缺 pin/unpin update 面与 safety 告知）。**21:15 该组补齐 `handle.update` pin/unpin 与 safety notice→ack→revoke（3 条真 SQLite 测试）并改判 CLOSED**；X-04/X-05 维持 CLOSED。本台账不改 closure 报告，也不改任务母表状态（快照仍 `[~]`）；是否回填 `[x]` 由 lead 复核。
- **X-07 接入（第三轮 + 2026-12-28 第四轮 8 个原 NOT_WIRED）**：生产埋点**部分接入**：`src/telemetry/collector.mjs`（per-owner in-memory；lifetime 增量聚合、recall distinct cap 256、无 per-key 无界 map）+ `handle.internal.metrics`（必须显式 sessionId，gated）+ 真实 handle/recall 事件（write gate、recall candidate/mode、callback admitted/dropped/said、touch、decay、DNM、encounter、contradiction、forget_cleanup）+ readouts（`provenanceCoverage`/`anchorStats`/`index`）；`wiring` **16 个 `PARTIAL`、3 个 `NOT_WIRED`**（剩 encounter_distraction_rate、touch_side_effects、dependency_autonomy）。字典 §5/§6 有事件表与未补清单；`test/telemetry-wiring.test.mjs` 8 条真 provider 路径测试（含 per-owner 隔离、无参拒绝、evict lifetime 一致性、有界 key state、callback_said/hit、readouts、deletion residual、toolShare）。详见 `design/x-07-metrics-report.md` 与 `design/metrics-dictionary.md` §5。
