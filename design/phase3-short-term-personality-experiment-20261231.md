# Phase 3：短期记忆、模拟性格与自愿长期编码

日期：2026-12-31。基于 P0 实验 `285bea0`（以及隔离审查、性能优化基线 `f883193`）。只在隔离环境实现并验证，未更改真库。P0 的语义词表未覆盖意译仍是独立未达标项目；本阶段不将其强制启用。

## 架构

`project/ingest → Session Gate → durable hash-only receipt → bounded volatile candidate → voluntary recall → open_question/appraise_and_commit → Write Gate → long-term record`

- `subjectiveEncoding: true` 时，原入站事件持久化事务只留下去重与回执元数据。只有回执事务成功后才尝试暂存正文；重放不复活短期正文。短期候选不是 MemoryRecord、没有 FTS、长期标签、上下文自动注入或备份/导出。普通未选经历不会自动编码。
- `shortTermMemory: true` 必须搭配 subjectiveEncoding。默认 24h TTL、每 session 64 条、每 handle 256 条、每条最长 4096 字符；超限淘汰，时间过期、进程重启或释放会话丢失是设计行为，不是持久化缓冲。实际时钟使用非阻塞定时器；虚拟时钟在访问时清扫。每 handle 与 session 隔离，身份由原 Fish descriptor.id + ownerId 与 Session Gate 共同约束。
- 只接受可信 Fish 自有 owner:desk 会话；允许 Fish 自有工作属性，禁止外部工作区、来源不明确的项目或未经授权的混合消息。现有 sanitizer + 禁提匹配与敏感/凭据规则排除不宜暂存的候选，读取时重新校验。规则是启发式，不是完备敏感文本识别器。短期内容仍存在进程内存，不能保证 OS swap、崩溃转储等外部系统不保存。
- 观察到禁用/暂停、全局暂停、删除、禁提更新、transfer freeze、dispose 时按作用域清理；不跨身份迁移短期正文。无法观察到的宿主状态瞬变不保证立即清扫；仍有 TTL 与实时读取门。
- `assocweave_recent` 仅自愿 list/get/discard/clear；`assocweave_choose` 的 appraise_and_commit 可提供 shortTermId，要求 Fish 自己的 herWords 和明确 curious。不能从该入口冒充主人提交锚点、确认敏感记录、指定置信度或分数。原主人确认锚点入口与敏感确认流程不变；缓冲仅在选择成功或拒绝时消耗。候选 ID 并非持久来源记录，不承诺可审计的长期原文追溯。
- 性格按可信 Fish ID + ownerId 的静态配置匹配，四个 [0,1] 关注权重（exploration/structure/connection/creation），缺省中性 0.5；只影响候选 attention 排序，recent 可查看纯时间顺序。不是人类用户画像，也不自动推断用户性格。词汇提示是有界启发式，不能理解全部自然语言。没有概率自动编码、最低保留量或情绪推断。
- 需要宿主独立批准工具、确认 owner-only audience。兼容性探针只检查已安装 Fish 1.3.5 的 compatibleProvider，不代表真实 LLM 自发记忆。维持所有新开关默认关闭并保留旧路径；未验证真实宿主工具可用性前不可切换 subjectiveEncoding，否则可能只有回执而无法形成自主记忆。

## 工程验收

最终版本 Node 24.24.0，独立 HOME/TMPDIR，隔离 Fish 1.3.5 安装包；`npm run test:isolated` 860/860，0 fail、0 skip（本阶段新增 11 项）。真实安装包 compatibleProvider 返回 true，manifest.tools 为 assocweave_touch、assocweave_choose、assocweave_recent。新增针对锚点/主人确认/评分注入与 descriptor 暂停的回归测试；无真人数据。

独立长跑：90 虚拟日、5 种性格、10 个 namespace、30,000 个合成事件。最终 rerun 54.58s（与全套测试并行，不作为性能基准）。

| 检查 | 结果 |
|---|---:|
| 接收且暂存 | 30,000/30,000 |
| 普通事件自动长期编码 | 0 |
| 短期回顾（4h） | 900/900 |
| 每前日候选 TTL 过期 | 900/900 |
| 候选跨 namespace 隔离 | 900/900 |
| 性格注意力排序 | 720/720 |
| 主动选择接受/拒绝 | 1200/1200 |
| 接受/拒绝后的候选消费 | 1200/1200 |
| 最后一日完全过期 | 10/10 |
| 实际 aw_record（仅显式选择） | 488 |
| 显式拒绝 | 712 |
| 实际 event_ledger 回执 | 30,000 |
| 回执含普通测试正文 | 0 |

性格模拟选择矩阵（每格 60 个机会）：

| 模拟性格 | 探索 | 条理 | 交往 | 创造 |
|---|---:|---:|---:|---:|
| 探索型 | 46 | 12 | 12 | 12 |
| 条理型 | 22 | 48 | 12 | 12 |
| 交往型 | 22 | 12 | 42 | 12 |
| 创作型 | 22 | 12 | 12 | 50 |
| 中性 | 36 | 34 | 28 | 30 |

这些差异不是模型行为测量：夹具明确采用 `p=0.15+0.7*trait`，所有性格使用同一组可复现随机抽样输入，以隔离配置影响；插件只改变排序并尊重外部明确选择，不实现此概率。不得将选择矩阵或合成暴露数量解释为真实用户偏好、真实 Fish 自主意愿、类人记忆准确率或 X-08 真人信任度。

## 复现与灰度

```sh
node --test test/short-term-personality.test.mjs
npm run test:isolated
mkdir -p /tmp/fish-phase3-synthetic
PHASE3_LAB_DIR=/tmp/fish-phase3-synthetic node scripts/phase3-personality-lab.mjs
```

隔离测试配置示例（非真实身份）：

```js
{
  subjectiveEncoding: true,
  shortTermMemory: true,
  semanticRecall: false,
  personalityProfiles: [
    {id:"dsh-fish:virtual", ownerId:"virtual-owner", label:"探索型",
     traits:{exploration:0.9, structure:0.4, connection:0.6, creation:0.7}}
  ]
}
```

## 测试与回退

1. 使用 Node 24 或更新版。仓库根目录运行 `node --test test/short-term-personality.test.mjs`，预期 11 项通过。运行 `node scripts/build-harness-pack.mjs phase3` 可在仓库同级目录生成测试包。安装时使用包中的 `harness-plugin/dsh-plugin-assoc-weave`，包含入口、源码和数据库迁移。
2. 使用独立 DSH 测试 profile、全新 Fish 测试根和独立的 dataDir。把上面的配置传给测试实例的 assoc-weave-provider，id 和 ownerId 改成测试 Fish 的可信身份。保持 semanticRecall 关闭。仅在测试环境确认连接并核对 assocweave_recent 与 assocweave_choose 两项工具已获批准，且当前会话只有主人可见。不要使用真实记忆或工作区文件测试。
3. 在 Fish 自有会话中给出两条合成经历，回顾后仅选择其中一条，另一条明确放弃。检查长期记录只增加一条，释放会话后短期候选消失，另一只 Fish 与外部工作区均读不到。记录宿主版本、测试开关与去标识化的结果即可。
4. 关闭测试实例，将 shortTermMemory、subjectiveEncoding、semanticRecall 都设为 false 并重启，可恢复旧的入站写入方式。回执不会补写为长期记录。若要保留隔离修复并撤回本阶段代码，可使用 GitHub 提交 `b7fdbffef9a76b71c508b4e9fc4ac43aae41e809`。两次合并前的备份分支为 `backup/pre-phase3-20261231-e47f4dc`，该备份不含多 Fish 隔离修复。不要用旧版打开多身份测试库。
5. 代码备份不含用户数据。正式升级前先停服务，另存原 profile、插件配置、完整数据目录和所有外置数据库及其关联文件。恢复时使用配套版本和数据副本，保留新数据另行核对。不要向外分享真实数据库、日志、访问令牌。
