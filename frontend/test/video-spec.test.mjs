/**
 * 视频规格展示的纯逻辑测试：刷新后旧任务 resolution 为空也不能没有尺寸。
 * 运行：npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

const { videoResolution, videoSpecText, videoSizeOfRatio, DEFAULT_VIDEO_RESOLUTION } = await import('../src/utils/videoSpec.ts')
const { scriptStageWindow, scriptMethodSteps } = await import('../src/utils/scriptMethod.ts')

test('分辨率优先用后端实测值', () => {
  assert.equal(videoResolution({ resolution: '1080×1920', ratio: '9:16' }), '1080×1920')
})

test('旧任务没有 resolution 时用登记的目标像素兜底', () => {
  assert.equal(videoResolution({ width: 1920, height: 1080, ratio: '16:9' }), '1920×1080')
  assert.equal(videoResolution({ ratio: '1:1' }), '1080×1080')
  assert.equal(videoResolution({}), '')
})

test('规格文案固定包含时长/画幅/像素', () => {
  assert.equal(videoSpecText({ duration: 30, ratio: '9:16' }), '30 秒 · 9:16 · 1080×1920')
  assert.equal(videoSizeOfRatio('3:4').height, 1440)
})

test('创作规格默认 720p，画幅决定宽高且像素为偶数', () => {
  assert.equal(DEFAULT_VIDEO_RESOLUTION, '720p')
  assert.deepEqual(
    { w: videoSizeOfRatio('9:16', '720p').width, h: videoSizeOfRatio('9:16', '720p').height },
    { w: 720, h: 1280 },
  )
  assert.deepEqual(
    { w: videoSizeOfRatio('16:9', '720p').width, h: videoSizeOfRatio('16:9', '720p').height },
    { w: 1280, h: 720 },
  )
  assert.equal(videoResolution({ ratio: '9:16', resolution: '720p' }), '720×1280')
  // 不传档位的旧任务仍按 1080p 解释
  assert.equal(videoSizeOfRatio('9:16').height, 1920)
})

test('带货脚本五段有可读时间窗，步骤按 skill 给出', () => {
  assert.equal(scriptStageWindow(30, 0), '0–3s')
  assert.equal(scriptStageWindow(30, 4), '26–30s')
  assert.equal(scriptStageWindow(45, 4), '39–45s')
  assert.match(scriptMethodSteps(30)[3], /135 字/)
  assert.match(scriptMethodSteps(45)[0], /45 秒/)
  assert.match(scriptMethodSteps(60)[0], /14–18 镜/)
})
