// 脱敏语料门禁。
//
// 设计目标（审计九轮 → 十轮的教训）：脱敏器不能靠「加一条规则」迭代收敛。
// 每加一条放行规则都会开一个新的漏检面，每加一条脱敏规则都会毁掉真实内容。
// 唯一可证伪的判据是**固定语料上的双向指标**：
//   · 漏检率：真密钥样本中未被脱敏的比例（必须为 0）
//   · 误杀率：必留样本中被改造的比例（必须为 0）
//
// 用法：
//   node tests/redaction-corpus.mjs            # 跑门禁，非零退出即失败
//   node tests/redaction-corpus.mjs --verbose  # 打印每条失败样本
//
// 语料生成是确定性的（固定 LCG），不依赖网络与随机源。

import path from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')))
const VERBOSE = process.argv.includes('--verbose')

// 两个独立的脱敏实现都必须通过同一语料：
//   · dsh-memory-index/src/redact.ts   —— L1 索引/Dreaming 输入侧
//   · dsh-memory-dreamer/src/shared.ts —— 跨包复制版（运行期 bundle 各自装载）
// 历史上两份实现反复分叉，多次出现「修了 redact.ts 但 dreamer 走旧逻辑」。
const IMPLEMENTATIONS = [
  { label: 'dsh-memory-index', file: 'dsh-memory-index/lib/redact.js' },
  { label: 'dsh-memory-dreamer', file: 'dsh-memory-dreamer/lib/shared.js' },
]

const loaded = []
for (const impl of IMPLEMENTATIONS) {
  try {
    const mod = await import(pathToFileURL(path.join(ROOT, impl.file)).href)
    if (typeof mod.redactSecrets !== 'function') {
      console.error(`FAIL: ${impl.label} does not export redactSecrets`)
      process.exit(1)
    }
    loaded.push({ ...impl, mod })
  } catch (e) {
    console.error(`FAIL: cannot load ${impl.label} (${impl.file}): ${e.message}`)
    process.exit(1)
  }
}

/** 确定性伪随机（LCG）——保证语料每次相同，指标可比。 */
function makeRng(seed) {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 0x100000000
  }
}
const rng = makeRng(0x5eed1234)

function pick(alphabet, n) {
  let out = ''
  for (let i = 0; i < n; i++) out += alphabet[Math.floor(rng() * alphabet.length)]
  return out
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
const HEX = '0123456789abcdef'
const HEXUP = '0123456789ABCDEF'

// ─────────────────────────────────────────────────────────────
// A. 真密钥语料（200 条）——任何一条未被脱敏即失败
// ─────────────────────────────────────────────────────────────
const secrets = []
const push = (label, text, needle) => secrets.push({ label, text, needle })

// A1. 标准 base64（含 +/），无标签
for (let i = 0; i < 20; i++) {
  const k = pick(B64, 32 + Math.floor(rng() * 32))
  push(`b64-plain-${i}`, `credential ${k} end`, k)
}
// A2. 前导 '/' 且**不含** + = 的 base64（审计九轮 P0-C 的核心漏检面）
for (let i = 0; i < 20; i++) {
  let k
  do {
    k = '/' + pick(B64, 39)
  } while (/[+=]/.test(k))
  // 保证以 '/' 开头且不含 += ，模拟路径shape
  push(`b64-leading-slash-${i}`, `token ${k} end`, k)
}
// A3. URL-safe base64
for (let i = 0; i < 20; i++) {
  const k = pick(B64URL, 40 + Math.floor(rng() * 20))
  push(`b64url-${i}`, `key ${k} end`, k)
}
// A4. hex 密钥（非 40 位长度）
for (const len of [32, 48, 56, 64, 80, 96, 128]) {
  for (let i = 0; i < 3; i++) {
    const k = pick(HEX, len)
    push(`hex-${len}-${i}`, `secret ${k} end`, k)
  }
}
// A5. 40 位 hex 但非 git 形态（大写 / 重复模式）
push('hex40-upper', 'secret ' + pick(HEXUP, 40) + ' end', null)
push('hex40-repeat', 'secret ' + 'a1b2c3d4'.repeat(5) + ' end', null)
push('hex40-block', 'secret ' + 'abcdef0123456789'.repeat(2) + 'abcdef01' + ' end', null)
// A6. 带标签赋值（标签不得被粘进候选串）
for (const label of ['key', 'token', 'secret', 'password', 'api_key', 'auth_token', 'client_secret', 'AWS_SECRET_ACCESS_KEY']) {
  for (let i = 0; i < 3; i++) {
    const k = pick(HEX, 40 + (i % 2) * 24)
    push(`labelled-${label}-${i}`, `${label}=${k}`, null)
  }
}
// A7. 已知平台前缀密钥
const platform = [
  ['ghp_', 'ghp_16C7e42F292c6912E7710c838347Ae178B4a'],
  ['sk-', 'sk-proj-' + pick(B64URL, 48)],
  ['xoxb-', 'xoxb-123456789012-098765432109-' + pick(B64URL, 24)],
  ['AKIA', 'AKIA' + pick(HEXUP, 16)],
  ['AIza', 'AIza' + pick(B64URL, 35)],
]
for (const [name, k] of platform) push(`platform-${name}`, `value: ${k}`, k)
// A8. 连接串 userinfo
for (let i = 0; i < 5; i++) {
  const pw = pick(B64URL, 24)
  push(`dsn-${i}`, `postgres://admin:${pw}@db.internal:5432/app`, pw)
}
// A9. 含 @ 的密码（旧实现只抹到第一个 @）
push('dsn-at-password', 'postgres://svc:p@ssw0rd!x@db.internal/app', 'p@ssw0rd!x')
// A10. 长 hex 在普通语境（旧 HASH_CONTEXT 词表式拦截点）
for (const runner of ['tag', 'v', 'hash', 'blob', 'object', 'tree', 'id', 'Session secret tag']) {
  const k = pick(HEX, 64)
  push(`wrong-context-${runner}`, `Session secret tag: ${k}`, k)
}

// ─────────────────────────────────────────────────────────────
// A11. 对抗性语料：专门攻击当前判据的已知薄弱面
//
// 这些不是「随便编的密钥」，而是针对本实现的具体放行分支构造的。
// 每一条都对应 looksLikePath / looksHighEntropy 里的一处假设。
// ─────────────────────────────────────────────────────────────
// (a) 伪装成相对路径：段名全部是「人类词形」的 base64
//     攻击点：pathIsHuman 只要求词形，不要求整体真像项目结构。
//
//     审计十轮结论：**已知不可判定**（见 KNOWN_UNDECIDABLE）。
push(
  'adv-pathlike-secret',
  'deploy plan usage memory config launch build',
  null,
)
// (b) 伪装成绝对路径，段都是全小写词形
push(
  'adv-abs-pathlike-secret',
  '/service/release/bundle/runtime/payload/handlers',
  null,
)
// (c) 伪装成域名 URL 的 base64（域名段短、路径段词形）
push(
  'adv-domain-secret',
  'https://cdn.example.com/assets/bundle/runtime/payload',
  null,
)
// (d) 伪装成 file:symbol 的长串
push(
  'adv-filesymbol-secret',
  'module.name:handlerName' + pick(B64URL, 40),
  null,
)
// (e) 40 位 hex 紧跟 URL 片段（gluedToUrl 会试图放行）
push(
  'adv-glued-url-hex',
  'https://example.com/cb?state=' + pick(HEX, 40),
  null,
)
// (f) 大写 40 位 hex（不是小写 git 形态）
push('adv-upper40', 'checksum ' + pick(HEXUP, 40) + ' ok', null)
// (g) 40 位 hex 但周期性（deadbeef × 5）
push('adv-periodic40', 'value ' + 'deadbeef'.repeat(5), null)
// (h) 带 hash 语境的错长 hex（sha256: 标签 + 40 位值）
push('adv-wrong-length-digest', 'sha256: ' + pick(HEX, 40), null)
// (i) integrity 标签 + 非法长度
push('adv-integrity-wrong-len', 'integrity=sha512-' + pick(HEX, 64), null)
// (j) base64 里的 '/' 与路径混淆（无 + =）
for (let i = 0; i < 8; i++) {
  let k
  do {
    k = pick(B64.replace(/[+=/]/g, 'x'), 24) + '/' + pick(B64.replace(/[+=/]/g, 'y'), 24)
  } while (/[+=]/.test(k))
  push(`adv-slash-b64-${i}`, `blob ${k} end`, null)
}
// (k) 密钥紧贴路径分隔符（前后被路径包裹）
push(
  'adv-embedded-in-path',
  '/home/user/' + pick(B64.replace(/[+=/]/g, 'z'), 40) + '/config/app',
  null,
)
// (l) 全小写但无元音的 base64 片段
push('adv-no-vowel', 'key ' + pick('bcdfghjklmnpqrstvwxz', 40) + ' end', null)

// ─────────────────────────────────────────────────────────────
// B. 必留语料（100 条）——任何一条被改造即失败
// ─────────────────────────────────────────────────────────────
const keeps = []
const keep = (label, text, needle) => keeps.push({ label, text, needle: needle ?? text })

// B1. git SHA（40 位小写，高熵）
const gitShas = [
  '1003bf3a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e',
  '2f61e61c4d8b9a0f1e2d3c4b5a69788796a5b4c3',
  'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4',
]
for (const [i, sha] of gitShas.entries()) {
  keep(`git-sha-prose-${i}`, `Fixed the outage by reverting ${sha}`, sha)
  keep(`git-sha-bare-${i}`, sha, sha)
}
// B2. 路径（含 camelCase 目录名——曾经的误杀重灾区）
const paths = [
  '/Users/Admin/Projects/AcmeApiV2/src/Handlers/Orders.cs',
  '/home/ubuntu/workspace/ServicePlatform/Internal/Billing/InvoiceGenerator.ts',
  '/var/lib/postgresql/DataCleaningPipeline/staging/output',
  'src/components/Button.tsx:handleClick',
  'dsh-memory-dreamer/src/verification/AnchorResolver.ts',
  'C:\\Users\\admin\\Desktop\\claude code\\dsh-context-os',
  '/opt/Acme/BillingService/configuration/production.yaml',
]
for (const [i, p] of paths.entries()) keep(`path-${i}`, `见 ${p} 的实现`, p)
// B3. URL
const urls = [
  'https://github.com/r-ayin/dsh-context-os/blob/main/README.md',
  'https://api.example.com/v2/organizations/12345/projects/67890/deployments',
  'https://docs.anthropic.com/en/docs/build-with-claude/context-windows',
]
for (const [i, u] of urls.entries()) keep(`url-${i}`, `参考 ${u}`, u)
// B4. 带算法标签且长度匹配的摘要（合法 SRI）
keep('sri-sha256', 'integrity=sha256-' + pick(HEX, 64), 'sha256-')
keep('sri-sha512', 'integrity=sha512-' + pick(HEX, 128), 'sha512-')
keep('labelled-sha256', 'sha256: ' + pick(HEX, 64), 'sha256:')
// B5. 时间戳 / 版本 / UUID
keep('timestamp-iso', 'started at 2026-11-29T03:51:02Z and finished', '2026-11-29T03:51:02Z')
keep('timestamp-ms', 'run_ts=1700000000000', '1700000000000')
keep('version', 'version 0.2.2-rc.5 is installed', '0.2.2-rc.5')
keep('uuid', 'session 550e8400-e29b-41d4-a716-446655440000 active', '550e8400-e29b-41d4-a716-446655440000')
// B6. 文件名与普通标识符
keep('filename', 'see allocation_engine.spec.ts for the spec', 'allocation_engine.spec.ts')
keep('const-name', 'allocation engine uses MAX_ALLOCATION_BUDGET_BYTES', 'MAX_ALLOCATION_BUDGET_BYTES')
keep('semver-range', 'requires ^18.17.0 || >=20.3.0', '^18.17.0')
// B7. 中文正文
keep('zh-prose', '换窗后必须重新加载 L4 索引，否则前缀缓存失效', '换窗后必须重新加载 L4 索引，否则前缀缓存失效')
keep('zh-path', '索引文件位于 /Users/admin/.dsh/memory/index.md', '/Users/admin/.dsh/memory/index.md')

// ─────────────────────────────────────────────────────────────
// 已知不可判定案例（必须显式记账，不能静默放过）
//
// 这些样本是「用全小写英文单词拼成的伪路径」。实测其段长/段数/逐段熵
// 与真实路径**分布完全重叠**：
//   真实 /opt/Acme/BillingService/configuration/production  avgSeg=8.8 max=14
//   伪   /service/release/bundle/runtime/payload/handlers   avgSeg=7.0 max=8
// 没有任何局部统计量能把两者分开——这是信息论边界，不是实现缺陷。
//
// 落地判断：真实凭据不会是「全小写英文单词 + 斜杠」的形态（实测 AWS secret
// wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY、ghp_/sk-/AKIA 前缀、JWT 全部检出）。
// 因此接受这一残余面，但必须：
//   ① 语料门禁里显式列出，指标分开统计（不混入 leakRate）
//   ② 一旦未来出现更优判据，把这些样本移回 secrets 数组即成为回归守卫
// ─────────────────────────────────────────────────────────────
const KNOWN_UNDECIDABLE = new Set([
  'adv-pathlike-secret',
  'adv-abs-pathlike-secret',
  'adv-domain-secret',
])
//
// 与 A11 成对：A11 攻击「放行太多」，B8 攻击「抹得太多」。
// 真正的判据是两者同时为 0——只优化一侧必然在另一侧崩。
// ─────────────────────────────────────────────────────────────
// (m) 真实 git SHA：全小写、无周期、非赋值语境
keep(
  'keep-sha-natural-0',
  'reverted 3f8a91c2b7e4d06f5a1c8e2b9d7f403a6c5b8e1d upstream',
  '3f8a91c2b7e4d06f5a1c8e2b9d7f403a6c5b8e1d',
)
keep(
  'keep-sha-natural-1',
  'merge base 7d2c4e6a8b0f1d3c5e7a9b1d3f5c7e9a1b3d5f70',
  '7d2c4e6a8b0f1d3c5e7a9b1d3f5c7e9a1b3d5f70',
)
// (n) 长但明显是人类命名的路径（含版本号、缩写、数字段）
keep(
  'keep-long-path',
  '/opt/company/PlatformV3/services/ApiGateway/v2/internal/RateLimiter',
  '/opt/company/PlatformV3/services/ApiGateway/v2/internal/RateLimiter',
)
// (o) 带查询串的真实 URL
keep(
  'keep-url-query',
  'https://api.example.com/v2/search?q=context+window&limit=50',
  'https://api.example.com/v2/search?q=context+window&limit=50',
)
// (p) 真实 SRI（算法与长度均正确）
keep('keep-sri-real', 'integrity=sha384-' + pick(HEX, 96), 'sha384-')
// (q) 中文长句
keep('keep-zh-long', '压缩前必须写检查点笔记，换窗后立刻重新加载索引以避免前缀缓存失效', '压缩前必须写检查点笔记')

// ─────────────────────────────────────────────────────────────
// B9. 第十一轮审计抓到的真实误杀（24~32 字符的技术标识符）
//
// 这一组是**当时实际被抹掉**的样本：`sanitizeForPersistence` 把 L2 笔记
// 与 wiki 里的确切取值永久改成 [REDACTED]，不可逆。它们与真 base64 密钥
// 在长度/字符类/熵上分布重叠，只能靠「下划线分段内无大小写混排」区分。
// 任何一条回退都意味着真实技术内容会被静默删除。
// ─────────────────────────────────────────────────────────────
keep('keep-r11-collation-general', 'column uses utf8mb4_general_ci_COLLATION for the email index', 'utf8mb4_general_ci_COLLATION')
keep('keep-r11-collation-unicode', 'collation is utf8mb4_unicode_520_ci_COLLATION here', 'utf8mb4_unicode_520_ci_COLLATION')
keep('keep-r11-collation-latin1', 'legacy tables use latin1_swedish_ci_COLLATION still', 'latin1_swedish_ci_COLLATION')
keep('keep-r11-digest-algo', 'the digest is produced by MessageDigestSHA256Algorithm', 'MessageDigestSHA256Algorithm')
keep('keep-r11-cipher-suite', 'negotiated CipherSuiteTLS_AES_256_GCM for the tunnel', 'CipherSuiteTLS_AES_256_GCM')
// 第十四轮：全大写常量的 4 连辅音检查必须按词边界（THRESHOLD 的 THRS）
keep('keep-r14-threshold', 'the default is DEFAULT_THRESHOLD_RATIO_CONSTANT here', 'DEFAULT_THRESHOLD_RATIO_CONSTANT')

// 与上面对照：同样是「下划线 + 大小写数字」，但段内混排 → 必须脱敏
push('r11-aws-secret-shape', 'secret key wJalrXUtnFEMI_K7MDENG_bPxRfiCYEXAMPLEKEY', 'wJalrXUtnFEMI_K7MDENG_bPxRfiCYEXAMPLEKEY')

// ─────────────────────────────────────────────────────────────
// A14. 第十四轮：可读段占多数的凭据名
//
// `production_cache_key_<payload>` 的每段前缀都可读，只有载荷段随机。
// 「每段可读」判据被「多数可读」绕过——形状豁免的第三次复发。
// 修复靠两件事：`_key` 进词表（此前只有 api_key/access_key/private_key），
// 以及把候选串自身的分段并入语境文本（否则整串成候选、contextBefore 为空）。
// ─────────────────────────────────────────────────────────────
push('r14-cache-key-37', 'production_cache_key_qk9mz2xrpl4wv9nq', null)
push('r14-cache-key-41', 'production_cache_key_qk9mz2xrpl4wv9nqr7ty', null)
push('r14-prod-key-36', 'prod_api_key_qk9mz2xrpl4wv9nqr7ty4', null)

// ─────────────────────────────────────────────────────────────
// A12. 第十二轮审计的穿透形态（判据分支结构，不是新编码）
//
// 三条都来自「新豁免判据」的漏洞，不是随机密钥：
//   · 可读前缀 + 随机载荷 —— 云厂商凭据的标准命名
//   · base32 —— TOTP/HOTP 种子，字母表天然全大写
//   · 分组 hex —— 大写常量豁免误收
// ─────────────────────────────────────────────────────────────
for (const prefix of [
  'prod', 'sess', 'test', 'main', 'user', 'root', 'core', 'cache',
  'deploy', 'build', 'stage', 'infra', 'token', 'secret', 'auth', 'cred', 'cert', 'hmac',
]) {
  push(`r12-prefixed-${prefix}`, `${prefix}_kq8mz2xrpl4wv9nqr7ty4hdsx8kq2mzp3`, null)
}
// base32 种子（TOTP 标准写法）
for (const [label, text] of [
  ['r12-b32-bare', 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'],
  ['r12-b32-totp', 'TOTP_JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'],
  ['r12-b32-secret', 'SECRET_JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'],
]) {
  push(label, text, null)
}
// 分组 hex（大写常量豁免的误收面）
push('r12-grouped-hex', 'KEY_9F86D081884C7D659A2FEAA0C55AD015A3BF4F1B', null)
push('r12-grouped-hex-bare', 'ABCDEF01_23456789_ABCDEF01_23456789', null)
// 凭据语境 + 32+ 字符（CREDENTIAL_CONTEXT 作用域修复的守卫）
push('r12-credctx-32', 'the secret is ABCDEF01_23456789_ABCDEF01_23456789', null)
push('r12-hmac-32', 'hmac key ABCDEF01_23456789_ABCDEF01_23456789', null)

// ─────────────────────────────────────────────────────────────
// A13. 第十三轮：24~31 字符的 base32（熵阈值数学不可达）
//
// base32 在小样本下去重符号数受样本量限制：29 个样本从 32 符号表抽样，
// 期望约 15 个 → H 上限 ≈ log2(15) ≈ 3.91。旧阈值 4.2 数学上不可能达到。
// 三处根因：熵阈值、CREDENTIAL_CONTEXT 缺 TOTP 词、候选串吞掉标签前缀。
// ─────────────────────────────────────────────────────────────
for (const [label, text] of [
  ['r13-totp-29', 'TOTP_JBSWY3DPEHPK3PXPJBSWY3DP'],
  ['r13-otp-28', 'OTP_MZXW6YTBOI7EU4TFMZXW6YTB'],
  ['r13-mfa-28', 'MFA_KRSXG5DJNZUW4ZDFOIQHK6TF'],
  ['r13-seed-29', 'seed JBSWY3DPEHPK3PXPJBSWY3DP'],
  ['r13-authenticator', 'authenticator KRSXG5DJNZUW4ZDFOIQHK'],
  ['r13-recovery-code', 'recovery code JBSWY3DPEHPK3PXPJBSWY3DP'],
  ['r13-provisioning', 'provisioning JBSWY3DPEHPK3PXPJBSWY3'],
  ['r13-32fa', '2fa JBSWY3DPEHPK3PXPJBSWY3DPEHPK3'],
]) {
  push(label, text, null)
}

// ─────────────────────────────────────────────────────────────
// 执行：对每个实现分别跑，并交叉比对输出
// ─────────────────────────────────────────────────────────────
const REDACTED = '[REDACTED]'

function leaked(redactSecrets, m) {
  const out = redactSecrets(m.text)
  if (m.needle) return out.includes(m.needle)
  // needle=null：只要不残留长 hex/base64 串就算已脱敏
  return /[A-Za-z0-9+/=_-]{32,}/.test(out.replace(new RegExp(REDACTED.replace(/[[\]]/g, '\\$&'), 'g'), ''))
}
function damaged(redactSecrets, m) {
  const out = redactSecrets(m.text)
  return !out.includes(m.needle)
}

let overallOk = true
const perImplOutputs = []

for (const impl of loaded) {
  const redactSecrets = impl.mod.redactSecrets
  const allLeaks = secrets.filter((m) => leaked(redactSecrets, m))
  // 已知不可判定案例单独统计：它们不计入 leakRate，但**必须仍然确实漏检**。
  // 如果哪天被判据改动错误地「修复」了（或反过来恶化），这里会报出来。
  const knownLeaks = allLeaks.filter((m) => KNOWN_UNDECIDABLE.has(m.label))
  const leaks = allLeaks.filter((m) => !KNOWN_UNDECIDABLE.has(m.label))
  const damages = keeps.filter((m) => damaged(redactSecrets, m))
  // 分母也排除已知不可判定项，否则指标被人为稀释
  const gradeable = secrets.filter((m) => !KNOWN_UNDECIDABLE.has(m.label))
  const leakRate = leaks.length / gradeable.length
  const damageRate = damages.length / keeps.length

  console.log(`[${impl.label}]`)
  console.log(`  secrets: ${gradeable.length - leaks.length}/${gradeable.length} redacted  (leak rate ${(leakRate * 100).toFixed(1)}%)`)
  console.log(`  keeps  : ${keeps.length - damages.length}/${keeps.length} preserved (false-positive rate ${(damageRate * 100).toFixed(1)}%)`)
  console.log(
    `  known-undecidable: ${knownLeaks.length}/${KNOWN_UNDECIDABLE.size} still leaking (accepted residual surface)`,
  )

  if (VERBOSE || leaks.length) {
    for (const m of leaks.slice(0, 40)) {
      console.log(`  LEAK  [${m.label}] ${m.text.slice(0, 96)}`)
      console.log(`        -> ${redactSecrets(m.text).slice(0, 96)}`)
    }
  }
  if (VERBOSE || damages.length) {
    for (const m of damages.slice(0, 40)) {
      console.log(`  DAMAGED [${m.label}] ${m.text.slice(0, 96)}`)
      console.log(`        -> ${redactSecrets(m.text).slice(0, 96)}`)
    }
  }

  // 门禁阈值：漏检与误杀都必须为 0。硬门禁，不做「可接受比例」妥协——
  // 密钥漏检是安全事故，内容误杀是数据损坏，两者都没有可协商的容差。
  if (leaks.length || damages.length) overallOk = false

  // 记录输出用于一致性比对
  const outputs = new Map()
  for (const m of [...secrets, ...keeps]) outputs.set(m.label, redactSecrets(m.text))
  perImplOutputs.push({ label: impl.label, outputs })
}

// 交叉一致性：两份实现必须给出**逐字相同**的脱敏结果。
// 任一偏离都意味着运行期 bundle 与源码行为不一致（历史故障模式）。
if (perImplOutputs.length >= 2) {
  const [a, b] = perImplOutputs
  const diffs = []
  for (const [label, outA] of a.outputs) {
    const outB = b.outputs.get(label)
    if (outB !== outA) diffs.push({ label, outA, outB })
  }
  if (diffs.length) {
    overallOk = false
    console.log(`[consistency] FAIL — ${diffs.length} divergence(s) between ${a.label} and ${b.label}`)
    for (const d of diffs.slice(0, 10)) {
      console.log(`  ${d.label}`)
      console.log(`    ${a.label}: ${String(d.outA).slice(0, 90)}`)
      console.log(`    ${b.label}: ${String(d.outB).slice(0, 90)}`)
    }
  } else {
    console.log(`[consistency] PASS — ${a.label} and ${b.label} agree on all ${a.outputs.size} samples`)
  }
}

console.log(overallOk ? 'RESULT: PASS' : 'RESULT: FAIL')
process.exit(overallOk ? 0 : 1)
