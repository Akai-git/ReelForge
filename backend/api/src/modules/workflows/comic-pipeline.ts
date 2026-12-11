import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createPipeline } from '../jobs/index.js'
import { ApiError } from '../../response.js'
import { config } from '../../config.js'
import { newId, nowIso } from '../../ids.js'
import { insertEntity } from '../data/index.js'
import { type TaskRecord } from '../jobs/index.js'
import {
  generateScript, generateCharacters, estimateTotalDuration,
  type ComicJobInput,
} from './comic/script.js'
import { generatePanels } from './comic/panels.js'
import {
  generatePanelImages, generatePanelClips, generateAlignedDialogue, renderComicVideo,
} from './comic/media.js'

/**
 * 启动漫剧生成任务
 * 参照 ArcReel 的任务调度：文本任务共享进程级额度，最多同时 16 条
 */
/** 画幅 × 分辨率档位 → 成片像素；档位缺省按 1080p 基准解释（老任务行为不变） */
function comicPixelSize(ratio: string, resolution?: string): { width: number; height: number } {
  const base = ratio === '16:9'
    ? { width: 1920, height: 1080 }
    : ratio === '1:1'
      ? { width: 1080, height: 1080 }
      : ratio === '3:4'
        ? { width: 1080, height: 1440 }
        : { width: 1080, height: 1920 }
  const scale = resolution === '480p' ? 480 / 1080 : resolution === '720p' ? 720 / 1080 : 1
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2)
  return { width: even(base.width * scale), height: even(base.height * scale) }
}

/**
 * 面板图要让上游视频模型自己按 URL 取回来，本地地址它取不到。
 * 提交前先拦一道，避免脚本 + 分镜 + 面板图全部跑完才在下载那一步失败。
 */
function assertPublicImageHost(): void {
  const base = String(config.publicBaseUrl || '')
  if (/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(base)) {
    throw new ApiError(400, '选了视频模型逐镜生成时，面板图需要公网可访问：请把 PUBLIC_BASE_URL 配成公网地址后重启服务（当前是本地地址）')
  }
}

export function startComicJob(input: ComicJobInput): TaskRecord {
  const ratio = input.ratio || '9:16'
  const duration = input.duration || 60
  const size = comicPixelSize(ratio, input.resolution)
  // 选了视频模型就要把面板图交给上游按 URL 取：本地地址它取不到。
  // 这个检查必须放在最前面——过去在 generatePanelClips 里，等脚本、分镜、面板图
  // 全部生成完（几分钟 + 已花掉图片模型额度）才报错，白跑一轮。
  if (input.videoModelId) assertPublicImageHost()

  return createPipeline({
    kind: 'comic',
    taskId: input.taskId,
    fields: {
      sourceText: input.sourceText,
      duration,
      ratio,
      resolution: input.resolution || '',
      width: size.width,
      height: size.height,
      characterConsistency: input.characterConsistency || false,
      // 选用的模型落进任务 data：多平台并存时，回看任务要知道这一条跑的是哪个模型
      ...(input.modelId ? { llmModelId: input.modelId } : {}),
      ...(input.imageModelId ? { imageModelId: input.imageModelId } : {}),
      ...(input.videoModelId ? { videoModelId: input.videoModelId } : {}),
      ...(input.ttsModelId ? { ttsModelId: input.ttsModelId } : {}),
      ...(input.voice ? { voice: input.voice } : {}),
      ...(input.avatarUrl ? { avatarUrl: input.avatarUrl } : {}),
      ...(input.productId ? { productId: input.productId } : {}),
      ...(input.style ? { style: input.style } : {}),
    },
    failureMessage: '漫剧生成失败',
    run: async ({ taskId, progress, signal }) => {
      // ---- Step 1: LLM 剧本拆解 ----
      // 商品策划阶段已经产出分镜时直接复用：同一份剧本既在页面上给用户确认过，
      // 也在这里出片，避免模型两次拆解结果不一致。
      progress(5, { step: 'script' })
      const episodes = input.episodes?.length ? input.episodes : await generateScript(input)

      // ---- Step 2: 角色一致性约束 ----
      progress(15, { step: 'characters' })
      const characters = await generateCharacters(input, episodes)

      // ---- Step 3: 分镜细化 ----
      // characters 必须带下去：面板提示词要注入角色外观，否则同一角色在相邻镜头里长得不一样
      progress(25, { step: 'storyboard' })
      const panels = await generatePanels(input, episodes, characters)

      // ---- Step 4: 漫画面板生成 ----
      progress(35, { step: 'panels' })
      const panelImages = await generatePanelImages(input, panels)

      // ---- Step 4b: 选了视频模型才逐镜做图生视频（没选就静态图+FFmpeg） ----
      let visuals: { path: string; sceneId: string }[] = panelImages
      if (input.videoModelId) {
        progress(42, { step: 'clips', hint: '按所选视频模型逐镜生成片段' })
        // 单段时长不能超所选模型能力：前端按模型预设算出 clipSeconds 传下来，
        // 缺失时退回 5 秒（最保守，任何视频模型都吃得了），别再拿总时长平均分。
        const ideal = Math.round(duration / Math.max(1, panelImages.length))
        const cap = Math.max(2, Number(input.clipSeconds) || 5)
        const perPanel = Math.max(2, Math.min(cap, ideal))
        visuals = await generatePanelClips(input, panelImages, perPanel, signal)
      }

      // ---- Step 5+6: TTS 配音 + 字幕对齐（全模型链路）----
      // 逐句走 TTS 模型合成 → ffprobe 实测每句真实时长 → 字幕时间轴按真实时长累加。
      // 文字用脚本原文（不拿 ASR 识别，避免商品名被识别错），音字严格同步。
      progress(50, { step: 'tts' })
      const audioDir = join(tmpdir(), 'ai-video-platform', 'comic', 'audio', taskId)
      const { audioSegments, subtitles, totalDuration } = await generateAlignedDialogue(
        input, episodes, audioDir, signal,
      )
      progress(55, { step: 'subtitles' })

      // ---- Step 7: FFmpeg 合成（画面按真实配音时长铺，字幕同步烧录）----
      progress(60, { step: 'render' })
      const videoPath = await renderComicVideo({
        visuals,
        audioSegments,
        subtitles,
        videoPath: join(tmpdir(), 'ai-video-platform', 'comic', `${taskId}_output.mp4`),
        // 用实测配音总时长驱动画面铺排，别再用脚本估的 duration——否则音画字幕对不上
        duration: totalDuration || duration,
        ratio,
        width: size.width,
        height: size.height,
        addSubtitle: input.addSubtitle || false,
        signal,
      })

      // ---- Step 8: 存储结果 ----
      progress(95, { step: 'finalize' })
      const buf = await readFile(videoPath)
      // storeBuffer 返回的是不带签名的裸地址（/files/...），它喂给 <video src> 会被 /files 验签直接 403。
      // 成片是长期数据，入库和返回值都要用签名地址。
      const { storeBuffer, publicUrl, MAX_VIDEO_STORE_SIZE } = await import('../../storage.js')
      const stored = await storeBuffer('videos', buf, `comic-${taskId}.mp4`, MAX_VIDEO_STORE_SIZE)
      const signedUrl = publicUrl(stored.rel)

      const videoId = newId('video')
      const video = {
        id: videoId,
        taskId,
        type: 'comic',
        title: episodes[0]?.title || input.sourceText.slice(0, 30),
        url: signedUrl,
        thumbnail: '',
        duration: Math.round(totalDuration || estimateTotalDuration(episodes)),
        size: stored.size,
        format: 'mp4',
        resolution: ratio,
        hasSubtitle: input.addSubtitle || false,
        status: 'ready',
        createdAt: nowIso(),
      }
      insertEntity('videos', video, videoId)

      progress(100, { step: 'done' })
      return signedUrl
    },
  })
}
