# 2026-12-30 剩余四项执行清单（M0-05 / M2-05 / X-07 / X-08）

> 口径：`../../../REMAINING_TASKS.md`、`../../../START_HERE.md`、`../../design/associative-memory-tasks-v1.1.md`（任务表 v1.1）。
> 本轮只做主人点名的 4 项 `[~]`：**M0-05、M2-05、X-07、X-08**；其余 `[x]` 不重做、不重开 gate、不改旧报告/旧证据。
> 硬边界：真实安装/绑定已完成，**不重装、不再切 backend、不做真实灰度/回滚、不改真实 profile/config/DB/native/`dsh-self-improved`**；真实库只读；不编造真人数据/标签/问卷；不自行把 gate 改 PASS。
> 基线：沙盒 `npm test` = **766 / 766 pass**（2026-12-30 开工复跑，exit 0）。

## 0. 总清单

| # | 任务 | 本轮工程动作 | 验收/验证 | 状态 |
|---|---|---|---|---|
| 0 | 清单 | 本文件 | 四任务逐项拆解，先列后做 | [x] |
| 1 | X-07 `dependency_autonomy` 接线 | 事件 schema/validator + 有界 collector 聚合 + gated `handle.internal` 录入（真实问卷响应，不伪造）；更新 wiring | 新增单测 + 相关旧测更新；全量 `npm test` 绿；新报告 `x-07-dependency-autonomy-wiring-report.md` | 进行中 |
| 2 | 活插件 host 桥/工具/telemetry | 插件壳：agent/pre-step 调 `descriptor.beforeMemoryStep` + `handle.internal.projectForStep` 并注入 provider-marked 消息；默认启用 per-owner telemetry；注册 `assocmem_touch` DSH tool | 新单测（fake ctx + 真 provider/Repository）+ 隔离 web 探针（真 fish 1.3.5）；同步活插件；不重启/不改配置 | 待做 |
| 3 | M0-05 | 隔离真 fish 1.3.5 补证：descriptor 三读口、bind（首绑无 projection）、projection turnId/sections/context、wake-now、release 后拒、unregister；回填 12-30 真部署只读事实 | 探针 JSON + 新报告 `m0-05-real-fish-bridge-probe-report.md`；不把隔离写成真实验收 | 待做 |
| 4 | M2-05 | 真实部署只读审计（transfer journal/备份大小+sha/DB 只读计数/config 只读）；native/dsh-self-improved 注入面静态只读观察；新增回滚/观察 checklist | 新报告 `m2-05-real-deployment-readonly-audit-report.md`；不触发任何切换/回滚 | 待做 |
| 5 | X-08 | 真实只读采样已跑（20/2264、answered 0、selfRecall 0）；补主人盲评/问卷录入与汇总 CLI（不生成标签）+ 状态报告；请主人做真人部分 | 新脚本单测 + 新报告 `x-08-owner-review-workflow-report.md`；真人数据未回填前保持 `[~]` | 待做 |
| 6 | 收尾 | 更新任务表/README/REMAINING_TASKS/state.json 只写已证事实；镜像 workspace；同步活插件 | 全量 `npm test`；任务表计数复核；不自行 PASS gate | 待做 |

## 1. X-07 — `dependency_autonomy` 接线

- **验收点（任务表 L172）**：指标名/单位/分母/观察窗/判定者成文并接事件；fixture 验分母；不把观察指标当硬验收。
- **现状**：18 PARTIAL / 1 NOT_WIRED；唯一缺口 `dependency_autonomy` 仅 schema（`x-08-sampling.mjs` 有 `validateDependencyAutonomyResponse` / `summarizeDependencyAutonomy`），无事件入口、无 collector 聚合。
- **改文件**：
  - `src/telemetry/metrics.mjs`：`dependency_autonomy.wiring → PARTIAL`；新增白名单字段 `wave`（enum baseline/day30）、`lessRealContact`/`canRefuse`/`canPause`（1..5 整数）、`pausedCount`/`refusedCount`/`disconnectedCount`（≥0 整数）；validator 收紧；`sampleId` 已有。
  - `src/telemetry/collector.mjs`：新增有界 Map（key=`wave+sampleId`，cap 512，同 key 覆盖不双计）与 `summary.dependencyAutonomy`（n、三项均值、counts 合计；n=0 → 均值 null）；`window.summary` 由同一 accumulator 重算。
  - `src/provider/handle.mjs`：新增 gated `handle.internal.recordDependencyAutonomy({sessionId, context, response})`（及 `dependencyAutonomy` 命名空间）；必须显式 sessionId + Session Gate + 非 global paused；用 `validateDependencyAutonomyResponse`；只发事件，不写 DB、不持久化；无 telemetry 返回 UNAVAILABLE。
  - `test/x07-dependency-autonomy.test.mjs`（新增）；更新 `test/x07-metrics-closure.test.mjs`、`test/metrics-fixture.test.mjs` 的 wiring 断言（19 PARTIAL / 0 NOT_WIRED）；`use` 保持 `schema_only`（真实 X-08 数据仍未回来）。
  - 新报告：`design/x-07-dependency-autonomy-wiring-report.md`。
- **验证**：`node --test --test-concurrency=1 --test-isolation=none test/x07-dependency-autonomy.test.mjs`；旧三测；全量 `npm test`。
- **仍 `[~]` 的原因**：真实 baseline/day30 问卷必须主人填写，本轮不伪造；X-07 行保持 `[~]`，工程缺口关闭。

## 2. 活插件 host 桥 / telemetry / tool

- **背景**：live plugin 仅 `registerProvider`，fish 1.3.5 不调用 `projectForStep`，`assocmem_touch` 只被 fish 白名单但无宿主 tool；telemetry 显式 `null` → 真实库只有迁移来的 2264 条。
- **改文件**：`harness/dsh-plugin-associative-memory/index.mjs`（+ 沙盒同步/活插件同步）；新增 `test/associative-memory-plugin-bridge.test.mjs`。
  - `telemetry`：默认交给 provider 自带 per-owner collector；仅 `config.telemetry === false` 时关闭。
  - 捕获 descriptor/handle：wrap `provider.registerConsumer`，按 owner/session 记录；dispose 清理。
  - `agent/pre-step`：`await next()`；仅 `decision.kind==='enter'` 且 messages 数组；取 sessionId；找到 ownsSession 且 connected 的 consumer；调用 `descriptor.beforeMemoryStep({...payload, decision})`（异常吞掉并记录，绝不打挂轮次）；调用 `handle.internal.projectForStep({...payload, decision})`；`ok && text` 才注入 `{role:'user', source:{kind:'plugin:dsh-fish-associative-memory', form:'memory-projection'}}`；按 session+turnId/文本去重（有界 map）。
  - `assocmem_touch` DSH tool：`ctx.inject(['tools'], …)` 注册 `{name, description, parameters, output:{schema,render}, execute}`；`execute(args, exec)` 从 `exec.agent?.session?.header?.id`（兼容 `exec.session?.header?.id`/`exec.sessionId`）取 sessionId；context 用捕获 descriptor 的 `sessionContext(sessionId)`；调用 `handle.internal.assocmem_touch({...args, sessionId, context})`；`attemptId` 缺省用 `exec.callId`；返回结构化 canonical value（output.render 输出文本）。
  - 不自动改 backend、不写 fish config、不新增依赖/定时器。
- **验证**：单测；隔离 web profile 真 fish 1.3.5 加载插件壳 + 真 session 探针；全量 `npm test`。

## 3. M0-05 — 隔离真 fish 补证 + 真部署回填

- **验收点（L114 原文）**：完整真实 `bindSession(sessionId, context)`（首绑无 projection）、`contextForStep`/`beforeMemoryStep`/`sessionContext`、`projection.turnId`/`sections`/`context`；首绑不崩；`handle.manifest`/`status`；`fish:wake-now` 结论；release 后拒绝。
- **做法**：
  - 复用隔离 web profile + 合成 fish root（`.isolated/m0-05-bridge/`，全新副本，不动真实）；用新插件壳 + 真实 fish 1.3.5 `lib/index.js`；探针插件捕获 descriptor 的三个读口与真 provider handle；用真实 DSH headless/fake-LLM 或 web profile 发起两步 pre-step，让桥真实调用 `beforeMemoryStep` + `projectForStep`。
  - 捕获：首次 bind 无 projection、带 projection 的 bind、`contextForStep`/`sessionContext` 结果、`projection.turnId/sections/context`（合成文本）、`handle.manifest/status`、`fish:wake-now` 是否出现及长文本、`releaseSession` 后 `projectForStep`/recall 拒绝、`off()` unregister 后 `fishMemory.list()` 为空且 handle disposed。
  - 真实部署只读回填：`evidence/owner-switch-response.txt`、`owner-status-after.txt`、`memory-transfer.json`、DB 只读 counts（2264/0…）、sha256 核对备份（见 M2-05 报告）；明确「owner API 切换，不是设置页点击」。**不重装、不再切**。
  - 新报告：`design/m0-05-real-fish-bridge-probe-report.md`。
- **注意**：隔离与真部署分开写；真实设置页 UI 未验继续列为边界，不改写成已验。

## 4. M2-05 — 真实部署只读审计 + checklist

- **验收点（L159）**：影子读到 owner:desk 副本；owner 设置页确认后切换；观察 native/dsh-self-improved 是否同时注入；默认 native 不动；切换/断开/回滚有备份与审计；故障即停回 native；checklist + 演练记录。
- **做法（只读，不切换）**：
  - 校验 `memory-transfer.json` 字段（id/from/to/phase/count/error/backup/hash）、备份文件大小与 sha256 实际重算、transfer id 与 owner-switch-response 一致；DB `readOnly:true` 计数 + `integrity_check`（只读）。
  - 静态只读核对 fish 1.3.5：native 自动注入仅在 `backend==='native'` 时运行（`memory-provider.js` 对应行），当前 backend=associative-memory-m1；检查 desktop profile 是否安装 `dsh-self-improved` 及其是否注入（只读 package.json/文件搜索，不修改/不调用）。
  - 新报告：`design/m2-05-real-deployment-readonly-audit-report.md`（含回滚前置检查 checklist、未获放行声明）。
  - 保持 `[~]`：真实设置页点击确认、真实灰度/回滚观察未授权/未执行。

## 5. X-08 — owner 盲评/问卷工作流 + 状态

- **验收点（L173）**：30 天回访、延迟回忆、主人盲评 20+10、依赖/自主问卷、敏感卡选择率与信任、可选 15–20 人对比、callback 随机周、稳定后 30 天 A/B；知情/样本/停损/判定。
- **本轮工程动作**：
  - 新增 `scripts/x08-review.mjs`：读取采样输出目录的 packet + 主人手填的 `labels.json`/`questionnaire.json`，用纯函数 `summarizeReviewLabels` / `summarizeDependencyAutonomy` 输出汇总；**不生成标签、不替填、不写真实库**；缺文件/空标签诚实输出 0 / null。可选 `--record-dependency` 仅本地校验输出（不写 DB）。
  - 新单测 `test/x08-review.test.mjs`（CLI 校验/空输入不伪造/拒绝重复 sampleId/未知标签）。
  - 新报告 `design/x-08-owner-review-workflow-report.md`：列出当前真实只读采样事实（20/2264、answered 0、selfRecall 0、标签 pending）、主人下一步操作（在临时目录人工标注 20 条 → 跑脚本）、真人项清单与「未做就不是完成」声明。
  - 保持 `[~]`：真人标签/问卷/回访未做，不编造。

## 6. 收尾

- 镜像到 `D:\Documents\deepseek-harness\default-workspace\associative-memory`（src/test/scripts/harness/design 新报告）。
- 同步活插件（备份后复制 `index.mjs` + `src/`；不重启 DSH、不改 profile/config/DB）。
- 更新任务表（`design/associative-memory-tasks-v1.1.md` 两处：pack 根/workspace）、`README.md`、`REMAINING_TASKS.md/json`、`state.json` 只写已证事实；旧报告不动。
- 最终全量 `npm test` + 任务表计数脚本；未获真人数据/放行的项保持 `[~]`。

## 7. 执行结果（2026-12-30 回填）

- X-07：`dependency_autonomy` wiring → PARTIAL，wiring 19 PARTIAL / 0 NOT_WIRED；`test/x07-dependency-autonomy.test.mjs` 4 测；报告 `x-07-dependency-autonomy-wiring-report.md`；任务仍 `[~]`（真实 X-08 问卷未填）。
- 活插件 host bridge：`src/plugin/host-bridge.mjs` + `harness/dsh-plugin-associative-memory/index.mjs` + `test/associative-memory-plugin-bridge.test.mjs` 4 测；同步至 `...associative-memory-harness-pack-20261229-extracted\harness-plugin\dsh-plugin-associative-memory`（备份 `.isolated/live-plugin-backup-20261230`）；活插件壳冒烟 `plugin-shell-smoke.json` ok=true；DSH 运行中未重启，新桥需重载生效；未改 backend/config/DB。
- M0-05：→ `[x]`；隔离真 fish 1.3.5 + 真 DSH 宿主桥探针 `.isolated/m0-05-bridge/bridge-report.json`、`bridge-observed-decisions.json`；报告 `m0-05-real-fish-bridge-probe-report.md`；12-30 真部署只读回填；不宣称真实设置页 UI 点击/write·update·consolidate 真实语义。
- M2-05：只读审计报告 `m2-05-real-deployment-readonly-audit-report.md`；仍 `[~]`（真实设置页点击/真实灰度/回滚/运行期同时注入未做、未获放行）。
- X-08：`scripts/x08-review.mjs` + `test/x08-review.test.mjs` 4 测 + 报告 `x-08-owner-review-workflow-report.md`；真实只读采样 20/2264、answered 0、selfRecall 0、标签 0（pending_owner_review）；仍 `[~]`。
- 全量 `npm test`：**778 / 778 pass，0 fail，0 skipped**（pack 沙盒与 workspace 沙盒均复跑）；任务表 45 = **38 [x] / 7 [~] / 0 [ ]**；DEC 9/9 `[x]`。
