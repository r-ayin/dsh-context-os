/**
 * 空闲自动做梦调度器。
 *
 * 设计约束（为什么不能简单 setInterval）：
 *   1. **绝不在会话活跃时做梦**——`dream()` 会整树替换 memory/，若与正在运行的
 *      会话交错，模型可能读到刚被换掉的索引、或让换窗读到半新半旧的笔记。
 *   2. **必须在宿主清理 fiber 时能停掉**——所有定时器/监听都挂 `ctx.effect`，
 *      卸载时自动取消（曾在别处因常驻 timer 未清理导致 fiber 泄漏）。
 *   3. **不排队、不堆积**——一次只跑一个做梦；上一次没跑完就跳过本轮。
 *   4. **忙碌判据按 agent id 记账，不是计数器**。
 *
 * 关于第 4 点的惨痛教训（审计四轮 P0 实测）：
 *   早期实现用 busyCount 计数，且 `agent/disposed` / `session/disposed` 无条件
 *   -1。于是「子代理结束」或「无关会话关闭」会把主 agent 的忙碌名额一起释放，
 *   调度器随即在**主 agent 正在生成时**完成了一次整树交换——把半新半旧的
 *   index/wiki 递给了正在组请求的模型。
 *
 *   现在改成 Set<agentId>：
 *     · agent/status running → add(id)
 *     · agent/status idle    → delete(id)
 *     · agent/disposed       → delete(该 id)，且**只**删这一个
 *     · session/disposed     → 只删属于该会话的 id
 *   空闲 = Set 为空。未知 id 的 dispose 事件被忽略（不会误放行）。
 */
import fs from 'node:fs'
import path from 'node:path'

export interface IdleSchedulerConfig {
  enabled: boolean
  /** 最后一个 agent 空闲后等待多久才做梦（毫秒）。 */
  idleDebounceMs: number
  /** 两次做梦之间的最小间隔（毫秒）。 */
  minIntervalMs: number
  /** 每小时最多成功跑几次。 */
  maxRunsPerHour: number
  /** 轮询 agent 空闲状态的间隔（毫秒）。 */
  pollIntervalMs: number
  /** 忙碌条目 TTL：超过此时长未更新视为僵尸并驱逐（毫秒，默认 30 分钟）。 */
  busyTtlMs?: number
}

export const DEFAULT_IDLE_SCHEDULER: IdleSchedulerConfig = {
  enabled: true,
  idleDebounceMs: 90_000,
  minIntervalMs: 10 * 60_000,
  maxRunsPerHour: 6,
  pollIntervalMs: 30_000,
  busyTtlMs: 30 * 60_000,
}

/** 调度器的可观察状态（供探针/巡检断言）。 */
export interface SchedulerState {
  idle: boolean
  /** 当前被记为忙碌的 agent id（诊断用）。 */
  busyAgents: string[]
  lastRunAt: number
  lastSkipReason: string
  runsLastHour: number
  totalRuns: number
  running: boolean
  /** 被 TTL 驱逐的 agent（可能是误杀，需运维确认）。 */
  evictedAgents: { id: string; lastSeenAt: number; evictedAt: number }[]
}

/** 一次 tick 的结果分类，用于区分「真跑了」「没跑」「被挡住」。 */
export type TickOutcome = 'ran-ok' | 'ran-failed' | 'blocked' | 'noop'

/**
 * 空闲调度核心（与 cordis 解耦，便于单测）。
 */
export class IdleDreamScheduler {
  private readonly config: IdleSchedulerConfig
  private readonly runDream: () => Promise<{ ok: boolean; detail?: string; outcome?: TickOutcome }>
  private readonly now: () => number
  /** agent id → 该 agent 是否在忙。**这是唯一的忙碌真相源。** */
  /** agent id → 最近一次活跃时间戳（用于 TTL 驱逐）。 */
  private busyAgents = new Map<string, number>()
  private idleSince = 0
  private runTimestamps: number[] = []
  private lastRunAt = 0
  private lastSkipReason = ''
  private running = false
  private totalRuns = 0
  private disposed = false
  /** TTL 驱逐记录（诊断用）。 */
  private evicted: { id: string; lastSeenAt: number; evictedAt: number }[] = []
  /** 驱逐回调（宿主注入日志/告警）。 */
  public onEvict?: (e: { id: string; lastSeenAt: number; evictedAt: number }) => void

  constructor(opts: {
    config: IdleSchedulerConfig
    runDream: () => Promise<{ ok: boolean; detail?: string; outcome?: TickOutcome }>
    now?: () => number
  }) {
    this.config = opts.config
    this.runDream = opts.runDream
    this.now = opts.now ?? (() => Date.now())
  }

  /**
   * 某个 agent 转为忙碌。**幂等**：同一 id 重复 running 不会累积。
   * （审计四轮：旧实现每次 running 都 +1，一次 idle 只 -1 → 永久假忙。）
   */
  markBusy(agentId: string): void {
    const id = String(agentId || '__unknown__')
    this.busyAgents.set(id, this.now())
    this.idleSince = 0
  }

  /** 某个 agent 转为空闲。只删这一个 id。 */
  markIdle(agentId: string): void {
    const id = String(agentId || '__unknown__')
    this.busyAgents.delete(id)
    if (this.busyAgents.size === 0 && this.idleSince === 0) {
      this.idleSince = this.now()
    }
  }

  /**
   * agent 被销毁：只删该 id。
   *
   * 审计四轮 P0：旧实现无条件 markIdle()，导致 subagent 销毁会释放
   * 主 agent 的忙碌名额 → 主 agent 运行中照样触发交换。
   */
  markAgentGone(agentId: string): void {
    const id = String(agentId || '')
    if (!id) return
    this.markIdle(id)
  }

  /**
   * 会话被销毁：只删属于该会话的 agent id。
   *
   * 我们无法从 sessionId 反推 agentId，所以这里接受一个可选 id 列表；
   * 调用方（apply 里）会维护 sessionId→agentIds 的映射。
   * 不传列表时**什么都不删**——宁可短暂假忙（不触发），也不误放行。
   */
  markSessionGone(agentIds: string[]): void {
    for (const id of agentIds) this.markIdle(id)
  }

  /** 强制重置为空闲（会话重新激活的反向操作，谨慎使用）。 */
  markActive(agentId: string): void {
    this.markBusy(agentId)
  }

  /**
   * 是否空闲。
   *
   * 审计七轮自查：TTL 驱逐此前只在 decide() 里做，而生产代码用
   * isIdle() 做「swap 前二次确认」（isHostBusy: () => !scheduler.isIdle()）。
   * 于是 TTL 到期后 decide() 认为空闲、isIdle() 却仍返回忙碌 →
   * 换窗被一个早已崩溃的 agent 永久拦住。
   *
   * 这里让 isIdle() 也先驱逐僵尸，保证两个入口的判定一致。
   */
  isIdle(): boolean {
    this.evictStaleBusy()
    return this.busyAgents.size === 0
  }

  state(): SchedulerState {
    const cutoff = this.now() - 3600_000
    this.runTimestamps = this.runTimestamps.filter((t) => t > cutoff)
    return {
      idle: this.isIdle(),
      busyAgents: [...this.busyAgents.keys()],
      lastRunAt: this.lastRunAt,
      lastSkipReason: this.lastSkipReason,
      runsLastHour: this.runTimestamps.length,
      totalRuns: this.totalRuns,
      running: this.running,
      evictedAgents: [...this.evicted],
    }
  }

  /**
   * 驱逐超时未更新的忙碌条目（僵尸 agent）。
   *
   * 审计七轮 P1：单窗口 TTL 无法区分「崩溃」与「长跑但静默」——
   * 实测 markBusy 后 61s 无事件，一个**仍在工作**的 agent 就被判空闲，
   * 于是 isHostBusy=false 允许了交换（正是该检查要防的事）。
   *
   * 修正：需要**连续两个 TTL 窗口**都没有任何事件才驱逐，
   * 并在驱逐时记一条显眼的警告日志（运维可据此判断是否误杀）。
   * 明确被 agent/disposed 的则立即释放（那才是确定死亡）。
   */
  private evictStaleBusy(): void {
    const ttl = this.config.busyTtlMs ?? 30 * 60_000
    if (ttl <= 0) return
    const now = this.now()
    const hardCutoff = now - ttl * 2
    for (const [id, ts] of [...this.busyAgents.entries()]) {
      if (ts < hardCutoff) {
        this.busyAgents.delete(id)
        this.evicted.push({ id, lastSeenAt: ts, evictedAt: now })
        // 审计八轮 P1：驱逐此前完全不可观测。记一条日志供运维判断是否误杀。
        try {
          this.onEvict?.({ id, lastSeenAt: ts, evictedAt: now })
        } catch {
          /* 日志失败不影响调度 */
        }
        // 审计八轮 P1：驱逐后 idleSince 曾保持 0（never-observed-idle），
        // 导致崩溃 agent 之后自动做梦永久停摆。这里视为「刚观察到空闲」。
        if (this.busyAgents.size === 0) this.idleSince = now
      }
    }
  }

  /** 被 TTL 驱逐的 agent 记录（运维诊断用：可能是误杀长跑 agent）。 */
  evictedAgents(): { id: string; lastSeenAt: number; evictedAt: number }[] {
    return [...this.evicted]
  }

  /** 决策：现在该不该做梦？（纯决策，便于假时钟验证） */
  decide(): { run: boolean; reason: string } {
    if (this.disposed) return { run: false, reason: 'disposed' }
    // 审计六轮 P1：busyAgents 曾无 TTL —— 崩溃/未发 idle 的 agent 会永久
    // 钉住 host，自动做梦彻底停摆且无任何可见报错。
    // 超过 busyTtlMs 未更新的条目视为僵尸并驱逐。
    this.evictStaleBusy()
    if (!this.config.enabled) return { run: false, reason: 'disabled' }
    if (this.running) return { run: false, reason: 'already-running' }
    if (this.busyAgents.size > 0) {
      return { run: false, reason: `busy(${this.busyAgents.size}: ${[...this.busyAgents.keys()].slice(0, 3).join(',')})` }
    }
    if (this.idleSince === 0) return { run: false, reason: 'never-observed-idle' }

    const idleFor = this.now() - this.idleSince
    if (idleFor < this.config.idleDebounceMs) {
      return { run: false, reason: `debounce(${idleFor}/${this.config.idleDebounceMs}ms)` }
    }

    const sinceLast = this.now() - this.lastRunAt
    if (this.lastRunAt > 0 && sinceLast < this.config.minIntervalMs) {
      return { run: false, reason: `cooldown(${sinceLast}/${this.config.minIntervalMs}ms)` }
    }

    const cutoff = this.now() - 3600_000
    const recent = this.runTimestamps.filter((t) => t > cutoff).length
    if (recent >= this.config.maxRunsPerHour) {
      return { run: false, reason: `hourly-cap(${recent}/${this.config.maxRunsPerHour})` }
    }

    return { run: true, reason: 'ok' }
  }

  /**
   * 尝试触发一次做梦。
   *
   * 审计四轮 P1：**只有真正成功的做梦才计入配额**。
   * 旧实现无论成功/被租约挡住/无候选都 push runTimestamps，于是
   * 「手动 dream 占着租约」或「没有候选」会让调度器白耗掉一小时配额。
   */
  async tick(): Promise<{ ran: boolean; reason: string; detail?: string; outcome: TickOutcome }> {
    const decision = this.decide()
    if (!decision.run) {
      this.lastSkipReason = decision.reason
      return { ran: false, reason: decision.reason, outcome: 'blocked' }
    }

    this.running = true
    try {
      const result = await this.runDream()
      const outcome: TickOutcome = result.outcome ?? (result.ok ? 'ran-ok' : 'ran-failed')

      // 只有 ran-ok 计入配额与冷却；其它情况只记录原因，不动配额
      if (outcome === 'ran-ok') {
        this.lastRunAt = this.now()
        this.runTimestamps.push(this.lastRunAt)
        this.totalRuns += 1
        this.lastSkipReason = ''
        // 跑完后重新开始 debounce 计时
        this.idleSince = this.now()
      } else if (outcome === 'noop') {
        // 没有候选：不算失败，但也要给一个短冷却，避免每 tick 空转
        this.lastSkipReason = `noop: ${result.detail ?? ''}`
        this.idleSince = this.now()
      } else if (outcome === 'blocked') {
        // 被租约挡住：不动配额、不动 debounce（稍后还能重试）
        this.lastSkipReason = `blocked: ${result.detail ?? ''}`
      } else {
        // 真失败：记录，给冷却避免死循环重试，但不占小时配额
        this.lastRunAt = this.now()
        this.lastSkipReason = `failed: ${result.detail ?? ''}`
        this.idleSince = this.now()
      }
      return { ran: true, reason: 'ok', detail: result.detail, outcome }
    } catch (e: any) {
      this.lastRunAt = this.now()
      this.lastSkipReason = `threw: ${e?.message ?? e}`
      this.idleSince = this.now()
      return { ran: true, reason: 'threw', detail: this.lastSkipReason, outcome: 'ran-failed' }
    } finally {
      this.running = false
    }
  }

  dispose(): void {
    this.disposed = true
  }
}

export interface SchedulerLog {
  ts: number
  event: 'tick-run' | 'tick-skip' | 'busy' | 'idle' | 'gone' | 'disposed'
  detail: string
}

/**
 * 调度日志：`<memoryRoot>/.scheduler.log.jsonl`，只保留最近 500 行。
 *
 * 审计四轮风险：这是 read-modify-write，多进程共享同一 memoryDir 会互相
 * 覆盖。考虑到它只是诊断日志（不影响正确性），这里用 append 模式写入、
 * 由读侧做尾部截断，避免 RMW 竞争。
 */
export function appendSchedulerLog(memoryRoot: string, entry: SchedulerLog): void {
  const file = path.join(memoryRoot, '.scheduler.log.jsonl')
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, JSON.stringify(entry) + String.fromCharCode(10), 'utf8')
  } catch {
    /* 日志失败不阻断调度 */
  }
}

/** 读调度日志（尾部最多 500 行）。 */
export function readSchedulerLog(memoryRoot: string): SchedulerLog[] {
  const file = path.join(memoryRoot, '.scheduler.log.jsonl')
  try {
    const lines = fs
      .readFileSync(file, 'utf8')
      .split(String.fromCharCode(10))
      .filter(Boolean)
    const tail = lines.slice(-500)
    return tail.map((l) => {
      try {
        return JSON.parse(l) as SchedulerLog
      } catch {
        return null
      }
    }).filter((x): x is SchedulerLog => x !== null)
  } catch {
    return []
  }
}

/** 压缩日志文件（超过 maxLines 时重写，由调用方在不活跃时决定是否执行）。 */
export function compactSchedulerLog(memoryRoot: string, maxLines = 500): void {
  const file = path.join(memoryRoot, '.scheduler.log.jsonl')
  try {
    const lines = fs.readFileSync(file, 'utf8').split(String.fromCharCode(10)).filter(Boolean)
    if (lines.length <= maxLines) return
    fs.writeFileSync(file, lines.slice(-maxLines).join(String.fromCharCode(10)) + String.fromCharCode(10), 'utf8')
  } catch {
    /* noop */
  }
}
