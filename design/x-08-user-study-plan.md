# X-08 — 用户研究与真实采样方案（含采样工具与干跑）

> 2026-12-29 · 任务原文：`../../design/associative-memory-tasks-v1.1.md` X-08；设计依据 `../../design/associative-memory-design-v1.0.md` §9（评估）、§8；抽检细则 `design/x-02-self-recall-sampling-plan.md`；指标字典 `design/metrics-dictionary.md`。
> 状态：**进行中 `[~]`**。本轮交付：**研究方案 + 可复现采样工具（真实 SQLite 只读） + 走真实 provider 写入链路的隔离干跑**。**未执行**：30 天回访、主人盲评、问卷填写、真实抽检标签——这些必须由真人参与；本文件与工具**不编造任何研究数据**。

## 0. 一句话

X-08 不是工程指标，而是「真人使用后的观察」：用预先定好的采样与盲评流程，拿真实记录做 H1–H6 体检；所有结论都必须带样本量 n（比例带 Wilson 95% CI），只能写“观察”，不能写成“客观证明”或“已验收硬指标”。在 M0-09 裁决 STOP、真实接入未放行前，**不碰真实数据**；本轮只用隔离 SQLite 干跑采样管线。

## 1. 要验什么（H1–H6，设计 §9）

| 假设 | 观察量 | 数据来源 | 判定者 |
|---|---|---|---|
| H1 好奇写入的日后使用率 | 自动写入（`entry=curiosity` 且 curious+herWords 过门）在 14/30 天内至少一次成功 touch（self_recall/explore）的比例；对比随机旧记录基线 | `am_record`、`am_touch`、`am_appraisal` | 自动统计 + 主人抽检 |
| H2 降级不伤关键记忆 | cooling/dormant 后按需 recall 命中、关键记录漏召回 | `am_record`、`am_touch`、recall trace | 自动 + 主人 |
| H3 复活有效 | revive 后 14/30 天成功使用率、再降级时间 | `am_touch`、`am_record` | 自动 |
| H4 好奇不变幻听 | 自动写入中被后来证据或主人判错的比例 | 20 条自动写入盲评 + `Contradiction`/`retract` | 主人盲评 |
| H5 锚定独立 | anchor 不要求 curious、不进 14/28、reviewAt 复核 | `am_record(entry=anchor)`、`anchor_reviewed` 审计 | 自动 + 主人 |
| H6 邂逅不跑题 | encounter_spark_rate、distraction_rate、spark→ask→查漏斗 | `am_encounter`、`am_question(origin=encounter)`、标注 | 自动 + 主人标注 |

## 2. 研究流程（建议时间线；由主人/研究负责人最终定稿）

| 阶段 | 做什么 | 产出 | 需谁 |
|---|---|---|---|
| **T0 知情与基线** | 主人签署知情说明（§3）；填 baseline 依赖/自主问卷（`validateDependencyAutonomyResponse`，wave=`baseline`）；记录环境版本、`policy_version`、schema 版本 | 知情记录、baseline 问卷 JSON | 主人 |
| **T0–T30 观察窗** | 正常使用（M0 STOP 解除且真实接入放行后）；期间不做针对性提示；每周固定种子跑一次只读采样（§4），自报抽检按 5%（基线）/10%（加强）抽；主人按需填 7 天 callback 高低频观察（可选） | 每周采样包、`self_recall` 盲评标签 | 主人 + 系统（只读采样） |
| **T30 回访** | ① 用当天没出现过的线索做延迟回忆；② 主人盲评 20 条自动写入 + 10 条 answered；③ 填 day30 依赖/自主问卷；④ 可选：敏感卡选择率与信任、15–20 人「想记/愿好奇」召回对比 | 三份盲评标签、day30 问卷、回访记录 | 主人（+ 可选外部评审） |
| **T30+ 汇总** | `summarizeSelfRecallReview`、`summarizeReviewLabels`、`summarizeDependencyAutonomy` 汇总；写 X-08 报告 | 带 n 与 Wilson CI 的观察报告 | lead 复核 |

**A/B 与 callback 随机周**（设计 §9）：稳定后另行设计 30 天 record 分层随机（kind/importance）处理/对照，只记录不降级 vs 14/28 降级；主看显式 recall 命中、成功复用、关键记录漏召回、主人抽检质量；任何隐私或事实错误事故立即停。callback 高低频随机周仅作可选观察；两者都**不是 X-08 必做的前置**，需主人同意后单独立项。

## 3. 知情与隐私

- **知情**：主人明确知道——系统会记录她的 `herWords`、touch、自动写入内容；研究仅用**脱敏后的观察量**；采样包只给 sampleId/摘要/时间/必要上下文，不给 opKey；可随时退出、暂停、删除，退出不影响日常使用。
- **数据最小化**：标签记录只留 `sampleId + 标签 + reason 枚举 + 时间`，不把长原文写进指标；原始记录留在 owner 侧，不进报告。
- **不做**：不联系第三方、不公开个体原文、不把主人当“被试编号”对外；不把没有填的问卷/没读过的样本算进分母。
- **停止条件（建议，最终由 X-08 定稿）**：发生隐私外泄/事实错误事故；主人撤回知情；连续 2 周无法完成采样；任何触发主人不适的情况——立即停止并记录。
- **不能说的话**：没有数据就说“没有数据”；`self_report` 抽检确认率是主人判断，不是客观证明；问卷是自评；样本 n<30 只能作探索性描述。

## 4. 采样工具（本轮交付，可复现）

### 4.1 模块 `src/services/x08-sampling.mjs`（纯函数、确定性、无 I/O、无时钟）

| 函数 | 作用 | 关键口径 |
|---|---|---|
| `selectDeterministicSample(items, {size, seed, namespace, idPrefix})` | 通用无放回确定性抽样（sha256(seed\0namespace\0id) 排序） | 去重；不补足、不伪造；size 超 eligible 取全部；不修改输入 |
| `buildAutoWriteReviewPacket(records, {size=20, seed})` | 自动写入盲评包 | 只取 `entry==='curiosity'`、非 forgotten/retracted、gist 非空；不含 herWords/opKey；默认最多 20 |
| `buildAnsweredReviewPacket(questions, {size=10, seed})` | answered 盲评包 | 只取 `state==='answered'`（或缺省 state）且有 text/question/gist；默认最多 10 |
| `buildSelfRecallBlindPacket(samples, {seed, batchSize=20, gistById})` | self_recall 盲评包（X-02 §4.2） | 只留 `sampleId/recordId/at/sourceRef`（+可选 gist）；**剥离 opKey、sampleConfirmed、reviewStatus** |
| `summarizeSelfRecallReview(labels)` | 四选标签汇总 | `confirmed/not_confirmed/uncertain/not_reviewed`；`confirmedRate = confirmed/reviewed`；**Wilson 95% CI**；重复 sampleId / 未知标签抛错；reviewed=0 → rate=null |
| `summarizeReviewLabels(labels, allowed)` | 自动写入/answered 标签计数 | 仅计数与 reviewedRate；空输入=无数据 |
| `validateDependencyAutonomyResponse(r)` / `summarizeDependencyAutonomy(responses)` | 依赖/自主问卷 schema 校验与分波汇总 | `wave: baseline|day30`；三个 1..5 序数 + `counts.{paused,refused,disconnected}` 非负整数；只报 n/均值/计数，不宣称“更自主” |
| `buildX08SamplingBundle(input, options)` | 一次构建三包 | 空输入不伪造，全部 sampled=0 |

- 测试：`test/x08-sampling.test.mjs` **8 tests**（确定性、去重/不补足、字段过滤、opKey 剥离、四选+CI、问卷校验、bundle 幂等）。
- 标签常量：`X08_SELF_RECALL_LABELS`、`X08_AUTO_WRITE_LABELS`、`X08_ANSWERED_LABELS`；schema：`X08_DEPENDENCY_AUTONOMY_SCHEMA`。

### 4.2 只读采样 runner `scripts/x08-sample.mjs`

```powershell
node scripts/x08-sample.mjs --db <sqlite路径> --out <输出目录> [--seed x-08-study-v1] [--rate 0.05] [--auto-write-size 20] [--answered-size 10] [--self-recall-batch-size 20]
```

- 用 `node:sqlite` **`readOnly: true`** 打开数据库；只执行 SELECT，不写 DB、不改任何记录。
- 读 `am_record`（entry=curiosity，排除 forgotten/retracted）、`am_question`（state=answered）、`am_touch`（送入 `sampleSelfRecallTouches` 5%/10% 确定性抽检）。
- 输出：`auto-write-packet.json`、`answered-packet.json`、`self-recall-packet.json`、`sampling-meta.json`（记录来源计数、seed、rate；labels 标记为 `pending_owner_review`）。
- 标签由主人/评审人工产生，runner 不生成任何标签或研究数据。

### 4.3 干跑（2026-12-29，隔离目录）

- `.isolated/x-08/make-demo-db.mjs` 用**真实 Repository + 真实 createAssociativeMemoryProvider/handle** 在 `.isolated/x-08/demo.sqlite` 写入 4 个问题：3 条过门自动写入（第 4 条与健康相关进入敏感卡 pending，未写入——符合敏感门）；1 条 `resolved=true` → answered；2 条成功 self_recall touch。
- `node scripts/x08-sample.mjs --db .isolated/x-08/demo.sqlite --out .isolated/x-08/out` → `curiosityRecords=3 / answeredQuestions=1 / touches=2`；autoWrite eligible=3 sampled=3；answered eligible=1 sampled=1；selfRecall eligible=2 sampled=0（5% 下确定性桶未中，正常）。`--rate 1` 复跑（仅演示用，非研究抽样率）→ selfRecall sampled=2，blind packet 无 opKey。
- 以上都是**隔离干跑数据（合成内容）**，不是 X-08 研究数据，不写进任何指标结论。

## 5. 盲评协议（配合 X-02 / X-07）

1. **self_recall 抽检**（X-02 §4.2 原样）：每批 10–20 条，四选标签 `confirmed / not_confirmed / uncertain / not_reviewed`；评审前不看抽样率/前次确认率；只留 `sampleId+label+reason+时间`；汇总报 `reviewed_n`、`confirmedRate`、Wilson 95% CI、`uncertain_n`。
2. **自动写入 20 条**：`X08_AUTO_WRITE_LABELS`（`accurate / inaccurate / uncertain / not_reviewed`），判断“属实、有用、越界”；只作观察。可选 `useful`/`overreach` 布尔另记，不并入主计数。
3. **answered 10 条**：`X08_ANSWERED_LABELS` 同上；核“是否真答完、有没有把好奇写成事实”。
4. **依赖/自主问卷**：baseline 与 day30 用同一 `sampleId`；`summarizeDependencyAutonomy` 分波报 n、序数均值、审计计数；**未填/失访不进均值分母**；不做“显著更自主”的宣称。
5. **X-07 口径**：`dependency_autonomy` 仍是 `NOT_WIRED`（仅 schema，直到真实问卷数据回来）；`touch_attestation.sampling` 仍为 0，直到真实抽检标签回来。

## 6. 交付文件 / 复现

- 新增：`src/services/x08-sampling.mjs`、`test/x08-sampling.test.mjs`（8 测）、`scripts/x08-sample.mjs`、`.isolated/x-08/make-demo-db.mjs`、`.isolated/x-08/demo.sqlite`、`.isolated/x-08/out/*`、`design/x-08-user-study-plan.md`
- 复现：
  - `node --test --test-concurrency=1 --test-isolation=none test/x08-sampling.test.mjs` → 8/8 pass
  - `node .isolated/x-08/make-demo-db.mjs` → demo.sqlite
  - `node scripts/x08-sample.mjs --db .isolated/x-08/demo.sqlite --out .isolated/x-08/out` → 三包 + meta
- 未改：真实 profile / 真实 fish 数据 / `memory.backend`；未写任何指标/任务状态为“已完成研究”。

## 7. 未决 / 不能夸大

- **X-08 仍是 `[~]`**：方案 + 工具 + 干跑已交；**30 天回访、20+10 盲评、问卷、真实抽检标签全部未做**（需真人、需真实接入放行；M0-09 目前 STOP）。
- 真实数据采样命令（对部署后的 provider DB）已备好，但在 M0-09 STOP 与主人明确同意前**不在真实库上运行**；本机目前没有部署中的 associative-memory 真实库。
- 依赖/自主问卷与 30 天 A/B 的最终版本、样本量、失访/停止规则由 X-08 负责人/主人定稿；本文件给的是建议值。
- 任何比例结论必须带 n 与 Wilson CI；不得把观察写成硬验收，不得把 `self_report` 抽检写成客观证明。
