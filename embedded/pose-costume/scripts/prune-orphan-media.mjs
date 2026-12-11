/**
 * 删除 media/ 下不再被 catalog.json 引用的孤儿图片。
 * 用法：node scripts/prune-costume-orphans.mjs [--apply]
 * 默认预览；加 --apply 才真正删除。
 *
 * 用于分类删除后清理残留图片：catalog 清洗后，仍留在 media 里
 * 但没有任何条目引用的图片即为孤儿。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CATALOG = path.join(ROOT, 'public/data/catalog.json')
const MEDIA = path.join(ROOT, 'media')
const APPLY = process.argv.includes('--apply')

const catalog = JSON.parse(fs.readFileSync(CATALOG, 'utf8'))
const used = new Set()
for (const item of catalog.items) {
  for (const v of item.variants || []) {
    for (const u of [v.thumbnail, v.image, v.original, v.depth?.original].filter(Boolean)) {
      used.add(u)
    }
  }
}

const walk = (dir, out = []) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}
const files = walk(MEDIA)

// media/costume/covers/AUT-0001.webp -> /pose-costume/media/costume/covers/AUT-0001.webp
const urlOf = (abs) => '/pose-costume/' + path.relative(ROOT, abs).split(path.sep).join('/')

const orphans = files.filter((p) => {
  const name = path.basename(p)
  if (name === '.DS_Store') return true
  return !used.has(urlOf(p))
})

const prefix = (name) => name.replace(/[0-9].*$/, '').replace(/\.(webp|png|jpg)$/, '')
const groups = {}
for (const p of orphans) {
  const k = prefix(path.basename(p))
  groups[k] = (groups[k] || 0) + 1
}
console.log('catalog 引用图片 URL:', used.size)
console.log('media 文件总数:', files.length)
console.log('孤儿文件（将删除）:', orphans.length)
console.log('孤儿前缀分布:', JSON.stringify(groups, null, 2))
console.log('样例:', orphans.slice(0, 6))

if (!APPLY) {
  console.log('\n[预览模式] 未删除。加 --apply 执行。')
  process.exit(0)
}
let removed = 0
for (const p of orphans) {
  fs.unlinkSync(p)
  removed++
}
console.log('\n[已删除] 孤儿图片:', removed)
