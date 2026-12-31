# X-08 短时采样方案与真实数据 7 天窗试跑（2026-12-30）

> 背景：harness/lead 发来 X-08 测量工具包 `design/x08-instrument-pack/`（空白模板，`x08-instrument-pack.v1`，nothing collected，见 `design/x08-instruments-report.md`）；主人 2026-12-30 指示“其余特别是真实数据改成短时采样”。本文件不改旧方案/旧报告，只新增短时采样协议、工具与只读试跑证据。
> 边界：不生成/不预填任何标签或问卷回答；真实正文只在 `%TEMP%\opencode\` 临时目录，不写入仓库/报告/聊天；所有 DB 采样 `readOnly:true`、不改真实 DB；X-08 仍 `[~]`。

## 1. harness 工具包审阅（只读）

- 目录 `design/x08-instrument-pack/`：`README.md`、`informed-consent.md`、`t0-baseline-questionnaire.md`、`t30-followup-questionnaire.md`、`t30-delayed-recall-form.md`、`blind-review-guide.md`、`blind-review-score-sheet.csv`（30 行空白 20 AW + 10 AN）、`questionnaire-responses.schema.json`、`weekly-seeds.template.csv`。
- 题目：5 个 1–5 题 = 3 个既有 `dependency_autonomy` 字段（`lessRealContact` / `canRefuse` / `canPause`，题干均为“最近 7 天”）+ 2 个新增本地探索单题（`generalRemembered` / `generalUnderstood`）；3 个审计计数 `paused/refused/disconnected` 必须由主人核对真实控制面后填，缺 counts 不提交。
- 只读脚本 `scripts/x08-instrument-pack.mjs`：`--json` 已实跑可解析（`instrumentVersion=x08-q.v1`, `schema=x08-questionnaire-responses.v1`, 5 题）；`--validate/--summarize` 走既有 `validateDependencyAutonomyResponse` + 新 general 字段，输出不写文件。`x08-review.mjs --questionnaire` 可继续读同一 response（忽略 general 字段）。
- **重要**：工具包是空白模板、nothing collected；其中的 T0/T30、weekly seeds 是原 30 天方案建议值。短时采样不改工具包文件，只把**实际观察窗改为短窗**并用 `at` 记录真实时间；若需提前回访，问卷/盲评仍必须主人本人填写。

## 2. 短时采样协议（默认 7 天窗，可配置）

- **窗口**：默认 `windowDays=7`（与工具包问卷题面“最近 7 天”一致）；trailing window = `[anchor − windowDays, anchor]`（毫秒端点含首尾；日记按自然日含首尾 `windowDays` 天）。
- **锚点**：默认取该来源**最新真实时间戳/日期**（确定性、可复现、不依赖墙钟）；可用 `--anchor <ISO时间或YYYY-MM-DD>` 显式指定。
- **来源**：
  1. 真实 associative-memory SQLite `am_record`（`entry=curiosity` 且非 forgotten/retracted）→ `buildAutoWriteReviewPacket`；
  2. 真实 dsh-self-improved `~/.dsh/memory/memory.db`（active memories，只读 JOIN meta）→ `buildHarnessNativeMemoryPacket`；
  3. 真实鱼日记 `~/.dsh-fish/diary/YYYY-MM-DD.md` → `parseDiaryText` + `buildDiaryReviewPacket`。
- **输出**：packet + 计数 meta 到 `--out`（默认 `%TEMP%\opencode\x08-short-sample`），全部 `pending_owner_review`，不生成标签。短时采样是 **pilot/临时真实数据评测**，不是 30 天纵向研究结论，不替代主人盲评/问卷/X-02 抽检。
- **回访安排**（待主人定）：可做 T0 基线 + 短时回访（例如 T+7 天，而非等 30 天）；问卷仍按 instrument pack 填写，`wave` 枚举 `baseline`/`day30` 仅为兼容既有 schema，实际回访日期写入 `at`，报告中不得把短时回访写成“已满 30 天纵向证据”。

## 3. 真实数据 7 天窗试跑（2026-12-30，只读）

命令：

```powershell
cd D:\Documents\deepseek-harness\default-workspace\associative-memory
node scripts/x08-short-sample.mjs --out "$env:TEMP\opencode\x08-short-sample-20261230" --window-days 7 --size 20 --seed x08-short-v1
```

结果（输出只到 `%TEMP%\opencode\x08-short-sample-20261230`；meta 副本 `evidence/x08-short-sample-20261230.sampling-meta.json`）：

| 来源 | 锚点 | 窗起点 | 全部 | 窗内 eligible | sampled | 标签 |
|---|---|---|---:|---:|---:|---|
| associative-memory `am_record` | `2026-12-29T15:57:38.923Z` | `2026-12-22T15:57:38.923Z` | 2264 | **490** | **20** | `pending_owner_review` |
| dsh-self-improved `memory.db` | `2026-12-29T13:42:03.388Z` | `2026-12-22T13:42:03.388Z` | 123 | **27** | **20** | `pending_owner_review` |
| fish `diary` | `2026-12-30` | `2026-12-24` | 40 文件/243 段 | **12** | **12** | `pending_owner_review` |

- 说明：`am_record` 窗口内 490 条（older 1774）；`memory.db` 窗口内 27 条（older 96）；`diary` 窗口内 12 段（文件 2026-12-24..30，older 231）。日记不足 20 条不补足（sampled=12），如实反映短窗样本量。
- 同日全量只读 pilot 仍保留：`memory.db` 123→20、`diary` 243→20、`am_record` 2264→20（见 `x-08-real-memory-temp-eval-20261230.md`）；短窗版是新的默认口径。
- 未改真实 DB/文件；真实正文仅在临时目录；没有生成任何 label/questionnaire；answered/selfRecall 仍 0。

## 4. 代码 / 测试

- 新增纯函数 `src/services/x08-short-sampling.mjs`：`toEpochMs`、`windowCutoffMs`、`latestEpochMs`、`filterItemsInWindow`、`diaryCutoffDate`、`dateOfMs`、`filterDiaryItemsInWindow`（无 I/O/无时钟、不修改输入；非法时间/空输入不编造锚点）。
- 新增只读 CLI `scripts/x08-short-sample.mjs`：`sampleShortFm` / `sampleShortHarness` / `sampleShortDiary` / `sampleShortTerm`；只读 SQLite/文件，输出 packets + counts meta；`--skip-*` 可按来源跳过。
- 新增 `test/x08-short-sampling.test.mjs` **3 tests**（时间解析/窗截止/非法窗；含边界/未来/非法项过滤与不修改输入；日记自然日窗含首尾/显式 anchor/空输入）。
- 复现：`node --test --test-concurrency=1 --test-isolation=none test/x08-short-sampling.test.mjs` → 3/3 pass。
- 未改旧脚本/旧报告/真实 profile/config/DB；未新增依赖/定时器；真实采样无需写库。

## 5. 未决

- 盲评 20+10、依赖/自主问卷、延迟回忆仍需主人（按 instrument pack 填写）；短时采样/真实记忆文件只作临时真实数据评测，不能替代真人标签。
- answered 10 与 selfRecall 抽检仍需真实 `am_question(state=answered)` / `am_touch` 产物；真实库目前仍 answered=0、touch=0。
- X-08 仍 `[~]`；不把短时 pilot 写成研究结论或合格结论。
