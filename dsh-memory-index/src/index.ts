/**
 * @dsh-external/dsh-memory-index — L1 索引器 + L2 预测性笔记 + L4 预载治理器。
 *
 * 与压缩隔离组完全解耦（不挂进 compaction realm）：这条是**离线冷路径**，
 * 只读 L1 真相源、维护派生索引，绝不参与在线换窗决策，因此不会与换窗锁竞争。
 *
 * 职责边界：
 *   L1  不可变 zstd 转录 + SQLite FTS5(trigram) 流式增量索引（打破 80MB 天花板）
 *   L2  frontmatter 笔记 + watched_files 读时 sha256 陈旧检测 + 反膨胀软门禁
 *   L4  index.md 硬上限（100 行 / 4KB）+ 窗口边界冻结装载
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ensureSchema,
  indexStats,
  indexTranscript,
  openDatabase,
  searchIndex,
  type SqliteDb,
} from './l1.js'
import {
  checkNoteBloat,
  listNotes,
  readNote,
  type ParsedNote,
} from './l2.js'
import {
  checkL4Budget,
  FrozenIndexLoader,
  indexStatus,
  L4_MAX_BYTES,
  L4_MAX_LINES,
  parseIndex,
  truncateToL4Budget,
} from './l4.js'
import { redactSecrets, findSecretFindings } from './redact.js'

export const name = '@dsh-external/dsh-memory-index'

/** 只依赖工具与 systemPrompt；不 inject compaction（离线路径不碰引擎）。 */
export const inject = ['tools', 'systemPrompt']

export interface Config {
  enabled: boolean
  /** memory 根目录（L1 索引 / L2 笔记 / L4 index 都在其下）。 */
  memoryDir: string
  /** 是否启用 FTS5 trigram（关掉则退化为 LIKE，仅用于排障）。 */
  fts5Trigram: boolean
  /** L4 硬上限。 */
  l4MaxLines: number
  l4MaxBytes: number
  /** 是否启用读时陈旧检测。 */
  enableReadTimeStaleCheck: boolean
  /** 反膨胀：笔记文件数软上限。 */
  maxNoteFiles: number
  /** 反膨胀：单条笔记字节软上限。 */
  maxNoteBytes: number
}

export const Config = z.object({
  enabled: z.boolean().default(true),
  memoryDir: z.string().default(''),
  fts5Trigram: z.boolean().default(true),
  l4MaxLines: z.number().default(L4_MAX_LINES),
  l4MaxBytes: z.number().default(L4_MAX_BYTES),
  enableReadTimeStaleCheck: z.boolean().default(true),
  maxNoteFiles: z.number().default(50),
  maxNoteBytes: z.number().default(8192),
})

/** 解析 memory 根目录（默认 ~/.dsh/memory）。 */
export function resolveMemoryDir(configured: string): string {
  if (configured && configured.trim()) return configured.trim()
  return path.join(os.homedir(), '.dsh', 'memory')
}

export interface MemoryPaths {
  root: string
  l1Db: string
  notes: string
  wiki: string
  index: string
  staging: string
  snapshots: string
  dreamCheckpoint: string
}

export function resolvePaths(root: string): MemoryPaths {
  return {
    root,
    l1Db: path.join(root, 'l1_index.sqlite'),
    notes: path.join(root, 'notes'),
    wiki: path.join(root, 'wiki'),
    index: path.join(root, 'index.md'),
    staging: path.join(root, '.staging'),
    snapshots: path.join(root, '.snapshots'),
    dreamCheckpoint: path.join(root, 'dream_checkpoint.json'),
  }
}

/** 惰性持有 db（首次工具调用才打开，避免影响宿主启动）。 */
let dbRef: SqliteDb | null = null
let dbPath = ''

function getDb(paths: MemoryPaths): SqliteDb {
  if (dbRef && dbPath === paths.l1Db) return dbRef
  if (dbRef) {
    try {
      dbRef.close()
    } catch {
      /* noop */
    }
  }
  dbRef = openDatabase(paths.l1Db)
  ensureSchema(dbRef)
  dbPath = paths.l1Db
  return dbRef
}

const strOutput = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: String(value) }],
}

/** 找到会话转录文件（与 context-budget 同约定）。 */
export function locateTranscript(sessionId: string): string | null {
  const base = path.join(os.homedir(), '.dsh', 'sessions')
  const safeId = String(sessionId || '').replace(/[^A-Za-z0-9_.-]/g, '_')
  const candidates = [
    path.join(base, `${safeId}.jsonl.zstd`),
    path.join(base, `session-${safeId}.jsonl.zstd`),
  ]
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c
    } catch {
      /* noop */
    }
  }
  // 浅层递归查找（限制深度，避免全盘扫）
  try {
    for (const group of fs.readdirSync(base)) {
      const dir = path.join(base, group)
      let st: fs.Stats
      try {
        st = fs.statSync(dir)
      } catch {
        continue
      }
      if (!st.isDirectory()) continue
      const direct = path.join(dir, `${safeId}.jsonl.zstd`)
      if (fs.existsSync(direct)) return direct
      try {
        for (const sub of fs.readdirSync(dir)) {
          const p = path.join(dir, sub, 'session.v4.jsonl.zstd')
          if (fs.existsSync(p) && sub.includes(safeId.slice(0, 8))) return p
          const p2 = path.join(dir, sub, `${safeId}.jsonl.zstd`)
          if (fs.existsSync(p2)) return p2
        }
      } catch {
        /* noop */
      }
    }
  } catch {
    /* noop */
  }
  return null
}

export function apply(ctx: Context, config: Config): void {
  if (!config.enabled) return
  const anyCtx = ctx as any
  const paths = resolvePaths(resolveMemoryDir(config.memoryDir))

  // 审计 P0-4 修复：**每个会话一个 loader**。
  // 旧实现是 host 级单例，任何会话的换窗都会推进共享 loader，
  // 从而在其它会话的窗口中途改写它们已冻结的前缀（KV 缓存全灭）。
  const loaders = new Map<string, FrozenIndexLoader>()

  const loaderFor = (sessionId: string): FrozenIndexLoader => {
    let l = loaders.get(sessionId)
    if (!l) {
      l = new FrozenIndexLoader(paths.index)
      loaders.set(sessionId, l)
    }
    return l
  }

  // ── L4 注入：按会话独立冻结，注入前做预算校验 ──
  ctx.effect(
    () =>
      anyCtx.systemPrompt?.context?.({
        name: 'memory-l4-index',
        order: 90,
        text: (c: any) => {
          try {
            const sessionId = String(c?.agent?.session?.id ?? '')
            if (!sessionId) return ''
            const loader = loaderFor(sessionId)

            // 审计二轮 D4：代际对齐必须是**一次到位**，不能在渲染循环里追代。
            // 旧实现 advanceWindow() 每次只 +1，而 notes 里的 epoch 可能是 N，
            // 于是需要 N 次渲染才追上 —— 期间注入前缀反复变化，把 KV 缓存打碎。
            //
            // 现在的语义：
            //   · 首次渲染 → baselineEpoch(N) 直接对齐基线（不重读盘）
            //   · 之后只有观察到**更大**的 N 才换一次（一次跳到 N）
            const ownEpoch = readCompactionCount(sessionId)
            const seen = loader.meta()
            if (!seen.frozen) {
              loader.baselineEpoch(ownEpoch)
            } else if (ownEpoch > seen.windowEpoch) {
              loader.advanceWindow(ownEpoch)
            }

            let idx = loader.current()
            if (!idx.trim()) return ''

            // 审计八轮 P0 后续：注入端此前完全不做脱敏，只做预算截断。
            // 任何绕过门禁进入 live index.md 的内容都会立刻进 system prompt。
            // 这里 fail-closed：注入前再跑一次脱敏（幂等，已干净的内容不变）。
            try {
              const cleaned = redactSecrets(idx)
              if (cleaned !== idx) {
                // 脱敏后替换注入内容（不改 loader 的冻结值——
                // 冻结值来自磁盘，污染时应当在做梦侧修，注入侧只保证不外泄）
                idx = cleaned
              }
            } catch {
              return '' // 脱敏失败则拒绝注入（fail closed）
            }

            // 注入预算校验 + 截断。头部两行的字节也必须计入预算，
            // 否则「合规的 4KB 索引 + 头部」会超出文档承诺的 4096 上限。
            const header =
              '[长期记忆索引 · 冻结于本窗口起点]\n' +
              '（跨会话架构规则请查下列目标；精确代码/报错请用 history_search）\n'
            const headerBytes = Buffer.byteLength(header, 'utf8')
            const bodyCap = Math.max(0, config.l4MaxBytes - headerBytes)
            if (!checkL4Budget(idx.trim(), { maxLines: config.l4MaxLines, maxBytes: bodyCap }).ok) {
              idx = truncateToL4Budget(idx.trim(), { maxLines: config.l4MaxLines, maxBytes: bodyCap })
            }

            const rendered = header + idx.trim()
            // 最终硬断言：整块注入内容（含头部）绝不超字节上限
            if (Buffer.byteLength(rendered, 'utf8') > config.l4MaxBytes) {
              return truncateToL4Budget(rendered, { maxBytes: config.l4MaxBytes })
            }
            return rendered
          } catch {
            return ''
          }
        },
      }),
    'dsh-memory-index: L4 frozen index provider',
  )

  // 会话结束时就地清理 loader，避免 Map 无界增长
  ctx.effect(
    () =>
      anyCtx.on?.('session/disposed', (payload: any) => {
        const id = String(payload?.session?.id ?? payload?.id ?? '')
        if (id) loaders.delete(id)
      }),
    'dsh-memory-index: L4 loader cleanup',
  )

  // ── 工具 1：索引会话转录（增量） ──
  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: '_dsh_external_memory_index_transcript',
          description:
            '增量索引一份会话转录到 L1 FTS5（只处理水位线之后的字节，不重读全量）。' +
            '索引后可跨会话检索任意长度的历史，不受 80MB 上限约束。',
          parameters: {
            session_id: { type: 'string', required: true, description: '会话 id' },
            file: { type: 'string', description: '可选：显式指定转录文件路径' },
          },
          output: strOutput,
          async execute(args: { session_id: string; file?: string }) {
            const file = args.file || locateTranscript(args.session_id)
            if (!file) return `未找到会话 ${args.session_id} 的转录文件`
            const db = getDb(paths)
            const r = await indexTranscript({ db, sessionId: args.session_id, file })
            const stats = indexStats(db)
            return (
              `索引完成：新增 ${r.indexed} 条，累计 ${r.totalTurns} 条（转录 ${r.bytes} 字节）。\n` +
              `全库：${stats.turns} 条 / ${stats.sessions} 个会话。`
            )
          },
        }),
      ),
    'dsh-memory-index: index transcript tool',
  )

  // ── 工具 2：跨会话检索（FTS5） ──
  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: '_dsh_external_memory_index_search',
          description:
            '跨会话检索 L1 索引（FTS5 trigram，中文子串可命中）。' +
            '返回命中轮次的 session/turn/偏移与脱敏片段；原文请用 history_search 按会话取。',
          parameters: {
            query: { type: 'string', required: true, description: '检索串（>=3 字符走 FTS5，更短走 LIKE）' },
            session_id: { type: 'string', description: '可选：限定单个会话' },
            limit: { type: 'integer', description: '最大命中数，默认 20，上限 200' },
          },
          output: strOutput,
          async execute(args: { query: string; session_id?: string; limit?: number }) {
            const db = getDb(paths)
            const hits = searchIndex({
              db,
              query: args.query,
              sessionId: args.session_id,
              limit: args.limit,
              // 配置真实生效：关掉 trigram 时强制走 LIKE（排障用）
              useFts5: config.fts5Trigram,
            })
            if (!hits.length) return `无命中（query="${args.query}"）`
            const lines = hits.map(
              (h, i) =>
                `#${i + 1} [${h.sessionId}#t${h.turnSeq}] ${h.role}${h.toolName ? '/' + h.toolName : ''} ` +
                `@${h.byteOffset}+${h.frameLength}\n  ${h.snippet.replace(/\s+/g, ' ').slice(0, 300)}`,
            )
            return `命中 ${hits.length} 条：\n` + lines.join('\n')
          },
        }),
      ),
    'dsh-memory-index: search index tool',
  )

  // ── 工具 3：读 L2 笔记（含读时陈旧检测） ──
  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: '_dsh_external_memory_index_note_read',
          description:
            '读一条 L2 笔记。带 watched_files 的笔记会重算这些文件的 sha256；' +
            '若已变动则在正文前插入 [STALE_WARNING]，但不会阻塞读取——请据警告决定是否重新验证。',
          parameters: {
            id: { type: 'string', description: '笔记 id（文件名去 .md）；省略则列出全部' },
            workspace_root: { type: 'string', description: '可选：解析相对 watched_files 的根目录' },
          },
          output: strOutput,
          async execute(args: { id?: string; workspace_root?: string }) {
            const root = args.workspace_root || process.cwd()
            if (!args.id) {
              const files = listNotes(paths.notes)
              if (!files.length) return `笔记目录为空：${paths.notes}`
              const bloat = checkNoteBloat(paths.notes, {
                maxFiles: config.maxNoteFiles,
                maxBytes: config.maxNoteBytes,
              })
              const lines = files.map((f) => `· ${path.basename(f, '.md')}`)
              const warn = bloat.warn ? '\n⚠ ' + bloat.messages.join('\n⚠ ') + '\n' : ''
              return `L2 笔记 ${files.length} 条（${paths.notes}）：\n${lines.join('\n')}${warn}`
            }
            const file = path.join(paths.notes, String(args.id).replace(/[^A-Za-z0-9_.-]/g, '_') + '.md')
            if (!fs.existsSync(file)) return `笔记不存在：${file}`
            if (config.enableReadTimeStaleCheck) {
              const { text } = readNote(file, root)
              return text
            }
            const raw = fs.readFileSync(file, 'utf8')
            return raw
          },
        }),
      ),
    'dsh-memory-index: read note tool',
  )

  // ── 工具 4：L4 索引状态（硬上限校验） ──
  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: '_dsh_external_memory_index_l4_status',
          description: `检查 L4 顶层索引是否满足硬上限（${config.l4MaxLines} 行 / ${config.l4MaxBytes} 字节），并列出已登记的条目。`,
          parameters: {},
          output: strOutput,
          async execute() {
            const st = indexStatus(paths.index, {
              maxLines: config.l4MaxLines,
              maxBytes: config.l4MaxBytes,
            })
            const content = fs.existsSync(paths.index) ? fs.readFileSync(paths.index, 'utf8') : ''
            const entries = parseIndex(content)
            // 按会话显示冻结状态（loader 已改为 per-session，审计 P0-4 修复）
            const frozenSessions = [...loaders.entries()].map(([sid, l]) => ({
              sessionId: sid,
              ...l.meta(),
            }))
            const lines = [
              `文件: ${paths.index}`,
              `存在: ${st.exists ? '是' : '否'}`,
              `行数: ${st.lines} / ${config.l4MaxLines}    字节: ${st.bytes} / ${config.l4MaxBytes}`,
              `预算: ${st.ok ? 'OK' : 'VIOLATED → ' + st.violations.join('; ')}`,
              `条目数: ${entries.length}`,
              `冻结会话数: ${frozenSessions.length}`,
            ]
            for (const f of frozenSessions.slice(0, 10)) {
              lines.push(`  · ${f.sessionId}: 窗口代 ${f.windowEpoch}（${f.frozen ? '已冻结' : '未装载'}）`)
            }
            if (entries.length) {
              lines.push('', '条目：')
              for (const e of entries.slice(0, 30)) {
                lines.push(`· [${e.topic}] ${e.invariant} -> ${e.target}`)
              }
            }
            return lines.join('\n')
          },
        }),
      ),
    'dsh-memory-index: l4 status tool',
  )

  // ── 工具 5：离线 Dreaming 前置密钥门禁自检 ──
  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: '_dsh_external_memory_index_redaction_selftest',
          description: '对任意文本跑确定性脱敏并回报是否仍有残留密钥。Dreaming 提交前必须为干净。',
          parameters: {
            text: { type: 'string', required: true, description: '待检测文本' },
          },
          output: strOutput,
          async execute(args: { text: string }) {
            const redacted = redactSecrets(args.text)
            const findings = findSecretFindings(redacted)
            return [
              `脱敏后长度: ${redacted.length}`,
              `残留检出: ${findings.length ? findings.join(', ') : '无（干净）'}`,
              '',
              redacted.slice(0, 1000),
            ].join('\n')
          },
        }),
      ),
    'dsh-memory-index: redaction selftest tool',
  )
}

/**
 * 读「**已完成**的换窗代际」。
 *
 * 审计三轮 P1 两个缺陷：
 *   a) 旧实现取所有 windowEpoch 字段的最大值，而 new_window 在**写交接记录时**
 *      就把 epoch 增到 max+1（换窗还没执行）。于是渲染时立刻看到更大 epoch
 *      → 同一窗口内前缀被改写；若换窗随后失败，窗口带着坏前缀继续。
 *   b) 被动阈值压缩（tag:'compaction'）写的笔记没有 windowEpoch 字段，
 *      于是永远停在 0，自动压缩后 L4 索引再也不刷新。
 *
 * 修正：
 *   · 只认「换窗已真正完成」的证据：tag='new-window' 且带 shadowed* 字段
 *     （realm 执行器成功时写），或 tag='handoff-consumed'。
 *   · 同时把被动压缩次数计入（tag='compaction' 的 compactions 字段），
 *     因为它确实换了上下文窗口。
 *   · **忽略** fresh-handoff（那只是意图）。
 */
function readCompactionCount(sessionId: string): number {
  const notesDir = path.join(os.homedir(), '.dsh', 'context-budget', 'notes')
  const safe = String(sessionId).replace(/[^A-Za-z0-9_.-]/g, '_')
  const file = path.join(notesDir, safe + '.jsonl')
  let raw = ''
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch {
    return 0
  }

  let maxEpoch = 0
  let maxCompactions = 0
  for (const line of raw.split(String.fromCharCode(10))) {
    const t = line.trim()
    if (!t) continue
    let e: any
    try {
      e = JSON.parse(t)
    } catch {
      continue
    }
    if (!e || typeof e !== 'object') continue

    // 意图记录：忽略（换窗还没发生）
    if (e.tag === 'fresh-handoff') continue

    // 已完成的换窗：realm 执行器成功时带 shadowedStart/shadowedEnd
    const completedRollover =
      e.tag === 'new-window' &&
      (typeof e.shadowedStart === 'number' || typeof e.shadowedEnd === 'number')
    if (completedRollover && typeof e.windowEpoch === 'number' && e.windowEpoch > maxEpoch) {
      maxEpoch = e.windowEpoch
    }

    // 交接被消费 = 该代际已走完
    if (e.tag === 'handoff-consumed' && typeof e.windowEpoch === 'number' && e.windowEpoch > maxEpoch) {
      maxEpoch = e.windowEpoch
    }

    // 被动阈值压缩：同样换了窗口
    if (e.tag === 'compaction' && typeof e.compactions === 'number') {
      if (e.compactions > maxCompactions) maxCompactions = e.compactions
    }
  }

  return Math.max(maxEpoch, maxCompactions)
}

/** 供探针/审计直接引用的导出面。 */
export { parseIndex, indexStatus, checkNoteBloat, readNote, searchIndex, indexTranscript, indexStats, redactSecrets }
export type { ParsedNote }
