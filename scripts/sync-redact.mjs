// 把 dsh-memory-index/src/redact.ts 的脱敏实现同步到 dsh-memory-dreamer/src/shared.ts。
//
// 背景：两个包运行期各自被 dsh 以独立 bundle 装载，不能跨包 import，
// 因此脱敏逻辑必须各存一份。历史上手工同步反复失败（改了 redact.ts
// 但 dreamer 仍走旧逻辑，审计多次抓到），所以改为脚本同步 + 门禁比对。
//
// shared.ts 独有、不属于 redact.ts 的部分（assertRedactionClosed、
// sanitizeForPersistence）在下方作为常量维护，逐次重新注入。
//
// 用法：node scripts/sync-redact.mjs

import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
const SRC = path.join(ROOT, 'dsh-memory-index/src/redact.ts')
const DST = path.join(ROOT, 'dsh-memory-dreamer/src/shared.ts')

const BODY_START = 'export const REDACTED'
const TAIL_MARK = '// ───────────── L4 预算'
const DREAMER_EXTRA_START = '/**\n * 脱敏闭合判定'

const src = fs.readFileSync(SRC, 'utf8')
const dst = fs.readFileSync(DST, 'utf8')

// 1) 提取 redact.ts 的脱敏段（REDACTED .. 文件末尾）
const bodyStartIdx = src.indexOf(BODY_START)
if (bodyStartIdx < 0) throw new Error(`${SRC}: missing "${BODY_START}"`)
const body = src.slice(bodyStartIdx).trimEnd()

// 2) 保留 shared.ts 的头部注释与 L4 之后的内容
const dstBodyStart = dst.indexOf(BODY_START)
const dstTailIdx = dst.indexOf(TAIL_MARK)
if (dstBodyStart < 0) throw new Error(`${DST}: missing "${BODY_START}"`)
if (dstTailIdx < 0) throw new Error(`${DST}: missing "${TAIL_MARK}"`)
const header = dst.slice(0, dstBodyStart)
const tail = dst.slice(dstTailIdx)

// 3) dreamer 独有的两个函数：优先从现有文件取（保留最新实现），
//    缺失时才用内置兜底。
let extras = ''
const extraIdx = dst.indexOf(DREAMER_EXTRA_START)
if (extraIdx >= 0 && extraIdx < dstTailIdx) {
  extras = dst.slice(extraIdx, dstTailIdx).trimEnd() + '\n\n'
}
if (!extras.includes('assertRedactionClosed') || !extras.includes('sanitizeForPersistence')) {
  extras = `/**
 * 脱敏闭合判定：内容是否「已经不需要再被脱敏」。
 *
 * 用于 Dreaming 提交前的硬门禁——只要 redactSecrets 会改动内容，就说明
 * 密钥仍以明文存在于待交换树里，必须拦下。判据取**幂等性**而非「命中规则」，
 * 这样 redactHighEntropy 能抓住的形态也自动覆盖。
 */
export function assertRedactionClosed(text: string): { clean: boolean; findings: string[] } {
  if (!text) return { clean: true, findings: [] }
  const findings = findSecretFindings(text)
  const after = redactSecrets(text)
  if (after !== text && findings.length === 0) findings.push('high-entropy')
  return { clean: after === text, findings }
}

/**
 * 持久化前净化单段文本（幂等收敛，永不抛错）。
 * 失败时退回整段占位——绝不能把原文漏出去。
 */
export function sanitizeForPersistence(text: string): string {
  if (!text) return ''
  try {
    let cur = redactSecrets(text)
    for (let i = 0; i < 3; i++) {
      const next = redactSecrets(cur)
      if (next === cur) break
      cur = next
    }
    return cur
  } catch {
    return REDACTED
  }
}

`
}

const banner = [
  '// ═══════════════════════════════════════════════════════════════════',
  '// 以下脱敏实现由 scripts/sync-redact.mjs 从',
  '// dsh-memory-index/src/redact.ts **自动同步**，请勿手工编辑。',
  '//',
  '// 历史教训：两份实现手工维护时反复分叉，审计多次发现「修了',
  '// redact.ts 但 dreamer 仍走旧逻辑」。现在由 tests/redaction-corpus.mjs',
  '// 对两个模块跑同一语料并逐一比对输出，任一偏离即门禁失败。',
  '// ═══════════════════════════════════════════════════════════════════',
  '',
]
// 去掉 dst 里可能已存在的旧 banner（避免多次同步后堆积）
let cleanHeader = header
const bannerStart = cleanHeader.indexOf('// ═══════════════════════════════════════════════════════════════════')
if (bannerStart >= 0) cleanHeader = cleanHeader.slice(0, bannerStart)

const next = cleanHeader + banner.join('\n') + body + '\n\n' + extras + tail
fs.writeFileSync(DST, next, 'utf8')
console.log(`synced ${path.relative(ROOT, SRC)} -> ${path.relative(ROOT, DST)}`)
console.log(`  body ${body.length}B, extras ${extras.length}B, tail ${tail.length}B`)
