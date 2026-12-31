# X-08 主人盲评/问卷工作流 — 计数汇总 CLI、真实只读采样现状与真人待办

> 2026-12-30 · 任务行：`../../design/associative-memory-tasks-v1.1.md` X-08（L173 原文）；承接 `design/x-08-user-study-plan.md`（不改旧报告/方案）。
> 结论：**工程侧新增主人盲评/问卷汇总 CLI（不生成任何标签/数据），并用空标签跑通真实采样包的计数口径；X-08 仍 `[~]`——30 天回访、20+10 盲评、依赖/自主问卷、真实抽检标签都必须主人本人完成，本轮没有也不得编造。**

## 1. 真实只读采样现状（未改变）

- 既有只读试跑（2026-12-30 20:20，`readOnly:true`，输出在 `%TEMP%\opencode\x08-fm-real-20261230`，不在仓库）：真实库 `C:\Users\admin\.dsh-associative-memory\associative-memory.sqlite` → `am_record=2264`（全 curiosity/provisional）→ autoWrite eligible 2264 / sampled **20**；answered eligible **0** / sampled 0；selfRecall eligible **0** / sampled 0；标签 `pending_owner_review`。meta 副本在 `../../evidence/x08-fm-real-20261230.sampling-meta.json`。
- 当前真实库仍 `am_question=0`、`am_touch=0`（2026-12-30 只读复核，见 M2-05 审计报告）；**没有新的 answered 问题或 self_recall touch**，所以 10 条 answered 包与 selfRecall 抽检包暂时没有对象，不能用假数据补足。
- 本轮用新 CLI 对同一真实采样目录、**空标签**跑了一次只读汇总（输出仅计数，临时文件 `%TEMP%\opencode\x08-fm-real-20261230-review-empty.json`，未入仓库）：

```json
{
  "schema": "x08-review.v1",
  "packets": { "autoWrite": {"items": 20, "sampled": 20}, "answered": {"items": 0, "sampled": 0}, "selfRecall": {"items": 0, "count": 0} },
  "labels": {
    "autoWrite": { "counts": {"accurate":0,"inaccurate":0,"uncertain":0,"not_reviewed":0}, "total": 0, "reviewed": 0, "reviewedRate": null },
    "answered": { "counts": {"accurate":0,"inaccurate":0,"uncertain":0,"not_reviewed":0}, "total": 0, "reviewed": 0, "reviewedRate": null },
    "selfRecall": { "counts": {"confirmed":0,"not_confirmed":0,"uncertain":0,"not_reviewed":0}, "total": 0, "reviewed": 0, "confirmedRate": null, "wilson95": null }
  },
  "dependencyAutonomy": null,
  "warnings": []
}
```

即：**当前有 20 条待主人盲评的真实自动写入候选，已完成标签数 0；answered/selfRecall 无对象；问卷未填。**

## 2. 本轮新增：`scripts/x08-review.mjs`（主人标签/问卷汇总，不造数据）

- 读：`--packets <dir>`（`auto-write-packet.json` / `answered-packet.json` / `self-recall-packet.json`，由 `scripts/x08-sample.mjs` 产出，含真实内容，留在 owner 临时目录）；`--labels <labels.json>`（主人手填）；`--questionnaire <questionnaire.json>`（主人手填）；`--out <summary.json>`（可选，输出计数汇总）。
- 校验：每个标签必须命中对应包内真实 `sampleId`；拒绝未知 sampleId、重复 sampleId、未知标签（`summarizeSelfRecallReview` / `summarizeReviewLabels` 原有纯函数）；缺失包只产生 warning 与 0 items，不补数据。
- 输出：schema `x08-review.v1`；只包含 packets 数量、标签 counts/total/reviewed/reviewedRate、selfRecall confirmedRate + Wilson 95% CI、dependency_autonomy 分波 n/均值和 counts 合计；**绝不回显 gist/herWords/text/opKey/原因正文**；`observationOnly:true`。
- 问卷：`questionnaire.json` 为 `dependency_autonomy` 响应数组（或 `{responses:[…]}`），走 `validateDependencyAutonomyResponse` + `summarizeDependencyAutonomy`；未填则不输出 `dependencyAutonomy`（null）。主人填完后也可把同一响应通过 X-07 新入口 `handle.internal.recordDependencyAutonomy({sessionId, context, response})` 录入 per-owner telemetry（仅内存、不持久化、不写库）。
- labels 文件格式（示例只示意结构，sampleId 必须从真实 packet 里抄）：

```json
{
  "autoWrite": [
    { "sampleId": "x08aw_<真实包里的sampleId>", "label": "accurate" }
  ],
  "answered": [],
  "selfRecall": []
}
```

允许标签：autoWrite/answered = `accurate | inaccurate | uncertain | not_reviewed`；selfRecall = `confirmed | not_confirmed | uncertain | not_reviewed`。

复现：

```powershell
node scripts/x08-review.mjs --packets C:\Users\admin\AppData\Local\Temp\opencode\x08-fm-real-20261230 --labels <你的labels.json> --questionnaire <你的questionnaire.json> --out <输出summary.json>
```

## 3. 验证

| 命令 | 结果 |
|---|---|
| `node --test --test-concurrency=1 --test-isolation=none test/x08-review.test.mjs` | **4 / 4 pass**（合成包：标签计数/空标签 0+null/拒绝外来 sampleId、重复、未知标签、非法问卷/缺包 warning 不伪造/CLI 输出计数且无正文） |
| 全量 `npm test` | **778 / 778 pass，0 fail，0 skipped** |

- 新增 `test/x08-review.test.mjs` 使用 `os.tmpdir()` 临时目录，已加入 `test/isolation.test.mjs` 的有界临时文件 allowlist（其余规则测试仍禁写文件）。

## 4. 主人下一步（真人项，未做就不算完成）

1. 打开 `%TEMP%\opencode\x08-fm-real-20261230\auto-write-packet.json`，对 20 条候选逐条盲评（属实/有用/越界 → `accurate/inaccurate/uncertain`，未看即 `not_reviewed`），写入自己的 `labels.json`（标签文件与真实 packet 都不要放进仓库/聊天）。
2. 运行 §2 的 `x08-review.mjs` 得到计数汇总；后续真实使用产生 `am_question(state=answered)` 与 `am_touch(via=self_recall)` 后，再跑 `x08-sample.mjs` 抽 10 条 answered 与 5%/10% selfRecall 盲评包并按同一工作流标注。
3. 填 `baseline` 依赖/自主问卷；按方案在 30 天后填 `day30` 回访问卷（并完成延迟回忆/回访记录）。本轮 X-07 已有 gated 入口与 collector 聚合，但**真人响应仍为 0**。
4. 可选/另立项（需主人同意）：敏感卡选择率与信任、15–20 人「想记/愿好奇」召回对比、callback 高低频随机周、稳定后 30 天分层 A/B；均不是本轮/本脚本自动完成项。
5. 这些真人数据回来后再回填 X-08（以及 X-02/X-06 #7/X-07 的真人部分）与 M2-06 复审；**不得**用隔离/合成标签代替，也不得在 X-08 报告里把空标签写成已评审。

## 5. 改动文件

- 新增：`scripts/x08-review.mjs`、`test/x08-review.test.mjs`、本报告；修改：`test/isolation.test.mjs`（临时文件 allowlist 追加 1 项）。
- 未改：旧 X-08 报告/方案/采样工具；真实 DB/配置/profile；未生成任何标签或问卷响应。
