# FM-06 / FM-07 / FM-08 修复报告

**日期：** 2026-12-30  
**范围：** 内部审查清单 P2 的三项控制面/验证问题。只改 settings-service、control-service、cleanup-service、settings 的 service/UI/桥接层和测试/仓库安全摘要白名单；**未改 transfer-service、handle 的 transfer 路径、provider 生命周期或真实数据/profile/config**。  
**测试：** `npm test` → **792 通过 / 0 失败 / 0 跳过**（原 787 + 新增 5 个 FM-06/07/08 回归用例）。  
**回归文件：** `test/fm-06-08-regression.test.mjs`

## FM-06：owner 记忆分页与查询

**问题：** 设置视图默认只取 50 条，独立页和 DSH 桥的 `/api/view` 不转发 `offset` / `recordLimit` / `query`，页面也没有定位控件。

**改动：**

- `settings-service.getViewModel()` 现在把 `offset`（上限 1,000,000）与 `recordLimit`（上限 500，默认仍为 50）传给 `control.list()`；查询文本走现有 `control.list()` 的 id / gist / herWords / anchorSourceRef 匹配。
- 视图返回 `memory.offset`、`memory.query`、`memory.hasMore`、`memory.hasPrevious`，同时保留原来的 `records/total/count/limit`，默认视图兼容旧调用方。
- 新增 `src/ui/settings-view-params.mjs`，只白名单转发 `query`、`offset`、`recordLimit`、`limit`；独立服务器和 DSH 桥都在取得 owner 目标之后使用它。`sessionId` / `context` / `channelId` 等伪造字段仍被忽略；`recordLimit` 仍会被服务端夹到 500。
- 独立设置页和 DSH 页新增「记忆定位」：搜索框、每页 20/50/100、搜索/清空条件、上一页/下一页与当前范围提示；翻页期间保持查询条件，列表为空且 offset 越界时自动回退到最后一页；暂停/恢复/why/删除后的视图刷新保留当前页和查询。

**验收证据（`test/fm-06-08-regression.test.mjs`）：**

- 合成 55 条记录：默认 `total=55, count=50, limit=50, offset=0`，最旧记录不在首页；`offset=50&recordLimit=10` 返回剩余 5 条且末条为最旧记录；重复请求分页顺序一致，页间不重叠。
- `query=old-needle` 能定位最旧记录；`recordLimit=100000` 被夹到 500；`limit` 别名可用。
- 用真实内联页面脚本（最小 DOM shim + 真实 HTTP 服务器）模拟「搜索 → pause → resume → why → delete」最旧记录全流程成功；独立路由与 DSH 桥路由分别验证了转发和 owner 作用域白名单。

## FM-07：敏感卡队列与四个 owner 动作

**改动：**

- `getViewModel()` 新增 `sensitiveCards: {cards, total, count, limit, offset, available}`：从 `control.listSensitiveCards({pending:true})` 取 `pending` 队列（默认 50，最大 200），只返回 card service 的 public card；响应中不含 `writeRequest`。能力表与导航也补上 `sensitiveCards`。
- 独立设置服务器与 DSH 设置桥都新增 owner 路由动作：
  - `sensitive.accept` → `resolveSensitiveCard(..., action:'accept')`
  - `sensitive.doNotMention` → `action:'doNotMention'`
  - `sensitive.doNotRemember` → `action:'doNotRemember'`
  - `sensitive.delete` → `action:'delete'`
- 上述动作经 `ownerRequest()` 固定 owner 会话并走 Session Gate。默认生成新的 opKey；也接受显式 `opKey`，便于网络重试时验证同键回执重放（不同 payload 仍由既有幂等层判 STALE）。
- 两种页面都新增「敏感卡待确认」区，显示 cardId、entry、preview、类别、到期时间与四个按钮；动作失败（过期/已结算）后会重新拉取队列。

**验收证据：**

- 通过真实 provider 暂存 5 张敏感卡，视图队列为 5；分别经独立路由与 DSH 桥执行四种动作：`accepted`、`do_not_mention`（记录写入但 read 被隐藏且 DoNotMention active）、`do_not_remember`（无 recordId）、`deleted`（无 recordId）。
- 重复确认（新 opKey）返回 `CARD_SETTLED`，不产生第二条记录；相同 opKey 重放返回 `replayed:true` 且同一个 recordId。
- 过期：待确认卡到 25h 后队列不再列出，accept 返回非 ok（owner 预检路径为 `CARD_SETTLED`/`status:'expired'`，直接读为 `CARD_EXPIRED`），不写记录，meta 中不再含该卡的草稿原文。
- 鉴权：独立服务器 `releaseSession` 后 view/action 均 403 `NOT_OWNER`；descriptor `setPaused(true)` 后 view/action 也 403，恢复后可用。DSH 桥继续走原有 `resolveSettingsOwner`/Session Gate。

## FM-08：未扫描的复查不能报 `deletion_residual: 0`

**根因：** 首次 forget 后 `gist/herWords` 已清空；新 opKey 再 forget 时 `measureDeletionResidual()` 因 `bodyTexts=[]` 跳过 receipt/audit/meta 正文扫描，却仍把结构检查的 0 作为 `deletion_residual: 0` 返回。

**语义改动：** `measureDeletionResidual()` / `cleanup.deletionResidual()` 现在同时返回 `deletion_residual_status`（及 camelCase 别名）与 `completeScan`、`bodyScanned`、`previousScan`：

| `deletion_residual_status` | 含义 | `deletion_residual` |
|---|---|---:|
| `complete_scan_zero` | 拿到原始正文依据，完整扫描为 0 | `0` |
| `complete_scan_residual` | 完整扫描发现残留 | `> 0` 数值 |
| `partial_scan_residual` | 没有正文依据，仅结构检查发现非 0 | `> 0` 数值 |
| `previous_scan_residual_unverified` | 没有正文依据，但上次完整扫描明确留下非 0 残留 | 上次的 `> 0` 数值 |
| `unverified_no_body_basis` | 没有正文依据、结构检查也为 0，无法证明已干净 | `null` |

- 在 `fm_meta` 保存不含正文的处置状态（key 前缀 `deletion_residual.v1:`，导出 `deletionResidualStateKey` / `readDeletionResidualState`）：只存 version、recordId、时间、是否完整扫描、residual 数值、状态、checks 计数，不存 gist/herWords。
- `control-service.deleteInner()` 每次完整扫描后写入该状态；不完整扫描不会覆盖已有的完整扫描状态。新 opKey 重试先读状态：上次有非 0 残留就继续报上次的数值（`previous_scan_residual_unverified`）；上次为 0/无状态则报 `null` + `unverified_no_body_basis`，不会再出现假 0。
- 首次删除完整扫描仍照旧返回 0 / 实际计数；`repository.safeResultSummary` 只把 `deletion_residual_status` 这个枚举加入安全字符串键白名单，不改变回执的正文防护。telemetry 只在 `completeScan === true` 时发 `forget_cleanup`，不用历史状态重复计数。
- 同 opKey 重放仍直接返回原幂等回执（`replayed:true`），不重新执行、不新增审计/墓碑；同键幂等保持不变。

**验收证据（四条路径）：**

1. **首次删除**：fm_meta 预置合成正文残留，返回 `completeScan:true`、`deletion_residual:1`、`complete_scan_residual`。
2. **同键重放**：`replayed:true`、仍为 1、审计/墓碑不增加。
3. **新键复查**：正文已空、状态 `previous_scan_residual_unverified`，仍返回 1 而**不是 0**；显式 `bodyTexts` 诊断仍看到 `checks.meta:1` 的实际残留。
4. **进程重启**：关闭并重新打开文件 SQLite（重建 repository/control/cleanup），同键重放与新键复查都保持上面的结果；干净记录的首次删除为 `complete_scan_zero`，新键复查为 `null` + `unverified_no_body_basis`。

## 修改文件

- `src/services/settings-service.mjs`
- `src/services/control-service.mjs`
- `src/services/cleanup-service.mjs`
- `src/storage/repository.mjs`（仅安全回执字符串键白名单：`deletion_residual_status`）
- `src/ui/settings-page.mjs`
- `src/ui/settings-server.mjs`
- `src/ui/settings-view-params.mjs`（新增）
- `src/plugin/settings-ui-bridge.mjs`
- `test/fm-06-08-regression.test.mjs`（新增，5 个 regression 用例）
- `test/cleanup.test.mjs`（把「新 opKey 重试 = 0」的旧断言改为新的未验证语义）
- `test/isolation.test.mjs`（把 FM-08 临时文件库测试加入既有临时 SQLite 允许列表）
- `design/fm-06-08-fix-report.md`（本报告）

## 验证命令

```powershell
cd D:\Documents\deepseek-harness\default-workspace\fish-memory-m0-sandbox
npm test
# tests 792, pass 792, fail 0, skipped 0
```

## 未做 / 边界

- 未进行真实 DSH Web 浏览器的点击验收；DSH 桥用真实 `createSettingsUiHandler` + HTTP 服务器验证，独立页的内联脚本用最小 DOM shim + 真实 HTTP 服务器跑通「定位最旧记录并四动作」流程。
- 未修改 transfer-service、handle 的 transfer 路径、provider 生命周期、真实数据/profile/config；未做真实灰度。
- FM-08 的「上次完整扫描留下非 0」在新键复查时只能报告历史未解决残留，不能在没有正文依据的情况下重新做正文匹配；此时 `completeScan:false` 与状态字段明确标识这一限制。要重新精确定位需调用方再次提供 `bodyTexts`（诊断入口仍支持）。
