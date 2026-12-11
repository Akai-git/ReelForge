/**
 * 服务商能力字段 → 我方模型类型的映射测试（针对编译产物 dist/modules/ai/index.js）。
 *
 * 「获取模型」不再按模型名猜类型：只有服务商给了类型（百炼 capabilities，
 * 或接口本身按类型返回）才过滤，其余一律全量展示。这里把映射表和
 * 「按类型查百炼时要带的 capabilities」钉住，改错会立刻失败。
 * 运行：npm run build && npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { kindsFromCaps, capsForType } from '../dist/modules/ai/index.js'

test('百炼 capabilities 能映射到我方类型', () => {
  assert.deepEqual(kindsFromCaps(['VG']), ['video'])
  assert.deepEqual(kindsFromCaps(['IG']), ['image'])
  assert.deepEqual(kindsFromCaps(['TG', 'VU']), ['llm'], '多模态对话模型归语言模型')
  assert.deepEqual(kindsFromCaps(['ASR', 'TTS']), ['asr', 'tts'], '一个模型多种能力都要认')
  assert.deepEqual(kindsFromCaps(['3D-generation']), ['3d'])
  assert.deepEqual(kindsFromCaps(['TR', 'ME']), ['embedding'])
  assert.deepEqual(kindsFromCaps(['Reasoning']), ['llm'])
  // 认不出的能力值不能硬塞给某类，否则会误判
  assert.deepEqual(kindsFromCaps(['SomeFutureCap']), [])
  assert.deepEqual(kindsFromCaps([]), [])
  assert.deepEqual(kindsFromCaps(undefined), [])
  assert.deepEqual(kindsFromCaps('VG'), ['video'], '单值也要能用')
})

test('按类型查百炼时带上正确的 capabilities 粗筛值', () => {
  assert.deepEqual(capsForType('llm'), ['TG', 'Reasoning', 'VU', 'Realtime-Chatting'])
  assert.deepEqual(capsForType('text'), capsForType('llm'), '旧分类 text 等同 llm')
  assert.deepEqual(capsForType('video'), ['VG'])
  assert.deepEqual(capsForType('image'), ['IG'])
  assert.deepEqual(capsForType('tts'), ['TTS', 'Realtime-Text-to-Speech'])
  assert.deepEqual(capsForType('asr'), ['ASR', 'Realtime-ASR', 'Realtime-Audio-Translate'])
  assert.deepEqual(capsForType('embedding'), ['TR', 'ME'])
  assert.deepEqual(capsForType('3d'), ['3D-generation'])
  assert.deepEqual(capsForType('voice-clone'), [], '音色克隆走另一套接口，不该带能力参数')
})
