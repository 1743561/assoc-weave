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
- annotated tag：`v0.2.1`
- GitHub Release：https://github.com/1743561/assoc-weave/releases/tag/v0.2.1
- 使用本机 GCM 凭据经 GitHub API 创建 release（不打印 token），创建后 GET 复核 `html_url`。
- 发布后重建并安装/热载到 desktop profile，验证 `list_plugins` active、settings slot active、敏感卡仍为首导航/首面板/默认首屏；不改 fish `memory.backend`、不改关联 SQLite 数据库。安装验证记录见文末。

## 5. 数据边界

仅提交源码、测试、文档与脱敏证据夹具；未上传真实 fish 记忆、日记、凭据或 profile 数据库。

## 6. 发布后安装验证

（发布完成后补记。）
