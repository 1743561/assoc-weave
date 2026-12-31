# AssocWeave 0.4 兼容与 0.2.0 发布记录

日期：2027-01-01（Asia/Shanghai）

基线：`main@fffda07`（docs: refresh Asw status after metamemory integration）；发布仓库 `1743561/assoc-weave`（公开）。

## 1. 用户可见改动：敏感卡置顶

设置／控制页（`src/ui/settings-page.mjs`）把“敏感卡待确认”提升为独立顶层分区，并同时保证三处顺序一致：

- **文档顺序**：`<main>` 内 `#panel-sensitive` 是第一个 `.panel`，其 `#sensitive-cards` 位于所有其它面板之前。
- **导航顺序**：`nav.tabs` 与运行时 `TABS` 均为 `sensitive → overview → memory → privacy → audit`；`#nav-sensitive` 是首项。
- **渲染顺序**：无 hash 首次打开时默认调用 `showTab('sensitive')`，只有敏感卡面板可见；`#overview`、`#memory`、`#privacy`、`#audit` 深链仍可用，未知 hash／`#main` 的既有行为不变。

功能与权限未改动：仍由原 `settings-service` 的 `listSensitiveCards` / `resolveSensitiveCard` 及 owner:desk Session Gate 驱动；接受并写入、别提（DoNotMention）、别记、删除四种动作、确认对话框、过期清理、审计与提示均保留。

导航徽标随分区重新归组：首项“敏感卡”显示 `pendingSensitiveCards`；“记忆”只显示 `pendingSafetyNotices + anchorReviewDue`。顶部“待处理”摘要仍是三者之和，数字来源不变。

回归测试（`test/settings-ui-redesign.test.mjs`）：更新为五分区，并新增测试断言导航顺序、面板文档顺序、敏感卡内容先于其它面板、无 hash 默认只渲染敏感卡面板；更新加载失败重试用例断言首屏为敏感卡分区。原四种动作标记、隐私深链、确认框与权限回归继续通过。

## 2. DSH 版本适应

本机运行版本经 `@deepseek-ai/dsh/package.json` 核实为 **0.4.0-rc.2**。所有当前生效的 DSH 版本声明改为 `^0.4.0-rc.2`：

| 文件 | 改动 |
| --- | --- |
| `harness/dsh-plugin-assoc-weave/package.json` | `version` 0.1.0 → 0.2.0；`engines.dsh` `^0.3.0-rc.2` → `^0.4.0-rc.2` |
| `package.json` | `version` 0.1.0 → 0.2.0；新增 `engines.dsh = "^0.4.0-rc.2"`（原根包只有 `engines.node`） |
| `fixtures/evidence/dsh-plugin-settings-client/package.json` | `engines.dsh` → `^0.4.0-rc.2` |
| `fixtures/evidence/m2-04-settings-bundle/package.json` | `engines.dsh` → `^0.4.0-rc.2` |
| `README.md`、`harness/dsh-plugin-assoc-weave/README.md` | 写明 0.2.0 与 `engines.dsh = ^0.4.0-rc.2` 兼容基线、敏感卡首屏布局；README 测试状态改为本次实测值 |

已按安装包内的 `docs/upgrade-guide/README.md` 核对 0.4 系列（alpha.1、alpha.2、alpha.3、rc.2）涉及的宿主 API 变更：timer 服务迁移、`ctx.agents.create`、LLM 类型表声明、Workspace/Forge/Session 接口、`ctx.on` 选项对象、客户端命令/滚动标记等。插件只使用 `ctx.inject`、`ctx.effect`、`ctx.on('agent/pre-step', handler)`（无布尔 shorthand）、`ctx.tools`、`webServer.register` 与 `settings.section` slot，并用自有 SQLite 存储；未命中任何 0.4 破坏性改动，故除版本声明外无需 API 代码修改。

历史设计／审查文档（`docs/design/*.md` 与 `design/m0-*.md`）中带日期的“基线：DSH 0.3.0-rc.2”是当时事实的记录，不是当前兼容声明，未改写。

构建产物验证：执行 `node scripts/build-harness-pack.mjs release-0.2.0-check`，生成的 `harness-plugin/dsh-plugin-assoc-weave/package.json`、`assoc-weave/harness/dsh-plugin-assoc-weave/package.json`、`assoc-weave/package.json` 均为 `version=0.2.0`、`engines.dsh=^0.4.0-rc.2`、`engines.node=>=24`，生成包内无 `0.3.0-rc.2` 声明。`build-harness-pack.mjs` 原样复制源 manifest，无需额外改写。

## 3. 测试

- 命令：`npm test`（`node --test --test-concurrency=1 --test-isolation=none`）
- 环境：Node v24.22.2，Windows
- 结果：**877 项，872 pass，5 fail**；基线为 871/876，本次新增 1 项设置页排序测试并全部通过。
- 5 个失败均为已知环境项，非本次改动引入：
  - Fish 1.4.7 与记录基线 1.3.5 不一致的 3 项：`test/fm-01-02-transfer-safety.test.mjs`、`M0-07: fish 1.3.5 registers no web-specific pre-tool hook`、`M0-08: recorded read / recall / project / ingest / bind / release call shapes still hold`。
  - Windows 临时目录清理 EPERM 的 2 项：`AUD-01: distinct owner or identity gets physically separate records, indexes, ledger, control and transfer`、`AUD-01: restart/reversed registration order does not reassign persistent Fish libraries`。
- 设置页专项：`test/settings-ui-redesign.test.mjs` 10/10 pass（含新增排序测试）。

## 4. 版本与发布

版本选择 **0.2.0**：仓库此前没有 git tag／Release，本次是首次公开发布；0.1.0 已作为本地测试版本存在。改动包含默认首屏／导航结构调整（用户可见的界面行为变化）和 DSH 兼容基线提升，按 0.x 语义用 minor 自增比 0.1.1 patch 更能表达这两个变化。根包与插件 manifest 同步为 0.2.0。

- 仓库：https://github.com/1743561/assoc-weave
- 分支：`main`
- annotated tag：`v0.2.0`
- GitHub Release：https://github.com/1743561/assoc-weave/releases/tag/v0.2.0
- GitHub API 使用本机 GCM 凭据创建 release（不打印 token）；创建接口返回 HTTP 201，响应 `html_url` 与上述 URL 一致，随后再用 GET 复核。

## 5. 数据边界

本次只提交源码、文档与既有脱敏夹具的版本声明；未上传真实 `~/.dsh-assoc-weave` 数据库、真实 Fish 记忆、日记、凭据或 profile 配置。临时构建包位于仓库外 `_tmp/`，不进入 git。
