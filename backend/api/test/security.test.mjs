/**
 * 出站请求安全校验的最小回归测试（针对编译产物 dist/security.js）。
 * 重点覆盖 SSRF 拦截器：私网/环回/链路本地/云元数据/userinfo/非标准端口，
 * 以及 allowPrivate/allowLoopback 的放行边界。
 * 运行：npm test（node --test test/*.test.mjs）
 *
 * 说明：直接测试 dist 而非 src，是为了绕开本机 node_modules 里 esbuild 二进制
 * 平台不匹配（Linux 包被拷到 macOS）导致 tsx 无法运行的环境问题。
 * 先在 backend/api 执行 npm run build 生成最新 dist 后再跑本测试。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertSafeOutboundUrl, safeJoinUrl, assertStoredModelUrl } from '../dist/security.js'
import { ApiError } from '../dist/response.js'

function rejects(url, opts) {
  assert.throws(() => assertSafeOutboundUrl(url, opts), (e) => e instanceof ApiError, `应拒绝：${url}`)
}
function accepts(url, opts) {
  assert.doesNotThrow(() => assertSafeOutboundUrl(url, opts), `应放行：${url}`)
}

test('拒绝私网与环回字面量 IP', () => {
  rejects('http://127.0.0.1/')
  rejects('http://10.0.0.1/')
  rejects('http://172.16.5.4/')
  rejects('http://192.168.1.1/')
  rejects('http://100.64.0.1/')
})

test('new URL 归一化的 IP 变体同样被拒绝', () => {
  rejects('http://2130706433/')      // 127.0.0.1 十进制
  rejects('http://0x7f000001/')      // 127.0.0.1 十六进制
  rejects('http://0177.0.0.1/')      // 127.0.0.1 八进制风格
})

test('链路本地与云元数据任何模式都拒绝', () => {
  rejects('http://169.254.169.254/latest/meta-data/')
  rejects('http://169.254.169.254/', { allowPrivate: true, allowLoopback: true })
  rejects('http://[fe80::1]/')
})

test('userinfo 与非 http(s) 协议被拒绝', () => {
  rejects('http://public.example@127.0.0.1/')
  rejects('file:///etc/passwd')
  rejects('ftp://example.com/x')
})

test('默认仅允许标准端口，allowPrivate 才放宽端口', () => {
  rejects('https://example.com:8443/path')
  accepts('https://example.com:8443/path', { allowPrivate: true })
  accepts('https://example.com/path')
  accepts('http://example.com:80/path')
})

test('allowLoopback 仅放行环回，仍拒绝其它私网', () => {
  accepts('http://127.0.0.1:6677/', { allowLoopback: true })
  rejects('http://10.0.0.1:6677/', { allowLoopback: true })
  accepts('http://127.0.0.1:6677/', { allowPrivate: true, allowLoopback: true })
})

test('localhost 域名受 allowLoopback 控制', () => {
  rejects('http://localhost:7788/')
  accepts('http://localhost:7788/', { allowLoopback: true })
})

test('IPv4-mapped IPv6 环回被正确识别', () => {
  rejects('http://[::ffff:127.0.0.1]/')
  accepts('http://[::ffff:127.0.0.1]/', { allowLoopback: true })
})

test('safeJoinUrl 拒绝绝对内网 URL 与路径穿越', () => {
  assert.throws(() => safeJoinUrl('https://example.com', 'http://127.0.0.1/admin'), (e) => e instanceof ApiError)
  assert.throws(() => safeJoinUrl('https://example.com', '../etc/passwd'), (e) => e instanceof ApiError)
  assert.throws(() => safeJoinUrl('https://example.com', '//evil.com/x'), (e) => e instanceof ApiError)
})

test('模型地址默认禁止内网/环回（租户可填 apiUrl，放开即 SSRF）', () => {
  assert.throws(() => assertStoredModelUrl('http://127.0.0.1:11434/v1'), (e) => e instanceof ApiError)
  assert.throws(() => assertStoredModelUrl('http://192.168.1.9:8000/v1'), (e) => e instanceof ApiError)
  assert.throws(() => assertStoredModelUrl('http://169.254.169.254/latest/'), (e) => e instanceof ApiError)
  assert.doesNotThrow(() => assertStoredModelUrl('https://api.openai.com/v1'))
  assert.doesNotThrow(() => assertStoredModelUrl(''))
})

test('MODEL_ALLOW_LOCAL_ENDPOINT=1 时放行本机服务，但仍拒绝云元数据', () => {
  process.env.MODEL_ALLOW_LOCAL_ENDPOINT = '1'
  try {
    assert.doesNotThrow(() => assertStoredModelUrl('http://127.0.0.1:11434/v1'))
    assert.throws(() => assertStoredModelUrl('http://169.254.169.254/latest/'), (e) => e instanceof ApiError)
  } finally {
    delete process.env.MODEL_ALLOW_LOCAL_ENDPOINT
  }
})
