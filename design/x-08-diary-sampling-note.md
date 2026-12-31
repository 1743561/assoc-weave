# X-08 日记真实记忆采样 — 主人提供的记忆文件作 pilot 采样数据（2026-12-29）

> 任务行：`../../design/associative-memory-tasks-v1.1.md` X-08；承接 `design/x-08-harness-realdata-note.md`。
> 输入：主人指定 `C:\Users\admin\.dsh-fish\diary\2026-11-27.md`（真实 fish 日记 / 记忆文件，只读）。
> 性质：**只读 pilot 采样**。没有修改任何 diary 文件或真实 DB；采样包只写系统临时目录（`%TEMP%\opencode\x08-diary-packet\`），不放进仓库、不作 X-08 完成证据、不生成任何标签。

## 1. 输入与结果

### 主人指定的单个记忆文件
- 文件：`C:\Users\admin\.dsh-fish\diary\2026-11-27.md`（真实日记，859 字节，5 个空行分隔段落，301 字）。
- 解析：`parseDiaryText` → 5 条段落记忆项，id `diary-2026-11-27-p1…p5`（日期来自文件名，段落按出现顺序编号）。
- 采样：`size=20`，eligible=5 → **sampled=5（不足 20 不补足、不编造）**；包写：
  - `C:\Users\admin\AppData\Local\Temp\opencode\x08-diary-packet\single-2026-11-27\diary-packet.json`
  - `…\diary-meta.json`（`labels: pending_owner_review — this runner never creates labels`）
- 字段：每条 `{sampleId: 'x08dy_<16hex>', diaryDate, paragraph, content, chars}`；排序按 sha256(seed\0x08-diary\0id) 确定性。

### 整个 diary 目录（可选更大真实语料）
- `C:\Users\admin\.dsh-fish\diary\`：**38 个** `YYYY-MM-DD.md`（2026-10-31..2026-12-27），共 **239 段**、13,953 字。
- `node scripts/x08-sample-diary.mjs --size 20` → eligible=239、**sampled=20**；包写：
  - `C:\Users\admin\AppData\Local\Temp\opencode\x08-diary-packet\all-diaries\diary-packet.json`

## 2. 工具与测试

- `src/services/x08-diary-sampling.mjs`（纯函数、无 I/O、无时钟、确定性）：
  - `parseDiaryText(text, {date})`：去 BOM/CRLF，按空行分段，trim，跳过空段；输出 `{id, diaryDate, paragraph, content, chars}`；
  - `buildDiaryReviewPacket(items, {size=20, seed='x08-diary-v1'})`：过滤空 id/正文，复用 `selectDeterministicSample` 确定性抽样；返回冻结包 `{schema:'x08-diary-pilot.v1', packet:'x08-diary-memory-pilot-review', source:'fish diary markdown … — NOT associative-memory am_record', seed, requestedSize, eligible, sampled, items, note}`。
- `scripts/x08-sample-diary.mjs`：`--diary <file-or-dir>`（默认 `~/.dsh-fish/diary`）、`--out <dir>`（默认 `%TEMP%\opencode\x08-diary-packet`）、`--size`、`--seed`；只读 diary 文件；只写 `diary-packet.json` + `diary-meta.json`；不打印正文、不生成标签。
- `test/x08-diary-sampling.test.mjs` **2 tests**（分段/CRLF/空段/无日期 id、确定性抽样、不足不补足、size=0/空输入、不改输入、非法入参抛错）。
- 全量 `npm test` → **766 / 766 pass，0 fail，0 skipped**（2026-12-29）。

## 3. 这算 X-08 什么 / 不算什么

- **能**：真实记忆文本的 **H4 式 pilot 盲评数据**（主人可对 `diary-packet.json` 的 20 条/5 条做 `accurate / inaccurate / uncertain / not_reviewed`、是否属实/有用/越界的预试）；真实 fish 日记段落作为记忆素材自然、可用。
- **不能**：日记段落不是 associative-memory `am_record` 自动写入记录（无 `entry/kind/confidence/evidence` 等 canonical 字段）；不能替代 X-08 的 20 条自动写入 + 10 条 answered 盲评；没有 `am_touch` self_recall 审计、没有问卷、没有 `sampleConfirmed`；**X-08/X-02/X-07 的 dependency_autonomy 仍 `[~]`**，任务盘面不变（37[x]/8[~]/0[ ]，DEC 9[i]）。
- **隐私**：diary 包包含真实日记原文，只在系统临时目录；不要复制进仓库/任务证据/聊天；用完可删：`Remove-Item "$env:TEMP\opencode\x08-diary-packet" -Recurse -Force`。
- 本文件只记录计数与字段，不摘抄日记正文。

## 4. 复现

```powershell
cd associative-memory
node --test --test-concurrency=1 --test-isolation=none test/x08-diary-sampling.test.mjs   # 2/2
# 主人指定的单个文件：
node scripts/x08-sample-diary.mjs --diary "C:\Users\admin\.dsh-fish\diary\2026-11-27.md" --out "$env:TEMP\opencode\x08-diary-packet\single-2026-11-27"
# 整个 diary 目录：
node scripts/x08-sample-diary.mjs --out "$env:TEMP\opencode\x08-diary-packet\all-diaries" --size 20
```
