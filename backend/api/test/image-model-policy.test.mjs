/**
 * 图片模型白名单回归测试。
 *
 * 一键生图固定三张参考图并依赖数组顺序，只有阿里云百炼的 Qwen-Image 3.0/2.1、
 * Wan2.7 与火山方舟 Seedream 5.5/5.0/4.0 在官方协议里同时满足。
 * 运行：npm run build && npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

const { isStrictImageModel, strictImageModelError } = await import('../dist/modules/ai/index.js')

test('允许阿里云百炼 Qwen-Image 3.0 / 2.1 / Wan2.7', () => {
  const apiUrl = 'https://dashscope.aliyuncs.com/api/v1'
  assert.equal(isStrictImageModel({ apiUrl, modelName: 'qwen-image-3.0-pro' }), true)
  assert.equal(isStrictImageModel({ apiUrl, modelName: 'qwen-image-2.1-pro' }), true)
  assert.equal(isStrictImageModel({ apiUrl, modelName: 'wan2.7-image-pro' }), true)
  assert.equal(
    isStrictImageModel({ apiUrl: 'https://ws.cn-beijing.maas.aliyuncs.com/api/v1', modelName: 'qwen-image-3.0-pro' }),
    true,
  )
})

test('允许火山方舟 Seedream 5.5 / 5.0 / 4.0', () => {
  const apiUrl = 'https://ark.cn-beijing.volces.com/api/v3'
  assert.equal(isStrictImageModel({ apiUrl, modelName: 'doubao-seedream-5-5-261028' }), true)
  assert.equal(isStrictImageModel({ apiUrl, modelName: 'doubao-seedream-5-0-pro-260628' }), true)
  assert.equal(isStrictImageModel({ apiUrl, modelName: 'doubao-seedream-4-0-260415' }), true)
})

test('允许千问 AI 平台的 Qwen-Image 3.0 / 2.1 / Wan2.7', () => {
  const apiUrl = 'https://maas.qianwenaiapi.com/api/v1'
  assert.equal(isStrictImageModel({ apiUrl, modelName: 'qwen-image-3.0' }), true)
  assert.equal(isStrictImageModel({ apiUrl, modelName: 'qwen-image-3.0-pro' }), true)
  assert.equal(isStrictImageModel({ apiUrl, modelName: 'qwen-image-2.1-pro' }), true)
  assert.equal(isStrictImageModel({ apiUrl, modelName: 'qwen-image-2.1-turbo' }), true)
  assert.equal(isStrictImageModel({ apiUrl, modelName: 'wan2.7-image-pro' }), true)
  assert.equal(
    isStrictImageModel({ apiUrl, modelName: 'doubao-seedream-5-5-261028' }),
    false,
    '千问 AI 平台也不放行火山方舟模型',
  )
})

test('拒绝非严格厂商或非白名单模型', () => {
  assert.equal(isStrictImageModel({
    apiUrl: 'https://api.openai.com/v1',
    modelName: 'gpt-image-1',
  }), false)
  assert.equal(isStrictImageModel({
    apiUrl: 'https://api.siliconflow.cn/v1',
    modelName: 'Qwen/Qwen-Image-Edit-2509',
  }), false)
  assert.equal(isStrictImageModel({
    apiUrl: 'https://open.bigmodel.cn/api/paas/v4',
    modelName: 'glm-image',
  }), false)
  assert.equal(isStrictImageModel({
    apiUrl: 'https://dashscope.aliyuncs.com/api/v1',
    modelName: 'z-image-turbo',
  }), false, '百炼里的纯文生图模型不在白名单')
  assert.equal(isStrictImageModel({
    apiUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    modelName: 'doubao-seedream-3-0',
  }), false)
})

test('缺地址或模型名时拒绝，并给出可执行提示', () => {
  assert.equal(isStrictImageModel({ apiUrl: '', modelName: 'qwen-image-3.0-pro' }), false)
  assert.equal(isStrictImageModel({ apiUrl: 'https://dashscope.aliyuncs.com/api/v1', modelName: '' }), false)
  const message = strictImageModelError({ modelName: 'gpt-image-1' })
  assert.match(message, /当前图片模型「gpt-image-1」不在允许范围/)
  assert.match(message, /qwen-image-3\.0/)
  assert.match(message, /doubao-seedream-5\.5/)
})
