/**
 * L4 预载顶层索引：硬上限 + 窗口边界冻结。
 *
 * 为什么比 Claude Code 更紧：Claude Code 的 MEMORY.md 上限是 200 行 / 25KB，
 * 这里收到 100 行 / 4KB。理由——注入进 system prompt 的内容对**每一个**会话
 * 都生效，错误或过长的索引会持续污染所有请求，且直接影响指令依从度。
 * 指数级增长的索引等于把上下文窗口变成垃圾桶。
 *
 * 关键不变式（KV 前缀缓存）：
 *   index.md 只在「新会话创建」或「换窗边界」装载一次，然后整个窗口生命周期
 *   内只读冻结。绝不在窗口中途改写 system prompt 前缀——那会让缓存全灭。
 */
import fs from 'node:fs'
import path from 'node:path'

/** 换行符常量（避免字符串字面量在工具链里被展开）。 */
const NEWLINE = String.fromCharCode(10)

/** 硬上限（超限即拒绝写入，不是软警告）。 */
export const L4_MAX_LINES = 100
export const L4_MAX_BYTES = 4096

export interface IndexLine {
  topic: string
  invariant: string
  target: string
}

export interface L4Status {
  /** 是否满足硬上限。 */
  ok: boolean
  lines: number
  bytes: number
  /** 超限原因（ok=false 时非空）。 */
  violations: string[]
}

/** 检查索引内容是否满足硬上限（纯函数，便于门禁与探针复用）。 */
export function checkL4Budget(
  content: string,
  opts?: { maxLines?: number; maxBytes?: number; requireNonEmpty?: boolean },
): L4Status {
  const maxLines = opts?.maxLines ?? L4_MAX_LINES
  const maxBytes = opts?.maxBytes ?? L4_MAX_BYTES
  // 审计四轮 P1：尾部换行不该算作一行——大多数编辑器与
  // mergeIndexPreservingProse 都以换行结尾，用 split().length 会让
  // 100 条目 + 尾换行 = 101，被自己的门禁拒绝。这里按非空行计数。
  const lines = content
    ? content.split(String.fromCharCode(10)).filter((l) => l.trim() !== '').length
    : 0
  const bytes = Buffer.byteLength(content || '', 'utf8')
  const violations: string[] = []
  // 审计六轮 P1：空索引曾能通过「硬门禁」，等于允许把记忆清空后落盘。
  // requireNonEmpty=true 时显式拒绝（默认 false 以兼容「首次创建空索引」）。
  if (opts?.requireNonEmpty && lines === 0) violations.push('index is empty (non-empty required)')
  if (lines > maxLines) violations.push(`lines ${lines} > ${maxLines}`)
  if (bytes > maxBytes) violations.push(`bytes ${bytes} > ${maxBytes}`)
  return { ok: violations.length === 0, lines, bytes, violations }
}

/**
 * 从一级行格式解析索引：`- [Topic] One-line invariant -> memory/wiki/topic.md`
 */
export function parseIndex(content: string): IndexLine[] {
  const out: IndexLine[] = []
  for (const line of content.split('\n')) {
    const t = line.trim()
    if (!t.startsWith('-')) continue
    const m = /^-\s*\[([^\]]+)\]\s*(.*?)\s*(?:->|→)\s*(\S+)\s*$/.exec(t)
    if (!m) continue
    out.push({ topic: m[1].trim(), invariant: m[2].trim(), target: m[3].trim() })
  }
  return out
}

/** 序列化为一级行格式（不含 frontmatter——L4 故意保持极简）。 */
export function serializeIndex(entries: IndexLine[], header?: string): string {
  const lines: string[] = []
  if (header) lines.push(header)
  for (const e of entries) {
    lines.push(`- [${e.topic}] ${e.invariant} -> ${e.target}`)
  }
  return lines.join('\n')
}

/**
 * 写入 L4 索引（硬门禁）。
 *
 * 超限直接抛错——不允许「差不多超一点」地写进去。调用方（Dreaming 的
 * Pass 3 校验）必须显式处理这个失败并触发合并/裁剪。
 */
export function writeIndex(file: string, content: string, opts?: { maxLines?: number; maxBytes?: number }): L4Status {
  const status = checkL4Budget(content, opts)
  if (!status.ok) {
    throw new Error(`L4 index budget violated: ${status.violations.join('; ')}`)
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  // 审计二轮 D13：必须 temp + rename，否则 ENOSPC/中断会把 live 索引
  // 写成半截残片（实测注入 ENOSPC 后剩 '- [b] y ->'）。
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, content, 'utf8')
  try {
    fs.renameSync(tmp, file)
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* noop */
    }
    throw e
  }
  return status
}

/** 读取 L4 索引（不存在返回空串）。 */
export function readIndex(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

/** 读取并校验现有索引状态。 */
export function indexStatus(file: string, opts?: { maxLines?: number; maxBytes?: number }): L4Status & { exists: boolean } {
  let content = ''
  let exists = false
  try {
    content = fs.readFileSync(file, 'utf8')
    exists = true
  } catch {
    exists = false
  }
  return { ...checkL4Budget(content, opts), exists }
}

// ─────────────────── 窗口边界冻结装载器 ───────────────────

/**
 * 冻结装载器状态。
 *
 * 语义：
 *   · 会话首次装载 → 读盘 → 缓存 → 之后所有渲染都返回同一字节串。
 *   · 换窗边界 → 允许一次重新装载（advanceWindow），之后再次冻结。
 *   · 窗口中途绝不重读盘——即使磁盘上的 index.md 被 Dreaming 更新了，
 *     本窗口仍用冻结版本，下个窗口才看到新内容。
 *
 * 这正是「KV 前缀缓存 ≈ 100%」的实现基础。
 */
export class FrozenIndexLoader {
  private frozen: string | null = null
  private windowEpoch = 0
  private loadedAt = ''
  private readonly file: string

  constructor(file: string) {
    this.file = file
  }

  /** 当前窗口的索引文本（首次调用时装载并冻结）。 */
  current(): string {
    if (this.frozen === null) {
      this.frozen = readIndex(this.file)
      this.loadedAt = new Date().toISOString()
    }
    return this.frozen
  }

  /**
   * 换窗边界：允许一次重新装载。
   *
   * 这是唯一会改变「已冻结内容」的入口。窗口内部的其它路径都不能调它。
   *
   * @param toEpoch 目标代际。审计二轮 D4：此前无参数、每次 +1，
   *   而调用方传的是 notes 里的最大 epoch（可能是 N），于是 loader 需要
   *   N 次渲染才追上，期间前缀反复变化。现在允许**一次跳到目标代际**。
   */
  advanceWindow(toEpoch?: number): string {
    if (typeof toEpoch === 'number' && Number.isFinite(toEpoch) && toEpoch > this.windowEpoch) {
      this.windowEpoch = toEpoch
    } else {
      this.windowEpoch += 1
    }
    this.frozen = readIndex(this.file)
    this.loadedAt = new Date().toISOString()
    return this.frozen
  }

  /**
   * 首次装载时把代际**基线**直接对齐到一个已知值（不重读盘）。
   *
   * 语义：调用方在第一次渲染时告诉我们「这个会话当前处于第 N 代」，
   * 之后只有在观察到**更大**的 N 时才允许 advanceWindow。
   * 这样窗口内绝不会出现「一次渲染追一代」的伪换窗。
   */
  baselineEpoch(epoch: number): void {
    if (!Number.isFinite(epoch) || epoch < 0) return
    if (this.frozen === null) {
      // 尚未装载：直接把代际设为基线，首次 current() 会装载并冻结
      this.windowEpoch = epoch
    } else if (epoch > this.windowEpoch) {
      this.windowEpoch = epoch
    }
  }

  /** 当前冻结版本是否仍等于磁盘内容（仅供探针/巡检，不用于决策）。 */
  isDriftedFromDisk(): boolean {
    const disk = readIndex(this.file)
    return this.frozen !== null && this.frozen !== disk
  }

  /** 冻结元信息（探针断言用）。 */
  meta(): { windowEpoch: number; frozen: boolean; loadedAt: string } {
    return { windowEpoch: this.windowEpoch, frozen: this.frozen !== null, loadedAt: this.loadedAt }
  }

  /** 强制丢弃冻结（仅用于测试/热重载）。 */
  reset(): void {
    this.frozen = null
    this.windowEpoch = 0
    this.loadedAt = ''
  }
}

/**
 * 把超限索引截断到硬上限内（注入侧兜底）。
 *
 * 为什么需要：磁盘文件可能被外部/手工/旧版写入绕过 writeIndex 的校验，
 * 注入路径必须自己兜底，否则超长索引会直接灌进 system prompt 并长期污染
 * 每个请求。截断策略：保住行数与字节数双上限，优先保留靠前的条目
 * （L4 是按重要性排序的）。
 */
export function truncateToL4Budget(
  content: string,
  opts?: { maxLines?: number; maxBytes?: number },
): string {
  const maxLines = opts?.maxLines ?? L4_MAX_LINES
  const maxBytes = opts?.maxBytes ?? L4_MAX_BYTES
  const lines = content.split(NEWLINE)
  const kept: string[] = []
  let bytes = 0
  for (const line of lines) {
    if (kept.length >= maxLines) break
    const sep = kept.length ? 1 : 0
    const lineBytes = Buffer.byteLength(line, 'utf8')

    if (bytes + sep + lineBytes <= maxBytes) {
      kept.push(line)
      bytes += sep + lineBytes
      continue
    }

    // 审计二轮 D13：单行就超预算时，旧实现直接 break 导致**整份返回空**
    // （6000 字符的单行 → 注入 0 字节，记忆静默消失）。
    // 现在硬截这一行到剩余额度，至少保留前缀信息。
    //
    // 审计三轮 P1：截断算法本身必须**严格**不超 cap。旧实现先按 room-1
    // 截、再追加 3 字节的 '…'，于是 cap=10 时输出 11-12 字节。
    // 现在先把后缀的字节数预留出来，再按字节二分截断，最后复核。
    const suffix = '…'
    const suffixBytes = Buffer.byteLength(suffix, 'utf8')
    const room = maxBytes - bytes - sep
    if (room > suffixBytes) {
      const target = room - suffixBytes
      let slice = line
      while (Buffer.byteLength(slice, 'utf8') > target && slice.length > 0) {
        // 每次砍掉至少 1 个字符，保证一定收敛
        slice = slice.slice(0, -Math.max(1, Math.ceil(slice.length / 8)))
      }
      const candidate = slice + suffix
      // 最终复核：万一仍超（极端多字节），继续砍到不超为止
      let finalSlice = slice
      let finalOut = candidate
      while (Buffer.byteLength(finalOut, 'utf8') > room && finalSlice.length > 0) {
        finalSlice = finalSlice.slice(0, -1)
        finalOut = finalSlice + suffix
      }
      if (Buffer.byteLength(finalOut, 'utf8') <= room) {
        kept.push(finalOut)
        bytes += sep + Buffer.byteLength(finalOut, 'utf8')
      }
    }
    break
  }
  const out = kept.join(NEWLINE)
  // 契约：本函数**永不**返回超过 maxBytes 的内容（调用方以此作为最后防线）
  if (Buffer.byteLength(out, 'utf8') > maxBytes) {
    let trimmed = out
    while (Buffer.byteLength(trimmed, 'utf8') > maxBytes && trimmed.length > 0) {
      trimmed = trimmed.slice(0, -Math.max(1, Math.ceil(trimmed.length / 8)))
    }
    return trimmed
  }
  return out
}

/**
 * 合并索引条目，**保留人类写的非条目行**。
 *
 * 审计三轮 P1 实测：`parseIndex → serializeIndex` 会把 `# Memory Index` 表头
 * 和尾部的说明文字统统丢弃——那是运维可见的记忆表，属于内容静默丢失。
 *
 * 策略：
 *   · 原文件里的非条目行（注释/标题/空行/说明）按原位置保留
 *   · 条目行按 topic 去重合并（新条目追加到条目区末尾）
 *   · 若原文件没有条目区，则把条目插在最后一个非条目行之后
 */
export function mergeIndexPreservingProse(
  existingContent: string,
  newEntries: { topic: string; invariant: string; target: string }[],
): string {
  const lines = existingContent ? existingContent.split(String.fromCharCode(10)) : []
  const entryRe = /^-\s*\[([^\]]+)\]\s*(.*?)\s*(?:->|→)\s*(\S+)\s*$/

  const seen = new Set<string>()
  const proseBefore: string[] = []
  const proseAfter: string[] = []
  const keptEntries: string[] = []
  let lastEntryIdx = -1

  for (const line of lines) {
    const m = entryRe.exec(line.trim())
    if (m) {
      const topic = m[1].trim()
      if (!seen.has(topic)) {
        seen.add(topic)
        keptEntries.push(line.trim())
        lastEntryIdx = keptEntries.length - 1
      }
      continue
    }
    // 非条目行：按「是否出现在最后一个条目之后」分成前后两段
    if (keptEntries.length === 0) proseBefore.push(line)
    else if (lastEntryIdx >= 0 && proseAfter.length === 0 && line.trim() === '') proseAfter.push(line)
    else proseAfter.push(line)
  }

  // 追加新条目（按 topic 去重）
  for (const e of newEntries) {
    if (seen.has(e.topic)) continue
    seen.add(e.topic)
    keptEntries.push(`- [${e.topic}] ${e.invariant} -> ${e.target}`)
    // 新条目的「位置锚」保持在条目区末尾
  }

  const parts: string[] = []
  if (proseBefore.length) parts.push(...proseBefore)
  if (keptEntries.length) {
    // 若 proseBefore 末尾不是空行且有条目，补一个空行分隔
    if (parts.length && parts[parts.length - 1].trim() !== '') parts.push('')
    parts.push(...keptEntries)
  }
  if (proseAfter.length) {
    if (keptEntries.length && proseAfter[0].trim() !== '') parts.push('')
    parts.push(...proseAfter)
  }
  return parts.join(String.fromCharCode(10))
}

/**
 * 索引条目瘦身（consolidation）。
 *
 * 审计四轮 P1：`checkL4Budget` 超限时错误信息要求「先合并/裁剪」，但**没有
 * 任何实现**——于是一个满索引会让做梦永久失败（100 条 + 尾换行 = 101 行，
 * 直接被自己的门禁拒绝）。
 *
 * 这里提供确定性的降级策略：
 *   1. 按 target 是否仍然存在给条目打分（悬空指针优先淘汰）
 *   2. 同 topic 的多条合并为一条（保留最短的不变式描述）
 *   3. 仍超限时按「最久未更新」淘汰——但**永远保留**最近 add 的那批
 *
 * @returns 新的条目数组 + 被淘汰的说明（写进做梦报告，便于审计）
 */
export function consolidateIndexEntries<T extends { topic: string; invariant: string; target: string }>(
  entries: T[],
  opts: {
    maxLines: number
    maxBytes: number
    /** 判定 target 是否仍存在（悬空指针优先淘汰）。 */
    targetExists?: (target: string) => boolean
    /** 散文基线（参与真实字节计量，避免"只看条目"的假合规）。 */
    proseBase?: string
    /** 渲染单条为一行文本（用于精确计量字节）。 */
    render: (e: T) => string
  },
): { entries: T[]; evicted: string[] } {
  const evicted: string[] = []
  let current = [...entries]

  // 审计六轮 P1：旧实现只计条目，不计散文 base，于是「散文本身超限」
  // 会被判为 fits，合并后依然超限 → 永久死锁。
  const proseBase = String(opts.proseBase ?? '')
  const measure = (list: T[]): { lines: number; bytes: number } => {
    const rendered = list.map(opts.render)
    const body = rendered.join(String.fromCharCode(10))
    const merged = proseBase ? (proseBase + String.fromCharCode(10) + body) : body
    return {
      lines: merged.split(String.fromCharCode(10)).filter((l) => l.trim()).length,
      bytes: Buffer.byteLength(merged, 'utf8'),
    }
  }

  const fits = (list: T[]): boolean => {
    const m = measure(list)
    return m.lines <= opts.maxLines && m.bytes <= opts.maxBytes
  }

  if (fits(current)) return { entries: current, evicted }

  // ① 淘汰悬空指针（target 不存在）——但**保底**留下最后 MIN_KEEP 条。
  // 审计四轮补充：如果所有 target 都悬空（例如 wiki 被外部清空），
  // 全量淘汰会把 100 条索引砍成 0，等于把「降级」做成「清空」。
  // 索引本身仍是有价值的路由表，必须保留最近添加的一批。
  const MIN_KEEP = 10
  if (opts.targetExists) {
    const alive: T[] = []
    const dangling: T[] = []
    for (const e of current) {
      if (opts.targetExists(e.target)) alive.push(e)
      else dangling.push(e)
    }
    // 悬空项按「最旧优先淘汰」，直到满足预算或只剩 MIN_KEEP
    const candidates = [...alive]
    for (let i = dangling.length - 1; i >= 0 && candidates.length < Math.min(MIN_KEEP, current.length); i--) {
      candidates.push(dangling[i])
    }
    for (const d of dangling) {
      if (!candidates.includes(d)) evicted.push(`${d.topic}: dangling target ${d.target}`)
    }
    current = candidates
    if (fits(current)) return { entries: current, evicted }
  }

  // ② 同 topic 合并（保留最后出现的那条，通常是更新的）
  const byTopic = new Map<string, T>()
  for (const e of current) byTopic.set(e.topic, e)
  const deduped = [...byTopic.values()]
  if (deduped.length < current.length) {
    evicted.push(`merged ${current.length - deduped.length} duplicate topic(s)`)
    current = deduped
    if (fits(current)) return { entries: current, evicted }
  }

  // ③ 从最旧开始淘汰（数组前面的更旧）。
  //    审计五轮 P1：旧版无条件保留最后 keepTail 条，于是「10 条 × 594 字节」
  //    仍然 5939 > 4096，fits 依旧 false → 做梦永久失败。
  //    现在地板是**尺寸感知**的：先降到 1 条，仍超就截断不变式文本。
  while (!fits(current) && current.length > 1) {
    const dropped = current.shift()
    if (dropped) evicted.push(`${dropped.topic}: evicted (oldest)`)
  }

  // ④ 最后手段：单条仍超限 → 按预算截断 invariant 文本
  if (!fits(current) && current.length === 1) {
    const only = current[0]
    const rendered = opts.render(only)
    let invariant = String((only as any).invariant ?? '')
    let candidate = only
    let guard = 0
    while (!fits([candidate]) && guard++ < 40) {
      const excess = measure([candidate]).bytes - opts.maxBytes
      if (excess <= 0 && measure([candidate]).lines <= opts.maxLines) break
      const cut = Math.max(8, Math.ceil(invariant.length / 4) + Math.max(0, excess) / 2)
      invariant = invariant.slice(0, Math.max(0, invariant.length - cut))
      // 审计六轮 P1：topic 与 target 也要能截断——它们同样可能超长，
      // 只截 invariant 会让「6000 字符的 topic」永远放不下。
      const topic = String((only as any).topic ?? '').slice(0, 200)
      const target = String((only as any).target ?? '').slice(0, 300)
      candidate = { ...(only as any), invariant, topic, target } as T
      evicted.push(`${(only as any).topic}: invariant truncated to fit byte budget`)
    }
    current = [candidate]
  }

  return { entries: current, evicted }
}
