# M2-04 设置/审计 UI 确认模式 — 真实 DB 只读快照预览（2026-12-30）

> 主人 2026-12-30 指示“设置 UI 确认制作”。本轮在既有本地 owner 设置/审计 UI（`src/ui/settings-page.mjs` + `settings-server.mjs`，此前已浏览器实测）基础上，新增**安全确认启动方式**：把真实 associative-memory SQLite 复制到临时快照，UI 服务只打开/写入临时快照，**真实库不打开写入**；供主人/评审实际打开页面确认界面与真实数据渲染。
> 边界：不是 DSH 原生 `settings.section` 真实接入（真实 desktop settings slot 仍未接/未验）；不改真实 profile/config/DB；不改旧报告。

## 1. 新增交付

- `scripts/m2-04-settings-confirm.mjs`（新增）：
  - `prepareConfirmSnapshot(sourcePath, snapshotPath)`：把源 SQLite 的 `main`/`-wal`/`-shm` 字节复制到临时快照（默认 `%TEMP%\opencode\m2-04-confirm-snapshot\associative-memory-preview.sqlite`），源文件只读不打开写；拒绝 `source===snapshot`。
  - `startConfirmServer({sourcePath, snapshotPath, port=64321, host='127.0.0.1', token, ...})`：先复制快照，再调用既有 `createSettingsUiServer({databasePath: snapshot, seedDemo:false})`（`seedDemo:false` 不注入演示数据）。
  - CLI：`$env:M2_04_SETTINGS_TOKEN='<你的 token>'; node scripts/m2-04-settings-confirm.mjs [--source <db>] [--snapshot <path>] [--port 64321]`；token 仅由调用方提供，不打印/不落盘；默认只监听 `127.0.0.1`。
- 既有页面覆盖（未改）：连接状态、数据路径与 shared 限制、记忆清单（暂停/恢复/为什么记得/撤回/删除）、DoNotMention 添加/撤销、全局暂停、anchor 复核队列、审计筛选、导出、断开请求、最近结果 JSON；本地 owner HTTP UI 浏览器实测见旧报告 `m2-04-ui-browser-check-report.md`；隔离 settings.section 最小 probe 见 `m2-04-slot-browser-check-report.md`。

## 2. 确认真实快照实测（只读源 + 临时快照）

用 `startConfirmServer` 指向真实 `C:\Users\admin\.dsh-associative-memory\associative-memory.sqlite`，临时端口/临时 token 启动后调用 `GET /api/view`（`X-Settings-Token` 头；不打印 token）并立即关闭：

- HTTP 200；`ok:true`；`schema='associative-memory-settings-view.v1'`；
- `connection`：`connected=true`、`enabled=true`、`paused=false`、`globallyPaused=false`、`bound=true`、`channel='owner:desk'`、`sessionId='settings-ui-desk-1'`、`repositoryOpen=true`、`ownerId='m2-04-settings-owner'`；
- `data`：`storage='sqlite'`、`pathKnown=true`、`pathSource='provider.dataPath'`、`providerId='associative-memory-m1'`、`schemaVersion='1'`、`metaPolicyVersion='v1.1'`（路径为临时快照路径，不是真实库）；
- `counts.records=2264`、`paused=0`、`anchors=0`、`anchorReviewDue=0`、`doNotMentionActive=0`、`audits=0`；
- 快照复制文件：main 8,486,912 bytes + `-wal` 8,384,232 bytes + `-shm` 32,768 bytes；快照存在；**真实源库 mtime 启动前后不变**（`beforeMtime===afterMtime`）。
- 结论：UI 服务能在**真实 2264 条数据的只读临时快照**上正常返回 view-model；页面可打开确认（真实数据不会因确认 UI 被改写）。真实浏览器渲染的既有证据仍是 `m2-04-ui-browser-check-report.md`（seedDemo 隔离库 + 10 区/why remembered）；本报告只补真实快照数据面 API 验证，不夸大视觉复查。

## 3. 主人确认方式

```powershell
cd D:\Documents\deepseek-harness\default-workspace\associative-memory
$env:M2_04_SETTINGS_TOKEN='<自选本地 owner token>'
node scripts/m2-04-settings-confirm.mjs --port 64321
# 浏览器打开脚本打印的 base URL + /?token=<你的 token>
# 页面操作只写 %TEMP%\opencode\m2-04-confirm-snapshot\associative-memory-preview.sqlite 临时快照；
# 真实 C:\Users\admin\.dsh-associative-memory\associative-memory.sqlite 不会被 UI 修改。Ctrl+C 停止。
```

## 4. 仍缺 / 未验

- DSH 原生 `settings.section` 接入真实 `handle.internal.settings` 数据面仍未实现/未在真实 desktop profile 验（当前是本地 HTTP owner UI 确认模式；隔离 slot probe 仍只是静态最小页）。
- 真实设置页点击确认（fish 自己的设置页 `requestConnection→confirm`）未做/未授权；M2-04 仍 `[~]`，M2-06 exit 仍 NOT PASSED。
- 本轮只新增脚本/报告，未改 `src/`、`test/` 既有逻辑、真实 profile/config/DB；快照在临时目录、不含入仓库；测试 token 仅本次进程内使用、未打印/未落盘。
