/**
 * Pass 1：真值校验与纠错（Mt. Moon 模式）。
 *
 * 背景：模型在会话中写下的「结论」可能是错的——它可能记错了 Pokémon 的位置，
 * 也可能把一次偶然成功的命令当成通用解。如果把这些候选直接提升为跨会话
 * 长期记忆，错误会随每个后续会话传播。
 *
 * 做法：每条 candidate 都必须拿 L1 不可变转录做交叉核对。
 *   · 能找到支持证据 → 允许晋升 verified
 *   · 被证据反驳     → 标 revoked/superseded，并记录纠错指针
 *   · 找不到证据     → 保持 candidate（不晋升，也不删除）
 *
 * 一次性任务进度（nextAction 之类）在晋升前被丢弃——那不是长期知识。
 */

export type CandidateStatus = 'candidate' | 'unconfirmed' | 'verified' | 'superseded' | 'revoked'

export interface CandidateNote {
  id: string
  status: CandidateStatus
  /** 该笔记声称的内容（正文）。 */
  claim: string
  /** 它引用的 L1 锚点，形如 "sess_042#t18"。 */
  evidence: string[]
  /** 解析出的关键断言（用于与 L1 文本比对）。 */
  assertions?: string[]
  /**
   * 主题名（可选）。用于给「不含文件路径的架构/安全不变式」归类建页——
   * 这类断言没有文件可挂，只能靠调用方给定的主题。必须是文件名安全字符。
   */
  topic?: string
}

export interface L1Evidence {
  /** 锚点 "session#turn" */
  ref: string
  /** 该轮次的实际文本（已脱敏）。 */
  text: string
}

export interface VerifyResult {
  id: string
  from: CandidateStatus
  to: CandidateStatus
  /** 判定依据。 */
  reason: string
  /** 反驳/纠正指向的锚点（revoked/superseded 时给出）。 */
  correctionRef?: string
}

/** 一次性任务进度类内容——不应晋升为长期知识。 */
const TRANSIENT_PATTERNS: RegExp[] = [
  /^next(?:Action)?\s*[:：]/i,
  /下一步|接下来|TODO|待办/i,
  /正在|currently working|in progress/i,
  /进度|progress\s*[:：]\s*\d+%/i,
]

/** 判断一条候选是否属于「一次性进度」而非可复用知识。 */
export function isTransient(claim: string): boolean {
  const text = (claim || '').trim()
  if (!text) return false
  const head = text.slice(0, 200)

  // 审计二轮 D8：旧实现只要头 200 字里出现「进度/TODO/正在」就拒，
  // 于是「进度条组件在 src/x.ts」这种**正常知识**永远无法晋升。
  //
  // 收窄为：必须整体像一句进度汇报，即同时满足
  //   a) 命中进度语气模式，且
  //   b) 看不出持久知识形态（无 file:symbol 引用、无「规则/约束/不变式」类断言词）
  const hasProgressTone = TRANSIENT_PATTERNS.some((p) => p.test(head))
  if (!hasProgressTone) return false

  // 审计三轮 P1：扩展名白名单漏了前端常见后缀，导致「TODO 列表组件在
  // src/todo.tsx:TodoList」这类正常知识被当成进度汇报丢掉。
  const looksDurable =
    /[A-Za-z0-9_./-]+\.(?:tsx?|jsx?|vue|svelte|css|py|go|rs|java|kt|swift|rb|php|cs|cpp?|h|md|json|ya?ml)(?::[A-Za-z_$][A-Za-z0-9_$]*)?/.test(
      text,
    ) ||
    /规则|约束|不变式|契约|trap|invariant|constraint|must\s+not|should\s+not|never\s+/i.test(text) ||
    /^#{1,6}\s/m.test(text)

  return !looksDurable
}

/**
 * 从证据里抽出「可比对的关键词」。
 *
 * 简化策略：取长度 >= 3 的英文标识符与长度 >= 2 的中文片段，
 * 作为断言是否被支持的判据（不做完整 NLP）。
 */
/** 英文停用词：不承载断言内容，参与匹配会制造假共现。 */
const STOPWORDS = new Set([
  'the', 'and', 'are', 'was', 'were', 'has', 'have', 'had', 'for', 'but', 'not',
  'with', 'this', 'that', 'from', 'they', 'them', 'can', 'could', 'should', 'would',
  'will', 'may', 'might', 'must', 'its', 'his', 'her', 'their', 'our', 'you', 'your',
  'all', 'any', 'some', 'each', 'more', 'most', 'other', 'into', 'than', 'then',
  'there', 'these', 'those', 'been', 'being', 'does', 'did', 'doing', 'which', 'what',
])

export function extractKeywords(text: string, max = 24): string[] {
  const out = new Set<string>()
  const identifiers = text.match(/[A-Za-z_][A-Za-z0-9_.-]{2,}/g) || []
  for (const id of identifiers.slice(0, max)) {
    const low = id.toLowerCase()
    if (STOPWORDS.has(low)) continue
    out.add(low)
  }
  const cjk = text.match(/[\u4e00-\u9fff]{2,8}/g) || []
  for (const c of cjk.slice(0, max)) {
    if (/^(我们|你们|他们|这个|那个|就是|可以|应该|还有|因为|所以|但是)$/.test(c)) continue
    out.add(c)
  }
  return [...out]
}

/**
 * Mt. Moon 校验：把候选断言与 L1 证据比对。
 *
 * 判定规则（确定性，无随机）：
 *   1. 无证据锚点               → unconfirmed（保持待验）
 *   2. 证据锚点全部找不到       → unconfirmed（不能晋升）
 *   3. 断言关键词覆盖率 >= 0.5  → verified（有支撑）
 *   4. 覆盖率 < 0.5 且证据里有
 *      明确的否定语境           → revoked
 *   5. 其余                     → unconfirmed
 */
export function verifyCandidate(candidate: CandidateNote, evidence: L1Evidence[]): VerifyResult {
  const id = candidate.id
  const from = candidate.status

  // 一次性进度：直接丢弃晋升资格（保持 candidate，交由上层决定不落 L2）
  if (isTransient(candidate.claim)) {
    return { id, from, to: 'candidate', reason: 'transient progress content — not promoted to durable memory' }
  }

  if (!candidate.evidence?.length) {
    return { id, from, to: 'unconfirmed', reason: 'no L1 evidence anchors cited' }
  }

  const byRef = new Map(evidence.map((e) => [e.ref, e]))
  const found = candidate.evidence.map((r) => byRef.get(r)).filter(Boolean) as L1Evidence[]

  if (!found.length) {
    return {
      id,
      from,
      to: 'unconfirmed',
      reason: `cited anchors not present in L1 index (${candidate.evidence.join(', ')}) — cannot promote without ground truth`,
    }
  }

  const claimKeywords = extractKeywords(candidate.claim)
  if (!claimKeywords.length) {
    return { id, from, to: 'unconfirmed', reason: 'claim has no extractable keywords to verify' }
  }

  const corpus = found.map((e) => e.text).join('\n').toLowerCase()
  let hit = 0
  for (const k of claimKeywords) {
    if (corpus.includes(k.toLowerCase())) hit++
  }
  const coverage = hit / claimKeywords.length

  // 反驳优先于支撑：证据里出现否定语境且覆盖断言关键词时，即便字面关键词
  // 重合度高也必须判 revoked（探针 P5.1 实测：Mt. Moon 的「不在第一层」
  // 与「在第一层」字面高度重合，仅靠覆盖率会误判 verified）。
  const contradiction = found.find((e) => isContradicting(e.text, claimKeywords, candidate.claim))
  if (contradiction) {
    return {
      id,
      from,
      to: 'revoked',
      reason: `L1 evidence contradicts claim (keyword coverage ${(coverage * 100).toFixed(0)}%)`,
      correctionRef: contradiction.ref,
    }
  }

  // 审计二轮 D8：纯关键词覆盖不是蕴含。两类最常见的假阳性要单独拦：
  //   a) 数值冲突：断言说 100/4096，证据说 50/2048 → 必须 revoke
  //   b) 极性冲突：断言说 "X fails"，证据说 "X correctly enforces" → 必须 revoke
  const numericConflict = found.find((e) => hasNumericConflict(candidate.claim, e.text))
  if (numericConflict) {
    return {
      id,
      from,
      to: 'revoked',
      reason: 'numeric constants in evidence contradict the claim',
      correctionRef: numericConflict.ref,
    }
  }
  const polarityConflict = found.find((e) => hasPolarityConflict(candidate.claim, e.text))
  if (polarityConflict) {
    return {
      id,
      from,
      to: 'revoked',
      reason: 'evidence asserts the opposite polarity for the same predicate',
      correctionRef: polarityConflict.ref,
    }
  }

  if (coverage >= 0.5) {
    return {
      id,
      from,
      to: 'verified',
      reason: `evidence supports claim (keyword coverage ${(coverage * 100).toFixed(0)}% across ${found.length} anchor(s))`,
    }
  }

  return {
    id,
    from,
    to: 'unconfirmed',
    reason: `insufficient evidence support (keyword coverage ${(coverage * 100).toFixed(0)}%)`,
  }
}

/**
 * 证据是否反驳断言。
 *
 * 判据（任一成立即视为反驳）：
 *   a) 证据含否定语境 + 断言关键词；且
 *   b) 否定词与断言中「同位置的关键实体」相邻（用序号词/方位词对齐），
 *      这样「不在第一层」能反驳「在第一层」，但「不在第一层」不会反驳
 *      「在第二层」这类本来就正确的断言。
 */
function isContradicting(text: string, keywords: string[], claim: string): boolean {
  const lower = text.toLowerCase()
  const claimLower = claim.toLowerCase()

  // 审计七轮 P1：**自证据不可能反驳自己**。
  // 旧实现里 "must never return stale data" 这类带否定词的不变式，
  // 因为 claim 原文就出现在证据里（关键词 100% 命中）+ 含 "never"，
  // 被判定为「证据反驳断言」→ 40/40 条合法负向不变式全部被 revoke。
  //
  // 规则：若证据包含断言原文（归一化后），直接返回 false（不构成反驳）。
  // 审计八轮 P1：归一化必须剥离首尾标点，否则「claim 带句号、evidence 不带」
  // 会让自证据短路失效（'Auth must never return stale data.' vs '...data'）。
  const norm = (t: string): string =>
    t
      .replace(/^[-*\s]+/, '')
      .replace(/\s+/g, ' ')
      .replace(/[.,;:!?。，；：！？]+$/, '')
      .trim()
  const nc = norm(claimLower)
  const nt = norm(lower)
  if (nc.length >= 12 && nt.includes(nc)) return false

  // 强否定（明确否定词）：出现即可参与判定
  const strongNegation = /(not|isn'?t|wasn'?t|never|incorrect|wrong|不是|并非|不对|并没有|未能|无法|错误|失败)/
  // 弱否定（单字「不/非/无/未」）：只有紧邻方位/序位词时才算否定，
  // 否则「不错」「无用」之类会误伤正常断言。
  const POSITIONS = ['第一层', '第二层', '第三层', '第四层', 'first', 'second', 'third', 'fourth']

  const hasStrong = strongNegation.test(lower)
  const weakAdjacent = new RegExp(`[不非无未]\\s*(?:在|于|是)?\\s*(?:${POSITIONS.join('|')})`).test(lower)
  if (!hasStrong && !weakAdjacent) return false

  let hit = 0
  for (const k of keywords) {
    if (lower.includes(k.toLowerCase())) hit++
  }
  if (hit === 0) return false

  // 方位/序位词对齐：claim 说的位置与证据提到的位置重合，且证据带否定
  // → 该位置被排除，断言被反驳。
  const claimPos = POSITIONS.filter((p) => claimLower.includes(p))
  const evidencePos = POSITIONS.filter((p) => lower.includes(p))
  if (claimPos.length && evidencePos.length) {
    return claimPos.some((p) => evidencePos.includes(p))
  }
  // 非方位类断言（审计 D9 修复）：
  // 旧实现只要有强否定就判反驳，于是「cache is enabled」碰上证据里
  // 「earlier build did not run tests」也会被 revoke——L1 片段里 'failed'
  // 极常见，会把已验证知识系统性摧毁。
  //
  // 现在要求「否定语境」与「断言关键词」在**同一句**里共现才算反驳：
  // 否定必须否的是这条断言本身，而不是句子里别的什么东西。
  return hasNegationAdjacentToKeyword(lower, keywords)
}

/** 否定词与断言关键词是否落在同一个句子里。 */
function hasNegationAdjacentToKeyword(text: string, keywords: string[]): boolean {
  const NEG = /(not|isn'?t|wasn'?t|never|incorrect|wrong|不是|并非|不对|并没有|未能|无法|错误|失败)/
  // 按句末标点切句（用构造器避开字面量里的换行转义问题）
  const sentenceSplit = new RegExp('[.!?。！？;；' + String.fromCharCode(10) + ']')
  const sentences = text.split(sentenceSplit)
  for (const sentence of sentences) {
    if (!NEG.test(sentence)) continue
    for (const k of keywords) {
      if (sentence.includes(k.toLowerCase())) return true
    }
  }
  return false
}

/** 批量校验并只在状态真的变化时产出结果（便于生成最小 diff）。 */
export function verifyAll(candidates: CandidateNote[], evidence: L1Evidence[]): VerifyResult[] {
  const out: VerifyResult[] = []
  for (const c of candidates) {
    const r = verifyCandidate(c, evidence)
    if (r.to !== r.from) out.push(r)
    else if (r.reason.startsWith('transient')) out.push(r) // 显式记录「不晋升」的决定
  }
  return out
}

// ───────────────────── Borges 膨胀断路器 ─────────────────────

export interface BorgesReport {
  ratio: number
  level: 'ok' | 'warn' | 'block'
  message: string
}

/**
 * wiki 膨胀比值检查（Borges 断路器）。
 *
 * 比值 = wiki 总字节 / 被索引源语料总字节。
 * Anthropic 的观察是：笔记一旦脱离「源」的自约束，就会自我繁殖——
 * 最后 wiki 比它描述的系统还大，且充满过时/重复条目。
 *
 *   0.6x → 警告（应开始合并）
 *   0.8x → 硬阻断新页面创建，强制合并/裁剪
 */
/**
 * wiki 膨胀比值检查（Borges 断路器）。
 *
 * 审计 D10 修复：旧调用方把 corpusBytes 传成「wiki 目录字节 + 1」，
 * 即比值恒 ≈1.0 → 任何非空 wiki 永久 block、第一页都建不了。
 * 现在要求调用方传**真实的上游语料量**（L1 索引的源码/转录字节），
 * 且显式拒绝自指输入（corpus 与 wiki 同源）。
 *
 * @param wikiBytes wiki 目录总字节
 * @param corpusBytes 被索引的上游语料总字节（**不能是 wiki 自身**）
 */
export function checkBorges(wikiBytes: number, corpusBytes: number, maxRatio = 0.8, warnRatio = 0.6): BorgesReport {
  // 语料为 0 时不能算比值；视为 ok（新项目没有可膨胀的基线）
  if (corpusBytes <= 0) {
    return { ratio: 0, level: 'ok', message: 'no indexed corpus yet — ratio not applicable' }
  }
  // 自指防御：wiki 比语料还大 ⇒ corpusBytes 显然是 wiki 自己，拒绝判定
  if (wikiBytes >= corpusBytes && wikiBytes > 0) {
    return {
      ratio: corpusBytes > 0 ? wikiBytes / corpusBytes : 0,
      level: 'ok',
      message: 'corpus size looks self-referential (wiki >= corpus) — check ignored; pass real upstream corpus bytes',
    }
  }
  const ratio = wikiBytes / corpusBytes
  if (ratio >= maxRatio) {
    return {
      ratio,
      level: 'block',
      message: `wiki/corpus = ${ratio.toFixed(2)}x >= ${maxRatio}x — new page creation blocked, force merge/prune pass`,
    }
  }
  if (ratio >= warnRatio) {
    return {
      ratio,
      level: 'warn',
      message: `wiki/corpus = ${ratio.toFixed(2)}x >= ${warnRatio}x — consolidate before adding more pages`,
    }
  }
  return { ratio, level: 'ok', message: `wiki/corpus = ${ratio.toFixed(2)}x` }
}

/** 计算目录里所有 .md 文件的总字节。 */
export function dirMarkdownBytes(dir: string, fsMod: typeof import('node:fs'), pathMod: typeof import('node:path')): number {
  let total = 0
  const walk = (cur: string): void => {
    let entries: any[] = []
    try {
      entries = fsMod.readdirSync(cur, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const p = pathMod.join(cur, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.isFile() && e.name.endsWith('.md')) {
        try {
          total += fsMod.statSync(p).size
        } catch {
          /* noop */
        }
      }
    }
  }
  walk(dir)
  return total
}

// ───────────────── 跨会话断链修复 ─────────────────

export interface LinkRepair {
  file: string
  /** 原始引用的目标（[[...]] 内的文本或相对路径）。 */
  target: string
  /** 处理方式：已存在 / 创建存根 / 保持原样。 */
  action: 'exists' | 'stub-created' | 'unchanged'
  /** 修复后写入的路径（stub-created 时给出）。 */
  createdPath?: string
}

/**
 * 跨会话链接修复。
 *
 * 扫描 wiki 下所有 md 里的 `[[Page Name]]` 与相对路径链接，检查目标是否存在：
 *   · 已存在 → 不动
 *   · 不存在 → 创建最小存根页（只有标题 + 占位说明），保证链接不再悬空
 *
 * 为什么建存根而不是删链接：悬空链接是「未来要写的页」的信号。
 * 直接删掉会永久丢失这个意图；建存根则把意图保留成可见的待办。
 */
export function repairLinks(opts: {
  wikiDir: string
  fsMod: typeof import('node:fs')
  pathMod: typeof import('node:path')
  /** 最多创建多少个存根（防止一次修出几十个空页）。 */
  maxStubs?: number
}): LinkRepair[] {
  const { wikiDir, fsMod, pathMod } = opts
  const maxStubs = opts.maxStubs ?? 10
  const out: LinkRepair[] = []
  const existing = new Set<string>()
  const mdFiles: string[] = []

  const walk = (cur: string): void => {
    let entries: any[] = []
    try {
      entries = fsMod.readdirSync(cur, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const p = pathMod.join(cur, e.name)
      if (e.isDirectory()) walk(p)
      else if (e.isFile() && e.name.endsWith('.md')) {
        mdFiles.push(p)
        existing.add(pathMod.basename(e.name, '.md'))
      }
    }
  }
  walk(wikiDir)

  const stubbed = new Set<string>()
  for (const file of mdFiles) {
    let text = ''
    try {
      text = fsMod.readFileSync(file, 'utf8')
    } catch {
      continue
    }

    // wikilink: [[Page Name]] 或 [[Page Name|显示文本]]
    const wikiLinkRe = /\[\[([^\]|]+)(?:\|[^\]]*)?\]\]/g
    let m: RegExpExecArray | null
    while ((m = wikiLinkRe.exec(text)) !== null) {
      const target = m[1].trim()
      const slug = sanitizeLink(target)
      if (!target || existing.has(slug) || stubbed.has(slug)) {
        out.push({ file, target, action: 'exists' })
        continue
      }
      if (out.filter((r) => r.action === 'stub-created').length >= maxStubs) {
        out.push({ file, target, action: 'unchanged' })
        continue
      }
      // 建存根
      const stubPath = pathMod.join(wikiDir, slug + '.md')
      try {
        fsMod.writeFileSync(
          stubPath,
          `# ${target}\n\n> 该页由链接修复自动创建：别处引用了它但内容尚未写入。\n> 请在下次做梦时补全，或确认该引用应移除。\n`,
          'utf8',
        )
        stubbed.add(slug)
        existing.add(slug)
        out.push({ file, target, action: 'stub-created', createdPath: stubPath })
      } catch {
        out.push({ file, target, action: 'unchanged' })
      }
    }

    // 相对路径链接: [text](page.md) —— 仅检查同目录
    const relLinkRe = /\[[^\]]*\]\((?!https?:)([^)#]+\.md)(?:#[^)]*)?\)/g
    while ((m = relLinkRe.exec(text)) !== null) {
      const target = m[1].trim()
      const abs = pathMod.resolve(pathMod.dirname(file), target)
      if (fsMod.existsSync(abs)) {
        out.push({ file, target, action: 'exists' })
        continue
      }
      const slug = sanitizeLink(pathMod.basename(target, '.md'))
      if (stubbed.has(slug) || existing.has(slug)) {
        out.push({ file, target, action: 'exists' })
        continue
      }
      if (out.filter((r) => r.action === 'stub-created').length >= maxStubs) {
        out.push({ file, target, action: 'unchanged' })
        continue
      }
      const stubPath = pathMod.join(pathMod.dirname(file), slug + '.md')
      try {
        fsMod.writeFileSync(stubPath, `# ${slug}\n\n> 由链接修复自动创建（相对链接触发）。\n`, 'utf8')
        stubbed.add(slug)
        existing.add(slug)
        out.push({ file, target, action: 'stub-created', createdPath: stubPath })
      } catch {
        out.push({ file, target, action: 'unchanged' })
      }
    }
  }

  return out
}

/** 链接目标 → 文件名 slug。 */
function sanitizeLink(target: string): string {
  return String(target || '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9_.\-\u4e00-\u9fff]/g, '')
    .slice(0, 100) || 'untitled'
}

/**
 * 数值冲突检测：断言与证据都提到数字时，若同类数字集合不相交则视为冲突。
 *
 * 只比较「单位一致」的数字（如都带 lines/bytes/ms/tokens），避免把
 * 版本号、日期、行号之类误判成冲突。
 */
export function hasNumericConflict(claim: string, evidence: string): boolean {
  /**
   * 数值 + 单位。
   *
   * 审计十轮 P0：旧单位表只有英文（lines/bytes/ms/tokens…），于是中文
   *   claim「索引上限是 100 行」vs evidence「索引上限是 50 行」
   * 里两个数字都没有单位 → hasNumericConflict 看不到，直接判 verified
   * 并把矛盾写进 L2，构成记忆毒化。这里补齐中文量词，并把「行/条/次/个/项/页」
   * 等常见计数单位纳入。
   */
  const unitRe =
    /(\d[\d,]*)\s*(lines?|bytes?|kb|mb|gb|ms|s|seconds?|tokens?|chars?|files?|pages?|rows?|entries|items?|条|行|次|个|项|页|字节|毫秒|秒|分钟|字符|文件|令牌|条目|轮)/gi
  const grab = (text: string): Set<string> => {
    const set = new Set<string>()
    let m: RegExpExecArray | null
    unitRe.lastIndex = 0
    while ((m = unitRe.exec(text)) !== null) {
      const n = m[1].replace(/,/g, '')
      const unit = m[2].toLowerCase().replace(/s$/, '')
      set.add(`${unit}:${n}`)
    }
    return set
  }
  const claimNums = grab(claim)
  const evNums = grab(evidence)
  if (!claimNums.size || !evNums.size) return false

  // 按单位分组比较：任一单位在两边都有值但不相等 → 冲突
  const byUnit = (set: Set<string>): Map<string, Set<string>> => {
    const map = new Map<string, Set<string>>()
    for (const item of set) {
      const [unit, n] = item.split(':')
      if (!map.has(unit)) map.set(unit, new Set())
      map.get(unit)!.add(n)
    }
    return map
  }
  // 审计三轮 P1：不能「同单位但不同主体」就判冲突。
  // 反例：claim「cache TTL is 60 s」 vs evidence「retry timeout is 30 s」
  // 会把真实断言误判为角色冲突。必须要求该数字所在**分句**与断言共享主语。
  const splitClauses = (text: string): string[] =>
    text.split(/[.!?。！？;；\n]/).map((c) => c.trim()).filter(Boolean)

  const claimClauses = splitClauses(claim)
  const evClauses = splitClauses(evidence)

  /**
   * 断言主语：必须有实质区分力。
   *
   * 审计十轮 P1：旧实现取 `extractKeywords(claim).filter(len>=4)`，于是
   * 单位词本身（`seconds` / `lines` / `bytes`）也被当作主语——`cache TTL
   * is 60 seconds` 与 `retry timeout is 30 seconds` 因共享 `seconds`
   * 被判「同主语数值冲突」而误 revoke 真实断言。
   *
   * 修复：剔掉单位词与纯数字，只保留真正标识主体的词。
   */
  const UNIT_WORDS = new Set([
    'lines', 'line', 'bytes', 'byte', 'seconds', 'second', 'secs', 'sec',
    'milliseconds', 'millisecond', 'ms', 'tokens', 'token', 'chars', 'char',
    'characters', 'character', 'files', 'file', 'pages', 'page', 'rows', 'row',
    'entries', 'entry', 'items', 'item', 'kb', 'mb', 'gb', 'minutes', 'minute',
  ])
  const claimSubjects = extractKeywords(claim).filter(
    (k) => k.length >= 3 && !UNIT_WORDS.has(k.toLowerCase()) && !/^\d+$/.test(k),
  )

  const cm = byUnit(claimNums)
  const em = byUnit(evNums)
  for (const [unit, cvals] of cm) {
    const evals = em.get(unit)
    if (!evals) continue
    const overlap = [...cvals].some((v) => evals.has(v))
    if (overlap) continue

    // 数值不同：只有当证据里那个「不同数值」所在分句，与**断言中含同单位的
    // 那个分句**共享主语时才算冲突。
    //
    // 审计十轮 P1 两轮修正：
    //   · 阈值从 >=1 提到 >=2 会漏掉真冲突（单分句断言只有 1 个主体词）
    //   · 正确判据不是「共享词数」，而是「**两个分句在谈同一主体**」——
    //     所以先定位断言里含该单位的分句，再要求证据分句与**它**共享主语，
    //     而不是与整条断言共享。
    // 反例仍是：`cache TTL is 60 seconds` vs `retry timeout is 30 seconds`
    // ——断言分句主体是 cache/TTL，证据分句是 retry/timeout，无共享。
    const claimUnitClause = claimClauses.find((clause) => {
      unitRe.lastIndex = 0
      const hit = unitRe.test(clause)
      unitRe.lastIndex = 0
      return hit
    })
    const claimClauseSubjects = claimUnitClause
      ? extractKeywords(claimUnitClause).filter(
          (k) => k.length >= 3 && !UNIT_WORDS.has(k.toLowerCase()) && !/^\d+$/.test(k),
        )
      : claimSubjects

    const conflictingClause = evClauses.find((clause) => {
      unitRe.lastIndex = 0
      if (!unitRe.test(clause)) {
        unitRe.lastIndex = 0
        return false
      }
      unitRe.lastIndex = 0
      const shared = claimClauseSubjects.filter((k) => clause.toLowerCase().includes(k))
      return shared.length >= 1
    })
    if (conflictingClause) return true
    // 断言自身只有一个分句且无共享主语信息时，保持保守（不判冲突）
  }
  return false
}

// 反义对：两侧必须语义互斥。
//
// 关键陷阱（审计九轮 P0）：两侧常互为子串——`must not` 含 `must`、`disallow`
// 含 `allow`、`不允许` 含 `允许`。逐侧独立 test 会让同一个短语同时命中 a 和 b，
// 于是「一侧只含 A、另一侧只含 B」永远不成立，翻转漏判。因此必须先取所有匹配
// 区间，再剔除被对侧区间完整覆盖的那些。
const ANTONYM_PAIRS: [RegExp, RegExp][] = [
  [/\bnever\b/i, /\balways\b/i],
  [/\bmust\s+not\b|\bmustn'?t\b/i, /\bmust\b/i],
  [/\bdisabled?(?=\b|\s)/i, /\benabled?(?=\b|\s)/i],
  [/\bdisallow(?:ed|s)?\b/i, /\ballow(?:ed|s)?\b/i],
  [/\bforbid(?:den|s)?\b|\bprohibit(?:ed|s)?\b/i, /\bpermit(?:ted|s)?\b|\ballow(?:ed|s)?\b/i],
  [/\bimmutable\b|\bread-?only\b/i, /\bmutable\b|\bwritable\b/i],
  [/\bbefore\b/i, /\bafter\b/i],
  [/\bincreas(?:e|es|ed|ing)\b/i, /\bdecreas(?:e|es|ed|ing)\b/i],
  [/\binclude[sd]?\b/i, /\bexclude[sd]?\b/i],
  [/\brequired?\b/i, /\boptional\b/i],
  [/\bsync(?:hronous)?\b/i, /\basync(?:hronous)?\b/i],
  [/\bencrypt(?:ed|s|ion)?\b/i, /\bdecrypt(?:ed|s|ion)?\b/i],
  [/\bpersist(?:ed|s|ent)?\b/i, /\bephemeral\b|\bin-?memory\b/i],
  [/禁止|不允许/, /允许/],
  [/不得|不可|不能/, /必须|应该/],
  [/禁用|关闭/, /启用|开启/],
  [/之前|以前/, /之后|以后/],
  [/递增|增加/, /递减|减少/],
  [/同步/, /异步/],
  [/持久化|落盘/, /内存中|临时|短暂/],
]

type Range = [number, number]

/** 收集 regex 在文本中的全部非空匹配区间。 */
function matchRanges(text: string, re: RegExp): Range[] {
  const flags = re.flags.includes('g') ? re.flags : re.flags + 'g'
  const scan = new RegExp(re.source, flags.replace('y', ''))
  const out: Range[] = []
  let m: RegExpExecArray | null
  while ((m = scan.exec(text)) !== null) {
    if (m[0].length === 0) {
      scan.lastIndex++
      continue
    }
    out.push([m.index, m.index + m[0].length])
  }
  return out
}

/** 某侧是否有不被对侧区间完整覆盖的独立命中。 */
function hasUncovered(ranges: Range[], other: Range[]): boolean {
  return ranges.some(([s, e]) => !other.some(([os, oe]) => s >= os && e <= oe))
}

/**
 * 反义翻转检测。要求 claim 与 evidence 共享具体谓词（sharedKeywords 非空），
 * 且一侧只含 A、另一侧只含 B，才判翻转。这避免「always flush before commit」
 * 这类同向表述被 `before`/`after` 对误伤。
 */
function hasAntonymInversion(claim: string, evidence: string, sharedKeywords: string[]): boolean {
  if (!sharedKeywords.length) return false
  for (const [a, b] of ANTONYM_PAIRS) {
    const claimA = matchRanges(claim, a)
    const claimB = matchRanges(claim, b)
    const evA = matchRanges(evidence, a)
    const evB = matchRanges(evidence, b)

    const claimOnlyA = hasUncovered(claimA, claimB)
    const claimOnlyB = hasUncovered(claimB, claimA)
    const evOnlyA = hasUncovered(evA, evB)
    const evOnlyB = hasUncovered(evB, evA)

    if (claimOnlyA && !claimOnlyB && evOnlyB && !evOnlyA) return true
    if (claimOnlyB && !claimOnlyA && evOnlyA && !evOnlyB) return true
  }
  return false
}

/**
 * 极性冲突检测：断言与证据讨论同一谓词，但一个说它成立、一个说它失败。
 *
 * 例：claim "allocateSections fails the shrink budget"
 *     evidence "allocateSections correctly enforces the shrink budget"
 */
export function hasPolarityConflict(claim: string, evidence: string): boolean {
  const claimLower = claim.toLowerCase()
  const evLower = evidence.toLowerCase()

  // 需要共享一个足够具体的谓词（避免只靠停用词共现）
  //
  // 中文不能只靠 extractKeywords：它把整段 CJK 连续串当作一个 token，
  // 于是「禁止外部调用」与「允许外部调用」没有任何共享 token，反义检测被
  // 早退吞掉。补一层 CJK bigram 交集作为共享谓词证据。
  const ck = extractKeywords(claimLower).filter((k) => k.length >= 4)
  const shared = ck.filter((k) => evLower.includes(k))
  const cjkBigrams = (text: string): string[] => {
    const out: string[] = []
    for (const run of text.match(/[\u4e00-\u9fff]+/g) ?? []) {
      for (let i = 0; i + 2 <= run.length; i++) out.push(run.slice(i, i + 2))
    }
    return out
  }
  const claimBigrams = new Set(cjkBigrams(claimLower))
  const sharedCjk = [...new Set(cjkBigrams(evLower))].filter((b) => claimBigrams.has(b))
  if (shared.length < 1 && sharedCjk.length < 1) return false

  // 审计九轮 P0：反义对检测（never/always、must not/must、enabled/disabled…）。
  // 旧实现只认「失败/成功」谓词极性，于是「must never X」被「must always X」
  // 判为 verified——这是真实的记忆毒化路径。
  if (hasAntonymInversion(claimLower, evLower, shared.length ? shared : sharedCjk)) return true

  const NEGATIVE = /(fails?|failed|failing|broken|breaks?|violat\w*|incorrect|wrong|rejects?|regress\w*|丢失|失败|破坏|违反|错误)/
  const POSITIVE = /(correctly|properly|enforces?|works?|passes?|succeeds?|guarantees?|正确|通过|保证|成立)/

  const claimNeg = NEGATIVE.test(claimLower)
  const claimPos = POSITIVE.test(claimLower)
  const evPos = POSITIVE.test(evLower)
  const evNeg = NEGATIVE.test(evLower)

  // 断言负面 + 证据正面（或反之）→ 极性冲突
  if (claimNeg && !claimPos && evPos && !evNeg) return true
  if (claimPos && !claimNeg && evNeg && !evPos) return true
  return false
}
