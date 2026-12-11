/**
 * 分类目录与姿势目录的契约测试。
 *
 * 分类是商品库、飞书机器人、视频创作三处共用的数据契约：
 * - 一级分类 value/label 必须和后端 BOT_CATEGORIES、前端 categories.ts 一致；
 * - 每个一级分类都要有品类 prompt，否则脚本会静默回落到「通用」；
 * - 姿势目录必须能分页读出来，视频创作页的「人物上身图」依赖它。
 *
 * 运行：npm run build && npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivp-category-'))
process.env.DATA_DIR = tmpDir

const { BOT_CATEGORIES } = await import('../dist/services/feishu-bots.js')
const { CATEGORY_PROMPTS, categoryPrompt } = await import('../dist/modules/prompts/index.js')
const { listPoseReferences } = await import('../dist/modules/workflows/index.js')

const EXPECTED = [
  ['apparel', '服饰'],
  ['shoes_bags', '鞋包'],
  ['beauty', '美妆'],
  ['accessories', '饰品'],
  ['digital', '数码'],
  ['appliance', '家电'],
  ['home', '家居'],
  ['food', '食品'],
  ['daily', '日用品'],
  ['other', '其他'],
]

test('一级分类白名单：value / label / 顺序固定，商品库和机器人不会再分叉', () => {
  assert.deepEqual(BOT_CATEGORIES.map((c) => [c.value, c.label]), EXPECTED)
})

test('每个一级分类都有品类提示词，label 与分类白名单一致', () => {
  for (const [value, label] of EXPECTED) {
    const prompt = CATEGORY_PROMPTS[value]
    assert.ok(prompt, `缺少 ${value} 的品类提示词`)
    assert.equal(prompt.label, label, `${value} 的 label 与分类白名单不一致`)
    assert.ok(prompt.prompt.trim().length > 20, `${value} 的提示词不能为空`)
  }
})

test('品类提示词同时接受英文键和商品库里的中文标签', () => {
  assert.match(categoryPrompt('apparel'), /服饰品类深度脚本/)
  assert.match(categoryPrompt('服饰'), /服饰品类深度脚本/)
  assert.match(categoryPrompt('不存在的分类'), /通用带货深度脚本/)
})

test('姿势目录能分页读出：总数、分类、正面图字段齐全', () => {
  const page = listPoseReferences({ page: 1, pageSize: 3 })
  assert.equal(page.total, 233, '姿势总数应与 catalog.json 的 pose 条目一致')
  assert.equal(page.list.length, 3)
  assert.ok(page.categories.length > 0)
  for (const item of page.list) {
    assert.ok(item.id && item.code && item.name)
    assert.ok(item.category && item.categoryLabel)
    assert.match(item.thumb, /^\/pose-costume\/media\/pose\//)
    assert.match(item.url, /^\/pose-costume\/media\/pose\//)
  }
})
