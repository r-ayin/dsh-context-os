# dsh-context-os

一套 **DeepSeek Harness (dsh)** 的上下文与记忆系统：在线换窗用**三层自适应引擎**（热路径），离线用**四层 Agent 记忆 OS**（冷路径），两者严格时间解耦。

> **159 项自动化审计探针全部通过**（P1–P25 二十五组）。源码约 9900 行 TypeScript，五个包。
> 这是从实际部署实例抽出的源码快照，**不含**运行期数据、凭据或主机配置。

## 项目由来：要融合什么，来自哪里

本仓库合并两类东西，**只替换其中一处，其余原样继承**。

**保留（不修改）**：dsh 官方的压缩事务机制——`BasicCompactionEngine` 的 shadow 持久化、replay 定价、工具调用配对平衡、并发锁、阈值触发。官方承诺的唯一子类钩子是 `summarize()`，本仓库只覆写它。

**移植（来自 Codex）**：TokenBudget 式的预算跑道告知、`history_search` 旧窗检索、`notes` 跨压缩检查点笔记、`new_window` 模型主动换窗。这些解决「模型不知道还剩多少预算」「压缩后细节找不回」两类问题。

**替换（本仓库的核心）**：官方那次**无条件、无界、不可熔断**的 LLM 摘要。官方实现在每次压缩时都发一次 LLM 请求，不管上下文里是否已有更好的信息来源。

> 关键洞察：**dsh 的压缩本来就是无损 shadow**。旧事件永久保留在 `session.jsonl.zstd`，摘要只影响模型看到的 surface。所以「归档」不需要插件实现，只需要保证模型知道**怎么把旧内容找回来**。这一条让「用指针模板替代摘要」成为可行选项，而不只是权衡。

v2 的做法不是消灭 LLM 调用，而是**让它更有效**：按「已有信息的质量」分层——有活跃 agent 自己写的暖缓存交接就零调用复用（Tier 1）；确实没有更好来源时才发一次**有界**摘要（Tier 2，token + timeout 双限，外层套确定性壳）；任何异常都熔断到纯模板（Tier 3，保证换窗永不失败）。详见[在线三层路由](#在线三层路由)。

**来源**：以下文章影响了设计，但本实现**刻意与其中「用 LLM 概括历史」的默认建议分道扬镳**——理由是 dsh 的 shadow 机制让无损归档成为可能：

- [Effective context engineering for AI agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents) — Anthropic, 2025-09-29
- [The components of agent memory](https://www.anthropic.com/research/components-of-agent-memory) — Anthropic, 2026-11-06（本文明确把 compaction 排除在「记忆」定义之外，本仓库的冷热解耦沿用这一划分）

## 架构：两条路径，严格解耦

```
┌─ 在线热路径（会话内，必须快、必须不失败）────────────────────┐
│  Tier 1  暖缓存 Agent 自交接   provider: template-agent-handoff │  0 额外 LLM 调用
│  Tier 2  有界 LLM 摘要 + 指针壳 provider: hybrid-llm-pointer    │  1 次有界调用（15s / 1500 tok）
│  Tier 3  纯确定性指针（熔断）   provider: template-fallback     │  0，保证永不阻塞
└──────────────────────────────────────────────────────────────┘
                              ↓ 交接记录 / 检查点落盘
┌─ 离线冷路径（空闲自动触发，不与换窗锁竞争）──────────────────┐
│  L1  不可变 zstd 转录 + SQLite FTS5(trigram) 增量索引          │
│  L2  预测性笔记 + watched_files SHA-256 读时陈旧守卫          │
│  L3  离线做梦：Mt. Moon 真值纠错 + Wiki 构建 + 原子交换        │
│  L4  顶层索引（100 行 / 4KB），窗口边界冻结                    │
│  ▸ 内置空闲调度器：agent 全闲 + debounce 后自动做梦            │
└──────────────────────────────────────────────────────────────┘
```

**为什么必须解耦**：压缩的本质是「让 Claude 能在新上下文窗口继续工作」，它**不是**记忆。把两者混在一起，要么让热路径变慢变脆，要么让记忆被压缩事务的并发锁绑架。Anthropic 在 [The components of agent memory](https://www.anthropic.com/research/components-of-agent-memory)（2026-11-06）里把 compaction 明确排除在「记忆」定义之外——这个划分是对的。

## 五个包

| 包 | 层 | 作用 |
|---|---|---|
| [`dsh-compaction-codex`](dsh-compaction-codex/) | 在线 | 三层路由换窗引擎，继承官方 `BasicCompactionEngine` 只覆写 `summarize()` |
| [`dsh-context-budget`](dsh-context-budget/) | 在线 | 两级预算跑道、`CodingHandoffInput`、`windowEpoch` 单次锁、历史检索、notes |
| [`dsh-context-budget-realm`](dsh-context-budget-realm/) | 在线 | 突破 cordis `isolate` 边界的 realm 侧换窗执行器 |
| [`dsh-memory-index`](dsh-memory-index/) | 离线 | L1 FTS5 索引 + L2 笔记陈旧守卫 + L4 预载治理 |
| [`dsh-memory-dreamer`](dsh-memory-dreamer/) | 离线 | L3 CoW 暂存 + Pass1-3 + 门禁 + 原子交换 + **空闲调度器** |

## 在线：三层路由

| Tier | 触发 | 摘要来源 | LLM 成本 |
|---|---|---|---|
| **1** | 存在未消费的 `fresh-handoff`，属当前 `windowEpoch` | 主 agent 自己写的交接 | **0**（复用暖 KV 前缀缓存） |
| **2** | 被动撞 80% 阈值，无有效 Tier 1，`mode=adaptive`，归档 ≥ 6000 字符 | 单次有界 LLM 摘要（`ctx.llm.stream`），包在确定性壳里 | 1 次（≤15s，≤1500 tok） |
| **3** | Tier 2 超时/报错/限流/收缩违例，或归档过小，或 `strict-zero-llm` | 纯确定性模板 | **0**（熔断，永不阻塞） |

Tier 2 的有界调用只接受 `text-delta` / `block-end` 的文本增量，**reasoning-delta 绝不进入摘要**；`finish{kind:error|aborted}` 会抛错并降级 Tier 3，不会把半截输出当成功。

**两级预算跑道**：剩余 32% 软提醒（收敛当前子任务）→ 剩余 26% 强提示（立即 `new_window`）→ 剩余 20% 被动压缩线。单阈值太窄：一次全量测试输出就可能从 30% 直接撞到 20%，Tier 1 根本来不及触发。

**编码信号分离**：不让 LLM 复述环境能直接展示的东西（`git diff`、文件内容、完整堆栈）。确定性代码采集工作区快照；LLM 只写**环境看不到的**——已否决路径、跨文件隐含不变式、已验证 vs 待验证的边界、下一个原子动作。

**收缩校验硬保证**：`effectiveLimit = min(maxTemplateChars, floor(archivedChars × 0.85))`，**头部与段间分隔符计入预算**，五段按优先级分配（S1 指针 → S3 认知 → S2 工作区 → S4 未做梦指针 → S5 尾部锚点）。组装后还有二次断言：真实帧长度必须严格小于归档内容，否则抛错而非静默发出。

## 离线：四层记忆

**L1 — 不可变真相源**
`session.jsonl.zstd` 保持追加写/不可变。旁挂 `l1_index.sqlite` 用 FTS5 **trigram** 索引真实 dsh 事件：读的是 `event.data.*`（`user/message` 的 `data.role+content`、`assistant/message` 的 `data.message`、`tool/call` 的 `data.name+arguments`、`tool/result` 的 `data.message`），也兼容历史顶层形状。

多帧 zstd 用 CLI `zstd -dc` 优先 + 分帧兜底解码，**不会只读首帧**。`byte_offset` 与 `frame_length` 都是字节单位，CJK 转录也能精确读回单轮。同尺寸重写用内容指纹检测，重写后旧行清零、新内容可索引。

**L2 — 预测性笔记 + 读时陈旧守卫**
```yaml
---
id: rule-compaction-shrink-check
status: verified            # candidate | unconfirmed | verified | superseded | revoked
evidence: ["sess_042#t18"]  # 指向不可变 L1 的锚点
volatility: medium
watched_files:
  - path: "src/index.ts"
    sha256: "e3b0c442..."
last_verified: "2026-11-26"
---
```
读带 `watched_files` 的笔记时**确定性重算** SHA-256；不符就前置 `[STALE_WARNING]` 但**不阻塞读取**。

**L3 — 离线做梦（三个 Pass + 原子交换）**
- **Pass 1 Mt. Moon 纠错**：candidate 必须被 L1 交叉核对。支持数值冲突（`100 lines` vs `50 lines`）与极性冲突（`X fails` vs `X correctly enforces`）判定；否定只在同句且指向断言时才生效。一次性进度永不晋升。**L1 为空时门禁降级为警告**，不会永久冻结所有笔记。
- **Pass 2 Wiki 构建**：**One-Writer-Per-Page**（`O_EXCL` 原子创建 + pid 存活检测）；**Borges 断路器**（wiki/上游语料 ≥0.6x 警告、≥0.8x 阻断，且拒绝自指输入）；断链自动补存根。
- **Pass 3 门禁 → 原子交换**：四项必验（证据锚点真实存在 / **密钥闭合判定** / 路径不出 memory 根 / L4 硬上限）。全过才「先快照 → 建旁路树 → 单次 rename 交换」。**任一失败：live 一个字节都不动**。

**L4 — 预载索引**
硬上限 **100 行 / 4096 字节**（含注入头部）。**per-session 独立冻结**：只在会话创建或换窗边界装载一次，采用**一次到位**的 epoch 对齐（不是每次渲染 +1），窗口内绝不重读磁盘。epoch 只认**已完成**的换窗（带 `shadowed*` 事件）与被动压缩计数，**不认** `fresh-handoff` 意图记录。

## 空闲自动做梦

内置调度器（`idleScheduler`，默认开），接真实 dsh 生命周期事件：

| 触发源 | 用途 |
|---|---|
| `agent/status` | 唯一的忙碌/空闲判据 |
| `agent/disposed` / `session/disposed` | 释放忙碌计数 |
| `setInterval(pollIntervalMs)` | 轮询决策，`unref()` 不阻进程退出 |

**六重防误触发**：① 从未观察到空闲不动 ② 任何 agent 忙不动 ③ debounce 90s ④ 冷却 10 分钟 ⑤ 每小时上限 6 次 ⑥ 不重入（不排队）。

每次决策写 `.scheduler.log.jsonl`，「昨晚为什么没自动做梦」可追溯。所有 timer 与监听都在 `ctx.effect` 内，fiber 卸载自动清理。

## 崩溃与并发安全

- **run 级独占租约**（`.dream.lock`，`O_EXCL`）：同一时刻只允许一个 `dream()` 持有并交换，拿不到立即返回不阻塞。
- **交换意图 journal**：每次 rename 前落盘 phase，恢复流程**真的读它**决定完成安装还是回滚。
- **逐成员完整性检测**：notes / wiki / index.md 任一缺失都尝试从 journal → trash → 快照补齐。**不允许**「只缺 index 就当作没事」。
- **快照回滚走 atomicSwap**：不再 remove-then-copy，没有空 live 窗口；回滚本身也拿租约。

## 安全

**确定性脱敏，代码强制**。覆盖：`sk-` / `ghp_` / `AKIA` / `npm_` / `pypi-` / `hf_` / `xox*-` / `AIza` 前缀、**URL userinfo**（`scheme://user:pass@host`，密码含 `@` 也完整抹除）、**`key: value` / `KEY=VALUE` 赋值**（YAML/JSON/TOML/.env）、Bearer/Basic 认证头、Cookie 头、PEM 私钥块、JWT、Azure SAS `sig=`、URL 查询串值、高熵串。

**豁免判据是结构性的，不是词表**（这一点被审计反复锤过）：

- **路径优先**：`looksLikePath` 先跑，且要求**结构证据**（扩展名 / 点目录 / 盘符 / UUID 段 / 文件系统惯用词）+ **专有名词证据**（非通用词的项目标识段）。纯「词/词/词」拼接的伪路径不认。
- **哈希语境绑定算法名与长度**：`sha256:` 后面接 40 位 hex 不放行（长度不匹配 → 视为伪装成摘要的密钥）。`integrity=` 不带算法名一律不放行。
- **git SHA 豁免有三重门槛**：40 位小写 + 熵 ≥ 3.5 + 非周期串 + 非赋值/非摘要语境。`key=<40hex>`、`deadbeef`×5 都按密钥处理。
- **SRI 形态只解锁长度校验资格**，长度不符仍脱敏。

**双向语料门禁** `tests/redaction-corpus.mjs`：143 条真密钥（漏检必须为 0）+ 34 条必留串（误杀必须为 0），对 `dsh-memory-index` 与 `dsh-memory-dreamer` **两个独立实现**分别跑，并逐一比对两者输出必须逐字相同。3 条「全小写英文单词拼成的伪路径」被显式记为 `known-undecidable`——实测其段长/段数/逐段熵与真实路径分布完全重叠，无局部统计量可区分；该残余面单独统计，不计入 leak rate，也不静默隐藏。

**门禁用闭合判定**：`assertRedactionClosed(x)` 要求 `redactSecrets(x) === x`——脱敏器对内容零改动才算干净，不可能出现「检测器与脱敏器判定分裂」。扫描**所有文本类文件**（不按扩展名放行）；不可读文件、非普通文件、>8MB 文件一律 fail closed。

## 快速开始

```bash
# 构建（DSH_INSTALL 指向含 @deepseek-ai/dsh-compaction-basic 的目录）
export DSH_INSTALL=/path/to/dsh-install
for p in dsh-compaction-codex dsh-context-budget dsh-context-budget-realm dsh-memory-index dsh-memory-dreamer; do
  ( cd "$p" && bash scripts/build.sh )
done

# 跑审计探针（159 项，含脱敏语料门禁）
node tests/audit-probes.test.mjs              # → tests/probe-report.json
node tests/audit-probes.test.mjs --allow-skip # 无 dsh 依赖的宿主上只跑纯逻辑探针

# 单独跑脱敏语料门禁（双向指标）
node tests/redaction-corpus.mjs               # 失败即非零退出
node tests/redaction-corpus.mjs --verbose     # 打印每条失败样本

# 重建各子包指向本机 dsh 安装的依赖软链（换机器/换平台后跑一次）
node scripts/relink-deps.mjs
```

改动 `dsh-memory-index/src/redact.ts` 后必须跑 `node scripts/sync-redact.mjs` 同步到 dreamer——两份实现由语料门禁逐样本比对，不同步会直接失败。

有 SKIP 时退出码为 2（`allPassed` 要求 `skipped === 0`），CI 不会把「大部分没跑」误判为绿。

部署配置见 [DEPLOY.md](DEPLOY.md)。

## 架构不变式（不可协商）

1. **压缩 ≠ 记忆**：热点路径管会话内换窗，冷路径管跨会话知识。两者不共享锁、不共享事务。
2. **KV 前缀缓存 ≈100%**：动态预算行只走 `systemPrompt.context` 尾部快照；L4 索引 per-session 冻结、窗口内不重载。
3. **编码信号分离**：环境能直接展示的不交给 LLM 复述；LLM 只记短命认知状态。
4. **对前沿模型最小引导**：不写死流程清单。Anthropic 实测刚性规则会削弱强模型——只说明目的与反模式。弱模型可选 `steeringMode: guided`。
5. **零回归**：任一时刻都能把 `compaction-codex` 改回 `@deepseek-ai/dsh-compaction-basic`，单条 preset 配置变更，热生效。

## 已知边界

- 只对**新会话**生效（preset 在会话创建时装配）。
- `new_window` 依赖 `dsh-context-budget` 主包注入；主包未注入时该工具不存在。
- 极小压缩区（归档内容比最小帧还小）会抛错并留日志，不静默吞掉——这是刻意的，因为「压缩后更大」更糟。
- 多帧解码在**没有 zstd CLI** 的宿主上依赖分帧兜底解析，对严重损坏的帧可能只能恢复部分内容。
- `node:sqlite` 在 Node 22 是实验特性（有 ExperimentalWarning），功能实测可用。
- 调度器按**进程内**状态计数；多宿主部署时各自独立调度，靠 memory 树上的 run 级租约互斥。
- **脱敏的不可判定面**：形如 `/service/release/bundle/runtime/payload/handlers` 的「全小写英文单词拼成的伪路径」无法与真实路径区分——实测两者段长/段数/逐段熵分布完全重叠，不存在可用的局部统计判据。这类串会被当路径放行。实际风险很低（真实凭据不会是「小写英文单词 + 斜杠」形态：AWS secret、`ghp_`/`sk-`/`AKIA`、JWT、DSN 全部检出），但它是已知边界而非零风险；`tests/redaction-corpus.mjs` 用 `KNOWN_UNDECIDABLE` 显式记账并单独统计。

## 许可

BSD-3-Clause。见 [LICENSE](LICENSE)。

## 相关阅读

- [Effective context engineering for AI agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents) — Anthropic, 2025-09-29
- [The components of agent memory](https://www.anthropic.com/research/components-of-agent-memory) — Anthropic, 2026-11-06

本实现在一点上刻意与 Anthropic 的建议分道扬镳：Anthropic 推荐用 LLM 生成摘要做压缩，而这里的 Tier 1/3 **完全不用 LLM 摘要**——因为 dsh 的压缩本就是无损 shadow（旧事件永久保留在转录里），可以直接给模型检索工具，不需要有损概括。Tier 2 的 LLM 摘要只在「没有交接且归档足够大」时作为兜底出现，且被硬性预算和超时约束包围。
