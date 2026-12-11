/**
 * 流程二：产品池「待生成」判定 + 抓到拦截页的识别。
 *
 * 用户报的 bug：产品池里明明有一行商品（`是否生成视频` 列为空），点「运行一次」却提示
 * 「本轮没有可生成的商品」。查下去是两件事：
 *  1) 空单元格是 `null`，必须算「待生成」而不是「已生成」；
 *  2) 1688 匿名详情被风控，深采拿回来的是 `Captcha Interception` 验证码页，
 *     旧代码把它当商品带进台账 —— 看起来「抓成功了」，其实是垃圾数据。
 * 覆盖 seam：两个纯函数（真实判定由它们决定）。
 * 运行：cd backend/api && npm run build && npm test
 */
import './_isolate-data-dir.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const { poolRowGenerated } = await import('../dist/services/automation/feishu-product-pool.js')
const { looksLikeBlockedProductPage } = await import('../dist/modules/analysis/index.js')

test('「是否生成视频」为空/null 的行要算待生成，不能当成已生成', () => {
  for (const empty of [null, undefined, '', '  ']) {
    assert.equal(poolRowGenerated(empty), false, `值 ${String(empty)} 应算待生成`)
  }
  for (const pending of ['否', '未生成', '待生成', 'no', 'false', '0']) {
    assert.equal(poolRowGenerated(pending), false, `值「${pending}」应算待生成`)
  }
})

test('已生成的行不再重复跑', () => {
  for (const done of ['是', '已生成', '完成', 'yes', 'true', true]) {
    assert.equal(poolRowGenerated(done), true, `值「${String(done)}」应算已生成`)
  }
})

test('飞书单选列返回对象数组结构时也要认对', () => {
  assert.equal(poolRowGenerated([{ text: '是', type: 'text' }]), true)
  assert.equal(poolRowGenerated([{ text: '否' }]), false)
})

test('验证码/登录墙页面不能当成商品页', () => {
  assert.equal(looksLikeBlockedProductPage('Captcha Interception'), true)
  assert.equal(looksLikeBlockedProductPage('安全验证'), true)
  assert.equal(looksLikeBlockedProductPage('请登录后查看'), true)
  assert.equal(looksLikeBlockedProductPage(''), true)
  // 真实商品标题要放行
  assert.equal(looksLikeBlockedProductPage('法式碎花连衣裙 收腰显瘦 夏季新款'), false)
  assert.equal(looksLikeBlockedProductPage('304 不锈钢保温杯 500ml'), false)
})
