# M0-09 报告 — 停止门评审与契约向量冻结（STOP）

> 2026-12-29 · 任务原文：`../../design/associative-memory-tasks-v1.1.md` M0-09。
> 性质：汇总 M0-04…08 的已证实／未证实／被阻塞项，冻结 `fixtures/contract-vector.json` 并逐项判安全门槛；不改真实 profile/backend/数据。
> **裁决：STOP（NO-GO）——不允许真实 M1 接入、真实 `memory.backend` 切换或灰度。GO only for 本地／隔离层继续（已有 M1/M1.5/M2-01…03 隔离实现与后续本地工作）。**
> 契约向量版本：**`m0-08-frozen-20261229`**（fish 1.3.5）。

## 1. 逐项 gate 清单

| 退出条件（任务表 M0 行） | 证据 | 判定 |
|---|---|---|
| 隔离 profile 副本中 actual DSH 注册 fake provider 成功且可 unregister | `.isolated/REPORT.md`（2026-12-27）：真实 DSH headless 0.3.0-rc.2 里 `ctx.provide` 的 `fishMemory` 真服务 → `registerProvider(fake)` → `registerConsumer` → `requestConnection` pending → `host.owner.confirm` → `bindSession(owner:desk, projectionVersion=1)`；**unregister 未见独立记录**（本轮未重跑） | 部分：注册/确认/绑定 已证实（隔离 headless）；**unregister 未证**；**UI 确认未证** |
| 设置页有 pending 请求、只有主人确认才启用、可撤销、工具授权清单可见（M0-04 只验 headless owner.confirm，UI 仍待验） | `.isolated/REPORT.md`：pending 时 `isEnabled()===false`、backend 仍 native；owner.confirm 后生效。`.isolated/ui-probe`（M2-04）：隔离 web profile 能装最小 `settings.section` probe bundle，HTML 200；真实设置页/真数据未验 | 部分：headless owner.confirm 已证实；**真实 UI 页面/授权清单显示未证** |
| `bindSession(sessionId, context)` 真实入参、projection.turnId/sections/context、`fish:wake-now` 有实测结论 | `.isolated/m0-05/REPORT.md`（2026-12-28 复跑）：真 DSH headless + 真 `createAssociativeMemoryProvider`（SQLite 在隔离 `m0-05-gate/provider-data`），`contextForStep` projectionVersion=1、turnId=`session-ac1a…:1`、sections 6 段、context 4 段、channelId=`owner:desk`；fake-host 两步 `fish:wake-now` textLength `[0,20]`；release/dispose 后 recall/read/project 全拒 | 已证实（隔离 host + 本 provider）；**真 fish `index.js.apply` / 真 fish 宿主全程未验**（headless 缺 webServer/sessionController/connection 服务，`1 entry did not activate`） |
| shared / generation 读数、pre-tool hook 两项安全门槛有明确结论 | `design/m0-06-shared-report.md`：fish 1.3.5 **无公开 shared/generation 读数**（exports 仅 5 项；`fishMemory` 只 `manifest/registerProvider/list`；descriptor 无 shared/generation）→ 只 owner:desk fallback，不宣称已判 shared。`design/m0-07-pretool-report.md`：**fish 1.3.5 无 web pre-tool hook**；宿主有 `tools/pre-execute` 但 fish 未用它拦 web；唯一受预算/脱敏的是 provider 自有 `curiosity_search/curiosity_fetch` 通路（manifest 当前只声明 `assocmem_touch`，未声明 curiosity 工具） | 已证实（结论明确）；**DEC-08 / DEC-09 仍 `[i]` 待主人拍板** |
| `write` / `update` / `consolidate` 入参返回已实测并冻结（无调用点则记未证实、按 provider 自定义签名冻结） | `design/m0-08-signatures-report.md`：fish 1.3.5 只做 `typeof` 存在性检查（`memory-provider.js:478`），**无任何调用点**；实际调用的 8 个 handle 方法 + 6 个 transfer 方法 + manifest 读取签名已逐条记录；`write/update/consolidate` 记「未证实」，按 provider 自定义签名冻结。`fixtures/contract-vector.json` 追加 `vectorVersion: m0-08-frozen-20261229` + 漂移测试 `test/m0-08-signatures-probe.test.mjs` | **部分**：调用签名冻结 ✅；`write/update/consolidate` 的 fish 真实语义**未证实**（无调用点） |
| 拿不到 shared 时真实 shared 路径 fail-closed；契约向量冻结；probe report 写明已证实／未证实／被阻塞；未动真数据和 backend | `shared-policy` 默认 owner-desk-only-fallback（`sharedKnown:false`、`sharedAccessEnabled:false`），非 owner:desk 全 `CHANNEL_NOT_OWNER_DESK`；`test/m0-06/07/08-*.test.mjs` 共 17 测 + 原有 724 测全绿；真实 `~/.dsh-fish/config.json`：`memory.backend=native`、`paused=false`、`approvedTools={}`（只读核对，未改） | 已证实（本地/隔离）；真实数据未动 |

## 2. 已证实（可对外说）

1. **shared/generation 无公开 API**：只开 `owner:desk`，其他 channel 全部 fail-closed，这是 fallback 不是 shared 判定（M0-06）。
2. **fish 无 web pre-tool hook**：fish 只在白名单层决定 web 工具给不给用；预算/脱敏只承诺 provider 自有 `curiosity_search`/`curiosity_fetch` 通路，fish 原生 web 工具不覆盖（M0-07）。
3. **handle 签名与调用点冻结**：fish 1.3.5 实际调用 8 个 handle 方法 + 6 个 transfer 方法；`write/update/consolidate` 无调用点（M0-08）。
4. **隔离 headless 路径可走通**：假 provider 注册 → pending → owner.confirm → bindSession(owner:desk, projectionVersion=1) → 绑定/释放/拒绝；contextForStep/projection/wake-now 有隔离实测（M0-04/M0-05）。
5. **真实数据零改动**：未改真实 desktop profile、fish config、events.jsonl、`memory.backend`（始终 native）。

## 3. 未证实／被阻塞（不能对外说已验）

| 项 | 状态 | 阻塞什么 |
|---|---|---|
| 真实 fish `index.js.apply` 完整加载（headless 缺 `webServer`/`sessionController`/`connection`，最小 stub 仍 `pending (waiting for services…)` / `1 entry did not activate`） | 被阻塞（M0-05 尾项） | 不能宣称真 fish 插件宿主全程已验 |
| 真实设置页 UI：pending 请求显示、主人点击确认、工具授权清单可见、撤销/断开 | 未证（M2-04 隔离 probe 只到 mock 注册/HTML 200） | 不能进真实灰度/切换 |
| M0-04 的 unregister 路径 | 未证（本轮未重跑；旧 REPORT 只记注册/确认/绑定） | 真实接入前需补 |
| `write` / `update` / `consolidate` 的 fish 真实入参/返回/错误码 | 未证实（fish 1.3.5 无调用点） | 不能宣称与 fish 写语义对齐；当前只按 provider 自定义签名 |
| shared 真实切换/撤权后旧绑定立即失效 | 未证（无公开 API；仅注入 reader 的测试缝） | 不能宣称“已判 shared” |
| DEC-01…09 | 9/9 `[i]` 待主人 | 阈值/周期/TTL/shared 上线策略/pre-tool 通路等待定 |

## 4. 停止/放行规则（本报告结论）

- **STOP — 不允许**：把 sandbox provider 接入真实 fish `memory.backend`、真实 profile/设置页切换、灰度、对真实数据运行 write/consolidate/transfer；不允许把 `write/update/consolidate` 称作“已按 fish 真实签名验证”。
- **GO（仅限）**：继续本地/隔离层任务（已有 M1/M1.5/M2-01…03 与本地测试）；X-07 余项、X-08 采样工具、M2-05/M2-06 的隔离演练/清单可以继续；任何由真实 fish 宿主/UI 参与的项目必须保持隔离副本并产出报告。
- **重新开 gate 的条件**：① 真 fish `index.js.apply` 在隔离 profile 跑通或有明确“缺服务无法验”的替代路径并补 unregister；② 真实设置页 UI 的 pending/confirm/工具清单/撤销验证；③ 主人对 DEC-01…09 拍板（至少 DEC-08/09）；④ 上述证据经 lead 复核。

## 5. 复核与证据索引

- 设计/任务：`../../design/associative-memory-tasks-v1.1.md`（M0-04…09 行）；`../../design/associative-memory-design-v1.0.md` §10/§12；`../../design/associative-memory-architecture-v1.0.md` §8/§10。
- M0-04：`.isolated/REPORT.md`、`.isolated/e2e-report.json`
- M0-05：`.isolated/m0-05/REPORT.md`、`.isolated/m0-05/m0-05-full.json`、`.isolated/m0-05-gate/real-gate-report.json`
- M0-06：`design/m0-06-shared-report.md`、`.isolated/m0-06/probe.json`、`test/m0-06-shared-probe.test.mjs`
- M0-07：`design/m0-07-pretool-report.md`、`.isolated/m0-07/probe.json`、`test/m0-07-pretool-probe.test.mjs`
- M0-08：`design/m0-08-signatures-report.md`、`.isolated/m0-08/probe.json`、`test/m0-08-signatures-probe.test.mjs`、`fixtures/contract-vector.json`
- 向量版本：`m0-08-frozen-20261229`（fish 1.3.5）；漂移测试失败即冻结失效。
- 评审：lead 复核日期 2026-12-29；下一步需主人 DEC 拍板。
