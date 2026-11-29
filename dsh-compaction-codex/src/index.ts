/**
 * @dsh-external/dsh-compaction-codex — 三层自适应编码换窗引擎。
 *
 * 官方 dsh-compaction-basic 压缩时调用 LLM 生成对话摘要（summarizeWithLlm）。
 * 本包继承 BasicCompactionEngine，只覆写官方承诺的唯一子类钩子 summarize()。
 *
 * 三层路由（见 ./tier.ts）：
 *   Tier 1 暖缓存 Agent 自交接 —— 零额外冷调用（provider: template-agent-handoff）
 *   Tier 2 受控 LLM 摘要 + 指针壳 —— 单次有界调用（provider: hybrid-llm-pointer）
 *   Tier 3 纯确定性指针 —— 任何失败/超时/收缩违例的熔断兜底（provider: template-fallback）
 *
 * 不变式（继承官方，本包不触碰）：
 *   shadow 事务、replay 定价、工具配对平衡、并发锁、阈值触发（0.8×窗口）、
 *   context-overflow 恢复、/compact（compactNow）、summarizeCompaction 收缩校验。
 *
 * SummaryResult 走官方契约的模板分支（llmStreamCall 缺省）：Tier 1/3 零 ctx.llm 调用。
 */
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import type { SummarizationInput, SummaryResult } from './contract.js'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { createCheckpoint, validateCheckpoint } from './continuity/index.js'
import type { CheckpointSnapshot } from './continuity/types.js'
import { DEFAULT_STRATEGY_CONFIG, resolveStrategyConfig, stripStrategyKeys, type RolloverStrategyConfig } from './config.js'
import {
  allocateSections,
  assembleFrame,
  buildFallbackSection,
  buildPointerSection,
  buildUnDreamedSection,
  buildWorkspaceSection,
  collectArchiveStats,
  type FrameSections,
} from './frame.js'
import { markHandoffConsumed, type CodingHandoffInput, type HandoffRecord } from './handoff.js'
import { resolveTier, summarizeBounded } from './tier.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export type { RolloverStrategyConfig } from './config.js'
export type { CodingHandoffInput, HandoffRecord } from './handoff.js'
export type { FrameSections, AllocateResult } from './frame.js'
export { DEFAULT_STRATEGY_CONFIG }
export { resolveTier, allocateSections, assembleFrame }

const NOTES_DIR = path.join(os.homedir(), '.dsh', 'context-budget', 'notes')

const safe = (s: string): string => String(s).replace(/[^A-Za-z0-9_.-]/g, '_')

/** 从一条消息提取纯文本（content 可能是字符串或 ContentBlock 数组）。 */
/**
 * 从一条消息里提取可计费/可渲染的文本。
 *
 * 审计十一轮 P1（R11-3）：旧实现只读 `block.text`，而 dsh 的工具结果形状是
 *   { role:'user', content:[{ type:'tool-result', content:[{ type:'text', text }] }] }
 * —— 嵌套一层 `content`。于是**工具输出（agent 会话的主要体积）全被计为
 * 0 字符**，`collectArchiveStats` 得到 totalChars=25 而真实归档有 200KB：
 *   · 小归档时 `allocateSections` 判 `empty` → summarize 直接抛错，压缩彻底失败
 *   · 大归档时帧预算按错误的体积分配，Tier1/Tier3 的内容被裁到近乎空
 *
 * 现在递归下钻：`text` / `content` / `thinking` 三种字段都收，深度上限 4
 * （防病态嵌套），结果按出现顺序拼接。
 */
export function messageText(msg: unknown): string {
  const out: string[] = []
  /**
   * 深度上限（审计十二轮 P2）。
   *
   * 旧值 4 对真实嵌套不够：`tool-result → content[] → tool-result →
   * content[] → text` 在到达 text 前就把额度耗尽（每层 visit 一次、
   * 数组再消耗一次）。改为 8，仍足以防御病态自引用结构。
   */
  const MAX_DEPTH = 8

  const visit = (node: unknown, depth: number): void => {
    if (depth > MAX_DEPTH || node === null || node === undefined) return
    if (typeof node === 'string') {
      out.push(node)
      return
    }
    if (typeof node === 'number' || typeof node === 'boolean') return
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1)
      return
    }
    if (typeof node !== 'object') return
    const b = node as Record<string, unknown>
    // 直接文本字段
    if (typeof b.text === 'string') out.push(b.text)
    // 工具结果 / 多段内容 / 思考块：继续下钻
    if (b.content !== undefined) visit(b.content, depth + 1)
    if (typeof b.thinking === 'string') out.push(b.thinking)
    /**
     * 工具调用参数（审计十二轮 P2）。
     *
     * `write_file` / `edit_file` 这类工具把**整份文件内容**放在
     * `arguments` 里——实测一个 40KB 的写文件会话，归档体积 40227 字节
     * 而 totalChars 只有 17（100% 未计数）。它与 R11-3 是完全相同的
     * 失效模式，只是换了个字段名。
     */
    if (b.arguments !== undefined) {
      if (typeof b.arguments === 'string') {
        out.push(b.arguments)
      } else if (b.arguments && typeof b.arguments === 'object') {
        // 对象形态：把值按字符串计入（键名不计，避免虚增）
        try {
          visit(Object.values(b.arguments as Record<string, unknown>), depth + 1)
        } catch {
          /* noop */
        }
      }
    }
  }

  try {
    const m = msg as { content?: unknown }
    const c = m && m.content
    if (typeof c === 'string') return c
    visit(c, 0)
    // 顶层消息也可能直接带 arguments（罕见，但覆盖一下）
    const top = msg as Record<string, unknown>
    if (top && top.arguments !== undefined && !out.length) visit(top.arguments, 0)
  } catch {
    /* noop */
  }
  return out.filter(Boolean).join('\n')
}

/** 渲染 CodingHandoffInput 为确定性文本段（字段边界显式，不伪造内容）。 */
export function renderHandoff(payload: Partial<CodingHandoffInput>): string {
  const blocks: string[] = []
  if (payload.handoffSummary) blocks.push('【当前状态】\n' + payload.handoffSummary)
  if (payload.verifiedFindings?.length) {
    blocks.push('【已验证结论】\n' + payload.verifiedFindings.map((v) => '- ' + v).join('\n'))
  }
  if (payload.rejectedApproaches?.length) {
    blocks.push('【已否决路径（勿重复尝试）】\n' + payload.rejectedApproaches.map((v) => '- ' + v).join('\n'))
  }
  if (payload.openHypotheses?.length) {
    blocks.push('【未确认假设（不得当作事实）】\n' + payload.openHypotheses.map((v) => '- ' + v).join('\n'))
  }
  if (payload.keyRefs?.length) blocks.push('【关键引用】\n' + payload.keyRefs.map((v) => '- ' + v).join('\n'))
  if (payload.nextAction) blocks.push('【下一步原子动作】\n' + payload.nextAction)
  return blocks.join('\n\n')
}

export interface CodexCompactionEngineOptions extends Partial<RolloverStrategyConfig> {
  /** 官方基础配置原样透传（thresholdRatio 等）。 */
  [key: string]: unknown
}

export class CodexCompactionEngine extends BasicCompactionEngine {
  /** 已解析的换窗策略配置。 */
  readonly strategy: RolloverStrategyConfig
  private checkpointEnabled = false
  private checkpointDir = NOTES_DIR

  constructor(ctx: any, config: CodexCompactionEngineOptions = {}) {
    /**
     * 审计十一轮 P0（R11-4）：必须先把本包自有键剥掉再交给上游。
     *
     * 上游 `BasicCompactionEngine` 的 `resolveConfig` 用 `validateKeys`
     * 白名单校验，遇到未知键直接抛错。而本包的 13 个策略键
     * （`mode` / `maxTemplateChars` / `enableWorkspaceSnapshot` …）上游
     * 全不认识——照 DEPLOY.md 配置部署时，构造阶段就会
     * `throw BasicCompactionConfig: unknown key "mode"`。
     *
     * 后果不只是「装不上」：`mode: 'strict-zero-llm'` 是回滚开关，
     * 它自己在 SWITCH 之前就炸，等于回滚约束完全失效。
     */
    super(ctx, stripStrategyKeys(config as Record<string, unknown>) as any)
    this.strategy = resolveStrategyConfig(config)
  }

  /** 显式启用/定位续接检查点落盘（默认关闭；生产接线由 preset 决定）。 */
  setCheckpointOptions(options: { enabled?: boolean; dir?: string } = {}): this {
    if (typeof options?.enabled === 'boolean') this.checkpointEnabled = options.enabled
    if (typeof options?.dir === 'string' && options.dir) this.checkpointDir = options.dir
    return this
  }

  /**
   * 三层路由的摘要钩子——官方承诺的唯一子类定制点。
   *
   * 无论走哪层，返回的 summary 都严格小于被 shadow 内容：
   * 由 allocateSections 的硬收缩校验保证。
   */
  protected async summarize(
    input: SummarizationInput,
    agent: Agent,
    signal?: AbortSignal,
  ): Promise<SummaryResult> {
    const messages = (input?.messages || []) as readonly unknown[]
    const stats = collectArchiveStats(messages, messageText)
    const sessionId = String((agent as any)?.session?.id || '')

    const decision = resolveTier({
      config: this.strategy,
      archivedChars: stats.totalChars,
      sessionId,
      notesDir: NOTES_DIR,
      signalAborted: Boolean(signal?.aborted),
    })

    const fresh = decision.handoff
    let providerTag: string = decision.providerTag
    let cognitionBody = ''

    // —— S3 认知交接：按层取内容 ——
    if (decision.tier === 1 && fresh) {
      cognitionBody = renderHandoff(fresh.payload || {})
    } else if (decision.tier === 2) {
      try {
        cognitionBody = await summarizeBounded({
          ctx: this.ctx as any,
          config: this.strategy,
          input,
          agent,
          signal,
        })
        if (!cognitionBody) throw new Error('empty summary')
      } catch {
        // 任何失败（超时/限流/空结果）都静默熔断到 Tier 3
        cognitionBody = ''
        providerTag = 'template-fallback'
      }
    }
    if (!cognitionBody) {
      cognitionBody = buildFallbackSection({
        messages,
        pieceText: messageText,
        sessionId,
        notesDir: NOTES_DIR,
        safe,
      })
      if (decision.tier !== 3) providerTag = 'template-fallback'
    }

    // —— 组装五段 ——
    const sections: FrameSections = {
      pointer: buildPointerSection({
        archivedCount: stats.count,
        archivedChars: stats.totalChars,
        windowEpoch: fresh?.windowEpoch ?? 0,
        tier: decision.tier,
      }),
      workspace: this.strategy.enableWorkspaceSnapshot
        ? buildWorkspaceSection({ cwd: resolveSessionCwd() })
        : '',
      cognitive: cognitionBody,
      unDreamed: buildUnDreamedSection({ sessionId, notesDir: NOTES_DIR, safe }),
      tail: buildTailAnchor(messages, stats.totalChars),
    }

    // —— 优先级预算分配 + 硬收缩校验（头部与分隔符已计入）——
    const headerMeta = {
      providerTag,
      archivedCount: stats.count,
      archivedChars: stats.totalChars,
      windowEpoch: fresh?.windowEpoch ?? 0,
    }
    const allocated = allocateSections({
      sections,
      archivedChars: stats.totalChars,
      config: this.strategy,
      headerMeta,
    })

    // 归档区小到连最小帧都放不下 → 必须失败，绝不输出比原文更长的摘要。
    // 官方 summarizeCompaction 的收缩校验会拒绝这种帧；提前抛错让它带着
    // 明确原因进日志，而不是静默产出一个「压缩后更大」的摘要。
    if (allocated.empty) {
      this.recordTelemetry(sessionId, 'template-fallback', stats, 3, true)
      throw new Error(
        `compaction frame cannot fit within shrink budget: archivedChars=${stats.totalChars}, ` +
          `effectiveLimit=${allocated.effectiveLimit}, header=${headerMeta.providerTag} ` +
          `(archive too small for any safe summary frame)`,
      )
    }

    const windowEpoch = fresh?.windowEpoch ?? 0
    const summaryText = assembleFrame(allocated, headerMeta)

    // 二次硬断言：真实帧长度必须严格小于归档内容。这条断言把「实现与探针
    // 都漏算头部」的整类缺陷变成不可能——只要不满足就抛错，不会静默发出。
    if (summaryText.length >= stats.totalChars) {
      this.recordTelemetry(sessionId, 'template-fallback', stats, 3, true)
      throw new Error(
        `shrink check violated at emit time: frame ${summaryText.length} >= archive ${stats.totalChars}`,
      )
    }

    // —— 交接消费（epoch 单次锁）与检查点 ——
    if (decision.tier === 1 && fresh) {
      try {
        markHandoffConsumed(sessionId, NOTES_DIR, fresh.id, stats.count)
      } catch {
        /* 消费失败不影响换窗本身 */
      }
    }
    try {
      this.persistCheckpoint(sessionId, messages.length, windowEpoch + (fresh ? 1 : 0))
    } catch {
      /* 检查点落盘失败不影响换窗本身 */
    }
    // 遥测记**实际生效**的 tier（此前记的是路由决策的 tier，
    // 导致 Tier 2 失败被记为 tier=2，与真实结果不符）
    const effectiveTier = providerTag === 'hybrid-llm-pointer' ? 2 : providerTag === 'template-agent-handoff' ? 1 : 3
    this.recordTelemetry(sessionId, providerTag, stats, effectiveTier, false)

    return {
      summary: [{ type: 'text', text: summaryText }] as ContentBlock[],
      provider: providerTag,
      model: 'codex-rollover',
    } as SummaryResult
  }

  /** 续接检查点：每次换窗落一份 continuity 域检查点 JSON（默认关闭）。 */
  private persistCheckpoint(sessionId: string, archivedCount: number, windowEpoch: number): void {
    if (!this.checkpointEnabled || !sessionId) return
    let checkpoint: CheckpointSnapshot
    try {
      // taskId 用「会话 + 窗口代」组合，保证每次换窗是独立任务边界
      checkpoint = createCheckpoint({ taskId: `${sessionId}#epoch${windowEpoch}`, sessionId })
    } catch {
      return
    }
    const validation = validateCheckpoint(checkpoint)
    if (!validation.ok) return
    try {
      fs.mkdirSync(this.checkpointDir, { recursive: true })
      const file = path.join(this.checkpointDir, safe(sessionId) + '.continuity.json')
      fs.writeFileSync(
        file,
        JSON.stringify({ windowEpoch, archivedCount, createdAt: new Date().toISOString(), checkpoint }),
        'utf8',
      )
    } catch {
      /* noop */
    }
  }

  /** 三层 provider 遥测：单行记录，与转录重扫兼容。 */
  private recordTelemetry(
    sessionId: string,
    provider: string,
    stats: { count: number; totalChars: number },
    effectiveTier: number,
    failed: boolean,
  ): void {
    if (!sessionId) return
    try {
      const entry = JSON.stringify({
        ts: Date.now(),
        source: 'auto',
        tag: 'compaction-tier',
        provider,
        tier: effectiveTier,
        failed,
        archivedCount: stats.count,
        archivedChars: stats.totalChars,
      })
      fs.mkdirSync(NOTES_DIR, { recursive: true })
      fs.appendFileSync(path.join(NOTES_DIR, safe(sessionId) + '.jsonl'), entry + '\n', 'utf8')
    } catch {
      /* 遥测失败不阻塞 */
    }
  }
}

/** 会话 cwd（官方 Session 可选携带；缺省用 process.cwd()）。 */
function resolveSessionCwd(): string {
  try {
    return process.cwd()
  } catch {
    return ''
  }
}

/** S5：自适应尾部锚点——保留归档区最后几条消息，预算由 allocator 再裁。 */
function buildTailAnchor(messages: readonly unknown[], archivedChars: number): string {
  const tail: { role: string; text: string }[] = []
  for (let i = messages.length - 1; i >= 0 && tail.length < 4; i--) {
    const t = messageText(messages[i])
    if (t) tail.unshift({ role: String((messages[i] as any)?.role || 'unknown'), text: t })
  }
  if (!tail.length) return ''
  const budget = Math.min(2000, Math.max(800, Math.floor(archivedChars / 4)))
  const perMessage = Math.max(200, Math.floor(budget / tail.length))
  const labels = { user: '用户', assistant: '助手', system: '系统', tool: '工具' } as Record<string, string>
  const parts = tail.map((m) => {
    const label = labels[m.role] || m.role
    const text = m.text.trim()
    return (
      '[' + label + ']\n' +
      (text.length > perMessage
        ? text.slice(0, perMessage) + '\n…[已截断，全文可用 history_search 找回]'
        : text)
    )
  })
  return parts.join('\n---\n')
}

export default CodexCompactionEngine
