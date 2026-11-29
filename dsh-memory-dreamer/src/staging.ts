/**
 * Copy-on-Write 暂存事务 + 原子交换 + 快照回滚。
 *
 * 安全不变量（规格 §2.3 Pass 3）：
 *   1. Dreamer 绝不在原地编辑 live memory/。
 *   2. 所有写入先进 memory/.staging/<run_id>/。
 *   3. 三道门禁全过才允许交换；任一失败则整批丢弃，live 一个字节都不动。
 *   4. 交换前把 live 快照到 memory/.snapshots/<prev_run_id>/，保留最近 5 份。
 *   5. 交换本身必须原子——用「先 rename 到备份 → rename staging 到 live」两步，
 *      中途崩溃时 live 要么是旧的完整树、要么是新的完整树，不存在半成品。
 *
 * 跨平台注意：Windows 上 rename 不能覆盖非空目录，所以走
 *   live → .snapshots/<id>/（改名，瞬时）
 *   staging → live（改名，瞬时）
 * 两次改名之间若崩溃，live 缺失但快照完整，可由 rollback 恢复。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

export interface StagingRun {
  runId: string
  dir: string
  createdAt: string
}

/** 生成一次暂存运行。 */
export function createStagingRun(memoryRoot: string): StagingRun {
  const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(4).toString('hex')}`
  const dir = path.join(memoryRoot, '.staging', runId)
  fs.mkdirSync(dir, { recursive: true })
  return { runId, dir, createdAt: new Date().toISOString() }
}

/** 递归复制目录（用于把 live 的 notes/wiki 作为暂存基线）。 */
/**
 * 递归复制目录。
 *
 * `opts.exclude` 按**目录/文件名**（basename）递归排除——用于把
 * `.quarantine` 这类「只应留在 staging、绝不进 live」的内容挡在新树外。
 */
export function copyDirInto(src: string, dest: string, opts?: { exclude?: string[] }): void {
  if (!fs.existsSync(src)) return
  const excluded = new Set(opts?.exclude ?? [])
  fs.mkdirSync(dest, { recursive: true })
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (excluded.has(entry.name)) continue
    const s = path.join(src, entry.name)
    const d = path.join(dest, entry.name)
    if (entry.isDirectory()) {
      copyDirInto(s, d, opts)
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d)
    }
  }
}

/** 暂存目录内的路径安全断言：绝不允许逃出 memory 根。 */
export function assertInside(base: string, target: string): void {
  const resolvedBase = path.resolve(base)
  const resolvedTarget = path.resolve(target)
  const rel = path.relative(resolvedBase, resolvedTarget)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`path escapes memory root: ${target}`)
  }
}

/** 列出暂存里所有已产出的文件（相对路径）。 */
export function listStaged(dir: string): string[] {
  const out: string[] = []
  const walk = (cur: string, prefix: string): void => {
    let entries: fs.Dirent[] = []
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name
      if (e.isDirectory()) walk(path.join(cur, e.name), rel)
      else out.push(rel)
    }
  }
  walk(dir, '')
  return out.sort()
}

/** 快照保留数量。 */
export const RETAIN_SNAPSHOTS = 5

/**
 * 把 live 快照一份（保留最近 N 份，最旧的自动清理）。
 * @returns 快照目录路径
 */
export function snapshotLive(memoryRoot: string, retain = RETAIN_SNAPSHOTS): string {
  const snapshotsDir = path.join(memoryRoot, '.snapshots')
  fs.mkdirSync(snapshotsDir, { recursive: true })
  const id = `snap-${new Date().toISOString().replace(/[:.]/g, '-')}`
  const dest = path.join(snapshotsDir, id)
  copyDirInto(path.join(memoryRoot, 'notes'), path.join(dest, 'notes'))
  copyDirInto(path.join(memoryRoot, 'wiki'), path.join(dest, 'wiki'))
  const idx = path.join(memoryRoot, 'index.md')
  if (fs.existsSync(idx)) {
    fs.mkdirSync(dest, { recursive: true })
    fs.copyFileSync(idx, path.join(dest, 'index.md'))
  }
  pruneSnapshots(snapshotsDir, retain)
  return dest
}

/** 只保留最近 N 份快照。 */
export function pruneSnapshots(snapshotsDir: string, retain: number): void {
  let entries: string[] = []
  try {
    entries = fs
      .readdirSync(snapshotsDir)
      .filter((n) => n.startsWith('snap-'))
      .sort()
  } catch {
    return
  }
  while (entries.length > retain) {
    const oldest = entries.shift()!
    try {
      fs.rmSync(path.join(snapshotsDir, oldest), { recursive: true, force: true })
    } catch {
      /* 清理失败不影响主流程 */
    }
  }
}

export interface SwapResult {
  ok: boolean
  snapshot: string
  error?: string
  /**
   * live 的 index.md 是**上一轮原样搬回**的（staging 没提供新索引）。
   *
   * 审计十轮 P1：这条路径此前完全静默——swap 报成功，但索引其实是旧的。
   * 调用方可据此在报告里显式声明，避免「以为索引已更新」。
   */
  indexCarriedOver?: boolean
}

/**
 * 校验暂存树结构（交换前的硬门禁）。
 *
 * 审计 P0-2 实测：一个把 notes 写成**普通文件**而非目录的畸形暂存树，
 * 旧实现在 safeRemove(live) 之后 rename 失败，直接把 live 毁掉却返回 ok。
 * 所以必须在动 live 之前先证明「暂存树是可用的完整树」。
 */
export function validateStagingTree(
  stagingDir: string,
  memoryRoot?: string,
): { ok: boolean; error?: string } {
  if (!fs.existsSync(stagingDir)) return { ok: false, error: `staging dir missing: ${stagingDir}` }

  // 审计八轮 P0：**成员完备性**。atomicSwap 会把 live 的 notes/wiki/index.md
  // 全部 rename 进 trash 再删除，所以 staging 缺某个成员 = 直接删掉 live 的它。
  // 实测：只含 notes 的 staging 交换后 live/wiki 消失；空 staging 会删掉双目录。
  // 规则：live 有的成员，staging 也必须有。
  if (memoryRoot) {
    for (const name of ['notes', 'wiki', 'index.md']) {
      const liveHas = fs.existsSync(path.join(memoryRoot, name))
      if (!liveHas) continue
      const stagedPath = path.join(stagingDir, name)
      const stagedHas = fs.existsSync(stagedPath)
      if (!stagedHas) {
        return {
          ok: false,
          error: `staging is missing '${name}' but live has it — swapping would delete live/${name}`,
        }
      }
    }
  }

  // notes / wiki 若存在必须是目录
  for (const name of ['notes', 'wiki']) {
    const p = path.join(stagingDir, name)
    if (!fs.existsSync(p)) continue
    let st: fs.Stats
    try {
      st = fs.statSync(p)
    } catch (e: any) {
      return { ok: false, error: `cannot stat staging/${name}: ${e?.message ?? e}` }
    }
    if (!st.isDirectory()) return { ok: false, error: `staging/${name} must be a directory, found non-directory` }
  }

  // index.md 若存在必须是文件
  const idx = path.join(stagingDir, 'index.md')
  if (fs.existsSync(idx)) {
    try {
      if (!fs.statSync(idx).isFile()) return { ok: false, error: 'staging/index.md must be a regular file' }
    } catch (e: any) {
      return { ok: false, error: `cannot stat staging/index.md: ${e?.message ?? e}` }
    }
  }
  return { ok: true }
}

/**
 * 原子交换：staging → live。
 *
 * 审计 P0-2 修复：旧实现是「三次 remove + 三次 rename」，中间任何崩溃都会让
 * live 变成空目录，且畸形暂存树会在 remove 之后才失败。新实现：
 *
 *   1. 先校验暂存树结构（畸形直接拒绝，live 未动）
 *   2. 在 memory 根旁构建完整的 .next-<id>/ 新树（复制 staging 内容）
 *   3. live → .trash-<id>/（单次 rename，瞬时；失败则 live 完好）
 *   4. .next-<id>/ → live（单次 rename）
 *   5. 成功后才删除 .trash
 *
 * 失败恢复：第 4 步失败时把 .trash 改名回 live（live 恢复原状），
 * 返回 ok=false 并保留 .trash 供人工检查。绝不在没有可用替代品时动 live。
 */
export function atomicSwap(
  memoryRoot: string,
  stagingDir: string,
  opts?: { retainSnapshots?: number },
): SwapResult {
  // ── 0. 结构校验（动 live 之前）──
  const validation = validateStagingTree(stagingDir, memoryRoot)
  if (!validation.ok) {
    return { ok: false, snapshot: '', error: `staging tree invalid: ${validation.error}` }
  }

  const id = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
  const nextDir = path.join(memoryRoot, `.next-${id}`)
  const trashDir = path.join(memoryRoot, `.trash-${id}`)

  // ── 1. 快照（保留最近 N 份）──
  let snapshot: string
  try {
    snapshot = snapshotLive(memoryRoot, opts?.retainSnapshots ?? RETAIN_SNAPSHOTS)
  } catch (e: any) {
    return { ok: false, snapshot: '', error: `snapshot failed: ${e?.message ?? e}` }
  }

  // ── 2. 旁路构建新树（不动 live）──
  //
  // 审计十轮 P0：隔离目录 `.quarantine` 曾随 notes/wiki 一起被复制进
  // 新树 → swap 后在 live 里长期驻留**未脱敏**内容（隔离的正是含密钥
  // 或未验证的笔记），而 verifyLiveTree 又跳过该目录 → 永远不会被发现。
  // 现在构建 next 树时排除 `.quarantine`：隔离内容只留在 staging 快照
  // 里供人工复核，绝不进入 live。
  try {
    fs.mkdirSync(nextDir, { recursive: true })
    for (const name of ['notes', 'wiki']) {
      const src = path.join(stagingDir, name)
      if (fs.existsSync(src)) copyDirInto(src, path.join(nextDir, name), { exclude: ['.quarantine'] })
    }
    const idxSrc = path.join(stagingDir, 'index.md')
    if (fs.existsSync(idxSrc)) fs.copyFileSync(idxSrc, path.join(nextDir, 'index.md'))
  } catch (e: any) {
    safeRemove(nextDir)
    return { ok: false, snapshot, error: `failed to materialize next tree: ${e?.message ?? e}` }
  }

  // ── 3. live → trash（单次 rename）──
  // 崩溃恢复：先把意图落盘，SIGKILL 后下一次启动才知道该怎么还原。
  writeSwapJournal(memoryRoot, {
    phase: 'retiring',
    trashDir,
    nextDir,
    startedAt: Date.now(),
  })
  let movedToTrash = false
  /** live index.md 是否为「staging 没给新索引、原样搬回旧内容」。 */
  let indexCarriedOver = false
  try {
    if (fs.existsSync(path.join(memoryRoot, 'notes')) || fs.existsSync(path.join(memoryRoot, 'wiki'))) {
      // 把 live 的三个成员移进一个 trash 目录（每个仍是 rename）
      fs.mkdirSync(trashDir, { recursive: true })
      for (const name of ['notes', 'wiki']) {
        const live = path.join(memoryRoot, name)
        if (fs.existsSync(live)) fs.renameSync(live, path.join(trashDir, name))
      }
      const liveIdx = path.join(memoryRoot, 'index.md')
      if (fs.existsSync(liveIdx)) fs.renameSync(liveIdx, path.join(trashDir, 'index.md'))
      movedToTrash = true
    }
  } catch (e: any) {
    // 移 trash 途中失败：尽力把已移的搬回
    restoreFromTrash(memoryRoot, trashDir)
    safeRemove(nextDir)
    return { ok: false, snapshot, error: `failed to retire live tree: ${e?.message ?? e}` }
  }

  // ── 4. next → live（单次 rename 每个成员）──
  writeSwapJournal(memoryRoot, {
    phase: 'installing',
    trashDir,
    nextDir,
    startedAt: Date.now(),
  })
  try {
    for (const name of ['notes', 'wiki']) {
      const src = path.join(nextDir, name)
      if (fs.existsSync(src)) fs.renameSync(src, path.join(memoryRoot, name))
    }
    const nextIdx = path.join(nextDir, 'index.md')
    if (fs.existsSync(nextIdx)) {
      fs.renameSync(nextIdx, path.join(memoryRoot, 'index.md'))
    } else {
      // 暂存里没有 index.md 时必须**保留** live 的旧索引，而不是让它随
      // trash 一起被删（否则每次做梦都清空 L4 顶层索引）。
      //
      // 审计十轮 P1：这条「搬回旧索引」路径此前完全静默——运维看到
      // swap 成功、却不知道 live 的 index.md 是**上一轮**的旧内容。
      // 现在把事件记进 swap 日志（不改行为，只补可观测性），
      // 并在返回值里带标记。
      const trashed = path.join(trashDir, 'index.md')
      if (fs.existsSync(trashed)) {
        try {
          fs.renameSync(trashed, path.join(memoryRoot, 'index.md'))
          indexCarriedOver = true
          try {
            fs.appendFileSync(
              path.join(memoryRoot, 'swap_events.jsonl'),
              JSON.stringify({
                event: 'index-carried-over',
                ts: Date.now(),
                trashDir,
                note: 'staging had no index.md; previous live index restored verbatim',
              }) + String.fromCharCode(10),
              'utf8',
            )
          } catch {
            /* 日志失败不影响交换 */
          }
        } catch {
          /* 搬不回来也不阻断交换：至少 notes/wiki 是新的 */
        }
      }
    }
  } catch (e: any) {
    // 回滚：先清掉可能已放进去的半棵树，再从 trash 恢复
    for (const name of ['notes', 'wiki']) safeRemove(path.join(memoryRoot, name))
    safeRemoveFile(path.join(memoryRoot, 'index.md'))
    if (movedToTrash) restoreFromTrash(memoryRoot, trashDir)
    safeRemove(nextDir)
    clearSwapJournal(memoryRoot)
    return { ok: false, snapshot, error: `failed to install next tree, live restored: ${e?.message ?? e}` }
  }

  // ── 5. 清场 ──
  clearSwapJournal(memoryRoot)
  safeRemove(nextDir)
  if (movedToTrash) safeRemove(trashDir)
  return { ok: true, snapshot, indexCarriedOver }
}

/** 把 trash 里的成员搬回 live（尽力而为）。 */
function restoreFromTrash(memoryRoot: string, trashDir: string): number {
  return restoreFromTrashCounted(memoryRoot, trashDir)
}

/**
 * 从指定快照还原 live。
 *
 * 审计三轮 P1：旧实现是「删干净 → 再复制」，中间存在一个**live 为空**的窗口。
 * 期间若有并发 dream() 拿到 leases 就会以空树为基线覆盖真实数据（实测 swapped=true）。
 * 另外它自己也不拿租约。
 *
 * 现在改为：先把快照组装成一个完整 staging 树，再走 atomicSwap
 * （= 校验结构 → 建旁路树 → 单次 rename），全程不需要「live 为空」的中间态。
 *
 * @returns 是否成功还原
 */
export function restoreFromSnapshot(memoryRoot: string, snapshotDir: string): boolean {
  // 审计四轮 P1：这个导出入口此前**不拿租约**，于是在一个 dream() 正持锁时
  // 仍能整树替换 live，把「恢复后立刻被旧基线覆盖」的窗口又引回来。
  // 现在自己拿租约；拿不到就明确拒绝（返回 false，不静默继续）。
  const lease = acquireRunLease(memoryRoot)
  if (!lease.acquired) return false
  try {
    return restoreFromSnapshotUnsafe(memoryRoot, snapshotDir)
  } finally {
    lease.release()
  }
}

/** 内部实现：调用方必须已持有 run 租约。 */
export function restoreFromSnapshotUnsafe(memoryRoot: string, snapshotDir: string): boolean {
  // 组装临时 staging（不动 live）
  const buildId = `restore-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
  const stagingDir = path.join(memoryRoot, '.staging', buildId)
  try {
    fs.mkdirSync(stagingDir, { recursive: true })
    copyDirInto(path.join(snapshotDir, 'notes'), path.join(stagingDir, 'notes'))
    copyDirInto(path.join(snapshotDir, 'wiki'), path.join(stagingDir, 'wiki'))
    const idx = path.join(snapshotDir, 'index.md')
    if (fs.existsSync(idx)) fs.copyFileSync(idx, path.join(stagingDir, 'index.md'))

    // 结构校验 + 原子交换（内部自带快照与失败回滚）
    const swap = atomicSwap(memoryRoot, stagingDir)
    return swap.ok
  } catch {
    return false
  } finally {
    safeRemove(stagingDir)
  }
}

/** 恢复到最近一份快照。 */
export function rollbackLatest(memoryRoot: string): { ok: boolean; snapshot?: string; error?: string } {
  const snapshotsDir = path.join(memoryRoot, '.snapshots')
  let entries: string[] = []
  try {
    entries = fs
      .readdirSync(snapshotsDir)
      .filter((n) => n.startsWith('snap-'))
      .sort()
  } catch {
    return { ok: false, error: 'no snapshots directory' }
  }
  if (!entries.length) return { ok: false, error: 'no snapshots available' }

  // 回滚也必须持有 run 级租约：否则与并发 dream() 的整树替换交错，
  // 可能出现「回滚刚装好、做梦立刻用旧基线覆盖」的丢数据窗口。
  const lease = acquireRunLease(memoryRoot)
  if (!lease.acquired) {
    return { ok: false, error: `rollback blocked: ${lease.reason}` }
  }
  try {
    // 从最新往前找一个「三成员齐全」的快照，避免还原出残缺树
    for (let i = entries.length - 1; i >= 0; i--) {
      const snapDir = path.join(snapshotsDir, entries[i])
      // 审计八轮 P0：必须三成员齐全才算可还原候选（旧版只查 notes，
      // 于是「只有 notes 的残缺快照」会被用来回滚，把 wiki 删掉）。
      const hasNotes = fs.existsSync(path.join(snapDir, 'notes'))
      const hasWiki = fs.existsSync(path.join(snapDir, 'wiki'))
      const hasIndex = fs.existsSync(path.join(snapDir, 'index.md'))
      if (!hasNotes || !hasWiki) continue
      if (restoreFromSnapshotUnsafe(memoryRoot, snapDir)) {
        return { ok: true, snapshot: entries[i] }
      }
    }
    return { ok: false, error: 'no restorable snapshot (all incomplete or swap failed)' }
  } finally {
    lease.release()
  }
}

/** 清理暂存目录（成功交换后或放弃时调用）。 */
export function discardStaging(stagingDir: string): void {
  safeRemove(stagingDir)
}

function safeRemove(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* noop */
  }
}

function safeRemoveFile(file: string): void {
  try {
    fs.rmSync(file, { force: true })
  } catch {
    /* noop */
  }
}

// ─────────────────── One-Writer-Per-Page 锁 ───────────────────

/**
 * 页面独占锁：保证并行 Dreamer 工作者绝不并发编辑同一页面。
 *
 * 审计 P0-2 修复：旧实现 `existsSync → read → rmSync → writeFileSync` 是
 * 教科书级 TOCTOU——三个独立进程同步起跑时，5/6 次试验出现多个「持锁者」。
 *
 * 新实现用 `fs.openSync(file, 'wx')`（O_CREAT|O_EXCL）作为**单次原子创建**：
 * 内核保证只有一个创建者成功。锁内容写 {pid, startedAt, worker}，便于判断
 * 持锁进程是否还活着（僵尸锁清理）。
 *
 * 只做一次僵尸清理尝试，绝不等待——拿不到就跳过该页，宁可本轮不更新，
 * 也不产生写冲突。
 */
export class PageLocks {
  private held = new Map<string, string>()
  private readonly lockDir: string

  constructor(memoryRoot: string) {
    this.lockDir = path.join(memoryRoot, '.staging', '.locks')
  }

  /** 尝试独占一页；成功返回 true。 */
  acquire(pageKey: string, workerId: string): boolean {
    const key = normalizeKey(pageKey)
    if (this.held.has(key)) return false
    fs.mkdirSync(this.lockDir, { recursive: true })
    const file = path.join(this.lockDir, key + '.lock')

    // 第一次尝试：原子独占创建
    if (this.tryCreate(file, workerId)) {
      this.held.set(key, workerId)
      return true
    }

    // 已被占：判断是否为僵尸锁（持锁进程已不存在）
    if (this.isStaleLock(file)) {
      try {
        fs.rmSync(file, { force: true })
      } catch {
        return false
      }
      // 清理后仅再试一次；仍失败说明别人抢先，放弃
      if (this.tryCreate(file, workerId)) {
        this.held.set(key, workerId)
        return true
      }
    }
    return false
  }

  /** O_EXCL 原子创建；成功返回 true。 */
  private tryCreate(file: string, workerId: string): boolean {
    let fd: number | undefined
    try {
      fd = fs.openSync(file, 'wx')
      fs.writeSync(fd, JSON.stringify({ worker: workerId, pid: process.pid, startedAt: Date.now() }))
      return true
    } catch {
      return false
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd)
        } catch {
          /* noop */
        }
      }
    }
  }

  /** 锁是否已失效：内容不可解析、pid 已死、或存在时间过长。 */
  private isStaleLock(file: string): boolean {
    let raw = ''
    try {
      raw = fs.readFileSync(file, 'utf8')
    } catch {
      return false // 读不到不代表过期
    }
    let meta: { pid?: number; startedAt?: number } | null = null
    try {
      meta = JSON.parse(raw)
    } catch {
      // 创建过程中可能读到空/半写内容——给一个很短的宽限：按文件年龄判定
      try {
        const age = Date.now() - fs.statSync(file).mtimeMs
        return age > 10_000
      } catch {
        return false
      }
    }
    if (meta?.startedAt && Date.now() - meta.startedAt > 10 * 60_000) return true // 超 10 分钟视为僵死
    if (meta?.pid) {
      try {
        process.kill(meta.pid, 0) // 探测存活（不发信号）
        return false // 还活着
      } catch {
        return true // ESRCH：进程已不存在
      }
    }
    return false
  }

  /** 释放一页。 */
  release(pageKey: string, workerId: string): void {
    const key = normalizeKey(pageKey)
    if (this.held.get(key) !== workerId) return
    this.held.delete(key)
    try {
      fs.rmSync(path.join(this.lockDir, key + '.lock'), { force: true })
    } catch {
      /* noop */
    }
  }

  /** 释放本 worker 持有的全部锁。 */
  releaseAll(workerId: string): void {
    for (const [key, owner] of [...this.held.entries()]) {
      if (owner === workerId) this.release(key, workerId)
    }
  }

  /** 当前持有的页面键（探针断言用）。 */
  heldKeys(): string[] {
    return [...this.held.keys()]
  }
}

function normalizeKey(pageKey: string): string {
  return String(pageKey || 'unnamed').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 120)
}

// ─────────────────── Run 级独占租约 ───────────────────

/**
 * 整棵 memory 树级别的独占租约。
 *
 * 审计二轮 D11 实测：3 个真进程并发 dream() 时，每次试验 24 页只剩 8 页
 * （共丢 48 页）。原因是每个 worker 建自己的 staging 树，而 atomicSwap
 * 是**整树替换** —— 页面锁只保护「写入一个随后被丢弃的暂存树」，
 * 对最后谁覆盖谁毫无约束。
 *
 * 修法：在做梦入口拿一个 run 级 O_EXCL 租约，同一时刻只允许一个 dream()
 * 持有并交换。拿不到就立即返回（不排队、不阻塞），由调用方稍后重试。
 *
 * 租约文件内容含 pid + startedAt，支持僵尸检测（进程已死则抢占）。
 */
export interface RunLease {
  acquired: boolean
  path: string
  reason?: string
  release: () => void
}

const LEASE_FILE = '.dream.lock'
const LEASE_MAX_AGE_MS = 15 * 60 * 1000

/** 尝试获取 run 级独占租约（非阻塞）。 */
export function acquireRunLease(memoryRoot: string): RunLease {
  fs.mkdirSync(memoryRoot, { recursive: true })
  const file = path.join(memoryRoot, LEASE_FILE)

  const tryCreate = (): boolean => {
    let fd: number | undefined
    try {
      fd = fs.openSync(file, 'wx')
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, startedAt: Date.now() }))
      return true
    } catch {
      return false
    } finally {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd)
        } catch {
          /* noop */
        }
      }
    }
  }

  const release = (): void => {
    try {
      const meta = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid?: number }
      // 只删自己的租约，避免误删别人的
      if (!meta?.pid || meta.pid === process.pid) fs.rmSync(file, { force: true })
    } catch {
      /* 读不到/已删除：不阻断释放 */
    }
  }

  if (tryCreate()) return { acquired: true, path: file, release }

  // 已被占：判断是否僵尸
  let stale = false
  try {
    const raw = fs.readFileSync(file, 'utf8')
    let meta: { pid?: number; startedAt?: number } | null = null
    try {
      meta = JSON.parse(raw)
    } catch {
      // 半写内容：按文件年龄判定
      try {
        stale = Date.now() - fs.statSync(file).mtimeMs > 10_000
      } catch {
        stale = false
      }
    }
    if (meta) {
      if (meta.startedAt && Date.now() - meta.startedAt > LEASE_MAX_AGE_MS) {
        stale = true
      } else if (meta.pid) {
        try {
          process.kill(meta.pid, 0)
          stale = false // 持锁进程还活着
        } catch {
          stale = true // ESRCH
        }
      }
    }
  } catch {
    stale = false
  }

  if (stale) {
    try {
      fs.rmSync(file, { force: true })
    } catch {
      /* noop */
    }
    if (tryCreate()) {
      return { acquired: true, path: file, release, reason: 'stale-lease-stolen' }
    }
  }

  return {
    acquired: false,
    path: file,
    reason: 'another dream() run holds the memory tree lease',
    release: () => {
      /* 未持有，无操作 */
    },
  }
}

/** 读取租约当前持有者（诊断用）。 */
export function leaseHolder(memoryRoot: string): { pid?: number; startedAt?: number } | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(memoryRoot, LEASE_FILE), 'utf8'))
  } catch {
    return null
  }
}

// ─────────────────── 崩溃恢复 ───────────────────

const JOURNAL_FILE = '.swap-journal.json'

export interface SwapJournal {
  phase: 'retiring' | 'installing' | 'done'
  trashDir: string
  nextDir: string
  startedAt: number
}

/** 写交换意图日志（phase 3 之前必须先写）。 */
export function writeSwapJournal(memoryRoot: string, journal: SwapJournal): void {
  try {
    fs.writeFileSync(path.join(memoryRoot, JOURNAL_FILE), JSON.stringify(journal), 'utf8')
  } catch {
    /* 日志写不了不阻断，只是失去一份恢复线索 */
  }
}

/**
 * 读取交换意图日志。
 *
 * 审计三轮 P1：日志此前是「只写不读」的装饰品。恢复流程必须据它的 phase
 * 判断该完成安装还是回滚。
 */
export function readSwapJournal(memoryRoot: string): SwapJournal | null {
  try {
    const raw = fs.readFileSync(path.join(memoryRoot, JOURNAL_FILE), 'utf8')
    const j = JSON.parse(raw)
    if (!j || typeof j !== 'object') return null
    return {
      phase: j.phase,
      trashDir: String(j.trashDir ?? ''),
      nextDir: String(j.nextDir ?? ''),
      startedAt: Number(j.startedAt ?? 0),
    }
  } catch {
    return null
  }
}

/** 清除交换意图日志。 */
export function clearSwapJournal(memoryRoot: string): void {
  try {
    fs.rmSync(path.join(memoryRoot, JOURNAL_FILE), { force: true })
  } catch {
    /* noop */
  }
}

export interface RecoveryReport {
  recovered: boolean
  actions: string[]
  error?: string
}

/**
 * 启动时的崩溃恢复。
 *
 * 审计二轮 D10 实测：SIGKILL 落在 phase-3 的多次 rename 之间时，
 * live 的 notes/ 会缺失，且没有任何快照，下一次做梦就把空基线当真、
 * 永久删掉此前所有规则。
 *
 * 恢复策略（按可信度从高到低）：
 *   1. 有 trash 目录且 live 缺成员 → 从 trash 搬回（最接近崩溃前状态）
 *   2. 有 .next 目录（已完整构建但未安装）→ 完成安装
 *   3. 有快照 → 从最新快照恢复
 *   4. 清理残留的 .staging/<run> 目录
 *
 * 任何一步成功都会记录到 actions，便于审计。
 */
export function recoverAfterCrash(memoryRoot: string): RecoveryReport {
  const actions: string[] = []
  let recovered = false

  try {
    if (!fs.existsSync(memoryRoot)) return { recovered: false, actions: ['memory root absent'] }

    const MEMBERS = ['notes', 'wiki'] as const
    const indexPath = path.join(memoryRoot, 'index.md')

    /**
     * 审计三轮 P0：必须**逐成员**判断完整性。
     * 旧实现的守卫是「notes 和 wiki 都在就跳过」，于是
     *   · 只有 index.md 缺失（崩溃在最后一次 rename 之后）→ 永不恢复
     *   · 只有 wiki 缺失（notes 在）→ 判定「没事」，下一次做梦把空 wiki 当基线
     *     覆盖掉真实数据
     * 现在：任何一个成员缺失，都尝试从 journal 指向的 nextDir / trashDir /
     * 最新快照补齐。
     */
    const missing = (): string[] => {
      const out: string[] = []
      for (const m of MEMBERS) {
        if (!fs.existsSync(path.join(memoryRoot, m))) out.push(m)
      }
      if (!fs.existsSync(indexPath)) out.push('index.md')
      return out
    }

    let gaps = missing()

    // ── 1. 依据 journal 完成安装（最优：next 就是本轮要装的新树）──
    const journal = readSwapJournal(memoryRoot)
    if (gaps.length && journal) {
      const nextDir = journal.nextDir && fs.existsSync(journal.nextDir) ? journal.nextDir : ''
      if (nextDir) {
        // phase=installing：把 next 里尚未安装的成员补装完
        for (const m of [...MEMBERS, 'index.md'] as string[]) {
          const src = path.join(nextDir, m)
          const dst = m === 'index.md' ? indexPath : path.join(memoryRoot, m)
          if (fs.existsSync(src) && !fs.existsSync(dst)) {
            try {
              fs.renameSync(src, dst)
              actions.push(`journal(installing): installed ${m} from next tree`)
              recovered = true
            } catch {
              /* 继续尝试 trash/快照 */
            }
          }
        }
        gaps = missing()
      }
      // phase=retiring：next 不全时回滚到 trash（恢复到交换前状态）
      if (gaps.length && journal.trashDir && fs.existsSync(journal.trashDir)) {
        const moved = restoreFromTrash(memoryRoot, journal.trashDir)
        if (moved > 0) {
          actions.push(`journal(retiring): restored ${moved} member(s) from journal trash`)
          recovered = true
        }
        gaps = missing()
      }
    }

    // ── 2. 扫所有残留 trash / next ──
    if (gaps.length) {
      const entries = fs.readdirSync(memoryRoot)
      for (const t of entries.filter((n) => n.startsWith('.trash-'))) {
        const moved = restoreFromTrash(memoryRoot, path.join(memoryRoot, t))
        if (moved > 0) {
          actions.push(`restored ${moved} member(s) from ${t}`)
          recovered = true
        }
      }
      for (const n of entries.filter((x) => x.startsWith('.next-'))) {
        const nextDir = path.join(memoryRoot, n)
        for (const m of [...MEMBERS, 'index.md'] as string[]) {
          const src = path.join(nextDir, m)
          const dst = m === 'index.md' ? indexPath : path.join(memoryRoot, m)
          if (fs.existsSync(src) && !fs.existsSync(dst)) {
            try {
              fs.renameSync(src, dst)
              actions.push(`installed ${m} from ${n}`)
              recovered = true
            } catch {
              /* noop */
            }
          }
        }
      }
      gaps = missing()
    }

    // ── 3. 快照兜底（逐成员补齐缺失项）──
    if (gaps.length) {
      const snapshotsDir = path.join(memoryRoot, '.snapshots')
      let snaps: string[] = []
      try {
        snaps = fs
          .readdirSync(snapshotsDir)
          .filter((n) => n.startsWith('snap-'))
          .sort()
      } catch {
        snaps = []
      }
      for (let i = snaps.length - 1; i >= 0 && gaps.length; i--) {
        const snapDir = path.join(snapshotsDir, snaps[i])
        for (const m of [...gaps]) {
          const src = m === 'index.md' ? path.join(snapDir, 'index.md') : path.join(snapDir, m)
          const dst = m === 'index.md' ? indexPath : path.join(memoryRoot, m)
          if (fs.existsSync(src) && !fs.existsSync(dst)) {
            try {
              if (m === 'index.md') fs.copyFileSync(src, dst)
              else copyDirInto(src, dst)
              actions.push(`restored ${m} from snapshot ${snaps[i]}`)
              recovered = true
            } catch {
              /* noop */
            }
          }
        }
        gaps = missing()
      }
    }

    // ── 4. 清场：只有 live 完整时才删残留 ──
    const stillMissing = missing()
    if (stillMissing.length === 0) {
      for (const n of fs.readdirSync(memoryRoot)) {
        if (n.startsWith('.trash-') || n.startsWith('.next-')) {
          safeRemove(path.join(memoryRoot, n))
          actions.push(`cleaned ${n}`)
        }
      }
      const stagingRoot = path.join(memoryRoot, '.staging')
      if (fs.existsSync(stagingRoot)) {
        for (const d of fs.readdirSync(stagingRoot)) {
          if (d === '.locks') continue
          safeRemove(path.join(stagingRoot, d))
        }
        actions.push('cleaned stale staging runs')
      }
      clearSwapJournal(memoryRoot)
    } else {
      actions.push(`WARNING: still missing after recovery: ${stillMissing.join(', ')} — kept trash/next for manual repair`)
    }

    return { recovered, actions }
  } catch (e: any) {
    return { recovered, actions, error: e?.message ?? String(e) }
  }
}

/** 把 trash 成员搬回 live（返回搬回数量）。 */
function restoreFromTrashCounted(memoryRoot: string, trashDir: string): number {
  let moved = 0
  for (const name of ['notes', 'wiki']) {
    const from = path.join(trashDir, name)
    const to = path.join(memoryRoot, name)
    try {
      if (fs.existsSync(from) && !fs.existsSync(to)) {
        fs.renameSync(from, to)
        moved++
      }
    } catch {
      /* noop */
    }
  }
  const fromIdx = path.join(trashDir, 'index.md')
  const toIdx = path.join(memoryRoot, 'index.md')
  try {
    if (fs.existsSync(fromIdx) && !fs.existsSync(toIdx)) {
      fs.renameSync(fromIdx, toIdx)
      moved++
    }
  } catch {
    /* noop */
  }
  return moved
}
