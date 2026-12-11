/**
 * 商品库 Excel 导入：表头映射 + 行解析 + 去重键。
 *
 * 背景：商品库不再做 1688 采集，选品走「后台批量导出 → 导入 Excel」。
 * 一份真实导出（60 行 14 列，含浮动主图、13 位商品 ID、顿号分隔的多值列）
 * 最容易踩的坑都固化在这里：主图列是空文本、图片地址在「主图链接」列、
 * 价格带 ¥、回头率带 %、同一商品分享链接带一堆 query。
 * 运行：cd backend/api && npm run build && npm test
 */
import './_isolate-data-dir.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'

const { readXlsx } = await import('../dist/services/xlsx-reader.js')
const {
  assertProductHeader,
  buildFieldIndex,
  parseProductRows,
  parseMoney,
  parsePercent,
  productDedupeKey,
  splitMulti,
  normalizeHeader,
} = await import('../dist/modules/analysis/index.js')

const SAMPLE_FILE = '/Users/kai/Downloads/批量导出_20261207_182337.xlsx'

test('表头归一：大小写/空白/尾部冒号都不影响匹配', () => {
  assert.equal(normalizeHeader(' 商品 ID ：'), '商品id')
  assert.equal(normalizeHeader('商品\u3000名称'), '商品名称')
})

test('真实导出文件：全部解析成商品，字段落到正确列', { skip: !existsSync(SAMPLE_FILE) && '本机没有这份样例文件' }, () => {
  const [sheet] = readXlsx(readFileSync(SAMPLE_FILE), { firstOnly: true })
  assert.equal(sheet.name, '商品列表')
  const index = assertProductHeader(sheet.rows[0])
  const { drafts, skipped } = parseProductRows(sheet.rows.slice(1), index)

  // 这份文件是用户从后台重新导出的，行数会变（60 → 61 …）：只断言「不低于 60 行且全部能解析」，
  // 写死行数会让每次重新导出都红一次，掩盖真正的解析错误。
  assert.ok(drafts.length >= 60, `只解析出 ${drafts.length} 行，样例文件应有 60 行以上`)
  assert.equal(skipped.length, 0)

  const first = drafts[0]
  assert.equal(first.name, '大包包包女春夏2026新款女包斜挎包百搭真皮单肩大容量通勤水桶包')
  assert.equal(first.productId, '740212855215')
  assert.equal(first.price, 115)
  // 主图取自「主图链接」而不是空的浮动图列
  assert.match(first.images[0], /^https:\/\/cbu01\.alicdn\.com\//)
  assert.equal(first.platform, '1688')
  assert.deepEqual(first.tags, ['48H晚揽必赔', '7天无理由', '先采后付'])
  assert.equal(first.shopName, '广州强士利皮具制品有限公司')
  assert.equal(first.repeatRate, 45)
  assert.equal(first.shopAge, '16年')
})

test('列名换成「宝贝标题 / 宝贝ID」也能认出来', () => {
  const index = buildFieldIndex(['宝贝标题', '宝贝ID', '价格', '商品地址', '图片链接'])
  assert.equal(index.name, 0)
  assert.equal(index.productId, 1)
  assert.equal(index.price, 2)
  assert.equal(index.sourceUrl, 3)
  assert.equal(index.image, 4)
})

test('没有名称列要明确报错，而不是导一堆空商品', () => {
  assert.throws(() => assertProductHeader(['商品ID', '价格']), /没找到「标题/)
})

test('缺标题、或缺 ID 又缺链接的行跳过并给出行号', () => {
  const index = buildFieldIndex(['标题', '商品ID', '商品链接', '价格'])
  const { drafts, skipped } = parseProductRows([
    ['有标题有ID', '123', 'https://detail.1688.com/offer/123.html', '10'],
    ['', '456', 'https://detail.1688.com/offer/456.html', '20'],
    ['有标题但没ID也没链接', '', '', '30'],
  ], index)
  assert.equal(drafts.length, 1)
  assert.deepEqual(skipped.map((s) => s.line), [3, 4])
})

test('价格 / 百分比清洗：¥1,299.00 和 45%', () => {
  assert.equal(parseMoney('¥1,299.00'), 1299)
  assert.equal(parseMoney('115元'), 115)
  assert.equal(parseMoney(''), 0)
  assert.equal(parsePercent('45%'), 45)
  assert.equal(parsePercent(''), undefined)
  assert.equal(parsePercent('高'), undefined)
})

test('多值列按顿号/逗号/分号拆分', () => {
  assert.deepEqual(splitMulti('7天无理由、先采后付'), ['7天无理由', '先采后付'])
  assert.deepEqual(splitMulti('A,B；C'), ['A', 'B', 'C'])
  assert.deepEqual(splitMulti(''), [])
})

test('去重键：优先商品 ID，没有就走去掉 query 的链接', () => {
  assert.equal(productDedupeKey({ productId: '740212855215', sourceUrl: 'https://x/1' }), 'id:740212855215')
  const a = productDedupeKey({ productId: '', sourceUrl: 'https://detail.1688.com/offer/123.html?uuid=aaa&trace=1' })
  const b = productDedupeKey({ productId: '', sourceUrl: 'https://detail.1688.com/offer/123.html?uuid=bbb' })
  assert.equal(a, b)
  assert.equal(productDedupeKey({ productId: '', sourceUrl: '' }), '')
})

test('.xlsx 以外的东西要给出人话提示', async () => {
  assert.throws(() => readXlsx(Buffer.from('id,title\n1,x\n')), /只支持 \.xlsx/)
})
