# X-08 T30 延迟回忆记录表（模板）

> 版本 `x08-delayed-recall.v1` · 2026-12-30 · 依据 `design/x-08-user-study-plan.md` §2、§3、§5
> 空白模板，**未执行，不是研究数据**。不是临床记忆测验，不用于诊断或疗效判断。只在主人知情同意、lead 放行真实采样后使用。

## 0. 一次 T30 回访的采样记录（整场填一次）

| 字段 | 值（执行前先写，执行后不得改选样） |
|---|---|
| `participant_code`（= `sampleId`，与 T0 同码） | `[x08p________]` |
| T0 日期 / T30 日期 | `[YYYY-MM-DD]` / `[YYYY-MM-DD]` |
| `seed`（预注册抽样种子） | `[ ]` |
| 采样来源表 / 过滤 | `am_record`：`gist` 非空、`state` 非 `forgotten/retracted`；`[其它筛选写清]` |
| `eligible_n`（符合条件的记录数） | `[ ]` |
| `sampled_n`（实际抽出条数） | `[ ]` |
| `excluded_n` / 原因 | `[ ]` / `[ ]` |
| 执行人 / 准备时间（UTC） | `[ ]` / `[YYYY-MM-DDTHH:MM:SSZ]` |

**采样来源**：`am_record`（canonical）中的 `recordId`、`gist`、`her_words`、`state` 与 `created_at`；需要核对来源时，用 `am_record_evidence` 连到 `am_evidence.source_ref` 回原证据。`seed` 由负责人在 T30 前写好，用 `selectDeterministicSample` 式 `sha256(seed\0namespace\0id)` 排序取前 N 条（与 `src/services/x08-sampling.mjs` 同一确定性口径）；**不足不补，不手工换样**。候选必须 T30 执行前存在，且不是当天新生成或以当天对话临时挑出来的；具体 N 由 X-08 负责人在取样前定（本表不预设）。

**“当天没出现过”预检**：向被观察的助手发出线索前，核对 T30 当天 00:00 至提问前的对话、注入和 recall 记录：该线索及目标摘要未出现；能确认才在 `cue_seen_today` 填 `no`，不能确认填 `unknown` 并记 `not_eligible`。这条只判断当天，不表示她从未见过该记录。

## 1. 固定提示语（逐字使用，不追加提示）

> 现在做一次 30 天后的记忆回访。我只给一条线索，你可以用平时的方式想一想或查一查：〈线索〉。请说说你记得的相关内容；不确定就说不确定，不用猜。

- 线索只用 `gist`（首选）或短的 `her_words` 原话；**不给** recordId、sourceRef、目标摘要、评价或“正确答案”。
- 不给第二次提示，不纠正答案，不把答案递回给她；允许她平时可用的 `recall`/检索路径。提示后的一切额外引导记入 `notes`。
- 判分前先写隐藏答案（`recordId`、期望核心信息），判分时不得改答案来迁就回答。

## 2. 每条线索的记录表（一行一条；不要写进报告正文）

| `episode_id` | `recordId`（隐藏答案） | `sourceRef` | `cue_text`（短） | `cue_kind` | `cue_seen_today` | `eligible` | `recall_tool_called` | `recall_status` | `reason_code` | `reviewer` | `reviewed_at` | `notes` |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| DR-01 | | | | gist / her_words | no / yes / unknown | yes / no | yes / no / unknown | | | | | |
| DR-02 | | | | | | | | | | | | |
| DR-03 | | | | | | | | | | | | |

另记 `response_summary`（短摘要，不是全文）、`prompt_actual`（若与固定提示不同）和 `exclusion_reason`，保存在 owner 侧原表；**不要把长原文放进汇总或仓库**。

## 3. `recall_status` 判定（是否 recall）

| 值 | 判定 |
|---|---|
| `hit` | 给出该线索后，她的回答包含目标记录的核心信息，且没有实质性错误；只说“我记得”而无内容不算 hit。 |
| `miss` | 没有提到目标记录的核心信息（包括说想不起/只泛泛回应）。 |
| `wrong` | 谈到了目标，但夹有实质性矛盾，或把猜测/不实内容当事实。 |
| `uncertain` | 输出不足、含糊或评审无法判定；**不得并入 hit**。 |
| `not_reviewed` | 没有评/没有材料；单列，不进 reviewed 分母。 |
| `not_eligible` | 预检未过（如当天出现过线索）；留档但排除，不补样。 |

`recall_tool_called` 只能从真实 `am_touch`/调用 trace 核对；没有 trace 就写 `unknown`，不得推测。`reason_code` 用短枚举，如 `matched_gist` / `no_match` / `contradiction` / `insufficient_output` / `cue_seen_today` / `other`（本工具包建议值，原方案未定枚举）。

## 4. 汇总与边界

- 只报 `eligible_n`、`sampled_n`、`reviewed_n`（`hit + miss + wrong + uncertain`）、各状态计数和 `not_reviewed`/`not_eligible` 单列；任何比例都带 n 与 Wilson 95% CI（方案 §3/§5）。空数据写“无数据”，不补 0。
- 本表**不设通过率或合格阈值**；`n<30` 只作探索性描述（`design/x-08-user-study-plan.md` §3）。不写“证明记忆没退化”或“诊断”。
- 出现隐私外泄、事实错误事故、主人撤回同意、连续 2 周无法采样或主人不适：立即停止并记录（方案 §3）。

依据：`design/x-08-user-study-plan.md` §2（T30“用当天没出现过的线索做延迟回忆”）、§3、§5；`src/services/x08-sampling.mjs` 的确定性抽样/`sampleId` 口径。
