# X-08 测量工具包（空白模板）

> 版本：`x08-instrument-pack.v1` · 2026-12-30
> **状态：工具包已齐，nothing collected；X-08 仍 `[~]`。** 本目录只有空白模板、题面和 schema，没有任何真人回答、盲评标签或研究数据。

路径约定：未注明时，`design/…`、`src/…`、`scripts/…` 相对 sandbox 根 `associative-memory/`；上级设计文档从本目录写 `../../../design/…`。

## 用途

给 `design/x-08-user-study-plan.md` 的 T0 知情/基线、T0–T30 每周只读采样、T30 延迟回忆、主人盲评 20 条 autoWrite + 10 条 answered、day30 依赖/自主问卷，提供统一、可复核的填写工具。

这不是临床量表、心理诊断或疗效评价；没有常模、没有合格线。问卷是主人自评，盲评是主人的人工判断，两者都只能作观察，不能写成客观证明。

## 适用阶段

| 阶段 | 用哪件 | 做什么 / 不做什么 |
|---|---|---|
| T0 | `informed-consent.md`、`t0-baseline-questionnaire.md` | 主人本人阅读/勾选知情；填 baseline 问卷；另记环境版本、`policy_version`、schema 版本。未同意就不开始。 |
| T0–T30 | `weekly-seeds.template.csv` + `scripts/x08-sample.mjs` | 每周按预填种子只读采样，包留在 owner 临时目录；不往仓库放原文。 |
| T30 | `t30-delayed-recall-form.md`、`blind-review-guide.md`、`blind-review-score-sheet.csv`、`t30-followup-questionnaire.md` | ① 用当天没出现过的线索做延迟回忆；② 盲评 20 autoWrite + 10 answered；③ 填 day30 问卷并汇总。 |

只在主人知情同意、且 lead 明确放行真实采样后进行。当前工具包**没有**在真实库上执行任何采集，也没有生成任何回答或标签。

## 文件清单

| 文件 | 内容 |
|---|---|
| `informed-consent.md` | T0 知情、数据范围、可撤回/暂停/删除、匿名码、同意签名模板 |
| `t0-baseline-questionnaire.md` | T0 基线：3 个既有依赖/自主项 + 2 个 general 项 + 审计计数 |
| `t30-followup-questionnaire.md` | T30 同样 5 题（题干/锚点逐字一致）+ 计数，可与 T0 比较 |
| `t30-delayed-recall-form.md` | T30 未给线索延迟回忆：提示语、采样来源、记录字段、判定 |
| `blind-review-guide.md` | 20 autoWrite + 10 answered 的抽样/盲评定义/评分维度/仲裁/计入规则 |
| `blind-review-score-sheet.csv` | 30 行空白评分表（20 AW + 10 AN），`label` 供既有汇总器读取 |
| `questionnaire-responses.schema.json` | 问卷 JSON 结构（draft 2020-12）；5 题均为 1..5 整数 |
| `weekly-seeds.template.csv` | T0、W1–W4、T30 的固定种子与空白执行记录 |

## 怎么用

1. **看题面**：在 sandbox 根运行 `node scripts/x08-instrument-pack.mjs`（不会读写数据）；`--json` 给机器可读题面。`scripts/x08-review.mjs` 本身没有题面，这是只读的补充。
2. **T0**：主人本人读并签 `informed-consent.md`；填 `t0-baseline-questionnaire.md`。`participant_code` 就用问卷的 `sampleId`：自选不含姓名/联系方式/生日的本地匿名码，**T0 与 T30 同码**。不要把真名写进 JSON 或 `participant_code`。主人明确同意后，把 `consent: true` 放在 `questionnaire-responses` JSON 顶层（schema 对含 `wave:baseline` 的卷要求该字段；未同意不要写）。
3. **转录并验字段**：按 `questionnaire-responses.schema.json` 写 `{ "schema": "x08-questionnaire-responses.v1", "instrumentVersion": "x08-q.v1", "responses": [...] }`，然后运行 `node scripts/x08-instrument-pack.mjs --validate <你的.json>`。`--summarize` 可只读打印分波均值/计数（描述性，无阈值）。
4. **每周采样**：按 `weekly-seeds.template.csv` 的 seed 运行 `node scripts/x08-sample.mjs --db <sqlite> --out <owner临时目录> --seed <seed>`；`sampling-meta.json` 会记 seed/计数。模板里的 seed 是本工具包的建议值，T0 前由负责人定稿，之后不改；不要把包放进仓库。
5. **T30**：按 `blind-review-guide.md` 评 `auto-write-packet.json` 与 `answered-packet.json`，填 `blind-review-score-sheet.csv`。把 `sampleId` + `label` 转录成 `labels.json`（形如 `{ "autoWrite": [...], "answered": [...] }`），再由 `scripts/x08-review.mjs --packets <dir> --labels <labels.json> --questionnaire <你的.json> --out <summary.json>` 汇总。既有脚本只读 `sampleId` + `label`，`reason`、1–5 辅助分和 general 项不进它的汇总。
6. **状态**：全部真人项未做之前，X-08 保持 `[~]`；任何汇总必须报 n，n<30 只作探索性描述。

## 必须由真人完成 / 不可代填

- 知情勾选与签署、T0/T30 问卷、T30 延迟回忆的提问与判定、20+10 盲评、双评仲裁：只能由主人（及经主人同意的评审）做。
- 计数 `paused/refused/disconnected` 只能抄真实审计/控制面，**没核对就不要提交该 response**（纸面留空并整卷记“未填”，不进均值）；提交的 JSON 中三项必填非负整数，0 也需已核对。`--validate` 会拒绝缺 `counts` 的 response。
- 隐私口径：盲评/回访包含真实文本和内部记录 ID，**不是完全脱敏**（autoWrite 含 `recordId`/`gist`；answered 含 `questionId`/`text`/`herWords`；self_recall 含 `recordId`/`sourceRef`/`gist`）。只放 owner 临时目录，只有主人本人和经同意的评审可看；不得写进报告正文、仓库或聊天。完整披露见 `informed-consent.md` §2。
- 不得生成/预填/补足任何回答、标签或样本（包括用 `not_reviewed` 凑齐 20+10）。缺数据就写“没有数据”。
- 原方案未给准确率门槛；本包不设合格线，也不把 self_report 写成客观证明。

## 依据

- `design/x-08-user-study-plan.md` §2（T0/T30 时间线）、§3（知情/隐私/止损）、§5（盲评协议）、§7（未决，不夸大）
- `design/x-02-self-recall-sampling-plan.md` §4.2（四选盲评协议；self_recall 另表，不在本 30 行评分表内）
- `src/services/x08-sampling.mjs`（`X08_AUTO_WRITE_LABELS`、`X08_ANSWERED_LABELS`、`X08_DEPENDENCY_AUTONOMY_SCHEMA`、`validateDependencyAutonomyResponse`）
- `design/metrics-dictionary.md` §3.15 与 `src/telemetry/metrics.mjs`（`dependency_autonomy` 的原意）
- `../../../design/associative-memory-design-v1.0.md` §9（30 天后回访三件事）

`generalRemembered` / `generalUnderstood` 是应 lead 2026-12-30 要求新增的 T0/T30 可比较单题，**不是原方案既有字段，也不是已认证量表**；只留本地描述，不进 X-07 `dependency_autonomy` 事件/collector。
