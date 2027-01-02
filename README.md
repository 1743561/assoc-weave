# AssocWeave

联想记忆系统（`assoc-weave`）：DSH 本地优先的陪伴记忆实现。

## 当前状态（2027-01-01）

- 任务：45 条 = **39 [x] / 6 [~] / 0 [ ]**（任务表 v1.1）。
- 测试（0.2.1 发布前）：`npm test` → **883 / 883 pass**（Node v24.22.2，Fish 1.4.7，DSH 0.4.0-rc.2）。三态联想实际本地模型合成 smoke 7/7，**不等于真实召回准确率**。
- [本轮工程副本与验证记录](docs/ASW-ENGINEERING-20270101.md)；[后续计划](docs/ASW-ROADMAP.md)。
- 2026-12-31 已修 FM-01…FM-11，见 `design/fm-*-fix-report.md`；[内部审查问题清单](docs/reviews/internal-review-fm-01-11.md)。
- 仍为 `[~]`：M2-05、M2-06、X-02、X-06、X-07、X-08；真实灰度、真人回访／盲评／问卷等仍待完成。
- 当前是 `owner:desk` 的本地／隔离实现，**不是 production ready**。

当前任务口径与证据入口：[docs/design/assoc-weave-tasks-v1.1.md](docs/design/assoc-weave-tasks-v1.1.md)。

## 短期记忆与性格倾向（Asw Phase 4-F）

[当前工程路线、三态联想、接入配置与回退](docs/ASW-ROADMAP.md)。默认保留旧召回与写入方式；新联想端口默认关闭，Fish 自主选择记忆而非插件推断人格。旧 [Phase 3 实验](design/phase3-short-term-personality-experiment-20261231.md) 仅供历史参考。

## 怎么跑

要求 Node.js >= 24（使用内置 `node:sqlite`），ESM，默认 JS 路径零第三方依赖；不需要 `npm install`。可选本地联想 worker 需固定 Python 依赖及模型，见路线图。

DSH 插件兼容基线：版本 `0.2.1`；`engines.dsh = "^0.4.0-rc.2"`（DSH `0.4.0-rc.2`）；fish 兼容基线 `1.4.7`；根包与 `harness/dsh-plugin-assoc-weave` 同步声明。设置页把“敏感卡待确认”放在导航首项、文档首个面板与默认首屏。

```powershell
npm test
```

`npm test` 即 `node --test --test-concurrency=1 --test-isolation=none`，已包含 `--test-isolation=none`。其他测试入口见 `package.json` 的 `scripts`。

## 本地联想模型包（pinned E5）

可选本地 `metamemory` ranker 使用固定的 `Xenova/multilingual-e5-small`（REV `761b726dd34fb83930e26aab4e9ac3899aa1fa78`）量化 ONNX（384 维、512 token）。模型二进制不进入 Git 历史，以 release asset 发布：

- 推荐：[assoc-weave-pinned-e5-v1.1.zip](https://github.com/1743561/assoc-weave/releases/download/v0.2.2-test.1/assoc-weave-pinned-e5-v1.1.zip)（85,130,142 字节，SHA256 `ef52c95ceedf838526fb013586693c65eba80c06de404416d1352f0b6aff3040`）。
- 旧 [v1 模型包](https://github.com/1743561/assoc-weave/releases/download/v0.2.2-test.1/assoc-weave-pinned-e5-v1.zip) 保留供回退。v1.1 仅更正说明及补充许可；ONNX 权重、tokenizer 文件与依赖版本均与 v1 一致，无需重复下载已校验权重。
- 含 `pinned-e5/model_quantized.onnx`（SHA256 `f80102d3…3c6f98c193`）、`tokenizer.json`（SHA256 `0b44a9d7…14ebdf4c39`）、`SHA256SUMS`、依赖清单、MIT 许可全文与来源署名。Asw 源码许可证仍为 Apache-2.0。两个模型文件由 `asw_metamemory_embed.py` 在加载前固定校验。
- Python **3.11–3.13**，推荐独立 Python 3.12 venv；NumPy 2.3.5 不支持 3.10，固定 ONNXRuntime 版本不支持 3.14。仅 CPU 本地运行，不联网取模型；不使用 `metamemory` 无需下载。
- 正式 v0.2.1 使用默认 legacy 联想策略；仅 [v0.2.2-test.1 预发行版](https://github.com/1743561/assoc-weave/releases/tag/v0.2.2-test.1) 支持 R03-G。使用可信宿主指定的绝对 `modelDir`，勿扫描工作区；配置见 [路线图](docs/ASW-ROADMAP.md) 与 [R03-G 启用回退说明](https://github.com/1743561/assoc-weave/blob/test/r03g-v0.2.2/docs/ASW-R03G-OPT-IN.md)。

## 目录

| 路径 | 说明 |
|---|---|
| `src/` | 记忆核心规则、provider／handle、服务、存储、插件桥与 UI |
| `test/` | `node:test` 测试（883 项） |
| `migrations/` | SQLite schema 与清理迁移 |
| `scripts/` | 探针、构建、采样与本地设置 UI 脚本 |
| `fixtures/` | 契约向量、provider 夹具，以及 `fixtures/evidence/` 下的脱敏隔离证据夹具 |
| `design/` | 实现期报告、gate／bug-hunt 记录与任务证据 |
| `docs/design/` | 12 份主设计／架构文档，见 [索引](docs/design/README.md) |
| `harness/` | DSH 插件壳与 harness 测试指南 |
| `rust/` | 核心 gate 的 Rust／WASM 源码（构建产物已内嵌于 `src/wasm/`） |

## 设计文档入口

- [任务表 v1.1](docs/design/assoc-weave-tasks-v1.1.md) — 当前状态与证据口径
- [设计 v1.0](docs/design/assoc-weave-design-v1.0.md) — 规则与语义
- [架构 v1.0](docs/design/assoc-weave-architecture-v1.0.md) — 数据与模块架构
- [全部 12 份设计／架构文档](docs/design/README.md)

## 多 Fish 兼容与工作区隔离（独立审查修复）

- 按可信 Fish descriptor 的 `id + ownerId` 分配独立 SQLite 记忆库、索引、备份和迁移服务。多个 Fish 或主人不共享记忆正文。
- 外部工作区的会话、磁盘和文件不作为记忆来源；Fish 自己授权的 `owner:desk` 会话内的工作属性不因 `work` 标记被拒绝。
- 非空的旧版无归属数据库需要核实原 Fish 身份并明确配置 `legacyIdentity` 才可接入，避免新 Fish 误继承旧记忆。
- 不同 Fish 根目录的自动注入由各自的可信隐私判定控制；支持 `fishRoots` 或 `hostPolicyForConsumer`。

详见 [多 Fish 与工作区隔离修复记录](docs/reviews/audit-fish-namespace-2026-12-31.md)。

## 隐私与边界

- 仓库只含本地／隔离实现及合成、脱敏测试夹具；**不含**真实 `~/.dsh-assoc-weave` 数据库、真实记忆正文或真人 T0 原始记录。
- `.isolated/` 全量运行状态未入库；其中少量被测试引用的隔离证据已脱敏复制到 `fixtures/evidence/`（本机绝对路径已替换为占位符）。`.gitignore` 另排除 `node_modules/`、`*.sqlite*`、`*.db`、`.env*`、备份、`_tmp/`、`*-extracted/` 等。
- 真实安装／切换 backend／真实数据采集是单独流程，不在本仓库内；本仓库不替代真实环境的人工验证。
- 已定的 8 条核心设计原则不在本 README 重议；设计与规则以 `docs/design/` 的设计文档和任务表为准。

## 导入说明

源码、测试、迁移、脚本与设计报告来自 `assoc-weave` 的干净导入。为移除本机运行状态，少数读取 `.isolated` 探针证据的测试已改为读取 `fixtures/evidence/` 下的脱敏夹具；目录名断言同步改为 `assoc-weave`。`docs/design/assoc-weave-tasks-v1.1.md` 中两处 owner-001 的 T0 同意／逐题回答摘要已按隐私约定删节。原始工作区未改动。
