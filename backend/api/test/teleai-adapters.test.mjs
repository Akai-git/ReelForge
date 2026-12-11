/**
 * 天翼AI开放平台（星辰 MaaS）适配的回归测试。
 *
 * 这些接口跟 OpenAI 完全不是一套形状：图片是 seq_id 异步回查、视频 model 只认
 * Xing-Video2.1、产物还是带签名的相对路径。字段一旦写错，用户只会看到下游 404，
 * 所以这里把 URL 与请求体钉死。
 * 运行：npm run build && npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'

process.env.CONTROL_DB_PATH = path.join(os.tmpdir(), 'teleai-test-control.db')
process.env.DATA_DIR = path.join(os.tmpdir(), 'teleai-test-data')
const {
  teleaiFileUrl,
  teleaiRatioOf,
  teleaiVideoRequest,
  teleaiImageRequest,
  supportsImageReference,
} = await import('../dist/modules/ai/index.js')

const BASE = 'https://api-maas.teleai.com.cn'

test('参考图能力：天翼没配 referenceField 就判为不支持，别让一键生图白跑一趟', () => {
  // Xing-Image2.0 只有文生图接口
  assert.equal(supportsImageReference({ apiUrl: BASE, params: { imageProtocol: 'teleai' } }), false)
  // 配了字段名（Subject / 主体注入类模型）才认为可以吃参考图
  assert.equal(
    supportsImageReference({ apiUrl: BASE, params: { imageProtocol: 'teleai', referenceField: 'image' } }),
    true,
  )
  // 明确标成 OpenAI 协议的（走兼容网关）照旧支持
  assert.equal(supportsImageReference({ apiUrl: BASE, params: { imageProtocol: 'openai' } }), true)
  // 别家一律按支持处理，不做名字猜测
  assert.equal(supportsImageReference({ apiUrl: 'https://dashscope.aliyuncs.com/api/v1' }), true)
})

test('签名产物是相对路径，必须拼 /aipaas-file/lm 才下得下来', () => {
  assert.equal(
    teleaiFileUrl(BASE, '/out/abc.png?X-Amz-Signature=1'),
    `${BASE}/aipaas-file/lm/out/abc.png?X-Amz-Signature=1`,
  )
  // 不带前导斜杠也要拼对
  assert.equal(teleaiFileUrl(BASE, 'out/1.jpg'), `${BASE}/aipaas-file/lm/out/1.jpg`)
  // 已经是绝对地址就原样返回，别重复拼
  assert.equal(teleaiFileUrl(BASE, 'https://cdn.example.com/a.png'), 'https://cdn.example.com/a.png')
  assert.equal(teleaiFileUrl(BASE, ''), '')
})

test('比例：配了就用配置，没配按像素尺寸挑最近档位', () => {
  assert.deepEqual(teleaiRatioOf({ ratio: '9:16' }), [9, 16])
  assert.deepEqual(teleaiRatioOf({ ratio: '1:1' }), [1, 1])
  // 1536x1024 更接近 3:2 而不是 16:9
  assert.deepEqual(teleaiRatioOf({}, '1536x1024'), [3, 2])
  assert.deepEqual(teleaiRatioOf({}, '1024x1536'), [2, 3])
  // 什么都没给时按竖屏短视频默认
  assert.deepEqual(teleaiRatioOf({}), [9, 16])
})

test('图片请求：task_id=10001、return_mode=1 拉模式、extra_message 带 quality/task', () => {
  const { url, body } = teleaiImageRequest({
    base: BASE,
    prompt: '一杯手冲咖啡，暖光',
    seqId: 'aig_1_ab',
    params: { ratio: '16:9', quality: 'highres' },
  })
  assert.equal(url, `${BASE}/aipaas/mllm/v1/aiGeneratedImage/multimodal`)
  assert.equal(body.seq_id, 'aig_1_ab')
  assert.equal(body.task_id, 10001)
  assert.equal(body.return_mode, 1)
  assert.deepEqual(body.resolution_ratio, [16, 9])
  assert.deepEqual(body.extra_message, [
    { key: 'quality', value: 'highres' },
    { key: 'task', value: 't2i' },
  ])
  assert.equal(body.prompt, '一杯手冲咖啡，暖光')
})

test('参考图：只有显式配了 referenceField 才带图，没配就不塞未知字段', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  const withoutField = teleaiImageRequest({
    base: BASE,
    prompt: 'p',
    seqId: 'aig_2',
    params: {},
    refs: [{ mime: 'image/png', buffer: png }],
  })
  assert.equal(withoutField.body.image, undefined)
  assert.equal(withoutField.body.images, undefined)

  const withField = teleaiImageRequest({
    base: BASE,
    prompt: 'p',
    seqId: 'aig_3',
    params: { referenceField: 'image', task: 'subject' },
    refs: [{ mime: 'image/png', buffer: png }],
  })
  assert.deepEqual(withField.body.image, [`data:image/png;base64,${png.toString('base64')}`])
  assert.deepEqual(withField.body.extra_message, [
    { key: 'quality', value: 'normal' },
    { key: 'task', value: 'subject' },
  ])
})

test('视频请求：产品名 Xing-Video2.0 自动纠正为上游认的 Xing-Video2.1', () => {
  const text2video = teleaiVideoRequest({
    base: BASE,
    modelName: 'Xing-Video2.0',
    prompt: '海边落日，镜头缓慢推进',
    duration: 12,
    ratio: '9:16',
    params: { resolution: '720P' },
  })
  assert.equal(text2video.url, `${BASE}/aipaas/mllm/v1/xingchenVideoGen/video-synthesis`)
  assert.equal(text2video.body.model, 'Xing-Video2.1')
  assert.deepEqual(text2video.body.input, { prompt: '海边落日，镜头缓慢推进' })
  assert.equal(text2video.body.parameters.duration, 12)
  assert.equal(text2video.body.parameters.resolution, '720P')
  // 文生视频才传 ratio
  assert.equal(text2video.body.parameters.ratio, '9:16')

  // 图生视频：带上首帧，比例交给模型自适应
  const image2video = teleaiVideoRequest({
    base: BASE,
    modelName: 'Xing-Video2.0',
    prompt: '让画面动起来',
    imageUrl: 'https://cdn.example.com/first.png',
    duration: 5,
    params: {},
  })
  assert.deepEqual(image2video.body.input.media, [
    { type: 'first_frame', url: 'https://cdn.example.com/first.png' },
  ])
  assert.equal(image2video.body.parameters.ratio, undefined)
})

test('时长收敛到 4~15 秒', () => {
  const short = teleaiVideoRequest({ base: BASE, prompt: 'p', duration: 1, params: {} })
  const long = teleaiVideoRequest({ base: BASE, prompt: 'p', duration: 30, params: {} })
  assert.equal(short.body.parameters.duration, 4)
  assert.equal(long.body.parameters.duration, 15)
})
