# X-08 真人数据调查 — harness 现有真实数据 + 只读 pilot 采样（2026-12-29）

> 任务行：`../../design/associative-memory-tasks-v1.1.md` X-08；方案 `design/x-08-user-study-plan.md`。
> 性质：**只读调查 + 只读 pilot 采样**。没有修改 `C:\Users\admin\.dsh` / `C:\Users\admin\.dsh-fish` 中任何文件或真实 DB；pilot 包只写到系统临时目录（`%TEMP%\opencode\x08-harness-packet\`），不放进仓库、不提交、不作为 X-08 证据。
> 结论：**harness 里有真实 Humans 数据（native memory / 对话 / fish 事件），但没有 associative-memory 的 `am_*` 记录/touch 审计/X-08 标签/问卷**。已用真实 `~/.dsh/memory/memory.db` 的 123 条 native memories 跑了一次**只读 20 条盲评 pilot 采样**；这些是 harness native memories（`llm-extract` 的 fact/preference），**不是 associative-memory 自动写入记录，不能替代 X-08，也不改变 X-08 `[~]`**。

## 1. 找到的真实数据（只读核对；未复制进项目）

| 来源 | 内容 | 数量/范围 | 对 X-08 的用途 |
|---|---|---|---|
| `C:\Users\admin\.dsh\memory\memory.db` → `memories` / `memories_meta` / `memories_fts` | **真实 native 记忆**：`llm-extract` 从真实会话提取的 fact / preference；带 confidence、scope、provenance=`derived`、evidence（sessionId+seq+snippet 真实原话片段）、importance、access/read 计数 | **123 条全部 active**：preference 75 / fact 48；global 39 / project 84；confidence 0.55–0.95；created_at `1796130088809`..`1798551723388`（约 2026-12-01..2026-12-29）；access_count/read_count 目前全 0 | **可做 H4「属实/有用/越界」的真实数据 pilot 盲评**（非 am_record，只是同域真实样本，作预试/校准用）；不能算 X-08 自动写入记录 |
| `memory.db` → `journal_sources` / `journal_sessions` / `journal_derived` | 真实用户消息流水（`kind=user`、`injected=0`）与派生关系 | 1721 条 source / 58 sessions / 123 derived | 真实语料：后续可作延迟回忆/抽检 stimuli 来源（需主人同意；本次未用） |
| `C:\Users\admin\.dsh\memory\affect.db` | affect 事件 | 801 条（step 751 / tick 33 / llm 16 / migrate 1），约 2026-12-13..29 | 情绪侧真实旁证；与 X-08 问卷无关 |
| `C:\Users\admin\.dsh\sessions\**\session.v4.jsonl.zstd` | 真实 DSH 会话转录 | 432 个文件 / 约 375 MB（439 个 session 目录） | 真实对话语料；未解析/未复制 |
| `C:\Users\admin\.dsh-fish\events.jsonl` | 真实 fish 事件流（她的话、听到的话、元事件等） | 5755 行 / 1.86 MB：meta 3486、utterance 1881、heard 311、voice 36、revise 11、refusal 8、narration 4、ask 3、answer 3、reunion 2、seed 1 | 真实 herWords/对话语料；可用于回顾性研究设计，但**不是 associative-memory 记录** |
| `C:\Users\admin\.dsh-fish\decisions.jsonl`、`diary\`、`out\*.md`、`archive\`、`home\`、`library\` | 真实 fish 日记/决策/输出/知识库 | decisions 132 KB；out 约 23 篇 md；diary/library 多目录 | 真实文本素材（未用于本次采样） |

**没有找到（harness 里根本不存在）**：
- 任何 `am_record` / `am_question` / `am_touch` / `am_appraisal` / `am_encounter` 等 associative-memory 表或数据（associative-memory provider 从未部署进真实 profile；`~/.dsh-fish/config.json` 的 `memory.backend` 仍 `native`）；
- `am_touch` 的 `self_recall`/`self_report` 真实审计行 → X-02 真实抽检没有样本框；
- X-08 盲评标签、`sampleConfirmed`、知情同意、依赖/自主问卷（baseline/day30）任何真实记录；
- `dependency_autonomy` 所需的暂停/拒绝/断开真实审计计数（本轮未从别处拼凑，不编造）。

## 2. 本轮做的：真实 harness native memory 只读 pilot 采样

- 新纯函数模块 `src/services/x08-harness-sampling.mjs`：`buildHarnessNativeMemoryPacket(rows, {size=20, seed, includeEvidence})`
  - 过滤 active + 非空 id/content；字段：`sampleId`（`x08hn_<16hex>`）、`memoryId`、`kind`、`content`、`confidence`、`scope`、`at`、`accessCount`、`readCount`、`evidenceCount`、`evidence`（可选；最多 3 条 `{seq, snippet}`，**snippet 截断 200 字、不带 sessionId**）；
  - 复用 `selectDeterministicSample` 的 sha256 确定性抽样；空/不足不补足；不修改输入；`readOnly` 语义（纯函数，无 I/O/时钟）。
- 新 CLI `scripts/x08-sample-harness.mjs`：
  - `node:sqlite` **`readOnly: true`** 打开 `--db`（默认 `C:/Users/admin/.dsh/memory/memory.db`）；只执行 SELECT；不写 DB；
  - 输出到 `--out`（默认 `%TEMP%\opencode\x08-harness-packet\`）：`harness-native-packet.json`、`harness-native-meta.json`；meta 标记 `openedReadOnly:true`、`labels:'pending_owner_review — this runner never creates labels'`、`note` 写明不是 X-08 associative-memory 证据。
- **实际跑了一次（只读）**：
  - `node scripts/x08-sample-harness.mjs` → `out=C:\Users\admin\AppData\Local\Temp\opencode\x08-harness-packet`；`stats`: totalRows=123、activeRows=123、preference 75 / fact 48、global 39 / project 84、`readPositive=0`；`eligible=123`、`sampled=20`；包 ~12 KB；**标签未生成**。
  - 该包是给主人做真实数据盲评 pilot 用的（判断 `accurate/inaccurate/uncertain/not_reviewed`，是否属实/有用/越界）；**本次没有替主人打任何标签**。
- 测试：`test/x08-harness-sampling.test.mjs` **2 tests**（确定性 20/123、字段与证据截断/不带 sessionId、不修改输入、过滤非 active/空、`--no-evidence`、不足不补足、空输入、类型/范围错误）。

## 3. 这能/不能算 X-08 什么

- **能**：作为真实数据的 **H4 pilot 盲评样本**（123 条真实 native memory → 20 条包）；给主人一个无需部署 associative-memory 就能先做盲评校准的材料；也可为以后 X-08 的延迟回忆/抽检设计提供真实语料（`journal_sources` 1721 条、fish events 5755 行、sessions 375 MB）——但都需主人明确同意后另行使用。
- **不能**：不能把 native memories 当成 associative-memory `am_record` 自动写入；不能把本次 pilot 记作 X-08 完成/抽检记录；不能给 `dependency_autonomy` 编数据；不能关闭 X-02/X-07/X-08；不能解除 M0-09 STOP。
- **隐私/边界**：本次读取真实 `~/.dsh/memory/memory.db` 是只读；pilot 包含真实记忆正文+证据片段，**只写到系统临时目录**、未复制进仓库/任务证据；如果要把包给主人评审，按 X-08 §3 知情/最小化/用完清理；不要把内容粘贴进报告或聊天。

## 4. 复现 / 清理

```powershell
cd associative-memory
node --test --test-concurrency=1 --test-isolation=none test/x08-harness-sampling.test.mjs   # 2/2
node scripts/x08-sample-harness.mjs --size 20 --seed x08-harness-v1                         # 只读，写 %TEMP%\opencode\x08-harness-packet
# 不使用时删除临时包（含真实内容）：Remove-Item "$env:TEMP\opencode\x08-harness-packet" -Recurse -Force
```

- 改动：新增 `src/services/x08-harness-sampling.mjs`、`scripts/x08-sample-harness.mjs`、`test/x08-harness-sampling.test.mjs`（2 测）、`design/x-08-harness-realdata-note.md`；未改 `~/.dsh` / `~/.dsh-fish` 任何真实文件/DB。
- 全量 `npm test` → **764 / 764 pass，0 fail，0 skipped**（2026-12-29）。
- 任务表状态不变：X-08 仍 `[~]`；真实 30 天回访、20+10 盲评、问卷、self_recall 真实抽检仍需真人完成。
