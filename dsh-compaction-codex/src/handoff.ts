/**
 * 交接记录：类型定义 + 原子落盘 + 容错读取 + epoch 单次锁。
 *
 * 落盘约定：
 *   notes/<sid>.jsonl        会话本地检查点流（模型写入 + 自动遥测）
 *   notes-stream.jsonl       跨会话单向镜像，供离线 Dreaming 增量消费
 *
 * 不变量：
 *   · 只做追加，绝不重写历史行（Dreaming 需要可重放的事件流）。
 *   · 读取端容忍尾部半行/坏行（进程被杀时可能留下撕裂行）。
 *   · 一条 handoff 一旦被消费就带 consumedAtSeq，永不跨 epoch 复用。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 编码交接输入（工具入参 schema 的运行时形状）。 */
export interface CodingHandoffInput {
  /** 下一窗口的工作状态说明（禁止贴代码块/完整日志）。 */
  handoffSummary: string
  /** 已尝试且被证伪的路径 + 击穿它的确切约束/报错。 */
  rejectedApproaches?: string[]
  /** 本窗口已验证的跨文件契约/不变式（引用 file:symbol 或 turn seq）。 */
  verifiedFindings?: string[]
  /** 未确认的线索（严格隔离，避免下个窗口当事实）。 */
  openHypotheses?: string[]
  /** 关键指针："path/to/file.ts:symbol" 或 "turn#42"，不贴原文。 */
  keyRefs?: string[]
  /** 换窗后立即执行的第一个原子动作 + 验证命令。 */
  nextAction: string
}

/** 落盘的交接记录。 */
export interface HandoffRecord {
  id: string
  sessionId: string
  tag: 'fresh-handoff'
  category: 'handoff'
  /** 永不自动提升为跨会话确认记忆——只有 Dreaming 的 Pass 1 能升级。 */
  status: 'candidate'
  /** 每会话单调递增的换窗计数，用于跨 epoch 防复用。 */
  windowEpoch: number
  turnSeq: number
  createdAt: string
  /** 换窗完成后写入，使该交接不可再被消费。 */
  consumedAtSeq?: number
  payload: CodingHandoffInput
}

const STREAM_FILE = 'notes-stream.jsonl'

const safe = (s: string): string => String(s).replace(/[^A-Za-z0-9_.-]/g, '_')

export function notesFilePath(notesDir: string, sessionId: string): string {
  return path.join(notesDir, safe(sessionId) + '.jsonl')
}

export function streamFilePath(notesDir: string): string {
  return path.join(notesDir, STREAM_FILE)
}

/**
 * 原子追加一行 JSON。
 * 用一次 write 追加整行（含换行），避免多行撕裂；调用方可用 try/catch 兜底。
 */
export function appendJsonLine(file: string, record: unknown): void {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  fs.appendFileSync(file, JSON.stringify(record) + '\n', 'utf8')
}

/** 容错读取 JSONL：忽略空行与解析失败的行（撕裂尾行不致命）。 */
export function readJsonLines<T = any>(file: string, limit?: number): T[] {
  let raw = ''
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const out: T[] = []
  for (const line of raw.split('\n')) {
    const t = line.trim()
    if (!t) continue
    try {
      out.push(JSON.parse(t) as T)
    } catch {
      /* 撕裂/坏行：跳过 */
    }
  }
  return typeof limit === 'number' ? out.slice(-limit) : out
}

/** 把一个交接记录同时写入会话笔记流与跨会话镜像流。 */
export function writeHandoff(notesDir: string, record: HandoffRecord): void {
  appendJsonLine(notesFilePath(notesDir, record.sessionId), record)
  appendJsonLine(streamFilePath(notesDir), record)
}

/** 读取当前会话最新的「未消费且未过期」交接（同 epoch 单次使用）。 */
export function readFreshHandoff(
  sessionId: string,
  notesDir: string,
  limits: { freshHandoffMaxTurns: number; freshHandoffMaxChars: number },
): HandoffRecord | null {
  if (!sessionId) return null
  const entries = readJsonLines<HandoffRecord>(notesFilePath(notesDir, sessionId))
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (!e || e.tag !== 'fresh-handoff') continue
    if (e.consumedAtSeq !== undefined) continue
    if (maxEpochAfter(entries, i) !== e.windowEpoch) continue // 已有更新 epoch → 该交接过期
    return e
  }
  return null
}

/** 该记录之后出现过的最大 windowEpoch（用于判断是否已被后续换窗超越）。 */
function maxEpochAfter(entries: HandoffRecord[], index: number): number {
  let max = -1
  for (let i = index; i < entries.length; i++) {
    const e = entries[i]
    if (e && typeof e.windowEpoch === 'number' && e.windowEpoch > max) max = e.windowEpoch
  }
  return max
}

/**
 * 标记交接已消费：追加一条 consumed 事件（而非改写原行，保持流可重放）。
 *
 * 消费事件必须带**自增的 windowEpoch**——readFreshHandoff 用「记录 epoch 是否
 * 等于当前最大 epoch」判断新鲜度；若不推进代际，已消费的交接会被反复命中
 * Tier 1（探针 P1.5 实测踩到）。
 */
export function markHandoffConsumed(
  sessionId: string,
  notesDir: string,
  handoffId: string,
  consumedAtSeq: number,
): void {
  const entries = readJsonLines<HandoffRecord>(notesFilePath(notesDir, sessionId))
  let maxEpoch = -1
  for (const e of entries) {
    if (e && typeof e.windowEpoch === 'number' && e.windowEpoch > maxEpoch) maxEpoch = e.windowEpoch
  }
  const event = {
    ts: Date.now(),
    source: 'auto',
    tag: 'handoff-consumed',
    id: handoffId,
    consumedAtSeq,
    windowEpoch: maxEpoch + 1,
  }
  appendJsonLine(notesFilePath(notesDir, sessionId), event)
  appendJsonLine(streamFilePath(notesDir), { sessionId, ...event })
}

/** 统计当前会话已发生的换窗次数（用于派生下一个 windowEpoch）。 */
export function currentWindowEpoch(sessionId: string, notesDir: string): number {
  const entries = readJsonLines<HandoffRecord>(notesFilePath(notesDir, sessionId))
  let max = -1
  for (const e of entries) {
    if (e && typeof e.windowEpoch === 'number' && e.windowEpoch > max) max = e.windowEpoch
  }
  return max + 1
}
