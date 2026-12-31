# M2-04 补测 2 — DSH `settings.section` probe 在隔离 web profile 的浏览器实测（2026-12-29）

> 任务行：`../../design/associative-memory-tasks-v1.1.md` M2-04；承接 `design/m2-04-settings-report.md` §15（未改旧报告）与 `design/m2-04-ui-browser-check-report.md`。
> 性质：**隔离 profile 验证**。使用 `.isolated/ui-probe/dsh-home`（隔离 DSH_HOME，里面已装最小探针 bundle `@local/dsh-m2-04-settings-slot-probe`）；`HOME`/`USERPROFILE` 指到 `.isolated/ui-probe/home`，`DSH_TELEMETRY_DISABLED=1`；仅监听 `127.0.0.1:63111`；没有碰真实 `C:\Users\admin\.dsh`、真实 desktop profile、真实鱼数据或 `memory.backend`。测试结束后服务已停（63111 无监听）、测试 tab 已关、含一次性 token 的临时日志已删除（未落项目目录）。

## 1. 实测结果（真实 Chromium 渲染）

1. 启动隔离 `web` profile（`dsh --profile web --no-open --host 127.0.0.1 --port 63111`，隔离 env），拿到一次性 auth URL 后在 OpenCode 内置 Chromium 打开。
2. 关闭「预览版说明」→「开始使用」提示后进入主界面；打开「账号菜单 → 设置」。
3. **设置对话框左侧导航真实出现第 5 个 section：`Associative Memory M2-04`**（顺序在 通用设置 / 模型 / Agent 预设 / 远程连接 之后，对应注册的 `order: 900`）。
4. 点击 `Associative Memory M2-04` → 右侧真实渲染出 probe 页面：
   - 标题：`Associative Memory · M2-04 设置 / 审计`
   - 文案：`这是通过 DSH Client 的 settings.section slot 挂载的真实最小设置页（隔离 profile 探针）。`
   - `slot: settings.section · id: m2-04-settings-slot-probe`
   - 说明真实数据面由 `settings-service / handle.internal.settings` 提供，本探针只证明可挂载；列出覆盖范围（连接状态 · 记忆清单 · 暂停/删除 · why remembered · DoNotMention · 全局暂停 · anchor 复核 · 审计 · 导出 · 断开）。
5. DOM 检查：`document.querySelector('[data-m2-04-settings-slot]')` 存在，`data-m2-04-settings-slot="mounted"`，innerText 与页面一致。
6. 控制台：**无 error**；页面截图由用户侧采集（设置对话框 + Associative Memory M2-04 卡片可见）。

## 2. 这补上了什么 / 仍缺什么

- **已补**：`design/m2-04-settings-report.md` §15.1 的 `浏览器实际渲染未验`（此前只有 mock ctx 注册 + HTML 200；cua/Edge headless 都不可用）——现在**真浏览器里设置导航出现「Associative Memory M2-04」且 slot 内容真实挂载**（隔离 profile + 最小探针）。
- **仍缺（M2-04 保持 `[~]`）**：
  1. 该页是**静态最小探针**，未接 `settings-service / handle.internal.settings` 真实数据/操作；
  2. 真实 desktop profile 没有安装任何 probe，真实 fish 设置页/真数据仍不可用（M0-09 STOP；真实接入未放行）；
  3. DSH 真实设置页里展示真实记忆清单/审计/导出/断开仍需在真实接入阶段再做；
  4. 本地独立 owner UI 的浏览器实测见 `m2-04-ui-browser-check-report.md`（那份是真实数据面但非 DSH slot）。
- 因此仍**不把 M2-04 标 `[x]`**；M2-06 exit 仍 NOT PASSED。

## 3. 复现

```powershell
$iso = 'D:\Documents\deepseek-harness\default-workspace\associative-memory\.isolated\ui-probe'
$env:DSH_HOME = "$iso\dsh-home"; $env:HOME = "$iso\home"; $env:USERPROFILE = "$iso\home"; $env:DSH_TELEMETRY_DISABLED = '1'
dsh --profile web --no-open --host 127.0.0.1 --port 63111
# 浏览器打开打印出的带一次性 token 的 URL → 账号菜单 → 设置 → Associative Memory M2-04
# 测后：关服务、删日志（日志含 token，不要外传）
```

- 未改：源码、旧报告、隔离 profile 的依赖/bundles/evidence、真实 profile/backend/数据；临时日志已删。
- 全量 `npm test` 仍 754/754（本补测仅浏览器/文档，无代码改动）。
