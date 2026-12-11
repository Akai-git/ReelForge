/** 配音对齐回归测试：静音兜底段必须能被 ffprobe 读出准确时长，否则音字错位 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const { writeSilentAudio, probeAudioDuration, cuesFromAlignedLines, alignedTotalDuration } =
  await import('../dist/modules/media/index.js')

test('writeSilentAudio：生成合法 WAV 头，时长与请求一致', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'voice-align-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'silence.wav')

  await writeSilentAudio(path, 2.5)
  const buf = await readFile(path)

  assert.equal(buf.toString('ascii', 0, 4), 'RIFF')
  assert.equal(buf.toString('ascii', 8, 12), 'WAVE')
  assert.equal(buf.toString('ascii', 12, 16), 'fmt ')
  assert.equal(buf.toString('ascii', 36, 40), 'data')
  assert.equal(buf.readUInt16LE(20), 1, 'PCM 编码')
  assert.equal(buf.readUInt16LE(22), 1, '单声道')
  assert.equal(buf.readUInt32LE(24), 44100, '采样率 44100')
  assert.equal(buf.readUInt16LE(34), 16, '16-bit')
  // data 区字节数 = 采样率 × 2 字节 × 秒数；dataSize 与头部声明一致
  const dataSize = buf.readUInt32LE(40)
  assert.equal(dataSize, Math.round(44100 * 2 * 2.5))
  assert.equal(buf.length, 44 + dataSize)
  assert.equal(buf.readUInt32LE(4), 36 + dataSize, 'RIFF 长度字段')
  // 静音：data 区全 0
  assert.ok(buf.subarray(44).every((b) => b === 0), '数据区必须是静音')
})

test('writeSilentAudio：超长与非法时长被夹到 [1,120] 秒', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'voice-align-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const shortPath = join(dir, 'short.wav')
  const longPath = join(dir, 'long.wav')

  await writeSilentAudio(shortPath, 0)
  const shortSize = (await readFile(shortPath)).readUInt32LE(40)
  assert.equal(shortSize, 44100 * 2 * 1, '0 秒夹到 1 秒')

  await writeSilentAudio(longPath, 9999)
  const longSize = (await readFile(longPath)).readUInt32LE(40)
  assert.equal(longSize, 44100 * 2 * 120, '超长夹到 120 秒')
})

test('静音段的真实时长 = 估时占位，字幕与总时长共用同一值', () => {
  // 模拟一句 TTS 失败：静音段 duration 用估时 2 秒，字幕与总时长都应计入
  const segments = [
    { path: '/audio/line_0.mp3', duration: 3, text: '句1', subtitle: '句1' },
    { path: '/audio/line_1_silence.wav', duration: 2, text: '句2', subtitle: '句2' },
    { path: '/audio/line_2.mp3', duration: 4, text: '句3', subtitle: '句3' },
  ]
  assert.equal(alignedTotalDuration(segments), 9)
  const cues = cuesFromAlignedLines(segments)
  assert.deepEqual(cues.map((c) => [c.start, c.end]), [[0, 3], [3, 5], [5, 9]])
})

test('probeAudioDuration：ffprobe 可用时静音 WAV 时长与写入值一致（容器内）', async (t) => {
  // macOS 本地无 ffprobe，跳过；生产容器内有，这条是关键假设的真实校验
  const { spawnSync } = await import('node:child_process')
  const probe = spawnSync('ffprobe', ['-version'], { stdio: 'ignore' })
  if (probe.status !== 0) return t.skip('本地无 ffprobe')

  const dir = await mkdtemp(join(tmpdir(), 'voice-align-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'silence.wav')
  await writeSilentAudio(path, 2.5)
  const measured = await probeAudioDuration(path)
  assert.ok(Math.abs(measured - 2.5) < 0.05, `ffprobe 实测 ${measured}s，应约 2.5s`)
})
