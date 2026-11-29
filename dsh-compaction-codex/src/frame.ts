/**
 * 摘要帧组装 + 优先级预算分配器 + 五个段的确定性构建器。
 *
 * 核心不变式（官方 summarizeCompaction 硬约束）：
 *   摘要帧 token 数 < 被 shadow 内容 token 数。
 * token 计数依赖 provider 分词器，这里用**字符数**做保守近似：
 *   effectiveLimit = min(maxTemplateChars, floor(archivedChars * 0.85))
 * 0.85 的余量覆盖「CJK 按字符算 token 比拉丁更密」的偏差。
 *
 * 分配优先级（从高到低）：
 *   S1 指针路由器（必须有，否则模型不知道去检索）
 *   S3 认知交接（砍掉它等于丢失最贵的信息）
 *   S2 工作区快照（模型可重新跑 git 得到，可弃）
 *   S4 未做梦指针（最终一致性兜底，可弃）
 *   S5 尾部锚点（最先被压到 0）
 *
 * 降级顺序：S5 → S4 → S2 → S3 尾部截断。连最小帧都放不下时返回 empty，
 * 交由上层按官方逻辑抛错并留日志（不静默吞掉）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import type { RolloverStrategyConfig } from './config.js'

export interface FrameSections {
  /** S1 指针与检索路由器（固定 ~600 字符）。 */
  pointer: string
  /** S2 确定性工作区快照（git 状态 + 近期命令退出码）。 */
  workspace: string
  /** S3 认知交接（Tier 1 交接 / Tier 2 LLM 摘要 / Tier 3 确定性检查点）。 */
  cognitive: string
  /** S4 尚未被离线 Dreaming 处理的新检查点指针。 */
  unDreamed: string
  /** S5 自适应尾部锚点。 */
  tail: string
}

export interface HeaderMeta {
  providerTag: string
  archivedCount: number
  archivedChars: number
  windowEpoch: number
}

export interface AllocateResult extends FrameSections {
  /** 最终生效的硬上限（字符）。 */
  effectiveLimit: number
  /** 是否发生任何裁剪。 */
  truncated: boolean
  /** 连 S1 都放不下时为空，表示上层应按官方逻辑失败。 */
  empty: boolean
}

/** 归档区统计。 */
export function collectArchiveStats(
  messages: readonly unknown[],
  pieceText: (m: unknown) => string,
): { count: number; totalChars: number } {
  let totalChars = 0
  for (const m of messages) totalChars += pieceText(m).length
  return { count: messages.length, totalChars }
}

function cap(text: string, max: number): string {
  if (max <= 0 || !text) return ''
  if (text.length <= max) return text
  // 后缀也算进 max：保证返回串绝不超预算（此前实现返回 max+后缀长度，
  // 导致 P2.2 在极小归档下突破收缩校验）
  const suffix = '\n…[已截断]'
  if (max <= suffix.length) return text.slice(0, max)
  return text.slice(0, max - suffix.length) + suffix
}

function capVerbatim(text: string, max: number): string {
  if (max <= 0 || !text) return ''
  if (text.length <= max) return text
  const suffix = '\n…[已截断，全文可用 history_search 找回]'
  if (max <= suffix.length) return text.slice(0, max)
  return text.slice(0, max - suffix.length) + suffix
}

/**
 * 按优先级分配预算并强制满足收缩校验。
 *
 * 关键修正（审计 P0-1）：头部与段间分隔符此前在 assembleFrame 里拼接、
 * 完全不计入预算，导致输出的实际帧可以超出 effectiveLimit（极端情况下
 * 甚至大于整个被归档内容）。现在：
 *   1. 先按最终 frame 长度计算可用额度；
 *   2. 预留 headerLen + (段数-1)*separatorLen；
 *   3. 校验用的是**真实组装后的字符串长度**，不是段长之和。
 *
 * headerMeta 必须与后续 assembleFrame 的 meta 一致，否则预留额度会算错——
 * 因此 assembleFrame 只接受这里已裁好的 allocated，不允许外部再拼头部。
 */
export function allocateSections(input: {
  sections: FrameSections
  archivedChars: number
  config: RolloverStrategyConfig
  /** 头部渲染所需元信息（必填：漏传会让预留额度算错）。 */
  headerMeta: HeaderMeta
}): AllocateResult {
  const { sections, archivedChars, config, headerMeta } = input
  const effectiveLimit = frameBudget(archivedChars, config)

  const headerLen = buildHeader(headerMeta).length

  // 段间分隔符数量 = 非空段数 - 1；先按最坏（5 段全非空）预留，
  // 实测时若某段被清空会自然减少分隔符，只会更省。
  const maxSeparators = 5 - 1
  const reservedForFrame = headerLen + maxSeparators * SECTION_SEPARATOR.length
  const sectionBudget = Math.max(0, effectiveLimit - reservedForFrame)

  let pointer = cap(sections.pointer, Math.min(config.maxPointerChars, sectionBudget))
  let workspace = cap(sections.workspace, config.maxWorkspaceChars)
  let cognitive = cap(sections.cognitive, config.maxCognitiveChars)
  let unDreamed = cap(sections.unDreamed, config.maxUnDreamedChars)
  let tail = capVerbatim(sections.tail, config.maxTailChars)

  /** 真实组装长度 = 头部 + 非空段 + 它们之间的分隔符。 */
  const assembledLen = (): number => {
    const nonEmpty = [pointer, workspace, cognitive, unDreamed, tail].filter((s) => s.length > 0)
    if (!nonEmpty.length) return headerLen
    const body = nonEmpty.reduce((n, s) => n + s.length, 0)
    return headerLen + body + nonEmpty.length * SECTION_SEPARATOR.length
  }

  let truncated = false

  // 降级 1：尾部锚点先归零
  if (assembledLen() > effectiveLimit && tail) {
    tail = ''
    truncated = true
  }
  // 降级 2：未做梦指针归零
  if (assembledLen() > effectiveLimit && unDreamed) {
    unDreamed = ''
    truncated = true
  }
  // 降级 3：工作区快照归零
  if (assembledLen() > effectiveLimit && workspace) {
    workspace = ''
    truncated = true
  }
  // 降级 4：压认知段到剩余空间
  if (assembledLen() > effectiveLimit && cognitive) {
    const others = [pointer, workspace, unDreamed, tail].filter((s) => s.length > 0)
    const otherLen = others.reduce((n, s) => n + s.length, 0)
    const seps = (others.length + 1) * SECTION_SEPARATOR.length
    const room = effectiveLimit - headerLen - otherLen - seps
    cognitive = room > 0 ? cap(cognitive, room) : ''
    truncated = true
  }
  // 降级 5：压指针段
  if (assembledLen() > effectiveLimit && pointer) {
    const others = [workspace, cognitive, unDreamed, tail].filter((s) => s.length > 0)
    const otherLen = others.reduce((n, s) => n + s.length, 0)
    const seps = (others.length + 1) * SECTION_SEPARATOR.length
    const room = effectiveLimit - headerLen - otherLen - seps
    pointer = room > 0 ? cap(pointer, room) : ''
    truncated = true
  }

  // 最终硬保障：若连「只有头部」都超限，说明归档区太小，
  // 标记 empty——上层必须按官方逻辑抛错，不得输出比原文更长的帧。
  const finalLen = assembledLen()
  const empty = finalLen > effectiveLimit || (pointer === '' && cognitive === '' && workspace === '' && unDreamed === '' && tail === '')

  return { pointer, workspace, cognitive, unDreamed, tail, effectiveLimit, truncated, empty }
}

/**
 * 组装最终摘要文本（纯文本，绝不伪造 tool 调用）。
 *
 * 注意：本函数是**唯一**的帧出口，allocateSections 已把头部与分隔符计入预算，
 * 所以 assembleFrame 的输出必然 <= effectiveLimit。不要再在别处拼接头部。
 */
export function assembleFrame(allocated: AllocateResult, meta: HeaderMeta): string {
  const header = buildHeader(meta)
  const parts: string[] = [header]
  if (allocated.pointer) parts.push(allocated.pointer)
  if (allocated.workspace) parts.push(allocated.workspace)
  if (allocated.cognitive) parts.push(allocated.cognitive)
  if (allocated.unDreamed) parts.push(allocated.unDreamed)
  if (allocated.tail) parts.push(allocated.tail)
  return parts.join(SECTION_SEPARATOR)
}

/** 段间分隔符（两换行）。计入预算。 */
export const SECTION_SEPARATOR = '\n\n'

/** 帧头部（固定两行）。计入预算，由 frameBudget 预留。 */
export function buildHeader(meta: HeaderMeta): string {
  return (
    `[上下文换窗 · 第 ${meta.windowEpoch} 代 · ${meta.providerTag}]\n` +
    `本窗口已归档 ${meta.archivedCount} 条消息（约 ${meta.archivedChars} 字符）。原文未删除，可用 history_search / history_read 检索。`
  )
}

/** 帧总预算：min(maxTemplateChars, floor(archivedChars * 0.85))。 */
export function frameBudget(archivedChars: number, config: RolloverStrategyConfig): number {
  return Math.min(config.maxTemplateChars, Math.max(0, Math.floor(archivedChars * 0.85)))
}

/** S1：指针与检索路由器（固定结构）。 */
export function buildPointerSection(opts: {
  archivedCount: number
  archivedChars: number
  windowEpoch: number
  tier: number
}): string {
  return [
    '【换窗指针 · 检索路由】',
    `· 已归档：${opts.archivedCount} 条消息 / 约 ${opts.archivedChars} 字符（第 ${opts.windowEpoch} 代）`,
    '· 检索旧轮次原文：history_search {query:"关键词"} → history_read {seqRange:[a,b]}',
    '· 双通道路由：',
    '  - 跨会话架构规则/长期不变式 → 查 index.md 与 memory/wiki/',
    '  - 精确代码片段/原始报错/单轮工具输出 → 用 history_search',
  ].join('\n')
}

/**
 * S2：确定性工作区快照。
 *
 * 最佳努力、永不阻塞：git 命令 500ms 超时，非 git 仓库静默降级为空段。
 * 目标是让模型不必重复「环境已经能直接展示」的事实（git diff / 退出码）。
 */
export function buildWorkspaceSection(opts: {
  cwd: string
  recentCommands?: { command: string; exitCode: number; failingTest?: string }[]
  timeoutMs?: number
}): string {
  const { cwd, recentCommands } = opts
  const timeout = opts.timeoutMs ?? 500
  const blocks: string[] = []

  if (cwd) {
    const status = runGit(['status', '--short'], cwd, timeout)
    const diffStat = runGit(['diff', '--stat'], cwd, timeout)
    if (status || diffStat) {
      const lines: string[] = ['【工作区快照 · 确定性采集】']
      if (status) {
        const truncated = status.split('\n').filter(Boolean).slice(0, 20)
        lines.push('git status --short:\n' + truncated.join('\n'))
      }
      if (diffStat) {
        const truncated = diffStat.split('\n').filter(Boolean).slice(-20)
        lines.push('git diff --stat:\n' + truncated.join('\n'))
      }
      blocks.push(lines.join('\n'))
    }
  }

  if (recentCommands?.length) {
    const lines = ['【近期命令退出码】']
    for (const c of recentCommands.slice(-3)) {
      lines.push(`· ${c.command} → exit ${c.exitCode}` + (c.failingTest ? `（失败用例：${c.failingTest}）` : ''))
    }
    blocks.push(lines.join('\n'))
  }

  return blocks.join('\n\n')
}

/** 非阻塞 git 调用：任何失败/超时都返回空串。 */
function runGit(args: string[], cwd: string, timeoutMs: number): string {
  try {
    // 必须在 cwd 自己就是仓库根时才采集：否则会把父级无关仓库的
    // 状态当成当前工作区的（探针 P3.3 实测踩到）。
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      timeout: timeoutMs,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim()
    if (path.resolve(top) !== path.resolve(cwd)) return ''
    const out = execFileSync('git', args, {
      cwd,
      timeout: timeoutMs,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    return String(out || '').trim()
  } catch {
    return ''
  }
}

/**
 * S3-Tier 3 / 兜底：确定性检查点 + 首条用户消息锚点。
 *
 * 读取 notes 里 model 写入的检查点（若有）+ 归档区首条用户消息前 300 字符。
 * 零 LLM 调用。
 */
export function buildFallbackSection(opts: {
  messages: readonly unknown[]
  pieceText: (m: unknown) => string
  sessionId: string
  notesDir: string
  safe: (s: string) => string
  maxCheckpointChars?: number
  maxAnchorChars?: number
}): string {
  const maxCheckpoint = opts.maxCheckpointChars ?? 4000
  const maxAnchor = opts.maxAnchorChars ?? 300
  const blocks: string[] = []

  const checkpoints = readModelCheckpoints(opts.sessionId, opts.notesDir, opts.safe, 2)
  if (checkpoints) {
    blocks.push('【最近 model 检查点】\n' + capVerbatim(checkpoints, maxCheckpoint))
  }

  const anchor = firstUserMessage(opts.messages, opts.pieceText)
  if (anchor) {
    blocks.push('【归档区起点锚点】\n' + capVerbatim(anchor, maxAnchor))
  }

  return blocks.join('\n\n')
}

/** 读取该会话最近的 model 检查点文本（只读，容忍坏行）。 */
function readModelCheckpoints(
  sessionId: string,
  notesDir: string,
  safe: (s: string) => string,
  limit: number,
): string {
  if (!sessionId) return ''
  const file = path.join(notesDir, safe(sessionId) + '.jsonl')
  let raw = ''
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
  const entries: { ts: number; text: string }[] = []
  for (const line of raw.split('\n')) {
    const t = line.trim()
    if (!t) continue
    try {
      const e = JSON.parse(t)
      if (e && e.source === 'model' && typeof e.text === 'string') {
        entries.push({ ts: Number(e.ts) || 0, text: e.text })
      }
    } catch {
      /* 坏行容忍 */
    }
  }
  const latest = entries.slice(-limit)
  if (!latest.length) return ''
  return latest
    .map((e) => {
      const when = e.ts ? new Date(e.ts).toLocaleString('zh-CN', { hour12: false }) : '时间未知'
      return `[${when}]\n${e.text}`
    })
    .join('\n---\n')
}

/** 归档区首条用户消息（作为「这个窗口从哪开始」的锚点）。 */
function firstUserMessage(
  messages: readonly unknown[],
  pieceText: (m: unknown) => string,
): string {
  for (const m of messages) {
    const role = String((m as any)?.role || '')
    if (role !== 'user') continue
    const text = pieceText(m).trim()
    if (text) return text.replace(/\s+/g, ' ')
  }
  return ''
}

/**
 * S4：尚未被离线 Dreaming 处理的新检查点指针。
 *
 * 读 notes 里 tag 为 model 写入的检查点，与 Dreaming checkpoint 水位比对，
 * 只列出尚未被消费的条目 id/时间——保证异步 Dreaming 延迟期间不丢覆盖。
 */
export function buildUnDreamedSection(opts: {
  sessionId: string
  notesDir: string
  safe: (s: string) => string
  maxEntries?: number
}): string {
  if (!opts.sessionId) return ''
  const file = path.join(opts.notesDir, opts.safe(opts.sessionId) + '.jsonl')
  let raw = ''
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
  const watermark = readDreamWatermark(opts.notesDir, opts.sessionId)
  const pending: string[] = []
  for (const line of raw.split('\n')) {
    const t = line.trim()
    if (!t) continue
    try {
      const e = JSON.parse(t)
      if (!e || e.source !== 'model') continue

      // 坐标分流（审计十轮 P0）：条目带 `turnSeq` 就走轮次坐标，
      // 与 dreamer watermark 的 turnSeq 直接可比；老笔记没有该字段，
      // 才退回墙钟 `ts` 与 watermark.lastTs 比较。
      const hasTurn = typeof e.turnSeq === 'number' && Number.isFinite(e.turnSeq)
      const pendingThis = hasTurn
        ? e.turnSeq > watermark.turnSeq
        : Number(e.ts) > watermark.lastTs
      if (!pendingThis) continue

      const ts = Number(e.ts) || 0
      const stamp = ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '时间未知'
      const where = hasTurn ? `turn ${e.turnSeq}` : stamp
      pending.push(`· [${where}] 待做梦检查点`)
    } catch {
      /* 坏行容忍 */
    }
  }
  if (!pending.length) return ''
  const max = opts.maxEntries ?? 5
  return '【尚未做梦的 L2 检查点】\n' + pending.slice(-max).join('\n')
}

/** 读 Dreaming 水位。
 *
 * 返回 `{ turnSeq, lastTs }`——两套坐标必须分开，不能混用：
 *   · turnSeq = L1 转录行数（笔记条目的 `turnSeq` 字段也是这个坐标）
 *   · lastTs  = 墙钟毫秒（旧 schema 遗留）
 *
 * 审计十轮 P0：旧实现只返回 `lastTs`，而 dreamer 侧 `recordDreamProgress`
 * 写进去的是 **turn 序号**（见 dsh-memory-dreamer/src/index.ts）。消费端于是
 * 拿「行数」(几十~几千) 与「毫秒时间戳」(1.7e12) 比较 → 恒为 false →
 * 每个检查点永远显示「待做梦」。必须按字段分流。
 */
function readDreamWatermark(notesDir: string, sessionId: string): { turnSeq: number; lastTs: number } {
  const zero = { turnSeq: 0, lastTs: 0 }
  // 审计三轮 P1：路径与 schema 都要与 dreamer 一致。
  // dreamer 写 `<memoryRoot>/dream_checkpoint.json`，
  // schema 为 { processedHandoffIds, sessions: { [sid]: { lastTs, turnSeq } } }。
  // 审计六轮 P1：memoryRoot 默认 ~/.dsh/memory（不是 notesDir/../memory）。
  // 这里同时探测常见布局，确保消费端能找到生产端的文件。
  const candidates = [
    path.join(os.homedir(), '.dsh', 'memory', 'dream_checkpoint.json'),
    path.join(notesDir, '..', 'memory', 'dream_checkpoint.json'),
    path.join(notesDir, '..', 'dream_checkpoint.json'),
  ]
  for (const file of candidates) {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'))
      const entry = data?.sessions?.[sessionId]
      if (!entry) continue
      const turnSeq =
        typeof entry.turnSeq === 'number' && Number.isFinite(entry.turnSeq) ? entry.turnSeq : 0
      const lastTs =
        typeof entry.lastTs === 'number' && Number.isFinite(entry.lastTs) ? entry.lastTs : 0
      if (turnSeq || lastTs) return { turnSeq, lastTs }
    } catch {
      /* 试下一个 */
    }
  }
  return zero
}
