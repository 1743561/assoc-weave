# M2-06 / M2 gate 报告 — 双模验收与 M2 exit（本地/隔离证据审计）

> 2026-12-29 · 任务原文：`../../design/associative-memory-tasks-v1.1.md` M2-06（及 M2-05 清单 `design/m2-05-gray-rollback-plan.md`）。
> 结论：**M2 exit 不通过（NOT PASSED）→ M2-06 记 `[~]`**。本地/隔离层的大部分回归与六条架构验收证据已齐（见 §1 矩阵）；但 M2 exit 的硬条件缺三块：**M2-04 真实设置页 UI**、**M2-05 真实灰度/回滚**（M0-09 STOP）、**X-08 依赖/自主与真人观察**。不把本地 741/741 全绿说成 M2 通过。

## 0. 一句话

M2 的本地实现（consolidate / transfer 六步 / 清理导出 / 模式路由 / 关联 / 设置后端）和 M2-05 隔离演练都已有测试或脚本证据；但「主人能看/删/断开、灰度切换可回滚、双模同一天真人验收」这些**真实使用面**还缺。按任务表“证据齐了才改 `[x]`”，M2-06 保持进行中，等 M0-09 STOP 解除 / M2-04 UI / M2-05 真实灰度 / X-08 数据回填。

## 1. 矩阵：六条架构验收 + M2 回归 + 双模（本地/隔离）

| 验收项 | 覆盖它的证据（可重跑） | 本地判定 | 边界／缺口 |
|---|---|---|---|
| 架构验收 1：注入不改 touch | `test/touch-service.test.mjs`（真 handle `internal.projectForStep` ×50 后 records/touch/audit/meta 全等 + 同轮 self_recall 拒 `INJECTED_THIS_TURN`）；`test/projection-wiring.test.mjs`、`test/recall.test.mjs` | ✅ 本地通过 | 只证「系统没代写」；不证明她不是被提示后自呼（X-02 抽检 / DEC-06） |
| 架构验收 2：Write Gate 边界 | `test/write-gates.test.mjs`、`test/write-service.test.mjs`（curious/herWords 正反例、skip/park/retry 不否决、anchor 拒绝分支） | ✅ 本地通过 | 真 fish 宿主调用 `write` 无调用点（M0-08 未证实） |
| 架构验收 3：幂等与恢复 | `test/idempotency.test.mjs`、`test/repository.test.mjs`、`test/indexer.test.mjs`（提交后索引前崩溃/重建）、`test/m1-exit.e2e.test.mjs` | ✅ 本地通过 | 真实跨进程并发/真实宿主未验 |
| 架构验收 4：删除与派生链 | `test/cleanup.test.mjs`、`test/cleanup-wiring.test.mjs`、`test/dnm-fullpath.test.mjs`、`test/evidence-lifecycle.test.mjs`；硬指标 `deletion_residual=0` | ✅ 本地通过 | 备份按保留期；不宣称备份瞬时 0 |
| 架构验收 5：跨模式一致 | `test/recall-router.test.mjs`（companion/task/mixed 同事实同 confidence/证据/validFrom，仅排序/配额/口吻变）；`test/m15-exit.e2e.test.mjs` #1（三 mode 记录与线索一致） | ✅ 本地通过 | mode 路由是规则测试；“同一天真人 companion/task 场景”未做（需 X-08 / 真实接入） |
| 架构验收 6：Anchor 与邂逅闸门 | `test/x01-anchor-closure.test.mjs`（pin/unpin/safety notice/ack/revoke）、`test/encounter.test.mjs`、`test/encounter-service.test.mjs`、`test/m15-exit.e2e.test.mjs` | ✅ 本地通过 | anchor 真实宿主流程未验 |
| M2-01 consolidate 回归 | `test/consolidate-service.test.mjs` 24＋`test/consolidate-provider-wiring.test.mjs` 12＋`test/bug-hunt-m2-round2.test.mjs` 7 | ✅ 本地通过 | — |
| M2-02 transfer 回归 | `test/transfer-service.test.mjs` 15（含 fish dual 三场景：fish→fish、native→fish、fish→native）＋`test/bug-hunt-m2-round2.test.mjs` 7 | ✅ 本地通过 | 真实 fish native 端点/设置页未跑（M2-05 仅 fake native 隔离演练） |
| M2-03 删除/导出回归 | `test/cleanup.test.mjs` 16＋`test/cleanup-wiring.test.mjs` 2＋`test/bug-hunt-m15-round6.test.mjs` | ✅ 本地通过 | — |
| 双模跨模式一致（task 需求） | `recall-router` / `m15-exit` #1 跨 mode 断言；`mode-router` 单测 | ✅ 规则/隔离层通过 | 未做「同一天 companion／task」端到端剧本；无真实接入/真实用户 |
| 关系连续性 | `test/association-service.test.mjs`、`test/bug-hunt-m2-round1.test.mjs`、`test/bug-hunt-m15-05.test.mjs` | ✅ 本地通过 | 真实长程连续性只能由 30 天 X-08 观察 |
| M2-04 设置/审计真实 UI | `test/settings-service.test.mjs` 10＋`test/settings-ui.test.mjs` 4＋`test/settings-slot-probe.test.mjs` 1；隔离 web profile probe bundle；**`m2-04-ui-browser-check-report.md`：本地独立 owner HTTP UI 在 Chromium 真实渲染（10 区域 + why remembered 来源链，内存隔离库）**；**`m2-04-slot-browser-check-report.md`：隔离 web profile 的 DSH settings.section probe 在真实浏览器设置导航出现「Associative Memory M2-04」并挂载（`data-m2-04-settings-slot="mounted"`，无 console error）** | ⚠️ 部分（本地 owner UI 浏览器实测通过；DSH slot 探针隔离浏览器渲染通过） | **probe 是静态最小页未接真实数据；真实 desktop profile／真数据／真实 fish 设置页未证**（M2-04 仍 `[~]`） |
| M2-05 灰度/回滚 | `.isolated/m2-05/rehearse.mjs`（真实 fish `transferMemory` + provider `handle.transfer` 六步：影子读、切换、回滚、故障停回 native）；`design/m2-05-gray-rollback-plan.md` checklist | ⚠️ 部分（隔离演练通过） | **真实灰度未做**；native/dsh-self-improved 同时注入未观察；M2-05 仍 `[~]` |
| 依赖／自主观察 | `test/x08-sampling.test.mjs` 8（问卷 schema 校验/汇总工具）；`design/x-08-user-study-plan.md` | ❌ 无数据 | X-08 未执行：30 天回访、20+10 盲评、问卷均未做（不能编造） |

## 2. M2 exit 判定

| Exit 条件 | 判定 | 说明 |
|---|---|---|
| consolidate gate 可回滚 | ✅ 本地通过 | M2-01 独立 review 可交 |
| transfer 六步可重试、可核对、不丢字段 | ✅ 本地通过 | M2-02 独立 review 确认 687/687；M2-05 隔离演练真实 fish 事务完成 |
| 导出／删除清理覆盖 FTS／向量／回执／备份并有 deletion_residual 证据 | ✅ 本地通过 | deletion_residual=0 可检索现场 |
| **完整设置页与审计视图让主人能看／删／断开** | ❌ 未证 | M2-04 `[~]`：只有后端 view-model + owner HTTP UI + 隔离 settings.section probe（mock/HTML 200），无真实页面渲染/真实数据 |
| **灰度切换与回滚演练通过** | ❌ 未证（真实） | 隔离演练通过；真实 fish 设置页确认、native/dsh-self-improved 同时注入观察、真实灰度**被 M0-09 STOP 阻塞** |
| 跨模式一致、关系连续性、同一天 companion/task 验收 | ⚠️ 本地规则/隔离通过；真人场景未做 | 需 X-08 或真实接入后的场景记录 |
| 收集依赖／自主观察 | ❌ 无数据 | X-08 未执行 |
| **M2 gate 报告** | ✅ 本文件 | 结论：**不通过**（本地层可继续；真实 exit 不放行） |

**M2-06 状态：`[~]`（进行中）** — 本地/隔离矩阵与缺口审计已交；不把本地 741/741 全绿写成 M2 通过。

## 3. 解除阻塞的路径

1. M0-09 STOP 解除（真 fish `index.js.apply`/真实设置页 UI/M0-04 unregister 等补齐，主人 DEC-08/09 拍板）。
2. M2-04 真实页面：设置页渲染、连接状态、pending→confirm、工具清单、删除/暂停/断开、审计视图。
3. M2-05 真实灰度演练：按 checklist 执行影子读→切换→观察→回滚，记录 `memory-transfer.json`/备份/审计；实测 native 与 dsh-self-improved 是否同时注入。
4. X-08：30 天回访、自动写入 20 条＋answered 10 条盲评、self_recall 抽检、依赖/自主问卷；回填 X-02/X-07/X-08 后再判 M2 exit。

## 4. 相关文件

- `design/m2-05-gray-rollback-plan.md`、`.isolated/m2-05/rehearse.mjs`、`.isolated/m2-05/rehearsal-report.json`
- `design/x-08-user-study-plan.md`、`src/services/x08-sampling.mjs`、`test/x08-sampling.test.mjs`
- `design/m1-gate-report.md`、`design/m15-gate-report.md`、`design/m2-01-consolidate-report.md`、`design/m2-02-transfer-report.md`、`design/m2-04-settings-report.md`
- 任务表：`../../design/associative-memory-tasks-v1.1.md` M2-04/05/06 行与 §4
