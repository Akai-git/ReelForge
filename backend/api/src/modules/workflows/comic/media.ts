import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ApiError } from '../../../response.js'
import { generateImage, generateImageWithReferences, queryVideoJob, submitVideoJob } from '../../ai/index.js'
import { absoluteUrl, publicUrl, storeBuffer } from '../../../storage.js'
import { config } from '../../../config.js'
import { safeFetch } from '../../../security.js'
import { composeSlideshow, type SubtitleCue } from '../../media/index.js'
import {
  synthesizeAlignedLines, cuesFromAlignedLines, alignedTotalDuration,
  type AlignedAudioSegment,
} from '../../media/index.js'
import type { ComicJobInput, Episode } from './script.js'
import type { PanelInfo } from './panels.js'

const COMIC_DIR = join(tmpdir(), 'ai-video-platform', 'comic')

/** sceneId 来自 LLM 输出，只能当文件名用，绝不能带路径分隔符 */
function safeSceneId(sceneId: string, fallback: string): string {
  const cleaned = String(sceneId || '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)
  return cleaned || fallback
}

/**
 * Step 4: 漫画面板图像生成
 * 走租户配置的图像模型（OpenAI 兼容 /images/generations），没有模型就明确报错，
 * 不再写占位文件——空图拼出来的「成片」比失败更难排查。
 */
export async function generatePanelImages(
  input: ComicJobInput,
  panels: PanelInfo[],
): Promise<{ path: string; sceneId: string; url: string }[]> {
  if (!panels.length) throw new ApiError(400, '分镜为空，无法生成漫画面板')
  const imageDir = join(COMIC_DIR, 'panels')
  await mkdir(imageDir, { recursive: true })

  const results: { path: string; sceneId: string; url: string }[] = []
  for (const [index, panel] of panels.entries()) {
    const sceneId = safeSceneId(panel.sceneId, `panel_${index + 1}`)
    const prompt = [
      '漫画分镜画面，竖构图，画面干净、人物与商品清晰',
      panel.visualPrompt,
      panel.cameraAngle ? `镜头：${panel.cameraAngle}；景别：${panel.panelType}` : '',
      input.characterConsistency ? '保持角色外观与定妆照一致，面部/发型/服装不得漂移' : '',
    ]
      .filter(Boolean)
      .join('\n')

    // 选了人物图就带参考图出图（角色一致性才有依据）；模型不支持参考图时退回纯文生图，
    // 不能让「多带一张图」把整条漫剧任务打挂。
    let buf: Buffer
    if (input.avatarUrl) {
      try {
        buf = await generateImageWithReferences({
          modelId: input.imageModelId,
          prompt,
          images: [{ url: absoluteUrl(input.avatarUrl), filename: `avatar-${sceneId}.png` }],
        })
      } catch (error) {
        console.warn(
          `[comic] 面板 ${sceneId} 带人物参考失败，退回纯文生图：${error instanceof Error ? error.message : String(error)}`,
        )
        buf = await generateImage({ modelId: input.imageModelId, prompt })
      }
    } else {
      buf = await generateImage({ modelId: input.imageModelId, prompt })
    }
    const imagePath = join(imageDir, `${sceneId}.jpg`)
    await writeFile(imagePath, buf)
    // 面板图同时落进存储：选了视频模型时要给上游一个能自己取到的图片地址
    const stored = storeBuffer('uploads', buf, `comic-panel-${sceneId}.jpg`)
    results.push({ path: imagePath, sceneId, url: publicUrl(stored.rel) })
  }

  return results
}

/**
 * Step 4b: 面板图 → 动态片段（仅当用户显式选了视频模型）
 *
 * 不选视频模型时走「静态图 + FFmpeg 幻灯片」，这也是过去唯一的行为；
 * 选了就逐镜做图生视频，再把片段交给 FFmpeg 按配音时长拼接。
 */
export async function generatePanelClips(
  input: ComicJobInput,
  panels: { path: string; sceneId: string; url: string }[],
  clipSeconds: number,
  signal: AbortSignal,
): Promise<{ path: string; sceneId: string }[]> {
  if (!panels.length) return []
  // 上游模型要自己按 URL 取图，127.0.0.1 它取不到：先说清楚原因，别等 20 秒后才报 HTTP 400
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(String(config.publicBaseUrl || ''))) {
    throw new ApiError(400, '漫剧用视频模型生成片段时，面板图需要公网可访问：请把 PUBLIC_BASE_URL 配成公网地址后重启服务（当前是本地地址）')
  }

  const clipDir = join(COMIC_DIR, 'clips')
  await mkdir(clipDir, { recursive: true })
  const seconds = Math.min(Math.max(Math.round(clipSeconds || 5), 5), 15)
  // 并发路数：默认 2。串行时 10 镜最坏要一小时（每镜 6 分钟轮询上限），
  // 一个漫剧任务就能把全局并发槽占掉半小时以上；并发太高又会撞上游限频，2-3 路是稳态值。
  const concurrency = Math.max(1, Math.min(4, Number(process.env.COMIC_CLIP_CONCURRENCY) || 2))
  // 总时限：单镜有轮询上限，多镜串起来仍可能无限拉长，再加一道总闸
  const deadline = Date.now() + Math.max(60_000, Number(process.env.COMIC_CLIP_TIMEOUT_MS) || 15 * 60 * 1000)
  const clips: ({ path: string; sceneId: string } | null)[] = new Array(panels.length).fill(null)

  /** 单镜：提交图生视频 → 退避轮询 → 下载落盘 */
  async function renderOne(index: number, panel: { path: string; sceneId: string; url: string }): Promise<void> {
    if (signal.aborted) throw new ApiError(499, '任务已取消')
    const label = `第 ${index + 1} 个镜头`
    const submitted = await submitVideoJob({
      modelId: input.videoModelId,
      prompt: '沿用给定画面的构图与人物，做轻微自然动作与缓慢运镜，不得改变角色外观、服装与商品细节',
      imageUrl: panel.url,
      duration: seconds,
      ratio: input.ratio || '9:16',
    })

    let videoUrl = ''
    for (let attempt = 0; ; attempt += 1) {
      if (signal.aborted) throw new ApiError(499, '任务已取消')
      if (Date.now() > deadline) throw new ApiError(504, `${label}等待超时（超过整体时限），请稍后到任务列表查看`)
      // 退避轮询：3s → 5s → 8s。短任务快速拿结果，长任务不刷无谓请求
      const wait = attempt < 2 ? 3000 : attempt < 5 ? 5000 : 8000
      await new Promise((resolve) => setTimeout(resolve, wait))
      const status = await queryVideoJob(submitted.taskId, input.videoModelId)
      if (status.status === 'failed') {
        throw new ApiError(502, `${label}生成失败：${status.error || '云端视频生成失败'}`)
      }
      if (status.status === 'done' && status.videoUrl) { videoUrl = status.videoUrl; break }
    }

    const response = await safeFetch(videoUrl, { signal: AbortSignal.timeout(120_000) })
    if (!response.ok) throw new ApiError(502, `${label}下载失败（HTTP ${response.status}）`)
    const buf = Buffer.from(await response.arrayBuffer())
    const clipPath = join(clipDir, `${safeSceneId(panel.sceneId, `clip_${index + 1}`)}.mp4`)
    await writeFile(clipPath, buf)
    clips[index] = { path: clipPath, sceneId: panel.sceneId }
  }

  // 固定并发的工作池：按顺序取镜头，谁先空闲谁取下一个
  let cursor = 0
  async function worker(): Promise<void> {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= panels.length) return
      await renderOne(index, panels[index])
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, panels.length) }, () => worker()))

  return clips.filter(Boolean) as { path: string; sceneId: string }[]
}

/** 把剧本台词拍平成「口播文本 + 字幕文字」行，配音与字幕共用同一份来源 */
function collectDialogueLines(episodes: Episode[]): { text: string; subtitle: string; fallbackDuration: number }[] {
  const lines: { text: string; subtitle: string; fallbackDuration: number }[] = []
  for (const ep of episodes) {
    for (const scene of ep.scenes) {
      if (scene.dialogue?.trim()) {
        lines.push({ text: scene.dialogue.trim(), subtitle: scene.dialogue.trim(), fallbackDuration: scene.duration || 5 })
      }
      if (scene.narration?.trim()) {
        lines.push({ text: `【旁白】${scene.narration.trim()}`, subtitle: `【旁白】${scene.narration.trim()}`, fallbackDuration: scene.duration || 5 })
      }
    }
  }
  return lines
}

/**
 * 全模型链路：逐句 TTS 合成 → ffprobe 实测真实时长 → 字幕按真实时长对齐。
 * 文字用脚本原文、时间戳来自真实语音，音字严格同步（不再用预估时长硬排字幕）。
 */
export async function generateAlignedDialogue(
  input: ComicJobInput,
  episodes: Episode[],
  dir: string,
  signal?: AbortSignal,
): Promise<{ audioSegments: AlignedAudioSegment[]; subtitles: SubtitleCue[]; totalDuration: number }> {
  const lines = collectDialogueLines(episodes)
  if (!lines.length) throw new ApiError(400, '剧本没有台词或旁白，无法配音')
  const audioSegments = await synthesizeAlignedLines({
    lines,
    ttsModelId: input.ttsModelId,
    voice: input.voice,
    cloneModelId: input.cloneModelId,
    dir,
    signal,
  })
  return {
    audioSegments,
    subtitles: cuesFromAlignedLines(audioSegments),
    totalDuration: alignedTotalDuration(audioSegments),
  }
}

/**
 * Step 7: FFmpeg 渲染
 * 面板图按时间轴铺开 + TTS 串播 + 可选字幕
 */
export async function renderComicVideo(params: {
  /** 面板图或动态片段，按分镜顺序 */
  visuals: { path: string; sceneId: string }[]
  audioSegments: { path: string; duration: number }[]
  subtitles?: SubtitleCue[]
  videoPath: string
  duration: number
  ratio: string
  width?: number
  height?: number
  addSubtitle: boolean
  signal: AbortSignal
}): Promise<string> {
  const { visuals, audioSegments, subtitles, videoPath, duration, ratio, width, height, addSubtitle, signal } = params
  if (!visuals.length) throw new ApiError(400, '没有漫画面板，无法合成视频')

  // 按配音片段的真实时长分配画面，但成片总长必须服从用户选择的时长：
  // 配音比目标长时由 ffmpeg 裁掉尾部，短时补静音/冻结帧，不能反过来把成片撑长。
  const audioTotal = audioSegments.reduce((sum, s) => sum + (Number(s.duration) || 0), 0)
  const requested = Number(duration) || 0
  const total = requested > 0 ? Math.max(1, requested) : Math.max(1, audioTotal, visuals.length)

  await composeSlideshow({
    visuals: visuals.map((img) => ({ path: img.path, duration: total / visuals.length })),
    audio: audioSegments.map((s) => s.path),
    ratio,
    width,
    height,
    duration: total,
    subtitles: addSubtitle ? subtitles : undefined,
    output: videoPath,
    fps: 24,
    signal,
  })
  return videoPath
}
