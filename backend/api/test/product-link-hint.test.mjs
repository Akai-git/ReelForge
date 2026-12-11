/**
 * 商品链接抓取失败时的「下一步」特征测试。
 *
 * 用户报的 bug：流程二提示「1688 详情页有风控，可手动录入」，
 * 但用户找不到登录入口，误以为必须登录才能跑。
 * 覆盖 seam：product-link-service 暴露的纯函数（真实报错文案由它们拼出来）。
 * 运行：cd backend/api && npm run build && npm test
 */
import './_isolate-data-dir.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const { offerIdFromUrl, productLinkHint } = await import('../dist/modules/analysis/index.js')

test('1688 链接能抠出 offerId，供已登录的采集器按 ID 深采兜底', () => {
  assert.equal(offerIdFromUrl('https://detail.1688.com/offer/1034902166693.html?offerId=103'), '1034902166693')
  assert.equal(offerIdFromUrl('https://detail.1688.com/offer/1034902166693.html'), '1034902166693')
  assert.equal(offerIdFromUrl('https://example.com/p/1'), '')
})

test('1688 失败提示要给出真实可点的登录路径，不能只说「可手动录入」', () => {
  const hint = productLinkHint('1688')
  // 登录入口 2026-12-07 从商品库搬到设置页：提示必须跟着搬，否则用户按提示找不到按钮
  assert.match(hint, /设置 → 1688 选品登录/)
  assert.match(hint, /扫码登录/)
  assert.match(hint, /是否生成视频/)
  assert.doesNotMatch(hint, /商品库 → 从 1688 采集/)
})

test('其它平台仍按各自原因提示，不误报成需要登录', () => {
  assert.match(productLinkHint('taobao'), /手动录入/)
  assert.match(productLinkHint('douyin'), /脚本渲染/)
  assert.doesNotMatch(productLinkHint('jd'), /扫码登录/)
})
