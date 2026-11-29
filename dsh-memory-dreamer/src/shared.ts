/**
 * 跨包共享的纯函数（脱敏、L4 预算、L2 frontmatter 序列化）。
 *
 * 为什么复制而不是跨包 import：
 *   两个包是独立的 workspace 成员，运行期各自被 dsh 以独立 bundle 装载。
 *   若 dreamer 直接 import `../dsh-memory-index/src/...`，构建产物里会出现
 *   逃出包根的相对路径，安装到 profile 的 node_modules 后必然断链。
 *
 * 这三段是**纯函数、零副作用、无外部依赖**，复制过来风险极低。
 * 唯一约束：与 dsh-memory-index 的同名实现保持语义一致——由 tests 里的
 * 一致性探针（P7）守护，不一致即测试失败。
 */

// ═══════════════════════════════════════════════════════════════════
// 以下脱敏实现由 scripts/sync-redact.mjs 从
// dsh-memory-index/src/redact.ts **自动同步**，请勿手工编辑。
//
// 历史教训：两份实现手工维护时反复分叉，审计多次发现「修了
// redact.ts 但 dreamer 仍走旧逻辑」。现在由 tests/redaction-corpus.mjs
// 对两个模块跑同一语料并逐一比对输出，任一偏离即门禁失败。
// ═══════════════════════════════════════════════════════════════════
export const REDACTED = '[REDACTED]'

interface Rule {
  name: string
  pattern: RegExp
  /** 替换为函数时可用捕获组保留前后缀（如 "sk-..." 只抹后半段）。 */
  replace: string | ((substring: string, ...args: any[]) => string)
}

const RULES: Rule[] = [
  // —— 明确的 provider 密钥前缀 ——
  {
    name: 'openai-style',
    pattern: /\b(sk-[A-Za-z0-9_-]{12,})/g,
    replace: `sk-${REDACTED}`,
  },
  {
    name: 'github-token',
    pattern: /\b(gh[pousr]_[A-Za-z0-9]{16,})/g,
    replace: `gh*_${REDACTED}`,
  },
  {
    name: 'aws-access-key',
    pattern: /\b(AKIA[0-9A-Z]{12,})/g,
    replace: REDACTED,
  },
  {
    name: 'slack-token',
    pattern: /\b(xox[abprs]-[A-Za-z0-9-]{10,})/g,
    replace: REDACTED,
  },
  {
    name: 'google-api-key',
    pattern: /\b(AIza[0-9A-Za-z_-]{20,})/g,
    replace: REDACTED,
  },
  // —— 认证头 ——
  {
    name: 'bearer',
    pattern: /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi,
    replace: (_m, prefix: string) => `${prefix}${REDACTED}`,
  },
  {
    name: 'basic-auth',
    pattern: /\b(Basic\s+)([A-Za-z0-9+/=]{12,})/gi,
    replace: (_m, prefix: string) => `${prefix}${REDACTED}`,
  },
  // —— Cookie 头 ——
  {
    name: 'cookie-header',
    pattern: /^(\s*(?:Cookie|Set-Cookie)\s*:\s*)(.+)$/gim,
    replace: (_m, prefix: string) => `${prefix}${REDACTED}`,
  },
  // —— PEM 私钥块（跨行） ——
  {
    name: 'pem-private-key',
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    replace: `-----BEGIN PRIVATE KEY-----${REDACTED}-----END PRIVATE KEY-----`,
  },
  // —— .env 风格赋值（键名含敏感词） ——
  //
  // 审计十轮 P0：原规则 `[A-Z0-9_]*SENSITIVE[A-Z0-9_]*` 且大小写敏感，
  // 于是 `password=xxx` / `secret=xxx` / `pwd=xxx` 全部穿透
  // （大写 `PASSWORD=` 反而能抹，行为完全不一致）。
  // 改为大小写不敏感（`gi`），键名放宽到含小写/驼峰，并补 PWD / CREDENTIAL / AUTH。
  {
    name: 'env-assignment',
    pattern:
      /\b([A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|PWD|APIKEY|API_KEY|ACCESS_KEY|PRIVATE_KEY|CREDENTIAL|AUTH)[A-Za-z0-9_]*\s*=\s*)([^\s'"]{4,}|'[^']{4,}'|"[^"]{4,}")/gi,
    replace: (_m, prefix: string) => `${prefix}${REDACTED}`,
  },

  // ── 审计三轮补充：真实世界最常见的几类凭据 ──
  // 1) URL userinfo：scheme://user:pass@host
  // 审计九轮 P0：旧正则只匹配到**第一个** '@'，密码含 '@'（mysql/redis DSN
  // 很常见）时尾部明文留存。贪婪 [^\/\s]+ 一直吃到 host 前的最后一个 '@'。
  {
    name: 'url-userinfo',
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/)([^\/\s:@]+):([^\/\s]+)@([^@\/\s:]+)/gi,
    replace: (_m, scheme: string, user: string, _secret: string, host: string) =>
      `${scheme}${user}:${REDACTED}@${host}`,
  },
  // 2) YAML/JSON/TOML 的 "key: value" 与 key=value 赋值（键名含敏感词）
  //
  // 审计十轮 P0：原规则只认 `:`，于是 `password=xxx`（等号形式）全穿透。
  // 分隔符改为 `[:=]`，与 env-assignment 形成双覆盖（前者管带引号/JSON，
  // 后者管裸值），任一命中即脱敏。
  {
    name: 'kv-assignment',
    pattern:
      /\b([A-Za-z0-9_.-]*(?:secret|token|password|passwd|pwd|api[_-]?key|apikey|access[_-]?key|private[_-]?key|credential|auth)[A-Za-z0-9_.-]*\s*[:=]\s*)(["']?)([^\s"',}]{6,})(\2)/gi,
    replace: (_m, prefix: string, q: string) => `${prefix}${q}${REDACTED}${q}`,
  },
  // 3) 更多 provider 前缀
  { name: 'npm-token', pattern: /\b(npm_[A-Za-z0-9]{20,})/g, replace: `npm_${REDACTED}` },
  { name: 'pypi-token', pattern: /\b(pypi-[A-Za-z0-9_-]{20,})/g, replace: `pypi-${REDACTED}` },
  { name: 'hf-token', pattern: /\b(hf_[A-Za-z0-9]{20,})/g, replace: `hf_${REDACTED}` },
  {
    name: 'azure-sas',
    pattern: /\b(sig=)([A-Za-z0-9%+/=_-]{20,})/gi,
    replace: (_m, pre: string) => `${pre}${REDACTED}`,
  },
  // 4) JWT（三段 base64url）
  {
    name: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    replace: REDACTED,
  },
]

/**
 * 高熵检测：找长度 >= 32 且字符多样性高的连续串。
 *
 * 只在「看起来不像正常标识符」时才抹——纯 hex 的 git commit、
 * 路径片段、base64 图片前缀等通常不满足熵阈值。
 *//**
 * 高熵判定（审计五轮 P0 重写）。
 *
 * 旧实现的致命缺陷：`/[A-Za-z0-9+/=_-]{32,}/` 会匹配**任何** 32+ 字符的
 * 路径字符连串，于是
 *   'C:/Users/admin/AppData/Local/Temp/build-cache-v2'  ->  'C:[REDACTED]'
 *   '/home/dev/projects/acme-api-v2/src/handlers/users.ts' -> '[REDACTED].ts'
 * 这不只是误报：写入路径会**静默破坏**已存记忆（真实开发路径天天命中），
 * 读取路径会让门禁永久失败（闭合判定认为它「含密钥」）。
 *
 * 新判据（宁可漏检个别自定义格式，也不毁正常技术内容）：
 *   1. 含路径分隔符 / 盘符 / 协议头的整串一律不当密钥。
 *   2. 已知哈希语境（md5:/sha256:/integrity= 等）后缀直接放行。
 *   3. 纯 hex 且为常见摘要长度（32/40/48/64/96/128）→ 摘要，放行。
 *   4. 常见源码文件形态 → 放行。
 *   5. 其余要求：长度 >= 32 且大写/小写/数字三类齐全（base64 形态 >= 40）。
 *//** 类 Shannon 熵（bits/char）。 *//** 类 Shannon 熵（bits/char）。 */
function shannonEntropy(s: string): number {
  if (!s) return 0
  const freq = new Map<string, number>()
  for (const ch of s) freq.set(ch, (freq.get(ch) || 0) + 1)
  let h = 0
  for (const count of freq.values()) {
    const p = count / s.length
    h -= p * Math.log2(p)
  }
  return h
}

/**
 * 单个「词元」是否像人类命名。
 *
 * 模块级共享：looksLikePath（完整路径）与 looksLikePathTail（URL/路径尾段）
 * 必须用**同一套**词性判据，否则两条判定会各自演化、互相矛盾——
 * 这在审计八~十轮里反复发生（改了一处，另一处保留旧行为）。
 */
function isHumanWordPart(p: string): boolean {
  // 全大写缩写/常量：API / README / LICENSE / CHANGELOG
  if (/^[A-Z]{2,10}$/.test(p)) return true
  if (/^\d{1,6}$/.test(p)) return true // 数字 / 版本号 / 序号
  if (/^[A-Z][0-9]{1,3}$/.test(p)) return true // V2 / V3
  if (/^[a-z]+[0-9]{1,3}$/.test(p)) return true // api2
  // Title 词（Users / Admin / Handlers / Acme）
  if (/^[A-Z][a-z]{2,}$/.test(p)) return /[aeiouy]/i.test(p)
  // 全小写词（src / dsh / memory / postgresql / configuration）
  if (/^[a-z]+$/.test(p)) {
    if (p.length <= 3) return true // src / lib / var / opt / dsh / os
    return /[aeiouy]/i.test(p)
  }
  return false
}

/**
 * 把路径段切成词元并校验词性；不通过返回 null。
 *
 * 剥掉末尾扩展名后按 `-_.` 与 camelCase 边界切分。
 */
function segmentToWords(raw: string): string[] | null {
  let core = raw
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(core)
  if (ext && core.length > ext[0].length) core = core.slice(0, -ext[0].length)
  if (!core) return null
  const parts = core
    .split(/[-_.]/)
    .flatMap((p) => p.replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(' '))
    .filter(Boolean)
  if (!parts.length) return null
  return parts.every(isHumanWordPart) ? parts : null
}

/**
 * 是否「看起来像路径」。**必须最先判定**，且优先于任何 base64 推断
 * （camelCase 目录名是合法路径，不是密钥）。
 */
function looksLikePath(s: string): boolean {
  // base64 的专属字符（+ 或 =）出现即不是路径。
  if (/[+=]/.test(s)) return false

  if (/^[A-Za-z]:[\/]/.test(s)) return true

  // file:symbol / file:line 形态（src/components/Button.tsx:handleClick）
  if (/^[^\s:]+\.[A-Za-z0-9]{1,8}:[A-Za-z0-9_$.]+$/.test(s)) return true

  /**
   * 人类可命名段判定（审计十轮 P0 重写）。
   *
   * 旧实现用「camelCase 正则」判人类段，于是 base64 随机段 `yEyg`
   * （= 单字母 + 大写开头三字母）被当成驼峰词，`yEyg/CJX76…` 整串被
   * 判为路径并放行。实测该误判让 13.4% 的真密钥漏检。
   *
   * 新判据：把段切成「词元」，每个词元必须是下列之一——
   *   · 纯小写字母且含元音、无 4 连辅音（自然语言词）
   *   · 首字母大写 + 小写字母且含元音（Title/camel 词元）
   *   · 2~5 位全大写缩写（API / URL / ID / HTTP）
   *   · 1~4 位数字（版本或序号）
   *   · 极短小写段（<=3 字符，如 src / lib / var / dsh）——文件系统惯例
   *   · 点文件（.dsh / .gitignore）
   *   · 末尾扩展名（.ts / .json）——扩展名本身不参与词性判断
   * 并且段本身熵 < 4.0（随机串的熵显著更高）。
   *
   * 词性判据见模块级 isHumanWordPart——与 looksLikePathTail 共用，
   * 避免两处各自演化。
   */
  const segmentWords = (raw: string): string[] | null => {
    if (!raw) return null
    if (raw === '~' || raw.startsWith('$')) return ['home']
    if (/^\.[A-Za-z0-9_-]+$/.test(raw)) return ['dotfile']
    // UUID 段：真实工作目录常以 UUID 命名（如 dsh 的 workspace/draft-<uuid>）。
    // 它本身熵高，但**不是凭据**——UUID 格式固定且含连字符位置特征。
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(raw)) {
      return ['uuidsegment']
    }
    // 前缀 + UUID（draft-、session- 等）：前缀是词，整体是合法段
    const prefixed = /^([A-Za-z][A-Za-z0-9_-]{0,20}?)[-_]?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(raw)
    if (prefixed) return [prefixed[1].replace(/[-_]+$/, ''), 'uuidsegment']
    if (shannonEntropy(raw) >= 4.0) return null // 随机串
    return segmentToWords(raw)
  }

  /**
   * 「实质词」判定必须放在**整个路径**层面。
   *
   * 逐段要求会让 `src` / `lib` / `app` 这类合法的短目录名失败
   * （它们没有 >=4 字符的词元）——实测使 /Users/Admin/.../src/... 全被误杀。
   * 正确语义：只要路径里存在至少一个实质词（>=4 字符且有元音），
   * 其余段允许是短词/缩写/数字。
   */
  const pathIsHuman = (segs: string[]): boolean => {
    const allWords: string[] = []
    for (const seg of segs) {
      const words = segmentWords(seg)
      if (!words) return false
      allWords.push(...words)
    }
    return allWords.some((p) => p.length >= 4 && /[aeiouy]/i.test(p))
  }

  /**
   * 路径需要**结构证据**，不能只靠「每段都像词」。
   *
   * 审计十轮 P0（对抗语料）：`/service/release/bundle/runtime/payload/handlers`
   * 每段都是合法英文词，纯词形判定必然放行——但它是随机拼出的伪路径。
   * 真实路径几乎总有下列之一：
   *   · 末尾带扩展名（.ts / .json / .md）
   *   · 含点文件 / 点目录（.dsh / .gitignore）
   *   · 盘符或家目录 / 变量（C: / ~ / $HOME）
   *   · file:symbol 形态
   *   · 含**文件系统惯用词**（src / lib / test / config / dist / node_modules …）
   *
   * 纯「词/词/词」三段以上且无任何上述证据 → 不认作路径。
   */
  const FS_WORDS = new Set([
    'src', 'lib', 'libs', 'app', 'apps', 'bin', 'sbin', 'etc', 'opt', 'usr', 'var',
    'tmp', 'temp', 'home', 'root', 'dev', 'mnt', 'media', 'srv', 'run', 'proc', 'sys',
    'dist', 'build', 'out', 'target', 'bin', 'obj', 'vendor', 'deps',
    'test', 'tests', 'spec', 'specs', 'e2e', 'unit', 'integration', 'fixtures',
    'config', 'configs', 'conf', 'settings', 'env', 'envs',
    'docs', 'doc', 'examples', 'samples', 'scripts', 'tools', 'utils', 'helpers',
    'packages', 'package', 'modules', 'module', 'components', 'pages', 'views',
    'assets', 'static', 'public', 'resources', 'res', 'images', 'img', 'fonts',
    'node_modules', 'cache', 'logs', 'log', 'data', 'db', 'storage', 'uploads',
    'internal', 'pkg', 'cmd', 'api', 'apis', 'server', 'client', 'shared', 'common',
    'core', 'types', 'typings', 'interfaces', 'models', 'services', 'handlers',
    'controllers', 'routes', 'router', 'middleware', 'plugins', 'plugin', 'hooks',
    'workspace', 'workspaces', 'projects', 'project', 'repo', 'repos',
  ])

  const segs = s.split('/').filter(Boolean)

  /**
   * 路径需要**结构证据** + **专有名词证据**。
   *
   * 审计十轮 P0（对抗语料）暴露的教训：
   *   `/service/release/bundle/runtime/payload/handlers` 每段都是合法英文词，
   *   而且 `services`/`handlers` 还在文件系统惯用词表里——纯词形/词表判定
   *   必然放行。但它是随机拼出的伪路径，真实项目路径几乎总有**独特标识**：
   *   项目名、组织名、版本号、扩展名、点文件、盘符。
   *
   * 因此要求两者同时成立：
   *   · 结构证据：至少一个「非通用词」的专有段（>=4 字符、有元音、
   *     不在 FS_WORDS 里），或末尾扩展名/点文件/盘符/家目录
   *   · 词形证据：所有段都通过 pathIsHuman
   */
  const hasStructuralEvidence =
    /\.[A-Za-z0-9]{1,8}$/.test(s) ||
    segs.some((x) => /^\.[A-Za-z0-9_-]+$/.test(x)) ||
    /^[A-Za-z]:[\/]/.test(s) ||
    segs.some((x) => x === '~' || x.startsWith('$')) ||
    // UUID 段（含 draft-/session- 前缀）——dsh 工作目录就是这种形态，
    // 误杀会破坏真实路径记忆（P15.1 实测）。
    segs.some((x) => /(^|[-_])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x))

  /**
   * 专有段：真实路径里承载项目身份的那一段。
   *
   * 判据刻意排除 FS_WORDS（src/lib/api/handlers 等通用目录名），
   * 因为伪路径正是靠堆通用词来伪装。真实路径至少要有 `dsh-context-os`、
   * `AcmeApiV2`、`PlatformV3`、`InvoiceGenerator` 这类独特段。
   */
  const hasProperNounSeg = segs.some((raw) => {
    const core = raw.replace(/\.[A-Za-z0-9]{1,8}$/, '')
    if (core.length < 4) return false
    if (!/[aeiouy]/i.test(core)) return false
    if (FS_WORDS.has(core.toLowerCase())) return false
    // 含数字/大写驼峰/连字符/下划线的复合词几乎必然是项目名
    if (/[0-9]/.test(core) || /[A-Z]/.test(core) || /[-_]/.test(core)) return true
    // 纯小写长词：真实项目名（context, verification, dreamer, postgresql）
    // 但伪路径段也是小写词——靠「长度 >= 6 且非通用词」弱化（不完美，
    // 语料门禁的对抗样本负责把这条边界钉住）。
    return core.length >= 6
  })

  if (!hasStructuralEvidence && !hasProperNounSeg) return false

  if (s.startsWith('/')) {
    if (segs.length && pathIsHuman(segs)) return true
  }
  if (!s.startsWith('/') && segs.length >= 2 && pathIsHuman(segs)) return true
  return false
}

/** 是否 URL。 */
function looksLikeUrl(s: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(s)
}

/** 是否时间戳 / 日期 / 本仓 runId 形态。 */
function looksLikeTimestamp(s: string): boolean {
  if (/^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(s)) return true
  if (/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(-\d{3})?Z(-[a-f0-9]{4,16})?$/i.test(s)) return true
  if (/^(session|worker|snap|dream|run|ho|ref)_?\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}/i.test(s)) return true
  if (/^(session|worker|snap|run|dream|ho|ref)[-_][A-Za-z0-9_.:-]{0,120}$/i.test(s) && /\d{4}-\d{2}-\d{2}/.test(s)) {
    return true
  }
  return false
}

/** 是否语义版本。 */
function looksLikeVersion(s: string): boolean {
  return /^v?\d+\.\d+(\.\d+)?([-+][A-Za-z0-9.-]+)?$/.test(s)
}

/** 是否源码/配置文件名。 */
function looksLikeFilename(s: string): boolean {
  return /\.(tsx?|jsx?|mjs|cjs|json|ya?ml|toml|md|py|go|rs|java|kt|swift|rb|php|cs|cpp?|h|hpp|css|scss|less|html|htm|sql|sh|bash|ps1|bat|cmd|env|lock|txt|log|db|sqlite|wasm|bin|png|jpe?g|gif|svg|webp|pdf|zip|gz|tar|tgz|xlsx?|docx?|pptx?)$/i.test(
    s,
  )
}

/**
 * 哈希语境（审计九轮 P0 重写：结构性绑定，非词表）。
 *
 * 旧实现是 21 个普通词的列表（含 tag / v / hash / blob / object / tree），
 * 于是「Session secret tag: <64hex>」这样的任意 prose 都能让密钥通过门禁，
 * 一路写进 live 并注入 L4 system prompt（实测 904/1200 组合泄漏）。
 *
 * 新规则：**只有算法名 + 紧邻分隔符**才算语境，且还要校验值长度与算法匹配
 * （见 digestLengthMatches）。普通名词一律不再豁免。
 */
const HASH_CONTEXT =
  /(?:^|[\s=:"'(])(?:md5|sha1|sha224|sha256|sha384|sha512|integrity|h1)\s*[-:=]\s*(?:sha(?:1|224|256|384|512)-)?$/i

/**
 * 密钥赋值语境（审计十轮 P0）。
 *
 * 形如 `key=` / `token:` / `secret =` / `password=` 的紧邻前缀意味着
 * 后面的值是**凭据**，不是 git commit id。用于抑制 40 位 hex 的 git SHA 豁免。
 */
const SECRET_ASSIGN_CONTEXT =
  /(?:^|[^A-Za-z0-9])(?:api[_-]?key|secret|token|password|passwd|credential|auth|access[_-]?key|private[_-]?key|key)\s*[:=]\s*$/i

/**
 * git 语境（审计十轮 P0，二轮修正）。
 *
 * 40 位小写 hex 的 git SHA 豁免必须有**上下文证据**，否则散文里描述的
 * 密钥（`the deploy token is <40hex>`）会被当成 commit id 放行。
 *
 * 注意词表陷阱（第一版实测踩到）：
 *   · `tag` 会命中 `Session secret tag: <hex>` —— 那是凭据，不是 git tag
 *   · `reverting` 需要显式列出（`revert(?:ed|s)?` 不含 -ing）
 * 因此这里用「git 动词」而非「git 名词」为主，且把凭据词作为否决条件。
 */
const GIT_SHA_CONTEXT =
  /\b(?:commits?|committed|reverting|reverted|reverts?|merging|merged|merges?|checkout|branched|branch|cherry-?pick(?:ed)?|bisecting|bisect|rebasing|rebased|rebase|fixup|squash(?:ed)?|ancestor|upstream)\b|回滚|提交|合并|分支|变更集/i

/**
 * 凭据语境否决：出现这些词时，40 位 hex 一律按密钥处理。
 * （优先于 GIT_SHA_CONTEXT，因为「secret tag」这类短语含 git 名词但不是 git 语境）
 */
/**
 * 凭据语境词表。
 *
 * 审计十三轮 P0：此前只覆盖「通用凭据词」，**TOTP/HOTP 种子的标准上下文词
 * 全部缺失**（`seed` / `otp` / `totp` / `mfa` / `2fa` / `recovery code` /
 * `provisioning` / `authenticator`）。实测：
 *   `TOTP_JBSWY3DPEHPK3PXPJBSWY3DP`（29 字符）→ 放行并端到端进 live
 *   `OTP_MZXW6YTBOI7EU4TFMZXW6YTB`  → 同上
 *   `MFA_KRSXG5DJNZUW4ZDFOIQHK6TF`  → 同上
 * 而 2FA 种子是最典型的「必须脱下」的凭据——拿到就能生成一次性密码。
 */
const CREDENTIAL_CONTEXT =
  /(?:secret|password|passwd|token|credential|api[_-]?key|access[_-]?key|private[_-]?key|(?:^|[\s_-])key(?:$|[\s_-])|auth|bearer|signature|salt|nonce|hmac|cipher[ _-]?key|ciphertext|seed|otp|totp|hotp|mfa|2fa|tfa|recovery[ _-]?code|backup[ _-]?code|provisioning|authenticator|passcode|pin[ _-]?code)/i

/**
 * 摘要标签语境（审计十轮 P0）。
 *
 * 与 SECRET_ASSIGN_CONTEXT 互补：`sha256:` / `integrity=sha512-` 这类标签
 * 声明了「后面应是摘要」。若长度与该算法不符，值就不是摘要而是伪装成
 * 摘要的凭据，不得走 git SHA 豁免。
 */
const DIGEST_LABEL_CONTEXT =
  /(?:^|[\s=:"'(])(?:md5|sha1|sha224|sha256|sha384|sha512|integrity|h1)\s*[-:=]\s*(?:sha(?:1|224|256|384|512)-)?$/i

/**
 * 各算法对应的摘要 hex 长度。 */
const DIGEST_HEX_LENGTHS: Record<string, number[]> = {
  md5: [32],
  sha1: [40],
  sha224: [56],
  sha256: [64],
  sha384: [96],
  sha512: [128],
}

/**
 * 值长度是否与语境声明的算法匹配。
 *
 * 结构绑定的关键一环：即使标签写对了，长度不对也不放行——
 * 避免 「sha256: <40hex 密钥>」这类错配绕过。
 *
 * 审计十轮 P0：旧正则 `(md5|sha1|sha256|...)` 在 `sha512` 上会先命中
 * `sha1`（前缀匹配），于是 `integrity=sha512-<64hex>` 被当成 sha1
 * 期望 40 位、实际 64 位 → 长度校验直接失效。必须**最长优先**匹配。
 */
function digestLengthMatches(label: string, value: string): boolean {
  const alg = /(sha512|sha384|sha256|sha224|sha1|md5)/i.exec(label)
  if (!alg) return false // integrity / h1 未指定算法 → 无法认证，不放行
  const lens = DIGEST_HEX_LENGTHS[alg[1].toLowerCase()] ?? []
  return lens.includes(value.length)
}

/**
 * 是否为周期串（由某个较短前缀重复构成）。
 *
 * 区分「真 git SHA」与「模式化 hex 密钥」的判据：
 *   · `abcdef0123456789` × 2.5、`deadbeef` × 5、`a1b2c3d4` × 5 → 周期串
 *   · 真 SHA 是随机 40 位 hex，不存在这样的短周期
 *
 * 比「存在任意 >= 8 字符重复块」精确：后者会把碰巧含重复片段
 * 的真实 SHA 误判（随机 40 hex 出现 8 字符重复的概率约 2e-7，
 * 但一旦命中就会静默毁掉提交引用）。
 */
function isPeriodic(s: string): boolean {
  const n = s.length
  // 不要求 n % p === 0：`abcdef0123456789` 重复 2.5 次同样是模式串。
  for (let p = 1; p <= Math.floor(n / 2); p++) {
    let ok = true
    for (let i = p; i < n; i++) {
      if (s[i] !== s[i - p]) {
        ok = false
        break
      }
    }
    if (ok) return true
  }
  return false
}

/**
 * 下划线分词的「可读词」标识符。
 *
 * 见调用点注释：核心判据是**每个下划线分段内部没有大小写混排**——
 * 自然命名（utf8mb4 / unicode / ci / COLLATION）满足；
 * base64 随机串（wJalrXUtnFEMI / bPxRfiCYEXAMPLEKEY）必然违反。
 */
function looksLikeReadableSegmentedIdentifier(s: string): boolean {
  if (!s.includes('_')) return false
  const segs = s.split('_')
  if (segs.length < 2) return false

  /**
   * 审计十二轮 P0：**每一段**都必须是可读词或纯数字，不能只要求「至少一段」。
   *
   * 旧判据 `readableWords >= 1` 让「一个人类可读前缀 + 任意随机载荷」过关：
   *   prod_kq8mz2xrpl4wv9nqr7ty4hdsx8kq2mzp3   → 放行（prod 是可读词）
   *   secret_<32 随机>                          → 放行
   * 而 `prod_` / `secret_` / `token_` 正是 AWS/GCP/Azure 凭据的标准命名。
   *
   * 另外 base32（RFC 4648，TOTP/HOTP 种子）**天然全大写无小写**，
   * 「段内无大小写混排」对它恒成立——必须额外要求可读性。
   */
  for (const seg of segs) {
    if (!seg) return false
    // 段内大小写混排 → base64 特征，立刻否决
    const hasUpper = /[A-Z]/.test(seg)
    const hasLower = /[a-z]/.test(seg)
    if (hasUpper && hasLower) return false
    // 段只允许字母数字组合（utf8mb4 = 字母/数字交替，真实命名形态）
    if (!/^[A-Za-z0-9]+$/.test(seg)) return false
    // 纯数字段直接接受（版本号 / 长度）
    if (/^\d+$/.test(seg)) continue

    /**
     * 纯 hex 段（`ABCDEF01` / `23456789`）不是「词」。
     *
     * 审计十二轮 P0：`ABCDEF01_23456789_ABCDEF01_23456789` 曾被判可读
     * （ABCDEF 含 A/E 元音，比例够），但它显然是 hex 分组而非命名。
     * 判据：段只由 hex 字符组成且长度 >= 4 → 不是词。
     */
    if (/^[0-9A-Fa-f]{4,}$/.test(seg)) return false

    // 字母段：按**数字边界**切成子段后逐个检查可读性。
    //
    // 审计十二轮 P0：旧实现先 `replace(/\d+/g,'')` 再判辅音堆，于是
    // `utf8mb4` → `utfmb`（tfmb 成 4 连辅音）被误判不可读。
    // 正确做法是 `utf` / `mb` 各自检查（真实命名里数字就是分隔符）。
    const alphaRuns = seg.split(/\d+/).filter(Boolean)
    if (!alphaRuns.length) return false
    for (const run of alphaRuns) {
      if (run.length < 2) return false
      /**
       * 极短段（<=3 字符）豁免元音要求。
       *
       * 真实命名里的缩写天然无元音：`utf8mb4` 的 `mb`（megabyte）、
       * `id`、`db`、`config` 缩写。要求它们含元音会把
       * `utf8mb4_unicode_520_ci_COLLATION` 整串误杀。
       * 安全性由其余段的元音判据保证（base32 的 `JBSW`/`Y3DP` 都是
       * 4+ 字符且无元音，仍会被拒）。
       */
      if (run.length <= 3) continue
      const vowels = (run.match(/[aeiouy]/gi) || []).length
      if (vowels / run.length < 0.2) return false
      // 3 连辅音堆不是自然语言词（base32 常见 JBSW / Y3DP）
      if (/[bcdfghjklmnpqrstvwxz]{3,}/i.test(run)) return false
    }
  }
  return true
}

/**
 * 是否像「人类命名的标识符」（常量名 / 排序规则名 / 驼峰符号）。
 *
 * 只用于 24~31 字符的**凭据语境**分支：那种情况下宁可少抹也不误杀。
 * 32 字符以上的主判定不使用它——实测会把真 AWS 密钥放过去。
 */
function looksLikeHumanIdentifier(s: string): boolean {
  // 必须含下划线，或明确的「小写→大写」驼峰边界。
  //
  // 审计十一轮 P0 二轮修正：不能接受「大写→小写」这种弱边界，
  // 随机 base64 里遍地都是（`aB3xK9mP`、`Qk9nUS13d`）。
  if (!/_/.test(s) && !/[a-z][A-Z]/.test(s)) return false

  const parts = s
    .split(/[_.-]/)
    .flatMap((p) =>
      p
        .replace(/([a-z])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .split(' '),
    )
    .filter(Boolean)
  if (parts.length < 2) return false

  return parts.every((p) => {
    // 1~4 位纯数字（版本号 / 长度：520、256、2）
    if (/^\d{1,4}$/.test(p)) return true

    // 纯字母词元：
    //   · 全大写缩写 <= 20 字符（COLLATION / TLS / GCM / AES）——但必须不是
    //     「元音占比极低」的随机串
    //   · 其余必须是真实词形：有元音、无 4 连辅音
    if (/^[A-Za-z]{1,24}$/.test(p)) {
      if (p.length <= 3) return true
      const vowels = (p.match(/[aeiouy]/gi) || []).length
      if (vowels === 0) return false
      if (/[bcdfghjklmnpqrstvwxz]{4,}/i.test(p)) return false
      // 元音占比 >= 20% 才算自然语言词（postgresql 20%，configuration 46%，
      // 随机串通常 < 15%）
      if (vowels / p.length < 0.2) return false
      // 全大写缩写例外：COLLATION(4/9=44%) 通过；AES(1/3) 由 <=3 兜住
      return true
    }

    // 字母 + 数字混合：只接受「短字母段 + 少量数字」的命名形态
    if (/^[A-Za-z0-9]{1,24}$/.test(p) && /\d/.test(p) && /[A-Za-z]/.test(p)) {
      if ((p.match(/\d/g) || []).length > 4) return false
      const alphaRuns = p.split(/\d+/).filter(Boolean)
      if (!alphaRuns.length) return false
      return alphaRuns.every((a) => a.length <= 3 || /[aeiouy]/i.test(a))
    }
    return false
  })
}

/**
 * 高熵判定。返回 true = 看起来像随机凭据，应脱敏。
 *
 * 判据顺序即正确性（三轮迭代的结论）：
 *   ① 路径/URL 优先 —— camelCase 目录名是合法路径
 *   ② 时间戳/版本/文件名/UUID 等结构形态
 *   ③ 摘要仅在有哈希语境时豁免；裸 hex 一律可疑
 *   ④ 平凡形态（纯数字/kebab/常量）
 *   ⑤ Shannon 熵 + 字符类
 */
function looksHighEntropy(s: string, contextBefore = '', contextAfter = ''): boolean {
  /**
   * 长度门槛 = 32，**不做短串高熵判定**（审计十一轮 P0 的结论）。
   *
   * 十轮曾把门槛降到 24 以覆盖 24 字符 base64，附加「三类字符齐全 + 熵」。
   * 实测净负收益：5 个真实技术标识符被永久抹除，其中
   * `utf8mb4_unicode_520_ci_COLLATION` 恰好 32 字符（落在边界外）、
   * 其余 4 个在 24~31 区间。try 了三种「形状判据」（字符类 / 词元元音比 /
   * 下划线分词），都无法把
   *   `CipherSuiteTLS_AES_256_GCM`（真标识符）
   *   `wJalrXUtnFEMI_K7MDENG_bPxRfiCYEXAMPLEKEY`（真 AWS 密钥）
   * 分开——两者都是「大写词元 + 数字 + 下划线」。这是信息论边界。
   *
   * 取舍依据：误杀是不可逆的（sanitizeForPersistence 写进 L2/wiki/L4 后
   * 原文永久丢失），漏检只影响 24~31 字符这一窄带且仍有其它规则兜底
   * （敏感键名赋值、provider 前缀、Bearer、JWT、DSN）。所以选择不误杀。
   *
   * 24~31 字符的裸串只在**凭据语境 + 无人类命名结构**时才脱敏——这条
   * 仍然保留，因为「token abcdefghijklmnopqrstuvwx」是明确的凭据用法。
   */
  if (s.length < 24) return false
  if (s.length < 32) {
    /**
     * 凭据语境判定必须同时看**候选串自身的标签前缀**。
     *
     * 审计十三轮 P0：候选串由 `[A-Za-z0-9+/=_-]{24,}` 提取，`_` 在字符类内，
     * 所以 `TOTP_JBSWY3DP...` 整串（含标签）是一个候选，`contextBefore`
     * 为空——词表检查在 `left` 上永远失败。实测三处根因里这一条最隐蔽。
     * 现在把候选串的前缀部分也并入语境文本。
     */
    const labelPrefix = /^([A-Za-z][A-Za-z0-9]*)[_-]/.exec(s)?.[1] ?? ''
    const contextText = contextBefore + ' ' + contextAfter + ' ' + labelPrefix
    if (!CREDENTIAL_CONTEXT.test(contextText)) return false

    /**
     * 审计十三轮 P0：**不再**用 looksLikeHumanIdentifier 豁免。
     *
     * 实测它对 base32 全线失效——`JBSWY3DPEHPK3PXPJBSWY3DP` 按数字边界
     * 切成 `JBSWY`/`DPEHPK`/… 后，`Y` 被当元音，于是判成「人类命名」。
     * 审计员实测过「删光形状豁免」的收益是「攻击样本 0/6 改善、真实内容
     * 少保留 1 个」，但那是在**没有**补词表、没有结构判据的前提下测的。
     * 补上这两项后形状豁免已无必要，且它会随编码形态失效——这正是
     * 「由值形状推断语义」的固有缺陷。
     *
     * 现在的判据只剩两条**不随编码变化**的：
     *   · 结构否决：字母里含 3 连辅音堆（自然语言词几乎不存在）
     *   · 熵兜底：>= 3.5（低于 base32 在小样本下的常见值）
     * 门槛严格限定在「凭据语境」内，裸标识符完全不受影响。
     */
    /**
     * 结构否决只检查**小写**字母的辅音堆。
     *
     * 全大写缩写天然含辅音堆（`TLS` / `GCM` / `AES` / `DVD`），把它们算进
     * 去会误杀 `CipherSuiteTLS_AES_256_GCM` 这类真实标识符。
     * 而 base32 在凭据语境下往往是**混排或全大写且与载荷连写**
     * （`JBSWY3DPEHPK3PXP`），其对小写段的判据在这类样本上不适用——
     * 因此对小写段用 3 连辅音，对全大写串改用「无分隔且长度长」的特征。
     */
    const lower = s.replace(/[^a-z]/g, '')
    const lowerConsonantRun = lower.length > 0 && /[bcdfghjklmnpqrstvwxz]{3}/.test(lower)
    // 全大写串：若整串（去掉标签前缀后）无 `_` 分隔且长度 >= 16，视为载荷
    const payloadBody = s.replace(/^[A-Za-z][A-Za-z0-9]*[_-]/, '')
    const uppercaseBlob = /^[A-Z0-9+/=]+$/.test(payloadBody) && payloadBody.length >= 16
    return lowerConsonantRun || uppercaseBlob || shannonEntropy(s) >= 3.5 || /[+/=]/.test(s)
  }

  if (looksLikePath(s)) return false
  if (looksLikeUrl(s)) return false
  if (looksLikeTimestamp(s)) return false
  if (looksLikeVersion(s)) return false
  if (looksLikeFilename(s)) return false
  if (/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(s)) return false
  if (/^[A-Za-z0-9_]+-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(s)) return false
  // 分组 hex（UUID 变体 / 带分隔的摘要）。
  //
  // 审计十轮 P0：旧条件 `^[a-f0-9]+(-[a-f0-9]+){2,}$` + 去横线 >=24 位
  // 是无条件放行，而 `sha512-<64hex>` 恰好完全匹配（'sha512' 本身是合法
  // hex 字符）→ `integrity=sha512-<64hex>` 整串漏检。
  // 现在要求分组**长度一致且 <= 16**（UUID/摘要分组特征），
  // 单段超长（如 sha512- 前缀 + 64 位值）不再算分组形态。
  if (/^[a-f0-9]+(-[a-f0-9]+){2,}$/i.test(s)) {
    const groups = s.split('-')
    const uniform = groups.every((g) => g.length === groups[0].length && g.length <= 16)
    if (uniform && s.replace(/-/g, '').length >= 24) return false
  }

  /**
   * 人类命名的技术标识符豁免（审计十一轮 P0，多轮收敛后的最终判据）。
   *
   * 只接受两类**强信号**形态：
   *   ① 纯大写常量名：`MAX_ALLOCATION_BUDGET_BYTES`
   *      —— 全部由 `[A-Z_0-9]` 组成、至少 2 个下划线分段、每段是
   *      全大写缩写或数字。真密钥不会只有大写字母与数字（base64 会混小写）。
   *   ② 点分标识符：`utf8mb4_unicode_520_ci_COLLATION` 这类虽不含点，
   *      但 `index-bundle-production.min.js` 含扩展名——由 looksLikeFilename
   *      在前面已处理。
   *
   * 刻意**不**接受「带下划线的大小写混排」（`wJalrXUtnFEMI_K7MDENG_…`
   * 就是这种形态，它是真 AWS 密钥）。这一条曾让我放过了 4 个真密钥。
   */
  /**
   * 凭据语境否决位（审计十二轮 P0，结构性修复）。
   *
   * 此前 `CREDENTIAL_CONTEXT` **只在 24~31 字符分支里求值**，32+ 主体走的是
   * 完全独立的判据链——`looksLikeUpperConstant` / `looksLikeReadableSegmented
   * Identifier` 从不看上下文。实测后果：
   *   · `the secret is ABCDEF01_23456789_ABCDEF01_23456789`   → 放行
   *   · `hmac key ABCDEF01_23456789_ABCDEF01_23456789`        → 放行
   *   · `prod_<32 随机载荷>` / `secret_<32 随机>` … 19/31 前缀形态放行
   * 而 `prod_` / `secret_` / `token_` 正是云厂商凭据的标准命名。
   *
   * 修法与 git-SHA 分支同构：把凭据判定提前成**否决位**，任何豁免都不得
   * 越过它。出现凭据词时一律按密钥处理，不管值长什么样。
   */
  /**
   * 凭据语境：**必须同时检查候选串自身的分段**。
   *
   * 审计十四轮 P2：与 R13 第三条根因同理——候选串正则 `[A-Za-z0-9+/=_-]{24,}`
   * 把整串 `production_cache_key_qk9mz2...` 当成一个候选，`contextBefore`
   * 为空。于是 `key` 虽然进了词表，在 `contextBefore` 里却永远匹配不到。
   * 修法：把候选串按 `_`/`-` 切开后的每个标识段也并入语境文本。
   */
  const ownSegments = s.split(/[_.-]/).filter(Boolean).join(' ')
  const credentialNearby = CREDENTIAL_CONTEXT.test(contextBefore + ' ' + contextAfter + ' ' + ownSegments)

  /**
   * 下划线分词的「可读词」标识符（审计十一轮引入，十二轮加否决位）。
   *
   * 用于救回 `utf8mb4_unicode_520_ci_COLLATION`（32 字符、三类字符齐全）。
   * 判据核心：**每段内部无大小写混排**——自然命名满足，base64 必然违反。
   *
   * 审计十二轮 P0 补充：仅靠「至少一段是可读词」会被
   * 「可读前缀 + 随机载荷」（`prod_kq8mz2xrpl4wv9nqr7ty4hdsx8kq2mzp3`）绕过。
   * 因此现在要求**每一段**都是可读词或纯数字，不允许出现「随机载荷段」。
   */
  if (!credentialNearby && looksLikeReadableSegmentedIdentifier(s)) return false

  /**
   * 凭据语境 + 结构异常 → **主动**判脏（审计十四轮 P2）。
   *
   * 此前 `credentialNearby` 只用于**否决豁免**，不会主动判定。于是
   *   `production_cache_key_qk9mz2xrpl4wv9nq`（37 字符）
   * 因为 classes 只有 2（全小写 + 数字，无大写）落在最后的
   * `classes>=3` 条件之外 → 放行，并端到端进 live。
   *
   * 判据：凭据语境下，只要含 >=4 字符的**无元音段**（随机载荷特征），
   * 就判定为凭据。真实技术标识符的每段都是可读词（含元音），不会命中。
   */
  if (credentialNearby) {
    const payloadSeg = s
      .split(/[_.-]/)
      .filter((x) => x.length >= 4)
      .some((x) => {
        const alpha = x.replace(/[^A-Za-z]/g, '')
        if (alpha.length < 4) return false
        const vowels = (alpha.match(/[aeiouy]/gi) || []).length
        // 无元音或元音占比 < 15% → 随机载荷
        return vowels / alpha.length < 0.15
      })
    if (payloadSeg) return true
  }

  // 摘要：只有处于哈希语境**且长度与算法匹配**才放行
  if (HASH_CONTEXT.test(contextBefore) && digestLengthMatches(contextBefore, s)) return false

  // SRI 形态，且必须长度匹配。
  //
  // 审计十轮 P0：旧实现下面这几条是**无条件** `return false`——
  // 任意以 `sha512-` 开头的随机串都被当摘要放行，`integrity=sha512-<64hex>`
  // 直接漏检。现在形态只解锁「按算法校验长度」的资格，长度不符仍脱敏。
  const sriAlgo = (text: string): string | null => {
    const m = /^(?:integrity=|h1=)?(sha512|sha384|sha256|sha224|sha1)-/i.exec(text)
    return m ? m[1].toLowerCase() : null
  }
  const sriValueLen = (text: string): number => {
    const dash = text.indexOf('-')
    return dash < 0 ? 0 : text.slice(dash + 1).length
  }
  // 候选串可能从标签中间开始（正则字符类不含 '='），因此容忍前缀缺失：
  //   · `integrity=sha512-<hex>`  → 候选从 'integrity' 起
  //   · `sha512-<hex>`            → 候选从 'sha512' 起
  //   · `<hex>`（被切成两半）      → 无算法可辨，走纯 hex 分支
  for (const probe of [s, s.replace(/^(?:md5|sha1|sha224|sha256|sha384|sha512|integrity|h1)=/i, '')]) {
    const algo = sriAlgo(probe)
    if (!algo) continue
    const len = sriValueLen(probe)
    if (DIGEST_HEX_LENGTHS[algo]?.includes(len)) return false
  }
  // `integrity=sha512-<hex>` 形态：算法藏在 '=' 之后，sriAlgo 只认 '^' 开头。
  // 单独再试一次「剥掉 integrity= 前缀后的完整 SRI」。
  {
    const m = /(?:^|[\s="'(])integrity=(sha512|sha384|sha256|sha224|sha1)-([A-Za-z0-9+/=]+)$/i.exec(s)
    if (m) {
      const lens = DIGEST_HEX_LENGTHS[m[1].toLowerCase()] ?? []
      if (lens.includes(m[2].length)) return false
    }
  }

  if (/^[0-9]+$/.test(s)) return false
  /**
   * 纯 hex 判定（审计九轮 P0）。
   *
   * hex 是 HMAC/AES/API secret 的规范表示，几何上与摘要无法区分，
   * 所以默认脱敏。但**40 位小写 hex 几乎只可能是 git SHA1**——
   * 那是开发场景高频内容，毁掉它会静默损坏提交记录
   * （实测「Fixed the outage by reverting <sha>」被抹）。
   *
   * 规则：40 位小写 hex → 视为 git SHA，保留；其余长度一律脱敏。
   * 必须在「纯小写」分支之前，否则熵约 3.9 会被 <4.2 阈值放行。
   */
  if (/^[0-9a-f]+$/i.test(s)) {
    /**
     * git SHA1 豁免必须**有 git 语境**（审计十轮 P0）。
     *
     * 上一版只要求「40 位小写 + 高熵 + 非周期」，于是
     *   `the deploy token is <40hex> for staging`
     * 这类散文描述里的密钥被当 commit id 放行，并端到端跑进 live 笔记。
     * 「裸的 40 位 hex」在几何上与 commit id 无法区分——所以判据不能只看
     * 值本身，必须看**上下文是否在谈 git**：
     *   ① 前后出现 git 语义词（commit / revert / merge / HEAD / checkout /
     *      branch / cherry-pick / bisect / diff / tag / parent …）
     *   ② 或处于代码引用形态（反引号 / `sha:` / `commit <sha>`）
     *   ③ 或整段文本就只有这 40 位（裸 SHA，无其它词）
     * 不满足任一条 → 按密钥脱敏。
     */
    const claim = /^[0-9a-f]{40}$/.test(s)
    // 凭据语境优先否决：`Session secret tag: <40hex>` 里的 "tag" 不是 git 语境
    const credential = CREDENTIAL_CONTEXT.test(contextBefore + ' ' + contextAfter)
    const gitContext = GIT_SHA_CONTEXT.test(contextBefore)
    const bareOnly = contextBefore.trim() === '' && contextAfter.trim() === ''
    if (claim && !credential && shannonEntropy(s) >= 3.5 && !isPeriodic(s) && (gitContext || bareOnly)) {
      return false
    }
    return true
  }
  /**
   * 全小写「平凡形态」放行，但必须有**人类可读性证据**。
   *
   * 审计十轮 P0（对抗语料）：旧条件只查字符集 + 熵 < 4.2，于是
   * `mzrxbhdkhxzznpdrzkmwshcbmlgrdpctrpfzwwdv`（40 位、无元音、H=3.96）
   * 被当普通标识符放行。真实技术标识符总含元音：
   *   configuration 46% / allocation 50% / context 29% / postgresql 20%
   * 而随机辅音串是 0%。以 15% 为界（留出 postgresql 这类边缘案例空间）。
   *
   * 同时限制「无元音」串不得靠短段规则绕过：整串元音比例 < 15% 时
   * 直接判定为凭据。
   */
  if (/^[a-z0-9._-]+$/.test(s)) {
    const vowelRatio = (s.match(/[aeiouy]/gi) || []).length / s.length
    if (vowelRatio < 0.15) return true // 辅音堆 = 随机串
    if (shannonEntropy(s) < 4.2) return false
  }
  /**
   * 全大写常量的平凡形态判定（审计十二轮 P0）。
   *
   * base32（RFC 4648，TOTP/HOTP 种子的标准编码）天然只有大写 A-Z 与 2-7，
   * 字母表里没有任何小写字符，熵常在 3.3~3.9。旧条件
   * `^[A-Z_]+$ + H<4.2 → 放行` 让它整类漏检（实测 60/60），加 `TOTP_` /
   * `SECRET_` 前缀后仍一路进 live。
   *
   * 现在的判据是**双向**的，不是只「放行」：
   *   · 可读（元音 >= 20%、无 4 连辅音堆）→ 放行（MAX_ALLOCATION_BUDGET_BYTES）
   *   · 不可读（base32/随机大写）→ **主动判定为凭据**
   * 之前只写「放行」分支，不可读时会掉到最后的 `classes>=3` 条件，
   * 而全大写串 classes 只有 1，于是 return false（不脱敏）——漏检。
   */
  if (/^[A-Z0-9_]+$/.test(s)) {
    /**
     * hex 分组形态（`ABCDEF01_23456789_...`）不是常量名。
     *
     * 审计十二轮 P0：它的字母 `ABCDEF` 恰含 A/E 元音，元音比 33% 达标，
     * 于是被当可读常量放行——但这是**分组 hex 密钥**的标准写法，
     * 与 `KEY_<40 位 hex>` 同类。判据：任一分段是纯 hex 且长度 >= 4。
     */
    const segs = s.split('_').filter(Boolean)
    if (segs.length >= 2 && segs.some((x) => /^[0-9A-Fa-f]{4,}$/.test(x))) return true

    const letters = s.replace(/[^A-Z]/g, '')
    if (letters.length >= 4) {
      const vowels = (letters.match(/[AEIOUY]/g) || []).length
      /**
       * 辅音堆按**下划线分段**判断，不是整串拼接（审计十四轮 P2）。
       *
       * 拼掉下划线后 `DEFAULT_THRESHOLD_RATIO_CONSTANT` 会得到
       * `...THRESHOLDRATIO...`，其中 `THRS` 是 4 连辅音 → 整串被判不可读
       * → 误杀一个合法常量名（实测 32 字符）。
       * 而每个真实单词单独看都没问题（`THRESHOLD` 的辅音串最长 3）。
       *
       * 分段判断同时保留了 base32 的检出能力：`JBSWY3DPEHPK3PXP...`
       * 单段内就含 `JBSWY` / `Y3DP` 这类 4 连辅音堆。
       */
      const hasConsonantCluster = segs.some((seg) => {
        const alpha = seg.replace(/[^A-Z]/g, '')
        return alpha.length >= 4 && /[BCDFGHJKLMNPQRSTVWXZ]{4,}/.test(alpha)
      })
      const readable = vowels / letters.length >= 0.2 && !hasConsonantCluster
      if (readable) return shannonEntropy(s) >= 4.2 // 可读但不平凡 → 仍按高熵处理
      return true // 不可读的大写串 = base32/随机凭据
    }
    // 字母太少（如 `A1_B2_C3`）：无信息量，放行
    return false
  }

  const entropy = shannonEntropy(s)
  const classes = [/[A-Z]/.test(s), /[a-z]/.test(s), /[0-9]/.test(s)].filter(Boolean).length
  if (classes >= 3 && entropy >= 3.5) return true
  if (/[+/=]/.test(s) && classes >= 2 && entropy >= 3.8) return true
  return false
}

/**
 * 脱敏高熵串。
 *
 * 不能用「含分隔符就放行」——base64 含 '/' 与 '+'。所有放行判断都在
 * looksHighEntropy 的结构白名单里，且路径判定优先于任何 base64 推断。
 */
function redactHighEntropy(text: string): string {
  return text.replace(/[A-Za-z0-9+/=_-]{24,}/g, (candidate: string, offset: number) => {
    const left = text.slice(Math.max(0, offset - 32), offset)
    // 候选串左侧同属一个 URL/路径（中间无空白）时，说明它是被截断的尾部。
    //
    // 审计十轮 P0：查询串里的值不是路径。`?state=<40hex>` / `&token=<hex>`
    // 是典型的凭据位置，绝不能因为「粘在 URL 后面」就放行。
    const leftLooksUrl = /[a-z][a-z0-9+.-]*:\/\/\S*$/i.test(left)
    const afterQuery = /[?&][A-Za-z0-9_.-]*=?\S*$/.test(left)
    const gluedToUrl = !afterQuery && (leftLooksUrl || /\/\S*$/.test(left))

    // `=` 在候选字符类内，会把 `key=<40hex>` 的标签一起吞进来，稀释熵与
    // 字符类计数 → 低熵 hex 密钥逃检（审计十轮 P0）。剥标签后判值本体。
    //
    // 例外：URL 查询串里的 `state=<hex>` / `token=<hex>` 是凭据位置，
    // 剥标签只用于定位值本体，不以「值不像密钥」为由放过整串——
    // 查询串的值必须无条件脱敏。
    const labelled = /^([A-Za-z_][A-Za-z0-9_.-]{0,30})=([A-Za-z0-9+/_-]{16,})$/.exec(candidate)
    if (labelled) {
      const [, label, value] = labelled
      if (leftLooksUrl || afterQuery) return `${label}=${REDACTED}`
      if (looksHighEntropy(value, left + label + '=')) return `${label}=${REDACTED}`
      return candidate
    }

    // URL / 路径的尾段不按独立凭据判定：`https://github.com/r-ayin/dsh-context-os
    // /blob/main/README.md` 的候选串不含 scheme，looksLikeUrl 失效，
    // 会误杀 README.md（审计十轮 P0 误杀 7/28）。
    if (gluedToUrl && looksLikePathTail(candidate)) return candidate

    const right = text.slice(offset + candidate.length, offset + candidate.length + 32)
    if (!looksHighEntropy(candidate, left, right)) return candidate
    return REDACTED
  })
}

/**
 * 判断一段是否是 URL/路径的合法尾段。
 *
 * 与 looksLikePath 的区别：这里没有开头的 `/` 或盘符，只剩
 * `github.com/...`、`blob/main/README.md`、`deployments` 这类形态。
 */
function looksLikePathTail(s: string): boolean {
  if (/[+=]/.test(s)) return false
  const segs = s.split('/').filter(Boolean)
  if (!segs.length) return false

  const allWords: string[] = []
  for (const raw of segs) {
    if (shannonEntropy(raw) >= 4.0) return false
    // 域名段：含点，各标签都是短串
    if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(raw)) {
      if (!raw.split('.').every((p) => p.length <= 24)) return false
      allWords.push(...raw.split('.').filter((p) => p.length >= 4))
      continue
    }
    const parts = segmentToWords(raw)
    if (!parts) return false
    allWords.push(...parts)
  }
  // 实质词判定同样放在整串层面（同 looksLikePath.pathIsHuman）。
  return allWords.some((p) => p.length >= 4 && /[aeiouy]/i.test(p))
}

/**
 * 对任意文本做全量脱敏。
 *
 * @param text 待脱敏文本
 * @returns 脱敏后文本（幂等：重复调用结果稳定）
 */
export function redactSecrets(text: string): string {
  if (!text) return text
  let out = text
  for (const rule of RULES) {
    out = typeof rule.replace === 'string'
      ? out.replace(rule.pattern, rule.replace)
      : out.replace(rule.pattern, rule.replace as any)
  }
  out = redactHighEntropy(out)
  return out
}

/** 扫描文本是否仍残留疑似密钥（用于 Dreaming 提交前的硬门禁）。 */
export function containsSecret(text: string): boolean {
  if (!text) return false
  for (const rule of RULES) {
    // 重置 lastIndex（部分规则带 g 标志）
    rule.pattern.lastIndex = 0
    if (rule.pattern.test(text)) {
      rule.pattern.lastIndex = 0
      return true
    }
    rule.pattern.lastIndex = 0
  }
  return false
}

/** 脱敏后仍检出残留 → 返回检出项名称列表（空数组表示干净）。 */
export function findSecretFindings(text: string): string[] {
  if (!text) return []
  const hits: string[] = []
  for (const rule of RULES) {
    rule.pattern.lastIndex = 0
    if (rule.pattern.test(text)) hits.push(rule.name)
    rule.pattern.lastIndex = 0
  }
  return hits
}

/**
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

// ───────────── L4 预算（与 dsh-memory-index/src/l4.ts 同语义） ─────────────

export const L4_MAX_LINES = 100
export const L4_MAX_BYTES = 4096

export interface L4Status {
  ok: boolean
  lines: number
  bytes: number
  violations: string[]
}

export function checkL4Budget(content: string, opts?: { maxLines?: number; maxBytes?: number }): L4Status {
  const maxLines = opts?.maxLines ?? L4_MAX_LINES
  const maxBytes = opts?.maxBytes ?? L4_MAX_BYTES
  // 审计四轮 P1：尾部换行不该算作一行——大多数编辑器与
  // mergeIndexPreservingProse 都以换行结尾，用 split().length 会让
  // 100 条目 + 尾换行 = 101，被自己的门禁拒绝。这里按非空行计数。
  const lines = content
    ? content.split(String.fromCharCode(10)).filter((l) => l.trim() !== '').length
    : 0
  const bytes = Buffer.byteLength(content || '', 'utf8')
  const violations: string[] = []
  if (lines > maxLines) violations.push(`lines ${lines} > ${maxLines}`)
  if (bytes > maxBytes) violations.push(`bytes ${bytes} > ${maxBytes}`)
  return { ok: violations.length === 0, lines, bytes, violations }
}

export interface IndexLine {
  topic: string
  invariant: string
  target: string
}

export function parseIndex(content: string): IndexLine[] {
  const out: IndexLine[] = []
  for (const line of content.split('\n')) {
    const t = line.trim()
    if (!t.startsWith('-')) continue
    const m = /^-\s*\[([^\]]+)\]\s*(.*?)\s*(?:->|→)\s*(\S+)\s*$/.exec(t)
    if (!m) continue
    out.push({ topic: m[1].trim(), invariant: m[2].trim(), target: m[3].trim() })
  }
  return out
}

export function serializeIndex(entries: IndexLine[], header?: string): string {
  const lines: string[] = []
  if (header) lines.push(header)
  for (const e of entries) lines.push(`- [${e.topic}] ${e.invariant} -> ${e.target}`)
  return lines.join('\n')
}

// ───────────── L2 frontmatter 序列化（与 dsh-memory-index/src/l2.ts 同语义） ─────────────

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

/**
 * 合并索引条目，**保留人类写的非条目行**。
 *
 * 审计三轮 P1 实测：`parseIndex → serializeIndex` 会把 `# Memory Index` 表头
 * 和尾部的说明文字统统丢弃——那是运维可见的记忆表，属于内容静默丢失。
 *
 * 策略：
 *   · 原文件里的非条目行（注释/标题/空行/说明）按原位置保留
 *   · 条目行按 topic 去重合并（新条目追加到条目区末尾）
 *   · 若原文件没有条目区，则把条目插在最后一个非条目行之后
 */
export function mergeIndexPreservingProse(
  existingContent: string,
  newEntries: { topic: string; invariant: string; target: string }[],
): string {
  const lines = existingContent ? existingContent.split(String.fromCharCode(10)) : []
  const entryRe = /^-\s*\[([^\]]+)\]\s*(.*?)\s*(?:->|→)\s*(\S+)\s*$/

  const seen = new Set<string>()
  const proseBefore: string[] = []
  const proseAfter: string[] = []
  const keptEntries: string[] = []
  let lastEntryIdx = -1

  for (const line of lines) {
    const m = entryRe.exec(line.trim())
    if (m) {
      const topic = m[1].trim()
      if (!seen.has(topic)) {
        seen.add(topic)
        keptEntries.push(line.trim())
        lastEntryIdx = keptEntries.length - 1
      }
      continue
    }
    // 非条目行：按「是否出现在最后一个条目之后」分成前后两段
    if (keptEntries.length === 0) proseBefore.push(line)
    else if (lastEntryIdx >= 0 && proseAfter.length === 0 && line.trim() === '') proseAfter.push(line)
    else proseAfter.push(line)
  }

  // 追加新条目（按 topic 去重）
  for (const e of newEntries) {
    if (seen.has(e.topic)) continue
    seen.add(e.topic)
    keptEntries.push(`- [${e.topic}] ${e.invariant} -> ${e.target}`)
    // 新条目的「位置锚」保持在条目区末尾
  }

  const parts: string[] = []
  if (proseBefore.length) parts.push(...proseBefore)
  if (keptEntries.length) {
    // 若 proseBefore 末尾不是空行且有条目，补一个空行分隔
    if (parts.length && parts[parts.length - 1].trim() !== '') parts.push('')
    parts.push(...keptEntries)
  }
  if (proseAfter.length) {
    if (keptEntries.length && proseAfter[0].trim() !== '') parts.push('')
    parts.push(...proseAfter)
  }
  return parts.join(String.fromCharCode(10))
}

/**
 * 索引条目瘦身（consolidation）。
 *
 * 审计四轮 P1：`checkL4Budget` 超限时错误信息要求「先合并/裁剪」，但**没有
 * 任何实现**——于是一个满索引会让做梦永久失败（100 条 + 尾换行 = 101 行，
 * 直接被自己的门禁拒绝）。
 *
 * 这里提供确定性的降级策略：
 *   1. 按 target 是否仍然存在给条目打分（悬空指针优先淘汰）
 *   2. 同 topic 的多条合并为一条（保留最短的不变式描述）
 *   3. 仍超限时按「最久未更新」淘汰——但**永远保留**最近 add 的那批
 *
 * @returns 新的条目数组 + 被淘汰的说明（写进做梦报告，便于审计）
 */
export function consolidateIndexEntries<T extends { topic: string; invariant: string; target: string }>(
  entries: T[],
  opts: {
    maxLines: number
    maxBytes: number
    /** 判定 target 是否仍存在（悬空指针优先淘汰）。 */
    targetExists?: (target: string) => boolean
    /** 散文基线（参与真实字节计量，避免"只看条目"的假合规）。 */
    proseBase?: string
    /** 渲染单条为一行文本（用于精确计量字节）。 */
    render: (e: T) => string
  },
): { entries: T[]; evicted: string[] } {
  const evicted: string[] = []
  let current = [...entries]

  // 审计六轮 P1：旧实现只计条目，不计散文 base，于是「散文本身超限」
  // 会被判为 fits，合并后依然超限 → 永久死锁。
  const proseBase = String(opts.proseBase ?? '')
  const measure = (list: T[]): { lines: number; bytes: number } => {
    const rendered = list.map(opts.render)
    const body = rendered.join(String.fromCharCode(10))
    const merged = proseBase ? (proseBase + String.fromCharCode(10) + body) : body
    return {
      lines: merged.split(String.fromCharCode(10)).filter((l) => l.trim()).length,
      bytes: Buffer.byteLength(merged, 'utf8'),
    }
  }

  const fits = (list: T[]): boolean => {
    const m = measure(list)
    return m.lines <= opts.maxLines && m.bytes <= opts.maxBytes
  }

  if (fits(current)) return { entries: current, evicted }

  // ① 淘汰悬空指针（target 不存在）——但**保底**留下最后 MIN_KEEP 条。
  // 审计四轮补充：如果所有 target 都悬空（例如 wiki 被外部清空），
  // 全量淘汰会把 100 条索引砍成 0，等于把「降级」做成「清空」。
  // 索引本身仍是有价值的路由表，必须保留最近添加的一批。
  const MIN_KEEP = 10
  if (opts.targetExists) {
    const alive: T[] = []
    const dangling: T[] = []
    for (const e of current) {
      if (opts.targetExists(e.target)) alive.push(e)
      else dangling.push(e)
    }
    // 悬空项按「最旧优先淘汰」，直到满足预算或只剩 MIN_KEEP
    const candidates = [...alive]
    for (let i = dangling.length - 1; i >= 0 && candidates.length < Math.min(MIN_KEEP, current.length); i--) {
      candidates.push(dangling[i])
    }
    for (const d of dangling) {
      if (!candidates.includes(d)) evicted.push(`${d.topic}: dangling target ${d.target}`)
    }
    current = candidates
    if (fits(current)) return { entries: current, evicted }
  }

  // ② 同 topic 合并（保留最后出现的那条，通常是更新的）
  const byTopic = new Map<string, T>()
  for (const e of current) byTopic.set(e.topic, e)
  const deduped = [...byTopic.values()]
  if (deduped.length < current.length) {
    evicted.push(`merged ${current.length - deduped.length} duplicate topic(s)`)
    current = deduped
    if (fits(current)) return { entries: current, evicted }
  }

  // ③ 从最旧开始淘汰（数组前面的更旧）。
  //    审计五轮 P1：旧版无条件保留最后 keepTail 条，于是「10 条 × 594 字节」
  //    仍然 5939 > 4096，fits 依旧 false → 做梦永久失败。
  //    现在地板是**尺寸感知**的：先降到 1 条，仍超就截断不变式文本。
  while (!fits(current) && current.length > 1) {
    const dropped = current.shift()
    if (dropped) evicted.push(`${dropped.topic}: evicted (oldest)`)
  }

  // ④ 最后手段：单条仍超限 → 按预算截断 invariant 文本
  if (!fits(current) && current.length === 1) {
    const only = current[0]
    const rendered = opts.render(only)
    let invariant = String((only as any).invariant ?? '')
    let candidate = only
    let guard = 0
    while (!fits([candidate]) && guard++ < 40) {
      const excess = measure([candidate]).bytes - opts.maxBytes
      if (excess <= 0 && measure([candidate]).lines <= opts.maxLines) break
      const cut = Math.max(8, Math.ceil(invariant.length / 4) + Math.max(0, excess) / 2)
      invariant = invariant.slice(0, Math.max(0, invariant.length - cut))
      // 审计六轮 P1：topic 与 target 也要能截断——它们同样可能超长，
      // 只截 invariant 会让「6000 字符的 topic」永远放不下。
      const topic = String((only as any).topic ?? '').slice(0, 200)
      const target = String((only as any).target ?? '').slice(0, 300)
      candidate = { ...(only as any), invariant, topic, target } as T
      evicted.push(`${(only as any).topic}: invariant truncated to fit byte budget`)
    }
    current = [candidate]
  }

  return { entries: current, evicted }
}
