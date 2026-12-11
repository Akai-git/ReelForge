/** 限流回归测试：烧 token 的脚本接口必须落在 30/min 档，不是默认 300/min */
import test from 'node:test'
import assert from 'node:assert/strict'

const { allowRequest, pruneRateLimit } = await import('../dist/rateLimit.js')

test('视频脚本辅助接口限流 30 次/分钟', () => {
  const urls = [
    '/api/video/script/hooks',
    '/api/video/script/check',
    '/api/video/script/publish-copy',
    '/api/video/clone/rewrite',
  ]
  for (const url of urls) {
    pruneRateLimit()
    const ip = `test-llm-${url.replace(/\W/g, '_')}`
    let allowed = 0
    for (let i = 0; i < 31; i++) if (allowRequest(ip, url)) allowed++
    assert.equal(allowed, 30, `${url} 应只允许 30 次/分钟，实际 ${allowed}`)
    assert.equal(allowRequest(ip, url), false, `${url} 第 31 次应被限流`)
  }
})

test('普通接口仍是默认 300 次/分钟档', () => {
  pruneRateLimit()
  const ip = 'test-default-route'
  let allowed = 0
  for (let i = 0; i < 301; i++) if (allowRequest(ip, '/api/products')) allowed++
  assert.equal(allowed, 300, `默认档应允许 300 次，实际 ${allowed}`)
})
