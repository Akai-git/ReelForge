
import { ApiError } from '../../response.js'
import { callLlm, generateImage, synthesize } from '../ai/index.js'
import { resolveModel } from '../ai/index.js'
import { type TaskRecord } from '../jobs/index.js'
import { createPipeline } from '../jobs/index.js'
import { newId, nowIso } from '../../ids.js'
import { insertEntity } from '../data/index.js'
import { mkdir, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { db } from '../../db.js'
import { requireStoredPath } from '../../storage.js'
import { composeSlideshow } from '../media/index.js'
import { stylePrompt } from '../prompts/index.js'
import { categoryPrompt } from '../prompts/index.js'

/** 生成脚本的 LLM 系统提示：时长从用户本次选择的值注入，不再写死 60 秒上限 */
function scriptSystem(duration: number, category?: string, ratio?: string): string {
  const categoryGuide = categoryPrompt(category)
  const ratioGuide = String(ratio || '').startsWith('9:16')
    ? '竖屏 9:16：主体居中偏下，画面上方 15% 留标题、下方 20% 留字幕/字幕条，不要贴边排满'
    : String(ratio || '').startsWith('16:9')
      ? '横屏 16:9：主体居左或居中，右侧留信息区，避免上下黑边'
      : String(ratio || '').startsWith('3:4')
        ? '竖屏 3:4：构图接近小红书信息流卡片，主体居中，四周留安全边'
        : ''
  return `你是短视频带货脚本策划。只输出 JSON，不要解释文字。
字段：title(string), hooks(string[] 每条≤18字), script(string 纯文本), sellingPoints(string[]), targetAudience(string[]), painPoints(string[]), scenes([{id,order,visualPrompt,narration,duration,subtitle,characterRef?}]).
带货方法论：1) 钩子前3秒：痛点提问/反差/结果先行/数字/场景代入/对比/第一人称安利/悬念/损失感/省钱/避坑；2) 一镜一信息，每个卖点配证明画面；3) 总时长必须严格等于用户指定的 ${duration} 秒，不要套 15/30/60 模板；每镜 duration 之和必须等于 ${duration} 秒，台词字数÷4.5≈秒数；4) 合规自检：删掉无法证明的说法。
商品原图锁定：若提供商品原图，所有分镜的 visualPrompt 必须包含「保持商品原图外观不变形」约束，商品在画面中的角度/比例/颜色须与原图一致，禁止 AI 重绘或扭曲商品外观。
角色一致性：若提供角色定妆照，所有分镜的 characterRef 字段填「参考定妆照保持角色外观一致」，同一角色在不同分镜中面部/发型/服装须保持统一，禁止换脸或外观漂移。${ratioGuide ? `\n画面比例：${ratioGuide}。visualPrompt 里必须写明构图与留白位置。` : ''}${categoryGuide ? `\n品类要求：${categoryGuide}` : ''}`
}

interface LocalVideoJobInput {
  topic: string
  script?: Record<string, any>
  modelId?: string
  duration?: number
  ratio?: string
  ttsModelId?: string
  voice?: string
  addSubtitle?: boolean
  taskId?: string
  /** 商品原图 URL（商品原图锁定不变形） */
  productImageUrl?: string
  /** 角色定妆照 URL（跨镜头角色一致性） */
  characterImageUrl?: string
  /** 品类（深度脚本模板） */
  category?: string
  /** 脚本风格 */
  style?: string
}

interface Scene {
  id: string
  order: number
  visualPrompt: string
  narration: string
  duration: number
  characterRef?: string
}

interface ScriptResult {
  title: string
  hooks: string[]
  script: string
  sellingPoints: string[]
  targetAudience: string[]
  painPoints: string[]
  scenes: Scene[]
}

/**
 * 把模型给的分镜时长按比例归一到用户选择的秒数。
 *
 * 提示词已经要求 scenes[].duration 之和等于目标时长，但模型经常按自己的
 * 节奏多给/少给几秒；这里做一次兜底，避免 TTS 时间轴和成片总长跑偏。
 */
function normalizeSceneDurations(scenes: Scene[], targetSeconds: number): Scene[] {
  if (!scenes.length) return scenes
  const target = Math.max(1, Math.round(targetSeconds))
  const weights = scenes.map((scene) => Math.max(0.5, Number(scene.duration) || target / scenes.length))
  const weightSum = weights.reduce((sum, value) => sum + value, 0) || scenes.length
  let used = 0
  return scenes.map((scene, index) => {
    const left = scenes.length - index - 1
    const raw = (weights[index] / weightSum) * target
    const duration = index === scenes.length - 1
      ? Math.max(0.5, target - used)
      : Math.max(0.5, Math.min(Math.round(raw * 10) / 10, target - used - left * 0.5))
    used += duration
    return { ...scene, duration }
  })
}

/** 每个耗时步骤前都问一次：用户删了任务就别再往下跑，白烧模型额度 */
function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw new ApiError(400, '任务已取消')
}

/** 启动本地视频生成任务 */
export function startLocalVideoJob(input: LocalVideoJobInput): TaskRecord {
  const ratio = input.ratio || '9:16'
  const duration = Math.min(180, Math.max(5, Number(input.duration) || 60))

  // 计算分镜时长：总时长 / 分镜数，最少3秒
  const sceneCount = (input.script?.scenes || []).length || 6
  const baseDuration = Math.max(3, Math.floor(duration / sceneCount))

  return createPipeline({
    kind: 'local_video',
    taskId: input.taskId,
    fields: {
      title: input.script?.title || input.topic,
      topic: input.topic,
      ...(input.script ? { script: input.script } : {}),
      duration,
      ratio,
    },
    failureMessage: '本地视频生成失败',
    run: async ({ taskId, progress, signal }) => {
      // ---- Step 1: LLM 生成脚本 ----
      throwIfAborted(signal)
      progress(5, { step: 'script' })
      let script: ScriptResult
      if (input.script?.scenes?.length) {
        // 已有脚本，直接使用
        script = {
          title: input.script.title,
          hooks: input.script.hooks || [],
          script: input.script.script || '',
          sellingPoints: input.script.sellingPoints || [],
          targetAudience: input.script.targetAudience || [],
          painPoints: input.script.painPoints || [],
          scenes: input.script.scenes.map((s: any, i: number) => ({
            id: String(s.id || `${newId('scene')}`),
            order: Number(s.order) || i + 1,
            visualPrompt: String(s.visualPrompt || ''),
            narration: String(s.narration || ''),
            duration: Number(s.duration) || baseDuration,
          })),
        }
      } else {
        // 没有脚本，用 LLM 生成
        // 提前校验模型可用（callLlm 内部也会 resolve，这里是为了在拼 prompt 前就失败）
        resolveModel('llm', input.modelId)
        const promptParts: string[] = [`生成一条 ${duration}秒 带货短视频脚本。`]
        promptParts.push(`话题：${input.topic}`)
        const category = categoryPrompt(input.category)
        if (category) promptParts.push(`品类要求：${category}`)
        if (input.style) {
          const style = stylePrompt(input.style)
          // 前端传的是 key；老调用/手填可能直接给中文，保留兜底
          promptParts.push(style ? `风格要求：${style}` : `风格：${input.style}`)
        }
        if (input.productImageUrl) promptParts.push(`商品原图：${input.productImageUrl}（所有分镜必须保持商品原图外观不变形）`)
        if (input.characterImageUrl) promptParts.push(`角色定妆照：${input.characterImageUrl}（跨镜头保持角色外观一致，characterRef 字段填「参考定妆照保持角色外观一致」）`)
        promptParts.push('结构要求：痛点钩子 + 场景演示 + 价格锚点')
        const text = await callLlm({
          type: 'llm',
          modelId: input.modelId,
          system: scriptSystem(duration, input.category, ratio),
          prompt: promptParts.join('\n'),
          json: true,
          signal,
        })
        script = parseScriptJson(text)
      }

      // 模型给的分镜时长可能和用户选的时长不一致：按目标秒数归一，
      // 后续 TTS 时间轴、字幕、ffmpeg 都只用这一份时长。
      script = { ...script, scenes: normalizeSceneDurations(script.scenes, duration) }

      // ---- Step 2: 素材匹配 ----
      throwIfAborted(signal)
      progress(15, { step: 'materials' })
      const workDir = join(tmpdir(), 'ai-video-platform', 'local-video', taskId)
      await mkdir(workDir, { recursive: true })
      const materials = await matchMaterials(script.scenes, workDir)

      // ---- Step 3: TTS 配音 ----
      throwIfAborted(signal)
      progress(25, { step: 'tts' })
      const audioSegments: { path: string; duration: number }[] = []
      for (const scene of script.scenes) {
        throwIfAborted(signal)
        if (!scene.narration?.trim()) continue
        const audioBuffer = await synthesize({
          modelId: input.ttsModelId,
          text: scene.narration,
          voice: input.voice,
        })
        const audioDir = join(tmpdir(), 'ai-video-platform', 'local-video', taskId)
        await mkdir(audioDir, { recursive: true })
        const audioPath = join(audioDir, `tts_${scene.id}.wav`)
        await writeFile(audioPath, audioBuffer)
        audioSegments.push({ path: audioPath, duration: scene.duration })
      }

      // ---- Step 4: 字幕时间轴 ----
      progress(35, { step: 'subtitles' })
      let cursor = 0
      const subtitleCues = script.scenes
        .filter((s) => s.narration?.trim())
        .map((s) => {
          const dur = Math.max(1, Number(s.duration) || baseDuration)
          const cue = { text: s.narration.trim(), start: cursor, end: cursor + dur }
          cursor += dur
          return cue
        })

      // ---- Step 5: FFmpeg 渲染 ----
      throwIfAborted(signal)
      progress(40, { step: 'render' })
      const videoPath = join(workDir, 'output.mp4')
      await composeSlideshow({
        visuals: materials,
        audio: audioSegments.map((seg) => seg.path),
        ratio,
        duration,
        subtitles: input.addSubtitle ? subtitleCues : undefined,
        output: videoPath,
        fps: 24,
        signal,
      })

      progress(95, { step: 'finalize' })

      // ---- Step 6: 存储结果 ----
      const videoId = newId('video')
      const buf = await readFile(videoPath)
      const stored = await storeVideo(buf, `local-video-${taskId}.mp4`)

      const video = {
        id: videoId,
        taskId,
        type: 'create',
        title: script.title,
        url: stored.url,
        thumbnail: '',
        duration,
        size: stored.size,
        format: 'mp4',
        resolution: ratio,
        hasSubtitle: input.addSubtitle || false,
        status: 'ready',
        createdAt: nowIso(),
      }
      insertEntity('videos', video, videoId)

      progress(100, { step: 'done' })
      return stored.url
    },
  })
}

function parseScriptJson(text: string): ScriptResult {
  try {
    return JSON.parse(text)
  } catch {
    throw new ApiError(502, 'LLM 返回的脚本不是合法 JSON')
  }
}

/** 关键词切分：中英混排都能匹配，去掉标点与停用词 */
function keywordsOf(text: string): string[] {
  return String(text || '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 2)
    .slice(0, 8)
}

/**
 * 素材匹配：本地素材库 → 图像模型生成 → 报错
 * 以前这里返回一个不存在的 placeholder.jpg，ffmpeg 必然失败；现在任一环节都给出真实素材，
 * 拿不到就带着可操作提示失败，不再拼出黑屏成片。
 */
async function matchMaterials(
  scenes: Scene[],
  workDir: string,
): Promise<{ path: string; duration: number }[]> {
  const results: { path: string; duration: number }[] = []
  const missing: string[] = []

  for (const [index, scene] of scenes.entries()) {
    const local = findLocalMaterial(scene.visualPrompt)
    if (local) {
      results.push({ path: local, duration: scene.duration })
      continue
    }
    try {
      const buf = await generateImage({
        prompt: scene.visualPrompt || scene.narration || '带货短视频场景',
      })
      const imagePath = join(workDir, `scene-${index + 1}.jpg`)
      await writeFile(imagePath, buf)
      results.push({ path: imagePath, duration: scene.duration })
    } catch {
      missing.push(scene.visualPrompt || `分镜${index + 1}`)
    }
  }

  if (!results.length) {
    throw new ApiError(
      400,
      `没有可用素材：素材库未匹配到画面，且图像生成不可用（${missing.slice(0, 2).join('、') || '未配置图像模型'}）。请先上传素材，或在设置页配置默认图像模型`,
    )
  }
  return results
}

/** 从本地素材库按关键词找一条图片/视频，返回磁盘路径 */
function findLocalMaterial(visualPrompt: string): string | null {
  const words = keywordsOf(visualPrompt)
  if (!words.length) return null
  // rel 存在 data JSON 里，不是 materials 的物理列（校验过表结构）。
  // 先用 JSON 函数过滤，再在 JS 侧兜底解析，兼容 SQLite 未启用 JSON1 的情况。
  const rows = db
    .prepare("SELECT name, tags, data FROM materials ORDER BY created_at DESC LIMIT 200")
    .all() as { name: string; tags: string; data: string }[]
  const hit = rows.find((row) => {
    const haystack = `${row.name || ''} ${row.tags || ''}`.toLowerCase()
    return words.some((w) => haystack.includes(w))
  })
  if (!hit) return null
  let rel = ''
  try { rel = String(JSON.parse(hit.data)?.rel || '') } catch { /* 损坏 data 忽略 */ }
  if (!rel) return null
  try {
    return requireStoredPath(rel)
  } catch {
    return null
  }
}

/** 存储视频文件到项目存储 */
async function storeVideo(buf: Buffer, filename: string): Promise<{ url: string; size: number }> {
  // 使用本项目的 storeBuffer 方法
  const { storeBuffer, publicUrl, MAX_VIDEO_STORE_SIZE } = await import('../../storage.js')
  const stored = await storeBuffer('uploads', buf, filename, MAX_VIDEO_STORE_SIZE)
  // storeBuffer 返回的是不带签名的裸地址（/files/...），直接给 <video src> 会被 /files 验签 403。
  // 成片是长期数据，入库/返回都必须是签名地址。
  return { url: publicUrl(stored.rel), size: stored.size }
}
