/**
 * 流程二「商品来源 = 平台商品库」的判定与回写口径。
 *
 * 背景：流程二原来只认飞书产品池（一行一个商品链接），2026-12-07 起只从平台商品库挑商品，
 * 生成完把状态写回商品库。这层有三个容易错的点，都用纯函数覆盖：
 *  1) 什么算「待生成」—— 没状态 / 失败算待办，生成中/已生成不算，卡住的「生成中」要能自救；
 *  2) 回写的状态映射 —— 提交时是 generating，真出片才是 generated，失败退 failed；
 *  3) 分类取值 —— 商品自己填的一级/二级分类优先，缺了才用机器人配置兜底（不能写空台账列）。
 *
 * 运行：cd backend/api && npm run build && npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivp-library-pool-'))
process.env.DATA_DIR = tmpDir

const { productPending, productWritebackFields, productToCandidate } =
  await import('../dist/services/automation/feishu-product-pool.js')

test('商品库：没有生成状态的商品算待生成，已生成的不重复跑', () => {
  assert.equal(productPending({ id: 'p1', name: '保温杯' }), true)
  assert.equal(productPending({ id: 'p1', name: '保温杯', generationStatus: 'generated' }), false)
  // 失败要能重试
  assert.equal(productPending({ id: 'p1', name: '保温杯', generationStatus: 'failed' }), true)
})

test('商品库：正在生成的不重复提交，但卡住超过 6 小时要放回待生成', () => {
  const fresh = new Date().toISOString()
  const stale = new Date(Date.now() - 7 * 3600_000).toISOString()
  assert.equal(productPending({ id: 'p', name: 'x', generationStatus: 'generating', generationUpdatedAt: fresh }), false)
  assert.equal(productPending({ id: 'p', name: 'x', generationStatus: 'generating', generationUpdatedAt: stale }), true)
  // 连时间都没有（老数据 / 进程重启丢失）也算卡住
  assert.equal(productPending({ id: 'p', name: 'x', generationStatus: 'generating' }), true)
})

test('商品库：归档 / 没名字 / 没 id 的记录不进流程', () => {
  assert.equal(productPending({ id: 'p', name: 'x', status: 'archived' }), false)
  assert.equal(productPending({ id: 'p', name: '   ' }), false)
  assert.equal(productPending({ name: 'x' }), false)
  assert.equal(productPending(null), false)
})

test('回写商品库：提交生成 → generating，出片 → generated，失败 → failed', () => {
  const submitted = productWritebackFields({ generated: '是', note: '已提交生成' })
  assert.equal(submitted.generationStatus, 'generating')
  assert.equal(submitted.generationNote, '已提交生成')

  const done = productWritebackFields({ generated: '是', videoUrl: 'https://cdn.example.com/a.mp4' })
  assert.equal(done.generationStatus, 'generated')
  assert.equal(done.generatedVideoUrl, 'https://cdn.example.com/a.mp4')

  // 任务完成回调只传 videoUrl（没有 generated）也要落「已生成」
  const byUrl = productWritebackFields({ videoUrl: 'https://cdn.example.com/b.mp4' })
  assert.equal(byUrl.generationStatus, 'generated')

  const failed = productWritebackFields({ generated: '否', note: '生成失败：超时' })
  assert.equal(failed.generationStatus, 'failed')
  assert.equal(failed.generationNote, '生成失败：超时')
})

test('回写商品库：重新生成会清空旧成片地址，发布平台去重', () => {
  const regen = productWritebackFields({ generated: '是', videoUrl: '', generatedAt: 1765000000000 })
  assert.equal(regen.generatedVideoUrl, '')
  assert.equal(regen.generationStatus, 'generating')
  // 毫秒时间戳要落成 ISO，商品库页面直接展示
  assert.equal(typeof regen.generatedAt, 'string')
  assert.match(regen.generatedAt, /^\d{4}-\d{2}-\d{2}T/)

  const published = productWritebackFields({ platforms: ['抖音', '抖音', '快手'] })
  assert.deepEqual(published.publishedPlatforms, ['抖音', '快手'])
  // 只写发布平台时不能顺手改生成状态
  assert.equal(published.generationStatus, undefined)
})

test('分类取值：商品自己填的一级/二级优先，缺了才用机器人配置兜底', () => {
  const own = productToCandidate(
    { id: 'p1', name: '防晒衣', category: '服饰', subCategory: '防晒衣' },
    '美妆',
    '口红',
  )
  assert.equal(own.cat1, '服饰')
  assert.equal(own.cat2, '防晒衣')

  const fallback = productToCandidate({ id: 'p2', name: '杯' }, '家居', '保温杯')
  assert.equal(fallback.cat1, '家居')
  assert.equal(fallback.cat2, '保温杯')

  // 只填了一级：二级退回兜底，别把台账「二级分类」写空
  const half = productToCandidate({ id: 'p3', name: 'x', category: '数码' }, '美妆', '口红')
  assert.equal(half.cat1, '数码')
  assert.equal(half.cat2, '口红')
})

test('商品库记录 → 创作候选：id 用实体 id（回写配对不会串）', () => {
  const candidate = productToCandidate(
    { id: 'prod_1', name: '防晒衣', price: 39.9, images: [], sourceUrl: 'https://detail.1688.com/offer/1.html', platform: '1688', shopName: '旗舰店', category: '女装' },
    '',
    '防晒',
  )
  assert.equal(candidate.id, 'prod_1')
  assert.equal(candidate.title, '防晒衣')
  assert.equal(candidate.url, 'https://detail.1688.com/offer/1.html')
  assert.equal(candidate.price, 39.9)
  assert.equal(candidate.cat1, '女装') // 商品自己的一级分类
  assert.equal(candidate.cat2, '防晒') // 商品没填二级 → 兜底
  assert.equal(candidate.image, '')
})
