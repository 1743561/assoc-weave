# M2-04 补测 — 本地 owner 设置/审计 UI 浏览器实测（2026-12-29）

> 任务行：`../../design/associative-memory-tasks-v1.1.md` M2-04；旧报告 `design/m2-04-settings-report.md`（未改）。
> 性质：**本地隔离验证**。用 `scripts/m2-04-settings-server.mjs --memory --port 64321`（隔离内存 SQLite、seedDemo；token 由调用方经 `M2_04_SETTINGS_TOKEN` 传入，未打印/未落盘）启动独立 owner UI，在 OpenCode 内置 Chromium 打开 `http://127.0.0.1:64321/?token=<临时测试 token>` 实测。**没有碰真实 profile/真实 fish 数据/`memory.backend`**；服务用完已停、测试 tab 已关。

## 1. 实测结果（浏览器真实渲染）

- 页面标题：`Associative Memory · 主人设置与审计`，页面正常加载（无 JS 异常；控制台仅有 `/favicon.ico` 404，无功能影响）。
- 可访问性树中真实渲染出 10 个区域：
  1. `连接状态 · 数据路径 · shared 限制`：connected=true、enabled/paused=true/false、globallyPaused=false、automaticEnabled=true、ownerId=`m2-04-settings-owner`、channel/session=`owner:desk / settings-ui-desk-1`、bound=true、data.path=`(未提供，不猜路径)`、data.storage/schema=`sqlite / 1`、shared.mode/hasReader=`owner-desk-only-fallback / false`、sharedKnown=false、sharedAccessEnabled=false、shared 限制说明文案（仅 owner:desk；不宣称已判 shared）。
  2. `记忆清单`：提示文案 + 表格 + 每行「暂停 / 为什么记得 / 撤回 / 删除」按钮。
  3. `DoNotMention`：表单（scope/session 下拉、target kind term/record、ref、expiresAt）+ 列表。
  4. `全局暂停`：「全局暂停自动读写」「恢复自动读写」。
  5. `anchor 复核队列（reviewAt）`。
  6. `安全告知（safety anchor）`。
  7. `审计记录`：表格列含时间/actor/action/对象/摘要（可见 `appraisal_recorded`→`am_appraisal appraisal_…`、`question_opened`→`am_question question_…`、`record_created`→`am_record record_…` 等只含 id/摘要的审计行）。
  8. `导出`：脱敏勾选（默认 checked）+「导出 JSON」+ 结果区。
  9. `断开连接`：「请求断开」。
  10. `最近一次结果`。
- 交互实测：点击第 2 行「为什么记得」→ 出现 why 面板，展示来源链 `appraisal_recorded → am_appraisal … / question_opened → am_question … / record_created → am_record …` 与摘要（`entry=curiosity;decision=commit;gate=pass` 等），页面其余区域保持可用。
- 所有数据来自内存 seedDemo 隔离库；不是真实用户数据。

## 2. 这补上了什么 / 仍缺什么

- **已补**：`design/m2-04-settings-report.md` §14/§15 及任务表 M2-04 行里「本地 owner HTTP UI 有但**浏览器实际渲染未验**」的缺口——本地独立 owner UI 的**真实浏览器渲染 + why remembered 交互**现已实测通过。
- **仍缺（M2-04 保持 `[~]`）**：
  1. 隔离 web profile 的 DSH `settings.section` probe bundle 只到 mock 注册/HTML 200，**未在真实 DSH Web/Electron 设置页里打开渲染**；
  2. 未接真实 fish provider/真实数据（M0-09 STOP 未解除；本 UI 只是本地 owner HTTP 独立界面）；
  3. 未验证真实 desktop profile 嵌入、真实 token/权限边界在真实宿主中的表现（本地 token/loopback/最小权限由 `settings-ui.test.mjs` / `settings-service.test.mjs` 覆盖）。
- 因此本补测把 M2-04 的“本地独立界面”证据补强，但**不把 M2-04 改成 `[x]`**，也不改变 M2-06 exit NOT PASSED 的结论。

## 3. 复现

```powershell
$env:M2_04_SETTINGS_TOKEN = '<临时本地 token>'
node scripts/m2-04-settings-server.mjs --memory --port 64321
# 浏览器打开 http://127.0.0.1:64321/?token=<token>
```

- 关联测试（既有）：`test/settings-service.test.mjs` 10、`test/settings-ui.test.mjs` 4、`test/settings-slot-probe.test.mjs` 1；全量 `npm test` 754/754。
- 未改：源码、旧报告、真实 profile/backend/数据。
