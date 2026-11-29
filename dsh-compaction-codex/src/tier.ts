/**
 * 三层路由判定 + Tier 2 的有界 LLM 摘要调用。
 *
 * 路由规则（决定性，无随机性）：
 *   Tier 1  存在未消费的 fresh-handoff，且属于当前 windowEpoch
 *           → 用活跃 agent 自己写的交接，零额外冷调用（复用 ~100% KV 前缀缓存）
 *   Tier 2  mode=adaptive 且无有效 Tier 1 且 archivedChars >= fallbackMinArchiveChars
 *           → 单次有界 LLM 摘要（maxTokens + timeout 双限），包在确定性壳里
 *   Tier 3  其余全部情况（Tier 2 失败/超时/限流，或归档过小，或 strict-zero-llm）
 *           → 纯确定性模板，零 LLM，保证换窗永不失败
 *
 * 判定的纯函数部分与 I/O 分离：resolveTier 只读 notes 目录，便于探针注入。
 */
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SummarizationInput, SummaryResult } from './contract.js'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { RolloverStrategyConfig } from './config.js'
import { readFreshHandoff, type HandoffRecord } from './handoff.js'

export interface TierDecision {
  tier: 1 | 2 | 3
  /** 转录中记录的 provider 标签，供三层命中率重扫。 */
  providerTag: 'template-agent-handoff' | 'hybrid-llm-pointer' | 'template-fallback'
  /** Tier 1 命中的交接（其它层为 null）。 */
  handoff: HandoffRecord | null
  /** 判定理由（写遥测/探针报告用）。 */
  reason: string
}

export interface ResolveTierInput {
  config: RolloverStrategyConfig
  archivedChars: number
  sessionId: string
  notesDir: string
  signalAborted?: boolean
}

/**
 * 纯路由判定。不发起任何 LLM 调用，只读 notes 目录。
 */
export function resolveTier(input: ResolveTierInput): TierDecision {
  const { config, archivedChars, sessionId, notesDir } = input

  // 取消信号已置位 → 直接 Tier 3（不发起任何可能被中止的 LLM 调用）
  if (input.signalAborted) {
    return { tier: 3, providerTag: 'template-fallback', handoff: null, reason: 'signal-aborted' }
  }

  // —— Tier 1：暖缓存自交接 ——
  const fresh = readFreshHandoff(sessionId, notesDir, config)
  if (fresh && !isHandoffStale(fresh, config)) {
    return {
      tier: 1,
      providerTag: 'template-agent-handoff',
      handoff: fresh,
      reason: `fresh-handoff epoch=${fresh.windowEpoch}`,
    }
  }

  // —— strict-zero-llm：永不进 Tier 2 ——
  if (config.mode === 'strict-zero-llm') {
    return {
      tier: 3,
      providerTag: 'template-fallback',
      handoff: null,
      reason: 'strict-zero-llm mode',
    }
  }

  // —— Tier 2：归档够大才值得一次 LLM 摘要 ——
  if (archivedChars >= config.fallbackMinArchiveChars) {
    return {
      tier: 2,
      providerTag: 'hybrid-llm-pointer',
      handoff: null,
      reason: `archived ${archivedChars} >= ${config.fallbackMinArchiveChars}`,
    }
  }

  // —— Tier 3：归档过小，摘要不划算且易违收缩校验 ——
  return {
    tier: 3,
    providerTag: 'template-fallback',
    handoff: null,
    reason: `archived ${archivedChars} < ${config.fallbackMinArchiveChars}`,
  }
}

/** 交接是否已过期（同 epoch 内增量过大视为过期，避免陈旧信息误导）。 */
function isHandoffStale(record: HandoffRecord, config: RolloverStrategyConfig): boolean {
  const ageMs = Date.now() - Date.parse(record.createdAt || '')
  if (Number.isFinite(ageMs) && ageMs > config.freshHandoffMaxTurns * 60_000 * 5) {
    // 时间维度过期（保守：按每轮 ~5 分钟估）
    return true
  }
  const payloadChars = JSON.stringify(record.payload || {}).length
  return payloadChars > config.freshHandoffMaxChars
}

/**
 * Tier 2：单次有界 LLM 摘要。
 *
 * 双限：maxTokens 限制输出体量，timeoutMs 限制总时长。任一触发即抛错，
 * 由调用方静默降级到 Tier 3——这是「换窗永不阻塞」的关键。
 *
 * 复用官方 summarizeWithLlm 的暖前缀策略（replay 会话前缀 + 尾部追加指令），
 * 但把 config 换成我们自己的有界值。
 */
export async function summarizeBounded(input: {
  ctx: any
  config: RolloverStrategyConfig
  input: SummarizationInput
  agent: Agent
  signal?: AbortSignal
}): Promise<string> {
  const { ctx, config, input: summarizationInput, agent, signal } = input

  // 审计二轮 D2：官方包的入口**只导出 BasicCompactionEngine**
  // （`Object.keys(require('@deepseek-ai/dsh-compaction-basic'))` = [BasicCompactionEngine]），
  // 旧的 `summarizeWithLlm` 导入路径根本不存在 → Tier 2 永远是死代码，
  // 每一次路由到 Tier 2 都静默降级成 Tier 3。
  //
  // 这里改为直接用 `ctx.llm.stream()` 做一次有界调用：复现官方
  // summarizeWithLlm 的核心（replay 前缀 + 尾部追加压缩指令，以便复用
  // provider 暖缓存），但用我们自己的 maxTokens / timeout / signal。
  if (!ctx || !ctx.llm || typeof ctx.llm.stream !== 'function') {
    throw new Error('ctx.llm.stream unavailable — cannot perform bounded summarization')
  }

  const target = resolveTarget(agent)
  if (!target.provider || !target.model) {
    throw new Error('no provider/model available for bounded summarization')
  }

  const controller = new AbortController()
  const onAbort = (): void => controller.abort()
  signal?.addEventListener('abort', onAbort, { once: true })

  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort()
      reject(new Error(`summarize timeout after ${config.fallbackTimeoutMs}ms`))
    }, config.fallbackTimeoutMs)
  })

  // 先启动底层调用并收敛结果，再 race：超时获胜后底层若继续失败，
  // 其 rejection 已被 .catch 接管，不会变成 unhandledRejection。
  const llmCall: Promise<{ ok: true; text: string } | { ok: false; error: Error }> = (async () => {
    try {
      const messages: any[] = [
        ...((summarizationInput.messages || []) as any[]),
        {
          role: 'user',
          content: [{ type: 'text', text: BOUNDED_COMPACTION_INSTRUCTION }],
        },
      ]
      const options: any = {
        provider: target.provider,
        model: target.model,
        messages,
        sessionId: agent?.session?.id,
        purpose: 'compaction',
        maxTokens: config.fallbackMaxTokens,
        signal: controller.signal,
      }
      // 前缀对齐（审计三轮 P1）：官方 summarizeWithLlm 会回放 system 头 + tools，
      // 否则「暖缓存复用」的承诺是空的——摘要请求成了一次全冷调用。
      // 注意：不再设置 toolHistory（GenerateOptions 上并无该字段）。
      const system = (summarizationInput as any).system
      if (typeof system === 'string' && system) {
        options.system = system
      } else if (system) {
        options.system = system
      }
      if (summarizationInput.tools && summarizationInput.tools.length) {
        options.tools = [...summarizationInput.tools]
      }

      const parts: string[] = []
      let finishError: Error | null = null
      for await (const chunk of ctx.llm.stream(options)) {
        const c: any = chunk
        // 审计三轮 P1：只收真正的文本增量。
        // 旧实现把任意 chunk.text 都塞进去，于是 reasoning-delta（模型内部
        // 思考）会被当成摘要写进下一个窗口。
        const kind = String(c?.type ?? '')
        if (kind === 'text-delta' && typeof c.text === 'string') {
          parts.push(c.text)
        } else if (kind === 'block-end' || kind === 'block-start') {
          const t = c?.block?.text ?? c?.content?.text
          if (typeof t === 'string') parts.push(t)
        } else if (kind === 'delta' && typeof c.delta === 'string' && !/reason/i.test(String(c.channel ?? ''))) {
          parts.push(c.delta)
        } else if (kind === 'content-block-delta' && typeof c?.delta?.text === 'string') {
          parts.push(c.delta.text)
        }
        // 终态错误 / 中止：官方 summarizeWithLlm 会抛错，我们同样不能当成功
        if (kind === 'finish') {
          const reasonKind = String(c?.reason?.kind ?? c?.finishReason?.kind ?? '')
          if (reasonKind === 'error' || reasonKind === 'aborted') {
            const msg = c?.reason?.message ?? c?.finishReason?.message ?? reasonKind
            finishError = new Error(`stream finished with ${reasonKind}: ${msg}`)
          }
        }
      }
      if (finishError) throw finishError
      const text = parts.join('').trim()
      if (!text) throw new Error('summarization produced no text content')
      return { ok: true as const, text }
    } catch (e: any) {
      return { ok: false as const, error: e instanceof Error ? e : new Error(String(e)) }
    }
  })()

  try {
    const settled = await Promise.race([llmCall, timeout])
    if (!settled.ok) throw settled.error
    return settled.text
  } finally {
    if (timer) clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * 最小化引导的压缩指令。
 *
 * 刻意**不写死清单**：Anthropic 实测刚性规则会削弱强模型，
 * 这里只说明目的与反模式，让模型判断显著性。
 */
const BOUNDED_COMPACTION_INSTRUCTION = [
  'Summarize this conversation so work can resume in a fresh window.',
  '',
  'Preserve what the environment cannot show directly:',
  '- approaches that were tried and ruled out, and the exact error or constraint that killed them',
  '- cross-file invariants and contracts that are easy to break unknowingly',
  '- which conclusions are verified versus still hypotheses',
  '- the exact next atomic action',
  '',
  'Do NOT restate file contents, git diffs, full stack traces, or directory listings —',
  'those are retrievable and repeating them wastes the budget.',
  'Cite file:symbol or turn references instead of pasting code.',
].join('\n')

/** 从流式 chunk 里提取文本（兼容多种 chunk 形状）。 */
function collectText(chunk: any, out: string[]): void {
  if (!chunk || typeof chunk !== 'object') return
  const c = chunk as any
  // 常见的增量形状
  if (typeof c.delta === 'string') {
    out.push(c.delta)
    return
  }
  if (c.delta && typeof c.delta.text === 'string') {
    out.push(c.delta.text)
    return
  }
  if (typeof c.text === 'string') {
    out.push(c.text)
    return
  }
  if (Array.isArray(c.content)) {
    for (const b of c.content) {
      if (b && typeof b.text === 'string') out.push(b.text)
    }
  }
}

/** 解析目标 provider/model（依次尝试已路由配置、agent options）。 */
function resolveTarget(agent: Agent): { provider: string; model: string } {
  const anyAgent = agent as any
  let headerConfig: any = null
  try {
    headerConfig = anyAgent?.session?.requestHeader?.()?.config ?? null
  } catch {
    headerConfig = null
  }
  const provider = String(
    headerConfig?.provider ?? anyAgent?.lastRoutedModel?.provider ?? anyAgent?.options?.provider ?? '',
  )
  const model = String(
    headerConfig?.model ?? anyAgent?.lastRoutedModel?.model ?? anyAgent?.options?.model ?? '',
  )
  return { provider, model }
}

/** 把 SummaryResult 的 content blocks 投影成纯文本。 */
export function projectText(result: SummaryResult): string {
  const blocks = (result?.summary || []) as ContentBlock[]
  const parts: string[] = []
  for (const b of blocks) {
    if (b && typeof (b as any).text === 'string') parts.push((b as any).text)
  }
  return parts.join('\n').trim()
}
