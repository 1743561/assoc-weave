# M0-06 报告 — shared / generation 读数与真实 shared fail-closed

> 2026-12-29 · 任务原文：`../../design/associative-memory-tasks-v1.1.md` M0-06（原 `associative-memory-tasks-v1.0.md` 同名行）。
> 性质：**只读实测**。没有改 fish 源码、真实 profile、真实 fish 数据或 `memory.backend`；只读安装了 fish 1.3.5 与 DSH 0.3.0-rc.2 的代码。
> 结论：**fish 1.3.5 没有可读 `privacy.sharedSession` 或 generation 的公开接口；shared 判定当前只到 `owner:desk-only` fallback。** 不宣称“已判 shared”。DEC-08 仍待主人拍板。

## 0. 一眼结论

| 问题 | 结论 | 依据 |
|---|---|---|
| provider 能否从公开协议读到 `privacy.sharedSession`？ | **不能** | 公开 `fishMemory` 服务只有 `manifest` / `registerProvider` / `list`；descriptor 没有 shared 字段 |
| 能否读到 `generation`（授权代际）？ | **不能**；fish 1.3.5 没有这个协议概念 | `memory-provider.js` / `memory-contract.js` / `shared.js` 中无 `generation`；仅 `client.js` 的 UI 局部变量同名，不是协议 |
| 能否从包名深引用 `lib/shared.js`？ | **不能按包名深引用**（exports 未导出）；同进程绝对路径仍可读，但那是信任模型里的非沙箱事实，不是公开 API | `package.json` 的 `exports` 只有 `.` / `./adapters` / `./client` / `./memory` / `./package.json` |
| fish 内部怎么用 shared？ | 只在内部 `ownerDesk()` 里 `&& !isSharedSessionSync(root)`；读盘（config + events）判定，不交给 provider | `memory-provider.js:124-125` |
| 本 provider 的行为 | 无 reader 时 `owner-desk-only-fallback`：只放字面量 `owner:desk`；`sharedKnown:false`、`sharedAccessEnabled:false`；其他 channel 全部 `CHANNEL_NOT_OWNER_DESK` | `src/services/shared-policy.mjs`；`test/shared-policy.test.mjs` 12 测；本报告新增 6 测 |

## 1. 实测证据（只读；安装路径 `C:\Users\admin\.dsh\profiles\desktop\node_modules\@ssamurias\dsh-fish`）

| 证据 | 位置（1.3.5 安装副本） |
|---|---|
| 包公开导出只有 5 项，`./memory` → `./lib/memory-contract.js` | `package.json` `exports` |
| 公开契约（`@ssamurias/dsh-fish/memory`）只导出协议/版本/能力/providerId/compatibleProvider/dailyEventView；**没有 sharedSession / isSharedSession / generation** | `lib/memory-contract.js` 全文 |
| `fishMemory` 服务对象只 `provide` 三个键：`manifest`、`registerProvider`、`list` | `lib/memory-provider.js:508-512` |
| `registerConsumer(descriptor)` 的 descriptor 字段：`protocol/versionRange/id/label/version/ownerId/requires/isEnabled/isPaused/setEnabled/ownsSession/requestConnection/transferStatus/sessionContext/beforeMemoryStep/contextForStep/sanitizeMemory/acceptHuman/sessions`；**块内没有 shared / generation** | `lib/memory-provider.js:454-477` |
| `sessionContext` / `contextForStep` / `stepContext` 交给 provider 的只有 `channelId`（及 `speakerId?` / `projection?`），没有 shared 或 generation | `lib/memory-provider.js:158-168`、`:471-473` |
| fish 内部 shared 判定：`isSharedSession()`（三态配置 + 桥/`via:'qq'` 自动）、`isSharedSessionSync(root)`（读 config/events 文件）；`ownerDesk()` 才加 `!isSharedSessionSync(root)` | `lib/shared.js:109-116`、`:232+`；`lib/memory-provider.js:124-126` |
| fish lib 无 `generation` 协议字段 | 对 `memory-provider.js` + `memory-contract.js` + `shared.js` 全文检索为 0；`lib/` 只有 `client.js:1923` 的 `tabLoads.current` 局部变量叫 generation |
| 官方协议文档的信任模型也写明：包 exports 只有 `.` / `./client` / `./memory` / `./package.json`，内部模块不能按包名深引用；fish 不做沙箱 | `docs\记忆后端协议.md`「信任模型」节 |

**可复现探针**：`node .isolated\m0-06\probe.mjs` → `.isolated\m0-06\probe.json`（只读安装包源码并写该 JSON，不碰真实 fish 数据）。

## 2. 当前 fallback 行为（fail-closed）

`src/services/shared-policy.mjs` 的默认（无 reader）：

- `mode = 'owner-desk-only-fallback'`、`hasReader = false`、`sharedKnown = false`、`sharedAccessEnabled = false`；
- `check({sessionId, channelId:'owner:desk'})` → `allowed:true`，`reason:'owner-desk-only-fallback'`，`evidence.source:'no-reader'`；
- `group:*` / `private:*` / `session:*` / `owner:other` → `allowed:false`，`reason:'channel-not-owner-desk'`；
- 注入 reader（仅测试缝）时按 reader 结果 + generation 重验，任何异常/超时/变化 fail-closed；但 **fish 1.3.5 没有真实 reader 可注入**，所以生产口径就是 owner:desk-only。
- `sharedAccessEnabled` 永远是 `false`：本模块从不宣称 shared 已核验或启用。

## 3. 测试与复现

| 命令 | 结果 |
|---|---|
| `node --test --test-concurrency=1 --test-isolation=none test/m0-06-shared-probe.test.mjs` | **6 / 6 pass**（2026-12-29；含真实安装包漂移检查：exports / service keys / descriptor / 无 generation / fallback 行为 / probe.json 一致） |
| `node --test --test-concurrency=1 --test-isolation=none test/shared-policy.test.mjs` | 12 / 12 pass（既有 reader 注入/generation/超时/fail-closed 回归） |
| `node .isolated\m0-06\probe.mjs` | exit 0，生成 `.isolated\m0-06\probe.json` |

漂移保护：`test/m0-06-shared-probe.test.mjs` 直接读当前安装的 fish 源码；若未来 fish 在 `fishMemory` 服务、descriptor 或 exports 中暴露 shared/generation，断言会失败，需重新评估 M0-06 与 DEC-08。

## 4. 改动文件

- 新增：`.isolated/m0-06/probe.mjs`、`.isolated/m0-06/probe.json`、`test/m0-06-shared-probe.test.mjs`、`design/m0-06-shared-report.md`
- 修改：`fixtures/contract-vector.json`（新增 `sharedReadout`、`packageExports`、`fishMemoryServiceKeys`、`descriptorKeys` 等冻结字段）
- 未改：`src/` 业务代码、fish 安装文件、真实 `~/.dsh` 与 `~/.dsh-fish` 数据。

## 5. 未决 / 不夸大

- **DEC-08 仍 `[i]`**：若 M0-06 证明确无 shared API，是“先 owner:desk-only 上线”还是“等 fish 提供 shared 读数”，由主人拍板；工程默认只开 owner:desk、不宣称已判 shared。
- 只证明“协议面不提供 shared/generation 读数”；不证明 fish 内部 shared 逻辑不存在（它存在，但由 fish 自己用；本 provider 拿不到）。
- 同进程插件仍可用绝对路径读取 fish 配置文件/事件流（fish 信任模型明说非沙箱）；本 provider 不做这种越界读取。
- 不改真实 profile / backend：read-only 核对 `C:\Users\admin\.dsh-fish\config.json` 当前 `memory.backend = native`、`paused = false`、`approvedTools = {}`。
