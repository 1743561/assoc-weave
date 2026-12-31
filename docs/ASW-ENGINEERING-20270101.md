# Asw 工程副本 / 验证记录（2027-01-01）

- 上游基线：`ea71b8df81143ffc31f4bcf55bd0b635cf1d1865`（用户重命名后的公开 main）。
- 本轮本地源码集成提交：`556ed8c`（在下载源码快照上构建，不是 GitHub commit ID）。仓库合并记录以远端 PR 为准。
- Scope：默认关闭；旧召回和写入保持；新增只读 host port、实际本地 worker、上下文、意图区分和 native Fish 自主性。无新 SQLite schema；未经宿主验证不得在真实 Fish 上主动执行。
- Node 24.24.0，隔离回归 **882/882、0 fail**；经过一次测试装配修正（ZIP 根目录名与明确白名单的本地 Python/JSON 文件）；最终完整重跑 84.0 秒。针对主机/性格/隔离测试 29/29。
- 实际固定 E5 CPU 本地模型经新 provider port 运行：7/7 合成 smoke，候选来源、tier、无写入符合预期。每例总耗时 2.65–5.01 秒；不是 SLA、不是新独立准确率。
- 安全负例：跨工作区、另一个 Fish、重复或未知 ID、撤销 seed、候选全集变化、取消迟到结果、错误意图、事实冲突均拒绝；模型依赖未装不应自动联网/升级证据。真实 Fish 宿主和 X-08 未验收。

| 本地实际模型合成场景 | 预期 | 实际 |
|---|---|---|
| 强联想 | strong | strong |
| 严格模式下模糊联想 | none | none |
| 宽松模式下模糊联想 | tentative | tentative |
| 无关联想 | none | none |
| 严格事实双证据 | clear | clear |
| 宽松事实双证据 | clear | clear |
| 事实冲突 | none | none |

## 可回退工程副本
基线为上述 main SHA；建议使用 Git revert 合并提交或 checkout 该基线建立修复分支，不强推、不覆盖真实数据。关闭 `metamemory.enabled` 保留旧召回路径；如需完全恢复旧短期人格排序须回滚源码，不需迁移数据库。完整私有交付副本包含基线源码、接入后源码、正/逆向补丁、已核验合成结果和 SHA256。公开 Git 历史即源码工程副本；不在公开仓库增加真实记忆库、真实对话、模型或凭证。

后续更新计划：[ASW-ROADMAP.md](ASW-ROADMAP.md)。
