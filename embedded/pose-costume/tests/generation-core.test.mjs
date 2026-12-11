/**
 * 角色参考库核心纯函数回归测试。
 * 覆盖审计 P2-4 点名的三块：prompt 拼装、任务续接持久化、MIME 魔数校验。
 * 运行：npm test（见 package.json，setup.mjs 负责 TS 加载与 localStorage shim）。
 */
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

const gen = await import('../src/generation.ts')

const zh = (s) => ({ zh: s, en: '' })
const variant = (id) => ({
  id, angle: 'front', label: zh('正面'), thumbnail: `${id}.thumb`, image: `${id}.jpg`, original: `${id}.png`,
})
const galleryRef = (kind, id) => ({ kind, title: zh(id), keywords: zh('k'), variant: variant(id) })

beforeEach(() => { localStorage.clear() })

/* ---------------- prompt 拼装 ---------------- */

test('referencePrompt：人物 + 服装 + 姿势三类参考都进入提示词，且带编号', () => {
  const refs = [
    galleryRef('character', 'face'),
    galleryRef('costume', 'dress'),
    galleryRef('pose', 'action'),
  ]
  const prompt = gen.referencePrompt(refs, 'zh')
  assert.match(prompt, /请根据提供的 3 张参考图/)
  assert.match(prompt, /图1（人物）/)
  assert.match(prompt, /图2（服装）/)
  assert.match(prompt, /图3（姿势）/)
  assert.match(prompt, /所有裸露皮肤/)
  assert.match(prompt, /最终输出只有一张连续画面/)
})

test('referencePrompt：style 与 extra 只在不为空时追加，输出要求始终在末尾', () => {
  const refs = [galleryRef('pose', 'p')]
  const plain = gen.referencePrompt(refs, 'zh')
  assert.doesNotMatch(plain, /画风：/)
  assert.doesNotMatch(plain, /补充要求：/)
  assert.ok(plain.trimEnd().endsWith('画面中没有任何文字、标志或水印。'))

  const styled = gen.referencePrompt(refs, 'zh', { stylePrompt: '  赛博朋克  ', extra: ' 保持手部自然 ' })
  assert.match(styled, /画风：赛博朋克/)
  assert.match(styled, /补充要求：保持手部自然/)
  assert.ok(styled.trimEnd().endsWith('画面中没有任何文字、标志或水印。'))
})

test('referencePrompt：英文分支与深度图附加说明', () => {
  const refs = [galleryRef('pose', 'p')]
  refs[0].variant.depthMap = true
  const prompt = gen.referencePrompt(refs, 'en')
  assert.match(prompt, /Create one complete character illustration/)
  assert.match(prompt, /Image 1 \(pose\)/)
  assert.match(prompt, /This is a depth map/)
})

/* ---------------- 任务续接持久化 ---------------- */

test('snapshotReferences：只保留图库参考，过滤带 file 的上传参考', () => {
  const uploaded = { kind: 'character', title: zh('up'), keywords: zh(''), variant: variant('u'), file: {} }
  const snaps = gen.snapshotReferences([galleryRef('character', 'c'), uploaded])
  assert.equal(snaps.length, 1)
  assert.equal(snaps[0].kind, 'character')
  assert.equal(snaps[0].variant.original, 'c.png')
})

test('writePendingReferenceJob / readPendingReferenceJob：正常往返', () => {
  const job = {
    id: 'refjob_abc', model: 'm1', prompt: 'p', size: '1024x1536', quality: 'high',
    startedAt: Date.now(), references: [galleryRef('costume', 'c1')],
  }
  gen.writePendingReferenceJob(job)
  const loaded = gen.readPendingReferenceJob()
  assert.equal(loaded.id, 'refjob_abc')
  assert.equal(loaded.references.length, 1)
  assert.equal(loaded.references[0].variant.original, 'c1.png')
})

test('readPendingReferenceJob：损坏 JSON / 缺 id 返回 null，不抛异常', () => {
  localStorage.setItem('opc-pending-job', '{not json')
  assert.equal(gen.readPendingReferenceJob(), null)
  localStorage.setItem('opc-pending-job', JSON.stringify({ prompt: 'no id' }))
  assert.equal(gen.readPendingReferenceJob(), null)
})

test('readPendingReferenceJob：超过 20 分钟的旧任务被清除', () => {
  localStorage.setItem('opc-pending-job', JSON.stringify({ id: 'old', startedAt: Date.now() - 21 * 60_000 }))
  assert.equal(gen.readPendingReferenceJob(), null)
  assert.equal(localStorage.getItem('opc-pending-job'), null)
})

test('writePendingReferenceJob(null)：清除已存任务', () => {
  gen.writePendingReferenceJob({ id: 'x', model: '', prompt: '', startedAt: Date.now() })
  gen.writePendingReferenceJob(null)
  assert.equal(localStorage.getItem('opc-pending-job'), null)
})

/* ---------------- MIME 魔数校验 ---------------- */

const blobOf = (bytes, type) => new Blob([new Uint8Array(bytes)], { type })

test('detectImageMime：PNG / JPEG / WEBP 按文件头识别，未知返回空', async () => {
  assert.equal(await gen.detectImageMime(blobOf([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], '')), 'image/png')
  assert.equal(await gen.detectImageMime(blobOf([0xff, 0xd8, 0xff, 0xe0], '')), 'image/jpeg')
  const webp = [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]
  assert.equal(await gen.detectImageMime(blobOf(webp, '')), 'image/webp')
  assert.equal(await gen.detectImageMime(blobOf([1, 2, 3, 4], '')), '')
})

test('validateReferenceFile：type 与文件头不一致时拒绝', async () => {
  const png = blobOf([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'image/jpeg')
  await assert.rejects(() => gen.validateReferenceFile(png, 'character'), (e) => e.code === 'characterInvalid')
  const okPng = blobOf([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 'image/png')
  await gen.validateReferenceFile(okPng, 'costume')
})
