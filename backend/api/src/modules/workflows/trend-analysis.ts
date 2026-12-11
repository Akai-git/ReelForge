import fs from 'node:fs'
import path from 'node:path'
import { ApiError } from '../../response.js'
import { tenantRoot } from '../../tenant.js'
import { assertSafeOutboundUrl } from '../../security.js'
import { runCli } from '../analysis/index.js'
import { transcribe } from '../ai/index.js'
import { analyzeContent } from './pipeline.js'
import { MAX_VIDEO_STORE_SIZE, publicUrl, storeBuffer } from '../../storage.js'
import { detectVideoLinkPlatform } from './video-link-analysis.js'

const CLI_PLATFORM: Record<string, string> = {
  douyin: 'douyin',
  kuaishou: 'kuaishou',
  xhs: 'xhs',
  xiaohongshu: 'xhs',
}

const PLATFORM_LABEL: Record<string, string> = {
  douyin: '抖音',
  kuaishou: '快手',
  xhs: '小红书',
  xiaohongshu: '小红书',
}

/** 下载分析会把原片读进内存，不能直接按 2GB 的落盘上限放行 */
const MAX_ANALYZE_BYTES = 500 * 1024 * 1024

function platformOf(raw: string, url: string): string {
  const value = String(raw || '').trim().toLowerCase()
  const detected = detectVideoLinkPlatform(url)
  const candidate = value || detected
  const mapped = CLI_PLATFORM[candidate] || CLI_PLATFORM[detected] || ''
  if (!mapped) {
    throw new ApiError(400, '目前只支持从抖音 / 快手 / 小红书链接下载视频')
  }
  return mapped
}

interface TrendVideoFile {
  path: string
  type?: string
  url?: string | null
  size?: number
}

/**
 * 从爆款链接下载原片并做内容拆解。
 *
 * 这里把「下载」和「分析」放在同一个后端调用里：
 * - 前端只需要选择一个爆款或粘贴链接；
 * - 下载文件在租户临时目录，读入后立即清掉，不把采集缓存当业务素材；
 * - ASR 失败时如实返回 warning，不伪造台词；
 * - 分析成功才写 uploads 并返回可播放 URL，供页面预览/复刻。
 */
export async function analyzeTrendVideo(params: {
  url: string
  platform?: string
  modelId?: string
}): Promise<Record<string, any>> {
  const url = String(params.url || '').trim()
  if (!url) throw new ApiError(400, '请提供爆款视频链接')
  assertSafeOutboundUrl(url)
  const platform = platformOf(String(params.platform || ''), url)
  const label = PLATFORM_LABEL[platform] || platform

  const dir = path.join(tenantRoot(), 'trend-downloads', `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`)
  fs.mkdirSync(dir, { recursive: true })
  const cleanup = () => {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 临时目录清理失败不影响结果 */ }
  }

  try {
    let files: TrendVideoFile[] = []
    try {
      const env: any = await runCli([platform, 'item', 'download', url, '--dir', dir], {
        // 下载 100MB 级原片可能超过默认采集超时；仍受 URL/平台白名单与登录态约束
        timeoutMs: 300_000,
      })
      files = Array.isArray(env?.data) ? env.data : []
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error || '')
      if (/AUTH_REQUIRED|AUTH_EXPIRED|登录|login|扫码/i.test(text)) {
        throw new ApiError(401, `${label}需要先登录采集账号，请到「设置 → 采集账号登录」扫码后再试`)
      }
      throw new ApiError(502, `${label}原片下载失败：${text || '采集内核没有返回文件'}`)
    }

    const videoFile = files.find((item) => item && item.type === 'video') || files.find((item) => item && /\.(mp4|mov|webm)$/i.test(item.path))
    if (!videoFile?.path || !fs.existsSync(videoFile.path)) {
      throw new ApiError(502, `${label}没有下载到视频文件，可能是链接失效或作品已删除`)
    }
    const stat = fs.statSync(videoFile.path)
    if (!stat.size) throw new ApiError(502, '下载到的视频文件为空')
    if (stat.size > MAX_ANALYZE_BYTES) throw new ApiError(413, '视频超过 500MB，无法在线分析')

    const buffer = fs.readFileSync(videoFile.path)
    const stored = storeBuffer('uploads', buffer, path.basename(videoFile.path), MAX_VIDEO_STORE_SIZE)
    const video = { url: publicUrl(stored.url), rel: stored.rel, size: stored.size }

    let transcript = ''
    let warning = ''
    try {
      transcript = await transcribe({ audio: buffer, filename: path.basename(videoFile.path) })
    } catch (error) {
      warning = error instanceof Error ? error.message : '语音识别失败'
    }
    if (!transcript.trim()) {
      return {
        title: '未命名视频',
        sourceUrl: url,
        sourcePlatform: platform,
        video,
        transcript: '',
        hooks: [],
        script: '',
        sellingPoints: [],
        targetAudience: [],
        painPoints: [],
        scenes: [],
        warning: warning || '未识别到台词，请先配置默认 ASR 模型后再分析',
      }
    }

    const analysis = await analyzeContent({ kind: 'video', content: transcript, modelId: params.modelId })
    return {
      ...analysis,
      title: String(analysis.title || '参考视频拆解'),
      sourceUrl: url,
      sourcePlatform: platform,
      video,
      transcript,
    }
  } finally {
    cleanup()
  }
}
