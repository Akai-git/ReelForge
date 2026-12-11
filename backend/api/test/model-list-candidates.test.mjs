/**
 * 「获取模型」候选地址拼装的回归测试。
 *
 * 有类型接口的服务商（百炼 / 硅基流动）必须先试带类型过滤的地址，
 * 否则又会退回「拿全量再猜名字」。这里把 URL 钉死，改动时能立刻发现。
 * 运行：npm run build && npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'

process.env.CONTROL_DB_PATH = path.join(os.tmpdir(), 'candidates-test-control.db')
process.env.DATA_DIR = path.join(os.tmpdir(), 'candidates-test-data')
const { modelListCandidates, applyModelFilter, versionRootOf } = await import('../dist/modules/ai/index.js')

test('百炼先试带 capabilities 的原生接口，再退回兼容网关', () => {
  const list = modelListCandidates('https://dashscope.aliyuncs.com/compatible-mode/v1', 'k', 'video')
  assert.equal(list.length, 2)
  assert.equal(list[0].url, 'https://dashscope.aliyuncs.com/api/v1/models?page_size=100&page_no=1&capabilities=VG')
  assert.equal(list[0].paged, 'dashscope')
  assert.equal(list[1].url, 'https://dashscope.aliyuncs.com/compatible-mode/v1/models')
})

test('百炼专属网关按站点根拼 /api/v1/models，多种能力重复传参', () => {
  const list = modelListCandidates('https://ws1.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'k', 'asr')
  assert.equal(
    list[0].url,
    'https://ws1.cn-beijing.maas.aliyuncs.com/api/v1/models?page_size=100&page_no=1'
    + '&capabilities=ASR&capabilities=Realtime-ASR&capabilities=Realtime-Audio-Translate',
  )
})

test('硅基流动先用 sub_type 精确查，再退模态、最后全量', () => {
  const llm = modelListCandidates('https://api.siliconflow.cn/v1', 'k', 'llm')
  assert.equal(llm[0].url, 'https://api.siliconflow.cn/v1/models?sub_type=chat')
  assert.equal(llm[0].filter, 'exact')
  assert.equal(llm[1].url, 'https://api.siliconflow.cn/v1/models?type=text')
  assert.equal(llm[1].filter, 'coarse')
  assert.equal(llm[2].url, 'https://api.siliconflow.cn/v1/models')
  assert.equal(llm[2].filter, 'none')
  // 图片要试两个 sub_type：文生图与图生图
  const image = modelListCandidates('https://api.siliconflow.cn/v1', 'k', 'image')
  assert.deepEqual(image.slice(0, 2).map((c) => c.url), [
    'https://api.siliconflow.cn/v1/models?sub_type=text-to-image',
    'https://api.siliconflow.cn/v1/models?sub_type=image-to-image',
  ])
  const tts = modelListCandidates('https://api.siliconflow.cn/v1', 'k', 'tts')
  // 官方没有独立 TTS sub_type：配音与识别都归到 type=audio 粗筛，不再查不存在的 text-to-speech
  assert.equal(tts[0].url, 'https://api.siliconflow.cn/v1/models?type=audio')
  assert.equal(tts[0].filter, 'coarse')
  const asr = modelListCandidates('https://api.siliconflow.cn/v1', 'k', 'asr')
  assert.equal(asr[0].url, 'https://api.siliconflow.cn/v1/models?sub_type=speech-to-text')
})

test('千问 AI 聚合站（qianwenaiapi.com）归入 DashScope 族，优先按 capabilities 查', () => {
  const list = modelListCandidates('https://maas.qianwenaiapi.com/compatible-mode/v1', 'k', 'llm')
  assert.equal(
    list[0].url,
    'https://maas.qianwenaiapi.com/api/v1/models?page_size=100&page_no=1'
    + '&capabilities=TG&capabilities=Reasoning&capabilities=VU&capabilities=Realtime-Chatting',
  )
  assert.equal(list[0].paged, 'dashscope')
  assert.equal(list[1].url, 'https://maas.qianwenaiapi.com/compatible-mode/v1/models')
})

test('普通 OpenAI 兼容网关只有 /v1/models，且一律不过滤', () => {
  const list = modelListCandidates('https://api.openai.com/v1', 'k', 'llm')
  assert.equal(list[0].url, 'https://api.openai.com/v1/models')
  assert.equal(list[0].filter, 'none')
  assert.equal(list.some((c) => c.url.includes('type=')), false)
  assert.equal(list.some((c) => c.url.includes('capabilities=')), false)
})

test('没有类型接口时全量返回，一个都不按名字剔除', () => {
  const list = [
    { id: 'qwen-max' }, { id: 'cosyvoice-v2' }, { id: 'seedance-1-0' },
    { id: 'my-finetune-v2' }, { id: 'wanx2.1-t2i-turbo' },
  ]
  const out = applyModelFilter(list, 'none', 'video')
  assert.equal(out.models.length, 5, '全部原样返回')
  assert.equal(out.hiddenByType, 0)
})

test('百炼 exact：按 capabilities 剔除类型不符的，没带能力的保留', () => {
  const list = [
    { id: 'wan2.2-t2v-plus', caps: ['VG'] },
    { id: 'qwen-max', caps: ['TG', 'Reasoning'] },
    { id: 'some-legacy-video' }, // 服务端已按 VG 筛过，但这条没带能力字段
  ]
  const out = applyModelFilter(list, 'exact', 'video')
  assert.deepEqual(out.models.map((m) => m.id), ['wan2.2-t2v-plus', 'some-legacy-video'])
  assert.equal(out.hiddenByType, 1)
  // capabilities 比名字可信：名字里没有 t2v 字样也能归对
  const img = applyModelFilter([{ id: 'no-name-image-x', caps: ['IG'] }], 'exact', 'image')
  assert.deepEqual(img.models.map((m) => m.id), ['no-name-image-x'])
})

test('图片类型下 3D 模型始终剔除（走异步任务接口，选中必 404）', () => {
  const out = applyModelFilter([{ id: 'doubao-seed3d-1-0' }, { id: 'doubao-seedream-4-0' }], 'none', 'image')
  assert.deepEqual(out.models.map((m) => m.id), ['doubao-seedream-4-0'])
  assert.equal(out.hiddenThreeD, 1)
})

// 用户经常把「具体接口地址」整段粘进 API 地址框（截图里的
// .../v1/a1GeneratedImage/multimodal），这时拼出来的 /models 必然 404。
test('粘了具体接口地址时回退到版本根再试 /models', () => {
  assert.equal(versionRootOf('https://api.x.com/v1/images/edits'), 'https://api.x.com/v1')
  assert.equal(
    versionRootOf('https://api.x.com/api/aipaas/mllm/v1/a1GeneratedImage/multimodal'),
    'https://api.x.com/api/aipaas/mllm/v1',
  )
  // 本身就是版本根，没有可回退的层级
  assert.equal(versionRootOf('https://api.x.com/api/aipaas/mllm/v1'), null)
  assert.equal(versionRootOf('https://api.x.com/v1'), null)

  const list = modelListCandidates('https://api.x.com/v1/a1GeneratedImage/multimodal', 'k', 'image')
  assert.equal(list[0].url, 'https://api.x.com/v1/a1GeneratedImage/multimodal/models')
  assert.equal(list[1].url, 'https://api.x.com/v1/models', '回退到根地址是真正能用的那个')
})

test('只有本机 / 内网 / 名字带 ollama 的主机才试 /api/tags', () => {
  // 公网网关试 /api/tags 只会让错误提示里出现一堆无关地址
  const publicList = modelListCandidates('https://api-maas.example.com/api/aipaas/mllm/v1', 'k', 'image')
  assert.equal(publicList.some((c) => c.url.includes('/api/tags')), false)
  // 本机 Ollama 走 /api/tags，但环回地址默认被出站策略拦下，测里显式放行
  process.env.MODEL_ALLOW_LOCAL_ENDPOINT = '1'
  try {
    const local = modelListCandidates('http://127.0.0.1:11434/v1', 'k', 'llm')
    assert.equal(local.some((c) => c.url.includes('/api/tags')), true)
  } finally {
    delete process.env.MODEL_ALLOW_LOCAL_ENDPOINT
  }
})
