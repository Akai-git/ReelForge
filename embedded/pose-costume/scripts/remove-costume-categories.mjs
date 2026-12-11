/**
 * 从角色参考库移除指定服装分类（索引条目 + 本地图片）。
 *
 * 用法：
 *   node scripts/remove-costume-categories.mjs            # 预览（dry-run，只统计不删）
 *   node scripts/remove-costume-categories.mjs --apply    # 真正执行删除
 *
 * 默认目标分类见 TARGET_CATEGORY_IDS，可用 --cats=id1,id2 覆盖。
 * 会先校验「待删图片是否被保留条目共用」，有共用立即中止，避免误删。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CATALOG = path.join(ROOT, 'public/data/catalog.json')
const MEDIA = path.join(ROOT, 'media')

const argCats = process.argv.find((a) => a.startsWith('--cats='))
const TARGET_CATEGORY_IDS = argCats
  ? argCats.slice('--cats='.length).split(',').filter(Boolean)
  : ['party', 'swimwear', 'expressive-outfits', 'shisei']
const APPLY = process.argv.includes('--apply')

const catalog = JSON.parse(fs.readFileSync(CATALOG, 'utf8'))
const targets = new Set(TARGET_CATEGORY_IDS)

const isTarget = (item) => item.kind === 'costume' && targets.has(item.category?.id)
const delItems = catalog.items.filter(isTarget)
const keepItems = catalog.items.filter((i) => !isTarget(i))

const urlsOf = (items) => {
  const set = new Set()
  for (const item of items) {
    for (const v of item.variants || []) {
      for (const u of [v.thumbnail, v.image, v.original, v.depth?.original].filter(Boolean)) {
        set.add(u)
      }
    }
  }
  return set
}
const delUrls = urlsOf(delItems)
const keepUrls = urlsOf(keepItems)
const shared = [...delUrls].filter((u) => keepUrls.has(u))
if (shared.length) {
  console.error(`中止：${shared.length} 张图片被保留条目共用，不能删除。样例：\n${shared.slice(0, 5).join('\n')}`)
  process.exit(1)
}

const poses = keepItems.filter((i) => i.kind === 'pose')
const costumes = keepItems.filter((i) => i.kind === 'costume')
const characters = keepItems.filter((i) => i.kind === 'character')
const nextStats = {
  poseGroups: poses.length,
  poseImages: poses.reduce((s, i) => s + (i.variants?.length || 0), 0),
  costumes: costumes.length,
  characters: characters.length,
  references: keepItems.length,
  images: keepItems.reduce((s, i) => s + (i.variants?.length || 0), 0),
}

// 各分类计数
const perCat = {}
for (const item of delItems) {
  const key = `${item.category?.id}(${item.category?.zh || ''})`
  perCat[key] = (perCat[key] || 0) + 1
}
let fileExist = 0
for (const u of delUrls) {
  const p = path.join(MEDIA, u.replace(/^\/pose-costume\/media\//, ''))
  if (fs.existsSync(p)) fileExist++
}

console.log('目标分类:', TARGET_CATEGORY_IDS.join(', '))
console.log('待删条目:', delItems.length, JSON.stringify(perCat))
console.log('待删唯一图片:', delUrls.size, '本地实际存在:', fileExist)
console.log('与保留条目共用:', shared.length)
console.log('统计变化:', JSON.stringify(catalog.stats), '->', JSON.stringify(nextStats))

if (!APPLY) {
  console.log('\n[预览模式] 未做任何改动。确认无误后加 --apply 执行。')
  process.exit(0)
}

// 重算 mediaCounts
const mediaCounts = {}
for (const u of keepUrls) {
  const m = u.match(/^\/pose-costume\/media\/([^/]+)\//)
  if (m) mediaCounts[m[1]] = (mediaCounts[m[1]] || 0) + 1
}

catalog.items = keepItems
catalog.stats = nextStats
catalog.meta = {
  ...catalog.meta,
  removedCostumeCategories: [...new Set([...(catalog.meta.removedCostumeCategories || []), ...TARGET_CATEGORY_IDS])],
  lastRemovedAt: new Date().toISOString(),
  mediaCounts,
  sha256: createHash('sha256').update(JSON.stringify(keepItems)).digest('hex'),
}
fs.writeFileSync(CATALOG, JSON.stringify(catalog))
console.log('\n[已更新] 索引:', CATALOG)

let removed = 0
for (const u of delUrls) {
  const p = path.join(MEDIA, u.replace(/^\/pose-costume\/media\//, ''))
  if (fs.existsSync(p)) {
    fs.unlinkSync(p)
    removed++
  }
}
console.log('[已删除] 图片文件:', removed)
