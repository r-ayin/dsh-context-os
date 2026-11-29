# v2 部署配置（preset 片段）

把下面两段并入 `~/.dsh/profiles/web/cordis.patch.yml` 的对应预设。

## 1. compaction 组（替换在线热路径）

```yaml
- id: compaction
  name: cordis:group
  group: true
  isolate:
    compaction: true
    toolResultPruner: true
  config:
    - id: compaction-codex
      name: '@dsh-external/dsh-compaction-codex'
      config:
        mode: adaptive                # adaptive | strict-zero-llm
        freshHandoffMaxTurns: 4
        freshHandoffMaxChars: 12000
        fallbackMinArchiveChars: 6000
        fallbackMaxTokens: 1500
        fallbackTimeoutMs: 15000
        maxTemplateChars: 9000
        enableWorkspaceSnapshot: true

    - id: command-compact
      name: '@deepseek-ai/dsh-command-compact'

    - id: context-budget-rollover
      name: '@dsh-external/dsh-context-budget-realm'

    - id: tool-result-pruner
      name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
      config:
        thresholdChars: 8192
        headChars: 4096
        tailChars: 1024
```

## 2. memory-os 组（离线冷路径，**不放进 compaction 的 isolate**）

```yaml
- id: memory-os
  name: cordis:group
  group: true
  config:
    - id: memory-index
      name: '@dsh-external/dsh-memory-index'
      config:
        fts5Trigram: true
        l4MaxLines: 100
        l4MaxBytes: 4096
        enableReadTimeStaleCheck: true
        maxNoteFiles: 50
        maxNoteBytes: 8192

    - id: memory-dreamer
      name: '@dsh-external/dsh-memory-dreamer'
      config:
        mode: async-post-session
        copyOnWrite: true
        oneWriterPerPage: true
        maxWikiToCorpusRatio: 0.8
        redactSecrets: true
        retainSnapshots: 5
```

## 3. context-budget 主包（root 注入，两级跑道）

```yaml
- id: dsh-context-budget
  name: '@dsh-external/dsh-context-budget'
  config:
    softReminderPct: 32        # 已用 68% → 收敛当前子任务
    handoffReminderPct: 26     # 已用 74% → 强提示 new_window
    steeringMode: auto         # auto | minimal | guided
```

## 关键隔离原则

| 组 | 是否在 compaction isolate 内 | 原因 |
|---|---|---|
| `compaction-codex` | ✅ 是 | 需要 `ctx.compaction` 引擎，realm 内才可解析 |
| `context-budget-rollover` | ✅ 是 | `inject: ['compaction']` 声明式等待，必须与引擎同 realm |
| `memory-index` | ❌ 否 | 离线路径，绝不与换窗锁竞争 |
| `memory-dreamer` | ❌ 否 | 离线路径，CoW 暂存不碰 live |

## 生效范围

- **只对新会话生效**。preset 在会话创建时装配，运行中的会话保持旧装配。
- 回滚：把 `compaction-codex` 的 `name` 改回 `@deepseek-ai/dsh-compaction-basic`，热生效（新会话）。
- 只回滚压缩引擎、保留 memory-os 是安全的——两者无依赖。

## 构建顺序

```bash
export DSH_INSTALL=/path/to/dsh-install   # 含 node_modules/@deepseek-ai/dsh-compaction-basic
for p in dsh-compaction-codex dsh-context-budget dsh-context-budget-realm dsh-memory-index dsh-memory-dreamer; do
  ( cd "$p" && bash scripts/build.sh )
done
```

## 运行探针

```bash
node tests/audit-probes.test.mjs
# 产出 tests/probe-report.json；全过时 exit 0
```

## 运行期数据布局

```
~/.dsh/
├── context-budget/
│   ├── notes/<sid>.jsonl           # 会话检查点 + 交接记录 + 三层遥测
│   ├── notes-stream.jsonl          # 跨会话镜像（供 Dreaming 增量消费）
│   └── rollover/<sid>.json         # 换窗标志（root→realm 跨 isolate 通道）
└── memory/
    ├── l1_index.sqlite             # L1 FTS5(trigram) 索引
    ├── notes/*.md                  # L2 笔记（frontmatter + watched_files）
    ├── wiki/*.md                   # L3 跨会话 wiki
    ├── index.md                    # L4 顶层索引（100 行 / 4KB 硬上限）
    ├── dream_checkpoint.json       # Dreaming 水位线
    ├── .staging/<run_id>/          # CoW 暂存（交换前 live 不动）
    └── .snapshots/snap-*/          # 快照（保留最近 5 份，可回滚）
```

## 空闲自动做梦（内置调度器）

本包内置空闲调度器，**默认开启**，无需外部 cron：

| 参数 | 默认 | 说明 |
|---|---|---|
| `idleScheduler` | `true` | 总开关 |
| `idleDebounceMs` | `90000` | 最后一个 agent 空闲后等待多久才动手 |
| `minIntervalMs` | `600000` | 两次做梦最小间隔（10 分钟冷却） |
| `maxRunsPerHour` | `6` | 每小时上限，防跑飞 |
| `pollIntervalMs` | `30000` | 轮询空闲状态的间隔 |

### 判定逻辑

1. **任何 agent 忙 → 不做梦**。状态来自真实 dsh 事件 `agent/status`；
   `agent/disposed` 与 `session/disposed` 释放忙碌计数。
2. **从未观察到空闲 → 不做梦**（进程刚起时状态未知，不贸然跑）。
3. **debounce**：空闲不足 `idleDebounceMs` 时不动。
4. **冷却**：距上次不足 `minIntervalMs` 时不动。
5. **小时上限**：最近一小时已达 `maxRunsPerHour` 时不动。
6. **不重入**：上一次没跑完就跳过本轮（不排队、不堆积）。

每次决策写 `<memoryRoot>/.scheduler.log.jsonl`（保留最近 500 行），
「昨晚为什么没自动做梦」可追溯。

### 诊断工具

- `_dsh_external_memory_dreamer_scheduler_status` — 状态 / 上次运行 / 跳过原因 / 最近日志
- `_dsh_external_memory_dreamer_scheduler_tick` — 手动跑一次决策（仍遵守全部阈值）

### 生命周期

所有 timer 与监听都挂在 `ctx.effect` 内，fiber 卸载时自动清理；
`setInterval` 调用 `unref()`，不阻止进程退出。

## 配置字段全部生效

所有 `Config` 字段都有实际读取点（无「声明了但没用」的字段）：

| 包 | 已接线字段 |
|---|---|
| `dsh-context-budget` | enabled / injectBudgetLine / reminderRemainingPct / maxSearchHits / notesDir / realmRollover / softReminderPct / handoffReminderPct / steeringMode |
| `dsh-memory-index` | enabled / memoryDir / fts5Trigram（关闭则走 LIKE）/ l4MaxLines / l4MaxBytes / enableReadTimeStaleCheck / maxNoteFiles / maxNoteBytes |
| `dsh-memory-dreamer` | enabled / memoryDir / mode（写意图）/ copyOnWrite / oneWriterPerPage / maxWikiToCorpusRatio / redactSecrets / retainSnapshots |

## 探针跨平台

```bash
node tests/audit-probes.test.mjs
```

- 装了 `@deepseek-ai/*` 的宿主：119 项全跑（P1–P18）
- 未装的宿主（如纯 Windows 开发机）：纯逻辑探针照跑，依赖运行时的探针标记
  `SKIP` 并给出诊断，**不会崩溃**，也不会把 SKIP 算成 PASS
- `tests/probe-report.json` 记录 `platform` 与 `hostHasDshDeps`，证据可追溯

## 崩溃恢复

交换前会在 `memory/.swap-journal.json` 写意图；启动 `dream()` 时会扫描
`.trash-*` / `.next-*` / `.staging/*` 并还原缺失的 live 成员。手工恢复也可直接调用
`recoverAfterCrash(memoryRoot)`。

## 并发安全

- **run 级独占租约**：`memory/.dream.lock`（O_EXCL）。同一时刻只允许一个 `dream()`
  持有并交换；拿不到立即返回并在报告里说明，不排队不阻塞。
- **页面级锁**：`memory/.staging/.locks/<page>.lock`（O_EXCL + pid 存活检测）。
  保证并行 worker 不并发写同一 wiki 页。
