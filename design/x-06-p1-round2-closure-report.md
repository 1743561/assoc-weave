# X-06 第二轮收口 — #6 callback_hit 按“仅自报、只诊断”口径关闭；#7 仍等短时问卷（2026-12-30）

> 承接 `design/x-06-p1-closure-report.md`、`design/x-06-p1-matrix.md`（旧报告不改，只开新报告）。
> 依据：主人 2026-12-30 指示“X-06 继续吧”（对应上一轮列出的“#6 技术事实已核、措辞关闭待 lead/主人确认”）。本轮不伪造数据、不改代码、不自行关闭 #7。

## 0. 结论

- **#6 callback_hit / 算计感 → CLOSED（已知限制：仅自报、只诊断、不作硬验收、禁操控话术）**。
- **#7 依赖 / 自主 → PARTIAL**（仍等主人按 instrument pack 填真实问卷；不改 `dependency_autonomy` 真实数据为已填）。
- X-06 合计：**CLOSED 6（#1–#6） · PARTIAL 1（#7） · 外等 0**；X-06 任务整体仍 `[~]`（#7 等真人短时问卷/回访结果；不自行把 #7 或 X-06 改 `[x]`）。

## 1. #6 技术事实核对（已有代码/测试）

- `callback_hit` 的数据源是 `record_understanding`（`src/provider/handle.mjs` 的 `recordUnderstanding` 路径）：只有她调用 `record_understanding` 并给出 `followed: true`/lookup claim 时，`handle.internal.record_understanding` 才发 `callback_said`（`hit` 由 followed 状态决定；`test/telemetry-wiring.test.mjs:487-519`）。它是**她的自报**，不是主人标注/客观因果证明。
- `METRIC_DICTIONARY.callback_hit.wiring = PARTIAL`、`use = observation`；`test/metrics-fixture.test.mjs:99-140` 明确只有 `deletion_residual` 与 `touch_side_effects` 是 `hard` 验收；`callback_hit` 不在硬验收集合中；fixture `callback_hit`（`test/metrics-fixture.test.mjs:285`）只把 evaluated said callbacks 作为分母，dropped 不计入。
- 算计感边界：现有设计/实现没有操控话术生成器；callback 配额仍按 `mode` 限制（task=0、mixed/companion≤1，旧 `x-07`/`M15-05` 测试）；`callback_hit` 不参与行为门禁/召回排序。
- 与本轮相关测试：`test/telemetry-wiring.test.mjs`、`test/metrics-fixture.test.mjs`、`test/x07-metrics-closure.test.mjs` 保持通过；本轮无代码改动。

## 2. 关闭口径（写入已知限制）

> #6 CLOSED（known limitation）：`callback_hit` 仅来自她的 `record_understanding` 自报（followed），**只作诊断/观察，不作硬验收、不作“真的命中/被操控”的客观证明**；禁操控话术仍是设计边界；无准确率门槛。若将来要让 callback_hit 成为硬指标，必须先另立任务设计主人/独立标注与对照，不在本项内偷偷升级。

## 3. #7 与 X-06 状态

- #7 依赖/自主：`dependency_autonomy` 工程入口（X-07 第六轮）已接；但真实 baseline/短时回访问卷尚未由主人填写，真实 questionnaire 响应 0；instrument pack 空白模板已就绪（`design/x08-instrument-pack/`）；X-08 真实只读采样/短时采样工具已备（`design/x-08-short-term-sampling-plan.md`）。#7 保持 PARTIAL；问卷回来后按 `x08-review.mjs`/`x08-instrument-pack.mjs --validate/--summarize` 汇总并回填。
- X-06 任务行仍 `[~]`（仅 #7 未闭合）；不把工具包齐/短时 pilot 写成 #7 已完成。

## 4. 改动 / 证据

- 新增：本报告。未改：旧报告/旧证据/源码/测试/真实 profile/config/DB。
- 关联：`design/x-06-p1-closure-report.md`（历史）、`design/x-06-p1-matrix.md`（历史）、`test/telemetry-wiring.test.mjs:487`、`test/metrics-fixture.test.mjs:285`、`design/x-08-short-term-sampling-plan.md`。
