# 插件 UI 控制界面优化设计（2026-12-31）

基线：`main@925961ab271de10b865633e92df76072a532e23`，工作分支 `feat/ui-control-redesign-20261231`。范围限定为**独立控制页**（`npm run ui:settings` / `ui:settings:confirm`），不改安装入口、不重加 DSH `settings.section` slot、不触碰真实 DB/profile。

## 1. 现状与目标

线上 bundle（`harness/dsh-plugin-associative-memory/index.mjs`）只调用 `installHostBridge`，没有 `client.js`、`./client` export 或 `installSettingsUiBridge` 调用；`settings.section` 实际上未挂载。可用的 owner 控制面仍是 `127.0.0.1` 上的独立 HTTP 页：

- `src/ui/settings-page.mjs`：单文件 HTML/CSS/JS，真实 `settings-service` 数据面。
- `src/ui/settings-server.mjs`：token、loopback、CSP/no-store、owner:desk gate、`/api/view`、`/api/action`。
- `src/services/settings-service.mjs`：`getViewModel` / 治理动作 / 审计视图。

本次不改变 server 的认证与传输层；把页面从“11 张同权卡片平铺”改为“状态概览 + 四个任务分区”的主人控制台，并修掉会让用户误判的状态反馈与审计筛选问题。

### 非目标（P2，只列设计不做）

- 不加 DSH `settings.section`、不添加 `client.js` 或改安装入口。
- 不加 `/api/status`（`/api/view` 兼状态）。
- 不改 token 传递方式（仍为 URL `?token=` + `x-settings-token`，`no-store`、CSP、loopback、timing-safe 比较保持不变）。
- 不做 Origin/Host 校验、一次性 URL token 换 HttpOnly cookie、CSP nonce；`settings-server.mjs` 本轮零改动以避免削弱/扩大边界。
- 不做 i18n 框架（中文字典内联即可覆盖当前中文 owner 页面）。

## 2. 信息架构

顶部固定为“标题 + 连接 chip + 四个摘要数字 + 分区导航”，正文一次只显示一个分区（hash 深链 `#overview` / `#memory` / `#privacy` / `#audit`），可用浏览器前进/后退和刷新直达。

`skip-link` 的 `#main` 不是一个 tab 深链：`currentHashTab()` 对未知 fragment 返回 `null`，`hashchange` 监听器只在返回有效 tab 时调用 `showTab()`，所以跳到主内容不会切走当前分区（`#main` / 其他未知 hash 被忽略）。

| 导航 | hash | 包含区块（原 11 区重新归组） |
| --- | --- | --- |
| 概览 | `#overview` | 连接状态、数据路径与 shared 边界（技术详情折叠）、权限范围与限制、全局暂停 |
| 记忆 | `#memory` | 记忆清单（搜索/分页/暂停/恢复/why/撤回/删除）、敏感卡待确认、安全告知、anchor 复核队列 |
| 隐私与导出 | `#privacy` | DoNotMention 免提清单与新增表单、导出 JSON |
| 审计 / 断开 | `#audit` | 审计筛选与分页、断开请求/确认（独立页才显示 fake-fish 确认） |

摘要数字直接来自视图：

- **记忆总数**：`counts.records`；副标题 `已暂停 N · anchor N`。
- **待处理**：`pendingSensitiveCards + pendingSafetyNotices + anchorReviewDue`；导航“记忆”上的数字徽标用同一值，`0` 时隐藏。
- **DoNotMention 生效**：`counts.doNotMentionActive`；副标题规则总数。
- **审计记录**：`counts.audits`（累计）。

### 文档结构（静态 HTML）

- `header.topbar` → `h1`、`#conn-badge`、`#summary-records` 等指标、`nav.tabs`（`data-nav`）。
- 四个 `.panel[data-panel]`，初始只 `#panel-overview` 可见；JS `showTab()` 切换 `hidden` 与 `aria-current="page"`。
- 底部 `<details id="raw-result">` 收容“最近一次结果”原始 JSON；why 结果不再只能看它。
- 原生 `<dialog id="confirm-dialog">` 与 `<dialog id="why-dialog">`，均带 `aria-modal="true"` 与 `aria-labelledby`；确认按钮 id `#confirm-accept`、取消 `[data-ui="confirm-cancel"]`。

## 3. 视觉与文案

### 3.1 层次

- 页面 max-width 1180，内容 24px 边距（窄屏 14px）；卡片统一圆角/描边/阴影；深色模式由 `prefers-color-scheme` 自动切换（CSS 变量）。
- Header：eyebrow 小字 → h1 主标题 → 说明 → 4 个等宽数字卡（大数字 + 小注）；不把技术字段塞进标题区。
- 分区：eyebrow（状态/记忆库/等待你决定/硬过滤/留痕）→ h2 → 一行解释 → 状态 chips/count chip → 内容。可见区域减少到 1 个任务组。
- 表格：仅保留“记忆 / 状态 / 信号 / 最近触碰 / 操作”五列；合并 id、entry、kind 到 record-meta，避免横向滚动压垮操作列。
- 折叠：数据路径/shared/权限范围与限制、导出 JSON 原文、底部原始响应默认收起，减少噪音。

### 3.2 状态语言（`STATE_LABELS` 等内联字典）

- `provisional → 暂定`、`active → 生效`、`curiosityState fresh → 新鲜`、`entry curiosity → 好奇记录`、`anchor → 主人锚点`、`sensitivity none → 不敏感`、`anchorKind preference → 偏好约定`、`safety → 安全边界`。
- 布尔值改为 chip：`已连接 / 已启用 / 会话运行中 / 已暂停 / 未启用 / 未绑定`；不显示裸 `true/false`。
- 置信度改百分比 `置信度 70%`；时间统一 `fmtTime()` 本地化显示，并保留 `<time datetime=... title=ISO>` 原值；未知值回退展示原码。
- 审计：`record_paused → 暂停记忆`、`do_not_mention_added → 添加免提规则` 等中文标签；原事件名保留在小号 `<code>` 中，方便使用筛选框；操作者 `owner → 主人`、`her → 她`、`provider → 系统`。
- 页面不再只显示 `owner:desk` 等内部术语作为主文案；技术细节出现在 kv 的“owner / channel”“provider / policy”里，这是必要的诊断信息。

### 3.3 空态与提示

- 每个区块都有专门空态：`没有匹配的记忆`（带当前查询词）、`没有待确认的敏感卡`、`还没有免提规则`、`没有 anchor 复核项`、`暂无安全告知`、`没有匹配的审计记录`、`未报告可用能力`。
- 动作提示用带 tone 的 `#notice`（`data-tone=success|error|warn|info`），错误/警告用红/琥珀色，不再只有一个 `.notice` 黄字。
- 失败可恢复：加载错误保留页面与导航，`#load-error`（`role=alert`）显示消息 + `重试读取`；重试重新请求 `/api/view`，不清空已有数据。`403 NOT_OWNER` 只把连接 chip 变成“不可用”，不再 `body.locked main { display:none }`。

## 4. 交互与状态机

### 4.1 加载 / 动作防重复

- `loadView()` 设置 `state.loading`，显示 `#loading-state`；`flow` 中给 `main[aria-busy=true]`；结束时隐藏。刷新不清空旧内容，不阻塞滚动。
- `finishAction()` 用 `state.actionBusy` + 触发按钮 `disabled` / `aria-busy=true` 防重复；完成后恢复。失败只发提示，不重复执行。敏感卡失败仍会重新拉视图以同步队列（旧行为保留）。
- `api()` 保留 `cache: 'no-store'` 与 `x-settings-token`；成功/失败均把原始响应写到折叠区 `#result`，但主流程不再依赖原始 JSON 才能理解结果。
- 全局暂停时禁用“暂停”按钮、恢复时禁用“恢复”按钮，减少无意义操作。

### 4.2 上下文确认（不用裸 `window.confirm`）

真实浏览器走原生 `<dialog>`（`canShowDialogs()` 检测 `document.querySelector` + `showModal`）；DOM shim（现有 06 回归测试）走 `window.confirm` 兼容分支，保证旧测试/无 dialog 环境不崩。

| 动作 | 确认标题 / 必带上下文 | 后果文案 |
| --- | --- | --- |
| 暂停记忆 | 暂停这条记忆？记录 gist + ID | 自动召回跳过，直到恢复；不删除；正文/审计保留 |
| 撤回记忆 | 撤回这条记忆？gist + ID | 不再可召回；证据链/审计保留 |
| 删除记忆 | 永久删除这条记忆？gist + ID | 清正文 + tombstone；不进召回/导出；不可恢复；审计留痕 |
| 全局暂停 | 全局暂停自动读写？ | 自动读写/投影停止，直到恢复；本页治理仍可用 |
| 新增 DNM | 添加这条免提规则？对象、范围、到期 | read/recall/export 隐藏，不删原记录，撤销恢复 |
| 撤销 DNM | 撤销这条免提规则？对象、规则 ID | 相关恢复可见；记录/审计保留 |
| anchor 续期 | 续期这个 anchor？gist + ID + ISO 输入 | 只改 reviewAt、写 anchor_reviewed；本地校验格式与“晚于现在” |
| anchor 撤回 | 撤回这个 anchor？gist + ID | 不再要求复核，对应记录撤回 |
| safety 撤销 | 撤销这条安全告知？gist + ID | 遗忘 safety anchor 并清正文；审计留痕 |
| 敏感卡接受/别提/别记/删除 | 对应标题 + 预览摘要 + 卡片 ID | 四种后果分别照原 hint 明确写入/免提/不写/丢弃草稿 |
| 断开请求 | 向 fish 发出断开请求？ | 只生成 pending，不立即断开；真实确认在 fish 设置页；独立页 fake-fish 确认被单独标注 |
| 本地演示确认 | 确认断开这个连接？请求 ID | 仅独立页；会停用连接；fake-fish 不能代表真实 fish |

低风险“恢复记忆 / 恢复自动读写 / 安全告知确认 / 导出 / 查看 why”不弹确认。`confirm-accept` 的 `collect()` 负责输入校验；错误显示在 `#confirm-error`，对话框保持打开。重危险动作按钮使用 `.btn-danger`；可恢复的暂停用主按钮色。

### 4.3 why 结果

`finishAction('why') → renderWhy(data)`：在 `<dialog id="why-dialog">` 里显示记录 gist、状态、记录 ID，然后按 `data.chain` 渲染有序来源链（question/appraisal/record/… -> 类别、时间、正文/decision、ID），并显示证据/触碰/相关审计数量。原始 JSON 仍写入 `#result`（折叠区），老测试 `result.textContent.includes(recordId)` 继续满足。无来源链时给空态，引导查看原始响应。

### 4.4 导出

`finishAction('export') → showExport(data)`：

- 生成 `associative-memory-export-YYYYMMDD-HHmmss.json`，`Blob` + `URL.createObjectURL` + 临时 `<a download>` 触发下载。
- `#export-summary` 显示记录数、脱敏状态、格式、导出时间；`#export-raw` 折叠 JSON 原文；`export-download` 可再次下载。
- 浏览器不允许下载时（无 Blob/URL）提示并保留原文；不会静默失败。
- 导出仍由服务端 `settings.exportData` 执行，审计行为不变。

### 4.5 审计筛选与分页（修复回归）

旧问题：`finishAction('audit')` 先用筛选结果覆盖 `#audit`，随后统一 `loadView()` 又用不带筛选的视图覆盖回来。

新数据流：

1. 页面状态 `state.audit = {action, query, since, until, offset, limit:20}`；审计“关键词”框独立于记忆搜索框。
2. `appendViewParams()` 发 `auditAction/auditQuery/auditSince/auditUntil/auditLimit/auditOffset`（记忆搜索仍用 `query`）。
3. `src/ui/settings-view-params.mjs` 白名单增加 `auditQuery` 与原来的审计键，并别名映射 `auditAction/auditSince/auditUntil` 到服务已有的 `action/since/until`；`sessionId/channelId` 等依旧忽略。
4. `src/services/settings-service.mjs` 的 `getViewModel` 单独计算 `auditOffset = normalizeLimit(req.auditOffset, 0, 1_000_000)` 并覆盖传给 `auditView` 的 offset；同时审计视图只接收 `query: req.auditQuery`。此前 `auditView({...req})` 会误读记忆的 `req.query`，`query=猫头鹰` 时 audit total 会从 4 掉到 0；现在记忆查询不影响审计，`auditQuery` 也不影响记忆清单（P0 回归修复）。
5. 筛选、刷新、翻页都走同一个 `loadView()`，`renderAudit()` 只渲染服务端返回的 `view.audit`，因此不会再次被覆盖。清空筛选重置状态；日期非法或起止倒置在客户端先提示。

## 5. 响应式与可访问性

- 断点 `max-width:760px`：摘要卡 2 列；卡片 padding 缩小；`.data-table` 变卡片：`thead` 视觉隐藏，`tr` 成卡片，`td` 用 `data-label` 显示字段名（所有动态表都带 `data-label`）。工具栏字段竖排，避免 500px 下“搜索/每页”标签被挤成竖排；`input[type=search]` 可收缩。
- 所有按钮/链接/输入最小高度 44px（工具条小按钮也 44）；`:focus-visible` 3px outline + 2px offset；skip link 到 `#main`；`main[tabindex=-1]`。
- 图标关闭按钮有 `aria-label`；`role=status`/`aria-live=polite` 用于通知、分页/计数，`role=alert` 用于加载错误、确认错误；`aria-busy` 用于加载/动作；`aria-current=page` 对当前分区；分区标题用 `aria-labelledby`；表格用 `role=region` + `aria-label` 包裹可横向滚动容器。
- `prefers-reduced-motion: reduce` 关闭 spinner 动画与 smooth scroll。
- 暗色：`prefers-color-scheme:dark` 下重设所有语义色，按钮/禁用/错误态仍可辨。
- 术语：主文案中文；`DoNotMention`、`anchor`、`why` 保留原文（它们是领域词）但每个区块说明用中文解释，按钮分别为“为什么记得”“续期”“撤回”。

## 6. 改动文件与函数落点

| 文件 | 改动 |
| --- | --- |
| `src/ui/settings-page.mjs` | 重写 HTML 结构/CSS/内联脚本：顶部概览、4 个 panel、hash router（`showTab`/`currentHashTab`）、`renderSummary`/`renderConnection`/`renderCapabilities`/`renderGlobal`/`renderMemory`/`renderDnm`/`renderAnchors`/`renderSafety`/`renderSensitiveCards`/`renderAudit`/`renderExport`/`renderDisconnect`；`showTab` 等 line 617 起；`loadView`(957)/`finishAction`(1002)/`api`(552)/`showLoadError`(546)/`loadingUi`(536)；`askConfirm`(1085)/`askPause`(1119)/`askAnchorRenew`(1178)/`askSensitive`(1225)；`renderWhy`(1256)；`showExport`/`downloadJson`(1283 起)；`renderAudit`(879) 与 `appendViewParams`(946)。移除 `body.locked main{display:none}`。 |
| `src/ui/settings-view-params.mjs` | `SETTINGS_VIEW_SEARCH_KEYS` 加 5 个 audit 参数；`AUDIT_ALIASES` 映射；其余白名单行为不变。 |
| `src/services/settings-service.mjs` | `getViewModel()` 内新增 `auditOffset`，让审计 offset 独立于记忆 offset（约 lines 1170–1178）。 |
| `test/settings-ui-redesign.test.mjs` | 新增 9 项：四组结构/无障碍/响应式标记；#privacy 深链；#main/未知 hash 不切 tab；503 可重试恢复；pause/delete 上下文确认且取消不发请求；审计筛选刷新保留且不被覆盖；记忆 query 不串审计且 auditQuery 独立；audit 筛选/分页 API 与内存分页独立；params 白名单别名。用 `:memory:` 的 seed 夹具，不碰真实 DB。 |

未改：`src/ui/settings-server.mjs`（安全边界原样：loopback-only、token header/query、CSP `default-src 'none'`、`no-store`、`frame-ancestors 'none'`、Session Gate）、`scripts/m2-04-settings-*.mjs`、bundle 安装入口、DSH slot 文件。

### 关键 CSS 选择器

- `.topbar`, `.summary-strip`, `.stat-number`, `.tabs`, `.tab`, `.nav-count`
- `.card`, `.section-head`, `.chip-good/warn/bad/neutral`, `.status-grid`, `.kv`, `.disclosure`
- `.toolbar`, `.field`, `.field-inline`, `.btn-primary`, `.btn-danger`, `.btn-danger-ghost`
- `.table-scroll`, `table.data-table`, `.cell-actions`, `.row-actions`, `.empty`
- `.dialog`, `.dialog-card`, `.dialog-actions`, `.context-box`, `.timeline`
- `.export-result`, `.raw-drawer`, `.skip-link`

## 7. 验证

已执行（2026-12-31，分支 `feat/ui-control-redesign-20261231`）：

- `node --check src/ui/settings-page.mjs`（通过）。
- `node --test --test-concurrency=1 --test-isolation=none test/settings-ui.test.mjs test/fm-06-08-regression.test.mjs` → **10/10 pass**（既有独立 UI + FM-06/07/08 回归全部保持）。
- `node --test --test-concurrency=1 --test-isolation=none test/settings-ui.test.mjs test/fm-06-08-regression.test.mjs test/settings-ui-redesign.test.mjs test/m2-04-dsh-settings-ui.test.mjs` → **22/22 pass**（review 修复后）。
- `npm test`：在给定的 clone（目录名 `github-update-scout`）→ 869 tests / 866 pass / 3 fail。失败均为环境项，非 UI：2 个 `AUD-01` 在 after-hook 清理 `%TEMP%/fm-audit-namespace-*` 时 Windows `EPERM`（与给定基线一致）；1 个 `isolation.test.mjs` 断言仓库目录名必须是 `associative-memory`，但本 clone 路径是 `github-update-scout`（基线环境为 858/860；加上新增 9 项后应为 867/869，此目录名失败是 clone 位置差异）。
- 同一提交在目录名匹配的临时 worktree（`_tmp/associative-memory`）复跑 `npm test` → **869 tests / 867 pass / 2 fail**，仅剩上述两个已知 Windows after-hook `EPERM`。
- 浏览器目视（仅 `:memory:` + seed 的临时服务器，token 为本地临时值，未打开真实 DB）：Edge headless 截图检查了 1440 桌面 overview/audit 与 500px 窄屏 memory；hash 深链、响应式表格卡片、摘要与导航渲染正常；无外部依赖加载。
- `ui:settings` 可用性：无 DSH 也可打开，数据完全来自 owner gate 的 view model；无 `/api/status`，`/api/view` 兼作状态。

复现测试：

```powershell
# 在仓库根
node --test --test-concurrency=1 --test-isolation=none test/settings-ui.test.mjs test/fm-06-08-regression.test.mjs test/settings-ui-redesign.test.mjs
npm test
```

## 8. 已知边界 / 后续

- DSH 线上仍无 UI 入口；本分支未改安装入口。要让主人真正看到，需要另行把独立页作为受 DSH auth 保护的 iframe/section 接入（P2 接入计划，不在本轮）。
- URL token 仍在浏览器历史/页面源码；P2 可改为一次性 exchange + SameSite HttpOnly session。Origin/Host 校验、`/api/status`、非 JSON 导出、i18n、附件搜索也未做。
- 未执行真实 fish owner 确认路径；独立页“确认断开”是 fake-fish 替身，已明确标注，不应作为真实 fish 验收。
- 交互测试用 DOM shim（不引入 jsdom/playwright），真实浏览器点击只做了目视与 smoke；建议后续补一条 Playwright E2E（作为独立 CI devDependency，不引入生产依赖）。

## 9. 建议 commit message

```
feat(ui): redesign local owner control page (P0/P1)

- regroup 11 cards into overview/memory/privacy/audit hash panels
- readable status chips, empty/loading/retryable error states and busy guards
- contextual confirmation dialogs for pause/delete/DNM/anchor/disconnect/sensitive cards
- structured why dialog and JSON export download
- persist audit filters/paging via whitelisted view params, independent of memory offset
- responsive table-to-card layout, focus-visible/44px targets, dark mode
- add structure/routing/regression tests (7 new) and design doc
```

Review 修复（后续 commit）：

```
fix(ui): isolate audit query and ignore non-tab hash changes

- audit view reads auditQuery, never the memory search query
- add independent audit keyword field and view-param whitelist entry
- #main skip-link/unknown hash no longer switches the active tab
- release action busy guard before follow-up view refresh
- add two regression tests + adjust existing audit-filter flow
```
