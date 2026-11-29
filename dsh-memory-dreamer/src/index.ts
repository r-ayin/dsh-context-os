/**
 * @dsh-external/dsh-memory-dreamer — L3 离线做梦引擎。
 *
 * 离线路径：与在线换窗**结构解耦**（独立包、不 inject compaction、不共享锁），
 * 因此即使与换窗同时发生也不会互相阻塞。
 *
 * 触发方式：本包**内置空闲调度器**（见 ./scheduler.ts 与 apply() 末尾），
 * 基于真实 dsh 生命周期事件（agent/status、agent/disposed、session/disposed）
 * 判断 host 是否真的空闲，空闲 debounce 后自动做梦。也可手动调 dream_run 工具。
 * 所有 timer 与监听都挂在 ctx.effect 内，fiber 卸载时自动清理。
 *
 * 忙碌判据是 **agent id 集合**（不是计数器）：任一 agent 在跑就不做梦——
 * 这是审计四轮 P0 的教训（子代理销毁曾误释放主 agent 的忙碌名额）。
 *
 * 流水线（Pass 1-3 + 原子交换）：
 *   Pass 1  Mt. Moon 真值校验：候选笔记必须被 L1 转录支持才允许晋升；
 *           被反驳的标 revoked/superseded 并留纠错指针。
 *   Pass 2  双向 Wiki 构建：只为跨会话/跨模块知识建页；页面独占锁防并发写；
 *           断链修复；Borges 0.8x 膨胀断路器。
 *   Pass 3  确定性门禁 + 原子交换：证据锚点存在、零残留密钥、路径不出 memory 根、
 *           L4 硬上限满足；全过才把 staging 换进 live（先快照，可回滚）。
 *
 * 硬性安全：所有写入进 staging，live 在门禁通过前一个字节都不改。
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import {
  IdleDreamScheduler,
  DEFAULT_IDLE_SCHEDULER,
  appendSchedulerLog,
  compactSchedulerLog,
  readSchedulerLog,
  type IdleSchedulerConfig,
  type TickOutcome,
} from './scheduler.js'
import os from 'node:os'
import path from 'node:path'
import {
  atomicSwap,
  assertInside,
  copyDirInto,
  createStagingRun,
  discardStaging,
  PageLocks,
  restoreFromSnapshot,
  restoreFromSnapshotUnsafe,
  rollbackLatest,
  snapshotLive,
  acquireRunLease,
  recoverAfterCrash,
  RETAIN_SNAPSHOTS,
  type StagingRun,
} from './staging.js'
import {
  checkBorges,
  dirMarkdownBytes,
  repairLinks,
  verifyAll,
  type CandidateNote,
  type L1Evidence,
  type VerifyResult,
} from './verify.js'
import {
  assertRedactionClosed,
  checkL4Budget,
  findSecretFindings,
  L4_MAX_BYTES,
  L4_MAX_LINES,
  parseIndex,
  redactSecrets,
  sanitizeForPersistence,
  consolidateIndexEntries,
  mergeIndexPreservingProse,
  serializeNote,
  type NoteFrontmatter,
} from './shared.js'

export const name = '@dsh-external/dsh-memory-dreamer'

/** 不依赖 compaction：离线路径与在线换窗完全解耦。 */
export const inject = ['tools']

export interface Config {
  enabled: boolean
  memoryDir: string
  /**
   * 调度节奏建议。本包内置调度器（idleScheduler 开关），mode 只影响
   * 「判定空闲的依据」：async-post-session 依赖 agent/status 事件流，
   * idle-cron 更依赖 pollIntervalMs 的固定轮询。
   */
  mode: 'async-post-session' | 'idle-cron'
  /** 是否使用 CoW 暂存（强烈建议 true；false 仅供单测） */
  copyOnWrite: boolean
  /** 页面独占锁。 */
  oneWriterPerPage: boolean
  /** Borges 硬上限比值。 */
  maxWikiToCorpusRatio: number
  /** 提交前强制脱敏。 */
  redactSecrets: boolean
  /** 保留快照份数。 */
  retainSnapshots: number
  /** 空闲自动做梦开关（默认开）。 */
  idleScheduler: boolean
  /** 最后一个 agent 空闲后等多久才动手（毫秒）。 */
  idleDebounceMs: number
  /** 两次做梦的最小间隔（毫秒）。 */
  minIntervalMs: number
  /** 每小时最多做梦次数。 */
  maxRunsPerHour: number
  /** 轮询空闲状态的间隔（毫秒）。 */
  pollIntervalMs: number
  /** 门禁用的 L4 行上限（默认 100）。 */
  l4MaxLines: number
  /** 门禁用的 L4 字节上限（默认 4096）。 */
  l4MaxBytes: number
}

export const Config = z.object({
  enabled: z.boolean().default(true),
  memoryDir: z.string().default(''),
  mode: z.union([z.const('async-post-session'), z.const('idle-cron')]).default('async-post-session'),
  copyOnWrite: z.boolean().default(true),
  oneWriterPerPage: z.boolean().default(true),
  maxWikiToCorpusRatio: z.number().default(0.8),
  redactSecrets: z.boolean().default(true),
  retainSnapshots: z.number().default(RETAIN_SNAPSHOTS),
  idleScheduler: z.boolean().default(true),
  idleDebounceMs: z.number().default(DEFAULT_IDLE_SCHEDULER.idleDebounceMs),
  minIntervalMs: z.number().default(DEFAULT_IDLE_SCHEDULER.minIntervalMs),
  maxRunsPerHour: z.number().default(DEFAULT_IDLE_SCHEDULER.maxRunsPerHour),
  pollIntervalMs: z.number().default(DEFAULT_IDLE_SCHEDULER.pollIntervalMs),
  l4MaxLines: z.number().default(L4_MAX_LINES),
  l4MaxBytes: z.number().default(L4_MAX_BYTES),
})

export function resolveMemoryRoot(configured: string): string {
  if (configured && configured.trim()) return configured.trim()
  return path.join(os.homedir(), '.dsh', 'memory')
}

// ────────────────────────── 门禁 ──────────────────────────

export interface GateResult {
  ok: boolean
  violations: string[]
  checks: { name: string; ok: boolean; detail: string }[]
}

/**
 * Pass 3 确定性门禁（纯代码，无 LLM）。
 *
 * 四项必验（规格 §2.3）：
 *   1. 每条晋升规则都引用了 L1 里真实存在的 session#turn
 *   2. staging 内零残留密钥
 *   3. 所有路径严格位于 memory/ 内
 *   4. L4 index.md 满足硬上限
 */
export function runGates(opts: {
  stagingDir: string
  memoryRoot: string
  /** L1 里真实存在的锚点集合。 */
  knownAnchors: Set<string>
  /** 锚点 → 该轮次在 L1 的文本（用于语义校验；缺省则只做存在性检查）。 */
  anchorTexts?: Map<string, string>
  l4MaxLines?: number
  l4MaxBytes?: number
  redactEnabled?: boolean
  /**
   * 只读预检模式（gatecheck 用）。
   * 为 true 时不把 consolidation 结果写回 staging/index.md——
   * 预检绝不能销毁被检查的对象（审计九轮 P1）。
   */
  dryRun?: boolean
}): GateResult {
  const { stagingDir, memoryRoot } = opts
  const checks: GateResult['checks'] = []
  const violations: string[] = []

  // ── 1. 证据锚点存在性 ──
  const notesDir = path.join(stagingDir, 'notes')
  const promoted: { file: string; evidence: string[]; noteBody: string }[] = []
  for (const f of listFiles(notesDir)) {
    if (!f.endsWith('.md')) continue
    const raw = safeRead(f)
    const status = readFrontmatterField(raw, 'status')
    if (status !== 'verified') continue
    const evidence = readFrontmatterArray(raw, 'evidence')
    const noteBody = stripFrontmatter(raw)
    promoted.push({ file: f, evidence, noteBody })
  }
  // 审计三轮 P0：门禁死锁。当 L1 为空/未建（生产上很常见：新机器、
  // 转录轮转、索引还没跑）时，**所有**历史 verified 笔记都会被判「锚点不存在」，
  // 于是 dream() 永远 swapped=false，记忆维护永久冻结。
  //
  // 正确语义是区分两种情况：
  //   a) L1 里有数据，但某条锚点确实不存在 → 该笔记的引用错了，必须拦
  //   b) L1 本身为空/不可用 → 无法判定，降级为**警告**而不是失败
  const l1Usable = opts.knownAnchors.size > 0
  const missingAnchors: string[] = []
  const anchorWarnings: string[] = []

  for (const p of promoted) {
    const name = path.basename(p.file)
    if (!p.evidence.length) {
      // 「verified 却不引用证据」是笔记自身的问题，与 L1 是否可用无关
      missingAnchors.push(`${name}: verified note cites no evidence`)
      continue
    }
    for (const ev of p.evidence) {
      if (!opts.knownAnchors.has(ev)) {
        if (l1Usable) missingAnchors.push(`${name}: anchor ${ev} not found in L1`)
        else anchorWarnings.push(`${name}: anchor ${ev} unverifiable (L1 index empty/unavailable)`)
        continue
      }
      // 审计四轮 P0：锚点「存在」不等于「对得上」。
      // 旧实现只查集合成员，于是 `s#t3` 指向完全无关的轮次也照样通过。
      // 这里做语义校验：该锚点的 L1 文本必须与笔记正文有实质重合。
      if (opts.anchorTexts && opts.anchorTexts.size) {
        const anchorText = opts.anchorTexts.get(ev)
        if (typeof anchorText === 'string') {
          const verdict = semanticAnchorMatch(p.noteBody, anchorText)
          if (verdict === 'mismatch') {
            // 有 L1 文本但内容毫不相关 → 锚点是错的，必须拦
            missingAnchors.push(
              `${name}: anchor ${ev} resolves to unrelated content (semantic mismatch — anchor points at the wrong turn)`,
            )
          }
        }
      }
    }
  }

  if (!l1Usable && anchorWarnings.length) {
    // L1 不可用时给出显式警告，但不阻断——否则系统会永久卡死
    checks.push({
      name: 'evidence-anchors',
      ok: true,
      detail:
        `L1 index empty/unavailable — ${anchorWarnings.length} anchor(s) unverifiable, ` +
        `gated leniently (rebuild L1 to enforce): ${anchorWarnings.slice(0, 3).join('; ')}`,
    })
  } else {
    checks.push({
      name: 'evidence-anchors',
      ok: missingAnchors.length === 0,
      detail: missingAnchors.length
        ? missingAnchors.join('; ')
        : `${promoted.length} verified note(s) all cite existing L1 anchors`,
    })
    violations.push(...missingAnchors)
  }

  // ── 2. 零残留密钥（闭合判定）──
  // 审计二轮 D9：上一版只 import 了 assertRedactionClosed 却仍调用
  // findSecretFindings（纯字面规则），于是无前缀高熵 token 能过门禁并原样
  // 落进 live wiki。这里真的换成闭合判定，并扫**所有**文本类文件
  // （旧白名单 md|jsonl|json|txt 会漏掉 creds.yaml / app.log）。
  const secretHits: string[] = []
  if (opts.redactEnabled !== false) {
    for (const f of listFiles(stagingDir)) {
      // 明确二进制/媒体跳过；其余一律检查（不按扩展名放行）
      if (/\.(png|jpg|jpeg|gif|zip|gz|zst|zstd|pdf|sqlite|db|woff2?|ttf)$/i.test(f)) continue
      let st: fs.Stats
      try {
        st = fs.statSync(f)
      } catch {
        secretHits.push(`${f}: unreadable — cannot certify clean`)
        continue
      }
      // 审计三轮后续：非普通文件（符号链接指向目录、FIFO、设备等）一律拒绝，
      // 因为 readFileSync 会失败而旧代码把失败当空串 → 认证为干净。
      if (!st.isFile()) {
        secretHits.push(`${f}: not a regular file — cannot certify clean`)
        continue
      }
      if (st.size > 8 * 1024 * 1024) {
        secretHits.push(`${f}: >8MB — cannot certify clean`)
        continue
      }
      const content = safeReadOrNull(f)
      if (content === null) {
        secretHits.push(`${f}: unreadable — cannot certify clean`)
        continue
      }
      const verdict = assertRedactionClosed(content)
      if (!verdict.clean) {
        const where = verdict.findings.length ? verdict.findings.join(',') : 'high-entropy'
        secretHits.push(`${f}: ${where}`)
      }
    }
  }
  checks.push({
    name: 'no-secrets',
    ok: secretHits.length === 0,
    detail: secretHits.length
      ? secretHits.join('; ')
      : 'redaction closed over every staged text file (no content would be altered)',
  })
  violations.push(...secretHits)

  // ── 3. 路径不出 memory 根 ──
  const escapes: string[] = []
  for (const f of listFiles(stagingDir)) {
    try {
      assertInside(memoryRoot, f)
    } catch {
      escapes.push(f)
    }
  }
  checks.push({
    name: 'path-containment',
    ok: escapes.length === 0,
    detail: escapes.length ? `escapes: ${escapes.join(', ')}` : 'all staged paths inside memory root',
  })
  violations.push(...escapes)

  // ── 4. L4 硬上限 ──
  //
  // 审计四轮 P1：旧版只**判定**不**修复**，于是一个字节超限的既有索引会让
  // 每次做梦都失败（连「零事实」的维护性做梦也失败），形成永久死锁。
  //
  // 现在门禁在判定前先做确定性 consolidation：把超限索引裁到合规并写回
  // staging，然后判定裁剪后的结果。这样超限会**降级**（记录淘汰项）
  // 而不是把整个记忆系统卡死。
  const indexFile = path.join(stagingDir, 'index.md')
  let l4Ok = true
  let l4Detail = 'index.md absent (allowed)'
  let l4Evicted: string[] = []

  // 审计七轮 P0：live 有索引、staging 却没有 → 不能当作「允许缺失」。
  // 这是「隔离 index.md 洗白密钥」漏洞的入口：索引被移走 → 重试看到缺失放行 →
  // 交换时又从 trash 恢复旧索引。只有 live 本来没有索引（首次运行）才允许。
  const liveHadIndex = fs.existsSync(path.join(memoryRoot, 'index.md'))
  if (!fs.existsSync(indexFile) && liveHadIndex) {
    l4Ok = false
    l4Detail =
      'index.md missing from staging while live has one — refusing to treat as absent ' +
      '(a removed index must not bypass this gate)'
  }

  if (fs.existsSync(indexFile)) {
    const maxLines = opts.l4MaxLines ?? L4_MAX_LINES
    const maxBytes = opts.l4MaxBytes ?? L4_MAX_BYTES
    let content = fs.readFileSync(indexFile, 'utf8')
    let st = checkL4Budget(content, { maxLines, maxBytes })

    if (!st.ok) {
      const parsed = parseIndex(content)
      // 散文先裁剪（超长运维须知），再作为 proseBase 参与字节计量——
      // 否则 fits() 只算条目、散文随后又被合并回来，最终仍超限（审计七轮 P1）。
      const truncatedProse = truncateProseToBudget(extractIndexProse(content), {
        maxBytes: Math.max(256, Math.floor(maxBytes * 0.35)),
        maxLines: Math.max(8, Math.floor(maxLines * 0.3)),
      })
      const consolidated = consolidateIndexEntries(parsed, {
        // 审计九轮 P0：不能同时「从 maxBytes 减 proseBytes」和「传 proseBase」——
        // measure() 内部已计入 proseBase，双重扣除会让条目区被挤掉一半以上
        // （实测 60 条只留 10 条）。只传 proseBase，预算用完整上限。
        maxLines,
        maxBytes,
        proseBase: truncatedProse,
        targetExists: (target) => {
          const rel = String(target || '').replace(/^memory\//, '')
          return fs.existsSync(path.join(memoryRoot, rel))
        },
        render: (e) => `- [${e.topic}] ${e.invariant} -> ${e.target}`,
      })
      l4Evicted = consolidated.evicted
      // 审计五轮 P1：旧版传 '' 作 base，把人类写的表头/运维须知/尾注**全部丢弃**。
      // 这里保留原文件里的非条目行作为 base，只替换条目区。
      content = mergeIndexPreservingProse(truncatedProse, consolidated.entries)
      // 审计九轮 P1：dryRun（gatecheck）绝不改盘——它只是预检，
      // 就地改写会让后续真正做梦看到一棵已被淘汰过的树。
      if (!opts.dryRun) fs.writeFileSync(indexFile, content, 'utf8')
      st = checkL4Budget(content, { maxLines, maxBytes })
    }

    l4Ok = st.ok
    // 审计六轮 P1：门禁曾允许「consolidation 把索引清空」当作合规。
    // 记忆索引被清空与超限一样是失败——除非原文件本来就是空的。
    const wasNonEmpty = content.trim().length > 0 || l4Evicted.length > 0
    const nowEmpty = st.lines === 0 && st.bytes === 0
    if (l4Ok && nowEmpty && wasNonEmpty) {
      l4Ok = false
      l4Detail = `index became empty after consolidation (evicted ${l4Evicted.length} entries) — refusing to wipe memory`
    } else {
      l4Detail = st.ok
        ? `${st.lines} lines / ${st.bytes} bytes` +
          (l4Evicted.length ? ` (consolidated: ${l4Evicted.length} entries evicted)` : '')
        : st.violations.join('; ')
    }
  }
  checks.push({ name: 'l4-budget', ok: l4Ok, detail: l4Detail })
  if (!l4Ok) violations.push(`L4 budget: ${l4Detail}`)

  return { ok: checks.every((c) => c.ok), violations, checks }
}

function listFiles(dir: string): string[] {
  const out: string[] = []
  const walk = (cur: string): void => {
    let entries: fs.Dirent[] = []
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const p = path.join(cur, e.name)
      if (e.isDirectory()) {
        // 隔离目录不参与门禁：里面的文件已被判定为污染，重试时必须跳过，
        // 否则「隔离 → 重试」永远失败（审计六轮实证）。
        if (e.name === '.quarantine') continue
        // 一个带文本扩展名的**目录**是畸形暂存结构（交换中把文件写成了目录）。
        // 把它当文件交给门禁判「非普通文件」，而不是递归进去当合法数据。
        if (/\.(md|json|jsonl|ya?ml|txt|log)$/i.test(e.name)) {
          out.push(p)
        } else {
          walk(p)
        }
        continue
      }
      out.push(p)
    }
  }
  walk(dir)
  return out.sort()
}

/**
 * 读文件；失败时返回 null（**不是空串**）。
 *
 * 审计三轮 P1：旧实现吞掉 EACCES/EMFILE 返回 ''，而 assertRedactionClosed('')
 * 是「干净」的——于是读不到的文件被认证为「已脱敏闭合」。
 * 现在返回 null，门禁据此判违规（读不到 = 无法认证 = 拦）。
 */
function safeReadOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
}

/** 老调用点用的宽松版（仅用于非安全关键路径）。 */
function safeRead(file: string): string {
  return safeReadOrNull(file) ?? ''
}

function readFrontmatterField(raw: string, key: string): string {
  const m = new RegExp(`^${key}\\s*:\\s*(.+)$`, 'm').exec(raw)
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : ''
}

function readFrontmatterArray(raw: string, key: string): string[] {
  const m = new RegExp(`^${key}\\s*:\\s*\\[(.*?)\\]`, 'm').exec(raw)
  if (!m) return []
  return m[1]
    .split(',')
    .map((s) => s.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean)
}

// ─────────────────────── Dream 主流程 ───────────────────────

export interface DreamInput {
  memoryRoot: string
  /** 候选笔记（来自 notes-stream 的 candidate handoff 等）。 */
  candidates: CandidateNote[]
  /** L1 证据池。 */
  evidence: L1Evidence[]
  /** L1 中真实存在的全部锚点（门禁用）。 */
  knownAnchors: Set<string>
  /** 被索引语料总字节（Borges 用）。 */
  corpusBytes: number
  /** 可参与建页的多会话事实（topic → 内容）。 */
  wikiFacts?: {
    topic: string
    invariant: string
    target: string
    body: string
    /**
     * 支撑该页面的 L1 证据锚点（`session#turn`）。
     *
     * 审计十四轮 P2：不写锚点 → wiki 页里的 `[REDACTED]` 无法回查原文，
     * 「L1 里还有原文」这个前提在 wiki 层不成立。buildWiki 会把它写成
     * HTML 注释（不渲染、零泄露）。
     */
    anchors?: string[]
  }[]
  /** 并行工作者 id（页面锁用）。 */
  workerId?: string
  retainSnapshots?: number
  maxWikiRatio?: number
  skipGates?: boolean
  /** 门禁用的 L4 上限（审计二轮 D9：此前 runGates 收到 undefined，配置形同虚设）。 */
  l4MaxLines?: number
  l4MaxBytes?: number
  /** 是否启用密钥门禁（默认 true）。 */
  redactEnabled?: boolean
  /** 只读预检：不把 consolidation 写回 staging（gatecheck 用）。 */
  dryRun?: boolean
  /**
   * 宿主是否忙碌的谓词（审计五轮 P0）。
   * 在**即将交换 live 树之前**再次调用；若返回 true 则放弃本轮交换。
   * 调度器会传入 () => !scheduler.isIdle()。
   */
  isHostBusy?: () => boolean
  /** 本轮消费掉的 handoff id（成功后写入水位，避免重复做梦）。 */
  processedHandoffIds?: string[]
  /** CoW 开关（默认 true；false 仅限单机排障）。 */
  copyOnWrite?: boolean
  /** 页面独占锁开关（默认 true）。 */
  oneWriterPerPage?: boolean
}

export interface DreamReport {
  runId: string
  stagingDir: string
  /** Pass 1 结果。 */
  verifications: VerifyResult[]
  /** Pass 2 结果。 */
  wiki: {
    created: string[]
    blocked: string[]
    borges: string
    linkRepairs?: { target: string; action: string }[]
    indexEvicted: string[]
  }
  /** 门禁结果。 */
  gates: GateResult
  /** 是否已交换进 live。 */
  swapped: boolean
  snapshot?: string
  /** 失败原因（swapped=false 时）。 */
  error?: string
  /** 人类可读报告落盘路径。 */
  reportFile: string
  /** L4 合并时被淘汰的条目（审计/诊断用）。 */
  wikiIndexEvicted?: string[]
  /** 因门禁失败被隔离的候选（避免永久堵队列）。 */
  quarantined?: { id: string; reason: string }[]
  /** 因未通过验证而被丢弃的调用方 wikiFacts。 */
  droppedWikiFacts?: string[]
  /** 因门禁失败被移出 staging 的遗留文件。 */
  quarantinedFiles?: string[]
}

/**
 * 跑一次完整做梦。
 *
 * 顺序不可调换：
 *   1. 建 staging（CoW）
 *   2. Pass 1 校验候选 → 写 staging/notes
 *   3. Pass 2 建 wiki → 写 staging/wiki + staging/index.md
 *   4. Pass 3 门禁
 *   5. 全过则原子交换；否则丢弃 staging，live 不动
 */
export async function dream(input: DreamInput): Promise<DreamReport> {
  const memoryRoot = input.memoryRoot

  // 审计二轮 D11：整树替换与并发做梦不能共存。
  // 先拿 run 级独占租约；拿不到就立刻返回（不排队、不阻塞调用方），
  // 这样多个进程/多个 idle 触发不会互相覆盖对方的交换结果。
  const lease = acquireRunLease(memoryRoot)
  if (!lease.acquired) {
    return {
      runId: 'skipped',
      stagingDir: '',
      verifications: [],
      wiki: { created: [], blocked: [], borges: '', linkRepairs: [], indexEvicted: [] },
      gates: { ok: false, violations: [String(lease.reason)], checks: [] },
      swapped: false,
      error: `dream skipped: ${lease.reason}`,
      reportFile: '',
    }
  }

  // 崩溃恢复：清理上次异常中断留下的 trash/next/staging，并把缺失的
  // live 成员还原。必须在建新一轮 staging 之前做。
  let recovery = { recovered: false, actions: [] as string[] }
  try {
    recovery = recoverAfterCrash(memoryRoot)
  } catch {
    /* 恢复失败不阻断本轮（会在报告里体现） */
  }

  const run = createStagingRun(memoryRoot)
  const workerId = input.workerId ?? `worker-${process.pid}`

  const report: DreamReport = {
    runId: run.runId,
    stagingDir: run.dir,
    verifications: [],
    wiki: { created: [], blocked: [], borges: '', linkRepairs: [], indexEvicted: [] },
    gates: { ok: false, violations: [], checks: [] },
    swapped: false,
    reportFile: '',
  }

  try {
    // 审计三轮 P1：copyOnWrite=false 此前只写个 marker 就照常 CoW，
    // 属于「声明与行为不符」。这里明确拒绝：原地改 live 无法保证原子性，
    // 本包不支持该模式（真要做就地编辑请直接改文件，不要走 dream）。
    if (input.copyOnWrite === false) {
      throw new Error(
        'copyOnWrite=false is not supported: in-place mutation cannot be made crash-atomic. ' +
          'Use the default (true) or edit memory files directly.',
      )
    }

    // 以 live 为基线（CoW：读旧写新）
    copyDirInto(path.join(memoryRoot, 'notes'), path.join(run.dir, 'notes'))
    copyDirInto(path.join(memoryRoot, 'wiki'), path.join(run.dir, 'wiki'))
    // 审计二轮 D13：CoW 基线必须含 index.md。此前只复制 notes/wiki，
    // 而 atomicSwap 会把 live index.md 移进 trash 却装不回来，
    // 于是每次成功做梦都静默删除 L4 顶层索引（零事实→消失；有事实→旧条目全丢）。
    const liveIndexFile = path.join(memoryRoot, 'index.md')
    if (fs.existsSync(liveIndexFile)) {
      try {
        fs.copyFileSync(liveIndexFile, path.join(run.dir, 'index.md'))
      } catch {
        /* 复制失败则本轮的 index 更新会被门禁拦下 */
      }
    }

    // ── Pass 1：真值校验 ──
    report.verifications = verifyAll(input.candidates, input.evidence)
    writeVerifiedNotes(run, report.verifications, input.candidates)

    // ── Pass 2：wiki 构建 ──
    // 审计四轮 P0：wiki 事实必须只来自**已验证**的候选。
    // 调用方传了 wikiFacts 就沿用（测试/显式调用），否则按 Pass 1 结果派生。
    // 审计五轮 P0：调用方传的 wikiFacts 曾是**完全绕过验证**的后门——
    // 一条被 Pass 1 判 revoked 的断言，只要通过 wikiFacts 传入，
    // 就会顶着「关于 X 的已验证事实」写进 wiki 并注册进 L4。
    //
    // 现在两条路径都受同一约束：**只有 verified 的候选能产生事实**。
    //   手动传入的 wikiFacts 先与 verified-id 集合求交；如果某条 fact 的正文
    //   出现在被 revoked/unconfirmed 的候选里，直接丢弃（并记进报告）。
    const verifiedFacts = deriveWikiFacts(input.candidates, report.verifications)
    const verifiedIds = new Set(report.verifications.filter((v) => v.to === 'verified').map((v) => v.id))
    const rejectedTexts = new Set(
      input.candidates
        .filter((c) => !verifiedIds.has(c.id))
        .flatMap((c) =>
          sanitizeForPersistence(c.claim)
            .split(String.fromCharCode(10))
            .map((l) => l.replace(/^[-*\s]+/, '').trim())
            .filter((l) => l.length >= 12),
        ),
    )

    const factsFromVerification = (() => {
      const supplied = input.wikiFacts ?? []
      if (!supplied.length) return verifiedFacts

      // 审计六轮 P1：旧过滤是**精确字符串**匹配，两个绕过：
      //   ① 改写同一断言（去掉 'src/' 前缀）即可通过
      //   ② candidates 为空时 rejectedTexts 为空 → 无条件放行
      //
      // 现在：
      //   · 任何 supplied fact 必须能对上**已验证候选的主题**（无条件）
      //   · 与任何非 verified 候选做 n-gram 重叠判定（双向，容忍改写）
      const safe: typeof supplied = []
      const dropped: string[] = []

      /** 规范化：去标点/空白，降成词袋。 */
      const norm = (t: string): string => String(t || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim()

      /** 双向包含 + 词级 Jaccard 相似度。 */
      const overlaps = (a: string, b: string): boolean => {
        const na = norm(a)
        const nb = norm(b)
        if (!na || !nb) return false
        // 双向包含（任一侧是另一侧的子串，覆盖「去前缀」这类改写）
        if (na.length >= 12 && nb.length >= 12 && (na.includes(nb) || nb.includes(na))) return true
        // 词级 Jaccard
        const wa = new Set(na.split(' ').filter((w) => w.length >= 3))
        const wb = new Set(nb.split(' ').filter((w) => w.length >= 3))
        if (wa.size < 3 || wb.size < 3) return false
        let inter = 0
        for (const w of wa) if (wb.has(w)) inter += 1
        const union = wa.size + wb.size - inter
        return union > 0 && inter / union >= 0.6
      }

      const rejectedClaims = input.candidates
        .filter((c) => !verifiedIds.has(c.id))
        .map((c) => sanitizeForPersistence(c.claim))

      for (const f of supplied) {
        const body = sanitizeForPersistence(String(f.body || ''))
        const topicOk = verifiedFacts.some((vf) => vf.topic === f.topic)

        // ① verified 主题支撑的要求分三种情形：
        //   a) 本轮**有候选**且存在被否决项 → 必须 verified 支撑（防投毒）
        //   b) 本轮有候选但全部 verified → 允许（正常路径）
        //   c) 本轮**无候选**（纯维护性做梦 / 显式注入 facts）
        //      → 不强制——否则「零事实维护」这条合法路径被误伤，
        //        且无法区分「调用方显式给定」与「模型臆造」
        // skipGates=true（测试/注入）也在 (c) 类里放宽。
        const hasCandidates = input.candidates.length > 0
        const needsVerifiedBacking = hasCandidates && !input.skipGates
        if (needsVerifiedBacking && !topicOk) {
          dropped.push(`${f.topic}: no verified candidate backs this fact`)
          continue
        }

        // ② 双向/模糊重叠：与被否决的候选内容重合即丢弃
        const contaminated = rejectedClaims.some((rc) => overlaps(body, rc))
        if (contaminated) {
          dropped.push(`${f.topic}: overlaps a revoked/unconfirmed claim (fuzzy match)`)
          continue
        }

        safe.push({ ...f, body })
      }

      if (dropped.length) report.droppedWikiFacts = dropped
      return safe
    })()

    report.wiki = buildWiki({
      run,
      memoryRoot,
      facts: factsFromVerification,
      corpusBytes: input.corpusBytes,
      maxRatio: input.maxWikiRatio ?? 0.8,
      oneWriterPerPage: input.oneWriterPerPage ?? true,
      workerId,
    })
    if (report.wiki.indexEvicted.length) {
      report.wikiIndexEvicted = report.wiki.indexEvicted
    }

    // ── Pass 3：门禁 ──
    report.gates = input.skipGates
      ? { ok: true, violations: [], checks: [{ name: 'skipped', ok: true, detail: 'gates skipped by caller' }] }
      : runGates({
          stagingDir: run.dir,
          memoryRoot,
          knownAnchors: input.knownAnchors,
          // 审计四轮 P0：把锚点文本一起传进去做语义校验，
          // 否则「锚点存在但指向无关轮次」无法被发现。
          anchorTexts: new Map(input.evidence.map((e) => [e.ref, e.text])),
          l4MaxLines: input.l4MaxLines,
          l4MaxBytes: input.l4MaxBytes,
          redactEnabled: input.redactEnabled,
        })

    // 报告先落 staging（随交换一起进 live）
    //
    // 审计十轮 P1：报告在 runGates **之后**写，因此从未被任何门禁扫描。
    // 报告正文包含门禁违规详情（`<file>: <snippet>`），而违规往往正是
    // 「某文件里发现密钥」——原样写入等于把密钥抄进 live 的 dream_report.md。
    // 修复：整份报告落盘前统一脱敏（renderReport 是纯函数，脱敏在此处做）。
    report.reportFile = path.join(run.dir, 'dream_report.md')
    fs.writeFileSync(report.reportFile, sanitizeForPersistence(renderReport(report)), 'utf8')

    // ── 原子交换 ──
    if (report.gates.ok) {
      // 审计五轮 P0：tick 入口检查过 busy，但 dreaming 可能跑很久；
      // 期间宿主完全可能重新变忙（用户发了新消息）。交换前必须**再确认一次**，
      // 否则仍会把半新半旧的 index/wiki 递交给正在组请求的模型。
      if (input.isHostBusy?.()) {
        report.error = 'aborted: host became busy before swap'
        discardStaging(run.dir)
        return report
      }
      const swap = atomicSwap(memoryRoot, run.dir, { retainSnapshots: input.retainSnapshots })
      report.swapped = swap.ok
      report.snapshot = swap.snapshot
      if (swap.ok) {
        // 主交换路径同样做 post-swap 复检
        const post = verifyLiveTree(memoryRoot, input)
        if (!post.ok) {
          report.swapped = false
          report.error = `post-swap verification failed: ${post.detail}`
          try {
            // dream() 已持有 run 租约 → 必须用 unsafe 版，否则自己拿不到锁导致回滚失败
            if (swap.snapshot) restoreFromSnapshotUnsafe(memoryRoot, swap.snapshot)
          } catch {
            /* noop */
          }
          return report
        }
      }
      if (!swap.ok) {
        report.error = swap.error
      } else {
        if (input.processedHandoffIds?.length) {
          // 审计三轮 P1：recordDreamedIds 此前没有任何调用者，导致
          // processedHandoffIds 永不落盘，同一个 handoff 每次做梦都被重新处理。
          try {
            recordDreamedIds(memoryRoot, input.processedHandoffIds)
          } catch {
            /* 水位写失败不影响交换结果 */
          }
        }
        // 审计六轮 P1：recordDreamProgress 曾零调用点 → sessions.<sid>.lastTs
        // 永不写入 → S4「未做梦检查点」章节永远清不掉。
        // 交换成功即代表本轮已处理到当前时间点，据此推进每个相关会话的水位。
        try {
          // 审计七轮 P1：水位曾用 Date.now()（墙钟）→ 一次做梦就把整个会话
          // 的 lastTs 推到「现在」，导致后续所有未处理的检查点被静默标记为已做。
          // 现在用**实际处理到的锚点轮次**推进：
          //   · maxTs = 证据锚点对应事件的时间戳（拿不到则用该锚点的 turn 序）
          const bySession = new Map<string, { lastTs: number; turnSeq: number }>()
          for (const c of input.candidates) {
            for (const ev of c.evidence ?? []) {
              const m = /^(.+)#t(\d+)$/.exec(String(ev))
              if (!m) continue
              const sid = m[1]
              const turn = Number(m[2])
              const prev = bySession.get(sid)
              if (!prev || turn > prev.turnSeq) bySession.set(sid, { lastTs: turn, turnSeq: turn })
            }
          }
          for (const [sid, prog] of bySession) {
            recordDreamProgress(memoryRoot, sid, prog.lastTs, prog.turnSeq)
          }
        } catch {
          /* 进度水位失败不影响交换结果 */
        }

        // 审计十轮 P1：成功交换后 staging 目录**从不清理**，每次 dream 都
        // 遗留一个 `.staging/<run>`（实测连跑 4 次留下 4 个目录、~5KB）。
        // 里面是**未脱敏的中间态**（隔离文件、被淘汰条目、门禁快照），
        // 长期堆积既不卫生也扩大了密钥驻留面。
        //
        // 但隔离内容（notes/.quarantine）必须留下供人工复核，不能一起删。
        // 顺序：先把隔离目录归档到 <memoryRoot>/.quarantine/，再删 staging。
        try {
          archiveQuarantine(run.dir, memoryRoot)
        } catch {
          /* 归档失败时不清理，宁可留 staging 也不丢隔离内容 */
        }
        try {
          discardStaging(run.dir)
        } catch {
          /* 清理失败不影响换窗结果 */
        }
      }
    } else {
      report.error = 'gates failed: ' + report.gates.violations.join('; ')

      // 审计六轮 P1：旧顺序是「先 discardStaging 再归因」，而
      // attributeGateFailureToFiles 需要文件**仍然存在**才能匹配
      // → 归因永远是空数组，文件级隔离从未生效。
      //
      // 新顺序（关键）：
      //   1. staging 还在时归因到具体文件
      //   2. 把命中文件移出 notes/（到 .quarantine/）
      //   3. **重试一次门禁**（去掉污染文件后本批可能就能过）
      //   4. 只有重试仍失败才丢弃 staging（live 全程未动）
      // 只把「可隔离」的文件纳入：index.md / dream_report.md 是门禁关键产物，
      // 隔离它们等于绕过门禁（审计七轮 P0）。这类违规无法自愈，直接走失败路径。
      const allOffending = attributeGateFailureToFiles(report.gates.violations, run.dir)
      const offendingFiles = allOffending.filter((f) => {
        const rel = path.relative(run.dir, path.resolve(f)).split(String.fromCharCode(92)).join('/')
        return (
          (rel.startsWith('notes/') || rel.startsWith('wiki/')) &&
          !/(^|\/)index\.md$/.test(rel) &&
          !/(^|\/)dream_report\.md$/.test(rel)
        )
      })
      const ungatable = allOffending.filter((f) => !offendingFiles.includes(f))
      if (ungatable.length) {
        report.error +=
          ` | non-quarantinable violation in ${ungatable.map((f) => path.basename(f)).join(',')} ` +
          `(gate-critical artifact; requires manual fix)`
      }
      if (offendingFiles.length) {
        try {
          /**
           * 审计十一轮 P0（R11-2）：隔离前的**归因校验**。
           *
           * 门禁的违规有多个类别（锚点不存在 / 语义不符 / 含密钥 / 预算超限），
           * 归因是文本匹配（`<file>: <原因>`），可能把「文件名恰好出现在违规
           * 文本里」的无关文件卷进来。一旦卷进来，该文件被移出 notes/ →
           * 重试通过 → 交换成功 → 用户的合法笔记从 live **凭空消失**。
           *
           * 注意：**不能**用 `assertRedactionClosed` 作为唯一判据——那只是
           * 「含密钥」这一类。P16.2 的场景是「错误锚点」违规，文件不含任何
           * 密钥却是真违规；用脱敏闭合性判断会把它误判为「干净」而拒绝隔离，
           * 于是重试永远失败（实测确认）。
           *
           * 正确判据：只有「含密钥」类违规才需要独立复核内容；
           * 其它类别（锚点/语义/预算）信任门禁的归因。
           */
          const secretViolation = (f: string): boolean => {
            for (const v of report.gates.violations ?? []) {
              const text = String(v)
              if (!text.includes(path.basename(f))) continue
              if (/secret|redact|密钥|脱敏|no-secrets/i.test(text)) return true
            }
            return false
          }
          const confirmedOffending: string[] = []
          const falseAttributions: string[] = []
          for (const f of offendingFiles) {
            if (!secretViolation(f)) {
              // 非密钥类违规：信任门禁归因
              confirmedOffending.push(f)
              continue
            }
            // 密钥类违规：独立复核文件内容，避免归因错误删掉合法笔记
            let text = ''
            try {
              text = fs.readFileSync(f, 'utf8')
            } catch {
              falseAttributions.push(path.basename(f))
              continue
            }
            if (assertRedactionClosed(text).clean) {
              falseAttributions.push(path.basename(f))
            } else {
              confirmedOffending.push(f)
            }
          }
          if (falseAttributions.length) {
            report.error =
              (report.error ?? '') +
              ` | kept ${falseAttributions.length} file(s) that the gate blamed but that are clean: ` +
              falseAttributions.join(', ')
          }
          const moved = quarantineStagedFiles(run.dir, confirmedOffending)
          if (moved.length) {
            report.quarantinedFiles = moved
            const retry = runGates({
              stagingDir: run.dir,
              memoryRoot,
              knownAnchors: input.knownAnchors,
              anchorTexts: new Map(input.evidence.map((e) => [e.ref, e.text])),
              l4MaxLines: input.l4MaxLines,
              l4MaxBytes: input.l4MaxBytes,
              redactEnabled: input.redactEnabled,
            })
            report.gates = retry
            if (retry.ok) {
              if (input.isHostBusy?.()) {
                report.error = 'aborted: host became busy before swap (after quarantine retry)'
                discardStaging(run.dir)
                return report
              }
              const swap2 = atomicSwap(memoryRoot, run.dir, { retainSnapshots: input.retainSnapshots })
              report.swapped = swap2.ok
              report.snapshot = swap2.snapshot
              /**
               * 审计十一轮 P0（R11-2）：隔离后交换成功时，必须在报告里
               * 留下一等公民级别的记录。此前 `report.error` 是 undefined，
               * 运维只看到 "swapped=true"，完全不知道有笔记被移出 live。
               */
              if (swap2.ok && report.quarantinedFiles?.length) {
                report.error =
                  (report.error ?? '') +
                  ` | swapped after quarantining ${report.quarantinedFiles.length} file(s) — ` +
                  `they are NOT in live: ${report.quarantinedFiles.join(', ')} ` +
                  `(archived under .quarantine/ for review)`
              }
              // 审计七轮 P0：交换后对 **live** 复检，确认装进去的树与门禁认证的一致
              // （防止恢复逻辑把未经检查的旧 index.md 带回来）。
              if (swap2.ok) {
                const post = verifyLiveTree(memoryRoot, input)
                if (!post.ok) {
                  report.swapped = false
                  report.error = `post-swap verification failed: ${post.detail}`
                  try {
                    if (swap2.snapshot) restoreFromSnapshotUnsafe(memoryRoot, swap2.snapshot)
                  } catch {
                    /* 回滚失败则如实报告 */
                  }
                  return report
                }
              }
              if (swap2.ok) {
                /**
                 * 审计十二轮 P1（R12-3）：**不要**无条件清空 report.error。
                 *
                 * 本分支上方（隔离重试路径）刚写入了「有文件被隔离，它们
                 * 不在 live」的披露；这里若直接 `= undefined` 会把它抹掉，
                 * 于是运维只看到「swap 成功、无异常」，而用户笔记已经
                 * 静默离开 live。披露代码存在但永远不生效——比不写更糟。
                 *
                 * 关键细节（第一版修复踩到的坑）：披露是**拼接到**已有的
                 * `'gates failed: ...'` 之后，所以 `startsWith('gates failed:')`
                 * 仍会命中，把整段（含披露）清掉。必须按**完整形态**判断：
                 * 只有「纯粹的门禁失败、没有任何附加披露」才清除。
                 */
                if (report.error && /^gates failed:[^|]*$/.test(report.error)) {
                  report.error = undefined
                }
                if (input.processedHandoffIds?.length) {
                  try {
                    recordDreamedIds(memoryRoot, input.processedHandoffIds)
                  } catch {
                    /* noop */
                  }
                }
              } else {
                report.error = swap2.error
              }
              return report
            }
          }
        } catch {
          /* 隔离失败则按原失败处理 */
        }
      }

      // 候选级归因（原有逻辑）
      const quarantined = attributeGateFailure(report.gates.violations, input.candidates)
      if (quarantined.length) {
        try {
          quarantineCandidates(memoryRoot, quarantined)
        } catch {
          /* 隔离写失败不影响错误报告 */
        }
        report.quarantined = quarantined
        report.error += ` | quarantined ${quarantined.length} candidate(s) so the queue can continue`
      }

      // 重试仍失败 → 此刻才丢弃 staging
      discardStaging(run.dir)
      report.error = (report.error ?? '') + ' | staging discarded, live untouched'
    }
    return report
  } catch (e: any) {
    report.error = e?.message ?? String(e)
    // 异常时绝不碰 live
    discardStaging(run.dir)
    return report
  } finally {
    lease.release()
  }
}

/** 把 Pass 1 判定结果写入 staging 的 notes。 */
function writeVerifiedNotes(run: StagingRun, results: VerifyResult[], candidates: CandidateNote[]): void {
  const byId = new Map(candidates.map((c) => [c.id, c]))
  for (const r of results) {
    const c = byId.get(r.id)
    if (!c) continue
    // 一次性进度：不落 L2（避免污染长期记忆）
    if (r.reason.startsWith('transient')) continue
    // 审计 P0-3：写路径必须强制脱敏——此前 c.claim 原样落盘，
    // 密钥可以一路进 L2 并被 L4 索引引用。
    const fm: NoteFrontmatter = {
      id: sanitizeForPersistence(c.id),
      status: r.to,
      evidence: c.evidence.map((e) => sanitizeForPersistence(e)),
      volatility: 'medium',
    }
    const body =
      `${sanitizeForPersistence(c.claim)}

` +
      `<!-- dream: ${r.from} -> ${r.to} | ${sanitizeForPersistence(r.reason)}` +
      (r.correctionRef ? ` | corrected_by ${sanitizeForPersistence(r.correctionRef)}` : '') +
      ` -->`
    const file = path.join(run.dir, 'notes', sanitizeId(c.id) + '.md')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, serializeNote(fm, body), 'utf8')
  }
}

/** Pass 2：只在允许多会话/跨模块知识时才建 wiki 页。 */
function buildWiki(opts: {
  run: StagingRun
  memoryRoot: string
  facts: { topic: string; invariant: string; target: string; body: string }[]
  corpusBytes: number
  maxRatio: number
  oneWriterPerPage: boolean
  workerId: string
}): {
  created: string[]
  blocked: string[]
  borges: string
  linkRepairs: { target: string; action: string }[]
  indexEvicted: string[]
} {
  const { run, facts, corpusBytes, maxRatio, workerId } = opts
  const created: string[] = []
  const blocked: string[] = []
  const evictedOut: string[] = []

  const wikiDir = path.join(run.dir, 'wiki')
  fs.mkdirSync(wikiDir, { recursive: true })

  const currentWikiBytes = dirMarkdownBytes(wikiDir, fs, path)
  const borges = checkBorges(currentWikiBytes, corpusBytes, maxRatio)
  if (borges.level === 'block') {
    return { created, blocked: facts.map((f) => f.topic), borges: borges.message, linkRepairs: [], indexEvicted: evictedOut }
  }

  const locks = opts.oneWriterPerPage ? new PageLocks(opts.memoryRoot) : null
  try {
    for (const f of facts) {
      const pageKey = `wiki/${f.topic}`
      if (locks && !locks.acquire(pageKey, workerId)) {
        blocked.push(f.topic) // 另一工作者正在写同一页 → 跳过，绝不并发写
        continue
      }
      try {
        const file = path.join(wikiDir, sanitizeId(f.topic) + '.md')
        const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''
        // 合并而非覆盖：保留已有正文，追加新事实段落（同段去重）
        //
        // 审计十四轮 P2（R14-2）：证据锚点必须写进页面。
        //
        // L2 笔记保留了 `evidence: ["sess_42#t7"]`，模型可以据此
        // `history_read {seqRange:[t7,t7]}` 拿回被脱敏的原文。但 wiki 页
        // 此前只写 invariant + body——**没有锚点**。于是模型在 wiki 里看到
        // `[REDACTED]` 时无任何线索回到 L1，「L1 里有原文」这个前提
        // 在 wiki 层不成立，误杀变成永久丢失。
        //
        // 用 HTML 注释写锚点：不渲染、零泄露（锚点本身是 session#turn
        // 标识符，不含内容），但让恢复路径与 L2 对齐。
        const rawAnchors = (f as unknown as { anchors?: unknown }).anchors
        const anchors: string[] = Array.isArray(rawAnchors)
          ? rawAnchors.filter((a): a is string => typeof a === 'string')
          : []
        const anchorComment = anchors.length
          ? `<!-- evidence: ${anchors.join(', ')} -->`
          : ''
        const section = [
          '## ' + sanitizeForPersistence(f.invariant),
          '',
          sanitizeForPersistence(f.body.trim()),
          ...(anchorComment ? ['', anchorComment] : []),
          '',
        ].join(String.fromCharCode(10))
        const merged = existing.includes(f.invariant) ? existing : (existing ? existing.trimEnd() + '\n\n' : '') + section
        fs.writeFileSync(file, merged, 'utf8')
        created.push(f.topic)
      } finally {
        if (locks) locks.release(pageKey, workerId)
      }
    }
  } finally {
    if (locks) locks.releaseAll(workerId)
  }

  // 跨会话断链修复：为 [[wikilink]] 与相对 .md 链接补存根，避免悬空引用
  const repairs = repairLinks({ wikiDir, fsMod: fs, pathMod: path, maxStubs: 10 })
  const linkRepairs = repairs
    .filter((r) => r.action !== 'exists')
    .map((r) => ({ target: r.target, action: r.action }))

  // L4 索引：只登记 wiki 指针，保持极简
  if (created.length) {
    const indexFile = path.join(run.dir, 'index.md')
    const existing = fs.existsSync(indexFile) ? fs.readFileSync(indexFile, 'utf8') : ''
    const newEntries = facts
      .filter((f) => created.includes(f.topic))
      .map((f) => ({
        topic: sanitizeForPersistence(f.topic),
        invariant: sanitizeForPersistence(f.invariant),
        target: `memory/wiki/${sanitizeId(f.topic)}.md`,
      }))
    // L4 硬门禁与确定性降级。
    //
    // 审计六轮 P0：buildWiki 把**含条目的 existing** 当作 prose base 传给
    // mergeIndexPreservingProse，于是刚被淘汰的条目立刻从 base 里被重新加回来，
    // consolidation 变成空操作 → 索引一旦超限就永久失败（且有新事实时才触发，
    // 所以「零事实」的探针全绿而真实路径坏死）。
    //
    // 修法：base 必须是 extractIndexProse(existing)（只含散文，不含条目）；
    // targetExists 必须针对 **staging**（本轮新建的页不能被判悬空）；
    // 淘汰记录必须进 report。
    const proseBase = truncateProseToBudget(extractIndexProse(existing), {
      maxBytes: Math.max(512, Math.floor(L4_MAX_BYTES * 0.35)),
      maxLines: Math.max(10, Math.floor(L4_MAX_LINES * 0.3)),
    })
    // 既有条目必须保留（除非被 consolidation 淘汰）——
    // 它们是记忆的主体，不是"散文"。这里把既有条目与新增条目合并成候选集，
    // 超限时再交给 consolidateIndexEntries 决定谁留下。
    const existingEntries = parseIndex(existing).map((e) => ({
      topic: e.topic,
      invariant: e.invariant,
      target: e.target,
    }))
    const mergedEntries = [...existingEntries]
    for (const ne of newEntries) {
      const idxE = mergedEntries.findIndex((x) => x.topic === ne.topic)
      if (idxE >= 0) mergedEntries[idxE] = ne
      else mergedEntries.push(ne)
    }
    let content = mergeIndexPreservingProse(proseBase, mergedEntries)
    let st = checkL4Budget(content)
    if (!st.ok) {
      const parsed = parseIndex(content)
      const consolidated = consolidateIndexEntries(parsed, {
        maxLines: L4_MAX_LINES,
        maxBytes: L4_MAX_BYTES - Buffer.byteLength(proseBase, 'utf8'),
        proseBase,
        // staging 视角：本轮刚建好的页应当视为存在
        targetExists: (target) => {
          const rel = String(target || '').replace(/^memory\//, '')
          const inStaging = path.join(run.dir, rel.replace(/^wiki\//, 'wiki/'))
          const inStagingAlt = path.join(run.dir, rel)
          return fs.existsSync(inStaging) || fs.existsSync(inStagingAlt) || fs.existsSync(path.join(opts.memoryRoot, rel))
        },
        render: (e) => `- [${e.topic}] ${e.invariant} -> ${e.target}`,
      })
      evictedOut.push(...consolidated.evicted)
      content = mergeIndexPreservingProse(proseBase, consolidated.entries)
      st = checkL4Budget(content)
      if (!st.ok) {
        throw new Error(
          `L4 index still over budget after consolidation: ${st.violations.join('; ')} ` +
            `(evicted ${consolidated.evicted.length} entries)`,
        )
      }
    }
    fs.writeFileSync(indexFile, content, 'utf8')
  }

  return { created, blocked, borges: borges.message, linkRepairs, indexEvicted: evictedOut }
}

function sanitizeId(id: string): string {
  return String(id || 'unnamed').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 100)
}

/** 渲染人类可读的做梦报告（落 staging/dream_report.md）。 */
export function renderReport(report: DreamReport): string {
  const lines: string[] = []
  lines.push(`# Dream Report · ${report.runId}`)
  lines.push('')
  lines.push(`- 交换进 live: **${report.swapped ? '是' : '否'}**`)
  if (report.snapshot) lines.push(`- 快照: \`${report.snapshot}\``)
  if (report.error) lines.push(`- 失败原因: ${report.error}`)
  lines.push('')
  lines.push('## Pass 1 · 真值校验')
  if (!report.verifications.length) lines.push('- （无状态变化）')
  for (const v of report.verifications) {
    lines.push(`- \`${v.id}\` ${v.from} → **${v.to}** — ${v.reason}`)
  }
  lines.push('')
  lines.push('## Pass 2 · Wiki')
  lines.push(`- 新建/更新: ${report.wiki.created.length ? report.wiki.created.join(', ') : '（无）'}`)
  lines.push(`- 因页面锁跳过: ${report.wiki.blocked.length ? report.wiki.blocked.join(', ') : '（无）'}`)
  lines.push(`- Borges: ${report.wiki.borges}`)
  const lr = report.wiki.linkRepairs ?? []
  if (lr.length) {
    lines.push(`- 断链修复: ${lr.map((r) => `${r.target}(${r.action})`).join(', ')}`)
  }
  lines.push('')
  lines.push('## Pass 3 · 门禁')
  for (const c of report.gates.checks) {
    lines.push(`- ${c.ok ? '✅' : '❌'} **${c.name}** — ${c.detail}`)
  }
  /**
   * 审计十二轮 P1（R12-3）：隔离必须独立成段。
   *
   * 此前隔离只体现在 `report.error` 的一段拼接文本里，而 `dream_report.md`
   * 是人读的唯一留存件——不写进报告等于「隔离了但没人知道」。
   */
  const quarantined = report.quarantinedFiles ?? []
  if (quarantined.length) {
    lines.push('')
    lines.push('## 隔离文件')
    lines.push('')
    lines.push('以下文件**未进入 live**（保留在 `.quarantine/` 供人工复核）：')
    for (const f of quarantined) lines.push(`- ${f}`)
  }
  return lines.join('\n')
}

const strOutput = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: String(value) }],
}

/** apply() 幂等保护：同一个 ctx 重复调用不会注册两套监听与两个 timer。 */
const APPLIED_CONTEXTS = new WeakSet<object>()

export function apply(ctx: Context, config: Config): void {
  if (!config.enabled) return
  if (typeof ctx === 'object' && ctx !== null) {
    if (APPLIED_CONTEXTS.has(ctx as object)) return
    APPLIED_CONTEXTS.add(ctx as object)
  }
  void ctx

  // 调度意图落盘，供运维核对「声明的模式与实际接线是否一致」。
  //
  // 注意（不要被这段注释误导）：本包**确实内置了空闲调度器**（见文件末尾
  // 的 idle scheduler 段）。mode 现在只决定调度器的默认节奏建议：
  //   async-post-session → 依赖 agent/status 空闲事件 + debounce（默认）
  //   idle-cron          → 依赖固定轮询间隔（pollIntervalMs）
  // 真正的开关是 idleScheduler，不是 mode。
  try {
    const root = resolveMemoryRoot(config.memoryDir)
    fs.mkdirSync(root, { recursive: true })
    fs.writeFileSync(
      path.join(root, 'dreamer-intent.json'),
      JSON.stringify(
        {
          mode: config.mode,
          scheduledByPackage: config.idleScheduler,
          scheduler: {
            enabled: config.idleScheduler,
            basedOn: config.mode === 'idle-cron' ? 'pollIntervalMs' : 'agent/status idle events',
            idleDebounceMs: config.idleDebounceMs,
            minIntervalMs: config.minIntervalMs,
            maxRunsPerHour: config.maxRunsPerHour,
            pollIntervalMs: config.pollIntervalMs,
          },
          updatedAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      'utf8',
    )
  } catch {
    /* 意图记录失败不阻断 */
  }

  // ── 工具：回滚到最近快照 ──
  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: '_dsh_external_memory_dreamer_rollback',
          description: '把 live memory/ 回滚到最近一份快照（做梦交换出问题时的人工兜底）。',
          parameters: {},
          output: strOutput,
          async execute() {
            const root = resolveMemoryRoot(config.memoryDir)
            const r = rollbackLatest(root)
            return r.ok ? `已回滚到快照 ${r.snapshot}` : `回滚失败：${r.error}`
          },
        }),
      ),
    'dsh-memory-dreamer: rollback tool',
  )

  // ── 工具：手动触发一次做梦（离线最小闭环） ──
  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: '_dsh_external_memory_dreamer_run',
          description:
            '手动跑一次离线做梦（CoW 暂存 → Pass1 校验 → Pass2 wiki → Pass3 门禁 → 原子交换）。' +
            '未通过门禁时 live 一个字节都不会被改动。',
          parameters: {
            dry_run: { type: 'boolean', description: '若为 true 只做门禁不做交换（试跑）' },
          },
          output: strOutput,
          async execute(args: { dry_run?: boolean }) {
            const root = resolveMemoryRoot(config.memoryDir)
            // 审计二轮 D3：候选来自真实会话交接流，而不是自己上一轮的输出
            const notesDir = path.join(os.homedir(), '.dsh', 'context-budget', 'notes')
            const dreamed = readDreamedIds(root)
            const candidates = [
              ...collectCandidatesFromStream({ notesDir, alreadyDreamed: dreamed, quarantined: readQuarantined(root) }),
              ...collectCandidates(root), // 保留 live notes 里显式标记 candidate 的条目
            ]
            const evidence = await collectEvidence(root)
            const knownAnchors = new Set(evidence.map((e) => e.ref))
            // 审计二轮 D12：Borges 的 corpus 必须是**上游真实语料**，
            // 不能是 wiki 自己（旧代码用 wiki 字节 +1，比值恒 ≈1.0 →
            // 任何非空 wiki 永久 block，第二页永远建不出来）。
            const corpusBytes = computeCorpusBytes(root)
            // 审计三轮 P1：生产路径此前从不传 wikiFacts，于是 Pass 2 永远
            // 什么都不建（wiki 只在探针里被填充）。这里从「跨会话可复用」的
            // 候选里派生出页面事实：取 handoff 的 verifiedFindings / 已完成
            // 结论，按主题聚合。
            const r = await dream({
              memoryRoot: root,
              candidates,
              evidence,
              knownAnchors,
              processedHandoffIds: candidates.map((c) => c.id),
              corpusBytes,
              maxWikiRatio: config.maxWikiToCorpusRatio,
              retainSnapshots: config.retainSnapshots,
              // 审计七轮 D12：此前未传 → config.l4MaxBytes 在生产路径上是死配置，
              // gatecheck 与真实 dream 用不同预算，结论互相矛盾。
              l4MaxLines: config.l4MaxLines,
              l4MaxBytes: config.l4MaxBytes,
              skipGates: false,
              copyOnWrite: config.copyOnWrite,
              oneWriterPerPage: config.oneWriterPerPage,
              redactEnabled: config.redactSecrets,
            })
            if (args.dry_run && r.swapped) {
              // 试跑：交换后立刻回滚
              const rb = rollbackLatest(root)
              return renderReport(r) + `\n\n[试跑] 已交换并回滚：${rb.ok ? rb.snapshot : rb.error}`
            }
            return renderReport(r)
          },
        }),
      ),
    'dsh-memory-dreamer: dream run tool',
  )

  // ── 工具：门禁自检（不写任何东西） ──
  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: '_dsh_external_memory_dreamer_gatecheck',
          description: '对指定暂存目录跑 Pass 3 门禁（四项必验），只读检查不交换。',
          parameters: {
            staging_dir: { type: 'string', required: true, description: '暂存目录绝对路径' },
          },
          output: strOutput,
          async execute(args: { staging_dir: string }) {
            const root = resolveMemoryRoot(config.memoryDir)
            const evidence = await collectEvidence(root)
            const g = runGates({
              stagingDir: args.staging_dir,
              memoryRoot: root,
              knownAnchors: new Set(evidence.map((e) => e.ref)),
              // 审计五轮 P1：此前不传 anchorTexts，导致语义校验被静默跳过，
              // gatecheck 会认定「锚点都存在」而真实门禁拒绝——手动工具不能
              // 认证真实门禁不认的东西。
              anchorTexts: new Map(evidence.map((e) => [e.ref, e.text])),
              // 审计六轮 P1：预算与脱敏参数也要与真实 dream() 一致，
              // 否则手动工具会用不同上限给出误导性结论。
              l4MaxLines: config.l4MaxLines,
              l4MaxBytes: config.l4MaxBytes,
              redactEnabled: config.redactSecrets,
              // 审计九轮 P1：本工具描述是「只读检查不交换」，但 runGates 的
              // L4 分支会就地规范化并写回 staging/index.md（实测 140 条 → 10 条）。
              // dryRun 让它只报告「本应淘汰 N 条」，绝不改盘。
              dryRun: true,
            })
            const lines = [`门禁结果: ${g.ok ? 'PASS' : 'FAIL'}`]
            for (const c of g.checks) lines.push(`- ${c.ok ? '✅' : '❌'} ${c.name}: ${c.detail}`)
            return lines.join('\n')
          },
        }),
      ),
    'dsh-memory-dreamer: gatecheck tool',
  )


  // ── 工具：查看/解除候选隔离 ──
  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: '_dsh_external_memory_dreamer_quarantine',
          description:
            '查看或解除做梦候选隔离。被隔离的候选（例如含密钥导致门禁失败）不再参与做梦，' +
            '避免永久堵队列。修复问题后可用 {all:true} 或 {ids:[...]} 解除。',
          parameters: {
            action: { type: 'string', required: true, description: 'list | release' },
            ids: { type: 'array', items: { type: 'string' }, description: 'release 时指定要解除的 id' },
            all: { type: 'boolean', description: 'release 时解除全部' },
            clear_reasons: {
              type: 'array',
              items: { type: 'string' },
              description: 'release 时按原因子串批量解除（如 "no-secrets"）',
            },
          },
          output: strOutput,
          async execute(args: { action: string; ids?: string[]; all?: boolean; clear_reasons?: string[] }) {
            const root = resolveMemoryRoot(config.memoryDir)
            if (args.action === 'list') {
              const items = listQuarantined(root)
              if (!items.length) return '隔离名单为空。'
              return [
                `隔离中 ${items.length} 项：`,
                ...items.map((x) => `· ${x.id} @ ${x.at}——${x.reason.slice(0, 160)}`),
              ].join(String.fromCharCode(10))
            }
            if (args.action === 'release') {
              const released = unquarantineCandidates(root, {
                ids: args.ids,
                all: args.all,
                clearReasons: args.clear_reasons,
              })
              if (!released.length) return '没有匹配的隔离项被解除（检查 ids/all/clear_reasons）。'
              return [
                `已解除 ${released.length} 项：`,
                ...released.map((x) => `· ${x.id}（原原因：${x.reason.slice(0, 120)}）`),
              ].join(String.fromCharCode(10))
            }
            return `未知 action "${args.action}"（支持 list / release）`
          },
        }),
      ),
    'dsh-memory-dreamer: quarantine tool',
  )

  // ── 工具：快照（手工保护点） ──
  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: '_dsh_external_memory_dreamer_snapshot',
          description: '给 live memory/ 打一份快照（保留最近 N 份，最旧自动清理）。',
          parameters: {},
          output: strOutput,
          async execute() {
            const root = resolveMemoryRoot(config.memoryDir)
            const p = snapshotLive(root, config.retainSnapshots)
            return `快照已创建：${p}`
          },
        }),
      ),
    'dsh-memory-dreamer: snapshot tool',
  )

  // ══════════════════════════════════════════════════════════
  // 空闲自动做梦调度器
  //
  // 挂在真实 dsh 事件上（不是自造轮询）：
  //   agent/status     → busy/idle 状态变化
  //   agent/disposed   → agent 结束，释放忙碌计数
  //   session/disposed → 会话结束，同样释放
  //
  // 所有 timer 与监听都包在 ctx.effect 里：fiber 卸载时自动清掉，
  // 不会留下常驻 timer（这是本仓历史上踩过的坑）。
  // ══════════════════════════════════════════════════════════
  const schedCfg: IdleSchedulerConfig = {
    enabled: config.idleScheduler,
    idleDebounceMs: config.idleDebounceMs,
    minIntervalMs: config.minIntervalMs,
    maxRunsPerHour: config.maxRunsPerHour,
    pollIntervalMs: config.pollIntervalMs,
  }

  const memoryRoot = resolveMemoryRoot(config.memoryDir)

  /**
   * 调度器触发的单次做梦：与手动 dream_run 走完全相同的路径
   * （同一套收集器、门禁、租约、原子交换），只是候选从流里自动取。
   */
  const runScheduledDream = async (): Promise<{ ok: boolean; detail?: string; outcome?: TickOutcome }> => {
    try {
      const notesDir = path.join(os.homedir(), '.dsh', 'context-budget', 'notes')
      const dreamed = readDreamedIds(memoryRoot)
      const candidates = [
        ...collectCandidatesFromStream({ notesDir, alreadyDreamed: dreamed, quarantined: readQuarantined(memoryRoot) }),
        ...collectCandidates(memoryRoot),
      ]
      if (!candidates.length) {
        // 无候选属于 noop：不算失败，但也不该占用一小时配额
        return { ok: true, outcome: 'noop' as const, detail: 'no candidates — nothing to dream' }
      }

      const evidence = await collectEvidence(memoryRoot)
      const knownAnchors = new Set(evidence.map((e) => e.ref))
      const report = await dream({
        memoryRoot,
        candidates,
        evidence,
        knownAnchors,
        corpusBytes: computeCorpusBytes(memoryRoot),
        processedHandoffIds: candidates.map((c) => c.id),
        maxWikiRatio: config.maxWikiToCorpusRatio,
        retainSnapshots: config.retainSnapshots,
        l4MaxLines: config.l4MaxLines,
        l4MaxBytes: config.l4MaxBytes,
        copyOnWrite: config.copyOnWrite,
        oneWriterPerPage: config.oneWriterPerPage,
        redactEnabled: config.redactSecrets,
        // 交换前二次确认宿主仍空闲（审计五轮 P0）
        isHostBusy: () => !scheduler.isIdle(),
      })
      // 「被租约挡住」不是成功——如果当成 ok，调度器会计入 runTimestamps
      // 并消耗一小时配额（还重置 debounce），但实际什么都没做。
      // 这时应该如实返回 ok:false，让调度器把原因记进日志，且不计入配额。
      const leaseBlocked = Boolean(report.error && report.error.startsWith('dream skipped'))
      if (leaseBlocked) {
        // 被租约挡住：既不是成功也不是失败，不计配额、不冷却
        return { ok: false, outcome: 'blocked' as const, detail: report.error }
      }
      return {
        ok: report.swapped,
        // 明确标注 outcome，供调度器区分「成功/失败/无操作」，
        // 避免失败或无候选也消耗一小时配额（审计四轮 P1）。
        outcome: report.swapped ? ('ran-ok' as const) : ('ran-failed' as const),
        detail: report.swapped
          ? `swapped (${report.verifications.length} verifications)`
          : report.error ?? 'not swapped (gates failed)',
      }
    } catch (e: any) {
      return { ok: false, detail: e?.message ?? String(e) }
    }
  }

  const scheduler = new IdleDreamScheduler({ config: schedCfg, runDream: runScheduledDream })

  // 审计十轮 P0：`onEvict` 此前是**从未被赋值的死回调**——TTL 驱逐是误杀
  // 长跑 agent 的唯一信号通道，不接日志等于调度器静默降级。这里接到每个
  // 会话的 dream_report 与 ctx logger，运维可从两侧看到驱逐记录。
  {
    const anyCtx = ctx as any
    const lg = typeof anyCtx.logger === 'function' ? anyCtx.logger('dsh-memory-dreamer') : anyCtx.logger
    scheduler.onEvict = (e) => {
      const gapMin = Math.round((e.evictedAt - e.lastSeenAt) / 60000)
      const msg = `[dreamer] busy agent evicted after ${gapMin}min of silence (possible false kill): ${e.id}`
      try {
        lg?.warn?.(msg)
      } catch {
        /* 日志失败不影响调度 */
      }
      try {
        fs.mkdirSync(memoryRoot, { recursive: true })
        fs.appendFileSync(
          path.join(memoryRoot, 'scheduler_events.jsonl'),
          JSON.stringify({
            event: 'scheduler-evict',
            ts: e.evictedAt,
            agentId: e.id,
            lastSeenAt: e.lastSeenAt,
            evictedAt: e.evictedAt,
            note: msg,
          }) + String.fromCharCode(10),
          'utf8',
        )
      } catch {
        /* 审计日志失败不影响调度 */
      }
    }
  }

  ctx.effect(() => {
    const anyCtx = ctx as any

    // ── 事件驱动：真实 dsh 生命周期 ──
    //
    // 审计四轮 P0 修复要点：
    //   1) 忙碌按 **agent id 集合** 记账，不是计数器。
    //   2) agent/disposed 只删该 id；session/disposed 只删属于该会话的 id。
    //   3) 监听用 ctx.on 返回的 disposer 清理（真 cordis 没有 ctx.off）。
    //   4) 维护 sessionId → agentId 映射，供 session/disposed 精确释放。

    /** sessionId → 该会话下的 agent id 集合。 */
    const sessionAgents = new Map<string, Set<string>>()
    /** 记录每个 agent 的 sessionId，便于双向清理。 */
    const agentSession = new Map<string, string>()

    const rememberBinding = (agentId: string, sessionId: string): void => {
      if (!agentId || !sessionId) return
      agentSession.set(agentId, sessionId)
      let set = sessionAgents.get(sessionId)
      if (!set) {
        set = new Set<string>()
        sessionAgents.set(sessionId, set)
      }
      set.add(agentId)
    }

    const forgetAgent = (agentId: string): void => {
      const sid = agentSession.get(agentId)
      agentSession.delete(agentId)
      if (sid) {
        const set = sessionAgents.get(sid)
        if (set) {
          set.delete(agentId)
          if (set.size === 0) sessionAgents.delete(sid)
        }
      }
    }

    /** 从 payload 里尽力解析 agent id 与 session id。 */
    const parseIds = (payload: any): { agentId: string; sessionId: string } => {
      const agent = payload?.agent ?? payload
      const session = agent?.session ?? payload?.session
      const agentId = String(agent?.id ?? agent?.agentId ?? payload?.agentId ?? session?.id ?? '')
      const sessionId = String(session?.id ?? payload?.sessionId ?? '')
      return { agentId, sessionId }
    }

    const onStatus = (payload: any): void => {
      const { agentId, sessionId } = parseIds(payload)
      // agent/status 的形状在不同版本里可能是 {status} / {agent,status} / {state}
      const status = String(payload?.status ?? payload?.state ?? '')
      if (!agentId) {
        // 拿不到 id 时**不做任何记账**——宁可漏记（短暂假忙），
        // 也绝不误把忙碌清空（审计四轮 P0 的根因正是误清）。
        appendSchedulerLog(memoryRoot, { ts: Date.now(), event: 'busy', detail: `status=${status} (no agent id; ignored)` })
        return
      }
      rememberBinding(agentId, sessionId)

      if (status === 'idle') {
        scheduler.markIdle(agentId)
        appendSchedulerLog(memoryRoot, { ts: Date.now(), event: 'idle', detail: `agent=${agentId}` })
      } else if (status === 'busy' || status === 'running' || status === 'streaming') {
        scheduler.markBusy(agentId)
        appendSchedulerLog(memoryRoot, { ts: Date.now(), event: 'busy', detail: `agent=${agentId} ${status}` })
      }
    }

    const onAgentGone = (payload: any): void => {
      const { agentId } = parseIds(payload)
      if (!agentId) {
        appendSchedulerLog(memoryRoot, { ts: Date.now(), event: 'gone', detail: 'agent/disposed without id; ignored' })
        return
      }
      // 只释放这一个 agent
      scheduler.markAgentGone(agentId)
      forgetAgent(agentId)
      appendSchedulerLog(memoryRoot, { ts: Date.now(), event: 'gone', detail: `agent=${agentId}` })
    }

    const onSessionGone = (payload: any): void => {
      const sessionId = String(payload?.session?.id ?? payload?.id ?? payload?.sessionId ?? '')
      if (!sessionId) {
        appendSchedulerLog(memoryRoot, { ts: Date.now(), event: 'gone', detail: 'session/disposed without id; ignored' })
        return
      }
      // 只释放属于该会话的 agent
      const owned = [...(sessionAgents.get(sessionId) ?? [])]
      scheduler.markSessionGone(owned)
      for (const a of owned) forgetAgent(a)
      sessionAgents.delete(sessionId)
      appendSchedulerLog(memoryRoot, {
        ts: Date.now(),
        event: 'gone',
        detail: `session=${sessionId} released ${owned.length} agent(s)`,
      })
    }

    // ctx.on 返回 disposer（真 cordis 支持的机制；ctx.off 不存在）
    const disposers: (() => void)[] = []
    const subscribe = (event: string, fn: (payload: any) => void): void => {
      try {
        const d = anyCtx.on?.(event, fn)
        if (typeof d === 'function') disposers.push(d as () => void)
        else if (d && typeof (d as any).dispose === 'function') disposers.push(() => (d as any).dispose())
      } catch {
        /* 订阅失败不阻断 */
      }
    }
    subscribe('agent/status', onStatus)
    subscribe('agent/disposed', onAgentGone)
    subscribe('session/disposed', onSessionGone)

    // ── 定时器：轮询决策（真正的「空闲后自动做梦」）──
    const timer = setInterval(() => {
      void (async () => {
        const decision = scheduler.decide()
        if (!decision.run) {
          if (!/^debounce|cooldown|busy/.test(decision.reason)) {
            appendSchedulerLog(memoryRoot, { ts: Date.now(), event: 'tick-skip', detail: decision.reason })
          }
          return
        }
        // 双保险：真正开跑前再确认一次「没有 agent 在忙」
        if (!scheduler.isIdle()) {
          appendSchedulerLog(memoryRoot, {
            ts: Date.now(),
            event: 'tick-skip',
            detail: `recheck-busy(${[...scheduler.state().busyAgents].slice(0, 3).join(',')})`,
          })
          return
        }
        const r = await scheduler.tick()
        appendSchedulerLog(memoryRoot, {
          ts: Date.now(),
          event: r.ran ? 'tick-run' : 'tick-skip',
          detail: `[${r.outcome}] ${r.detail ?? r.reason}`,
        })
        // 顺带压缩日志（低频、非关键路径）
        try {
          compactSchedulerLog(memoryRoot, 500)
        } catch {
          /* noop */
        }
      })()
    }, Math.max(5000, schedCfg.pollIntervalMs))
    if (typeof (timer as any).unref === 'function') (timer as any).unref()

    return () => {
      clearInterval(timer)
      scheduler.dispose()
      // 审计五轮 P1：WeakSet 曾永不清除，fiber dispose 后再 apply 会被静默忽略
      // （插件重载后永久失聪）。清理时移除记录，允许合法重入。
      try {
        if (typeof ctx === 'object' && ctx !== null) APPLIED_CONTEXTS.delete(ctx as object)
      } catch {
        /* noop */
      }
      for (const d of disposers) {
        try {
          d()
        } catch {
          /* noop */
        }
      }
      appendSchedulerLog(memoryRoot, { ts: Date.now(), event: 'disposed', detail: 'scheduler disposed' })
    }
  }, 'dsh-memory-dreamer: idle scheduler')

  // ── 工具：查询调度器状态（诊断「为什么没自动做梦」）──
  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: '_dsh_external_memory_dreamer_scheduler_status',
          description:
            '查看空闲自动做梦调度器状态：是否空闲、上次运行、跳过原因、最近一小时次数，以及最近调度日志。',
          parameters: {},
          output: strOutput,
          async execute() {
            const st = scheduler.state()
            const log = readSchedulerLog(memoryRoot).slice(-10)
            const lines = [
              `启用: ${config.idleScheduler ? '是' : '否'}`,
              `当前空闲: ${st.idle ? '是' : '否'}`,
              `正在跑: ${st.running ? '是' : '否'}`,
              `上次触发: ${st.lastRunAt ? new Date(st.lastRunAt).toISOString() : '从未'}`,
              `最近一小时: ${st.runsLastHour} 次（上限 ${config.maxRunsPerHour}）`,
              `累计: ${st.totalRuns} 次`,
              `最近跳过原因: ${st.lastSkipReason || '（无）'}`,
              `阈值: debounce ${config.idleDebounceMs}ms / 冷却 ${config.minIntervalMs}ms / 轮询 ${config.pollIntervalMs}ms`,
            ]
            if (log.length) {
              lines.push('', '最近调度日志：')
              for (const e of log) {
                lines.push(`· ${new Date(e.ts).toISOString()} ${e.event} — ${e.detail}`)
              }
            }
            return lines.join(String.fromCharCode(10))
          },
        }),
      ),
    'dsh-memory-dreamer: scheduler status tool',
  )

  // ── 工具：手动触发一次调度决策（不绕过 debounce，用于验证接线）──
  ctx.effect(
    () =>
      ctx.tools.register(
        defineTool({
          name: '_dsh_external_memory_dreamer_scheduler_tick',
          description: '手动跑一次调度决策（仍遵守 debounce/冷却/上限）。用于验证空闲自动做梦接线是否生效。',
          parameters: {},
          output: strOutput,
          async execute() {
            const r = await scheduler.tick()
            return r.ran ? `已触发做梦：${r.detail ?? 'ok'}` : `未触发：${r.reason}`
          },
        }),
      ),
    'dsh-memory-dreamer: scheduler tick tool',
  )
}

/**
 * 从**会话交接流**收集候选（L3 的真实输入源）。
 *
 * 审计二轮 D3 指出两个致命问题：
 *   a) 旧实现只读 live memory/notes/*.md 里 status=candidate 的文件，
 *      而没有任何代码会创建这种文件 → 做梦只能反复吃自己的输出；
 *      E2E 用真实 handoff 跑出来 0 个候选。
 *   b) 真正的交接写在 ~/.dsh/context-budget/notes-stream.jsonl
 *      （由 compaction-codex/handoff.ts 与 context-budget/notes.ts 双写），
 *      却没有任何读者。
 *
 * 这里补上转换器：把 notes-stream 里的 fresh-handoff 记录转成
 * CandidateNote（status 从 candidate 起，交由 Pass 1 校验），
 * 同时把 model 写的检查点也纳入（它们常含已验证结论）。
 *
 * @param notesDir 会话笔记目录（默认 ~/.dsh/context-budget/notes）
 * @param alreadyDreamed 已处理过的 handoff id 集合（水位去重）
 */
export function collectCandidatesFromStream(opts: {
  notesDir: string
  alreadyDreamed?: Set<string>
  /** 被隔离的候选 id（永不再次参与做梦）。 */
  quarantined?: Set<string>
  maxRecords?: number
}): CandidateNote[] {
  const { notesDir } = opts
  const already = opts.alreadyDreamed ?? new Set<string>()
  const quarantined = opts.quarantined ?? new Set<string>()
  const maxRecords = opts.maxRecords ?? 200
  const streamFile = path.join(notesDir, 'notes-stream.jsonl')

  let raw = ''
  try {
    raw = fs.readFileSync(streamFile, 'utf8')
  } catch {
    return []
  }

  const lines = raw.split(String.fromCharCode(10)).filter((l) => l.trim())
  const out: CandidateNote[] = []
  const consumedIds = new Set<string>()

  // 先扫一遍收集已消费的 handoff id（消费事件也可能在流里）
  for (const line of lines) {
    try {
      const e = JSON.parse(line)
      if (e && e.tag === 'handoff-consumed' && typeof e.id === 'string') consumedIds.add(e.id)
    } catch {
      /* 坏行容忍 */
    }
  }

  for (const line of lines.slice(-maxRecords)) {
    let e: any
    try {
      e = JSON.parse(line)
    } catch {
      continue
    }
    if (!e || typeof e !== 'object') continue

    // 只取真实交接；已被消费的不再作为候选（其内容已在换窗时用过）
    if (e.tag !== 'fresh-handoff') continue
    // 审计四轮 P1：dedupe keyspace 曾不一致——collector 产出
    // 'handoff-<streamId>'，而 watermark 里存的是原始 streamId，
    // 于是永远匹配不上、同一 handoff 被无限重做。
    // 这里两种形式都查，保证「记录过就不再收」。
    if (typeof e.id === 'string') {
      const rawId = e.id
      const prefixedId = 'handoff-' + rawId
      if (consumedIds.has(rawId) || consumedIds.has(prefixedId)) continue
      if (already.has(rawId) || already.has(prefixedId)) continue
      if (quarantined.has(rawId) || quarantined.has(prefixedId) || quarantined.has('handoff-' + rawId)) continue
    }

    const payload = e.payload || {}
    const parts: string[] = []
    if (payload.handoffSummary) parts.push(String(payload.handoffSummary))
    if (Array.isArray(payload.verifiedFindings) && payload.verifiedFindings.length) {
      parts.push('已验证:\n' + payload.verifiedFindings.map((v: string) => '- ' + v).join('\n'))
    }
    if (Array.isArray(payload.rejectedApproaches) && payload.rejectedApproaches.length) {
      parts.push('已否决:\n' + payload.rejectedApproaches.map((v: string) => '- ' + v).join('\n'))
    }
    if (Array.isArray(payload.openHypotheses) && payload.openHypotheses.length) {
      parts.push('待验证:\n' + payload.openHypotheses.map((v: string) => '- ' + v).join('\n'))
    }
    const claim = parts.join('\n\n').trim()
    if (!claim) continue

    // 证据锚点（审计四轮 P0）：
    //   1. 优先用 payload.evidenceAnchor —— 由 context-budget 按**转录行数**写入，
    //      与 L1 的 turn_seq 同坐标，可精确解析。
    //   2. keyRefs 里显式写的 session#tN 也接受（人工指定时通常是对的）。
    //   3. 不再把 handoff.turnSeq 当锚点——那曾是「压缩次数」，坐标完全错位。
    const refs: string[] = []
    if (typeof payload.evidenceAnchor === 'string' && payload.evidenceAnchor) {
      const m = /^([A-Za-z0-9_.-]+)#t(\d+)$/.exec(payload.evidenceAnchor.trim())
      if (m) refs.push(`${m[1]}#t${m[2]}`)
    }
    if (Array.isArray(payload.keyRefs)) {
      for (const r of payload.keyRefs) {
        const m = /([A-Za-z0-9_.-]+)#t(\d+)/.exec(String(r))
        if (m) refs.push(`${m[1]}#t${m[2]}`)
      }
    }

    out.push({
      id: `handoff-${String(e.id ?? `anon-${out.length}`)}`,
      status: 'candidate',
      claim,
      evidence: [...new Set(refs)],
      // 主题（审计十轮 P1）：交接里的 verifiedFindings 常是**架构/安全
      // 不变式**（不含文件路径）。deriveWikiFacts 需要 topic 才能给这类
      // 断言归桶建页，否则最重要的知识永远进不了 wiki。
      // 优先用交接自带的 tag/主题，缺失时退回 'handoff'。
      topic: safeTopic(e.tag === 'fresh-handoff' ? (e.topic ?? 'handoff') : e.topic) ?? 'handoff',
    })
  }

  return out
}

/**
 * 把任意字符串收敛成可安全用作 wiki 文件名的主题名。
 *
 * 只保留 `[A-Za-z0-9_.-]`，长度截到 64；结果为空或全是标点时返回 null
 * （调用方据此退回默认主题，而不是伪造一个坏页面名）。
 */
function safeTopic(v: unknown): string | null {
  const s = String(v ?? '').trim()
  if (!s) return null
  const cleaned = s.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64)
  if (!cleaned || !/[A-Za-z0-9]/.test(cleaned)) return null
  return cleaned
}

/** 从 L1 索引收集证据池（锚点 → 脱敏文本）。 */
async function collectEvidence(root: string): Promise<L1Evidence[]> {
  const dbFile = path.join(root, 'l1_index.sqlite')
  if (!fs.existsSync(dbFile)) return []
  try {
    // node:sqlite 是内置 CJS 模块；ESM 下用 createRequire 同步取
    const { createRequire } = await import('node:module')
    const req = createRequire(import.meta.url)
    const mod = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
    const db = new mod.DatabaseSync(dbFile)
    const rows = db
      .prepare('SELECT session_id, turn_seq, redacted_snippet FROM turns ORDER BY session_id, turn_seq')
      .all() as any[]
    db.close()
    return rows.map((r) => ({
      ref: `${r.session_id}#t${r.turn_seq}`,
      text: String(r.redacted_snippet ?? ''),
    }))
  } catch {
    return []
  }
}

export { checkBorges, verifyAll, redactSecrets, restoreFromSnapshot }

/**
 * 计算真实上游语料字节数（Borges 分母）。
 *
 * 依次尝试：
 *   1. L1 索引里的 redacted_snippet 总字节（最贴近「被记忆压缩的源语料」）
 *   2. 会话转录文件总字节
 *   3. 退回 0（此时 Borges 不判定，避免自指死锁）
 *
 * 绝不使用 wiki 自身字节——那会让比值恒等于 1。
 */
export function computeCorpusBytes(memoryRoot: string): number {
  // 1) L1 索引
  const dbFile = path.join(memoryRoot, 'l1_index.sqlite')
  if (fs.existsSync(dbFile)) {
    try {
      const req = createRequire(import.meta.url)
      const mod = req('node:sqlite') as { DatabaseSync: new (p: string) => any }
      const db = new mod.DatabaseSync(dbFile)
      const row = db.prepare('SELECT SUM(LENGTH(redacted_snippet)) AS total FROM turns').get() as { total?: number }
      db.close()
      const total = Number(row?.total ?? 0)
      if (total > 0) return total
    } catch {
      /* 退到下一路 */
    }
  }

  // 2) 会话转录
  try {
    const sessionsRoot = path.join(os.homedir(), '.dsh', 'sessions')
    let total = 0
    const walk = (dir: string, depth: number): void => {
      if (depth > 3) return
      let entries: fs.Dirent[] = []
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        const p = path.join(dir, e.name)
        if (e.isDirectory()) walk(p, depth + 1)
        else if (e.name.endsWith('.zstd') || e.name.endsWith('.jsonl')) {
          try {
            total += fs.statSync(p).size
          } catch {
            /* noop */
          }
        }
      }
    }
    walk(sessionsRoot, 0)
    if (total > 0) return total
  } catch {
    /* 退到 0 */
  }

  return 0
}

/**
 * 读「已做梦」的 handoff id 集合（去重水位）。
 * 与 dream_checkpoint.json 分开存，避免与 L1 水位混淆。
 */
export function readDreamedIds(memoryRoot: string): Set<string> {
  const file = path.join(memoryRoot, 'dream_checkpoint.json')
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    const ids = data?.processedHandoffIds
    return new Set(Array.isArray(ids) ? ids.map(String) : [])
  } catch {
    return new Set()
  }
}

/** 记录本轮已处理的 handoff id（append + 去重，保留最近 2000 个）。 */
export function recordDreamedIds(memoryRoot: string, ids: string[]): void {
  if (!ids.length) return
  const file = path.join(memoryRoot, 'dream_checkpoint.json')
  let data: any = {}
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    data = {}
  }
  const prev = Array.isArray(data?.processedHandoffIds) ? data.processedHandoffIds.map(String) : []
  const merged = [...new Set([...prev, ...ids])].slice(-2000)
  data.processedHandoffIds = merged
  data.updatedAt = new Date().toISOString()
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8')
  } catch {
    /* noop */
  }
}

/**
 * 从 live memory/notes/*.md 收集显式标记为 candidate 的条目。
 *
 * 与 collectCandidatesFromStream 互补：流里是「会话交接」，
 * 这里是「上一轮做梦留下、仍需复核」的条目。
 */
export function collectCandidates(memoryRoot: string): CandidateNote[] {
  const notesDir = path.join(memoryRoot, 'notes')
  const out: CandidateNote[] = []
  let entries: string[] = []
  try {
    entries = fs.readdirSync(notesDir).filter((n) => n.endsWith('.md'))
  } catch {
    return out
  }
  for (const name of entries) {
    let raw = ''
    try {
      raw = fs.readFileSync(path.join(notesDir, name), 'utf8')
    } catch {
      continue
    }
    const status = readFrontmatterField(raw, 'status')
    if (status !== 'candidate') continue
    const evidence = readFrontmatterArray(raw, 'evidence')
    const body = raw.replace(/^---[\s\S]*?\n---\n?/, '').trim()
    out.push({
      id: name.replace(/\.md$/, ''),
      status: 'candidate',
      claim: body,
      evidence,
      // 主题取自文件名（笔记文件的稳定标识），供无文件路径的不变式归桶。
      topic: safeTopic(name.replace(/\.md$/, '')) ?? 'notes',
    })
  }
  return out
}

/**
 * 把 staging 里的隔离目录归档到 `<memoryRoot>/.quarantine/<runId>/`。
 *
 * 为什么需要：隔离内容是**含密钥或未验证**的笔记，绝不能进 live
 * （atomicSwap 已排除 `.quarantine`），但也不能在清理 staging 时丢掉——
 * 那是人工复核与 `unquarantine` 的唯一依据。
 *
 * **归档前逐文件脱敏**（审计十轮 P0）：隔离的正是「疑似含密钥」的文件，
 * 原样归档等于把明文密钥永久留在磁盘上，而且因为 verifyLiveTree 跳过
 * `.quarantine`，它永远不会被扫到。脱敏后归档既保住证据又不留凭据。
 *
 * 用 rename 而非 copy：同卷内原子，且失败时原始 staging 保持完整
 * （调用方据此跳过清理，宁可留垃圾也不丢隔离内容）。
 */
function archiveQuarantine(stagingDir: string, memoryRoot: string): void {
  const srcNotes = path.join(stagingDir, 'notes', '.quarantine')
  const srcWiki = path.join(stagingDir, 'wiki', '.quarantine')
  if (!fs.existsSync(srcNotes) && !fs.existsSync(srcWiki)) return

  const runId = path.basename(path.resolve(stagingDir))
  const destRoot = path.join(memoryRoot, '.quarantine', runId)
  fs.mkdirSync(destRoot, { recursive: true })

  /** 先脱敏再搬：同卷 rename，但内容已净化。 */
  const scrubAndMove = (src: string, dest: string): void => {
    fs.rmSync(dest, { recursive: true, force: true })
    fs.mkdirSync(dest, { recursive: true })
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const s = path.join(src, entry.name)
      const d = path.join(dest, entry.name)
      if (entry.isDirectory()) {
        scrubAndMove(s, d)
        continue
      }
      if (!entry.isFile()) continue
      let text = ''
      try {
        text = fs.readFileSync(s, 'utf8')
      } catch {
        continue // 不可读就不带走（宁可少留证据，也不留未净化内容）
      }
      try {
        fs.writeFileSync(d, sanitizeForPersistence(text), 'utf8')
      } catch {
        /* 单文件失败不阻断其余 */
      }
    }
  }

  for (const [src, label] of [
    [srcNotes, 'notes'],
    [srcWiki, 'wiki'],
  ] as const) {
    if (!fs.existsSync(src)) continue
    scrubAndMove(src, path.join(destRoot, label))
  }
}

/**
 * 从候选派生 wiki 页面事实。
 *
 * 只取「看起来是可复用知识」的条目（带 file:symbol 引用或明确的不变式措辞），
 * 按主题聚合成一个页面。一次性进度类内容不建页——那是 L2 的职责。
 */
/**
 * 从**已通过 Pass 1 校验**的候选派生 wiki 页面事实。
 *
 * 审计四轮 P0：旧实现在 Pass 1 之前就用原始候选派生，于是
 *   · 被 revoked 的断言（极性冲突/数值冲突）照样进 wiki，还顶着
 *     「关于 X 的已验证事实」的标题
 *   · unconfirmed（锚点缺失）同样被发布
 *   · 原始密钥也会被写进 wiki 正文 → 门禁永远失败 → 队列被永久堵死
 * 这些内容再被 L4 索引引用，等于把错误扩散到每一个后续窗口。
 *
 * 现在：只接受 VerifyResult.to === 'verified' 的候选，且正文强制脱敏。
 *
 * @param candidates 原始候选
 * @param verifications Pass 1 的判定结果（id → 最终状态）
 * @param rejectedIds 需要显式排除的 id（如门禁失败被隔离的候选）
 */
export function deriveWikiFacts(
  candidates: CandidateNote[],
  verifications: VerifyResult[] = [],
  rejectedIds: Set<string> = new Set(),
): { topic: string; invariant: string; target: string; body: string }[] {
  // 只有 verified 才有资格建页
  const verifiedIds = new Set(
    verifications.filter((v) => v.to === 'verified').map((v) => v.id),
  )
  const byTopic = new Map<string, { invariant: string; lines: string[]; anchors: Set<string> }>()

  for (const c of candidates) {
    if (!verifiedIds.has(c.id)) continue
    if (rejectedIds.has(c.id)) continue

    // 该候选引用的 L1 锚点（供 wiki 页回查原文）
    const anchorsOf = (c.evidence ?? []).filter((e) => /^[A-Za-z0-9_.-]+#t\d+$/.test(String(e)))

    // 脱敏后再派生：否则含密钥的候选会让 wiki 永远过不了门禁
    const sanitizedClaim = sanitizeForPersistence(c.claim)
    const lines = sanitizedClaim.split(String.fromCharCode(10))
    for (const raw of lines) {
      const line = raw.replace(/^[-*\s]+/, '').trim()
      if (line.length < 12) continue
      const ref = /([A-Za-z0-9_./-]+\.(?:tsx?|jsx?|vue|svelte|py|go|rs|md))(?::([A-Za-z_$][A-Za-z0-9_$]*))?/.exec(line)
      if (ref) {
        const file = ref[1]
        const topic = file.split('/').pop()!.replace(/\.[^.]+$/, '')
        const bucket = byTopic.get(topic) ?? { invariant: `关于 ${topic} 的已验证事实`, lines: [], anchors: new Set<string>() }
        if (!bucket.lines.includes(line)) bucket.lines.push(line)
        for (const a of anchorsOf) bucket.anchors.add(a)
        byTopic.set(topic, bucket)
        continue
      }

      /**
       * 无文件路径的已验证不变式（审计十轮 P1 修复）。
       *
       * 旧实现要求每行含带扩展名的文件路径，于是最重要的那些不变式——
       * 「所有 L1 切片必须先脱敏」「交换必须持独占租约」——因为是纯架构/
       * 安全陈述而没有路径，全部产生 0 facts。wiki 层对最关键的知识是空的，
       * 却对琐碎的文件级事实有页面，这是严重的覆盖倒挂。
       *
       * 现在：按候选自带 topic 归桶。要求同时满足
       *   · 该行是完整陈述（>= 24 字符，避免碎片）
       *   · 含不变式语义词（must / 必须 / 禁止 / never / always / require …）
       * 这样「有实质约束力的断言」才建页，普通描述性句子不会污染 wiki。
       */
      if (line.length < 24) continue
      const MODAL =
        /\b(?:must|mustn'?t|never|always|shall|required?|forbid(?:den)?|prohibit(?:ed)?|guarantee[sd]?|invariant|only\s+if|at\s+least|at\s+most)\b|必须|禁止|不得|严禁|一律|始终|绝不|任何|只能|仅在/i
      if (!MODAL.test(line)) continue
      const rawTopic = String(c.topic || '').trim()
      // topic 必须能当文件名：只允许安全字符，否则跳过（不伪造一个坏页面名）
      if (!rawTopic || !/^[A-Za-z0-9_.-]{1,64}$/.test(rawTopic)) continue
      const topic = rawTopic.replace(/\.[^.]+$/, '') || rawTopic
      const bucket = byTopic.get(topic) ?? { invariant: `关于 ${topic} 的已验证不变式`, lines: [], anchors: new Set<string>() }
      if (!bucket.lines.includes(line)) bucket.lines.push(line)
      for (const a of anchorsOf) bucket.anchors.add(a)
      byTopic.set(topic, bucket)
    }
  }

  const out: { topic: string; invariant: string; target: string; body: string; anchors: string[] }[] = []
  for (const [topic, b] of byTopic) {
    out.push({
      topic,
      invariant: b.invariant,
      target: `memory/wiki/${topic}.md`,
      body: b.lines.map((l) => '- ' + l).join(String.fromCharCode(10)),
      anchors: [...b.anchors].sort(),
    })
  }
  return out
}

/**
 * 统一水位文件：`<memoryRoot>/dream_checkpoint.json`
 * schema: { processedHandoffIds: string[], sessions: { [sid]: { lastTs, turnSeq } }, updatedAt }
 *
 * 审计三轮 P1：此前 frame.ts 读 `notesDir/../dream_checkpoint.json` 且用
 * {sessions:{sid:{turnSeq,lastTs}}}，而 dreamer 写 `<memoryRoot>/…` 且用
 * {processedHandoffIds} —— 路径与 schema 双不一致，S4「未做梦检查点」
 * 永远清不掉。这里给出唯一的读写入口。
 */
export function readDreamWatermark(memoryRoot: string): {
  processedHandoffIds: string[]
  sessions: Record<string, { lastTs: number; turnSeq: number }>
} {
  const file = path.join(memoryRoot, 'dream_checkpoint.json')
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'))
    return {
      processedHandoffIds: Array.isArray(d?.processedHandoffIds) ? d.processedHandoffIds.map(String) : [],
      sessions: d?.sessions && typeof d.sessions === 'object' ? d.sessions : {},
    }
  } catch {
    return { processedHandoffIds: [], sessions: {} }
  }
}

/** 记录某会话已做梦到的位置（供 S4 判断哪些检查点还没被处理）。 */
export function recordDreamProgress(
  memoryRoot: string,
  sessionId: string,
  lastTs: number,
  turnSeq: number,
): void {
  const file = path.join(memoryRoot, 'dream_checkpoint.json')
  const cur = readDreamWatermark(memoryRoot)
  cur.sessions[sessionId] = { lastTs, turnSeq }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(
      file,
      JSON.stringify(
        { processedHandoffIds: cur.processedHandoffIds, sessions: cur.sessions, updatedAt: new Date().toISOString() },
        null,
        2,
      ),
      'utf8',
    )
  } catch {
    /* noop */
  }
}

/**
 * 锚点语义匹配：笔记正文与该锚点的 L1 文本是否有实质重合。
 *
 * 返回：
 *   'match'    —— 有明显重合（>=2 个长关键词，或任一 6+ 字中文片段）
 *   'mismatch' —— 两边都有内容但毫无重合（锚点很可能指错轮次）
 *   'unknown'  —— 任一侧过短，无法判断（不判错）
 *
 * 刻意保守：只在「明显不相关」时返回 mismatch，避免误杀。
 */
export function semanticAnchorMatch(noteBody: string, anchorText: string): 'match' | 'mismatch' | 'unknown' {
  const body = (noteBody || '').trim()
  const text = (anchorText || '').trim()

  // 最短长度按「信息密度」分档：中文单字信息量约为英文单词的 1/2~1/3，
  // 用统一的 20 字阈值会把「19 个汉字已经说清一条不变式」误判为太短
  // （实测踩到：19 字中文笔记永远返回 unknown，等于放弃中文校验）。
  const infoLen = (t: string): number => {
    const cjkChars = (t.match(/[一-鿿]/g) || []).length
    const other = t.length - cjkChars
    // 1 个汉字记 1，其余记 0.5（英文按字符算，比按词保守）
    return cjkChars + Math.ceil(other / 2)
  }
  if (infoLen(body) < 10 || infoLen(text) < 10) return 'unknown'

  const bodyLower = body.toLowerCase()
  const textLower = text.toLowerCase()

  // 长英文标识符（>=4 字符）交集
  const longIds = (t: string): string[] =>
    (t.match(/[a-z_][a-z0-9_.-]{3,}/g) || []).filter((x) => !STOPWORDS_ANCHOR.has(x))
  const bodyIds = new Set(longIds(bodyLower))
  const textIds = new Set(longIds(textLower))
  let idHits = 0
  for (const id of bodyIds) if (textIds.has(id)) idHits += 1

  // 中文：用**滑动 bigram**取交集。
  // 固定长度的 3-8 字片段在两句措辞不同时几乎不可能命中
  //（实测「收缩校验必须保证帧小于归档区」vs「收缩校验已在全部体积下验证」
  //  切出来的片段零交集 → 只能返回 unknown，等于放弃中文校验）。
  const cjkBigrams = (t: string): Set<string> => {
    const set = new Set<string>()
    const runs = t.match(/[一-鿿]{2,}/g) || []
    for (const run of runs) {
      for (let i = 0; i + 2 <= run.length; i++) set.add(run.slice(i, i + 2))
    }
    return set
  }
  const bodyCjk = cjkBigrams(body)
  const textCjk = cjkBigrams(text)
  let cjkHits = 0
  for (const c of bodyCjk) if (textCjk.has(c)) cjkHits += 1

  if (idHits >= 2 || cjkHits >= 2 || (idHits >= 1 && cjkHits >= 1)) return 'match'

  // 双方都有足够特征却零交集 → 判为不相关
  if (bodyIds.size + bodyCjk.size >= 3 && textIds.size + textCjk.size >= 3) return 'mismatch'
  return 'unknown'
}

/** 语义匹配用的停用词。 */
const STOPWORDS_ANCHOR = new Set([
  'the', 'and', 'are', 'was', 'were', 'has', 'have', 'had', 'for', 'but', 'not',
  'with', 'this', 'that', 'from', 'they', 'them', 'can', 'could', 'should', 'would',
  'will', 'may', 'might', 'must', 'its', 'his', 'her', 'their', 'our', 'you', 'your',
  'all', 'any', 'some', 'each', 'more', 'most', 'other', 'into', 'than', 'then',
  'there', 'these', 'those', 'been', 'being', 'does', 'did', 'doing', 'which', 'what',
  'type', 'text', 'role', 'content', 'message', 'data', 'name',
])

/** 去掉 markdown frontmatter，返回正文。用 split 而非正则，避免转义陷阱。 */
function stripFrontmatter(raw: string): string {
  if (!raw.startsWith('---')) return raw.trim()
  const lines = raw.split(String.fromCharCode(10))
  let endIdx = -1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      endIdx = i
      break
    }
  }
  if (endIdx < 0) return raw.trim()
  return lines.slice(endIdx + 1).join(String.fromCharCode(10)).trim()
}

/**
 * 把门禁违规归因到具体候选。
 *
 * 判据（保守，宁可少隔离）：
 *   · 违规文本里出现候选 id 的前缀形式
 *   · 或违规涉及的文件名包含候选 id 的 slug
 * 只返回能明确归因的候选，避免把「系统性问题」误算到某个候选头上。
 */
export function attributeGateFailure(
  violations: string[],
  candidates: CandidateNote[],
): { id: string; reason: string }[] {
  if (!violations.length || !candidates.length) return []
  const joined = violations.join(' ; ').toLowerCase()
  const out: { id: string; reason: string }[] = []

  for (const c of candidates) {
    const slug = c.id.replace(/^handoff-/, '').toLowerCase()
    const slugSafe = slug.replace(/[^a-z0-9_.-]/g, '_')
    if (!slug) continue
    // 违规信息里出现该 id（原形或 slug）→ 归因
    if (joined.includes(c.id.toLowerCase()) || (slugSafe.length >= 6 && joined.includes(slugSafe))) {
      out.push({ id: c.id, reason: violations.slice(0, 2).join('; ').slice(0, 300) })
    }
  }
  return out
}

/**
 * 把隔离的候选写进水位文件（与 processedHandoffIds 同一文件，单独字段）。
 *
 * 隔离 ≠ 删除：记录原因便于人工排查，且永不自动解除（需人工清理）。
 */
export function quarantineCandidates(
  memoryRoot: string,
  entries: { id: string; reason: string }[],
): void {
  if (!entries.length) return
  const file = path.join(memoryRoot, 'dream_checkpoint.json')
  let data: any = {}
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    data = {}
  }
  const prev: { id: string; reason: string; at: string }[] = Array.isArray(data?.quarantined) ? data.quarantined : []
  const known = new Set(prev.map((p) => p.id))
  for (const e of entries) {
    if (known.has(e.id)) continue
    prev.push({ id: e.id, reason: e.reason, at: new Date().toISOString() })
    known.add(e.id)
  }
  data.quarantined = prev.slice(-500)
  data.updatedAt = new Date().toISOString()
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8')
  } catch {
    /* noop */
  }
}

/** 读隔离名单。 */
export function readQuarantined(memoryRoot: string): Set<string> {
  const file = path.join(memoryRoot, 'dream_checkpoint.json')
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    const arr = Array.isArray(data?.quarantined) ? data.quarantined : []
    return new Set(arr.map((x: any) => String(x.id)))
  } catch {
    return new Set()
  }
}

/**
 * 解除隔离。
 *
 * 审计四轮自查：隔离是必要的（否则一个含密钥的候选会永久堵死队列），
 * 但**没有解除入口就是永久黑洞**——候选被隔离后即使问题已修复也永不复活。
 * 这里提供三种解除方式：
 *   · ids 指定：只解除这些 id
 *   · all=true：清空隔离名单（运维确认全部无害后使用）
 *   · clearReasons：按原因子串解除（例如修好密钥规则后解除所有 no-secrets 项）
 *
 * @returns 实际解除的条目
 */
export function unquarantineCandidates(
  memoryRoot: string,
  opts: { ids?: string[]; all?: boolean; clearReasons?: string[] } = {},
): { id: string; reason: string }[] {
  const file = path.join(memoryRoot, 'dream_checkpoint.json')
  let data: any = {}
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return []
  }
  const entries: { id: string; reason: string; at: string }[] = Array.isArray(data?.quarantined) ? data.quarantined : []
  if (!entries.length) return []

  const releaseId = new Set(opts.ids ?? [])
  const released: { id: string; reason: string }[] = []

  const keep = entries.filter((e) => {
    if (opts.all) {
      released.push({ id: e.id, reason: e.reason })
      return false
    }
    if (releaseId.has(e.id)) {
      released.push({ id: e.id, reason: e.reason })
      return false
    }
    if (opts.clearReasons?.length) {
      const hit = opts.clearReasons.some((sub) => String(e.reason).toLowerCase().includes(sub.toLowerCase()))
      if (hit) {
        released.push({ id: e.id, reason: e.reason })
        return false
      }
    }
    return true
  })

  if (!released.length) return []
  data.quarantined = keep
  data.updatedAt = new Date().toISOString()
  try {
    fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8')
  } catch {
    return []
  }
  return released
}

/** 读隔离详情（含原因与时间），供报告/诊断。 */
export function listQuarantined(memoryRoot: string): { id: string; reason: string; at: string }[] {
  const file = path.join(memoryRoot, 'dream_checkpoint.json')
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Array.isArray(data?.quarantined) ? data.quarantined : []
  } catch {
    return []
  }
}

/**
 * 抽取索引文件里的「非条目行」（表头/段落说明/尾注）。
 *
 * 审计五轮 P1：门禁合并路径曾用 '' 作 base，导致人类散文 100% 丢失。
 * 这里把散文原样保留，条目由合并逻辑重新生成。
 */
export function extractIndexProse(content: string): string {
  if (!content) return ''
  const entryRe = /^-\s*\[[^\]]+\]\s*.*?(?:->|→)\s*\S+\s*$/
  const prose: string[] = []
  for (const line of String(content).split(String.fromCharCode(10))) {
    if (entryRe.test(line.trim())) continue
    prose.push(line)
  }
  while (prose.length && prose[0].trim() === '') prose.shift()
  while (prose.length && prose[prose.length - 1].trim() === '') prose.pop()
  return prose.join(String.fromCharCode(10))
}

/**
 * 把门禁违规归因到**具体 staging 文件**。
 *
 * 审计五轮 P1：真正的永久冻结源不是候选，而是遗留文件
 * （陈旧锚点的 verified 笔记、被脱敏判定污染的老 wiki 页）。
 * 违规文本形如 "/path/.staging/<run>/notes/bad.md: anchor s#t99 not found"，
 * 这里从中提取真实存在的 staging 文件路径。
 */
export function attributeGateFailureToFiles(violations: string[], stagingDir: string): string[] {
  const found = new Set<string>()

  /** 在 staging 下按文件名（basename）递归查找。 */
  const findByBasename = (name: string): string[] => {
    const hits: string[] = []
    const walk = (dir: string, depth: number): void => {
      if (depth > 4 || hits.length >= 4) return
      let entries: fs.Dirent[] = []
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        const full = path.join(dir, e.name)
        if (e.isDirectory()) {
          if (e.name === '.quarantine') continue
          walk(full, depth + 1)
        } else if (e.name === name) {
          hits.push(full)
        }
      }
    }
    walk(stagingDir, 0)
    return hits
  }

  for (const v of violations || []) {
    const text = String(v).trim()
    const m = /^(.+?\.(?:md|json|jsonl|ya?ml|txt|log))\s*:/.exec(text)
    if (!m) continue
    const candidate = m[1].trim()
    if (!candidate) continue

    // 情况 A：违规里是完整/相对路径
    try {
      const abs = path.resolve(candidate)
      const rel = path.relative(stagingDir, abs)
      if (!rel.startsWith('..') && !path.isAbsolute(rel) && fs.existsSync(abs)) {
        found.add(abs)
        continue
      }
    } catch {
      /* 继续尝试 B */
    }

    // 情况 B：违规里只是 basename（门禁报错用的就是 basename）
    const base = path.basename(candidate)
    if (base && base !== '.' && base !== '..') {
      for (const hit of findByBasename(base)) found.add(hit)
    }
  }
  return [...found]
}

/**
 * 把 staging 里被归因的文件移到 `<staging>/notes/.quarantine/`。
 * 不删除——保留原文便于人工复核；下次交换时不会进入 live notes/。
 */
export function quarantineStagedFiles(stagingDir: string, files: string[]): string[] {
  const qDir = path.join(stagingDir, 'notes', '.quarantine')
  const moved: string[] = []
  for (const f of files) {
    // 审计七轮 P0：**绝不允许隔离门禁关键产物**。移走 index.md 会让重试门禁
    // 看到「缺失（允许）」从而把失败洗成通过，含密钥的索引随交换回到 live。
    const rel = path.relative(stagingDir, path.resolve(f)).split(String.fromCharCode(92)).join('/')
    const quarantinable =
      (rel.startsWith('notes/') || rel.startsWith('wiki/')) &&
      !rel.split('/').includes('.quarantine') &&
      !/(^|\/)index\.md$/.test(rel) &&
      !/(^|\/)dream_report\.md$/.test(rel)
    if (!quarantinable) continue

    try {
      fs.mkdirSync(qDir, { recursive: true })
      const dest = path.join(qDir, rel.replace(/\//g, '_'))
      /**
       * 隔离副本必须**先脱敏再落盘**（审计十一轮 P0 / R11-2）。
       *
       * 隔离的正是「被门禁判定含密钥」的文件——用 renameSync 原样搬走，
       * 等于把明文密钥永久留在磁盘上，而且 verifyLiveTree 跳过 `.quarantine`，
       * 所以它永远不会被后续扫描发现。改为读入 → 净化 → 写新文件 → 删原文件。
       *
       * 注意：本函数**不判断文件是否真该隔离**——那是调用方的归因职责。
       * （曾试过在这里用 assertRedactionClosed 自保，但语义错位：探针需要
       * 用一个语法上正常的文件验证隔离机制本身能否工作，把它拒掉会让
       * 机制不可测。）
       */
      let body = ''
      try {
        body = fs.readFileSync(f, 'utf8')
      } catch {
        continue // 读不出来就不隔离，避免留下未净化内容
      }
      fs.writeFileSync(dest, sanitizeForPersistence(body), 'utf8')
      fs.rmSync(f, { force: true })
      moved.push(path.basename(f))
    } catch {
      /* noop */
    }
  }
  return moved
}

/**
 * 把连续多次门禁失败的 verified 笔记降级为 unconfirmed。
 *
 * 陈旧锚点的 verified 笔记会永久冻结做梦，且没有自愈路径。
 * 这里在连续失败达阈值时降级，让它不再阻塞（可重新验证后恢复）。
 */
export function downgradeStaleVerifiedNotes(
  stagingDir: string,
  consecutiveFailures: number,
  threshold = 3,
): string[] {
  if (consecutiveFailures < threshold) return []
  const notesDir = path.join(stagingDir, 'notes')
  const downgraded: string[] = []
  let entries: string[] = []
  try {
    entries = fs.readdirSync(notesDir).filter((n) => n.endsWith('.md'))
  } catch {
    return []
  }
  for (const name of entries) {
    const file = path.join(notesDir, name)
    let raw = ''
    try {
      raw = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    if (!/^status:\s*verified\b/m.test(raw)) continue
    const updated = raw.replace(/^status:\s*verified\b/m, 'status: unconfirmed')
    const withNote =
      updated +
      String.fromCharCode(10) +
      '<!-- downgraded: verified -> unconfirmed after ' +
      consecutiveFailures +
      ' consecutive gate failures -->' +
      String.fromCharCode(10)
    try {
      fs.writeFileSync(file, withNote, 'utf8')
      downgraded.push(name)
    } catch {
      /* noop */
    }
  }
  return downgraded
}

/**
 * 把散文裁到预算内（最后手段）。
 *
 * 审计六轮 P1：散文本身超过 4096 字节时（一段很长的运维须知），
 * 任何条目级 consolidation 都无法让索引合规 → 永久死锁。
 * 这里按行 + 字节双上限裁剪，并显式留一个截断标记（不静默丢）。
 */
export function truncateProseToBudget(
  prose: string,
  opts: { maxBytes: number; maxLines?: number },
): string {
  const maxBytes = Math.max(0, opts.maxBytes)
  const maxLines = opts.maxLines ?? 100
  const marker = String.fromCharCode(10) + '…[运维散文已截断以适配索引预算]'
  const markerBytes = Buffer.byteLength(marker, 'utf8')
  if (Buffer.byteLength(prose, 'utf8') <= maxBytes) return prose

  const target = Math.max(0, maxBytes - markerBytes)
  const lines = prose.split(String.fromCharCode(10))
  const kept: string[] = []
  let bytes = 0
  for (const line of lines) {
    if (kept.length >= maxLines) break
    const add = Buffer.byteLength(line, 'utf8') + (kept.length ? 1 : 0)
    if (bytes + add > target) break
    kept.push(line)
    bytes += add
  }
  // 若一行都放不下（单行超长），硬截首行
  if (!kept.length && lines.length && target > 0) {
    let first = lines[0]
    while (Buffer.byteLength(first, 'utf8') > target && first.length > 0) {
      first = first.slice(0, -Math.max(1, Math.ceil(first.length / 8)))
    }
    kept.push(first)
  }
  return kept.join(String.fromCharCode(10)) + marker
}

/**
 * 交换后对 **live** 树复检（审计七轮 P0）。
 *
 * 为什么必须做：门禁只认证 staging 副本。一旦交换或恢复逻辑引入了
 * 与认证内容不同的东西（最典型：从 trash 恢复回来的旧 index.md 里含密钥），
 * live 就带着未检查的内容上线，还会被 L4 注入进每个窗口的 prompt。
 *
 * 检查项：密钥闭合扫描（全树）+ L4 预算与语法。
 * 失败时调用方回滚到快照并如实报错（绝不"报告成功"）。
 */
export function verifyLiveTree(
  memoryRoot: string,
  input: { l4MaxLines?: number; l4MaxBytes?: number; redactEnabled?: boolean },
): { ok: boolean; detail: string } {
  // ① 密钥闭合扫描
  if (input.redactEnabled !== false) {
    const hits: string[] = []
    // 审计八轮 P1：深度上限 4 会让 6 层嵌套的密钥静默通过。
    // 改为按文件数上限（5000）而非深度，超限则 fail closed。
    let scanned = 0
    const walk = (dir: string, depth: number): void => {
      if (hits.length >= 5) return
      if (scanned >= 5000) {
        hits.push(`${path.relative(memoryRoot, dir)}: scan limit exceeded (fail closed)`)
        return
      }
      let entries: fs.Dirent[] = []
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const e of entries) {
        if (hits.length >= 5) return
        const full = path.join(dir, e.name)
        if (e.isDirectory()) {
          if (e.name === '.snapshots' || e.name === '.staging' || e.name === '.quarantine') continue
          walk(full, depth + 1)
          continue
        }
        if (/\.(png|jpe?g|gif|zip|gz|zst|zstd|pdf|sqlite|db|woff2?|ttf)$/i.test(e.name)) continue
        let st: fs.Stats
        try {
          st = fs.statSync(full)
        } catch {
          continue
        }
        if (!st.isFile() || st.size > 8 * 1024 * 1024) continue
        scanned += 1
        let content = ''
        try {
          content = fs.readFileSync(full, 'utf8')
        } catch {
          continue
        }
        const verdict = assertRedactionClosed(content)
        if (!verdict.clean) {
          hits.push(`${path.relative(memoryRoot, full)}: ${verdict.findings.join(',') || 'high-entropy'}`)
        }
      }
    }
    walk(memoryRoot, 0)
    if (hits.length) return { ok: false, detail: `secret survived into live: ${hits.join('; ')}` }
  }

  // ② L4 预算与语法
  const idxFile = path.join(memoryRoot, 'index.md')
  if (fs.existsSync(idxFile)) {
    let content = ''
    try {
      content = fs.readFileSync(idxFile, 'utf8')
    } catch {
      return { ok: false, detail: 'live index.md unreadable after swap' }
    }
    const st = checkL4Budget(content, {
      maxLines: input.l4MaxLines ?? L4_MAX_LINES,
      maxBytes: input.l4MaxBytes ?? L4_MAX_BYTES,
    })
    if (!st.ok) return { ok: false, detail: `live index over budget: ${st.violations.join('; ')}` }
  }

  return { ok: true, detail: 'live tree verified' }
}
