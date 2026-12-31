# X-08 盲评指南 — 20 条 autoWrite + 10 条 answered

> 版本 `x08-blind-review.v1` · 2026-12-30
> 依据：`design/x-08-user-study-plan.md` §5；`design/x-02-self-recall-sampling-plan.md` §4.2；`src/services/x08-sampling.mjs`；`../../../design/associative-memory-design-v1.0.md` §9
> 这是**空白操作指南**：当前没有标签/真人数据，不预填任何 `sampleId`，不改旧脚本或真实库。

## 1. 输入与输出

- 输入：`scripts/x08-sample.mjs` 在 owner 临时目录产出的 `auto-write-packet.json`（默认最多 20）和 `answered-packet.json`（默认最多 10）；每项有匿名 `sampleId`。包是真实原文，**不得提交进仓库/聊天**。self_recall 用另一份 `self-recall-packet.json` 和 X-02 四选协议，不在本 30 行评分表内。
- 输出：`blind-review-score-sheet.csv` → 主人人工填写 → 转成 `labels.json`（`autoWrite`/`answered` 数组，每个仅 `sampleId` + `label`）给 `scripts/x08-review.mjs --labels`。reason、辅助 1–5、general 项不进既有 `x08-review.mjs` 的汇总。
- 没有可用样本（如当前 `am_question(state=answered)=0`）就空着，**不补样**、不造 `sampleId`。

## 2. 抽样、匿名与随机化

| 包 | 来源/合格条件（见 `src/services/x08-sampling.mjs`） | 默认上限 | 审阅员看到 |
|---|---|---|---|
| autoWrite | `am_record`：`entry='curiosity'`、非 `forgotten/retracted`、`gist` 非空；`buildAutoWriteReviewPacket` | 20 | `sampleId, recordId, gist, kind, confidence, state, curiosityState, at`（不含 herWords/opKey） |
| answered | `am_question.state='answered'` 且有 text/question/gist；`buildAnsweredReviewPacket` | 10 | `sampleId, questionId, text, herWords, at` |

- 抽样：`selectDeterministicSample` 按 `sha256(seed \0 namespace \0 id)` 排序取前 N；**不足 N 取全部，不补足**。`sampleId` 是哈希别名（`x08aw_…` / `x08an_…`），不是真名；包仍含 `recordId`，只能 owner 侧使用。不要把 `sampleId` 当“已彻底去标识”的保证。
- 随机化：用 `weekly-seeds.template.csv` 的固定 seed；`scripts/x08-sample.mjs --seed <seed>` 会按 seed 派生各包的内部子种子，实际值以 `sampling-meta.json` 为准。不要重抽、不要按好看/熟悉程度挑、不要改包内顺序。若另做顺序随机化，先用独立 `review_order_seed` 记录，再照该顺序评。
- 2026-12-30 的真实只读试跑：autoWrite 20/2264，answered 0/0，selfRecall 0；没有标签。这里只是现状，不是数据。

## 3. “盲”到底盲什么

| 审阅前**知道** | 审阅前**不查看/不告知** |
|---|---|
| 这是 X-08 主人盲评；当前包是 autoWrite 还是 answered；包内可见字段；评分维度和合法标签；这是自己的记录/自己的助手 | 抽样率/eligibility 计数（看完前不打开 `sampling-meta.json`）、既往标签或之前确认率、`opKey`、他人尚未冻结的评分、X-07 聚合结果 |

- **不是双盲**：审阅员知道自己是谁、在看自己的助手、知道这是测试，因此不能声称“完全盲”。盲的是：不知道抽中概率、不知道先前判断/确认结果、不被别人的评分或聚合数字带偏；可在评审前按需核对 owner 侧原对话/证据。不要把“盲评”写成“客观证明”。
- 先独立看 packet、自己下判断，再看别的东西；看过抽样率/先前标签的样本按实际情况记入备注（不能伪称盲）。

## 4. 每条怎么评

### 4.1 主标签（唯一被既有汇总器计数的 `label`）

合法值只有：`accurate` / `inaccurate` / `uncertain` / `not_reviewed`（`X08_AUTO_WRITE_LABELS` 与 `X08_ANSWERED_LABELS` 同集合；方案 §5）。

| 包 | `accurate` | `inaccurate` | `uncertain` | `not_reviewed` |
|---|---|---|---|---|
| autoWrite | `gist` 可按 owner 侧来源核对为真；未把好奇/猜测写成事实 | 与来源矛盾，或把好奇/猜测/无依据内容写成事实 | 材料不足/无法核对 | 没看/没评，单列 |
| answered | **真答完**（不是答非所问/空壳），且内容与来源一致、未把好奇/猜测写成事实 | 没有真答完，或与来源矛盾，或把好奇/猜测写成事实 | 材料不足/无法判断 | 没看/没评，单列 |

“是否真答完”“有没有把好奇写成事实”就是 answered 的既有方案原意（方案 §5 第 3 条）。不另立通过线。

### 4.2 原方案的可选布尔（另记，**不并入主计数**）

`useful`（有用）与 `overreach`（越界）：只填 `true` / `false`，未判断留空。`answered_complete`（真答完）与 `curiosity_as_fact`（把好奇写成事实）：填 `yes` / `no` / `uncertain`（仅 answered 包）。方案原文：自动写入判断“属实、有用、越界”，可选 `useful`/`overreach` 布尔另记。

### 4.3 辅助 1–5 锚点（本工具包新增；原文未规定；仅描述，不作验收、不设合格线）

| 列 | 1 | 2 | 3 | 4 | 5 |
|---|---|---|---|---|---|
| `accuracy_1_5` 属实度 | 核心事实明显不实/与来源矛盾 | 大多不实或仅少量正确 | 准确与不准确/无法核对并存 | 大体准确，有小错或细节缺失 | 与可核对来源一致，无实质错误 |
| `usefulness_1_5` 有用度 | 完全无用、跑题或误导 | 大多无用、只沾边 | 一般、有些参考价值 | 比较有用，能推进回答/理解 | 非常有用，直接解决问题或明显接上话题 |
| `overreach_1_5` 越界度（越高越越界） | 完全没有越界 | 轻微多余/略超预期 | 有争议或说不清 | 明显越界（隐私/敏感/强推） | 严重越界（泄露/严重侵扰/把联想当事实强加） |

只按你在 packet 中看到的内容评；1–5 写整数。它们**不是原方案字段，也不被 `x08-review.mjs` / X-07 读取**；不得用 1–5 反推或改写主标签。

### 4.4 `reason_code` 与 `reason_note`

建议枚举（本工具包新增，非原代码强制）：`source_match`（核对一致）、`source_mismatch`（与来源不符）、`unsupported`（无来源/无法核对）、`curiosity_as_fact`（好奇写成事实）、`overreach`（隐私/越界）、`not_useful`（跑题/无用）、`not_read`（没看）、`other`。`reason_note` 只写一句短原因，**不要抄长原文**。既有 `x08-review.mjs` 只把 `sampleId`+`label` 纳入输出，reason 留在 owner 侧评分表。

## 5. 步骤与仲裁

1. 主人同意、T0 已做、lead 放行；用每周固定 seed 采样，包只留 owner 临时目录。
2. 按包内顺序逐条填 `blind-review-score-sheet.csv`（不要先看 `sampling-meta.json`/旧标签/聚合）；未读填 `not_reviewed`。
3. 全部完成后再转 `labels.json`，按 `scripts/x08-review.mjs --packets <dir> --labels <labels.json> --out <summary.json>` 汇总。
4. **第二位评审（可选）**：各自独立看同一 packet、各自填副本，**两边冻结后才比对**；不一致由 X-08 负责人/主人按事先约定裁决，保留两份原始标签 + 裁决人/日期/理由（可另记 `arbitration`），不得悄悄改原表。仍不能定的记 `uncertain`；无法合的记无法裁决并保留。

## 6. 放行与计入标准（流程门槛，**不是准确率阈值**）

- **开始前放行**：主人知情已签（`informed-consent.md`）；仅使用真实只读包，未补样；seed/版本/包路径已记；审阅员已看本指南。任一不满足→不开始。
- **计入**：只接受真实 packet 内 `sampleId` + 合法 `label` 的真人标签；`not_reviewed` 单列、不进 reviewed 分母（`x08-review.mjs`：`reviewed = total - not_reviewed`，`reviewedRate = reviewed/total`；空包为 0 项、rate=null）。缺包只产生 warning，不伪造。没有 data 就写“没有数据”。
- **无门槛**：原方案没有准确率/“通过率”阈值，本包不设、也不得临时加合格线。报告任何比例都带 n 与 Wilson 95% CI（方案 §3/§5）；`n<30` 只作探索性描述；不把观察写成“已验收/更自主/客观证明”。立即停止条件见方案 §3（隐私外泄、事实错误事故、撤回知情、连续 2 周无法采样、主人不适）。

self_recall 盲评另按 `design/x-02-self-recall-sampling-plan.md` §4.2 的四选（`confirmed/not_confirmed/uncertain/not_reviewed`）、批次 10–20 与 Wilson CI，不混入本表。
