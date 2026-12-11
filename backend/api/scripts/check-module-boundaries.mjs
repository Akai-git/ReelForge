/**
 * 模块边界检查（单进程模块化）。
 *
 * 这不是完整的架构守护，只挡住最容易回退的几类：
 * - routes 重新直接依赖 services 里的旧 AI/任务/ffmpeg/提示词实现
 * - ai/media/prompts 反向依赖 services
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../src/', import.meta.url))

const rules = [
  {
    dir: 'routes',
    label: 'routes 只能通过 modules/* 使用 AI/任务/媒体/提示词/数据',
    pattern: /from\s+['"]\.\.\/services\/(adapters|tasks|ffmpeg|scripts|models|modelAuth|image-model-policy|voice-clone|pipeline-factory|types|entities|product-import|openMediaCrawl)(\/|\.)/,
  },
  {
    dir: 'modules',
    label: 'modules/* 不能反向依赖 services/*',
    pattern: /from\s+['"](?:\.\.\/)+services\//,
  },
]

function walk(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    if (name.startsWith('._')) continue
    const full = join(dir, name)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else if (name.endsWith('.ts')) out.push(full)
  }
  return out
}

let failed = false
for (const rule of rules) {
  const dir = join(root, rule.dir)
  for (const file of walk(dir)) {
    const text = readFileSync(file, 'utf8')
    if (rule.pattern.test(text)) {
      failed = true
      console.error(`[module-boundary] ${relative(root, file)}: ${rule.label}`)
    }
  }
}

if (failed) process.exit(1)
console.log('[module-boundary] ok')
