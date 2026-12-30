# X-08 测量工具包补齐报告（空白模板）

> 2026-12-30 · 任务承接：`design/x-08-user-study-plan.md`（§2/§3/§5）与 lead 的“把缺的盲审/依赖/问卷做成可用工具包”
> **结论：工具包已齐，但 nothing collected；X-08 仍 `[~]`。** 本轮只新增空白模板、题面、schema、评分表和只读脚本；没有真人回答、标签、盲评结论或问卷数据，也没有改旧脚本/旧报告/真实库。

## 1. 交付文件（全部新增）

目录 `design/x08-instrument-pack/`：

| 文件 | 作用 |
|---|---|
| `README.md` | 用途、阶段、使用顺序、哪些必须真人填、红线、引用 |
| `informed-consent.md` | T0 知情/退出书模板：数据范围、可撤回、暂停/删除、匿名码、签名/勾选、联系人占位 |
| `t0-baseline-questionnaire.md` | T0：3 个既有依赖/自主项 + 2 个 general 单题 + 3 个审计计数 |
| `t30-followup-questionnaire.md` | T30：同 5 题、同锚点，可比较；含 `participant_code`/wave/时间/版本 |
| `t30-delayed-recall-form.md` | T30 延迟回忆：未给线索提示语、采样来源、字段、`hit/miss/wrong/uncertain/not_reviewed/not_eligible` 判定 |
| `blind-review-guide.md` | 20 autoWrite + 10 answered 的抽样、匿名/固定种子顺序、盲的意义、维度/锚点/reason/仲裁/计入规则 |
| `blind-review-score-sheet.csv` | 30 行空白评分表（AW-01…20、AN-01…10）；`sampleId`/`label` 留给真人填 |
| `questionnaire-responses.schema.json` | 问卷 JSON Schema（draft 2020-12）；5 题均 1..5 整数，含计数和两层版本 |
| `weekly-seeds.template.csv` | T0、W1–W4、T30 六行固定种子；日期/结果留空 |

脚本（新增，未改旧 `x08-review.mjs`）：`scripts/x08-instrument-pack.mjs` —— 只读打印题目（`--json`），或用 `--validate` / `--summarize` 验本地问卷；不打开 DB、不写文件。`scripts/x08-review.mjs` 没有题面，本脚本补上。

## 2. 题目与来源（没有把新题冒充旧题）

- **5 道 1–5 题**。前 3 题 `lessRealContact` / `canRefuse` / `canPause` 照 `design/x-08-user-study-plan.md` §5 与 `src/services/x08-sampling.mjs` 的 `X08_DEPENDENCY_AUTONOMY_SCHEMA` 原意（是否更少找真人、能否拒绝她、能否暂停）；另 3 个计数只从真实审计/控制面抄。
- 后 2 题 `generalRemembered` / `generalUnderstood` 是应 lead 2026-12-30 要求新增的 T0/T30 可比较单题，**不是原方案字段，不是认证量表**；只做本地描述，不进 X-07 `dependency_autonomy` 事件/collector。
- 盲评主标签沿用原枚举 `accurate / inaccurate / uncertain / not_reviewed`；可选 `useful` / `overreach` 另记，不并入主计数。新增 1–5 辅助锚点（accuracy、usefulness、overreach）明确只是描述性，未设任何合格线，也**不发明**原方案没有的阈值。
- 盲评“盲”的口径、四选区分、四选之外的 self_recall 另按 `design/x-02-self-recall-sampling-plan.md` §4.2，不混入 20+10 评分表。

## 3. 验证

| 验证 | 结果 |
|---|---|
| `node --check scripts/x08-instrument-pack.mjs` | 通过 |
| `node scripts/x08-instrument-pack.mjs` | 打印 5 题 + 3 个计数；`--json` JSON 可解析 |
| 用**明显合成**的临时 JSON（非研究数据，随后删除）跑 `--validate` / `--summarize` | ok；分波 n/均值/计数；`pairedParticipants` 1 |
| 同一临时 JSON 给旧 `scripts/x08-review.mjs --questionnaire` | 正常汇总既有 3 项；旧汇总器忽略 general 字段（已验证） |
| CSV 回读 | 评分表 30 行 × 15 列，种子表 6 行 × 7 列 |

以上验证未产生研究数据、未写真实库；临时文件在系统临时目录并已删除。

### 3.1 交付逐项核对（对照原请求与 `design/x-08-user-study-plan.md`）

| 原要求 | 核对结果 |
|---|---|
| README：用途、阶段、用法、真人必填、不伪造、非临床 | `README.md` §用途/适用阶段/怎么用/必须由真人完成；写明“不是临床量表”、缺数据不补、`[~]`；✓ |
| 知情书：数据范围、撤回、删除、不诊断、匿名码、联系人占位、签名/勾选 | `informed-consent.md` §1–§5：数据范围、可撤回/可暂停/可删除、明确“不用于诊断”、`participant_code`、`[姓名]`/`[可用联系方式]` 占位、勾选项+签名；✓ |
| T0/T30 问卷：3 个原字段原意 + general 题 + 1–5 锚点 + 元数据 | 两卷都是 5 题，题面/锚点逐行比对一致；`lessRealContact`/`canRefuse`/`canPause` 用原意，`generalRemembered`/`generalUnderstood` 标为新增；均含 `participant_code`/`wave`/`at`/`instrumentVersion`；✓ |
| T30 延迟回忆：提示语、字段、判定、采样来源 | `t30-delayed-recall-form.md`：固定提示语；`fm_record` 来源/seed/N；`hit/miss/wrong/uncertain/not_reviewed/not_eligible`；✓ |
| 盲评：20 autoWrite + 10 answered，抽样/匿名随机、维度+1–5锚点、reason、仲裁、放行、盲的意义 | `blind-review-guide.md` §2–§6；`blind-review-score-sheet.csv` 20 AW+10 AN=30 行；主标签沿用 `accurate/inaccurate/uncertain/not_reviewed`；1–5 辅助分与 reason 标明新增；盲的意义有“知道/不知道”表；✓ |
| 阈值：不发明 | guide §6 明确“无准确率/通过率阈值”；唯一 `n<30 只作探索性描述` 来自 `design/x-08-user-study-plan.md:38`；✓ |
| 字段可用代码验 | `questionnaire-responses.schema.json` 含 `metric/wave/sampleId/at` + 3 原字段 + 2 general + 3 counts；`scripts/x08-instrument-pack.mjs --validate` 对合成有效/越界样例分别 ok/拒绝；旧 `validateDependencyAutonomyResponse` 可读同一 response；✓ |
| 只新增、不改旧脚本/真实数据 | 新增 9 件工具包 + 1 脚本 + 本报告；未改 `scripts/x08-review.mjs`、`src/`、任务表、DB；✓ |
| 报告第 8 条 | 本报告首行即“工具包已齐，但 nothing collected；X-08 仍 `[~]`”，§4 再列 0 问卷/0 标签；✓ |

## 4. 状态与边界

- **nothing collected**：问卷 0 份、盲评标签 0 条、延迟回忆 0 条；此前真实只读采样仍是 autoWrite 20/2264、answered 0、selfRecall 0（未变）。
- **X-08 仍 `[~]`**。本轮不把“工具包齐”写成 X-08 完成；X-07 `dependency_autonomy` 的真实问卷仍缺，collector 未产生研究数据。
- 没有改真实 profile/DB/config、旧脚本、旧报告、任务表、指标 schema；未设置准确率/合格阈值；不宣称“更自主/客观证明”。真实采样仍需主人同意并在 lead 放行后按 `README.md` 操作。

## 5. QA 修正（2026-12-30 补）

- **计数口径统一**：README、T0/T30 问卷改为“纸面留空→整卷记未填、不提交 JSON；提交时 `counts.paused/refused/disconnected` 三项必填非负整数（0 也须已核对），未核对不提交”。schema 的 counts 描述与 `x08-instrument-pack.mjs` 打印同步；`--validate` 对带 counts 的合成样例通过，对缺 counts 的样例拒绝。不再出现“留空但仍需 validate 通过”的矛盾。
- **知情同意去过度承诺**：删掉“只使用脱敏观察量”的笼统说法，明确 `auto-write-packet.json` 可含 `recordId`/`gist`，`answered-packet.json` 可含 `questionId`/`text`/`herWords`，`self-recall-packet.json` 可含 `recordId`/`sourceRef`/`gist`，`sampling-meta.json` 含 DB 路径；写明用途、可访问范围（owner 临时目录，主人与经同意的评审）和删除权，并新增勾选项。原文材料不是完全脱敏。
