# AssocWeave (Asw) — 2027-01-01 工程路线与发布状态

基线：GitHub main `ea71b8df81143ffc31f4bcf55bd0b635cf1d1865`（重命名后源码）。本轮为可回退、默认关闭的 Phase 4-F 接入候选；不是生产发布或真实 Fish 验收。

## 目前的架构
- 原有检索、写入、SQLite 命名空间与契约保持。每个 Fish 的 id + ownerId 独立；owner:desk 授权和实时撤销继续生效。无工作区文件、整个磁盘或外部工作会话的扫描；Fish 自己授权的工作属性继续通过原有门。
- 短期层是易失缓冲；Fish 自己决定是否值得记，不再由插件设定四种人格分数。旧 attention 参数等同 recent；旧 personalityProfiles 不再驱动排序。
- Phase 4-F 只读长思考端口：明确事实 clear（最多两条证据候选）、强联想 strong、暂定联想 tentative（仅 relaxed），以及 none。两种意图不互相升级。不自动写、触碰或持久化；不把联想当作已证实事实。
- 长思考最多 10 分钟、默认最多三段，每段最多 45 秒；当前只在第二段做一次召回。可信宿主决定意图、候选 ID 和连续上下文，模型只能请求 recall。重新核对整个已批准集合、seed、实时权限、epoch；取消或失效后不交付结果。
- 本地 CPU 模型需要显式安装与固定校验；缺少模型或运行失败时无新增联想证据。真实宿主仍须确保注入的 runSegment 只读、不会外传或自动写入；该接口不是任意代码沙箱。

## 阶段验收与后续
| 优先级 | 工作 | 验收 |
|---|---|---|
| P0 | 真实 Fish host 接线、意图识别和停机撤销 | 不由提示词/用户文本控制审批；不同 Fish、工作区、撤销、暂停零越界 |
| P0 | 独立事实召回与拒绝校准 | 独立未见数据正确率至少 90%；同时披露实际覆盖率、拒绝率、错误归因，不靠大量拒答刷分 |
| P1 | 更开放联想，关键词 + 语义 + 相邻句 | 分开报告 strong/tentative 各自精度、覆盖率、错误联想率；禁止晋升事实 |
| P1 | 低延迟、长期运行与资源控制 | 真实目标平台测试，CPU/内存/取消超时/并发/本地模型缺失 |
| P1 | M2-05、M2-06、X-02、X-06、X-07 | 用独立合成数据补齐实验，再进行实际部署验证 |
| P2 | X-08 信任与陪伴体验 | 获得真实用户自愿参与；合成数据不替代真实体验 |
| P2 | 后续长期自然记忆：巩固、遗忘、冲突与自主倾向 | 使用保留集、跨会话测试、回滚演练；不把人格模拟写成固定标签 |

已知旧实验：宽事实路由 88.78%；严格事实精度 90.91% / 覆盖 13.92%。开放联想独立合成 24 题、正例覆盖 91.67%、实际输出的 11 个关联判断正确（不同任务定义，不等于全 24 题准确率）。旧题库已多次用于调参，不视为全新保留集。

## 使用、复现、回退
- 默认关闭：只启用既有功能。可信配置须同时开启 `subjectiveEncoding`、`shortTermMemory` 和 `metamemory: {enabled:true, modelDir:'/absolute/path/to/pinned-e5'}`；可选 python/timeoutMs。模型校验在 `src/services/asw_metamemory_embed.py`，依赖见 `src/services/metamemory-requirements.txt`。不下载权重，不使用远程模型。配置仅由可信宿主设置。
- 宿主通过 `handle.internal.metamemory.run({sessionId,context,seedId,approvedIds,intent,openness,turnIds,runSegment})` 调用；端口非公开工具，未启用时为 null。禁止将该接口直接暴露给模型；runSegment 由可信宿主提供。
- Node 24；`node --test test/metamemory-host.test.mjs test/short-term-personality.test.mjs`；全量 `npm run test:isolated`；已安装固定模型时 `node scripts/metamemory-live.mjs /absolute/path/to/model`。
- 回退：关闭 metamemory.enabled，无 schema migration；完整回退用版本控制恢复本次接入前的基线（保留记忆数据库，不用实验快照覆盖真实数据）。
- 后续每次提交更新本路线图、可复现测试、版本和限制，不承诺无人值守实时同步。公开工程副本仅含源码/合成测试/脱敏报告；不包含记忆数据库、聊天原文、环境凭证、模型文件或本地工作区。

## R03-G 可选关联复核（v0.2.2-test.1 测试候选）

- 保留已有主观编码、短期缓冲、Fish 本身性格及工作区隔离；可选的 R03-G 仅在可信宿主明确启用宽松联想时运行。
- R04 小型校准模型独立验证未达到正向召回目标，不进入本次候选。继续停止针对已知题反复调阈值。
- 运行配置、测试、回退与已知限制：[ASW-R03G-OPT-IN.md](ASW-R03G-OPT-IN.md)。
- 后续重点是真实宿主批准候选的覆盖和实际 Fish 自主判断，另保留 X-08 真实用户信任与体验验证；不要扩大工作区授权以换取分数。

- 最新 0.2.1 基线（Fish 1.4.7）重新集成后，独立回归 911/911、实际本地 E5 合成 smoke 7/7；均非召回正确率。主版本 v0.2.1 保持不变。
