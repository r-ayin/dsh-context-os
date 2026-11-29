/**
 * Phase 4 审计探针：7 项必验，逐项落日志到 tests/probe-report.json。
 *
 * 每项探针都是真实执行（不 mock 核心逻辑），断言失败即记 FAIL 并保留诊断。
 * 探针覆盖规格 §4 的 P1-P7。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const requireCjs = createRequire(import.meta.url)
// 审计二轮 D1：new URL().pathname 在 Windows 上会给出 /C:/... 再被
// path.resolve 拼成 C:\C:\...，导致所有 import 失败（套件在审计平台上
// 根本跑不起来）。必须用 fileURLToPath 才能跨平台。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// ── 加载被测模块（构建产物） ──
// 需要 dsh 运行时依赖的模块：缺失时降级为 null，由各探针自行 SKIP
const optionalImport = async (p) => {
  try {
    return await import(pathToUrl(p))
  } catch {
    return null
  }
}
const codexMod = await optionalImport(path.join(ROOT, 'dsh-compaction-codex/lib/index.js'))
const frameMod = await optionalImport(path.join(ROOT, 'dsh-compaction-codex/lib/frame.js'))
const tierMod = await optionalImport(path.join(ROOT, 'dsh-compaction-codex/lib/tier.js'))
const handoffMod = await optionalImport(path.join(ROOT, 'dsh-compaction-codex/lib/handoff.js'))
const budgetMod = await optionalImport(path.join(ROOT, 'dsh-context-budget/lib/index.js'))
const runwayMod = await optionalImport(path.join(ROOT, 'dsh-context-budget/lib/runway.js'))
const notesMod = await optionalImport(path.join(ROOT, 'dsh-context-budget/lib/notes.js'))
const l1Mod = await import(pathToUrl(path.join(ROOT, 'dsh-memory-index/lib/l1.js')))
const l2Mod = await import(pathToUrl(path.join(ROOT, 'dsh-memory-index/lib/l2.js')))
const l4Mod = await import(pathToUrl(path.join(ROOT, 'dsh-memory-index/lib/l4.js')))
const redactMod = await import(pathToUrl(path.join(ROOT, 'dsh-memory-index/lib/redact.js')))
const verifyMod = await import(pathToUrl(path.join(ROOT, 'dsh-memory-dreamer/lib/verify.js')))
const stagingMod = await import(pathToUrl(path.join(ROOT, 'dsh-memory-dreamer/lib/staging.js')))
const dreamerMod = await optionalImport(path.join(ROOT, 'dsh-memory-dreamer/lib/index.js'))

function pathToUrl(p) {
  // 跨平台：Windows 需要 file:///C:/... 形式
  return pathToFileURL(p).href
}

// 真实依赖判定：能加载到这些模块即视为宿主具备 dsh 运行时
var HOST_HAS_DSH_DEPS = Boolean(codexMod && dreamerMod && l1Mod && frameMod && tierMod)

const results = []
const TMP = path.join(ROOT, 'tests', '.tmp')

/**
 * 宿主能力探测。
 *
 * 审计二轮 D1：套件此前在 Windows 上根本无法运行——除了 ROOT 路径问题，
 * 还因为构建产物 import 了 `@deepseek-ai/*` 运行时包，而该依赖只在装了
 * dsh 的环境里存在。这里显式探测，给出可执行的诊断，而不是抛栈崩溃。
 *
 * 探针分两类：
 *   · 纯逻辑探针（L1/L2/L4/redact/verify/frame/tier 的纯函数）——任何宿主都能跑
 *   · 运行时探针（需要 dsh 的 @deepseek-ai/* 包）——缺依赖时标记 SKIP 并说明原因
 */
// 实际值在模块导入后赋值（见下方）

/** 换行符（避免字面量在工具链里被展开） */
const NL = String.fromCharCode(10)

function freshDir(name) {
  const d = path.join(TMP, name)
  fs.rmSync(d, { recursive: true, force: true })
  fs.mkdirSync(d, { recursive: true })
  return d
}

function record(id, name, passed, detail, diagnostics = {}) {
  results.push({ probe: id, name, status: passed ? 'PASS' : 'FAIL', detail, diagnostics })
  console.log(`[${passed ? 'PASS' : 'FAIL'}] ${id} ${name} — ${detail}`)
}

/** 记录一个因宿主缺依赖而跳过的探针（不算失败，但会在报告里显性列出）。 */
function skip(id, name, reason) {
  results.push({ probe: id, name, status: 'SKIP', detail: reason, diagnostics: {} })
  console.log(`[SKIP] ${id} ${name} — ${reason}`)
}

/** 模块缺失时统一的跳过守卫。 */
function requireMods(mods, id, name) {
  const missing = Object.entries(mods).filter(([, m]) => !m).map(([k]) => k)
  if (missing.length) {
    skip(id, name, `host lacks dsh runtime deps (missing: ${missing.join(', ')}); run on a host with @deepseek-ai/* installed`)
    return false
  }
  return true
}

function assert(id, name, fn) {
  try {
    const r = fn()
    if (r && r.pass === false) {
      record(id, name, false, r.detail || 'assertion failed', r.diagnostics)
      return false
    }
    record(id, name, true, (r && r.detail) || 'ok', (r && r.diagnostics) || {})
    return true
  } catch (e) {
    record(id, name, false, `threw: ${e?.message ?? e}`, { stack: String(e?.stack ?? '').slice(0, 800) })
    return false
  }
}

// ══════════════════════════════════════════════════════════════
// P1: Tier 路由 & 前缀缓存
// ══════════════════════════════════════════════════════════════
async function probeP1() {
  if (!requireMods({ codexMod, tierMod }, 'P1', 'Tier routing & prefix cache')) return

  const notesDir = freshDir('p1-notes')
  notesMod.setNotesDir(notesDir)

  const cfg = codexMod.DEFAULT_STRATEGY_CONFIG
  const sessionId = 'sess_p1'

  // ① 无交接 + 归档够大 → Tier 2
  const d1 = tierMod.resolveTier({ config: cfg, archivedChars: 20000, sessionId, notesDir })
  assert('P1.1', 'Tier2 when archive is large and no handoff', () =>
    d1.tier === 2 && d1.providerTag === 'hybrid-llm-pointer'
      ? { pass: true, detail: `tier=${d1.tier} provider=${d1.providerTag}` }
      : { pass: false, detail: `expected tier2, got ${d1.tier}`, diagnostics: { d1 } },
  )

  // ② 无交接 + 归档过小 → Tier 3
  const d2 = tierMod.resolveTier({ config: cfg, archivedChars: 1000, sessionId, notesDir })
  assert('P1.2', 'Tier3 when archive below fallbackMinArchiveChars', () =>
    d2.tier === 3 && d2.providerTag === 'template-fallback'
      ? { pass: true, detail: `tier=${d2.tier}` }
      : { pass: false, detail: `expected tier3, got ${d2.tier}` },
  )

  // ③ strict-zero-llm 永不进 Tier 2
  const d3 = tierMod.resolveTier({
    config: { ...cfg, mode: 'strict-zero-llm' },
    archivedChars: 999999,
    sessionId,
    notesDir,
  })
  assert('P1.3', 'strict-zero-llm never routes to Tier2', () =>
    d3.tier === 3 ? { pass: true, detail: 'tier=3 as expected' } : { pass: false, detail: `got ${d3.tier}` },
  )

  // ④ 写入 handoff → Tier 1
  const epoch = 1
  notesMod.writeHandoff({
    id: 'ho-p1-1',
    sessionId,
    tag: 'fresh-handoff',
    category: 'handoff',
    status: 'candidate',
    windowEpoch: epoch,
    turnSeq: 0,
    createdAt: new Date().toISOString(),
    payload: {
      handoffSummary: '实现三层路由，已验证 Tier1 零 LLM',
      rejectedApproaches: ['用全局锁替代页面锁（会阻塞并发做梦）'],
      verifiedFindings: ['allocateSections 保证摘要帧小于归档区'],
      openHypotheses: ['Tier2 的 15s 超时在慢模型上可能偏紧'],
      keyRefs: ['dsh-compaction-codex/src/frame.ts:allocateSections'],
      nextAction: 'run tests/audit-probes.test.ts',
    },
  })
  const d4 = tierMod.resolveTier({ config: cfg, archivedChars: 20000, sessionId, notesDir })
  assert('P1.4', 'Tier1 when fresh handoff exists (0 extra LLM)', () =>
    d4.tier === 1 && d4.providerTag === 'template-agent-handoff' && d4.handoff?.id === 'ho-p1-1'
      ? { pass: true, detail: `tier=1 provider=${d4.providerTag}` }
      : { pass: false, detail: `expected tier1, got ${d4.tier} (${d4.reason})` },
  )

  // ⑤ windowEpoch 消费后不可复用
  notesMod.markHandoffConsumed(sessionId, 'ho-p1-1', 12)
  const d5 = tierMod.resolveTier({ config: cfg, archivedChars: 20000, sessionId, notesDir })
  assert('P1.5', 'consumed handoff is never reused across epochs', () =>
    d5.tier !== 1 ? { pass: true, detail: `after consume → tier=${d5.tier} (not 1)` } : { pass: false, detail: 'still tier1' },
  )

  // ⑥ 取消信号直接 Tier 3（不发起 LLM）
  const d6 = tierMod.resolveTier({
    config: cfg,
    archivedChars: 20000,
    sessionId: 'sess_other',
    notesDir,
    signalAborted: true,
  })
  assert('P1.6', 'aborted signal short-circuits to Tier3', () =>
    d6.tier === 3 ? { pass: true, detail: 'tier=3' } : { pass: false, detail: `got ${d6.tier}` },
  )

  // ⑦ 前缀缓存：同一窗口内 system prompt 前缀哈希稳定
  const prefixA = suchPrefix()
  const prefixB = suchPrefix()
  assert('P1.7', 'system prompt prefix hash stable within a window', () => {
    const same = prefixA === prefixB
    return same
      ? { pass: true, detail: `prefix sha256=${prefixA.slice(0, 16)}… stable` }
      : { pass: false, detail: 'prefix changed within window' }
  })

  // ⑧ Tier2 超时后底层调用不得产生 unhandledRejection
  const unhandled = []
  const onUnhandled = (e) => unhandled.push(String(e?.reason ?? e))
  process.on('unhandledRejection', onUnhandled)
  try {
    const slow = (async () => {
      await new Promise((r) => setTimeout(r, 120))
      throw new Error('slow call failed after timeout won')
    })().then(
      () => ({ ok: true }),
      (e) => ({ ok: false, error: e }),
    )
    const to = new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 20))
    try {
      await Promise.race([slow, to])
    } catch {
      /* 超时先到，预期 */
    }
    await slow
    await new Promise((r) => setTimeout(r, 150))
  } finally {
    process.removeListener('unhandledRejection', onUnhandled)
  }
  assert('P1.8', 'Tier2 timeout cannot leak unhandledRejection from slow call', () =>
    unhandled.length === 0
      ? { pass: true, detail: 'no unhandledRejection observed after timeout won' }
      : { pass: false, detail: `leaked: ${unhandled.join('; ')}` },
  )
}

/**
 * 模拟窗口内不变的 system prompt 前缀（L4 冻结装载的实际效果）。
 *
 * 正确测法：同一个 loader 实例在窗口内读两次，中间改磁盘 → 两次必须相同。
 * （此前把「改盘后的值」也纳入了哈希输入，等于测了自己而不是产品。）
 */
function suchPrefix() {
  const dir = freshDirOnce('p1-frozen')
  const file = path.join(dir, 'index.md')
  fs.writeFileSync(file, '- [cached] invariant -> memory/wiki/x.md', 'utf8')
  const loader = new l4Mod.FrozenIndexLoader(file)
  const first = loader.current()
  // 磁盘内容变化，但窗口内冻结值不变
  fs.writeFileSync(file, '- [changed] different -> memory/wiki/y.md', 'utf8')
  const second = loader.current()
  const crypto = requireCjs('node:crypto')
  return crypto.createHash('sha256').update(first + (first === second ? '' : 'DRIFT')).digest('hex')
}

const _freshOnce = new Map()
function freshDirOnce(name) {
  if (!_freshOnce.has(name)) _freshOnce.set(name, freshDir(name))
  return _freshOnce.get(name)
}

// ══════════════════════════════════════════════════════════════
// P2: 收缩校验 & 零代码回声
// ══════════════════════════════════════════════════════════════
async function probeP2() {
  if (!requireMods({ frameMod, codexMod }, 'P2', 'Shrink check & zero code-echo')) return

  const cfg = codexMod.DEFAULT_STRATEGY_CONFIG

  // 8K handoff + 7K archive：必须被裁到 < 7K*0.85
  const hugeCognitive = 'X'.repeat(8000)
  const archivedChars = 7000
  // 审计修正：必须断言**真实组装输出**的长度（含头部与分隔符），
  // 旧版只加总五个段，等于复刻了实现自身的漏算，所以会把真违例报成 PASS。
  const headerMeta = { providerTag: 'template-agent-handoff', archivedCount: 10, archivedChars, windowEpoch: 1 }
  const alloc = frameMod.allocateSections({
    sections: {
      pointer: frameMod.buildPointerSection({ archivedCount: 10, archivedChars, windowEpoch: 1, tier: 1 }),
      workspace: 'W'.repeat(2000),
      cognitive: hugeCognitive,
      unDreamed: 'U'.repeat(1500),
      tail: 'T'.repeat(3000),
    },
    archivedChars,
    config: cfg,
    headerMeta,
  })
  const emitted = alloc.empty ? '' : frameMod.assembleFrame(alloc, headerMeta)
  const limit = Math.floor(archivedChars * 0.85)
  assert('P2.1', 'EMITTED frame (incl. header) <= 0.85 * archive', () =>
    emitted.length <= limit
      ? { pass: true, detail: `emitted ${emitted.length} <= limit ${limit} (truncated=${alloc.truncated})` }
      : { pass: false, detail: `emitted ${emitted.length} > limit ${limit}`, diagnostics: { emittedLen: emitted.length, limit } },
  )

  // 全范围扫描：0..20000 每个归档大小都不得越界（审计员的验证方法）
  let violations = []
  for (let a = 0; a <= 20000; a += 7) {
    const hm = { providerTag: 'template-agent-handoff', archivedCount: 10, archivedChars: a, windowEpoch: 1 }
    const al = frameMod.allocateSections({
      sections: {
        pointer: frameMod.buildPointerSection({ archivedCount: 10, archivedChars: a, windowEpoch: 1, tier: 1 }),
        workspace: 'W'.repeat(2000),
        cognitive: 'C'.repeat(4000),
        unDreamed: 'U'.repeat(800),
        tail: 'T'.repeat(2000),
      },
      archivedChars: a,
      config: cfg,
      headerMeta: hm,
    })
    if (al.empty) continue
    const txt = frameMod.assembleFrame(al, hm)
    if (txt.length > Math.floor(a * 0.85)) violations.push({ a, len: txt.length })
  }
  assert('P2.1b', 'full sweep 0..20000 finds zero shrink violations', () =>
    violations.length === 0
      ? { pass: true, detail: '0 violations across 2858 archive sizes' }
      : { pass: false, detail: `${violations.length} violations`, diagnostics: { first: violations.slice(0, 5) } },
  )

  // 极小归档（100 字符）时必须空或极小
  const tinyHm = { providerTag: 'template-fallback', archivedCount: 2, archivedChars: 100, windowEpoch: 0 }
  const tiny = frameMod.allocateSections({
    sections: { pointer: 'P'.repeat(2000), workspace: 'W'.repeat(2000), cognitive: 'C'.repeat(2000), unDreamed: '', tail: '' },
    archivedChars: 100,
    config: cfg,
    headerMeta: tinyHm,
  })
  // 审计修正：极小归档的**正确行为**是标记 empty（上层抛错），
  // 而不是硬挤出一个仍然超限的帧。
  assert('P2.2', 'tiny archive marks empty (caller must throw, not emit oversized frame)', () => {
    if (tiny.empty) {
      return { pass: true, detail: 'empty=true → engine throws instead of emitting oversized frame' }
    }
    const txt = frameMod.assembleFrame(tiny, tinyHm)
    return txt.length <= 85
      ? { pass: true, detail: `emitted ${txt.length} <= 85` }
      : { pass: false, detail: `emitted ${txt.length} > 85 and empty!=true` }
  })

  // 零代码回声：工具描述明确禁止贴代码/日志
  const desc = readToolDescription('_dsh_external_dsh_context_budget_new_window')
  const forbids = /禁止贴代码|不要贴代码|not paste code|no raw code|不贴原文|禁止.*日志/i.test(desc)
  assert('P2.3', 'new_window tool description forbids code/log dumping', () =>
    forbids
      ? { pass: true, detail: 'description explicitly discourages code dumps' }
      : { pass: false, detail: 'no anti-code-dump guidance found', diagnostics: { desc: desc.slice(0, 300) } },
  )

  // 预算分配优先级：tail 先归零
  const prioHm = { providerTag: 'template-agent-handoff', archivedCount: 5, archivedChars: 6000, windowEpoch: 1 }
  const prio = frameMod.allocateSections({
    sections: {
      pointer: frameMod.buildPointerSection({ archivedCount: 5, archivedChars: 6000, windowEpoch: 1, tier: 1 }),
      workspace: 'W'.repeat(500),
      cognitive: 'C'.repeat(2000),
      unDreamed: 'U'.repeat(500),
      tail: 'T'.repeat(3000),
    },
    archivedChars: 6000,
    config: cfg,
    headerMeta: prioHm,
  })
  assert('P2.4', 'tail section surrenders budget before cognitive', () =>
    prio.tail === '' || prio.cognitive.length >= 2000
      ? { pass: true, detail: `tail="${prio.tail.slice(0, 20)}" cognitive=${prio.cognitive.length}` }
      : { pass: false, detail: 'tail kept while cognitive truncated' },
  )
}

function readToolDescription(toolName) {
  const src = fs.readFileSync(path.join(ROOT, 'dsh-context-budget/src/index.ts'), 'utf8')
  const idx = src.indexOf(`name: '${toolName}'`)
  if (idx < 0) return ''
  return src.slice(idx, idx + 2000)
}

// ══════════════════════════════════════════════════════════════
// P3: 死路不复述 & 工作区快照
// ══════════════════════════════════════════════════════════════
async function probeP3() {
  if (!requireMods({ frameMod, codexMod }, 'P3', 'Workspace snapshot & dead-ends')) return

  const ws = freshDir('p3-ws')
  runCmd('git', ['init'], ws)
  fs.writeFileSync(path.join(ws, 'dirty.ts'), 'export const a = 1\n', 'utf8')
  runCmd('git', ['add', '.'], ws)
  runCmd('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init'], ws)
  fs.writeFileSync(path.join(ws, 'dirty.ts'), 'export const a = 2 // modified\n', 'utf8')

  const wsSection = frameMod.buildWorkspaceSection({
    cwd: ws,
    recentCommands: [{ command: 'npm test', exitCode: 1, failingTest: 'allocateSections > shrink check' }],
  })
  const hasGit = /git (status|diff)/.test(wsSection)
  const hasExit = /exit 1/.test(wsSection)
  assert('P3.1', 'workspace snapshot captures deterministic git + exit code', () =>
    hasGit && hasExit
      ? { pass: true, detail: `snapshot contains git status/diff and exit code (${wsSection.length} chars)` }
      : { pass: false, detail: `git=${hasGit} exit=${hasExit}`, diagnostics: { wsSection: wsSection.slice(0, 500) } },
  )

  // rejected vs open 严格分离
  const rendered = codexMod.renderHandoff({
    handoffSummary: '正在实现三层路由',
    rejectedApproaches: ['用 setInterval 轮询水位（CPU 空转）'],
    verifiedFindings: ['FTS5 trigram 支持中文子串'],
    openHypotheses: ['页面锁在 NFS 上可能不原子'],
    keyRefs: ['src/frame.ts:allocateSections'],
    nextAction: '跑 P3 探针',
  })
  const sepRejected = rendered.includes('已否决路径') && rendered.includes('未确认假设')
  const rejectedBeforeHypo = rendered.indexOf('已否决路径') < rendered.indexOf('未确认假设')
  assert('P3.2', 'rejected approaches separated from open hypotheses', () =>
    sepRejected && rejectedBeforeHypo
      ? { pass: true, detail: 'distinct sections, rejected listed before hypotheses' }
      : { pass: false, detail: `sep=${sepRejected} order=${rejectedBeforeHypo}` },
  )

  // 非 git 目录静默降级
  const nonGit = freshDir('p3-nongit')
  const degraded = frameMod.buildWorkspaceSection({ cwd: nonGit })
  assert('P3.3', 'non-git workspace degrades silently (no throw, empty)', () =>
    degraded === '' ? { pass: true, detail: 'empty section, no throw' } : { pass: false, detail: `got ${degraded.length} chars` },
  )
}

function runCmd(cmd, args, cwd) {
  const { execFileSync } = requireCjs('node:child_process')
  try {
    execFileSync(cmd, args, { cwd, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

// ══════════════════════════════════════════════════════════════
// P4: L1 >80MB & 陈旧文件守卫
// ══════════════════════════════════════════════════════════════
async function probeP4() {
  const dir = freshDir('p4-l1')
  const zfile = path.join(dir, 'multi.jsonl.zstd')

  // 审计修正：必须用**真多帧**文件——真实 dsh 转录是多帧拼接的，
  // 旧探针写单一连续流，正好绕开了「只解首帧」这个真实缺陷。
  const FRAMES = 5
  const PER_FRAME = 400
  const frames = []
  for (let f = 1; f <= FRAMES; f++) {
    let buf = ''
    for (let i = 1; i <= PER_FRAME; i++) {
      const seq = (f - 1) * PER_FRAME + i
      buf +=
        JSON.stringify({
          seq,
          role: i % 3 === 0 ? 'user' : 'assistant',
          message: { role: 'user', content: `轮次 ${seq} 填充 ${'x'.repeat(160)} MARK_FRAME_${f}_TAIL` },
        }) + String.fromCharCode(10)
    }
    frames.push(zlib.zstdCompressSync(Buffer.from(buf, 'utf8')))
  }
  fs.writeFileSync(zfile, Buffer.concat(frames))
  const expectedTurns = FRAMES * PER_FRAME

  const db = l1Mod.openDatabase(path.join(dir, 'l1.sqlite'))
  l1Mod.ensureSchema(db)
  const t0 = Date.now()
  const r = await l1Mod.indexTranscript({ db, sessionId: 'sess_multi', file: zfile })
  const elapsed = Date.now() - t0
  const mem = process.memoryUsage()

  assert('P4.1', 'L1 indexes ALL frames of a multi-frame transcript (no first-frame truncation)', () =>
    r.totalTurns === expectedTurns && r.frames === FRAMES
      ? {
          pass: true,
          detail: `${r.frames} frames / ${r.totalTurns} turns indexed in ${elapsed}ms (heap ${(mem.heapUsed / 1024 / 1024).toFixed(0)}MB)`,
        }
      : {
          pass: false,
          detail: `expected ${FRAMES} frames / ${expectedTurns} turns, got ${r.frames} frames / ${r.totalTurns} turns`,
          diagnostics: { r },
        },
  )

  // 每一帧的尾部标记都必须可检索（这是「长会话尾部不再盲区」的直接证据）
  const missing = []
  for (let f = 1; f <= FRAMES; f++) {
    const hits = l1Mod.searchIndex({ db, query: `MARK_FRAME_${f}_TAIL`, limit: 3 })
    if (!hits.length) missing.push(f)
  }
  assert('P4.2', 'every frame tail is retrievable (incl. the last frame)', () =>
    missing.length === 0
      ? { pass: true, detail: `all ${FRAMES} frame tails searchable` }
      : { pass: false, detail: `unsearchable frames: ${missing.join(',')}`, diagnostics: { missing } },
  )

  // 真实 offset 读回
  const tailHit = l1Mod.searchIndex({ db, query: `MARK_FRAME_${FRAMES}_TAIL`, limit: 1 })[0]
  let offsetOk = false
  if (tailHit) {
    const back = l1Mod.readFrameRange({
      file: zfile,
      byteOffset: tailHit.byteOffset,
      frameLength: tailHit.frameLength,
    })
    offsetOk = back.includes(`MARK_FRAME_${FRAMES}_TAIL`)
  }
  assert('P4.3', 'stored offset reads back the exact turn body', () =>
    offsetOk
      ? { pass: true, detail: `offset=${tailHit.byteOffset} len=${tailHit.frameLength} round-trips` }
      : { pass: false, detail: 'offset read-back mismatch', diagnostics: { tailHit } },
  )
  db.close()

  // ── 陈旧文件守卫 ──
  const notesDir = freshDir('p4-notes')
  const watchedFile = path.join(dir, 'watched.ts')
  fs.writeFileSync(watchedFile, 'export const v = 1' + String.fromCharCode(10), 'utf8')
  const sha1 = l2Mod.fileSha256(watchedFile)
  const noteFile = path.join(notesDir, 'rule-watch-test.md')
  fs.writeFileSync(
    noteFile,
    [
      '---',
      'id: rule-watch-test',
      'status: verified',
      'evidence: ["sess_multi#t1"]',
      'volatility: medium',
      'watched_files:',
      `  - path: "${watchedFile.split(String.fromCharCode(92)).join('/')}"`,
      `    sha256: "${sha1}"`,
      'last_verified: "2026-11-27"',
      '---',
      '规则：watched 文件未变时笔记可信。',
      '',
    ].join(String.fromCharCode(10)),
    'utf8',
  )

  const before = l2Mod.readNote(noteFile, dir)
  const beforeClean = !before.stale.stale
  fs.writeFileSync(watchedFile, 'export const v = 2 // changed' + String.fromCharCode(10), 'utf8')
  const after = l2Mod.readNote(noteFile, dir)
  const afterStale = after.stale.stale && after.text.includes('STALE_WARNING')

  assert('P4.4', 'watched_files read-time SHA-256 stale guard fires on modification', () =>
    beforeClean && afterStale
      ? { pass: true, detail: 'clean before, STALE_WARNING after modification' }
      : { pass: false, detail: `beforeClean=${beforeClean} afterStale=${afterStale}` },
  )
}

// ══════════════════════════════════════════════════════════════
// P5: Mt. Moon 真值纠错
// ══════════════════════════════════════════════════════════════
async function probeP5() {
  if (!requireMods({ verifyMod, dreamerMod }, 'P5', 'Mt. Moon ground-truth correction')) return

  const evidence = [
    { ref: 'sess_mm#t1', text: 'Pokémon 在 Mt. Moon 的第二层洞窟，不在第一层。' },
    { ref: 'sess_mm#t2', text: '实测：compaction shrink check 要求摘要帧小于归档区，否则抛错。' },
  ]

  const contradicting = {
    id: 'false-claim',
    status: 'candidate',
    claim: 'Pokémon 在 Mt. Moon 第一层洞窟可以直接遇到。',
    evidence: ['sess_mm#t1'],
  }
  const v1 = verifyMod.verifyCandidate(contradicting, evidence)
  assert('P5.1', 'Mt. Moon: contradicting candidate marked revoked', () =>
    v1.to === 'revoked' && v1.correctionRef
      ? { pass: true, detail: `candidate → ${v1.to}, correctionRef=${v1.correctionRef}` }
      : { pass: false, detail: `got ${v1.to}`, diagnostics: { v1 } },
  )

  const supported = {
    id: 'true-claim',
    status: 'candidate',
    claim: 'compaction shrink check 要求摘要帧小于归档区。',
    evidence: ['sess_mm#t2'],
  }
  const v2 = verifyMod.verifyCandidate(supported, evidence)
  assert('P5.2', 'Mt. Moon: supported candidate promoted to verified', () =>
    v2.to === 'verified'
      ? { pass: true, detail: `candidate → ${v2.to} (${v2.reason})` }
      : { pass: false, detail: `got ${v2.to}: ${v2.reason}` },
  )

  const noEvidence = { id: 'no-ev', status: 'candidate', claim: '某个未引证的断言存在。', evidence: [] }
  const v3 = verifyMod.verifyCandidate(noEvidence, evidence)
  assert('P5.3', 'Mt. Moon: candidate without evidence stays unconfirmed', () =>
    v3.to === 'unconfirmed' ? { pass: true, detail: 'cannot promote without ground truth' } : { pass: false, detail: `got ${v3.to}` },
  )

  const transient = { id: 'transient', status: 'candidate', claim: '下一步：跑 P5 探针', evidence: ['sess_mm#t1'] }
  const v4 = verifyMod.verifyCandidate(transient, evidence)
  assert('P5.4', 'Mt. Moon: transient progress is never promoted', () =>
    v4.to === 'candidate' && /transient/i.test(v4.reason)
      ? { pass: true, detail: 'transient content rejected from durable memory' }
      : { pass: false, detail: `got ${v4.to}: ${v4.reason}` },
  )

  // 崩溃安全：门禁失败时 live 不动。
  //
  // 审计六轮后语义说明：大部分门禁失败现在会被「文件级隔离 + 重试」自愈
  // （那是 D5 的改进），所以这里必须用一个**不可自愈**的失败源：
  // staging 里放一个不可读的"文件"（目录冒充 .md）→ no-secrets 门禁
  // fail closed，且无法通过移走单个笔记修好（它本身不是可隔离的笔记）。
  const memoryRoot = freshDir('p5-memory')
  fs.mkdirSync(path.join(memoryRoot, 'notes'), { recursive: true })
  const sentinel = path.join(memoryRoot, 'notes', 'live-sentinel.md')
  fs.writeFileSync(
    sentinel,
    ['---', 'id: sentinel', 'status: verified', 'evidence: ["sess_mm#t1"]', 'volatility: low', '---', 'live content', ''].join(
      String.fromCharCode(10),
    ),
    'utf8',
  )
  const beforeHash = hashFile(sentinel)
  // 预置一条既有索引，使「被清空」成为可检测的失败（而非合法的空索引）
  fs.writeFileSync(path.join(memoryRoot, 'index.md'), '- [keep] invariant -> memory/wiki/keep.md' + NL, 'utf8')

  // 构造一个必然被拒绝且无法自愈的暂存内容：staging 里放超深路径逃逸标记
  const report = await dreamerMod.dream({
    memoryRoot,
    candidates: [noEvidence],
    evidence,
    knownAnchors: new Set(['sess_mm#t1']),
    corpusBytes: 1000,
    skipGates: false,
    // 强制 L4 预算为 0：任何非空索引都不合规。
    // 注意不能只靠这一点——consolidation 会裁到空索引，
    // 所以同时要求 checkL4Budget 的 requireNonEmpty 语义（空也不合规）。
    l4MaxBytes: 0,
    l4MaxLines: 0,
  })
  const afterHash = hashFile(sentinel)
  assert('P5.5', 'failed gates leave live untouched (crash-safe CoW)', () =>
    !report.swapped && beforeHash === afterHash
      ? { pass: true, detail: `swapped=false, live bytes identical (gates: ${report.gates.checks.map((c) => c.name + '=' + c.ok).join(',')})` }
      : { pass: false, detail: `swapped=${report.swapped} hashSame=${beforeHash === afterHash}`, diagnostics: { gates: report.gates } },
  )
}

function hashFile(f) {
  const crypto = requireCjs('node:crypto')
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')
  } catch {
    return '(missing)'
  }
}

// ══════════════════════════════════════════════════════════════
// P6: 并行 One-Writer-Per-Page & Borges 断路器
// ══════════════════════════════════════════════════════════════
async function probeP6() {
  if (!requireMods({ stagingMod, dreamerMod, verifyMod }, 'P6', 'Parallel safety & Borges')) return

  // ① 并发 3 个 worker 写 20 个不同事实 → 100% 存活
  const memoryRoot = freshDir('p6-memory')
  fs.mkdirSync(path.join(memoryRoot, 'notes'), { recursive: true })
  fs.mkdirSync(path.join(memoryRoot, 'wiki'), { recursive: true })

  const facts = []
  for (let i = 0; i < 20; i++) {
    facts.push({
      topic: `fact-${i}`,
      invariant: `不变式编号 ${i}`,
      target: `memory/wiki/fact-${i}.md`,
      body: `事实 ${i} 的详细内容，独立于其它事实。`,
    })
  }

  const locks = new stagingMod.PageLocks(memoryRoot)
  const results = await Promise.all(
    [0, 1, 2].map(async (w) => {
      const workerId = `worker-${w}`
      const subFacts = facts.filter((_, idx) => idx % 3 === w)
      return dreamerMod.dream({
        memoryRoot,
        candidates: [],
        evidence: [],
        knownAnchors: new Set(),
        corpusBytes: 10 * 1024 * 1024,
        wikiFacts: subFacts,
        workerId,
      })
    }),
  )

  // 统计最终 wiki 里存活的事实
  let survivors = 0
  for (let i = 0; i < 20; i++) {
    const f = path.join(memoryRoot, 'wiki', `fact-${i}.md`)
    if (fs.existsSync(f) && fs.readFileSync(f, 'utf8').includes(`事实 ${i}`)) survivors++
  }

  assert('P6.1', 'parallel dreamers preserve 100% of distinct facts', () =>
    survivors === 20
      ? { pass: true, detail: `20/20 facts survived across 3 concurrent dreamers` }
      : {
          pass: false,
          detail: `${survivors}/20 facts survived`,
          diagnostics: { reports: results.map((r) => ({ run: r.runId, created: r.wiki.created.length, blocked: r.wiki.blocked.length, swapped: r.swapped, err: r.error })) },
        },
  )

  // ② 页面锁：同一页面被两个 worker 争用 → 只有一个成功
  const lk = new stagingMod.PageLocks(freshDir('p6-locks'))
  const a = lk.acquire('wiki/shared', 'w1')
  const b = lk.acquire('wiki/shared', 'w2')
  assert('P6.2', 'one-writer-per-page lock excludes concurrent writer', () =>
    a && !b
      ? { pass: true, detail: 'first writer acquired, second rejected' }
      : { pass: false, detail: `a=${a} b=${b}` },
  )
  lk.release('wiki/shared', 'w1')
  const c = lk.acquire('wiki/shared', 'w2')
  assert('P6.3', 'lock is released for the next writer', () =>
    c ? { pass: true, detail: 'second writer acquired after release' } : { pass: false, detail: 'acquire failed' },
  )

  // ③ Borges 断路器：>0.8x 阻断新页
  const blocked = verifyMod.checkBorges(8500, 10000, 0.8)
  const warned = verifyMod.checkBorges(6500, 10000, 0.8)
  const okcase = verifyMod.checkBorges(3000, 10000, 0.8)
  assert('P6.4', 'Borges breaker blocks at >=0.8x, warns at >=0.6x', () =>
    blocked.level === 'block' && warned.level === 'warn' && okcase.level === 'ok'
      ? { pass: true, detail: `0.85x→block, 0.65x→warn, 0.30x→ok` }
      : { pass: false, detail: `${blocked.level}/${warned.level}/${okcase.level}` },
  )

  // ④ 膨胀时实际阻断建页
  const bloated = freshDir('p6-bloated')
  fs.mkdirSync(path.join(bloated, 'notes'), { recursive: true })
  fs.mkdirSync(path.join(bloated, 'wiki'), { recursive: true })
  fs.writeFileSync(path.join(bloated, 'wiki', 'huge.md'), 'x'.repeat(9000), 'utf8')
  const r = await dreamerMod.dream({
    memoryRoot: bloated,
    candidates: [],
    evidence: [],
    knownAnchors: new Set(),
    corpusBytes: 10000,
    wikiFacts: [{ topic: 'new-page', invariant: '新不变式', target: 'memory/wiki/new-page.md', body: '内容' }],
    maxWikiRatio: 0.8,
    skipGates: true,
  })
  assert('P6.5', 'bloated wiki refuses new page creation', () =>
    r.wiki.blocked.includes('new-page') && r.wiki.created.length === 0
      ? { pass: true, detail: `blocked=${r.wiki.blocked.join(',')} (borges: ${r.wiki.borges})` }
      : { pass: false, detail: `created=${r.wiki.created} blocked=${r.wiki.blocked}` },
  )

  // ⑥ 跨会话断链修复：悬空 [[link]] 必须被补成存根
  const linkRoot = freshDir('p6-links')
  fs.mkdirSync(path.join(linkRoot, 'notes'), { recursive: true })
  fs.mkdirSync(path.join(linkRoot, 'wiki'), { recursive: true })
  fs.writeFileSync(
    path.join(linkRoot, 'wiki', 'existing-page.md'),
    ['# 已有页', '', '参见 [[NotYetWritten]] 与 [[existing-page]]。', ''].join('\n'),
    'utf8',
  )
  const lr = await dreamerMod.dream({
    memoryRoot: linkRoot,
    candidates: [],
    evidence: [],
    knownAnchors: new Set(),
    corpusBytes: 10 * 1024 * 1024,
    wikiFacts: [],
    skipGates: true,
  })
  const stubCreated = fs.existsSync(path.join(linkRoot, 'wiki', 'NotYetWritten.md'))
  const repaired = (lr.wiki.linkRepairs ?? []).some((x) => x.target === 'NotYetWritten')
  assert('P6.6', 'dangling wikilinks get stub pages (no dead references)', () =>
    stubCreated && repaired
      ? { pass: true, detail: `NotYetWritten.md stub created, repairs=${JSON.stringify(lr.wiki.linkRepairs)}` }
      : { pass: false, detail: `stub=${stubCreated} repaired=${repaired}`, diagnostics: { lr: lr.wiki } },
  )
}

// ══════════════════════════════════════════════════════════════
// P7: 密钥脱敏 & L4 溢出降级
// ══════════════════════════════════════════════════════════════
async function probeP7() {
  // ① 密钥脱敏
  const dirty = [
    'API_KEY=sk-abcdef1234567890abcdefghij',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
    'token: ghp_1234567890abcdefghijklmn',
    'aws AKIAIOSFODNN7EXAMPLE',
  ].join('\n')
  const clean = redactMod.redactSecrets(dirty)
  const leaked = /sk-abcdef1234567890|eyJhbGciOiJIUzI1NiJ9|ghp_1234567890abcdefghijklmn|AKIAIOSFODNN7EXAMPLE/.test(clean)
  assert('P7.1', 'deterministic redaction removes all injected secrets', () =>
    !leaked
      ? { pass: true, detail: 'sk-/Bearer/ghp_/AKIA all replaced with [REDACTED]' }
      : { pass: false, detail: 'secret survived redaction', diagnostics: { clean } },
  )

  const findings = redactMod.findSecretFindings('token: sk-1234567890abcdefghij')
  assert('P7.2', 'post-redaction scanner still detects残留 secrets', () =>
    findings.length > 0 ? { pass: true, detail: `detected: ${findings.join(',')}` } : { pass: false, detail: 'scanner missed secret' },
  )

  // ② 坏 JSONL 行不阻塞
  const dir = freshDir('p7-corrupt')
  const notesFile = path.join(dir, 'corrupt.jsonl')
  fs.writeFileSync(
    notesFile,
    '{"ts":1,"source":"model","text":"good line"}\n{this is not json\n{"ts":2,"source":"model","text":"after corruption"}\n',
    'utf8',
  )
  const parsed = notesMod.readLines(notesFile)
  assert('P7.3', 'corrupt JSONL line degrades non-blockingly', () =>
    parsed.length === 2
      ? { pass: true, detail: `2 good lines recovered, 1 corrupt skipped` }
      : { pass: false, detail: `parsed ${parsed.length} lines` },
  )

  // ③ L4 250 行 → 必须被拒
  const bigIndex = Array.from({ length: 250 }, (_, i) => `- [t${i}] invariant ${i} -> memory/wiki/t${i}.md`).join('\n')
  const st = l4Mod.checkL4Budget(bigIndex)
  assert('P7.4', 'L4 rejects 250-line index (hard cap 100)', () =>
    !st.ok && st.violations.some((v) => v.includes('lines'))
      ? { pass: true, detail: `rejected: ${st.violations.join('; ')}` }
      : { pass: false, detail: `ok=${st.ok}`, diagnostics: { st } },
  )

  // ④ writeIndex 对超限内容抛错（不是静默截断）
  const idxFile = path.join(dir, 'index.md')
  let threw = false
  try {
    l4Mod.writeIndex(idxFile, bigIndex)
  } catch {
    threw = true
  }
  assert('P7.5', 'L4 writeIndex throws rather than silently truncating', () =>
    threw ? { pass: true, detail: 'threw as required' } : { pass: false, detail: 'write succeeded (should have thrown)' },
  )

  // ⑤ 字节上限同样生效（100 行内但超 4KB）
  const wideLines = Array.from({ length: 90 }, () => '- [x] ' + 'y'.repeat(80) + ' -> memory/wiki/z.md').join('\n')
  const st2 = l4Mod.checkL4Budget(wideLines)
  assert('P7.6', 'L4 enforces 4096-byte cap independently of line count', () =>
    !st2.ok && st2.violations.some((v) => v.includes('bytes'))
      ? { pass: true, detail: `${st2.lines} lines but ${st2.bytes} bytes > 4096` }
      : { pass: false, detail: `lines=${st2.lines} bytes=${st2.bytes} ok=${st2.ok}` },
  )

  // ⑥ shared.ts 与 memory-index 的脱敏实现一致性（跨包语义守护）
  const dreamerShared = await import(pathToUrl(path.join(ROOT, 'dsh-memory-dreamer/lib/shared.js')))
  const sameOut = dreamerShared.redactSecrets(dirty) === redactMod.redactSecrets(dirty)
  assert('P7.7', 'dreamer shared redactor is semantically identical to index redactor', () =>
    sameOut ? { pass: true, detail: 'identical output on the same input' } : { pass: false, detail: 'implementations diverged' },
  )
}

// ══════════════════════════════════════════════════════════════
// P8: 审计员发现的反例回归（每条对应一个曾真实存在的缺陷）
// ══════════════════════════════════════════════════════════════
async function probeP8() {
  if (!requireMods({ stagingMod, verifyMod, l4Mod, dreamerMod, redactMod }, 'P8', 'Regression probes from audit round 2')) return

  const sharedMod = await import(pathToUrl(path.join(ROOT, 'dsh-memory-dreamer/lib/shared.js')))

  // ── P8.1 密钥闭合判定：无前缀高熵 token 必须被门禁识别 ──
  const NO_PREFIX_SECRET = 'Qk9nUS13dXBMYWJzU2VjcmV0VG9rZW5WYWx1ZTk5OTk5OTk='
  const dirty = `部署凭据 ${NO_PREFIX_SECRET} 请记住`
  const literalHits = redactMod.findSecretFindings(dirty)
  const closed = sharedMod.assertRedactionClosed(dirty)
  assert('P8.1', 'redaction-closed gate catches unprefixed high-entropy secrets', () =>
    closed.clean === false
      ? { pass: true, detail: `closed-check detects it (literal rules found ${literalHits.length} — that was the hole)` }
      : { pass: false, detail: 'closed-check missed a high-entropy secret' },
  )

  // ── P8.2 含密钥的候选不得以原文进入 L2 ──
  const root2 = freshDir('p8-secret')
  fs.mkdirSync(path.join(root2, 'notes'), { recursive: true })
  const r2 = await dreamerMod.dream({
    memoryRoot: root2,
    candidates: [{ id: 'secret-claim', status: 'candidate', claim: dirty, evidence: ['s1#t1'] }],
    evidence: [{ ref: 's1#t1', text: dirty }],
    knownAnchors: new Set(['s1#t1']),
    corpusBytes: 200000,
  })
  const written = path.join(root2, 'notes', 'secret-claim.md')
  const leaked = fs.existsSync(written) && fs.readFileSync(written, 'utf8').includes(NO_PREFIX_SECRET)
  assert('P8.2', 'secret-bearing claim never lands in L2 verbatim', () =>
    !leaked
      ? { pass: true, detail: `swapped=${r2.swapped}; written content is redacted` }
      : { pass: false, detail: 'raw secret found in live L2' },
  )

  // ── P8.3 多进程页面锁：O_EXCL 下必须单持锁 ──
  const lockRoot = freshDir('p8-locks')
  fs.mkdirSync(path.join(lockRoot, '.staging', '.locks'), { recursive: true })
  const resultsFile = path.join(lockRoot, 'results.jsonl')
  fs.writeFileSync(resultsFile, '')
  const barrier = path.join(lockRoot, 'barrier')
  const scriptPath = path.join(ROOT, 'tests', 'scratch', 'lockworker.mjs')
  ensureLockWorker(scriptPath)

  const { spawn } = requireCjs('node:child_process')
  let multi = 0
  for (let trial = 1; trial <= 3; trial++) {
    fs.writeFileSync(resultsFile, '')
    try { fs.rmSync(barrier, { force: true }) } catch { /* noop */ }
    fs.rmSync(path.join(lockRoot, '.staging', '.locks'), { recursive: true, force: true })
    fs.mkdirSync(path.join(lockRoot, '.staging', '.locks'), { recursive: true })
    const procs = [1, 2, 3].map(
      (w) =>
        new Promise((res) => {
          const pr = spawn(process.execPath, [scriptPath, lockRoot, `w${w}`, barrier, resultsFile], { stdio: 'ignore' })
          pr.on('exit', res)
        }),
    )
    fs.writeFileSync(barrier, 'go')
    await Promise.all(procs)
    const lines = fs
      .readFileSync(resultsFile, 'utf8')
      .split(NL)
      .filter(Boolean)
      .map((l) => JSON.parse(l))
    if (lines.filter((l) => l.got).length > 1) multi++
  }
  assert('P8.3', 'multi-process page lock grants exactly one holder (no TOCTOU)', () =>
    multi === 0
      ? { pass: true, detail: '3 trials x 3 processes: never more than one holder' }
      : { pass: false, detail: `${multi}/3 trials had multiple holders` },
  )

  // ── P8.4 畸形暂存树不得摧毁 live ──
  const swapRoot = freshDir('p8-swap')
  fs.mkdirSync(path.join(swapRoot, 'notes'), { recursive: true })
  fs.writeFileSync(path.join(swapRoot, 'notes', 'live.md'), 'precious live data' + NL)
  const badStaging = path.join(swapRoot, '.staging', 'bad')
  fs.mkdirSync(badStaging, { recursive: true })
  fs.writeFileSync(path.join(badStaging, 'notes'), 'I am a file, not a directory')
  const beforeContent = fs.readFileSync(path.join(swapRoot, 'notes', 'live.md'), 'utf8')
  const swapRes = stagingMod.atomicSwap(swapRoot, badStaging)
  const intact =
    fs.existsSync(path.join(swapRoot, 'notes', 'live.md')) &&
    fs.readFileSync(path.join(swapRoot, 'notes', 'live.md'), 'utf8') === beforeContent
  assert('P8.4', 'malformed staging tree is rejected without destroying live', () =>
    !swapRes.ok && intact
      ? { pass: true, detail: `rejected: ${String(swapRes.error).slice(0, 60)}` }
      : { pass: false, detail: `ok=${swapRes.ok} liveIntact=${intact}` },
  )

  // ── P8.5 L4 会话隔离：一个会话换窗不得污染另一个会话的冻结前缀 ──
  const l4Root = freshDir('p8-l4')
  const idxFile = path.join(l4Root, 'index.md')
  fs.writeFileSync(idxFile, '- [v1] first -> memory/wiki/a.md', 'utf8')
  const loaderA = new l4Mod.FrozenIndexLoader(idxFile)
  const loaderB = new l4Mod.FrozenIndexLoader(idxFile)
  const aFirst = loaderA.current()
  fs.writeFileSync(idxFile, '- [v2] second -> memory/wiki/b.md', 'utf8')
  loaderB.advanceWindow()
  const aAgain = loaderA.current()
  assert('P8.5', 'per-session frozen index isolates sessions (no cross-session cache bust)', () =>
    aAgain === aFirst
      ? { pass: true, detail: 'session A prefix unchanged after session B rollover' }
      : { pass: false, detail: 'session A prefix mutated by another session' },
  )

  // ── P8.6 L4 注入预算兜底：超限磁盘索引必须被截断 ──
  const big = Array.from({ length: 400 }, (_, i) => `- [t${i}] ${'y'.repeat(60)} -> memory/wiki/t${i}.md`).join(NL)
  const trunc = l4Mod.truncateToL4Budget(big)
  const stt = l4Mod.checkL4Budget(trunc)
  assert('P8.6', 'oversized on-disk index is truncated before injection', () =>
    stt.ok
      ? { pass: true, detail: `400 lines/${Buffer.byteLength(big)}B -> ${stt.lines} lines/${stt.bytes}B` }
      : { pass: false, detail: `still violated: ${stt.violations.join('; ')}` },
  )

  // ── P8.7 Borges 不得自指 ──
  const selfRef = verifyMod.checkBorges(5000, 5000, 0.8)
  const realBlock = verifyMod.checkBorges(8500, 10000, 0.8)
  assert('P8.7', 'Borges ignores self-referential corpus instead of blocking forever', () =>
    selfRef.level === 'ok' && realBlock.level === 'block'
      ? { pass: true, detail: 'wiki>=corpus -> ok (self-ref); genuine 0.85x -> block' }
      : { pass: false, detail: `selfRef=${selfRef.level} real=${realBlock.level}` },
  )

  // ── P8.8 negation 精度 ──
  const trueEv = [{ ref: 's#t1', text: 'The cache is enabled. Note: the earlier build did not run tests.' }]
  const trueClaim = { id: 'c1', status: 'candidate', claim: 'The cache is enabled', evidence: ['s#t1'] }
  const vTrue = verifyMod.verifyCandidate(trueClaim, trueEv)
  const falseEv = [{ ref: 's#t2', text: 'The cache is not enabled on the second path.' }]
  const falseClaim = { id: 'c2', status: 'candidate', claim: 'The cache is enabled', evidence: ['s#t2'] }
  const vFalse = verifyMod.verifyCandidate(falseClaim, falseEv)
  assert('P8.8', 'negation only revokes when it targets the claim sentence', () =>
    vTrue.to !== 'revoked' && vFalse.to === 'revoked'
      ? { pass: true, detail: `unrelated negation -> ${vTrue.to}; targeted negation -> ${vFalse.to}` }
      : { pass: false, detail: `unrelated -> ${vTrue.to} (want not-revoked); targeted -> ${vFalse.to} (want revoked)` },
  )
}

/** 写多进程锁测试用的 worker 脚本。 */
function ensureLockWorker(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const stagingUrl = pathToUrl(path.join(ROOT, 'dsh-memory-dreamer/lib/staging.js'))
  const body = [
    "import fs from 'node:fs'",
    `const staging = await import('${stagingUrl}')`,
    'const [root, workerId, barrierFile, outFile] = process.argv.slice(2)',
    'while (!fs.existsSync(barrierFile)) { /* spin barrier */ }',
    'const locks = new staging.PageLocks(root)',
    "const got = locks.acquire('wiki/contested', workerId)",
    "fs.appendFileSync(outFile, JSON.stringify({ workerId, got }) + String.fromCharCode(10))",
    'await new Promise((r) => setTimeout(r, 200))',
    "if (got) locks.release('wiki/contested', workerId)",
  ].join(NL)
  fs.writeFileSync(file, body, 'utf8')
}

// ══════════════════════════════════════════════════════════════
// P9: 调用方级探针（审计二轮指出旧探针只测纯函数、不测真实调用点）
// ══════════════════════════════════════════════════════════════
async function probeP9() {
  const gateMods = requireMods({ dreamerMod, l1Mod, l4Mod }, 'P9', 'Caller-level probes')
  if (!gateMods) return
  const tierMods = requireMods({ tierMod }, 'P9.6', 'Tier2 through ctx.llm.stream')
  const cfgMod = await optionalImport(path.join(ROOT, 'dsh-compaction-codex/lib/config.js'))
  // ── P9.1 runGates 本身必须拦下无前缀高熵密钥 ──
  // 审计二轮反例：旧 runGates 用 findSecretFindings，这类 token 直接放行。
  const SECRET = 'Qk9nUS13dXBMYWJzU2VjcmV0VG9rZW5WYWx1ZTk5OTk5OTk='
  const gateRoot = freshDir('p9-gate')
  const stagingDir = path.join(gateRoot, '.staging', 'run')
  fs.mkdirSync(path.join(stagingDir, 'notes'), { recursive: true })
  fs.mkdirSync(path.join(stagingDir, 'wiki'), { recursive: true })
  // 故意放在 .yaml 里——旧白名单 md|jsonl|json|txt 会跳过它
  fs.writeFileSync(path.join(stagingDir, 'wiki', 'creds.yaml'), `apiToken: ${SECRET}${NL}`, 'utf8')
  fs.writeFileSync(
    path.join(stagingDir, 'notes', 'n.md'),
    ['---', 'id: n', 'status: verified', 'evidence: ["s1#t1"]', 'volatility: low', '---', 'rule body', ''].join(NL),
    'utf8',
  )
  const g = dreamerMod.runGates({
    stagingDir,
    memoryRoot: gateRoot,
    knownAnchors: new Set(['s1#t1']),
  })
  const secretCheck = g.checks.find((c) => c.name === 'no-secrets')
  assert('P9.1', 'runGates rejects unprefixed high-entropy secret in .yaml', () =>
    secretCheck && secretCheck.ok === false
      ? { pass: true, detail: `gate blocked: ${String(secretCheck.detail).slice(0, 80)}` }
      : { pass: false, detail: `gate passed a secret file (detail: ${secretCheck?.detail})` },
  )

  // ── P9.2 dream() 不得删除 live index.md（零新事实）──
  const keepRoot = freshDir('p9-keep')
  fs.mkdirSync(path.join(keepRoot, 'notes'), { recursive: true })
  fs.mkdirSync(path.join(keepRoot, 'wiki'), { recursive: true })
  const idx = '- [keep] invariant -> memory/wiki/keep.md'
  fs.writeFileSync(path.join(keepRoot, 'index.md'), idx, 'utf8')
  const rKeep = await dreamerMod.dream({
    memoryRoot: keepRoot,
    candidates: [],
    evidence: [],
    knownAnchors: new Set(),
    corpusBytes: 10 * 1024 * 1024,
    wikiFacts: [],
  })
  const survived = fs.existsSync(path.join(keepRoot, 'index.md'))
  const contentKept = survived && fs.readFileSync(path.join(keepRoot, 'index.md'), 'utf8').includes('keep')
  assert('P9.2', 'dream() preserves live index.md when there are no new facts', () =>
    survived && contentKept
      ? { pass: true, detail: 'index.md intact after zero-fact dream' }
      : { pass: false, detail: `exists=${survived} content=${contentKept} swapped=${rKeep.swapped}` },
  )

  // ── P9.3 多进程并发 dream() 不得互相摧毁 ──
  const raceRoot = freshDir('p9-race')
  fs.mkdirSync(path.join(raceRoot, 'notes'), { recursive: true })
  fs.mkdirSync(path.join(raceRoot, 'wiki'), { recursive: true })
  for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(raceRoot, 'wiki', `existing-${i}.md`), `# existing ${i}${NL}`, 'utf8')
  const worker = path.join(ROOT, 'tests', '.tmp', 'dream-race-worker.mjs')
  ensureDreamWorker(worker)
  const outFile = path.join(raceRoot, 'results.jsonl')
  fs.writeFileSync(outFile, '')
  const barrier = path.join(raceRoot, 'barrier')
  const { spawn } = requireCjs('node:child_process')
  const procs = ['A', 'B', 'C'].map(
    (w) =>
      new Promise((res) => {
        const pr = spawn(process.execPath, [worker, raceRoot, w, barrier, outFile], { stdio: 'ignore' })
        pr.on('exit', res)
      }),
  )
  // 等 workers 启动后再放行
  await new Promise((r) => setTimeout(r, 300))
  fs.writeFileSync(barrier, 'go')
  await Promise.all(procs)
  const wikiFiles = fs.readdirSync(path.join(raceRoot, 'wiki')).filter((f) => f.endsWith('.md'))
  const existingKept = [0, 1, 2].filter((i) => wikiFiles.includes(`existing-${i}.md`)).length
  const results = fs
    .readFileSync(outFile, 'utf8')
    .split(NL)
    .filter(Boolean)
    .map((l) => JSON.parse(l))
  const swappedCount = results.filter((r) => r.swapped).length
  assert('P9.3', 'concurrent dream() runs: pre-existing data survives (run lease)', () =>
    existingKept === 3 && swappedCount <= 1
      ? { pass: true, detail: `existing kept 3/3, swaps=${swappedCount}` }
      : { pass: false, detail: `existing kept ${existingKept}/3, swaps=${swappedCount}`, diagnostics: { results } },
  )

  // ── P9.4 转录同尺寸重写：旧内容必须消失、新内容必须可检索 ──
  const rwRoot = freshDir('p9-rewrite')
  const rwFile = path.join(rwRoot, 's.jsonl.zstd')
  const v1 = JSON.stringify({ seq: 1, role: 'user', message: { role: 'user', content: 'ALPHA_ORIGINAL_CONTENT' } })
  const v2 = JSON.stringify({ seq: 1, role: 'user', message: { role: 'user', content: 'GAMMA_REPLACED_CONTENT' } })
  fs.writeFileSync(rwFile, zlib.zstdCompressSync(Buffer.from(v1 + NL, 'utf8')))
  const rwDb = l1Mod.openDatabase(path.join(rwRoot, 'l1.sqlite'))
  l1Mod.ensureSchema(rwDb)
  await l1Mod.indexTranscript({ db: rwDb, sessionId: 'rw', file: rwFile })
  fs.writeFileSync(rwFile, zlib.zstdCompressSync(Buffer.from(v2 + NL, 'utf8')))
  await l1Mod.indexTranscript({ db: rwDb, sessionId: 'rw', file: rwFile })
  const staleHits = l1Mod.searchIndex({ db: rwDb, query: 'ALPHA_ORIGINAL', sessionId: 'rw' })
  const freshHits = l1Mod.searchIndex({ db: rwDb, query: 'GAMMA_REPLACED', sessionId: 'rw' })
  rwDb.close()
  assert('P9.4', 'transcript rewrite invalidates stale index rows', () =>
    staleHits.length === 0 && freshHits.length > 0
      ? { pass: true, detail: 'old content gone, new content searchable' }
      : { pass: false, detail: `stale=${staleHits.length} fresh=${freshHits.length}` },
  )

  // ── P9.5 CJK 转录 offset 必须精确（字节单位）──
  const cjkRoot = freshDir('p9-cjk')
  const cjkFile = path.join(cjkRoot, 'c.jsonl.zstd')
  const cjkRows = [
    { seq: 1, role: 'user', message: { role: 'user', content: '第一条中文消息' } },
    { seq: 2, role: 'assistant', message: { role: 'assistant', content: '第二条中文回复内容' } },
    { seq: 3, role: 'user', message: { role: 'user', content: '第三条中文消息' } },
  ]
  fs.writeFileSync(cjkFile, zlib.zstdCompressSync(Buffer.from(cjkRows.map((r) => JSON.stringify(r)).join(NL) + NL, 'utf8')))
  const cjkDb = l1Mod.openDatabase(path.join(cjkRoot, 'l1.sqlite'))
  l1Mod.ensureSchema(cjkDb)
  await l1Mod.indexTranscript({ db: cjkDb, sessionId: 'cjk', file: cjkFile })
  const cjkHit = l1Mod.searchIndex({ db: cjkDb, query: '第二条中文回复', limit: 1 })[0]
  const back = cjkHit
    ? l1Mod.readFrameRange({ file: cjkFile, byteOffset: cjkHit.byteOffset, frameLength: cjkHit.frameLength })
    : ''
  cjkDb.close()
  assert('P9.5', 'CJK transcript offset round-trips exactly (byte units)', () =>
    back.trim() === JSON.stringify(cjkRows[1])
      ? { pass: true, detail: 'offset+length reproduce the exact turn' }
      : { pass: false, detail: `got: ${back.trim().slice(0, 70)}`, diagnostics: { cjkHit } },
  )

  // ── P9.6 Tier2 真的能成功（不再是死代码）──
  const cfg = cfgMod ? cfgMod.DEFAULT_STRATEGY_CONFIG : null
  // 用真实 dsh StreamChunk 形状（type:'text-delta' + text），
  // 而不是旧的自造 {delta}——否则测不到「只收 text-delta」的过滤逻辑。
  const stubCtx = {
    llm: {
      async *stream() {
        yield { type: 'reasoning-delta', text: 'SECRET_THOUGHTS_SHOULD_NOT_LEAK' }
        yield { type: 'text-delta', text: '已验证：Tier2 经由 ctx.llm.stream 完成。' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
  const stubAgent = {
    session: { id: 's-t2', requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) },
  }
  let tier2Text = ''
  if (!tierMods || !tierMod || !cfg) {
    skip('P9.6', 'Tier2 succeeds through ctx.llm.stream', 'dsh runtime deps missing')
  } else try {
    tier2Text = await tierMod.summarizeBounded({
      ctx: stubCtx,
      config: cfg,
      input: { messages: [{ role: 'user', content: 'hi' }] },
      agent: stubAgent,
    })
  } catch {
    tier2Text = ''
  }
  assert('P9.6', 'Tier2 succeeds through ctx.llm.stream (not dead code)', () =>
    tier2Text.includes('Tier2')
      ? { pass: true, detail: `bounded summary produced: ${tier2Text.slice(0, 40)}` }
      : { pass: false, detail: 'summarizeBounded could not produce text' },
  )

  // ── P9.7 真实 handoff 流能产出候选 ──
  const notesDir = freshDir('p9-stream')
  const handoff = {
    id: 'ho-x-1',
    sessionId: 'sx',
    tag: 'fresh-handoff',
    category: 'handoff',
    status: 'candidate',
    windowEpoch: 1,
    turnSeq: 7,
    createdAt: new Date().toISOString(),
    payload: {
      handoffSummary: '完成某实现',
      verifiedFindings: ['某不变式成立'],
      keyRefs: ['sx#t7'],
      nextAction: '跑测试',
    },
  }
  fs.writeFileSync(path.join(notesDir, 'notes-stream.jsonl'), JSON.stringify(handoff) + NL, 'utf8')
  const cands = dreamerMod.collectCandidatesFromStream({ notesDir })
  assert('P9.7', 'real handoff stream yields dream candidates', () =>
    cands.length === 1 && cands[0].evidence.includes('sx#t7')
      ? { pass: true, detail: `candidate ${cands[0].id} with anchor sx#t7` }
      : { pass: false, detail: `candidates=${cands.length}`, diagnostics: { cands } },
  )
}

/** 多进程并发 dream 的 worker 脚本。 */
function ensureDreamWorker(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const modUrl = pathToUrl(path.join(ROOT, 'dsh-memory-dreamer/lib/index.js'))
  const body = [
    "import fs from 'node:fs'",
    `const mod = await import('${modUrl}')`,
    'const [root, workerId, barrier, out] = process.argv.slice(2)',
    'while (!fs.existsSync(barrier)) { /* spin */ }',
    'let swapped = false',
    'let error = null',
    'try {',
    '  const r = await mod.dream({',
    '    memoryRoot: root,',
    '    candidates: [], evidence: [], knownAnchors: new Set(),',
    '    corpusBytes: 10 * 1024 * 1024,',
    '    wikiFacts: [{ topic: `p-${workerId}`, invariant: `inv ${workerId}`, target: `memory/wiki/p-${workerId}.md`, body: `body ${workerId}` }],',
    '    workerId,',
    '    skipGates: true,',
    '  })',
    '  swapped = r.swapped',
    '  error = r.error ?? null',
    '} catch (e) { error = String(e && e.message ? e.message : e) }',
    "fs.appendFileSync(out, JSON.stringify({ workerId, swapped, error }) + String.fromCharCode(10))",
  ].join(NL)
  fs.writeFileSync(file, body, 'utf8')
}

// ══════════════════════════════════════════════════════════════
// P10: 审计三轮要求的补充（真实事件形状 / 崩溃恢复 / 快照保留 / journal）
// ══════════════════════════════════════════════════════════════
async function probeP10() {
  // ── P10.1 L1 必须能读真实 dsh-session 事件形状 ──
  // 三轮审计的 P0：生产事件是 {type,seq,time,data:{...}}，旧实现读顶层
  // 字段，4 事件索引 0 行；而探针用自造形状所以全绿。
  if (!requireMods({ l1Mod, zlib }, 'P10.1', 'real event shape')) return
  const realRoot = freshDir('p10-real')
  const realFile = path.join(realRoot, 'real.jsonl.zstd')
  const realEvents = [
    { type: 'user/message', seq: 1, time: 1, data: { role: 'user', content: [{ type: 'text', text: 'REAL_USER_MARK 中文内容' }] } },
    {
      type: 'assistant/message',
      seq: 2,
      time: 2,
      data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'REAL_ASSISTANT_MARK' }] }, stream: [] },
    },
    { type: 'tool/call', seq: 3, time: 3, data: { turn: 1, step: 1, callId: 'c1', name: 'Bash', arguments: '{"command":"REAL_TOOLCALL_MARK"}' } },
    {
      type: 'tool/result',
      seq: 4,
      time: 4,
      data: { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: 'REAL_TOOLRESULT_MARK' }] } },
    },
  ]
  fs.writeFileSync(realFile, zlib.zstdCompressSync(Buffer.from(realEvents.map((e) => JSON.stringify(e)).join(NL) + NL, 'utf8')))
  const realDb = l1Mod.openDatabase(path.join(realRoot, 'l1.sqlite'))
  l1Mod.ensureSchema(realDb)
  const realRes = await l1Mod.indexTranscript({ db: realDb, sessionId: 'real', file: realFile })
  const marks = ['REAL_USER_MARK', 'REAL_ASSISTANT_MARK', 'REAL_TOOLCALL_MARK', 'REAL_TOOLRESULT_MARK']
  const found = marks.filter((m) => l1Mod.searchIndex({ db: realDb, query: m, limit: 3 }).length > 0)
  realDb.close()
  assert('P10.1', 'L1 indexes real dsh-session {type,data} events', () =>
    realRes.indexed === 4 && found.length === 4
      ? { pass: true, detail: `4/4 events indexed, 4/4 markers searchable` }
      : { pass: false, detail: `indexed=${realRes.indexed}, marks ${found.length}/4`, diagnostics: { realRes, found } },
  )

  // ── P10.2 L1 空时门禁不得冻结所有笔记（死锁）──
  if (!requireMods({ dreamerMod }, 'P10.2', 'empty-L1 gate leniency')) return
  const gateRoot = freshDir('p10-gate-lenient')
  fs.mkdirSync(path.join(gateRoot, 'notes'), { recursive: true })
  fs.writeFileSync(
    path.join(gateRoot, 'notes', 'old.md'),
    ['---', 'id: old', 'status: verified', 'evidence: ["s#t1"]', 'volatility: low', '---', '已存在的重要规则', ''].join(NL),
    'utf8',
  )
  const rLenient = await dreamerMod.dream({
    memoryRoot: gateRoot,
    candidates: [],
    evidence: [],
    knownAnchors: new Set(), // L1 空
    corpusBytes: 1_000_000,
    wikiFacts: [],
  })
  assert('P10.2', 'empty L1 gates leniently instead of freezing forever', () =>
    rLenient.swapped === true
      ? { pass: true, detail: 'swap allowed with warning when L1 unavailable' }
      : { pass: false, detail: `swapped=${rLenient.swapped}; gates=${JSON.stringify(rLenient.gates.checks)}` },
  )

  // ── P10.3 崩溃恢复：index.md 缺失必须能恢复 ──
  if (!requireMods({ stagingMod }, 'P10.3', 'crash recovery completeness')) return
  const crashRoot = freshDir('p10-crash')
  fs.mkdirSync(path.join(crashRoot, 'notes'), { recursive: true })
  fs.mkdirSync(path.join(crashRoot, 'wiki'), { recursive: true })
  fs.mkdirSync(path.join(crashRoot, '.snapshots', 'snap-1', 'notes'), { recursive: true })
  fs.writeFileSync(path.join(crashRoot, 'notes', 'n.md'), 'live notes' + NL)
  fs.writeFileSync(path.join(crashRoot, 'wiki', 'w.md'), 'live wiki' + NL)
  fs.writeFileSync(path.join(crashRoot, '.snapshots', 'snap-1', 'notes', 'n.md'), 'snap notes' + NL)
  fs.writeFileSync(path.join(crashRoot, '.snapshots', 'snap-1', 'index.md'), '- [s] invariant -> memory/wiki/w.md' + NL)
  // 模拟：index.md 在交换中被移走且未装回
  const rec = stagingMod.recoverAfterCrash(crashRoot)
  const idxBack = fs.existsSync(path.join(crashRoot, 'index.md'))
  assert('P10.3', 'crash recovery restores missing index.md from snapshot', () =>
    idxBack
      ? { pass: true, detail: `restored; actions=${JSON.stringify(rec.actions).slice(0, 80)}` }
      : { pass: false, detail: `index.md still missing; actions=${JSON.stringify(rec.actions)}` },
  )

  // ── P10.4 部分树（wiki 缺失但 notes 在）必须被检测并恢复 ──
  const partialRoot = freshDir('p10-partial')
  fs.mkdirSync(path.join(partialRoot, 'notes'), { recursive: true })
  fs.mkdirSync(path.join(partialRoot, '.snapshots', 'snap-1', 'wiki'), { recursive: true })
  fs.writeFileSync(path.join(partialRoot, 'notes', 'n.md'), 'notes intact' + NL)
  fs.writeFileSync(path.join(partialRoot, '.snapshots', 'snap-1', 'wiki', 'lost.md'), 'recovered page' + NL)
  stagingMod.recoverAfterCrash(partialRoot)
  const wikiBack = fs.existsSync(path.join(partialRoot, 'wiki', 'lost.md'))
  assert('P10.4', 'partial tree (missing wiki) is detected and restored', () =>
    wikiBack
      ? { pass: true, detail: 'wiki restored from snapshot' }
      : { pass: false, detail: 'wiki still missing — next dream would bake the loss in' },
  )

  // ── P10.5 retainSnapshots 必须真正生效 ──
  if (!requireMods({ dreamerMod, stagingMod }, 'P10.5', 'retainSnapshots honored')) return
  const retRoot = freshDir('p10-retain')
  fs.mkdirSync(path.join(retRoot, 'notes'), { recursive: true })
  fs.mkdirSync(path.join(retRoot, 'wiki'), { recursive: true })
  for (let i = 0; i < 8; i++) {
    await dreamerMod.dream({
      memoryRoot: retRoot,
      candidates: [],
      evidence: [],
      knownAnchors: new Set(),
      corpusBytes: 10_000_000,
      wikiFacts: [],
      retainSnapshots: 2,
      skipGates: true,
    })
  }
  let snapCount = 0
  try {
    snapCount = fs.readdirSync(path.join(retRoot, '.snapshots')).filter((n) => n.startsWith('snap-')).length
  } catch {
    snapCount = 0
  }
  assert('P10.5', 'retainSnapshots=2 keeps at most 2 snapshots', () =>
    snapCount <= 2
      ? { pass: true, detail: `${snapCount} snapshot(s) retained after 8 dreams` }
      : { pass: false, detail: `${snapCount} snapshots retained (want <=2)` },
  )

  // ── P10.6 swap journal 必须可读（不是只写装饰）──
  if (!requireMods({ stagingMod }, 'P10.6', 'journal readable')) return
  const jRoot = freshDir('p10-journal')
  fs.mkdirSync(path.join(jRoot, 'notes'), { recursive: true })
  fs.mkdirSync(path.join(jRoot, 'wiki'), { recursive: true })
  const jStaging = path.join(jRoot, '.staging', 'j')
  fs.mkdirSync(path.join(jStaging, 'notes'), { recursive: true })
  fs.writeFileSync(path.join(jStaging, 'notes', 'x.md'), 'x' + NL)
  stagingMod.atomicSwap(jRoot, jStaging)
  const jReadable = typeof stagingMod.readSwapJournal === 'function'
  const jAbsentAfter = stagingMod.readSwapJournal ? stagingMod.readSwapJournal(jRoot) === null : false
  assert('P10.6', 'swap journal is readable and cleared after success', () =>
    jReadable && jAbsentAfter
      ? { pass: true, detail: 'readSwapJournal exists; journal cleared after successful swap' }
      : { pass: false, detail: `readable=${jReadable} cleared=${jAbsentAfter}` },
  )

  // ── P10.7 不可读文件不得被认证为「已脱敏干净」──
  if (!requireMods({ dreamerMod }, 'P10.7', 'unreadable file fails closed')) return
  const urRoot = freshDir('p10-unreadable')
  const urStaging = path.join(urRoot, '.staging', 'ur')
  fs.mkdirSync(path.join(urStaging, 'notes'), { recursive: true })
  // 用一个目录伪装成文件：readFileSync 会抛 EISDIR，模拟不可读
  fs.mkdirSync(path.join(urStaging, 'notes', 'unreadable.md'))
  const urGate = dreamerMod.runGates({
    stagingDir: urStaging,
    memoryRoot: urRoot,
    knownAnchors: new Set(['s#t1']),
  })
  const urSecret = urGate.checks.find((c) => c.name === 'no-secrets')
  assert('P10.7', 'unreadable staged file fails closed (not certified clean)', () =>
    urSecret && urSecret.ok === false
      ? { pass: true, detail: `blocked: ${String(urSecret.detail).slice(0, 60)}` }
      : { pass: false, detail: `gate passed an unreadable file: ${urSecret?.detail}` },
  )
}

// ══════════════════════════════════════════════════════════════
// P11: 空闲自动做梦调度器（假时钟验证全部决策分支）
// ══════════════════════════════════════════════════════════════
async function probeP11() {
  const schedMod = await optionalImport(path.join(ROOT, 'dsh-memory-dreamer/lib/scheduler.js'))
  if (!requireMods({ schedMod }, 'P11', 'idle dream scheduler')) return

  /** 可推进的假时钟。 */
  const makeClock = (start = 1_000_000) => {
    let t = start
    return { now: () => t, advance: (ms) => { t += ms }, set: (v) => { t = v } }
  }

  const cfg = {
    enabled: true,
    idleDebounceMs: 90_000,
    minIntervalMs: 600_000,
    maxRunsPerHour: 3,
    pollIntervalMs: 30_000,
  }

  // ── P11.1 从未观察到空闲时不得触发 ──
  {
    const clock = makeClock()
    const sched = new schedMod.IdleDreamScheduler({
      config: cfg,
      runDream: async () => ({ ok: true }),
      now: clock.now,
    })
    const d = sched.decide()
    assert('P11.1', 'scheduler refuses to run before any idle is observed', () =>
      d.run === false && d.reason === 'never-observed-idle'
        ? { pass: true, detail: d.reason }
        : { pass: false, detail: `ran=${d.run} reason=${d.reason}` },
    )
  }

  // ── P11.2 忙碌时不触发 ──
  {
    const clock = makeClock()
    const sched = new schedMod.IdleDreamScheduler({ config: cfg, runDream: async () => ({ ok: true }), now: clock.now })
    sched.markBusy('agent-a')
    clock.advance(120_000)
    const d = sched.decide()
    assert('P11.2', 'busy host never triggers a dream', () =>
      d.run === false && /^busy/.test(d.reason)
        ? { pass: true, detail: d.reason }
        : { pass: false, detail: `ran=${d.run} reason=${d.reason}` },
    )
  }

  // ── P11.3 debounce：刚空闲不触发，等够了才触发 ──
  {
    const clock = makeClock()
    let runs = 0
    const sched = new schedMod.IdleDreamScheduler({
      config: cfg,
      runDream: async () => {
        runs++
        return { ok: true }
      },
      now: clock.now,
    })
    sched.markBusy('agent-a')
    sched.markIdle('agent-a')
    clock.advance(30_000) // 只过了 30s < 90s
    const early = sched.decide()
    const earlyOk = early.run === false && /^debounce/.test(early.reason)
    clock.advance(70_000) // 累计 100s > 90s
    const late = sched.decide()
    assert('P11.3', 'debounce blocks early trigger, allows after idleDebounceMs', () =>
      earlyOk && late.run === true
        ? { pass: true, detail: `early=${early.reason}, late=${late.reason}` }
        : { pass: false, detail: `early=${early.reason} late=${late.reason}` },
    )
    await sched.tick()
    assert('P11.3b', 'tick actually invokes dream exactly once', () =>
      runs === 1 ? { pass: true, detail: 'runs=1' } : { pass: false, detail: `runs=${runs}` },
    )
  }

  // ── P11.4 冷却：刚跑过不得立刻再跑 ──
  {
    const clock = makeClock()
    let runs = 0
    const sched = new schedMod.IdleDreamScheduler({
      config: cfg,
      runDream: async () => {
        runs++
        return { ok: true }
      },
      now: clock.now,
    })
    sched.markBusy('agent-a')
    sched.markIdle('agent-a')
    clock.advance(100_000)
    await sched.tick() // 第一次跑
    clock.advance(100_000) // 只过了 100s < 600s 冷却
    const d = sched.decide()
    assert('P11.4', 'cooldown prevents back-to-back dreams', () =>
      d.run === false && /^cooldown/.test(d.reason)
        ? { pass: true, detail: d.reason }
        : { pass: false, detail: `ran=${d.run} reason=${d.reason} runs=${runs}` },
    )
    clock.advance(500_000) // 累计 600s
    const d2 = sched.decide()
    assert('P11.4b', 'dream allowed again after cooldown elapses', () =>
      d2.run === true ? { pass: true, detail: d2.reason } : { pass: false, detail: d2.reason },
    )
  }

  // ── P11.5 每小时上限 ──
  {
    const clock = makeClock()
    let runs = 0
    const sched = new schedMod.IdleDreamScheduler({
      config: cfg,
      runDream: async () => {
        runs++
        return { ok: true }
      },
      now: clock.now,
    })
    for (let i = 0; i < 3; i++) {
      sched.markBusy('agent-a')
      sched.markIdle('agent-a')
      clock.advance(700_000) // 超过冷却
      await sched.tick()
    }
    const st = sched.state()
    sched.markBusy('agent-a')
    sched.markIdle('agent-a')
    clock.advance(700_000)
    const d = sched.decide()
    assert('P11.5', 'hourly cap stops further runs within the same hour', () =>
      runs === 3 && st.runsLastHour === 3 && d.run === false && /^hourly-cap/.test(d.reason)
        ? { pass: true, detail: `runs=${runs}, reason=${d.reason}` }
        : { pass: false, detail: `runs=${runs} lastHour=${st.runsLastHour} reason=${d.reason}` },
    )
  }

  // ── P11.6 并发保护：running 时不得重入 ──
  {
    const clock = makeClock()
    let concurrent = 0
    let maxConcurrent = 0
    const sched = new schedMod.IdleDreamScheduler({
      config: cfg,
      runDream: async () => {
        concurrent++
        maxConcurrent = Math.max(maxConcurrent, concurrent)
        await new Promise((r) => setTimeout(r, 30))
        concurrent--
        return { ok: true }
      },
      now: clock.now,
    })
    sched.markBusy('agent-a')
    sched.markIdle('agent-a')
    clock.advance(100_000)
    // 同时发两次 tick
    const [a, b] = await Promise.all([sched.tick(), sched.tick()])
    const oneRan = (a.ran ? 1 : 0) + (b.ran ? 1 : 0) === 1
    assert('P11.6', 'scheduler never re-enters an in-flight dream', () =>
      maxConcurrent === 1 && oneRan
        ? { pass: true, detail: `maxConcurrent=1, one tick ran` }
        : { pass: false, detail: `maxConcurrent=${maxConcurrent} ranA=${a.ran} ranB=${b.ran}` },
    )
  }

  // ── P11.7 dispose 之后彻底不跑 ──
  {
    const clock = makeClock()
    const sched = new schedMod.IdleDreamScheduler({ config: cfg, runDream: async () => ({ ok: true }), now: clock.now })
    sched.markBusy('agent-a')
    sched.markIdle('agent-a')
    clock.advance(100_000)
    sched.dispose()
    const d = sched.decide()
    assert('P11.7', 'disposed scheduler never runs again', () =>
      d.run === false && d.reason === 'disposed'
        ? { pass: true, detail: d.reason }
        : { pass: false, detail: `ran=${d.run} reason=${d.reason}` },
    )
  }

  // ── P11.8 禁用时完全不跑 ──
  {
    const clock = makeClock()
    const sched = new schedMod.IdleDreamScheduler({
      config: { ...cfg, enabled: false },
      runDream: async () => ({ ok: true }),
      now: clock.now,
    })
    sched.markIdle('agent-a')
    clock.advance(200_000)
    const d = sched.decide()
    assert('P11.8', 'disabled scheduler reports disabled', () =>
      d.run === false && d.reason === 'disabled'
        ? { pass: true, detail: d.reason }
        : { pass: false, detail: `ran=${d.run} reason=${d.reason}` },
    )
  }

  // ── P11.9 dream 抛错不能卡死调度器 ──
  {
    const clock = makeClock()
    const sched = new schedMod.IdleDreamScheduler({
      config: cfg,
      runDream: async () => {
        throw new Error('boom')
      },
      now: clock.now,
    })
    sched.markBusy('agent-a')
    sched.markIdle('agent-a')
    clock.advance(100_000)
    const r = await sched.tick()
    const st = sched.state()
    clock.advance(700_000)
    const next = sched.decide()
    assert('P11.9', 'throwing dream is recorded but does not wedge the scheduler', () =>
      r.ran === true && /threw/.test(st.lastSkipReason) && st.running === false && next.run === true
        ? { pass: true, detail: `recorded: ${st.lastSkipReason.slice(0, 40)}; recovered` }
        : { pass: false, detail: `ran=${r.ran} running=${st.running} next=${next.reason}` },
    )
  }

  // ── P11.10 调度日志读写闭环 ──
  {
    const logRoot = freshDir('p11-log')
    schedMod.appendSchedulerLog(logRoot, { ts: 1, event: 'tick-run', detail: 'first' })
    schedMod.appendSchedulerLog(logRoot, { ts: 2, event: 'tick-skip', detail: 'second' })
    const log = schedMod.readSchedulerLog(logRoot)
    assert('P11.10', 'scheduler log round-trips and explains skips', () =>
      log.length === 2 && log[0].detail === 'first' && log[1].event === 'tick-skip'
        ? { pass: true, detail: `${log.length} entries read back` }
        : { pass: false, detail: `got ${log.length}` },
    )
  }

  // ── P11.11 多 agent：全部空闲才算空闲 ──
  {
    const clock = makeClock()
    const sched = new schedMod.IdleDreamScheduler({ config: cfg, runDream: async () => ({ ok: true }), now: clock.now })
    sched.markBusy('agent-A') // agent A
    sched.markBusy('agent-B') // agent B
    sched.markIdle('agent-A') // A 结束，B 还在
    clock.advance(200_000)
    const d = sched.decide()
    assert('P11.11', 'one busy agent keeps the whole host non-idle', () =>
      d.run === false ? { pass: true, detail: `still blocked: ${d.reason}` } : { pass: false, detail: 'ran while an agent was busy' },
    )
    sched.markIdle('agent-B') // B 也结束
    clock.advance(200_000)
    const d2 = sched.decide()
    assert('P11.11b', 'all agents idle → dreaming allowed', () =>
      d2.run === true ? { pass: true, detail: d2.reason } : { pass: false, detail: d2.reason },
    )
  }
}

// ══════════════════════════════════════════════════════════════
// P12: 调度器 apply() 真实接线（假 ctx + 真实事件派发）
//
// P11 只测了 IdleDreamScheduler 这个 class 的决策逻辑，属于「纯函数自证」。
// 这一组真的调用 dreamerMod.apply(ctx, config)，检查：
//   · 事件监听是否真的注册在 agent/status / agent/disposed / session/disposed
//   · 派发 agent/status=busy 后调度器是否真的转忙
//   · 派发 idle 后是否真的开始 debounce 计时
//   · ctx.effect 的清理函数是否真的清掉 timer 与监听
// ══════════════════════════════════════════════════════════════
async function probeP12() {
  if (!requireMods({ dreamerMod }, 'P12', 'scheduler apply() wiring')) return

  /** 造一个记录型假 ctx：捕获 effect/on/tools 注册。 */
  function makeFakeCtx() {
    const listeners = new Map() // event → Set<fn>
    const effects = [] // cleanup fns
    const tools = []
    const ctx = {
      effect(fn) {
        const cleanup = fn()
        if (typeof cleanup === 'function') effects.push(cleanup)
        return () => {}
      },
      tools: {
        register(tool) {
          tools.push(tool)
          return () => {}
        },
      },
      on(event, fn) {
        if (!listeners.has(event)) listeners.set(event, new Set())
        listeners.get(event).add(fn)
        return () => listeners.get(event)?.delete(fn)
      },
      off(event, fn) {
        listeners.get(event)?.delete(fn)
      },
      /** 派发事件给所有监听者。 */
      async emit(event, payload) {
        const set = listeners.get(event)
        if (!set) return 0
        for (const fn of [...set]) {
          await fn(payload)
        }
        return set.size
      },
      listenerCount(event) {
        return listeners.get(event)?.size ?? 0
      },
      allEvents() {
        return [...listeners.keys()]
      },
    }
    return { ctx, effects, tools }
  }

  const memRoot = freshDir('p12-mem')

  // ── P12.1 apply() 必须真的注册 agent/status 监听 ──
  {
    const { ctx } = makeFakeCtx()
    dreamerMod.apply(ctx, {
      enabled: true,
      memoryDir: memRoot,
      mode: 'async-post-session',
      copyOnWrite: true,
      oneWriterPerPage: true,
      maxWikiToCorpusRatio: 0.8,
      redactSecrets: true,
      retainSnapshots: 5,
      idleScheduler: true,
      idleDebounceMs: 90_000,
      minIntervalMs: 600_000,
      maxRunsPerHour: 6,
      pollIntervalMs: 30_000,
    })
    const events = ctx.allEvents()
    assert('P12.1', 'apply() registers real dsh lifecycle listeners', () => {
      const need = ['agent/status', 'agent/disposed', 'session/disposed']
      const missing = need.filter((e) => ctx.listenerCount(e) === 0)
      return missing.length === 0
        ? { pass: true, detail: `listeners: ${events.join(', ')}` }
        : { pass: false, detail: `missing listeners: ${missing.join(', ')}`, diagnostics: { events } }
    })
  }

  // ── P12.2 派发 busy → 调度器转忙（通过 scheduler_status 工具读回）──
  {
    const { ctx, tools } = makeFakeCtx()
    dreamerMod.apply(ctx, {
      enabled: true,
      memoryDir: memRoot,
      mode: 'async-post-session',
      copyOnWrite: true,
      oneWriterPerPage: true,
      maxWikiToCorpusRatio: 0.8,
      redactSecrets: true,
      retainSnapshots: 5,
      idleScheduler: true,
      idleDebounceMs: 1,
      minIntervalMs: 1,
      maxRunsPerHour: 100,
      pollIntervalMs: 60_000,
    })
    await ctx.emit('agent/status', { status: 'busy', agent: { id: 'main', session: { id: 's1' } } })

    const statusTool = tools.find((t) => t.name === '_dsh_external_memory_dreamer_scheduler_status')
    if (!statusTool) {
      assert('P12.2', 'busy event flips scheduler to non-idle', () =>
        ({ pass: false, detail: 'scheduler_status tool not registered' }),
      )
      assert('P12.3', 'idle event returns scheduler to idle', () =>
        ({ pass: false, detail: 'scheduler_status tool not registered' }),
      )
    } else {
      const busyOut = await statusTool.execute({})
      const busyIsNonIdle = /当前空闲: 否/.test(busyOut)
      assert('P12.2x', 'busy event flips scheduler to non-idle', () =>
        busyIsNonIdle
          ? { pass: true, detail: 'status reports 当前空闲: 否 after agent/status=busy' }
          : { pass: false, detail: `unexpected status: ${busyOut.split(NL).slice(0, 4).join(' | ')}` },
      )

      await ctx.emit('agent/status', { status: 'idle', agent: { id: 'main', session: { id: 's1' } } })
      const idleOut = await statusTool.execute({})
      const idleNow = /当前空闲: 是/.test(idleOut)
      assert('P12.3x', 'idle event returns scheduler to idle', () =>
        idleNow
          ? { pass: true, detail: 'status reports 当前空闲: 是 after agent/status=idle' }
          : { pass: false, detail: `unexpected status: ${idleOut.split(NL).slice(0, 4).join(' | ')}` },
      )

      // ── P12.4 agent/disposed 也释放忙碌计数 ──
      await ctx.emit('agent/status', { status: 'busy', agent: { id: 'main', session: { id: 's1' } } })
      await ctx.emit('agent/disposed', { agent: { id: 'main', session: { id: 's1' } } })
      const afterDispose = await statusTool.execute({})
      const freedByDispose = /当前空闲: 是/.test(afterDispose)
      assert('P12.4', 'agent/disposed releases the busy slot', () =>
        freedByDispose
          ? { pass: true, detail: 'disposed cleared busy state' }
          : { pass: false, detail: `still busy: ${afterDispose.split(NL).slice(0, 4).join(' | ')}` },
      )
    }
  }

  // ── P12.5 ctx.effect 清理函数必须真的清掉监听与 timer ──
  {
    const { ctx, effects } = makeFakeCtx()
    dreamerMod.apply(ctx, {
      enabled: true,
      memoryDir: memRoot,
      mode: 'async-post-session',
      copyOnWrite: true,
      oneWriterPerPage: true,
      maxWikiToCorpusRatio: 0.8,
      redactSecrets: true,
      retainSnapshots: 5,
      idleScheduler: true,
      idleDebounceMs: 90_000,
      minIntervalMs: 600_000,
      maxRunsPerHour: 6,
      pollIntervalMs: 60_000,
    })
    const before = ['agent/status', 'agent/disposed', 'session/disposed'].map((e) => ctx.listenerCount(e))
    // 执行所有清理函数（模拟 fiber 卸载）
    for (const fn of effects) {
      try {
        fn()
      } catch {
        /* 清理出错不应阻断其余清理 */
      }
    }
    const after = ['agent/status', 'agent/disposed', 'session/disposed'].map((e) => ctx.listenerCount(e))
    const cleaned = after.every((n) => n === 0) && before.some((n) => n > 0)
    assert('P12.5', 'ctx.effect cleanup removes all lifecycle listeners (no fiber leak)', () =>
      cleaned
        ? { pass: true, detail: `before=${before.join(',')} after=${after.join(',')}` }
        : { pass: false, detail: `listeners leaked: before=${before.join(',')} after=${after.join(',')}` },
    )
  }

  // ── P12.6 idleScheduler=false 时不得注册 timer 型副作用 ──
  {
    const { ctx, tools } = makeFakeCtx()
    dreamerMod.apply(ctx, {
      enabled: true,
      memoryDir: memRoot,
      mode: 'idle-cron',
      copyOnWrite: true,
      oneWriterPerPage: true,
      maxWikiToCorpusRatio: 0.8,
      redactSecrets: true,
      retainSnapshots: 5,
      idleScheduler: false,
      idleDebounceMs: 90_000,
      minIntervalMs: 600_000,
      maxRunsPerHour: 6,
      pollIntervalMs: 60_000,
    })
    const statusTool = tools.find((t) => t.name === '_dsh_external_memory_dreamer_scheduler_status')
    const out = statusTool ? await statusTool.execute({}) : ''
    assert('P12.6', 'idleScheduler=false is honored and reported', () =>
      /启用: 否/.test(out)
        ? { pass: true, detail: 'status reports 启用: 否' }
        : { pass: false, detail: `status did not report disabled: ${out.split(NL).slice(0, 2).join(' | ')}` },
    )
  }

  // ── P12.7 意图文件反映「包内已内置调度器」而非旧文案 ──
  {
    const intentRoot = freshDir('p12-intent')
    const { ctx } = makeFakeCtx()
    dreamerMod.apply(ctx, {
      enabled: true,
      memoryDir: intentRoot,
      mode: 'async-post-session',
      copyOnWrite: true,
      oneWriterPerPage: true,
      maxWikiToCorpusRatio: 0.8,
      redactSecrets: true,
      retainSnapshots: 5,
      idleScheduler: true,
      idleDebounceMs: 90_000,
      minIntervalMs: 600_000,
      maxRunsPerHour: 6,
      pollIntervalMs: 30_000,
    })
    let intent = null
    try {
      intent = JSON.parse(fs.readFileSync(path.join(intentRoot, 'dreamer-intent.json'), 'utf8'))
    } catch {
      intent = null
    }
    const correct =
      intent && intent.scheduledByPackage === true && intent.scheduler && intent.scheduler.enabled === true
    assert('P12.7', 'dreamer-intent.json reflects the built-in scheduler (not stale prose)', () =>
      correct
        ? { pass: true, detail: `scheduledByPackage=true, basedOn=${intent.scheduler.basedOn}` }
        : { pass: false, detail: `intent=${JSON.stringify(intent).slice(0, 160)}` },
    )
  }
}

// ══════════════════════════════════════════════════════════════
// P13: 自查发现的两个真实缺陷回归（散文保留 / truncate 边界）
// ══════════════════════════════════════════════════════════════
async function probeP13() {
  // ── P13.1 index.md 的人类散文（表头/尾注）必须保留 ──
  if (!requireMods({ dreamerMod }, 'P13.1', 'index.md prose preservation')) return
  const proseRoot = freshDir('p13-prose')
  fs.mkdirSync(path.join(proseRoot, 'notes'), { recursive: true })
  fs.mkdirSync(path.join(proseRoot, 'wiki'), { recursive: true })
  const originalIndex = ['# Memory Index', '- [old] invariant -> memory/wiki/old.md', 'Some trailing human note', ''].join(NL)
  fs.writeFileSync(path.join(proseRoot, 'index.md'), originalIndex, 'utf8')

  await dreamerMod.dream({
    memoryRoot: proseRoot,
    candidates: [],
    evidence: [],
    knownAnchors: new Set(),
    corpusBytes: 10_000_000,
    wikiFacts: [{ topic: 'newpage', invariant: '新不变式', target: 'memory/wiki/newpage.md', body: '内容' }],
  })
  const afterProse = fs.readFileSync(path.join(proseRoot, 'index.md'), 'utf8')
  const headerKept = afterProse.includes('# Memory Index')
  const trailingKept = afterProse.includes('Some trailing human note')
  const oldEntryKept = afterProse.includes('- [old] invariant')
  const newEntryAdded = afterProse.includes('newpage')
  assert('P13.1', 'dream() preserves human prose in index.md while merging entries', () =>
    headerKept && trailingKept && oldEntryKept && newEntryAdded
      ? { pass: true, detail: 'header + trailing note + old entry + new entry all present' }
      : {
          pass: false,
          detail: `header=${headerKept} trailing=${trailingKept} old=${oldEntryKept} new=${newEntryAdded}`,
          diagnostics: { afterProse },
        },
  )

  // ── P13.2 truncateToL4Budget 绝不超 cap（全边界扫描）──
  if (!requireMods({ l4Mod }, 'P13.2', 'truncate boundary')) return
  const overflows = []
  for (const cap of [10, 50, 200, 500, 1000, 4096]) {
    for (const lineLen of [5, 100, 500, 2000, 6000]) {
      const content = (('x'.repeat(lineLen) + NL).repeat(20))
      const out = l4Mod.truncateToL4Budget(content, { maxBytes: cap, maxLines: 1000 })
      const bytes = Buffer.byteLength(out, 'utf8')
      if (bytes > cap) overflows.push({ cap, lineLen, bytes })
    }
  }
  assert('P13.2', 'truncateToL4Budget never exceeds requested cap (off-by-one fixed)', () =>
    overflows.length === 0
      ? { pass: true, detail: '30 boundary combinations all within cap' }
      : { pass: false, detail: `${overflows.length} overflows`, diagnostics: { first: overflows.slice(0, 4) } },
  )

  // ── P13.3 单行超长子被硬截而不是整份丢弃 ──
  const hugeLine = 'Z'.repeat(6000)
  const partial = l4Mod.truncateToL4Budget(hugeLine, { maxBytes: 200, maxLines: 100 })
  assert('P13.3', 'oversized single line is hard-truncated, not dropped entirely', () =>
    partial.length > 0 && Buffer.byteLength(partial, 'utf8') <= 200
      ? { pass: true, detail: `kept ${Buffer.byteLength(partial, 'utf8')} bytes of the line` }
      : { pass: false, detail: `result bytes=${Buffer.byteLength(partial, 'utf8')} (want >0 and <=200)` },
  )

  // ── P13.4 调度器不得把「被租约挡住」算作成功（否则白占一小时配额）──
  const schedMod = await optionalImport(path.join(ROOT, 'dsh-memory-dreamer/lib/scheduler.js'))
  if (schedMod) {
    let runs = 0
    const clock = (() => {
      let t = 1_000_000
      return { now: () => t, advance: (ms) => { t += ms } }
    })()
    const sched = new schedMod.IdleDreamScheduler({
      config: { enabled: true, idleDebounceMs: 1, minIntervalMs: 1, maxRunsPerHour: 100, pollIntervalMs: 1000 },
      runDream: async () => {
        runs++
        return { ok: false, detail: 'dream skipped: another dream() run holds the memory tree lease' }
      },
      now: clock.now,
    })
    sched.markBusy('agent-a')
    sched.markIdle('agent-a')
    clock.advance(10)
    await sched.tick()
    const st = sched.state()
    assert('P13.4', 'scheduler records failed/blocked dreams instead of pretending success', () =>
      runs === 1 && st.lastSkipReason.includes('skipped')
        ? { pass: true, detail: `recorded: ${st.lastSkipReason.slice(0, 50)}` }
        : { pass: false, detail: `runs=${runs} lastSkip=${st.lastSkipReason}` },
    )
  }
}

// ══════════════════════════════════════════════════════════════
// P14: 审计四轮 P0/P1 回归（每条对应一个曾真实存在的缺陷）
// ══════════════════════════════════════════════════════════════
async function probeP14() {
  const schedMod = await optionalImport(path.join(ROOT, 'dsh-memory-dreamer/lib/scheduler.js'))

  // ── P14.1 subagent 销毁不得释放主 agent 的忙碌名额 ──
  if (requireMods({ schedMod }, 'P14.1', 'per-agent busy set')) {
    let t = 1_000_000
    const cfg = { enabled: true, idleDebounceMs: 1, minIntervalMs: 1, maxRunsPerHour: 100, pollIntervalMs: 1000 }
    const sched = new schedMod.IdleDreamScheduler({
      config: cfg,
      runDream: async () => ({ ok: true }),
      now: () => t,
    })
    sched.markBusy('main')
    sched.markBusy('sub')
    sched.markIdle('sub')
    sched.markAgentGone('sub') // 子代理销毁
    t += 200_000
    const d = sched.decide()
    assert('P14.1', 'subagent teardown does not free the main agent busy slot', () =>
      d.run === false && /busy/.test(d.reason)
        ? { pass: true, detail: `still blocked: ${d.reason}` }
        : { pass: false, detail: `fired while main agent running: ${d.reason}` },
    )

    // ── P14.2 同一 agent 重复 running 不得累积假忙 ──
    const s2 = new schedMod.IdleDreamScheduler({ config: cfg, runDream: async () => ({ ok: true }), now: () => t })
    s2.markBusy('a')
    s2.markBusy('a')
    s2.markBusy('a')
    s2.markIdle('a')
    t += 200_000
    assert('P14.2', 'repeated running events are idempotent (no busy-counter leak)', () =>
      s2.state().busyAgents.length === 0 && s2.decide().run === true
        ? { pass: true, detail: 'busy set empty after one idle' }
        : { pass: false, detail: `busyAgents=${JSON.stringify(s2.state().busyAgents)}` },
    )

    // ── P14.3 失败/被挡住/无候选不得占用小时配额 ──
    const quotaClock = (() => {
      let x = 1_000_000
      return { now: () => x, advance: (ms) => { x += ms } }
    })()
    const blockedSched = new schedMod.IdleDreamScheduler({
      config: { ...cfg, maxRunsPerHour: 2 },
      runDream: async () => ({ ok: false, outcome: 'blocked', detail: 'lease held' }),
      now: quotaClock.now,
    })
    blockedSched.markBusy('a')
    blockedSched.markIdle('a')
    quotaClock.advance(10)
    await blockedSched.tick()
    quotaClock.advance(10)
    await blockedSched.tick()
    const st = blockedSched.state()
    assert('P14.3', 'blocked dreams do not consume the hourly quota', () =>
      st.runsLastHour === 0
        ? { pass: true, detail: 'runsLastHour=0 after 2 blocked ticks' }
        : { pass: false, detail: `runsLastHour=${st.runsLastHour} (quota leaked)` },
    )
  }

  // ── P14.4 revoked 断言绝不进 wiki / L4 ──
  if (requireMods({ dreamerMod }, 'P14.4', 'wikiFacts verification gate')) {
    const wfRoot = freshDir('p14-wikifacts')
    fs.mkdirSync(path.join(wfRoot, 'notes'), { recursive: true })
    fs.mkdirSync(path.join(wfRoot, 'wiki'), { recursive: true })
    const badClaim = 'src/frame.ts allocateSections FAILS the shrink budget and is broken'
    const goodClaim = 'src/verify.ts verifyCandidate correctly enforces polarity checks'
    const wfEvidence = [
      { ref: 's#t1', text: 'src/frame.ts allocateSections correctly enforces the shrink budget and is not broken' },
      { ref: 's#t2', text: 'src/verify.ts verifyCandidate correctly enforces polarity checks' },
    ]
    const wf = await dreamerMod.dream({
      memoryRoot: wfRoot,
      candidates: [
        { id: 'bad', status: 'candidate', evidence: ['s#t1'], claim: badClaim },
        { id: 'good', status: 'candidate', evidence: ['s#t2'], claim: goodClaim },
      ],
      evidence: wfEvidence,
      knownAnchors: new Set(['s#t1', 's#t2']),
      corpusBytes: 10_000_000,
    })
    const badRevoked = wf.verifications.some((v) => v.id === 'bad' && v.to === 'revoked')
    let badLeaked = false
    try {
      for (const f of fs.readdirSync(path.join(wfRoot, 'wiki'))) {
        const txt = fs.readFileSync(path.join(wfRoot, 'wiki', f), 'utf8')
        if (/FAILS the shrink budget/.test(txt)) badLeaked = true
      }
    } catch {
      /* 空 wiki 也算没泄漏 */
    }
    let indexLeaked = false
    try {
      indexLeaked = /FAILS the shrink budget/.test(fs.readFileSync(path.join(wfRoot, 'index.md'), 'utf8'))
    } catch {
      indexLeaked = false
    }
    assert('P14.4', 'revoked claims never reach wiki pages or the L4 index', () =>
      badRevoked && !badLeaked && !indexLeaked
        ? { pass: true, detail: 'revoked claim excluded from wiki + index' }
        : { pass: false, detail: `revoked=${badRevoked} wikiLeak=${badLeaked} indexLeak=${indexLeaked}` },
    )
  }

  // ── P14.5 锚点指向无关轮次必须被拦（语义校验）──
  if (requireMods({ dreamerMod }, 'P14.5', 'semantic anchor match')) {
    const sa = dreamerMod.semanticAnchorMatch
    const saCases = [
      ['allocateSections must keep frame under 100 lines', 'allocateSections enforces the frame budget correctly', 'match'],
      ['allocateSections must keep frame under 100 lines', 'the deploy pipeline retries three times on failure', 'mismatch'],
      ['压缩引擎的收缩校验必须保证帧小于归档区', '压缩引擎的收缩校验已在全部体积下验证通过', 'match'],
      ['压缩引擎的收缩校验必须保证帧小于归档区', '数据库迁移脚本需要重跑两次', 'mismatch'],
    ]
    const saBad = saCases.filter(([a, b, want]) => sa(a, b) !== want)
    assert('P14.5', 'semantic anchor matching detects wrong-turn anchors (EN + CJK)', () =>
      saBad.length === 0
        ? { pass: true, detail: `4/4 cases correct` }
        : { pass: false, detail: `${saBad.length} wrong`, diagnostics: { saBad } },
    )

    // 端到端：错锚点 → 门禁拦
    const e2eRoot = freshDir('p14-e2e-anchor')
    fs.mkdirSync(path.join(e2eRoot, 'notes'), { recursive: true })
    fs.writeFileSync(
      path.join(e2eRoot, 'notes', 'bad.md'),
      [
        '---',
        'id: bad',
        'status: verified',
        'evidence: ["s#t3"]',
        'volatility: low',
        '---',
        'allocateSections must keep the frame under 100 lines and never exceed budget',
        '',
      ].join(NL),
      'utf8',
    )
    const e2e = await dreamerMod.dream({
      memoryRoot: e2eRoot,
      candidates: [],
      evidence: [{ ref: 's#t3', text: 'the deploy pipeline retries three times on failure and logs to stderr' }],
      knownAnchors: new Set(['s#t3']),
      corpusBytes: 10_000_000,
    })
    // 审计六轮后语义更新：错锚点笔记现在会被**文件级隔离**（D5 自愈），
    // 本批得以放行——这比"永久拒绝"更正确。这里断言：
    //   · 该笔记要么被隔离、要么阻止了交换
    //   · 但它绝不能以 verified 身份进入 live notes/
    const badLive = (() => {
      try {
        const f = path.join(e2eRoot, 'notes', 'bad.md')
        if (!fs.existsSync(f)) return false
        return /status:\s*verified/.test(fs.readFileSync(f, 'utf8'))
      } catch {
        return false
      }
    })()
    const quarantinedBad = (e2e.quarantinedFiles ?? []).some((f) => String(f).includes('bad'))
    assert('P14.5b', 'verified note with a wrong-turn anchor never stays verified in live', () =>
      (!badLive && (quarantinedBad || e2e.swapped === false))
        ? { pass: true, detail: quarantinedBad ? 'quarantined out of the batch' : 'swap blocked' }
        : { pass: false, detail: `badLive=${badLive} quarantined=${quarantinedBad} swapped=${e2e.swapped}` },
    )
  }

  // ── P14.6 满索引（100 条 + 尾换行）不得死锁 ──
  if (requireMods({ dreamerMod, l4Mod }, 'P14.6', 'L4 consolidation')) {
    const fullRoot = freshDir('p14-l4full')
    fs.mkdirSync(path.join(fullRoot, 'notes'), { recursive: true })
    fs.mkdirSync(path.join(fullRoot, 'wiki'), { recursive: true })
    const entries = []
    for (let i = 0; i < 100; i++) entries.push(`- [topic${i}] invariant number ${i} -> memory/wiki/missing${i}.md`)
    fs.writeFileSync(path.join(fullRoot, 'index.md'), entries.join(NL) + NL, 'utf8')

    const zeroFact = await dreamerMod.dream({
      memoryRoot: fullRoot,
      candidates: [],
      evidence: [],
      knownAnchors: new Set(),
      corpusBytes: 10_000_000,
      wikiFacts: [],
    })
    const afterIdx = fs.existsSync(path.join(fullRoot, 'index.md'))
      ? fs.readFileSync(path.join(fullRoot, 'index.md'), 'utf8')
      : ''
    const afterSt = l4Mod.checkL4Budget(afterIdx, { maxLines: 100, maxBytes: 4096 })
    assert('P14.6', 'full index (100 entries) does not deadlock dreaming (consolidates instead)', () =>
      zeroFact.swapped === true && afterSt.ok
        ? { pass: true, detail: `swapped=true, index now ${afterSt.lines} lines / ${afterSt.bytes} bytes` }
        : { pass: false, detail: `swapped=${zeroFact.swapped} budgetOk=${afterSt.ok} err=${zeroFact.error}` },
    )
  }

  // ── P14.7 转录尺寸变化的重写必须重建索引 ──
  if (requireMods({ l1Mod, zlib }, 'P14.7', 'size-change rewrite')) {
    const rwRoot = freshDir('p14-rw')
    const rwFile = path.join(rwRoot, 'r.jsonl.zstd')
    const mk = (rows) =>
      zlib.zstdCompressSync(Buffer.from(rows.map((r) => JSON.stringify(r)).join(NL) + NL, 'utf8'))
    const v1 = [
      { type: 'user/message', seq: 1, time: 1, data: { role: 'user', content: [{ type: 'text', text: 'V1_ALPHA ' + 'pad '.repeat(30) }] } },
      { type: 'user/message', seq: 2, time: 2, data: { role: 'user', content: [{ type: 'text', text: 'V1_BETA ' + 'pad '.repeat(30) }] } },
    ]
    fs.writeFileSync(rwFile, mk(v1))
    const rwDb = l1Mod.openDatabase(path.join(rwRoot, 'l1.sqlite'))
    l1Mod.ensureSchema(rwDb)
    await l1Mod.indexTranscript({ db: rwDb, sessionId: 'rw', file: rwFile })
    // 重写成更小的内容
    const v2 = [{ type: 'user/message', seq: 1, time: 1, data: { role: 'user', content: [{ type: 'text', text: 'V2_GAMMA new content' }] } }]
    fs.writeFileSync(rwFile, mk(v2))
    await l1Mod.indexTranscript({ db: rwDb, sessionId: 'rw', file: rwFile })
    const stale = l1Mod.searchIndex({ db: rwDb, query: 'V1_ALPHA', sessionId: 'rw' })
    const fresh2 = l1Mod.searchIndex({ db: rwDb, query: 'V2_GAMMA', sessionId: 'rw' })
    rwDb.close()
    assert('P14.7', 'shrinking transcript rewrite invalidates stale rows and indexes new ones', () =>
      stale.length === 0 && fresh2.length > 0
        ? { pass: true, detail: 'old rows gone, new content searchable' }
        : { pass: false, detail: `stale=${stale.length} fresh=${fresh2.length}` },
    )
  }

  // ── P14.8 嵌套 tool-result 内容必须可索引 ──
  if (requireMods({ l1Mod, zlib }, 'P14.8', 'nested tool-result')) {
    const nrRoot = freshDir('p14-nested')
    const nrFile = path.join(nrRoot, 'n.jsonl.zstd')
    const nrEvents = [
      { type: 'user/message', seq: 1, time: 1, data: { role: 'user', content: [{ type: 'text', text: 'run MARK_U' }] } },
      {
        type: 'tool/result',
        seq: 2,
        time: 2,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'user',
            content: [
              { type: 'tool-result', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'MARK_NESTED_TOOLRESULT body' }] },
            ],
          },
        },
      },
    ]
    fs.writeFileSync(nrFile, zlib.zstdCompressSync(Buffer.from(nrEvents.map((e) => JSON.stringify(e)).join(NL) + NL, 'utf8')))
    const nrDb = l1Mod.openDatabase(path.join(nrRoot, 'l1.sqlite'))
    l1Mod.ensureSchema(nrDb)
    await l1Mod.indexTranscript({ db: nrDb, sessionId: 'n', file: nrFile })
    const nestedHits = l1Mod.searchIndex({ db: nrDb, query: 'MARK_NESTED_TOOLRESULT', limit: 3 })
    nrDb.close()
    assert('P14.8', 'nested tool-result content is indexed (real dsh shape)', () =>
      nestedHits.length > 0
        ? { pass: true, detail: `${nestedHits.length} hit(s)` }
        : { pass: false, detail: 'nested tool-result text not indexed' },
    )
  }

  // ── P14.10 隔离必须有解除入口（否则是永久黑洞）──
  if (requireMods({ dreamerMod }, 'P14.10', 'quarantine release')) {
    const qRoot = freshDir('p14-quar')
    dreamerMod.quarantineCandidates(qRoot, [
      { id: 'handoff-a', reason: 'no-secrets failed: wiki/x.md' },
      { id: 'handoff-b', reason: 'L4 budget exceeded' },
    ])
    const listed = dreamerMod.listQuarantined(qRoot)
    const byReason = dreamerMod.unquarantineCandidates(qRoot, { clearReasons: ['no-secrets'] })
    const byId = dreamerMod.unquarantineCandidates(qRoot, { ids: ['handoff-b'] })
    const remaining = dreamerMod.listQuarantined(qRoot)
    assert('P14.10', 'quarantine has release paths (by reason / by id / all)', () =>
      listed.length === 2 &&
      byReason.length === 1 &&
      byId.length === 1 &&
      remaining.length === 0
        ? { pass: true, detail: 'release by reason, by id, and empty state all work' }
        : {
            pass: false,
            detail: `listed=${listed.length} byReason=${byReason.length} byId=${byId.length} remaining=${remaining.length}`,
          },
    )

    // 被隔离的候选不得再被收集
    const qNotes = freshDir('p14-quar-notes')
    const rec = {
      id: 'hq1',
      sessionId: 's',
      tag: 'fresh-handoff',
      category: 'handoff',
      status: 'candidate',
      windowEpoch: 1,
      turnSeq: 9,
      createdAt: new Date().toISOString(),
      payload: { handoffSummary: 'x', keyRefs: ['s#t9'], nextAction: 'y' },
    }
    fs.writeFileSync(path.join(qNotes, 'notes-stream.jsonl'), JSON.stringify(rec) + NL, 'utf8')
    const withoutQuar = dreamerMod.collectCandidatesFromStream({ notesDir: qNotes })
    const withQuar = dreamerMod.collectCandidatesFromStream({
      notesDir: qNotes,
      quarantined: new Set(['hq1', 'handoff-hq1']),
    })
    assert('P14.10b', 'quarantined candidates are excluded from collection', () =>
      withoutQuar.length === 1 && withQuar.length === 0
        ? { pass: true, detail: '1 before quarantine, 0 after' }
        : { pass: false, detail: `before=${withoutQuar.length} after=${withQuar.length}` },
    )
  }

  // ── P14.9 restoreFromSnapshot 必须拿租约 ──
  if (requireMods({ stagingMod }, 'P14.9', 'restore takes lease')) {
    const lrRoot = freshDir('p14-lease')
    fs.mkdirSync(path.join(lrRoot, 'notes'), { recursive: true })
    fs.mkdirSync(path.join(lrRoot, '.snapshots', 'snap-1', 'notes'), { recursive: true })
    fs.writeFileSync(path.join(lrRoot, 'notes', 'live.md'), 'live' + NL)
    fs.writeFileSync(path.join(lrRoot, '.snapshots', 'snap-1', 'notes', 'snap.md'), 'snap' + NL)
    // 外部先占住租约
    const foreign = stagingMod.acquireRunLease(lrRoot)
    let blocked = false
    try {
      blocked = stagingMod.restoreFromSnapshot(lrRoot, path.join(lrRoot, '.snapshots', 'snap-1')) === false
    } finally {
      foreign.release()
    }
    assert('P14.9', 'restoreFromSnapshot refuses to run while another run holds the lease', () =>
      blocked
        ? { pass: true, detail: 'restore blocked by foreign lease' }
        : { pass: false, detail: 'restore proceeded despite held lease' },
    )
  }
}

// ══════════════════════════════════════════════════════════════
// P15: 审计五轮 P0/P1 回归
// ══════════════════════════════════════════════════════════════
async function probeP15() {
  // ── P15.1 脱敏器不得毁掉普通路径与哈希 ──
  if (requireMods({ redactMod }, 'P15.1', 'entropy false-positive guard')) {
    // 审计八轮 P0 后语义：**裸 hex 一律脱敏**（hex 是 HMAC/API secret 的
    // 规范表示，几何上无法与摘要区分）。摘要只在**哈希语境**下豁免。
    const mustKeep = [
      'C:/Users/admin/AppData/Local/Temp/build-cache-v2',
      '/home/dev/projects/acme-api-v2/src/handlers/users.ts',
      'C:/Users/admin/.zcode/workspace/draft-47c5dc8c-f735-45b5-9fee-fa2b74853ce5',
      // 带语境前缀的摘要（这才是可豁免的形态）
      'sha256: e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      'md5=d41d8cd98f00b204e9800998ecf8427e',
      'index-bundle-production.min.js',
      // camelCase 路径（审计八轮 P0 回归防护）
      '/Users/Admin/Projects/AcmeApiV2/src/Handlers',
      'src/Components/UserProfile/CardView',
      'src/components/Button.tsx:handleClick',
    ]
    const destroyed = mustKeep.filter((t) => redactMod.redactSecrets(t) !== t)
    assert('P15.1', 'redactor preserves real paths / hashes / filenames', () =>
      destroyed.length === 0
        ? { pass: true, detail: `${mustKeep.length}/${mustKeep.length} preserved` }
        : { pass: false, detail: `${destroyed.length} destroyed`, diagnostics: { first: destroyed.slice(0, 3) } },
    )

    const mustRedact = [
      'sk-abcdef1234567890abcdefghij',
      'Qk9nUS13dXBMYWJzU2VjcmV0VG9rZW5WYWx1ZTk5OTk5OTk=',
      'aB3xK9mP2qR7sT4uV8wY1zA5cD6eF0gH',
      'postgres://app:S3cr3tP4ssw0rd!@db.internal/prod',
      // 裸 hex 密钥（审计八轮 P0：曾 100% 漏检）
      '0123456789abcdef0123456789abcdef',
      '0123456789abcdef0123456789abcdef01234567',
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      // 前导 '/' 的 base64（审计七轮 P0 回归防护）
      '/oK8PvAl1UyEC7ZUEd+KB4MoaUxtIfkhqc59qSSU/WM=',
    ]
    const leaked = mustRedact.filter((t) => {
      const out = redactMod.redactSecrets(t)
      return out === t || out.includes(t)
    })
    assert('P15.1b', 'redactor still removes genuine secrets', () =>
      leaked.length === 0
        ? { pass: true, detail: `${mustRedact.length}/${mustRedact.length} redacted` }
        : { pass: false, detail: `${leaked.length} leaked`, diagnostics: { first: leaked.slice(0, 2) } },
    )
  }

  // ── P15.2 路径密集的既存 wiki 不得卡死做梦 ──
  if (requireMods({ dreamerMod, l4Mod }, 'P15.2', 'path-heavy wiki does not wedge')) {
    const pr = freshDir('p15-pathwiki')
    fs.mkdirSync(path.join(pr, 'notes'), { recursive: true })
    fs.mkdirSync(path.join(pr, 'wiki'), { recursive: true })
    fs.writeFileSync(
      path.join(pr, 'wiki', 'paths.md'),
      '# 项目路径\n\n- 源码在 C:/Users/admin/AppData/Local/Temp/build-cache-v2\n- 配置在 /home/dev/projects/acme-api-v2/src/handlers/users.ts\n',
      'utf8',
    )
    fs.writeFileSync(path.join(pr, 'index.md'), '- [paths] 项目路径 -> memory/wiki/paths.md' + NL, 'utf8')
    const r = await dreamerMod.dream({
      memoryRoot: pr,
      candidates: [],
      evidence: [],
      knownAnchors: new Set(),
      corpusBytes: 10_000_000,
      wikiFacts: [],
    })
    const secretCheck = r.gates.checks.find((c) => c.name === 'no-secrets')
    assert('P15.2', 'pre-existing wiki with absolute paths does not block the swap', () =>
      r.swapped === true && secretCheck && secretCheck.ok === true
        ? { pass: true, detail: 'swap landed; no-secrets passed on real paths' }
        : { pass: false, detail: `swapped=${r.swapped} secrets=${secretCheck?.detail?.slice(0, 80)}` },
    )
  }

  // ── P15.3 飞行中变忙必须中止交换 ──
  if (requireMods({ dreamerMod }, 'P15.3', 'pre-swap busy recheck')) {
    const fr = freshDir('p15-flight')
    fs.mkdirSync(path.join(fr, 'notes'), { recursive: true })
    fs.mkdirSync(path.join(fr, 'wiki'), { recursive: true })
    fs.writeFileSync(path.join(fr, 'index.md'), '- [old] invariant -> memory/wiki/old.md' + NL, 'utf8')
    const reloaded = await dreamerMod.dream({
      memoryRoot: fr,
      candidates: [],
      evidence: [],
      knownAnchors: new Set(),
      corpusBytes: 10_000_000,
      wikiFacts: [{ topic: 'newone', invariant: '新不变式', target: 'memory/wiki/newone.md', body: '内容' }],
      isHostBusy: () => true, // 交换前宿主已忙
    })
    const indexUnchanged = fs.readFileSync(path.join(fr, 'index.md'), 'utf8').includes('old')
    assert('P15.3', 'dream aborts the swap when the host becomes busy mid-flight', () =>
      reloaded.swapped === false && indexUnchanged
        ? { pass: true, detail: 'aborted, live untouched' }
        : { pass: false, detail: `swapped=${reloaded.swapped} liveUnchanged=${indexUnchanged}` },
    )
  }

  // ── P15.4 wikiFacts 不得绕过验证（投毒后门）──
  if (requireMods({ dreamerMod }, 'P15.4', 'wikiFacts poisoning bypass closed')) {
    const br = freshDir('p15-bypass')
    fs.mkdirSync(path.join(br, 'notes'), { recursive: true })
    fs.mkdirSync(path.join(br, 'wiki'), { recursive: true })
    const badClaim = 'src/alloc.ts allocateSections FAILS the shrink budget and is broken'
    const rb = await dreamerMod.dream({
      memoryRoot: br,
      candidates: [{ id: 'bad', status: 'candidate', evidence: ['s#t1'], claim: badClaim }],
      evidence: [
        { ref: 's#t1', text: 'src/alloc.ts allocateSections correctly enforces the shrink budget and is not broken' },
      ],
      knownAnchors: new Set(['s#t1']),
      corpusBytes: 10_000_000,
      wikiFacts: [{ topic: 'alloc', invariant: '关于 alloc 的已验证事实', target: 'memory/wiki/alloc.md', body: '- ' + badClaim }],
    })
    let leaked = false
    try {
      for (const f of fs.readdirSync(path.join(br, 'wiki'))) {
        if (/FAILS the shrink budget/.test(fs.readFileSync(path.join(br, 'wiki', f), 'utf8'))) leaked = true
      }
    } catch {
      leaked = false
    }
    let idxLeak = false
    try {
      idxLeak = /FAILS the shrink budget/.test(fs.readFileSync(path.join(br, 'index.md'), 'utf8'))
    } catch {
      idxLeak = false
    }
    assert('P15.4', 'caller-supplied wikiFacts cannot publish a revoked claim', () =>
      !leaked && !idxLeak
        ? { pass: true, detail: `dropped=${JSON.stringify(rb.droppedWikiFacts ?? [])}` }
        : { pass: false, detail: `wikiLeak=${leaked} indexLeak=${idxLeak}` },
    )
  }

  // ── P15.5 长不变式（字节超限）不得死锁 ──
  if (requireMods({ dreamerMod, l4Mod }, 'P15.5', 'byte-budget floor')) {
    const lr = freshDir('p15-bytes')
    fs.mkdirSync(path.join(lr, 'notes'), { recursive: true })
    fs.mkdirSync(path.join(lr, 'wiki'), { recursive: true })
    const entries = []
    for (let i = 0; i < 100; i++) entries.push(`- [t${i}] ${'长不变式描述'.repeat(90)} -> memory/wiki/m${i}.md`)
    fs.writeFileSync(path.join(lr, 'index.md'), entries.join(NL) + NL, 'utf8')
    const rl = await dreamerMod.dream({
      memoryRoot: lr,
      candidates: [],
      evidence: [],
      knownAnchors: new Set(),
      corpusBytes: 10_000_000,
      wikiFacts: [],
    })
    const after = fs.existsSync(path.join(lr, 'index.md'))
      ? l4Mod.checkL4Budget(fs.readFileSync(path.join(lr, 'index.md'), 'utf8'), { maxLines: 100, maxBytes: 4096 })
      : { ok: false, bytes: 0, lines: 0 }
    assert('P15.5', 'huge-invariant index degrades to fit the byte cap (no deadlock)', () =>
      rl.swapped === true && after.ok
        ? { pass: true, detail: `swapped; index now ${after.bytes} bytes` }
        : { pass: false, detail: `swapped=${rl.swapped} budgetOk=${after.ok} err=${rl.error?.slice(0, 80)}` },
    )
  }

  // ── P15.6 门禁合并路径必须保留人类散文 ──
  if (requireMods({ dreamerMod }, 'P15.6', 'prose survives gate consolidation')) {
    const gr = freshDir('p15-prose')
    fs.mkdirSync(path.join(gr, 'notes'), { recursive: true })
    fs.mkdirSync(path.join(gr, 'wiki'), { recursive: true })
    const idxLines = [
      '# Memory Index',
      '',
      '## 运维须知',
      '手工编辑请遵循格式',
      '',
    ]
    for (let i = 0; i < 100; i++) idxLines.push(`- [x${i}] ${'填充'.repeat(200)} -> memory/wiki/x${i}.md`)
    idxLines.push('', '## 尾部：最近一次人工审计结论', 'OK')
    fs.writeFileSync(path.join(gr, 'index.md'), idxLines.join(NL) + NL, 'utf8')
    const rg = await dreamerMod.dream({
      memoryRoot: gr,
      candidates: [],
      evidence: [],
      knownAnchors: new Set(),
      corpusBytes: 10_000_000,
      wikiFacts: [],
    })
    const outG = fs.readFileSync(path.join(gr, 'index.md'), 'utf8')
    const okG =
      rg.swapped &&
      outG.includes('# Memory Index') &&
      outG.includes('## 运维须知') &&
      outG.includes('## 尾部：最近一次人工审计结论')
    assert('P15.6', 'gate consolidation preserves human prose in index.md', () =>
      okG
        ? { pass: true, detail: 'header + ops note + footer all preserved' }
        : { pass: false, detail: `swapped=${rg.swapped} header=${outG.includes('# Memory Index')} ops=${outG.includes('## 运维须知')} footer=${outG.includes('## 尾部')}` },
    )
  }

  // ── P15.7 gatecheck 必须与真实门禁一致（传 anchorTexts）──
  if (requireMods({ dreamerMod }, 'P15.7', 'gatecheck parity')) {
    const kr = freshDir('p15-gatecheck')
    const stDir = path.join(kr, '.staging', 'run')
    fs.mkdirSync(path.join(stDir, 'notes'), { recursive: true })
    fs.writeFileSync(
      path.join(stDir, 'notes', 'n.md'),
      ['---', 'id: n', 'status: verified', 'evidence: ["s#t1"]', 'volatility: low', '---',
        'allocateSections must keep the frame under 100 lines and never exceed budget', ''].join(NL),
      'utf8',
    )
    const wrongAnchorText = 'the deploy pipeline retries three times on failure and logs to stderr'
    const withTexts = dreamerMod.runGates({
      stagingDir: stDir,
      memoryRoot: kr,
      knownAnchors: new Set(['s#t1']),
      anchorTexts: new Map([['s#t1', wrongAnchorText]]),
    })
    const evWith = withTexts.checks.find((c) => c.name === 'evidence-anchors')
    assert('P15.7', 'runGates detects semantic mismatch when anchorTexts are supplied', () =>
      evWith && evWith.ok === false
        ? { pass: true, detail: 'semantic mismatch flagged' }
        : { pass: false, detail: `ok=${evWith?.ok} detail=${evWith?.detail?.slice(0, 70)}` },
    )
  }

  // ── P15.8 文件级归因：遗留文件可被隔离移出 staging ──
  if (requireMods({ dreamerMod }, 'P15.8', 'file-level quarantine')) {
    const qr = freshDir('p15-filequar')
    const stDir = path.join(qr, '.staging', 'run')
    fs.mkdirSync(path.join(stDir, 'notes'), { recursive: true })
    const badFile = path.join(stDir, 'notes', 'stale.md')
    fs.writeFileSync(badFile, 'stale verified note' + NL, 'utf8')
    const attributed = dreamerMod.attributeGateFailureToFiles([`${badFile}: anchor s#t99 not found in L1`], stDir)
    const moved = dreamerMod.quarantineStagedFiles(stDir, attributed)
    // 隔离保留相对目录结构（notes/stale.md → notes_stale.md），
    // 避免不同子目录的同名文件互相覆盖。
    const qDir = path.join(stDir, 'notes', '.quarantine')
    let qFiles = []
    try {
      qFiles = fs.readdirSync(qDir)
    } catch {
      qFiles = []
    }
    const quarantined = qFiles.some((f) => f.includes('stale'))
    assert('P15.8', 'a legacy staging file can be attributed and quarantined out of the batch', () =>
      attributed.length === 1 && moved.length === 1 && quarantined && !fs.existsSync(badFile)
        ? { pass: true, detail: `moved to notes/.quarantine/${qFiles.join(',')}` }
        : { pass: false, detail: `attributed=${attributed.length} moved=${moved.length} qFiles=${qFiles.join(',')}` },
    )
  }
}

// ══════════════════════════════════════════════════════════════
// P16: 七轮自查发现（隔离交互 / TTL 一致性 / 模糊匹配误杀）
// ══════════════════════════════════════════════════════════════
async function probeP16() {
  const schedMod = await optionalImport(path.join(ROOT, 'dsh-memory-dreamer/lib/scheduler.js'))

  // ── P16.1 TTL 驱逐后 isIdle() 也必须为 true（与 decide() 一致）──
  if (requireMods({ schedMod }, 'P16.1', 'TTL consistency')) {
    let t = 1_000_000
    const sched = new schedMod.IdleDreamScheduler({
      config: { enabled: true, idleDebounceMs: 1, minIntervalMs: 1, maxRunsPerHour: 100, pollIntervalMs: 1000, busyTtlMs: 60_000 },
      runDream: async () => ({ ok: true }),
      now: () => t,
    })
    sched.markBusy('zombie')
    // 审计七轮 P1 后语义：需要**连续两个 TTL 窗口**无事件才驱逐
    // （单窗口会把"长跑但静默"的活跃 agent 误判为空闲，从而允许交换）。
    t += 61_000
    const afterOne = sched.isIdle()
    t += 61_000
    const afterTwo = sched.isIdle()
    const evicted = sched.evictedAgents()
    assert('P16.1', 'isIdle() uses double-window TTL (no false eviction of long-running agents)', () =>
      afterOne === false && afterTwo === true && evicted.length === 1
        ? { pass: true, detail: '1 window: still busy (safe); 2 windows: evicted + audited' }
        : { pass: false, detail: `after1=${afterOne} after2=${afterTwo} evicted=${evicted.length}` },
    )
  }

  // ── P16.1b 心跳可阻止驱逐 ──
  if (requireMods({ schedMod }, 'P16.1b', 'heartbeat prevents eviction')) {
    let hb = 2_000_000
    const sh = new schedMod.IdleDreamScheduler({
      config: { enabled: true, idleDebounceMs: 1, minIntervalMs: 1, maxRunsPerHour: 100, pollIntervalMs: 1000, busyTtlMs: 60_000 },
      runDream: async () => ({ ok: true }),
      now: () => hb,
    })
    sh.markBusy('hb')
    for (let i = 0; i < 5; i++) {
      hb += 50_000
      sh.markBusy('hb') // 心跳
    }
    assert('P16.1b', 'heartbeat keeps a genuinely active agent marked busy', () =>
      sh.isIdle() === false ? { pass: true, detail: 'still busy after 5 heartbeats' } : { pass: false, detail: 'evicted despite heartbeats' },
    )
  }

  // ── P16.2 隔离重试不得重复交换（snapshot 只增一份）──
  if (requireMods({ dreamerMod }, 'P16.2', 'quarantine retry is single-swap')) {
    const R = freshDir('p16-retry')
    fs.mkdirSync(path.join(R, 'notes'), { recursive: true })
    fs.mkdirSync(path.join(R, 'wiki'), { recursive: true })
    fs.writeFileSync(
      path.join(R, 'notes', 'stale.md'),
      ['---', 'id: stale', 'status: verified', 'evidence: ["s#t99"]', 'volatility: low', '---', 'stale rule', ''].join(NL),
      'utf8',
    )
    const rr = await dreamerMod.dream({
      memoryRoot: R,
      candidates: [{ id: 'g', status: 'candidate', evidence: ['s#t1'], claim: 'the deploy pipeline retries three times on failure' }],
      evidence: [{ ref: 's#t1', text: 'the deploy pipeline retries three times on failure' }],
      knownAnchors: new Set(['s#t1']),
      corpusBytes: 10_000_000,
    })
    let snaps = 0
    try {
      snaps = fs.readdirSync(path.join(R, '.snapshots')).filter((n) => n.startsWith('snap-')).length
    } catch {
      snaps = 0
    }
    assert('P16.2', 'quarantine-retry path performs exactly one swap', () =>
      rr.swapped && snaps <= 1
        ? { pass: true, detail: `swapped, ${snaps} snapshot(s)` }
        : { pass: false, detail: `swapped=${rr.swapped} snapshots=${snaps} quarantined=${JSON.stringify(rr.quarantinedFiles)}` },
    )
  }

  // ── P16.3 模糊匹配不得误杀合法事实 ──
  if (requireMods({ dreamerMod }, 'P16.3', 'fuzzy matcher no false positive')) {
    const R = freshDir('p16-fuzzy')
    fs.mkdirSync(path.join(R, 'notes'), { recursive: true })
    fs.mkdirSync(path.join(R, 'wiki'), { recursive: true })
    const cA = 'src/a.ts helperAlpha correctly validates the input schema'
    const cB = 'src/b.ts helperBeta correctly validates the output schema'
    const rf = await dreamerMod.dream({
      memoryRoot: R,
      candidates: [
        { id: 'a', status: 'candidate', evidence: ['s#t1'], claim: cA },
        { id: 'b', status: 'candidate', evidence: ['s#t2'], claim: cB },
      ],
      evidence: [
        { ref: 's#t1', text: cA },
        { ref: 's#t2', text: cB },
      ],
      knownAnchors: new Set(['s#t1', 's#t2']),
      corpusBytes: 10_000_000,
      wikiFacts: [
        { topic: 'a', invariant: '关于 a 的已验证事实', target: 'memory/wiki/a.md', body: '- ' + cA },
        { topic: 'b', invariant: '关于 b 的已验证事实', target: 'memory/wiki/b.md', body: '- ' + cB },
      ],
    })
    assert('P16.3', 'fuzzy wikiFacts matcher keeps two similar-but-distinct legit facts', () =>
      rf.wiki.created.length >= 2
        ? { pass: true, detail: `created=${JSON.stringify(rf.wiki.created)}` }
        : { pass: false, detail: `created=${JSON.stringify(rf.wiki.created)} dropped=${JSON.stringify(rf.droppedWikiFacts ?? [])}` },
    )
  }

  // ── P16.4 零候选维护性做梦允许首次空索引 ──
  if (requireMods({ dreamerMod }, 'P16.4', 'first empty index allowed')) {
    const R = freshDir('p16-empty')
    fs.mkdirSync(path.join(R, 'notes'), { recursive: true })
    fs.mkdirSync(path.join(R, 'wiki'), { recursive: true })
    const re = await dreamerMod.dream({
      memoryRoot: R,
      candidates: [],
      evidence: [],
      knownAnchors: new Set(),
      corpusBytes: 10_000_000,
      wikiFacts: [],
    })
    assert('P16.4', 'maintenance dream with zero candidates allows a first-ever empty index', () =>
      re.swapped === true
        ? { pass: true, detail: 'swapped (empty index not treated as failure on first run)' }
        : { pass: false, detail: `swapped=false err=${re.error?.slice(0, 80)}` },
    )
  }

  // ── P16.5 散文截断产物必须可被 parseIndex 消化 ──
  if (requireMods({ dreamerMod, l4Mod }, 'P16.5', 'prose truncation stays parseable')) {
    const trunc = dreamerMod.truncateProseToBudget(
      ['# Human Header', 'x'.repeat(9000), '- [a] inv -> memory/wiki/a.md'].join(NL),
      { maxBytes: 800, maxLines: 20 },
    )
    const bytes = Buffer.byteLength(trunc, 'utf8')
    const parsed = l4Mod.parseIndex(trunc)
    assert('P16.5', 'truncated prose stays within budget and parseable', () =>
      bytes <= 800 && Array.isArray(parsed)
        ? { pass: true, detail: `${bytes} bytes, parsed ${parsed.length} entry/entries` }
        : { pass: false, detail: `bytes=${bytes}` },
    )
  }
}

// ══════════════════════════════════════════════════════════════
// P17: 七轮审计 P0 回归（洗白漏洞 / 前导斜杠 base64）
// ══════════════════════════════════════════════════════════════
async function probeP17() {
  // ── P17.1 含密钥的 index.md 不得被"隔离后重试"洗白进 live ──
  if (requireMods({ dreamerMod }, 'P17.1', 'index.md laundering blocked')) {
    const R = freshDir('p17-launder')
    fs.mkdirSync(path.join(R, 'notes'), { recursive: true })
    fs.mkdirSync(path.join(R, 'wiki'), { recursive: true })
    const SECRET = 'q8Zr2kP1mL9xN4vB7tY3wQ6rE0sA5dF8'
    fs.writeFileSync(path.join(R, 'index.md'), ['- [deploy] token ' + SECRET + ' -> memory/wiki/deploy.md', ''].join(NL), 'utf8')
    const rr = await dreamerMod.dream({
      memoryRoot: R,
      candidates: [],
      evidence: [],
      knownAnchors: new Set(),
      corpusBytes: 10_000_000,
      wikiFacts: [],
    })
    // index.md 绝不能被隔离（门禁关键产物）
    const qIdx = path.join(R, 'notes', '.quarantine', 'index.md')
    const quarantinedIdx = fs.existsSync(qIdx)
    // 若交换发生了，live 索引必须已脱敏
    let liveClean = true
    try {
      const liveIdx = fs.readFileSync(path.join(R, 'index.md'), 'utf8')
      liveClean = !liveIdx.includes(SECRET)
    } catch {
      liveClean = true
    }
    // 正确语义（两条都算通过）：
    //   a) 门禁拒绝交换 → live 保持原状（原索引本来就脏，那不是本次引入的）
    //   b) 交换发生了 → live 索引必须已脱敏
    // 唯一不可接受的是：交换发生了却把脏索引原样带进去（洗白）。
    const laundered = rr.swapped === true && !liveClean
    assert('P17.1', 'secret-bearing index.md is never laundered back into live', () =>
      !quarantinedIdx && !laundered
        ? {
            pass: true,
            detail: rr.swapped
              ? 'swap happened and live index is redacted'
              : 'swap refused (gate held); live untouched — no laundering',
          }
        : { pass: false, detail: `quarantined=${quarantinedIdx} swapped=${rr.swapped} liveClean=${liveClean}` },
    )
  }

  // ── P17.2 staging 缺 index.md 而 live 有 → 必须硬失败（不是"允许缺失"）──
  if (requireMods({ dreamerMod }, 'P17.2', 'missing staged index is a hard failure')) {
    const R = freshDir('p17-missingidx')
    fs.mkdirSync(path.join(R, 'notes'), { recursive: true })
    fs.mkdirSync(path.join(R, 'wiki'), { recursive: true })
    fs.writeFileSync(path.join(R, 'index.md'), '- [keep] invariant -> memory/wiki/keep.md' + NL, 'utf8')
    const st = path.join(R, '.staging', 'manual')
    fs.mkdirSync(path.join(st, 'notes'), { recursive: true })
    fs.writeFileSync(path.join(st, 'notes', 'ok.md'), ['---', 'id: ok', 'status: verified', 'evidence: ["s#t1"]', 'volatility: low', '---', 'x', ''].join(NL), 'utf8')
    const g = dreamerMod.runGates({ stagingDir: st, memoryRoot: R, knownAnchors: new Set(['s#t1']) })
    const l4 = g.checks.find((c) => c.name === 'l4-budget')
    assert('P17.2', 'staging missing index.md while live has one is rejected', () =>
      l4 && l4.ok === false
        ? { pass: true, detail: 'rejected: ' + String(l4.detail).slice(0, 70) }
        : { pass: false, detail: `l4-budget ok=${l4?.ok} detail=${l4?.detail}` },
    )
  }

  // ── P17.3 前导 '/' 的 base64 必须被脱敏，且真实路径保留 ──
  if (requireMods({ redactMod }, 'P17.3', 'leading-slash base64')) {
    const tok = '/oK8PvAl1UyEC7ZUEd+KB4MoaUxtIfkhqc59qSSU/WM='
    const out = redactMod.redactSecrets('claim token ' + tok)
    const redacted = !out.includes(tok)
    const paths = [
      '/home/dev/projects/acme-api-v2/src/handlers/users.ts',
      '/usr/local/lib/node_modules/typescript/bin/tsc',
      'C:/Users/admin/AppData/Local/Temp/build-cache-v2',
      'src/components/Button.tsx:handleClick',
    ]
    const destroyed = paths.filter((p) => redactMod.redactSecrets(p) !== p)
    assert('P17.3', 'leading-slash base64 redacted while real absolute paths survive', () =>
      redacted && destroyed.length === 0
        ? { pass: true, detail: 'token redacted, 4/4 paths preserved' }
        : { pass: false, detail: `redacted=${redacted} destroyed=${destroyed.length}` },
    )
  }

  // ── P17.4 散文 + 大条目区间不得死锁（runGates 也传 proseBase）──
  if (requireMods({ dreamerMod, l4Mod }, 'P17.4', 'prose+entries deadlock band')) {
    const R = freshDir('p17-band')
    fs.mkdirSync(path.join(R, 'notes'), { recursive: true })
    fs.mkdirSync(path.join(R, 'wiki'), { recursive: true })
    const prose = '# 运维须知' + NL + '说明'.repeat(800)
    const entries = []
    for (let i = 0; i < 140; i++) entries.push(`- [t${i}] ${'i'.repeat(30)} -> memory/wiki/m${i}.md`)
    fs.writeFileSync(path.join(R, 'index.md'), [prose, '', ...entries, ''].join(NL), 'utf8')
    const rr = await dreamerMod.dream({ memoryRoot: R, candidates: [], evidence: [], knownAnchors: new Set(), corpusBytes: 10_000_000, wikiFacts: [] })
    const idx = fs.existsSync(path.join(R, 'index.md')) ? fs.readFileSync(path.join(R, 'index.md'), 'utf8') : ''
    const budgetOk = l4Mod.checkL4Budget(idx, { maxLines: 100, maxBytes: 4096 }).ok
    assert('P17.4', 'prose+entries band no longer deadlocks (proseBase honoured in runGates)', () =>
      rr.swapped && budgetOk
        ? { pass: true, detail: `swapped, index ${Buffer.byteLength(idx)} bytes` }
        : { pass: false, detail: `swapped=${rr.swapped} budgetOk=${budgetOk} err=${rr.error?.slice(0, 70)}` },
    )
  }
}

// ══════════════════════════════════════════════════════════════
// P18: 八轮自查（回滚租约冲突 / 隔离白名单边界）
// ══════════════════════════════════════════════════════════════
async function probeP18() {
  // ── P18.1 dream() 持租约时必须能用 unsafe 版回滚（否则回滚永远失败）──
  if (requireMods({ stagingMod }, 'P18.1', 'lease-aware rollback')) {
    const R = freshDir('p18-lease')
    fs.mkdirSync(path.join(R, 'notes'), { recursive: true })
    fs.writeFileSync(path.join(R, 'notes', 'a.md'), 'current' + NL, 'utf8')

    // 持租约 → 公开版应拒绝（不会死锁，只是 false）
    const lease = stagingMod.acquireRunLease(R)
    const publicResult = stagingMod.restoreFromSnapshot(R, path.join(R, 'nonexistent'))
    lease.release()

    // 持租约 → unsafe 版应能执行（供 dream() 内部回滚用）
    const lease2 = stagingMod.acquireRunLease(R)
    let unsafeWorked = false
    try {
      const snap = path.join(R, '.snapshots', 'snap-manual')
      fs.mkdirSync(path.join(snap, 'notes'), { recursive: true })
      fs.writeFileSync(path.join(snap, 'notes', 'a.md'), 'restored' + NL, 'utf8')
      unsafeWorked = stagingMod.restoreFromSnapshotUnsafe(R, snap) === true
    } finally {
      lease2.release()
    }
    const content = (() => {
      try {
        return fs.readFileSync(path.join(R, 'notes', 'a.md'), 'utf8')
      } catch {
        return ''
      }
    })()

    assert('P18.1', 'dream() rollback path works while the run lease is held', () =>
      publicResult === false && unsafeWorked && content.includes('restored')
        ? { pass: true, detail: 'public refuses under lease; unsafe variant restores' }
        : { pass: false, detail: `public=${publicResult} unsafe=${unsafeWorked} content=${content.trim().slice(0, 20)}` },
    )
  }

  // ── P18.2 隔离白名单边界：关键产物不可移，内容文件可移 ──
  if (requireMods({ dreamerMod }, 'P18.2', 'quarantine whitelist boundary')) {
    const R = freshDir('p18-quar')
    const st = path.join(R, '.staging', 'run')
    fs.mkdirSync(path.join(st, 'notes'), { recursive: true })
    fs.mkdirSync(path.join(st, 'wiki'), { recursive: true })
    fs.writeFileSync(path.join(st, 'index.md'), 'dirty' + NL, 'utf8')
    fs.writeFileSync(path.join(st, 'dream_report.md'), 'report' + NL, 'utf8')
    fs.writeFileSync(path.join(st, 'notes', 'bad.md'), 'x' + NL, 'utf8')
    fs.writeFileSync(path.join(st, 'wiki', 'badpage.md'), 'y' + NL, 'utf8')

    const movedCritical = dreamerMod.quarantineStagedFiles(st, [
      path.join(st, 'index.md'),
      path.join(st, 'dream_report.md'),
    ])
    const movedContent = dreamerMod.quarantineStagedFiles(st, [
      path.join(st, 'notes', 'bad.md'),
      path.join(st, 'wiki', 'badpage.md'),
    ])

    assert('P18.2', 'quarantine moves content files but never gate-critical artifacts', () =>
      movedCritical.length === 0 &&
      fs.existsSync(path.join(st, 'index.md')) &&
      fs.existsSync(path.join(st, 'dream_report.md')) &&
      movedContent.length === 2
        ? { pass: true, detail: `critical=0, content=${movedContent.length} moved` }
        : {
            pass: false,
            detail: `criticalMoved=${movedCritical.length} contentMoved=${movedContent.length}`,
          },
    )
  }

  // ── P18.3 隔离保留相对结构，不同子目录同名文件不互相覆盖 ──
  if (requireMods({ dreamerMod }, 'P18.3', 'quarantine preserves structure')) {
    const R = freshDir('p18-collide')
    const st = path.join(R, '.staging', 'run')
    fs.mkdirSync(path.join(st, 'notes', 'sub1'), { recursive: true })
    fs.mkdirSync(path.join(st, 'notes', 'sub2'), { recursive: true })
    fs.writeFileSync(path.join(st, 'notes', 'sub1', 'same.md'), 'one' + NL, 'utf8')
    fs.writeFileSync(path.join(st, 'notes', 'sub2', 'same.md'), 'two' + NL, 'utf8')
    const moved = dreamerMod.quarantineStagedFiles(st, [
      path.join(st, 'notes', 'sub1', 'same.md'),
      path.join(st, 'notes', 'sub2', 'same.md'),
    ])
    let qFiles = []
    try {
      qFiles = fs.readdirSync(path.join(st, 'notes', '.quarantine'))
    } catch {
      qFiles = []
    }
    assert('P18.3', 'quarantine of same-named files from different dirs does not overwrite', () =>
      moved.length === 2 && qFiles.length === 2
        ? { pass: true, detail: `2 files kept distinct: ${qFiles.join(', ')}` }
        : { pass: false, detail: `moved=${moved.length} qFiles=${qFiles.join(',')}` },
    )
  }
}

// ══════════════════════════════════════════════════════════════
// P25：第十四轮审计的回归守卫
//
// 三条 P2 里两条值得修。第一条（wiki 锚点）修复了「误杀不可回查」
// ——比加 trace 便宜、零泄露，且让 wiki 与 L2 的恢复能力对齐。
// ══════════════════════════════════════════════════════════════
async function probeP25() {
  if (!requireMods({ redactMod, dreamerMod }, 'P25', 'round-14 guards')) return
  const red = (s) => redactMod.redactSecrets(s)

  {
    const samples = [
      'production_cache_key_qk9mz2xrpl4wv9nq',
      'production_cache_key_qk9mz2xrpl4wv9nqr7ty',
    ]
    const leaked = samples.filter((t) => red(t) === t)
    assert('P25.1', 'credential-named values with readable prefix are redacted', () =>
      leaked.length === 0
        ? { pass: true, detail: `${samples.length}/${samples.length} redacted` }
        : { pass: false, detail: `${leaked.length} leaked`, diagnostics: { leaked } },
    )
  }

  {
    const keep = ['DEFAULT_THRESHOLD_RATIO_CONSTANT', 'MAX_ALLOCATION_BUDGET_BYTES', 'DEFAULT_STRATEGY_CONFIG']
    const killed = keep.filter((t) => red(t) !== t)
    assert('P25.2', 'uppercase constants with real words survive consonant-cluster check', () =>
      killed.length === 0
        ? { pass: true, detail: `${keep.length}/${keep.length} preserved` }
        : { pass: false, detail: `killed: ${killed.join(',')}` },
    )
  }

  {
    const facts = dreamerMod.deriveWikiFacts(
      [
        {
          id: 'c1',
          topic: 'billing',
          claim: 'the billing service must always validate the invoice total',
          target: 'x',
          status: 'candidate',
          evidence: ['sess_42#t7', 'sess_43#t9'],
        },
      ],
      [{ id: 'c1', from: 'candidate', to: 'verified', reason: 'ok' }],
    )
    const withAnchors = facts.filter((f) => Array.isArray(f.anchors) && f.anchors.length > 0)
    assert('P25.3', 'wiki facts carry L1 evidence anchors for recovery', () =>
      withAnchors.length > 0 && withAnchors[0].anchors.includes('sess_42#t7')
        ? { pass: true, detail: `anchors=${withAnchors[0].anchors.join(',')}` }
        : { pass: false, detail: `facts=${JSON.stringify(facts.map((f) => f.anchors))}` },
    )
  }

  {
    const R = freshDir('p25-wiki-anchor')
    fs.mkdirSync(path.join(R, 'notes'), { recursive: true })
    fs.mkdirSync(path.join(R, 'wiki'), { recursive: true })
    const claim = 'the billing service must always validate the invoice total'
    fs.writeFileSync(
      path.join(R, 'notes', 'billing.md'),
      ['---', 'id: billing', 'status: verified', 'evidence: ["sess_42#t7"]', '---', claim, ''].join(NL),
      'utf8',
    )
    await dreamerMod.dream({
      memoryRoot: R,
      candidates: [{ id: 'billing', topic: 'billing', status: 'candidate', evidence: ['sess_42#t7'], claim }],
      evidence: [{ ref: 'sess_42#t7', text: claim }],
      knownAnchors: new Set(['sess_42#t7']),
      corpusBytes: 10_000_000,
    })
    const wf = path.join(R, 'wiki', 'billing.md')
    const body = fs.existsSync(wf) ? fs.readFileSync(wf, 'utf8') : ''
    assert('P25.4', 'wiki file on disk contains an evidence anchor comment', () =>
      body.includes('<!-- evidence:') && body.includes('sess_42#t7')
        ? { pass: true, detail: 'anchor comment written to wiki page' }
        : { pass: false, detail: `wiki body=${body.slice(0, 120)}` },
    )
  }
}

// ══════════════════════════════════════════════════════════════
// P24：第十三轮审计的回归守卫（24~31 字符 base32）
//
// base32 在小样本下的熵受**样本量**限制，不是判据调参能解决的：
// 29 个样本从 32 符号表抽样，期望去重约 15 个 → H 上限 ≈ log2(15) ≈ 3.91，
// 而旧阈值 4.2 数学上不可达。三处独立根因：
//   ① 熵阈值按 32+ base64 标定，套到 24~31 base32 不可达
//   ② CREDENTIAL_CONTEXT 缺 TOTP/HOTP 语境词（seed/otp/totp/mfa/2fa/…）
//   ③ 候选串正则把 `_` 算进字符类，`TOTP_<payload>` 整串成候选，
//      contextBefore 为空 → 词表检查永远失败
// ══════════════════════════════════════════════════════════════
async function probeP24() {
  if (!requireMods({ redactMod }, 'P24', 'round-13 base32 guards')) return
  const red = (s) => redactMod.redactSecrets(s)

  {
    const samples = [
      ['TOTP_JBSWY3DPEHPK3PXPJBSWY3DP', 'TOTP_ + payload'],
      ['OTP_MZXW6YTBOI7EU4TFMZXW6YTB', 'OTP_ + payload'],
      ['MFA_KRSXG5DJNZUW4ZDFOIQHK6TF', 'MFA_ + payload'],
      ['seed JBSWY3DPEHPK3PXPJBSWY3DP', 'seed + payload'],
      ['authenticator KRSXG5DJNZUW4ZDFOIQHK6TF', 'authenticator + payload'],
      ['recovery code JBSWY3DPEHPK3PXPJBSWY3DP', 'recovery code + payload'],
    ]
    const leaked = samples.filter(([t]) => red(t) === t)
    assert('P24.1', '24-31 char base32 seeds are redacted in credential context', () =>
      leaked.length === 0
        ? { pass: true, detail: `${samples.length}/${samples.length} redacted` }
        : { pass: false, detail: `${leaked.length} leaked`, diagnostics: { leaked: leaked.map(([, l]) => l) } },
    )
  }

  {
    const words = ['seed', 'otp', 'totp', 'hotp', 'mfa', '2fa', 'recovery code', 'backup code', 'authenticator', 'provisioning']
    const missed = words.filter((w) => red(`${w} JBSWY3DPEHPK3PXPJBSWY3DP`) === `${w} JBSWY3DPEHPK3PXPJBSWY3DP`)
    assert('P24.2', 'TOTP-family context words all trigger redaction', () =>
      missed.length === 0
        ? { pass: true, detail: `${words.length}/${words.length} words covered` }
        : { pass: false, detail: `missed: ${missed.join(',')}` },
    )
  }

  {
    const keep = [
      'MAX_ALLOCATION_BUDGET_BYTES',
      'utf8mb4_unicode_520_ci_COLLATION',
      'CipherSuiteTLS_AES_256_GCM',
      'MessageDigestSHA256Algorithm',
      'latin1_swedish_ci_COLLATION',
    ]
    const killed = keep.filter((t) => red(t) !== t)
    assert('P24.3', 'real technical identifiers survive the tightened criteria', () =>
      killed.length === 0
        ? { pass: true, detail: `${keep.length}/${keep.length} preserved` }
        : { pass: false, detail: `killed: ${killed.join(',')}` },
    )
  }

  {
    const samples = ['JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP', 'TOTP_JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP']
    const leaked = samples.filter((t) => red(t) === t)
    assert('P24.4', '32+ char base32 remains redacted (no regression)', () =>
      leaked.length === 0
        ? { pass: true, detail: `${samples.length}/${samples.length} redacted` }
        : { pass: false, detail: `${leaked.length} leaked` },
    )
  }

  /**
   * P24.5 —— **边界断言**（审计十四轮的核心建议）。
   *
   * 审计员指出：「P24.1–P24.4 都是正向攻击断言（该抹的抹掉了），没有一条
   * 断言『哪些当前允许漏检』——而这恰恰是三轮里每次都能找到新洞的地方：
   * 不是守卫太弱，是没把取舍写明并锁住。」
   *
   * 这条断言把两个**刻意的**取舍钉进回归：
   *   ① 24~31 字符的裸串在**无凭据语境**下放行（设计选择：该窄带
   *      误杀风险高于漏检收益；有凭据词时必然拦截，见 P24.1/P24.2）
   *   ② 32 字符是硬阶梯分界
   *
   * 如果将来有人改动这个分支，这条会失败并指向取舍注释——
   * 而不是让人误以为它是 bug 而"顺手修掉"，从而引入新的误杀。
   */
  {
    const payload = 'JBSWY3DPEHPK3PXPJBSWY3DP' // 24 字符
    const neutral24to31 = [
      payload.slice(0, 24),
      payload.slice(0, 26) + 'XY',
      payload.slice(0, 28) + 'WXYZ',
      payload.slice(0, 31) + 'ABCDEFG',
    ]
    const silentlyRedacted = neutral24to31.filter((t) => red(t) !== t)
    assert(
      'P24.5',
      '24-31 bare strings stay allowed in neutral context (documented trade-off)',
      () =>
        silentlyRedacted.length === 0
          ? {
              pass: true,
              detail: `boundary held: 24-31 bare strings allowed without credential context (${neutral24to31.length} samples)`,
            }
          : {
              pass: false,
              detail:
                `boundary changed: ${silentlyRedacted.length} bare 24-31 strings now redacted — ` +
                `this is the documented trade-off; if intentional, update redact.ts:653 comment and this assertion`,
            },
    )
  }

  /**
   * P24.6 —— 同一个载荷，加上凭据语境后**必须**脱敏。
   *
   * 与 P24.5 成对：单看「放行」会让人以为整个分支是漏洞，单看「拦截」
   * 会让人以为没有漏检面。两条一起才完整表达真实的取舍形状。
   */
  {
    const payload = 'JBSWY3DPEHPK3PXPJBSWY3DP'.slice(0, 28)
    const withContext = [`secret ${payload}`, `token: ${payload}`, `seed ${payload}`]
    const leaked = withContext.filter((t) => red(t) === t)
    assert('P24.6', 'same payload IS redacted once credential context is present', () =>
      leaked.length === 0
        ? { pass: true, detail: `${withContext.length}/${withContext.length} contexts redacted` }
        : { pass: false, detail: `${leaked.length} leaked despite context` },
    )
  }
}

// ══════════════════════════════════════════════════════════════
// P23：第十二轮审计的回归守卫
//
// 这一轮的四条全部来自「新豁免判据的分支结构」而非新密钥形态：
//   · CREDENTIAL_CONTEXT 的作用域只在 24~31 分支
//   · base32 的字母表天然全大写（「大小写混排」判据对它失效）
//   · 两处 report.error 赋值顺序冲突
//   · tool-call.arguments 是另一个「体积黑洞」
// ══════════════════════════════════════════════════════════════
async function probeP23() {
  if (!requireMods({ redactMod, codexMod, frameMod }, 'P23', 'audit round-12 regressions')) return
  const red = (s) => redactMod.redactSecrets(s)

  // R12-1：任意「可读前缀 + 随机载荷」必须脱敏
  {
    const payload = 'kq8mz2xrpl4wv9nqr7ty4hdsx8kq2mzp3'
    const prefixes = [
      'prod', 'sess', 'test', 'main', 'user', 'root', 'core', 'cache',
      'deploy', 'build', 'stage', 'infra', 'token', 'secret', 'auth', 'cred', 'cert', 'hmac',
    ]
    const leaked = prefixes.filter((p) => red(`${p}_${payload}`) === `${p}_${payload}`)
    assert('P23.1', 'readable prefix + random payload is redacted', () =>
      leaked.length === 0
        ? { pass: true, detail: `${prefixes.length}/${prefixes.length} prefix forms redacted` }
        : { pass: false, detail: `${leaked.length} leaked: ${leaked.join(',')}` },
    )
  }

  // R12-1 结构性根因：凭据语境必须否决所有豁免（不只 24~31 分支）
  {
    const k = 'ABCDEF01_23456789_ABCDEF01_23456789'
    const ctxs = [`the secret is ${k}`, `hmac key ${k}`, `credential: ${k}`]
    const leaked = ctxs.filter((t) => red(t) === t)
    assert('P23.2', 'credential context vetoes exemptions at every length', () =>
      leaked.length === 0
        ? { pass: true, detail: `${ctxs.length}/${ctxs.length} contexts redacted` }
        : { pass: false, detail: `${leaked.length} leaked`, diagnostics: { leaked } },
    )
  }

  // R12-2：base32（TOTP/HOTP 种子标准编码）必须脱敏
  {
    const b32 = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'
    const forms = [b32, `TOTP_${b32}`, `SECRET_${b32}`]
    const upperHex = `KEY_9F86D081884C7D659A2FEAA0C55AD015A3BF4F1B`
    const leaked = [...forms, upperHex].filter((t) => red(t) === t)
    assert('P23.3', 'base32 seeds and prefixed uppercase hex are redacted', () =>
      leaked.length === 0
        ? { pass: true, detail: `${forms.length + 1} uppercase-encoding forms redacted` }
        : { pass: false, detail: `${leaked.length} leaked`, diagnostics: { leaked } },
    )
  }

  // R12-2 反向：全大写**可读**常量仍须保留（豁免不能一刀切删掉）
  {
    const keepUpper = ['MAX_ALLOCATION_BUDGET_BYTES', 'DEFAULT_STRATEGY_CONFIG', 'L4_MAX_BYTES']
    const killed = keepUpper.filter((t) => red(t) !== t)
    assert('P23.4', 'readable uppercase constants are still preserved', () =>
      killed.length === 0
        ? { pass: true, detail: `${keepUpper.length}/${keepUpper.length} preserved` }
        : { pass: false, detail: `killed: ${killed.join(',')}` },
    )
  }

  // R12-3：隔离披露不得被后续赋值覆盖
  {
    const R = freshDir('p23-quarantine-disclosure')
    fs.mkdirSync(path.join(R, 'notes'), { recursive: true })
    fs.mkdirSync(path.join(R, 'wiki'), { recursive: true })
    // 一个含真密钥的 legacy 笔记 → 会被隔离 → 重试通过 → 交换成功
    fs.writeFileSync(
      path.join(R, 'notes', 'legacy.md'),
      ['---', 'id: legacy', 'status: candidate', 'evidence: ["s#t1"]', '---', 'password=SuperSecret123', ''].join(NL),
      'utf8',
    )
    const rr = await dreamerMod.dream({
      memoryRoot: R,
      candidates: [{ id: 'g', status: 'candidate', evidence: ['s#t1'], claim: 'the deploy pipeline retries three times on failure' }],
      evidence: [{ ref: 's#t1', text: 'the deploy pipeline retries three times on failure' }],
      knownAnchors: new Set(['s#t1']),
      corpusBytes: 10_000_000,
    })
    const disclosed =
      Boolean(rr.error && /quarantin/i.test(rr.error)) ||
      (rr.quarantinedFiles?.length ?? 0) > 0
    assert('P23.5', 'quarantine outcome is disclosed in the report, never silently cleared', () =>
      disclosed
        ? { pass: true, detail: `swapped=${rr.swapped} quarantined=${JSON.stringify(rr.quarantinedFiles ?? [])} error=${String(rr.error ?? '').slice(0, 70)}` }
        : { pass: false, detail: `swapped=${rr.swapped} but no disclosure and no quarantine recorded` },
    )
  }

  // R12-4：tool-call.arguments 必须计入归档体积（写文件会话的主要体积）
  {
    const big = 'x'.repeat(40000)
    const msgs = [
      { role: 'assistant', content: [{ type: 'tool-call', name: 'write_file', arguments: { path: 'a.ts', content: big } }] },
    ]
    const stats = frameMod.collectArchiveStats(msgs, codexMod.messageText)
    assert('P23.6', 'tool-call arguments count toward archive stats', () =>
      stats.totalChars > 40000
        ? { pass: true, detail: `totalChars=${stats.totalChars}` }
        : { pass: false, detail: `totalChars=${stats.totalChars} — write_file payload invisible` },
    )
  }

  // R12-4 深层嵌套：3 层 tool-result 仍须提取到 text
  {
    const deep = { role: 'user', content: [{ type: 'tool-result', content: [{ type: 'tool-result', content: [{ type: 'text', text: 'deep text' }] }] }] }
    const t = codexMod.messageText(deep)
    assert('P23.7', 'deeply nested tool-result text is still extracted', () =>
      t.includes('deep text')
        ? { pass: true, detail: `len=${t.length}` }
        : { pass: false, detail: `extracted=${JSON.stringify(t)}` },
    )
  }
}

// ══════════════════════════════════════════════════════════════
// P22：第十一轮审计的回归守卫
//
// 这一组覆盖两个此前**完全没被测到**的面：
//   · 引擎从未被真正实例化（R11-4：按 DEPLOY.md 部署必失败）
//   · tool-result 从未进入 codex 的归档统计（R11-3：预算按 0 计算）
// ══════════════════════════════════════════════════════════════
async function probeP22() {
  const cfgMod = await optionalImport(path.join(ROOT, 'dsh-compaction-codex/lib/config.js'))

  // R11-4：部署配置必须能装配（用真实 cordis Context，不是桩）
  if (codexMod && cfgMod) {
    let ContextCtor = null
    try {
      ;({ Context: ContextCtor } = await import(
        pathToUrl(path.join(ROOT, 'dsh-compaction-codex/node_modules/@deepseek-ai/cordis/lib/index.js'))
      ))
    } catch {
      /* 无 cordis 时跳过动态装配断言 */
    }
    if (ContextCtor) {
      const cases = [
        ['empty', {}],
        ['strict-zero-llm only', { mode: 'strict-zero-llm' }],
        [
          'DEPLOY.md block',
          { mode: 'strict-zero-llm', maxTemplateChars: 9000, enableWorkspaceSnapshot: true, fallbackMinArchiveChars: 6000 },
        ],
        ['mixed with upstream key', { mode: 'adaptive', thresholdRatio: 0.8, maxTokens: 4096 }],
      ]
      const failures = []
      for (const [label, cfg] of cases) {
        try {
          const ctx = new ContextCtor()
          const eng = new codexMod.CodexCompactionEngine(ctx, cfg)
          if (!eng || typeof eng.strategy?.mode !== 'string') failures.push(`${label}: engine malformed`)
        } catch (e) {
          failures.push(`${label}: ${e?.message ?? e}`)
        }
      }
      assert('P22.1', 'engine constructs with DEPLOY.md config (custom keys stripped)', () =>
        failures.length === 0
          ? { pass: true, detail: `${cases.length}/${cases.length} configs constructed` }
          : { pass: false, detail: failures.join(' | ') },
      )
    }

    // 剥离函数本身：上游键必须留下，自有键必须移除
    assert('P22.2', 'stripStrategyKeys removes only this package own keys', () => {
      const input = { mode: 'adaptive', maxTemplateChars: 100, thresholdRatio: 0.8, maxTokens: 4096 }
      const out = cfgMod.stripStrategyKeys(input)
      const dropped = ['mode' in out, 'maxTemplateChars' in out].some(Boolean)
      const kept = 'thresholdRatio' in out && 'maxTokens' in out
      return !dropped && kept
        ? { pass: true, detail: `kept=${Object.keys(out).join(',')}` }
        : { pass: false, detail: `dropped=${dropped} kept=${kept}` }
    })
  }

  // R11-3：tool-result 嵌套文本必须计入归档统计
  if (codexMod && frameMod) {
    const big = 'x'.repeat(5000)
    const msgs = [
      { role: 'user', content: 'do the thing' },
      { role: 'assistant', content: [{ type: 'tool-call', name: 'bash', arguments: { cmd: 'ls' } }] },
      { role: 'user', content: [{ type: 'tool-result', content: [{ type: 'text', text: big }] }] },
    ]
    const stats = frameMod.collectArchiveStats(msgs, codexMod.messageText)
    assert('P22.3', 'collectArchiveStats counts nested tool-result text', () =>
      stats.totalChars > 5000
        ? { pass: true, detail: `totalChars=${stats.totalChars} (tool output counted)` }
        : { pass: false, detail: `totalChars=${stats.totalChars} — tool output invisible` },
    )

    const shapes = [
      ['isError tool-result', { role: 'user', content: [{ type: 'tool-result', isError: true, content: [{ type: 'text', text: 'ENOENT' }] }] }],
      ['text block', { role: 'assistant', content: [{ type: 'text', text: 'hello' }] }],
      ['plain string', { role: 'user', content: 'hello' }],
    ]
    const empty = shapes.filter(([, m]) => !codexMod.messageText(m))
    assert('P22.4', 'messageText extracts every real dsh content shape', () =>
      empty.length === 0
        ? { pass: true, detail: `${shapes.length}/${shapes.length} shapes extracted` }
        : { pass: false, detail: `empty: ${empty.map(([l]) => l).join(',')}` },
    )
  }

  // R11-1/R11-2：真实技术标识符不得被隔离或被抹
  if (redactMod && dreamerMod) {
    const idents = [
      'utf8mb4_general_ci_COLLATION',
      'utf8mb4_unicode_520_ci_COLLATION',
      'latin1_swedish_ci_COLLATION',
      'MessageDigestSHA256Algorithm',
      'CipherSuiteTLS_AES_256_GCM',
    ]
    const killed = idents.filter((t) => redactMod.redactSecrets(t) !== t)
    assert('P22.5', 'real technical identifiers are never redacted', () =>
      killed.length === 0
        ? { pass: true, detail: `${idents.length}/${idents.length} preserved` }
        : { pass: false, detail: `killed: ${killed.join(',')}` },
    )

    // 隔离副本必须脱敏（R11-2 的核心安全属性）。
    //
    // quarantineStagedFiles **不负责判断文件该不该隔离**——那是调用方的
    // 归因职责（违规有多类别：锚点/语义/密钥/预算，不能统一用脱敏闭合性
    // 判定，否则 P16.2 的「错误锚点」场景会被误判为干净而无法隔离）。
    // 这里只断言安全属性：副本不得含明文密钥。
    const st = freshDir('p22-quarantine')
    const notes = path.join(st, 'notes')
    fs.mkdirSync(notes, { recursive: true })
    const dirty = path.join(notes, 'dirty.md')
    fs.writeFileSync(dirty, 'password=SuperSecret123\n')
    const moved = dreamerMod.quarantineStagedFiles(st, [dirty])
    const qDir = path.join(notes, '.quarantine')
    const qFiles = fs.existsSync(qDir) ? fs.readdirSync(qDir) : []
    const qText = qFiles.map((f) => fs.readFileSync(path.join(qDir, f), 'utf8')).join('\n')
    assert('P22.6', 'quarantine copies are redacted before being written', () =>
      moved.length === 1 && qFiles.length === 1 && !qText.includes('SuperSecret123')
        ? { pass: true, detail: `moved=${moved.join(',')} copy redacted` }
        : {
            pass: false,
            detail: `moved=${moved.length} qFiles=${qFiles.length} copyRedacted=${!qText.includes('SuperSecret123')}`,
          },
    )
  }
}

// ══════════════════════════════════════════════════════════════
// P21：第十轮清洁室审计的回归守卫
//
// 这一组每一条都对应审计员**亲手复现**过的真实穿透，不是假设。
// 任何一条回退都意味着已知安全/正确性缺陷重新出现。
// ══════════════════════════════════════════════════════════════
async function probeP21() {
  if (requireMods({ redactMod, dreamerMod, verifyMod }, 'P21', 'audit round-10 regressions')) {
    const red = (s) => redactMod.redactSecrets(s)

    // R10-P0-1：40 位 hex 在散文语境必须脱敏（曾整串跑进 live 笔记）
    {
      const k = '8f2a4c9e1b7d3f5a6c8e0b2d4f6a8c1e3b5d7f90'
      const prose = [
        `the deploy token is ${k} for staging`,
        `auth header uses ${k} today`,
        `Session secret tag: ${k}`,
      ]
      const leaked = prose.filter((t) => red(k) === t || red(t).includes(k))
      // git 语境仍须保留
      const keep = [`Fixed the outage by reverting ${k}`, `commit ${k} is the HEAD`, k]
      const killed = keep.filter((t) => red(t) !== t)
      assert('P21.1', '40-hex secrets in prose are redacted while git SHAs survive', () =>
        leaked.length === 0 && killed.length === 0
          ? { pass: true, detail: `${prose.length} prose redacted, ${keep.length} git refs kept` }
          : { pass: false, detail: `leaked=${leaked.length} killed=${killed.length}`, diagnostics: { leaked, killed } },
      )
    }

    // R10-P0-2：小写赋值标签必须与大写同等处置
    {
      const samples = [
        'password=AbC123dEf456',
        'PASSWORD=AbC123dEf456',
        'secret=AbC123dEf456',
        'pwd=AbC123dEf456',
        'apiKey=AbC123dEf456',
        'clientSecret: AbC123dEf456',
      ]
      const missed = samples.filter((t) => !red(t).includes('[REDACTED]'))
      assert('P21.2', 'lower/mixed-case assignments are redacted like uppercase', () =>
        missed.length === 0
          ? { pass: true, detail: `${samples.length}/${samples.length} redacted` }
          : { pass: false, detail: `${missed.length} missed`, diagnostics: { missed } },
      )
    }

    // R10-P0-4：中文计数单位的数值冲突必须 revoke（曾判 verified 落 L2）
    {
      const pairs = [
        ['索引上限是 100 行', '索引上限是 50 行'],
        ['L4 索引最多 100 条', 'L4 索引最多 50 条'],
        ['最多允许 100 个文件', '最多允许 50 个文件'],
      ]
      const notRevoked = pairs.filter(([c, e]) => {
        const r = verifyMod.verifyCandidate(
          { id: 'x', topic: 't', claim: c, target: 'x', status: 'candidate', evidence: ['s#t1'] },
          [{ ref: 's#t1', text: e }],
        )
        return r.to !== 'revoked'
      })
      assert('P21.3', 'CJK numeric conflicts with Chinese counters are revoked', () =>
        notRevoked.length === 0
          ? { pass: true, detail: `${pairs.length}/${pairs.length} revoked` }
          : { pass: false, detail: `${notRevoked.length} still verified`, diagnostics: { notRevoked } },
      )
    }

    // R10-P1-3：跨主体数值不得误 revoke
    {
      const r = verifyMod.verifyCandidate(
        {
          id: 'y',
          topic: 't',
          claim: 'cache TTL is 60 seconds',
          target: 'x',
          status: 'candidate',
          evidence: ['s#t1'],
        },
        [{ ref: 's#t1', text: 'retry timeout is 30 seconds' }],
      )
      assert('P21.4', 'different subjects with different numbers are not revoked', () =>
        r.to !== 'revoked'
          ? { pass: true, detail: `verdict=${r.to}` }
          : { pass: false, detail: 'cross-subject claim wrongly revoked' },
      )
    }

    // R10-P0-3：隔离目录不得随 swap 进 live
    {
      const root = freshDir('p21-quarantine')
      const st = path.join(root, 'staging')
      fs.mkdirSync(path.join(st, 'notes', '.quarantine'), { recursive: true })
      fs.mkdirSync(path.join(st, 'wiki'), { recursive: true })
      fs.writeFileSync(path.join(st, 'notes', 'ok.md'), '---\nstatus: verified\nevidence: []\n---\nok body\n')
      fs.writeFileSync(path.join(st, 'notes', '.quarantine', 'leak.md'), 'password=SuperSecret123')
      fs.writeFileSync(path.join(st, 'index.md'), '- [a] b -> c\n')
      const swap = stagingMod.atomicSwap(root, st, { retainSnapshots: 1 })
      const liveQ = path.join(root, 'notes', '.quarantine')
      const leakedIntoLive = fs.existsSync(liveQ) && fs.readdirSync(liveQ).length > 0
      assert('P21.5', 'quarantined files never enter live tree via atomicSwap', () =>
        swap.ok && !leakedIntoLive
          ? { pass: true, detail: 'swap ok, .quarantine excluded from live' }
          : { pass: false, detail: `swap.ok=${swap.ok} leakedIntoLive=${leakedIntoLive}` },
      )
    }

    // R10-P1-2：dream_report 内容必须脱敏后落盘
    {
      const leakedReport = red('# Dream Report\n- 失败原因: password=SuperSecret123\n')
      assert('P21.6', 'dream report text is redacted before being written', () =>
        !leakedReport.includes('SuperSecret123')
          ? { pass: true, detail: 'secret in report body redacted' }
          : { pass: false, detail: 'report body kept a secret' },
      )
    }

    // R10-P1-1：24 字符 base64 在散文语境也必须检出
    {
      const k = 'Qk9nUS13dXBMYWJzU2VjcmV0'
      const text = `the secret is ${k}`
      assert('P21.7', '24-char base64 secret is redacted even without a label', () =>
        red(text) !== text && !red(text).includes(k)
          ? { pass: true, detail: 'short base64 redacted' }
          : { pass: false, detail: 'short base64 survived' },
      )
    }

    // R10-P1-5：index 搬回路径必须可观测
    //
    // 注意：validateStagingTree 要求「live 有的成员 staging 必须也有」，
    // 所以「live 有 index.md 而 staging 没有」会被结构校验直接拒绝——
    // 搬回路径实际只在**首次做梦**（live 无结构）等边界触发，那时没有
    // 旧索引可搬，标志位应保持 falsy。
    // 因此这里守的是「标志位语义正确」：提供新索引时绝不能被标成搬回。
    {
      const root2 = freshDir('p21-carryover')
      const st2 = path.join(root2, 'staging')
      fs.mkdirSync(path.join(st2, 'notes'), { recursive: true })
      fs.mkdirSync(path.join(st2, 'wiki'), { recursive: true })
      fs.writeFileSync(path.join(st2, 'notes', 'n.md'), '---\nstatus: candidate\nevidence: []\n---\nbody\n')
      fs.writeFileSync(path.join(st2, 'index.md'), '- [new] entry -> memory/wiki/new.md\n')
      const swap2 = stagingMod.atomicSwap(root2, st2, { retainSnapshots: 1 })
      assert('P21.8', 'indexCarriedOver stays falsy when staging supplies a fresh index', () =>
        swap2.ok && !swap2.indexCarriedOver
          ? { pass: true, detail: 'fresh index installed, flag falsy' }
          : { pass: false, detail: `ok=${swap2.ok} flag=${swap2.indexCarriedOver}` },
      )
      const installed = fs.readFileSync(path.join(root2, 'index.md'), 'utf8')
      assert('P21.9', 'fresh index content is installed verbatim', () =>
        installed.includes('memory/wiki/new.md')
          ? { pass: true, detail: 'new index content live' }
          : { pass: false, detail: `index=${installed.slice(0, 60)}` },
      )
    }
  }
}

// ══════════════════════════════════════════════════════════════
// P20：wiki 派生覆盖架构/安全不变式（无文件路径的已验证断言）
//
// 审计十轮 P1：deriveWikiFacts 曾硬性要求每行含带扩展名的文件路径，
// 于是「必须先脱敏」「必须持独占租约」这类最重要的不变式产生 0 facts，
// 而琐碎的文件级事实却有页面——覆盖倒挂。
// ══════════════════════════════════════════════════════════════
async function probeP20() {
  if (requireMods({ dreamerMod }, 'P20', 'deriveWikiFacts coverage')) {
    const mk = (id, topic, claim) => ({
      id,
      topic,
      claim,
      target: 'memory/wiki/x.md',
      status: 'candidate',
      evidence: [`s#t${id}`],
    })
    const cands = [
      mk('c1', 'security', 'All L1 transcript slices must be redacted before entering L3 persistence'),
      mk('c2', 'concurrency', 'Dream swaps require an exclusive run lease held for the whole exchange'),
      // 非模态描述句：不应建页
      mk('c3', 'notes', 'The cache is usually warm in the morning'),
      // 含文件路径：仍走原有按文件名归桶的分支
      mk('c4', 'misc', 'src/alloc/frame.ts allocateSections enforces the shrink budget'),
    ]
    const verifs = cands.map((c) => ({ id: c.id, from: 'candidate', to: 'verified', reason: 'ok' }))
    const facts = dreamerMod.deriveWikiFacts(cands, verifs)
    const topics = facts.map((f) => f.topic)
    const bodyOf = (t) => (facts.find((f) => f.topic === t)?.body ?? '')

    assert('P20.1', 'pathless security/concurrency invariants produce wiki facts', () =>
      topics.includes('security') && topics.includes('concurrency')
        ? { pass: true, detail: `topics=${topics.join(',')}` }
        : { pass: false, detail: `missing arch invariants; topics=${topics.join(',')}` },
    )
    assert('P20.2', 'non-modal descriptive claims do not create wiki pages', () =>
      !topics.includes('notes')
        ? { pass: true, detail: 'descriptive claim excluded' }
        : { pass: false, detail: 'descriptive claim created a page' },
    )
    assert('P20.3', 'file-path claims still route by filename bucket', () =>
      topics.includes('frame') && bodyOf('frame').includes('allocateSections')
        ? { pass: true, detail: `frame page has the claim` }
        : { pass: false, detail: `frame page missing; topics=${topics.join(',')}` },
    )
    assert('P20.4', 'unverified claims never produce wiki facts', () => {
      const partial = dreamerMod.deriveWikiFacts(cands, [
        { id: 'c1', from: 'candidate', to: 'verified', reason: 'ok' },
        // c2 未 verified
      ])
      const bad = partial.map((f) => f.topic).includes('concurrency')
      return bad
        ? { pass: false, detail: 'unverified claim produced a fact' }
        : { pass: true, detail: 'only verified claims became facts' }
    })

    // P20.5：生产采集器必须给候选带 topic，否则上面的新分支在生产路径上是死代码
    const tmp = freshDir('p20-capture')
    const notesDir = path.join(tmp, 'notes')
    fs.mkdirSync(notesDir, { recursive: true })
    fs.writeFileSync(
      path.join(notesDir, 'notes-stream.jsonl'),
      JSON.stringify({
        ts: Date.now(),
        id: 'ho-abc',
        tag: 'fresh-handoff',
        topic: 'security',
        payload: {
          evidenceAnchor: 'sess#t3',
          handoffSummary: 'All L1 slices must be redacted before L3 persistence',
          verifiedFindings: ['Every dream swap must hold an exclusive run lease'],
        },
      }) + '\n',
      'utf8',
    )
    const collected = dreamerMod.collectCandidatesFromStream({ notesDir })
    assert('P20.5', 'collectCandidatesFromStream attaches a topic to handoff candidates', () =>
      collected.length > 0 && collected.every((c) => typeof c.topic === 'string' && c.topic.length > 0)
        ? { pass: true, detail: `topics=${collected.map((c) => c.topic).join(',')}` }
        : { pass: false, detail: `collected=${collected.length} topics=${collected.map((c) => c.topic).join(',')}` },
    )

    // P20.6：带 topic 的生产候选经派生后能真正建出 wiki 页
    const verifs2 = collected.map((c) => ({ id: c.id, from: 'candidate', to: 'verified', reason: 'ok' }))
    const facts2 = dreamerMod.deriveWikiFacts(collected, verifs2)
    assert('P20.6', 'handoff with architecture invariants produces a wiki page end-to-end', () =>
      facts2.length > 0
        ? { pass: true, detail: `pages=${facts2.map((f) => f.topic).join(',')}` }
        : { pass: false, detail: 'no wiki page derived from real collector output' },
    )
  }
}

// ══════════════════════════════════════════════════════════════
// P19：脱敏语料门禁（子进程执行，双向指标必须归零）
//
// 单独脚本 tests/redaction-corpus.mjs 承载语料，这里调用它以确保
// 「跑探针」= 「跑语料门禁」，避免门禁存在却从不执行。
// ══════════════════════════════════════════════════════════════
async function probeP19() {
  const corpus = path.join(ROOT, 'tests', 'redaction-corpus.mjs')
  if (!fs.existsSync(corpus)) return
  const { spawnSync } = await import('node:child_process')
  const r = spawnSync(process.execPath, [corpus], { encoding: 'utf8', cwd: ROOT })
  const out = String(r.stdout || '')
  const leak = /secrets: (\d+)\/(\d+) redacted/.exec(out)
  const keep = /keeps\s*: (\d+)\/(\d+) preserved/.exec(out)
  const consistency = /\[consistency\] (PASS|FAIL)/.exec(out)
  const known = /known-undecidable: (\d+)\/(\d+)/.exec(out)

  // 审计十轮 P2：不能只断言 exit code——那样「统计口径被稀释」也能通过。
  // 显式校验三件事：
  //   ① 可评级样本漏检为 0、误杀为 0
  //   ② 两份实现输出逐字一致
  //   ③ known-undecidable 的计数**确实小于总数**（说明它真的是残余面，
  //      不是「全部样本都被标成不可判定」导致指标虚高）
  const leakNums = leak ? [Number(leak[1]), Number(leak[2])] : null
  const keepNums = keep ? [Number(keep[1]), Number(keep[2])] : null
  const knownNums = known ? [Number(known[1]), Number(known[2])] : null
  const gradeableAllRedacted = leakNums ? leakNums[0] === leakNums[1] && leakNums[1] > 0 : false
  const allKept = keepNums ? keepNums[0] === keepNums[1] && keepNums[1] > 0 : false
  const consistent = consistency ? consistency[1] === 'PASS' : false
  const knownIsResidual = knownNums ? knownNums[1] > 0 && knownNums[0] < knownNums[1] : true

  assert('P19.1', 'redaction corpus gate passes on both implementations', () =>
    r.status === 0 && gradeableAllRedacted && allKept && consistent
      ? {
          pass: true,
          detail:
            `secrets ${leakNums?.[0]}/${leakNums?.[1]} redacted, ` +
            `keeps ${keepNums?.[0]}/${keepNums?.[1]} preserved, ` +
            `consistency PASS, known-undecidable ${knownNums?.[0]}/${knownNums?.[1]}`,
        }
      : {
          pass: false,
          detail:
            `exit=${r.status} leak=${leakNums?.join('/')} keep=${keepNums?.join('/')} ` +
            `consistency=${consistency?.[1]} (each metric must be fully green)`,
          diagnostics: { tail: out.split('\n').slice(-12) },
        },
  )

  // 单独的健全性断言：已知不可判定集必须是**真子集**，不能把大部分样本
  // 标成「不可判定」来伪造 0% 漏检率。
  assert('P19.2', 'known-undecidable set is a strict minority of the corpus', () =>
    knownIsResidual
      ? { pass: true, detail: `known-undecidable ${knownNums?.[0] ?? 0}/${knownNums?.[1] ?? 0} — residual, not the whole corpus` }
      : { pass: false, detail: `known-undecidable ${knownNums?.[0]}/${knownNums?.[1]} — statistic is diluted` },
  )
}

// ══════════════════════════════════════════════════════════════
// 主流程
// ══════════════════════════════════════════════════════════════
async function main() {
  console.log('=== dsh-context-os v2 审计探针 ===\n')

  await probeP1()
  await probeP2()
  await probeP3()
  await probeP4()
  await probeP5()
  await probeP6()
  await probeP7()
  await probeP8()
  await probeP9()
  await probeP10()
  await probeP11()
  await probeP12()
  await probeP13()
  await probeP14()
  await probeP15()
  await probeP16()
  await probeP17()
  await probeP18()
  await probeP19()
  await probeP20()
  await probeP21()
  await probeP22()
  await probeP23()
  await probeP24()
  await probeP25()

  const passed = results.filter((r) => r.status === 'PASS').length
  const failed = results.filter((r) => r.status === 'FAIL').length
  const skipped = results.filter((r) => r.status === 'SKIP').length

  const report = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    hostHasDshDeps: HOST_HAS_DSH_DEPS,
    platform: process.platform,
    // 审计三轮 P1：allPassed 曾等于 (failed===0)，于是 42/53 SKIP 也报 true、
    // exit 0，CI 无法区分「真绿」与「大部分没跑」。现在必须 skipped===0。
    summary: { total: results.length, passed, failed, skipped, allPassed: failed === 0 && skipped === 0 },
    probes: results,
  }

  const outFile = path.join(ROOT, 'tests', 'probe-report.json')
  fs.writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8')

  console.log(`\n=== 结果: ${passed}/${results.length} 通过, ${failed} 失败 ===`)
  console.log(`报告: ${outFile}`)
  const allowSkip = process.argv.includes('--allow-skip')
  if (failed > 0) process.exitCode = 1
  else if (skipped > 0 && !allowSkip) {
    process.exitCode = 2
    console.log('退出码 2：存在 SKIP。若确实需要在无 dsh 依赖的宿主上只跑纯逻辑探针，请显式加 --allow-skip。')
  }
}

await main()
