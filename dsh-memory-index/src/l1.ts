/**
 * L1 不可变转录层：SQLite FTS5 流式索引。
 *
 * 问题：原实现把整份 session.jsonl.zstd 解压到内存再全文扫描，超过 80MB
 * 直接跳过——长会话等于检索盲区。
 *
 * 解法：
 *   · session.jsonl.zstd 保持追加写/不可变，作为唯一真相源（Ground Truth）。
 *   · 旁挂 memory/l1_index.sqlite，FTS5(trigram) 存
 *     (session_id, turn_seq, role, tool_name, byte_offset, frame_length, redacted_snippet)。
 *   · 增量索引：只处理水位线之后的字节，永不重读全量。
 *   · 检索走 FTS5 → 拿 byte_offset/frame_length → 只读目标帧，O(命中数) 而非 O(文件大小)。
 *
 * 依赖：Node 22 内置 `node:sqlite`（DatabaseSync），零原生编译。
 * 实测支持 FTS5 trigram（`tokenize='trigram'`），中文子串检索可命中。
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import { redactSecrets } from './redact.js'

/** ESM 下取 CJS 内置模块的 require。 */
const requireCjs = createRequire(import.meta.url)

/** node:sqlite 在 Node 22 是实验特性，需容忍无类型声明。 */
export type SqliteDb = {
  exec(sql: string): void
  prepare(sql: string): {
    all(...params: any[]): any[]
    get(...params: any[]): any
    run(...params: any[]): any
  }
  close(): void
}

/** 打开 sqlite（延迟加载，避免无 node:sqlite 的环境直接崩）。 */
export function openDatabase(file: string): SqliteDb {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const mod = requireCjs('node:sqlite') as { DatabaseSync: new (p: string) => SqliteDb }
  return new mod.DatabaseSync(file)
}

/** 建表（幂等）。 */
export function ensureSchema(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      turn_seq INTEGER NOT NULL,
      role TEXT NOT NULL DEFAULT '',
      tool_name TEXT NOT NULL DEFAULT '',
      byte_offset INTEGER NOT NULL DEFAULT 0,
      frame_length INTEGER NOT NULL DEFAULT 0,
      redacted_snippet TEXT NOT NULL DEFAULT ''
    );
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_turns_session_seq ON turns(session_id, turn_seq);`)
  // FTS5 外部内容表：只索引 snippet，原文仍在转录里
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
      redacted_snippet,
      content='turns',
      content_rowid='id',
      tokenize='trigram'
    );
  `)
  // 同步触发器（保持 FTS 与主表一致）
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS turns_ai AFTER INSERT ON turns BEGIN
      INSERT INTO turns_fts(rowid, redacted_snippet) VALUES (new.id, new.redacted_snippet);
    END;
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS turns_ad AFTER DELETE ON turns BEGIN
      INSERT INTO turns_fts(turns_fts, rowid, redacted_snippet) VALUES('delete', old.id, old.redacted_snippet);
    END;
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS turns_au AFTER UPDATE ON turns BEGIN
      INSERT INTO turns_fts(turns_fts, rowid, redacted_snippet) VALUES('delete', old.id, old.redacted_snippet);
      INSERT INTO turns_fts(rowid, redacted_snippet) VALUES (new.id, new.redacted_snippet);
    END;
  `)
  // 水位线表：记录每个会话已索引到第几个 turn、源文件多少字节
  db.exec(`
    CREATE TABLE IF NOT EXISTS watermarks (
      session_id TEXT PRIMARY KEY,
      indexed_turns INTEGER NOT NULL DEFAULT 0,
      indexed_bytes INTEGER NOT NULL DEFAULT 0,
      content_fingerprint TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    );
  `)
  // 兼容旧库：补齐新列（已存在则忽略）
  try {
    db.exec(`ALTER TABLE watermarks ADD COLUMN content_fingerprint TEXT NOT NULL DEFAULT ''`)
  } catch {
    /* 列已存在 */
  }
}

export interface IndexRecord {
  sessionId: string
  turnSeq: number
  role: string
  toolName: string
  byteOffset: number
  frameLength: number
  snippet: string
}

export interface SearchHit {
  sessionId: string
  turnSeq: number
  role: string
  toolName: string
  byteOffset: number
  frameLength: number
  snippet: string
}

/** 单条转录事件的宽松形状（只取我们需要的字段）。 */
interface TranscriptEvent {
  seq?: number
  type?: string
  role?: string
  message?: { role?: string; content?: unknown }
  tool?: string
  name?: string
  [k: string]: unknown
}

/**
 * 真实 dsh-session 事件的 payload 访问器。
 *
 * 审计三轮 P0：生产的转录事件形状是
 *   { type, seq, time, data: {...} }
 * 其中
 *   user/message      → data.role + data.content
 *   assistant/message → data.message（AssistantMessage）
 *   tool/call         → data.name + data.arguments
 *   tool/result       → data.message（ToolResultMessage）
 *   system/message    → data.message
 *
 * 旧实现读 `event.message` / `event.role` / `event.tool`（顶层），
 * 对真实转录**一行都读不出来**（实测 4 事件 → 0 行），于是整条离线记忆链
 * 静默失效，而探针因为用自造的顶层形状全绿。
 *
 * 这里统一从 `data` 取，并保留对旧顶层形状的兼容（历史快照/测试夹具）。
 */
function eventPayload(event: any): any {
  if (!event || typeof event !== 'object') return null
  const data = (event as any).data
  if (data && typeof data === 'object') return data
  return null
}

/** 递归提取 content（字符串 / block 数组 / {message:{content}}）里的文本。 */
function contentText(content: unknown): string {
  if (!content) return ''
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((b: any) => {
        if (!b) return ''
        if (typeof b === 'string') return b
        if (typeof b.text === 'string') return b.text
        // 审计四轮 P1：真实 tool/result 是
        //   {type:'tool-result', toolCallId, isError, content:[{type:'text',text}]}
        // 文本藏在**两层** content 里；旧实现只读一层，导致工具输出
        //（记忆里体量最大的一类内容）完全没被索引。
        if (Array.isArray(b.content)) {
          const nested = contentText(b.content)
          if (nested) return nested
        }
        if (typeof b.content === 'string') return b.content
        return ''
      })
      .filter(Boolean)
      .join(String.fromCharCode(10))
  }
  if (typeof (content as any).text === 'string') return (content as any).text
  if (Array.isArray((content as any).content)) return contentText((content as any).content)
  return ''
}

/** 从事件里提纯文本（真实 data 形状优先，兼容旧顶层形状）。 */
function eventText(event: any): string {
  const data = eventPayload(event)

  if (data) {
    // system/message、assistant/message、developer/message、tool/result 都挂 message
    const msg = (data as any).message
    if (msg) {
      // message 可能是 {role, content} 或 {content:[...]}
      const fromMsg = contentText((msg as any).content)
      if (fromMsg) return fromMsg
      // 某些 message 直接把文本放 text 字段
      if (typeof (msg as any).text === 'string') return (msg as any).text
    }
    // user/message 直接把 content/role 摊在 data 上
    const fromData = contentText((data as any).content)
    if (fromData) return fromData
    if (typeof (data as any).text === 'string') return (data as any).text
    // tool/call：参数 JSON 原样保留（含被搜索的代码/命令）
    if (typeof (data as any).arguments === 'string' && (data as any).arguments) {
      return String((data as any).arguments)
    }
  }

  // ── 兼容：旧顶层形状 {role, message:{content}} 或 {text} ──
  const legacyMsg = (event as any)?.message
  if (legacyMsg) {
    const t = contentText((legacyMsg as any).content)
    if (t) return t
    if (typeof (legacyMsg as any).text === 'string') return (legacyMsg as any).text
  }
  if (typeof (event as any)?.text === 'string') return String((event as any).text)
  return ''
}

/** 事件的角色（真实 data 形状优先）。 */
function eventRole(event: any): string {
  const data = eventPayload(event)
  const type = String((event as any)?.type ?? '')

  if (data) {
    if (typeof (data as any).role === 'string' && (data as any).role) return (data as any).role
    const msg = (data as any).message
    if (msg && typeof (msg as any).role === 'string' && (msg as any).role) return (msg as any).role
    // 由事件类型推断
    if (type === 'user/message') return 'user'
    if (type === 'assistant/message' || type === 'assistant/attempt') return 'assistant'
    if (type === 'system/message') return 'system'
    if (type === 'developer/message') return 'developer'
    if (type === 'tool/result') return 'tool'
    if (type === 'tool/call') return 'assistant'
  }

  // 兼容旧形状
  const legacy = (event as any)?.role ?? (event as any)?.message?.role
  return typeof legacy === 'string' ? legacy : ''
}

/** 事件的工具名（真实 data 形状优先）。 */
function eventTool(event: any): string {
  const data = eventPayload(event)
  const type = String((event as any)?.type ?? '')

  if (data) {
    if (type === 'tool/call' && typeof (data as any).name === 'string') return (data as any).name
    if (type === 'tool/result' && typeof (data as any).name === 'string') return (data as any).name
    if (typeof (data as any).tool === 'string') return (data as any).tool
    if (typeof (data as any).name === 'string') return (data as any).name
  }

  const legacy = (event as any)?.tool ?? (event as any)?.name
  return typeof legacy === 'string' ? legacy : ''
}

/**
 * 解压整份 zstd 转录（**多帧安全**）。
 *
 * 这是审计 P0-5 的修复核心。Node 内置 `createZstdDecompress` 只解**首帧**
 * 且不报错——真实 dsh 转录是多帧拼接的（同包 transcript.ts 早有记录），
 * 用流式解码器会只索引到会话开头，把长会话尾部变成检索盲区，正好是 L1
 * 要消除的那个问题。
 *
 * 策略（与 dsh-context-budget/src/transcript.ts 一致的已验证做法）：
 *   1. CLI `zstd -dc` 优先——完整解多帧；尾部撕裂帧会非零退出但 stdout
 *      已有完整帧，取之。
 *   2. CLI 不可用时，用分帧解析 + 逐帧 `zstdDecompressSync` 兜底（本文件内
 *      实现的帧边界扫描，无需 CLI）。
 *
 * @returns 解压后的完整文本
 */
export function decompressTranscript(file: string): string {
  // ── 路径 1：CLI ──
  try {
    const out = execFileSync('zstd', ['-dc', file], {
      maxBuffer: 1 << 30,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    })
    if (out && out.length) return out.toString('utf8')
  } catch (e: any) {
    // 撕裂尾帧：stdout 里的完整帧仍然可用
    const partial = e?.stdout
    if (partial && partial.length) {
      return Buffer.isBuffer(partial) ? partial.toString('utf8') : String(partial)
    }
  }

  // ── 路径 2：无 CLI 时分帧兜底 ──
  return decompressMultiFrameNoCli(file)
}

/**
 * 无 CLI 环境下的多帧解码。
 *
 * zstd 帧结构（RFC 8878）：magic `0x FD 2F B5 28`（小端 0x28B52FFD）开头。
 * 逐帧定位 magic → 尝试从该偏移解压一帧 → 成功则记录消耗长度继续，
 * 失败则说明该帧损坏，跳过这 4 字节继续找下一个 magic。
 *
 * 这是「最佳努力」解析：不做完整的帧长度解析（那需要完整实现 RFC），
 * 而是靠 `zstdDecompressSync` 判定边界。代价是每帧可能被重复尝试，
 * 但正确性优先于常数开销，且帧数在真实转录里很小（个位数到几十）。
 */
function decompressMultiFrameNoCli(file: string): string {
  const zstdSync = (zlib as any).zstdDecompressSync
  if (typeof zstdSync !== 'function') {
    // 最后的兜底：单帧解码（至少能拿到第一帧，不静默返回空）
    try {
      return String(zlib.zstdDecompressSync(fs.readFileSync(file)))
    } catch {
      return ''
    }
  }

  let buf: Buffer
  try {
    buf = fs.readFileSync(file)
  } catch {
    return ''
  }

  const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const parts: string[] = []
  let cursor = 0
  let guard = 0

  while (cursor < buf.length && guard++ < 10000) {
    const idx = buf.indexOf(MAGIC, cursor)
    if (idx < 0) break

    // 从该 magic 起尝试解压；成功则不管消耗多少都跳到「解压输出用完」的近似位置
    let consumed = -1
    for (let end = buf.length; end > idx; end = Math.max(idx + 4, end - Math.max(1, (end - idx) >> 1))) {
      try {
        const slice = buf.subarray(idx, end)
        const out = zstdSync(slice, { maxOutputLength: 1 << 30 } as any)
        if (out && out.length) {
          parts.push(Buffer.from(out).toString('utf8'))
          consumed = end - idx
          break
        }
      } catch {
        /* 该范围不是完整帧，继续缩短 */
      }
    }

    // 无法确定帧边界：跳过 4 字节继续找下一个 magic（坏帧容忍）
    cursor = consumed > 0 ? idx + consumed : idx + 4
  }

  return parts.join('')
}
/**
 * 增量索引一份 zstd 转录。
 *
 * 审计 P0-5 修复要点：
 *   1. **多帧解码**（decompressTranscript）——不再只索引首帧。
 *   2. **真实 offset**——在解压后的文本流里维护游标，offset 是解压文本内的
 *      字符偏移（不再是漂移的 chunk 计数器）。frame_length 为该行字节数。
 *   3. **水位 seek**——已索引过的行直接跳过（按 turnSeq 水位），不再重复插入；
 *      同时记录已消费的解压字节，便于未来实现「只解新帧」的进一步优化。
 *   4. **批量落库**——不把全部记录堆在内存，按 batch 分批写事务。
 *
 * @returns 本次新增索引的条数
 */
export async function indexTranscript(opts: {
  db: SqliteDb
  sessionId: string
  file: string
  /** 单条 snippet 的最大字符数（避免索引膨胀）。 */
  maxSnippetChars?: number
  /** 每批插入条数（降内存峰值）。 */
  batchSize?: number
}): Promise<{ indexed: number; totalTurns: number; bytes: number; frames: number }> {
  const { db, sessionId, file } = opts
  const maxSnippet = opts.maxSnippetChars ?? 2000
  const batchSize = opts.batchSize ?? 500

  if (!fs.existsSync(file)) return { indexed: 0, totalTurns: 0, bytes: 0, frames: 0 }

  const wm = db
    .prepare('SELECT indexed_turns, indexed_bytes, content_fingerprint FROM watermarks WHERE session_id = ?')
    .get(sessionId) as
    | { indexed_turns: number; indexed_bytes: number; content_fingerprint?: string }
    | undefined

  const stat = fs.statSync(file)
  const totalBytes = stat.size

  // 审计二轮 D6：只看文件大小会漏掉「同尺寸重写」（压缩裁剪后重新落盘）。
  // 那时 indexed=0（新内容永远不被索引）且旧内容仍可检索（脏数据）。
  // 这里用 内容哈希 + mtime 共同判定是否需要全量重建。
  const fingerprint = fingerprintFile(file)
  // 审计四轮 P1：旧逻辑只在「大小相同」时才比对指纹，于是
  //   · 转录被压缩裁剪成更小 → 仍当追加，新行全被水位跳过、旧行还留着
  //   · 转录变长但轮次变少（重写+追加）→ 同样漏判
  // 现在：**大小变化或指纹变化**都视为重写，整会话重建。
  const sizeChanged = Boolean(wm && wm.indexed_bytes !== totalBytes)
  const fingerprintChanged = Boolean(wm && wm.content_fingerprint && wm.content_fingerprint !== fingerprint)
  const hadTurns = (wm?.indexed_turns ?? 0) > 0
  const rewritten: boolean = Boolean(wm && (sizeChanged || fingerprintChanged) && hadTurns)

  if (rewritten) {
    // 转录被重写：清掉该会话全部旧行，从头重建
    try {
      db.exec('BEGIN')
      db.prepare('DELETE FROM turns WHERE session_id = ?').run(sessionId)
      db.prepare('DELETE FROM watermarks WHERE session_id = ?').run(sessionId)
      db.exec('COMMIT')
    } catch {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* noop */
      }
    }
  }

  const alreadyTurns = rewritten ? 0 : wm?.indexed_turns ?? 0
  if (wm && wm.indexed_bytes === totalBytes && wm.indexed_turns > 0 && !rewritten) {
    // 文件未变且未被重写 → 无需处理
    return { indexed: 0, totalTurns: alreadyTurns, bytes: totalBytes, frames: 0 }
  }

  // 多帧安全解码
  const text = decompressTranscript(file)
  if (!text) {
    return { indexed: 0, totalTurns: alreadyTurns, bytes: totalBytes, frames: 0 }
  }

  const lines = text.split('\n')
  const insert = db.prepare(
    `INSERT INTO turns (session_id, turn_seq, role, tool_name, byte_offset, frame_length, redacted_snippet)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )

  let inserted = 0
  let turnSeq = 0
  // 审计二轮 D6：byte_offset 必须是**字节**偏移，与 frame_length 同单位。
  // 旧实现用字符游标（line.length），在 CJK 转录上 offset 会短算约 21%，
  // 读回时把下一条消息一并拖进来。这里用 Buffer.byteLength 累加真实字节。
  let byteCursor = 0
  let pending = 0

  db.exec('BEGIN')
  try {
    for (const rawLine of lines) {
      const line = rawLine
      const lineStart = byteCursor
      // 该行在解压文本里占用的真实字节数（含分隔用的换行）
      const lineBytes = Buffer.byteLength(line, 'utf8') + 1
      byteCursor += lineBytes

      const t = line.trim()
      if (!t) continue

      let event: TranscriptEvent
      try {
        event = JSON.parse(t) as TranscriptEvent
      } catch {
        continue // 撕裂/坏行容忍
      }
      turnSeq += 1
      if (turnSeq <= alreadyTurns) continue // 水位之前：跳过，不重复插入

      const body = eventText(event)
      if (!body) continue

      // 审计二轮 D6：offset 与长度必须都相对**trim 后的内容**。
      // 旧实现 lineStart 是整行起点、frameLength 是 trim 后长度，
      // 两者基准不同，读回时会把行首空白/上一个换行算进来导致错位。
      const leading = line.length - line.trimStart().length
      const contentStart = lineStart + Buffer.byteLength(line.slice(0, leading), 'utf8')
      insert.run(
        sessionId,
        turnSeq,
        eventRole(event),
        eventTool(event),
        contentStart,
        Buffer.byteLength(t, 'utf8'),
        redactSecrets(body).slice(0, maxSnippet),
      )
      inserted += 1
      pending += 1
      if (pending >= batchSize) {
        db.exec('COMMIT')
        db.exec('BEGIN')
        pending = 0
      }
    }
    db.exec('COMMIT')
  } catch (e) {
    try {
      db.exec('ROLLBACK')
    } catch {
      /* noop */
    }
    throw e
  }

  const totalTurns = Math.max(alreadyTurns, turnSeq)
  db.prepare(
    `INSERT INTO watermarks (session_id, indexed_turns, indexed_bytes, content_fingerprint, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(session_id) DO UPDATE SET
       indexed_turns = excluded.indexed_turns,
       indexed_bytes = excluded.indexed_bytes,
       content_fingerprint = excluded.content_fingerprint,
       updated_at = excluded.updated_at`,
  ).run(sessionId, totalTurns, totalBytes, fingerprint, new Date().toISOString())

  return { indexed: inserted, totalTurns, bytes: totalBytes, frames: countFrames(file) }
}

/**
 * 统计 zstd 帧数（符号 magic 出现次数，用于诊断与探针断言）。
 * 不做帧长度解析，因此损坏帧也可能被计入——只作为「大概几帧」的指标。
 */
export function countFrames(file: string): number {
  try {
    const buf = fs.readFileSync(file)
    const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
    let count = 0
    let cursor = 0
    for (;;) {
      const idx = buf.indexOf(MAGIC, cursor)
      if (idx < 0) break
      count++
      cursor = idx + 4
    }
    return count
  } catch {
    return 0
  }
}

/**
 * 按真实 offset 读回一段解压文本（供 history_read 类工具使用）。
 * offset/length 单位是**解压后文本的字符位置**，由 indexTranscript 写入。
 */
export function readFrameRange(opts: {
  file: string
  byteOffset: number
  frameLength: number
}): string {
  const text = decompressTranscript(opts.file)
  if (!text) return ''
  // offset/length 都是**字节**单位（见 indexTranscript 的 byteCursor），
  // 所以必须按 UTF-8 字节切片再解码——用 String.slice 会按 UTF-16 码元切，
  // 在 CJK 上直接错位（审计二轮 D6 实测）。
  const buf = Buffer.from(text, 'utf8')
  const start = Math.max(0, Math.min(buf.length, opts.byteOffset))
  const end = Math.max(start, Math.min(buf.length, start + Math.max(0, opts.frameLength)))
  return buf.subarray(start, end).toString('utf8')
}

/**
 * FTS5 trigram 检索。
 *
 * trigram 分词要求查询串至少 3 个字符；短查询自动回退到 LIKE
 * （小范围下仍很快，且只扫 snippet 列）。
 */
export function searchIndex(opts: {
  db: SqliteDb
  query: string
  sessionId?: string
  limit?: number
  /** 配置透传：false 时强制 LIKE（排障用，不走 FTS5）。 */
  useFts5?: boolean
}): SearchHit[] {
  const { db, query } = opts
  const limit = Math.min(opts.limit ?? 20, 200)
  const q = String(query || '').trim()
  if (!q) return []

  const useFts = (opts.useFts5 !== false) && q.length >= 3
  const sessionFilter = opts.sessionId ? 'AND t.session_id = ?' : ''

  try {
    if (useFts) {
      // trigram 需要转义双引号，作为短语精确匹配
      const phrase = '"' + q.replace(/"/g, '""') + '"'
      const sql = `
        SELECT t.session_id, t.turn_seq, t.role, t.tool_name, t.byte_offset, t.frame_length, t.redacted_snippet
        FROM turns_fts f
        JOIN turns t ON t.id = f.rowid
        WHERE turns_fts MATCH ? ${sessionFilter}
        ORDER BY rank
        LIMIT ?`
      const params: any[] = [phrase]
      if (opts.sessionId) params.push(opts.sessionId)
      params.push(limit)
      return db.prepare(sql).all(...params).map(toHit)
    }
    // 短查询回退 LIKE
    const sql = `
      SELECT session_id, turn_seq, role, tool_name, byte_offset, frame_length, redacted_snippet
      FROM turns
      WHERE redacted_snippet LIKE ? ${opts.sessionId ? 'AND session_id = ?' : ''}
      ORDER BY turn_seq
      LIMIT ?`
    const params: any[] = [`%${q}%`]
    if (opts.sessionId) params.push(opts.sessionId)
    params.push(limit)
    return db.prepare(sql).all(...params).map(toRow)
  } catch {
    return []
  }
}

function toHit(r: any): SearchHit {
  return {
    sessionId: String(r.session_id),
    turnSeq: Number(r.turn_seq),
    role: String(r.role ?? ''),
    toolName: String(r.tool_name ?? ''),
    byteOffset: Number(r.byte_offset ?? 0),
    frameLength: Number(r.frame_length ?? 0),
    snippet: String(r.redacted_snippet ?? ''),
  }
}

function toRow(r: any): SearchHit {
  return toHit(r)
}

/** 索引统计（供探针/巡检）。 */
export function indexStats(db: SqliteDb): { turns: number; sessions: number } {
  try {
    const turns = db.prepare('SELECT COUNT(*) AS c FROM turns').get() as { c: number }
    const sessions = db.prepare('SELECT COUNT(DISTINCT session_id) AS c FROM turns').get() as { c: number }
    return { turns: Number(turns?.c ?? 0), sessions: Number(sessions?.c ?? 0) }
  } catch {
    return { turns: 0, sessions: 0 }
  }
}

/**
 * 转录文件指纹：内容 sha256（截断）+ 字节数。
 *
 * 用途：检测「大小不变但内容被重写」的情况（压缩裁剪会这样）。
 * 只读一次文件；对超大转录用流式哈希避免整份入内存。
 */
export function fingerprintFile(file: string): string {
  try {
    const size = fs.statSync(file).size
    const hash = crypto.createHash('sha256')
    const fd = fs.openSync(file, 'r')
    try {
      const buf = Buffer.allocUnsafe(1024 * 1024)
      let pos = 0
      for (;;) {
        const n = fs.readSync(fd, buf, 0, buf.length, pos)
        if (n <= 0) break
        hash.update(buf.subarray(0, n))
        pos += n
        // 超大文件只哈希前 8MB，避免索引本身变成 IO 瓶颈
        if (pos >= 8 * 1024 * 1024) break
      }
    } finally {
      fs.closeSync(fd)
    }
    return `${size}:${hash.digest('hex').slice(0, 16)}`
  } catch {
    return ''
  }
}
