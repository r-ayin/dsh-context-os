/**
 * L2 预测性笔记：YAML frontmatter 解析 + 读时惰性陈旧检测。
 *
 * 每条笔记是一个 markdown 文件，头部为严格 frontmatter：
 *
 *   ---
 *   id: rule-compaction-shrink-check
 *   status: verified            # candidate | unconfirmed | verified | superseded | revoked
 *   evidence: ["sess_042#t18"]  # 指向不可变 L1 转录的锚点
 *   volatility: medium          # low | medium | high（控制 Dreaming 节奏）
 *   watched_files:
 *     - path: "src/index.ts"
 *       sha256: "e3b0c442..."
 *   last_verified: "2026-11-26"
 *   ---
 *   Rule: ...
 *   Trap Warning: ...
 *
 * 读时校验（关键设计）：当 agent 读一条带 watched_files 的笔记时，
 * 确定性重算这些文件的 sha256；任一不符就在正文前插入 [STALE_WARNING]，
 * 但不阻塞读取——解决「会话外被静默改代码」的盲区。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export type NoteStatus = 'candidate' | 'unconfirmed' | 'verified' | 'superseded' | 'revoked'
export type Volatility = 'low' | 'medium' | 'high'

export interface WatchedFile {
  path: string
  sha256: string
}

export interface NoteFrontmatter {
  id: string
  status: NoteStatus
  evidence: string[]
  volatility: Volatility
  watched_files?: WatchedFile[]
  last_verified?: string
  [k: string]: unknown
}

export interface ParsedNote {
  frontmatter: NoteFrontmatter
  body: string
  file: string
  /** 解析失败时的原因（frontmatter 缺字段/格式坏）。 */
  error?: string
}

const VALID_STATUS: NoteStatus[] = ['candidate', 'unconfirmed', 'verified', 'superseded', 'revoked']
const VALID_VOLATILITY: Volatility[] = ['low', 'medium', 'high']

/**
 * 极简 YAML frontmatter 解析器。
 *
 * 不引入 yaml 依赖的理由：格式是我们自己写死的子集（标量 + 字符串数组 +
 * 对象数组），自解析可完全控制容错行为，且避免第三方解析器对 `!!js` 标签
 * 之类的意外（此前实测 js-yaml 会卡死）。
 */
export function parseNote(file: string, raw: string): ParsedNote {
  const empty: ParsedNote = {
    frontmatter: { id: '', status: 'candidate', evidence: [], volatility: 'medium' },
    body: '',
    file,
    error: 'missing frontmatter',
  }
  if (!raw.startsWith('---')) return { ...empty, body: raw }

  const end = raw.indexOf('\n---', 3)
  if (end < 0) return { ...empty, body: raw }

  const header = raw.slice(3, end).trim()
  const body = raw.slice(end + 4).replace(/^\n/, '')

  const fm: Record<string, unknown> = {}
  const lines = header.split('\n')
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) {
      i++
      continue
    }
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line)
    if (!m) {
      i++
      continue
    }
    const key = m[1]
    const valueRaw = m[2].trim()

    // 对象数组（watched_files 等）
    if (valueRaw === '') {
      const arr: any[] = []
      i++
      while (i < lines.length) {
        const l = lines[i]
        const itemMatch = /^\s*-\s*(.*)$/.exec(l)
        if (!itemMatch) break
        const itemBody = itemMatch[1].trim()
        // "- key: value" 形态
        const kv = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(itemBody)
        if (kv) {
          const obj: Record<string, string> = {}
          obj[kv[1]] = stripQuotes(kv[2].trim())
          i++
          // 后续缩进的兄弟键
          while (i < lines.length) {
            const sib = /^\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(lines[i])
            if (!sib) break
            obj[sib[1]] = stripQuotes(sib[2].trim())
            i++
          }
          arr.push(obj)
        } else {
          arr.push(stripQuotes(itemBody))
          i++
        }
      }
      fm[key] = arr
      continue
    }

    // 行内数组
    if (valueRaw.startsWith('[') && valueRaw.endsWith(']')) {
      const inner = valueRaw.slice(1, -1).trim()
      fm[key] = inner
        ? inner.split(',').map((s) => stripQuotes(s.trim())).filter(Boolean)
        : []
      i++
      continue
    }

    fm[key] = stripQuotes(valueRaw)
    i++
  }

  const status = VALID_STATUS.includes(fm.status as NoteStatus) ? (fm.status as NoteStatus) : 'candidate'
  const volatility = VALID_VOLATILITY.includes(fm.volatility as Volatility)
    ? (fm.volatility as Volatility)
    : 'medium'

  const frontmatter: NoteFrontmatter = {
    ...fm,
    id: String(fm.id ?? path.basename(file, '.md')),
    status,
    evidence: Array.isArray(fm.evidence) ? (fm.evidence as string[]) : [],
    volatility,
    watched_files: Array.isArray(fm.watched_files) ? (fm.watched_files as WatchedFile[]) : undefined,
  }

  return { frontmatter, body, file }
}

function stripQuotes(s: string): string {
  const t = s.trim()
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1)
  }
  return t
}

/** 序列化回带 frontmatter 的 markdown。 */
export function serializeNote(fm: NoteFrontmatter, body: string): string {
  const lines: string[] = ['---']
  lines.push(`id: ${fm.id}`)
  lines.push(`status: ${fm.status}`)
  lines.push(`evidence: [${(fm.evidence || []).map((e) => JSON.stringify(e)).join(', ')}]`)
  lines.push(`volatility: ${fm.volatility}`)
  if (fm.last_verified) lines.push(`last_verified: "${fm.last_verified}"`)
  if (fm.watched_files?.length) {
    lines.push('watched_files:')
    for (const w of fm.watched_files) {
      lines.push(`  - path: "${w.path}"`)
      lines.push(`    sha256: "${w.sha256}"`)
    }
  }
  lines.push('---')
  return lines.join('\n') + '\n' + body.trim() + '\n'
}

/** 计算文件 sha256；文件不存在返回空串。 */
export function fileSha256(file: string): string {
  try {
    const buf = fs.readFileSync(file)
    return crypto.createHash('sha256').update(buf).digest('hex')
  } catch {
    return ''
  }
}

export interface StaleReport {
  stale: boolean
  warnings: string[]
}

/**
 * 读时惰性陈旧检测。
 *
 * 对每个 watched_file 重算 sha256；不符即警告。文件被删也报警
 * （删除同样意味着笔记描述的状态已失效）。
 */
export function checkStale(note: ParsedNote, workspaceRoot: string): StaleReport {
  const warnings: string[] = []
  const watched = note.frontmatter.watched_files
  if (!watched?.length) return { stale: false, warnings }

  for (const w of watched) {
    if (!w || !w.path) continue
    const abs = path.isAbsolute(w.path) ? w.path : path.join(workspaceRoot, w.path)
    const actual = fileSha256(abs)
    if (!actual) {
      warnings.push(`watched file missing: ${w.path}`)
      continue
    }
    if (w.sha256 && actual !== w.sha256) {
      warnings.push(`watched file modified: ${w.path} (expected ${w.sha256.slice(0, 12)}…, now ${actual.slice(0, 12)}…)`)
    }
  }
  return { stale: warnings.length > 0, warnings }
}

/** 把陈旧警告前置到正文（不阻塞读取）。 */
export function renderNoteWithStale(note: ParsedNote, report: StaleReport): string {
  const head = note.frontmatter
  const meta = `[${head.status}/${head.volatility}] ${head.id}` + (head.last_verified ? ` · last_verified ${head.last_verified}` : '')
  const warn = report.stale
    ? `[STALE_WARNING: watched file modified since last verification — re-verify before trusting]\n` +
      report.warnings.map((w) => `  · ${w}`).join('\n') +
      '\n'
    : ''
  return `${meta}\n${warn}\n${note.body}`.trim()
}

// ───────────────────────── 反膨胀软门禁 ─────────────────────────

export interface BloatReport {
  fileCount: number
  oversizedFiles: { file: string; bytes: number }[]
  warn: boolean
  messages: string[]
}

/**
 * 笔记目录膨胀软门禁。
 *
 * 触发条件（对应规格 §2.2 的「413 文件预防」）：
 *   · 活跃笔记 > 50 个文件
 *   · 单条笔记 > 8KB
 * 只警告不阻断——真正的合并由 Dreaming 执行。
 */
export function checkNoteBloat(notesDir: string, opts?: { maxFiles?: number; maxBytes?: number }): BloatReport {
  const maxFiles = opts?.maxFiles ?? 50
  const maxBytes = opts?.maxBytes ?? 8192
  const messages: string[] = []
  let fileCount = 0
  const oversizedFiles: { file: string; bytes: number }[] = []

  let entries: fs.Dirent[] = []
  try {
    entries = fs.readdirSync(notesDir, { withFileTypes: true })
  } catch {
    return { fileCount: 0, oversizedFiles, warn: false, messages }
  }

  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.md')) continue
    fileCount++
    const full = path.join(notesDir, e.name)
    try {
      const size = fs.statSync(full).size
      if (size > maxBytes) oversizedFiles.push({ file: e.name, bytes: size })
    } catch {
      /* 读不到就跳过 */
    }
  }

  if (fileCount > maxFiles) {
    messages.push(`笔记文件数 ${fileCount} 超过软上限 ${maxFiles}：请合并同类笔记而非继续新增。`)
  }
  for (const o of oversizedFiles) {
    messages.push(`笔记 ${o.file} 体积 ${o.bytes}B 超过 ${maxBytes}B：请拆分为规则条款而非堆事件日志。`)
  }

  return { fileCount, oversizedFiles, warn: messages.length > 0, messages }
}

/** 读一条笔记文件（含陈旧检测）。 */
export function readNote(file: string, workspaceRoot: string): { text: string; note: ParsedNote; stale: StaleReport } {
  const raw = fs.readFileSync(file, 'utf8')
  const note = parseNote(file, raw)
  const stale = checkStale(note, workspaceRoot)
  return { text: renderNoteWithStale(note, stale), note, stale }
}

/** 列出笔记目录下所有 .md 文件（排序稳定）。 */
export function listNotes(notesDir: string): string[] {
  try {
    return fs
      .readdirSync(notesDir)
      .filter((n) => n.endsWith('.md'))
      .sort()
      .map((n) => path.join(notesDir, n))
  } catch {
    return []
  }
}
