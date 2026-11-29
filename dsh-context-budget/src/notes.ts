/**
 * 会话级检查点笔记 + 编码交接记录（对标 Codex notes:* 工具，全本地）。
 *
 * 每会话一个 JSONL：~/.dsh/context-budget/notes/<sessionId>.jsonl
 * 跨压缩存活：压缩只 shadow surface，本文件独立于转录，永远可读写。
 *
 * 交接记录额外单向镜像到 notes-stream.jsonl，供离线 Dreaming 增量消费。
 *
 * 不变量：
 *   · 只追加，不改写历史行（Dreaming 需要可重放流）。
 *   · 读取端容忍坏行/撕裂尾行。
 *   · 一条交接被消费后带 consumedAtSeq，永不跨 windowEpoch 复用。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface NoteEntry {
  ts: number
  tag?: string
  source: string // 'model' | 'auto'
  text: string
  compactions?: number
  [key: string]: unknown
}

/** 编码交接输入（new_window 工具入参）。 */
export interface CodingHandoffInput {
  /**
   * 真实事件锚点 `"<sessionId>#t<转录行数>"`。
   *
   * 由主包按转录行数写入，与 L1 索引的 turn_seq 同坐标；
   * 下游做梦据此做语义校验。取不到转录时为空串（不伪造）。
   */
  evidenceAnchor?: string
  /** 下一窗口的工作状态说明（禁止贴代码块或完整日志）。 */
  handoffSummary: string
  /** 已尝试且被证伪的路径 + 击穿它的确切约束/报错。 */
  rejectedApproaches?: string[]
  /** 本窗口已验证的跨文件契约/不变式（引用 file:symbol 或 turn seq）。 */
  verifiedFindings?: string[]
  /** 未确认的线索（严格隔离，避免下个窗口当事实）。 */
  openHypotheses?: string[]
  /** 关键指针："path/to/file.ts:symbol" 或 "turn#42"。 */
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
  /** 永不自动提升为确认记忆——只有 Dreaming Pass 1 能升级。 */
  status: 'candidate'
  /** 每会话单调递增的换窗代，用于跨 epoch 防复用。 */
  windowEpoch: number
  turnSeq: number
  createdAt: string
  /** 换窗完成后写入，使该交接不可再被消费。 */
  consumedAtSeq?: number
  payload: CodingHandoffInput
}

const STREAM_FILE = 'notes-stream.jsonl'

let NOTES_DIR = path.join(os.homedir(), '.dsh', 'context-budget', 'notes')

export function setNotesDir(dir: string): void {
  if (dir && dir.trim()) NOTES_DIR = dir.trim()
}

export function getNotesDir(): string {
  return NOTES_DIR
}

const safe = (sessionId: string): string =>
  String(sessionId || 'unknown').replace(/[^A-Za-z0-9_.-]/g, '_')

export function notesFile(sessionId: string): string {
  return path.join(NOTES_DIR, `${safe(sessionId)}.jsonl`)
}

export function streamFile(): string {
  return path.join(NOTES_DIR, STREAM_FILE)
}

/** 原子追加一行 JSON（单次 write，避免多行撕裂）。 */
export function appendLine(file: string, record: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.appendFileSync(file, JSON.stringify(record) + '\n', 'utf8')
}

/** 容错读取 JSONL：忽略空行与坏行。 */
export function readLines<T = any>(file: string, limit?: number): T[] {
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
      /* 坏行/撕裂尾行：跳过 */
    }
  }
  return typeof limit === 'number' ? out.slice(-limit) : out
}

export function appendNote(sessionId: string, entry: Omit<NoteEntry, 'ts'>): string {
  const file = notesFile(sessionId)
  appendLine(file, { ts: Date.now(), ...entry })
  return file
}

export function readNotes(sessionId: string, limit = 20): NoteEntry[] {
  return readLines<NoteEntry>(notesFile(sessionId), limit)
}

export function formatNotes(sessionId: string, entries: NoteEntry[]): string {
  if (!entries.length) return `（暂无检查点笔记：${notesFile(sessionId)}）`
  const head = `检查点笔记（最近 ${entries.length} 条，${notesFile(sessionId)}）：`
  const body = entries
    .map((n, i) => {
      const t = new Date(n.ts).toISOString()
      return `#${i + 1} [${t}] (${n.source}${n.tag ? '/' + n.tag : ''}) ${n.text}`
    })
    .join('\n')
  return `${head}\n${body}`
}

// ─────────────────────────── 交接记录 ───────────────────────────

/** 当前会话已发生的换窗次数 → 下一个 windowEpoch。 */
export function nextWindowEpoch(sessionId: string): number {
  const entries = readLines<HandoffRecord>(notesFile(sessionId))
  let max = -1
  for (const e of entries) {
    if (e && typeof e.windowEpoch === 'number' && e.windowEpoch > max) max = e.windowEpoch
  }
  return max + 1
}

/** 写入一条交接记录：会话流 + 跨会话镜像流。 */
export function writeHandoff(record: HandoffRecord): void {
  appendLine(notesFile(record.sessionId), record)
  appendLine(streamFile(), record)
}

/**
 * 读取当前会话最新的「未消费且属于当前 epoch」交接。
 * 已被更新 epoch 超越的旧交接视为过期（防止跨 epoch 复用）。
 */
export function readFreshHandoff(sessionId: string): HandoffRecord | null {
  const entries = readLines<HandoffRecord>(notesFile(sessionId))

  // 先算当前最大 epoch（消费事件也会推进 epoch 认知）
  let maxEpoch = -1
  for (const e of entries) {
    if (e && typeof e.windowEpoch === 'number' && e.windowEpoch > maxEpoch) maxEpoch = e.windowEpoch
  }
  // 已被消费的交接 id 集合
  const consumed = new Set<string>()
  for (const e of entries) {
    const anyE = e as any
    if (anyE && anyE.tag === 'handoff-consumed' && typeof anyE.id === 'string') consumed.add(anyE.id)
  }

  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]
    if (!e || e.tag !== 'fresh-handoff') continue
    if (e.consumedAtSeq !== undefined) continue
    if (consumed.has(e.id)) continue
    if (typeof e.windowEpoch === 'number' && e.windowEpoch !== maxEpoch) continue
    return e
  }
  return null
}

/**
 * 标记交接已消费（追加事件，不改写原行）。
 *
 * 关键：消费事件必须带**自增的 windowEpoch**——否则 readFreshHandoff 里
 * 「maxEpoch 仍是旧值 → 旧 handoff 被视为当前代」的逻辑会让已消费的交接
 * 再次命中 Tier 1（探针 P1.5 实测踩到）。推进代际即宣告旧交接作废。
 */
export function markHandoffConsumed(sessionId: string, handoffId: string, consumedAtSeq: number): void {
  const entries = readLines<HandoffRecord>(notesFile(sessionId))
  let maxEpoch = -1
  for (const e of entries) {
    if (e && typeof e.windowEpoch === 'number' && e.windowEpoch > maxEpoch) maxEpoch = e.windowEpoch
  }
  const event = {
    ts: Date.now(),
    sessionId,
    source: 'auto',
    tag: 'handoff-consumed',
    id: handoffId,
    consumedAtSeq,
    // 推进代际：旧 handoff 的 windowEpoch 从此不等于 maxEpoch → 不可复用
    windowEpoch: maxEpoch + 1,
  }
  appendLine(notesFile(sessionId), event)
  appendLine(streamFile(), event)
}
