# AssocWeave 0.2.1 发布记录：fish 1.4.7 兼容基线

日期：2027-01-01

基线：`main@9b1d8dc`（v0.2.0）；DSH 基线保持 `0.4.0-rc.2`，`engines.dsh` 保持 `^0.4.0-rc.2`。

## 1. fish 兼容基线 1.3.5 → 1.4.7

本机 desktop profile 实际安装 `@ssamurias/dsh-fish@1.4.7`。发布前 `npm test` 为 872/877，5 个失败全部是环境基线或 Windows 清理问题；本次把活跃代码、测试、脚本与文档中的 fish 版本声明统一到 1.4.7（`src/`、`test/`、`scripts/`、`harness/` 共 52 个文件，`fixtures/contract-vector.json` 与 `fixtures/evidence/m0-06/07/08/probe.json` 同步）。

历史 `design/`、`docs/` 中带日期的 1.3.5 记录保留为当时事实，不回写历史。

### 1.1 FM-01/02（真实 fish coordinator 回归）

- `test/fm-01-02-transfer-safety.test.mjs:74`：断言由已发布 fish `1.3.5` 改为实际安装的 `1.4.7`；测试名与注释同步。
- 使用真实 `lib/memory-transaction.js` 的 8 项 FM-01/02 回归全部通过（此前文件级版本断言失败，8 项未运行）。

### 1.2 M0-07（pre-tool / pre-execute 钩子）

fish 1.4.7 新增第三个 `tools/pre-execute` 注册处：

- `lib/doing.js:302`：doing 消费上限；
- `lib/restrict.js:1112`：`schedule_edit` 归属校验（`agent.ctx`）；
- `lib/turns.js:1751`：按 `callId` 记录本轮工具调用，供回执配对（`ctx`，非 web 专用）。

`fixtures/contract-vector.json` 的 `fishPreToolHookFiles` 增加 `turns.js`，`fishPreToolHookPurposes` 增加回执配对说明；`test/m0-07-pretool-probe.test.mjs` 改名为“1.4.7 pre-execute hooks (doing/restrict/turns) are not web-specific”，并显式断言 `turns.js:1751` 钩子存在且三个钩子都不提 `web_search` / `web_fetch`。`fishWebPreToolHook` 仍为 `false`（不是 web 专用钩子）；`web_search` / `web_fetch` 仍是 host 工具，fish 的 23 个 `FISH_TOOLS` 不含它们。`fixtures/evidence/m0-07/probe.json` 同步为 1.4.7 的三个钩子记录。

### 1.3 M0-08（handle 调用签名）

fish 1.4.7 的 `lib/memory-provider.js:340` 把 `read` 调用从“先赋给 `const read`”改为内联链式：

```js
? await handle.read({ ...scope, id: args.id }).then((read) => read ? { files: [{ id: read.ref.id, content: read.body, description: read.title }] } : null)
```

`test/m0-08-signatures-probe.test.mjs` 的冻结 needle 已换成该 1.4.7 签名（删除旧的 `const read = …` needle）。handle 方法清单仍为 11 个，fish 实际调用仍为 8 个（`write`/`update`/`consolidate` 仍无调用点），transfer 六步仍成立；新增的 native-target `target.activate(journal.id, journal.nativeThroughEventId)` 不改变 provider handle 接口。`fixtures/contract-vector.json` 升为 `fishVersion=1.4.7`、`vectorVersion=m0-08-frozen-20270101`、`frozenOn=2027-01-01`；`fixtures/evidence/m0-08/probe.json` 按 1.4.7 实际源码重算（20 个 handle 调用、8 个 transfer 调用点、声明检查行 513/514、wrapper 行 read=340/recall=341）。

结论：1.4.7 的调用变化只需更新探针向量与测试断言，provider 实现接口未变，无需业务逻辑适配代码；`src/` 只更新了版本注释。

## 2. Windows after-hook EPERM 修复

`test/audit-fish-namespace.test.mjs` 的两个 AUD-01 测试在断言全部通过后，`t.after` 的临时目录 `rmSync` 因 provider 的 SQLite 句柄尚未关闭而在 Windows 报 `EPERM`。修复：

- 删除两个测试中晚注册的 `t.after(() => provider.close())`，改为测试体结束前显式 `provider.close()`，确保 close 先于清理；
- `temp(t)` 的清理改为 `rmSync(..., { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })`，容忍 Windows 短暂锁延迟，且不吞掉真正错误。

## 3. 版本与测试

- 根包与插件版本：`0.2.0` → `0.2.1`（`package.json`、`harness/dsh-plugin-assoc-weave/package.json`）。
- 文档：根 `README.md`、插件 `README.md`、`harness/HARNESS_TEST_GUIDE.md` 更新 fish 1.4.7、0.2.1、测试状态；历史 0.2.0 发布记录保留。
- 全量测试：`npm test` → **883 / 883 pass**（Node v24.22.2，Windows；fish 1.4.7；DSH 0.4.0-rc.2），0 fail。此前 872/877 的 5 项失败全部转绿；FM 文件原失败导致的 8 项测试恢复计入，总项数 877→883。
- 专项：`fm-01-02`、`m0-06`、`m0-07`、`m0-08`、`audit-fish-namespace`、`contract` 共 46/46 pass；设置页排序测试仍为 10/10。

## 4. 发布

- 仓库：https://github.com/1743561/assoc-weave（公开）
- 分支：`main`
- 提交：`10b4f01`（release: align fish baseline to 1.4.7 and bump version to 0.2.1）
- annotated tag：`v0.2.1`
- GitHub Release：https://github.com/1743561/assoc-weave/releases/tag/v0.2.1
- 使用本机 GCM 凭据经 GitHub API 创建 release（不打印 token），创建后 GET 复核 `html_url`。
- 发布后重建并安装/热载到 desktop profile，验证 `list_plugins` active、settings slot active、敏感卡仍为首导航/首面板/默认首屏；不改 fish `memory.backend`、不改关联 SQLite 数据库。安装验证记录见文末。

## 5. 数据边界

仅提交源码、测试、文档与脱敏证据夹具；未上传真实 fish 记忆、日记、凭据或 profile 数据库。

## 6. 发布后安装验证

1. `node scripts/build-harness-pack.mjs release-0.2.1-install` 成功；生成的 `harness-plugin/dsh-plugin-assoc-weave`、`assoc-weave/harness/dsh-plugin-assoc-weave`、`assoc-weave` 三份 manifest 均为 `version=0.2.1`、`engines.dsh=^0.4.0-rc.2`，生成插件源码无 1.3.5 残留，设置页 `TABS = ['sensitive', 'overview', 'memory', 'privacy', 'audit']`。
2. desktop profile 的 `dependencies["dsh-plugin-assoc-weave"]` 是指向 `_tmp/assoc-weave-harness-pack-20261229/harness-plugin/dsh-plugin-assoc-weave` 的 junction；已将 0.2.1 pack 原位同步到该链接目标（`src/ui/settings-page.mjs` 哈希一致，安装前 linked version=0.2.0，安装后=0.2.1），未删除或重装 profile 依赖。
3. `plugin_manager.set_plugin(include:assoc-weave-provider, enabled=true)` 返回 `application=applied, warnings=[]`；随后 `list_plugins` 显示 `include:assoc-weave-provider` 为 `enabled=true, fiberPhase=active`，`list_bundles` 显示 `dsh-plugin-assoc-weave` 为 `version=0.2.1, enabled=true, installed=true`。
4. `cordis_inspect` client `settings.section` 显示 occupant `assoc-weave-m2-04` 为 `active=true`；profile `node_modules/dsh-plugin-assoc-weave/package.json` 解析为 0.2.1，其 `src/ui/settings-page.mjs` 中 `nav-sensitive` 为首个 tab 且带 `is-active/aria-current=page`，`panel-sensitive` 为首个 panel，默认 `showTab(currentHashTab() || 'sensitive')`。敏感卡保持首导航／首面板／默认首屏。
5. 配置与数据边界：profile `cordis.patch.yml` 与 profile `package.json` 的 SHA256 在热载前后不变（`patchUnchanged=True`, `profilePkgUnchanged=True`），`assoc-weave-provider` 的 `legacyIdentity` 保留；未切换 fish `memory.backend`。关联 SQLite 仍在原路径 `~/.dsh-assoc-weave/assoc-weave.sqlite`，大小保持 11137024 字节；热载时插件正常重开 SQLite 导致 mtime 更新到 2027-01-01T07:56:12+08:00，未主动改写业务数据。临时构建包位于仓库外 `_tmp/`，不进入 git。
