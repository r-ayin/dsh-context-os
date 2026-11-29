// 把各子包 node_modules 里的 dsh 依赖软链重指到本机真实安装。
//
// 为什么需要：仓库里各子包的 node_modules/<pkg> 软链曾指向 Linux 的
// /root/dsh-install（在 WSL 里构建时生成的），Windows 上全部断链，
// tsc 找不到 @deepseek-ai/* 类型。本脚本按当前平台重建这些链接。
//
// 用法：node scripts/relink-deps.mjs
//       可用 DSH_INSTALL 环境变量指定 dsh 安装根目录（默认按平台探测）。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))

/** dsh 安装根（其下应有 node_modules/@deepseek-ai/*）。 */
const DSH = (() => {
  if (process.env.DSH_INSTALL) return path.join(process.env.DSH_INSTALL, 'node_modules')
  const candidates = [
    // Windows 全局 npm
    path.join(process.env.APPDATA ?? path.join(os.homedir(), 'AppData/Roaming'), 'npm/node_modules/@deepseek-ai/dsh/node_modules'),
    // POSIX 全局 npm
    '/usr/local/lib/node_modules/@deepseek-ai/dsh/node_modules',
  ]
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, '@deepseek-ai'))) return c
  }
  return candidates[0]
})()

const LAYOUT = {
  '@deepseek-ai/cordis': '@deepseek-ai/cordis',
  '@deepseek-ai/schemastery': '@deepseek-ai/schemastery',
  '@deepseek-ai/dsh-tools': '@deepseek-ai/dsh-tools',
  '@deepseek-ai/dsh-llm': '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-system-prompt': '@deepseek-ai/dsh-system-prompt',
  '@deepseek-ai/dsh-agent': '@deepseek-ai/dsh-agent',
  '@deepseek-ai/dsh-session': '@deepseek-ai/dsh-session',
  '@types/node': '@types/node',
}

const link = (target, dest) => {
  fs.rmSync(dest, { recursive: true, force: true })
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.symlinkSync(target, dest, process.platform === 'win32' ? 'junction' : 'dir')
}

let n = 0
for (const pkg of fs.readdirSync(ROOT)) {
  if (!pkg.startsWith('dsh-')) continue
  const nm = path.join(ROOT, pkg, 'node_modules')
  if (!fs.existsSync(nm)) continue
  for (const [name, rel] of Object.entries(LAYOUT)) {
    const target = path.join(DSH, rel)
    if (!fs.existsSync(target)) {
      console.log(`skip ${pkg}/${name} (missing ${target})`)
      continue
    }
    link(target, path.join(nm, name))
    n++
  }
}
console.log(`relinked ${n} entries against ${DSH}`)
