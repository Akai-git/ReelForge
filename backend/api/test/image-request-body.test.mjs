/**
 * 图片参考图请求体构造的回归测试。
 *
 * 各厂商参考图协议形状不同：
 * - OpenAI / 方舟 / 硅基：image 字段为 data URI 字符串数组；
 * - MiniMax image-01：subject_reference 数组，元素 { type, image_file }，image_file 优先公网 URL。
 * 另有 omitN / omitResponseFormat / sizeField=none 开关裁剪不认这些字段的厂商。
 * 运行：npm run build && npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'

process.env.CONTROL_DB_PATH = path.join(os.tmpdir(), 'image-body-test-control.db')
process.env.DATA_DIR = path.join(os.tmpdir(), 'image-body-test-data')
const { buildImageEditJsonBody } = await import('../dist/modules/ai/index.js')

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47])

test('默认 json 协议：image 字段为 data URI 数组，带 n / size / response_format', () => {
  const body = buildImageEditJsonBody({
    modelName: 'seedream',
    prompt: '角色定妆照',
    size: '1024x1536',
    refs: [{ mime: 'image/png', buffer: PNG }],
    params: {},
  })
  assert.equal(body.model, 'seedream')
  assert.equal(body.n, 1)
  assert.equal(body.size, '1024x1536')
  assert.equal(body.response_format, 'b64_json')
  assert.deepEqual(body.image, [`data:image/png;base64,${PNG.toString('base64')}`])
  assert.equal(body.subject_reference, undefined)
})

test('MiniMax subject_reference：组装 { type, image_file }，不再发 image 字段', () => {
  const body = buildImageEditJsonBody({
    modelName: 'image-01',
    prompt: '女孩在图书馆',
    refs: [{ mime: 'image/png', buffer: PNG, url: 'https://cdn.example.com/avatar.png' }],
    params: { referenceProtocol: 'subject_reference', sizeField: 'none', omitN: true },
  })
  assert.equal(body.image, undefined)
  assert.deepEqual(body.subject_reference, [
    { type: 'character', image_file: 'https://cdn.example.com/avatar.png' },
  ])
  // 无 size 字段、无 n
  assert.equal(body.size, undefined)
  assert.equal(body.n, undefined)
})

test('subject_reference 无公网 URL 时回落 data URI', () => {
  const body = buildImageEditJsonBody({
    modelName: 'image-01',
    prompt: 'p',
    refs: [{ mime: 'image/png', buffer: PNG }],
    params: { referenceProtocol: 'subject_reference' },
  })
  assert.deepEqual(body.subject_reference, [
    { type: 'character', image_file: `data:image/png;base64,${PNG.toString('base64')}` },
  ])
})

test('omitResponseFormat 关闭时不发 response_format 字段', () => {
  const body = buildImageEditJsonBody({
    modelName: 'x',
    prompt: 'p',
    refs: [{ mime: 'image/png', buffer: PNG }],
    params: { omitResponseFormat: true, sizeField: 'none' },
  })
  assert.equal(body.response_format, undefined)
  assert.equal(body.size, undefined)
})
