import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { ApiError } from '../../response.js'
import { transcribe, callLlm } from '../ai/index.js'
import { storeBuffer, publicUrl, requireStoredPath } from '../../storage.js'
import { insertEntity } from '../data/index.js'
import { newId, nowIso } from '../../ids.js'

const execFileAsync = promisify(execFile)
const ffmpeg = 'ffmpeg'

interface Highlight { start: number; end: number; title: string }

/**
 * 视频切片（集成自 AutoClip/FunClip 的核心思路，不依赖其源码）：
 * 上传长视频 → ffmpeg 抽音轨 → ASR 转写 → LLM 选高光段 → ffmpeg 竖屏切片 → 落库。
 * 全程用主应用已有的 ASR/LLM 抽象 + 本机 ffmpeg，CPU 可跑。
 */
export async function sliceVideo(buffer: Buffer, filename: string, asrModelId?: string): Promise<{
  transcript: string
  highlights: Highlight[]
  clips: { id: string; title: string; url: string; duration: number }[]
}> {
  const source = storeBuffer('uploads', buffer, filename)
  const sourcePath = requireStoredPath(source.rel)

  // 1) 抽音轨（16k 单声道，ASR 友好）
  const audioPath = source.rel.replace(/uploads\//, 'uploads/_slice_audio.wav')
  const audioAbs = requireStoredPath(audioPath, { mustExist: false })
  try {
    await execFileAsync(ffmpeg, [
      '-y', '-i', sourcePath, '-vn', '-ac', '1', '-ar', '16000', audioAbs,
    ])
  } catch {
    throw new ApiError(502, 'ffmpeg 抽音轨失败，请确认已安装 ffmpeg')
  }

  // 2) ASR 转写（未配 ASR 模型时明确报错，不伪造）
  let transcript = ''
  try {
    const audioBuf = await import('node:fs/promises').then((m) => m.readFile(audioAbs))
    transcript = await transcribe({ modelId: asrModelId, audio: audioBuf, filename: 'audio.wav' })
  } catch (error) {
    throw new ApiError(502, error instanceof Error ? `语音识别失败：${error.message}` : '语音识别失败，请先配置默认 ASR 模型')
  }

  if (!transcript.trim()) {
    throw new ApiError(400, '未识别到台词，无法选段切片；请上传有人说话的视频')
  }

  // 3) LLM 选高光段（输出带时间码的 JSON）
  const durationSec = await probeDuration(sourcePath)
  const system = '你是短视频高光剪辑助手。只输出 JSON，不要解释。字段：highlights([{start(number,秒), end(number,秒), title(string)}])。挑出最值得单独成片的高光片段，每段 5-30 秒，按时间先后排序。'
  const prompt = `视频时长约 ${Math.round(durationSec)} 秒，台词转写如下：\n${transcript}\n请挑出高光片段（时间码从 0 开始，单位秒）。`
  const text = await callLlm({ system, prompt, json: true })
  const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  let parsed: { highlights?: Highlight[] }
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    throw new ApiError(502, '模型返回的高光段不是合法 JSON，请重试')
  }
  const highlights: Highlight[] = (parsed.highlights || [])
    .filter((h) => Number(h?.start) >= 0 && Number(h?.end) > Number(h?.start))
    .slice(0, 12)
  if (!highlights.length) {
    throw new ApiError(400, '没有选出高光片段，请换更长的视频或重试')
  }

  // 4) ffmpeg 竖屏切片（9:16，居中裁切）
  const clips: { id: string; title: string; url: string; duration: number }[] = []
  for (const h of highlights) {
    const start = Math.max(0, Number(h.start))
    const end = Math.min(durationSec, Number(h.end))
    const dur = Math.max(1, end - start)
    const clipRel = `videos/${newId()}.mp4`
    // 竖屏 9:16：高度取源高，宽度 = 高*9/16，居中裁切
    const clipAbs = requireStoredPath(clipRel, { mustExist: false })
    try {
      await execFileAsync(ffmpeg, [
        '-y', '-ss', String(start), '-to', String(end), '-i', sourcePath,
        '-vf', 'crop=ih*9/16:ih',
        '-r', '30', '-c:v', 'libx264', '-preset', 'fast', '-crf', '23',
        '-c:a', 'aac', '-b:a', '128k', clipAbs,
      ])
    } catch {
      continue // 单段失败跳过，不影响其余
    }
    const id = newId('video')
    insertEntity('videos', {
      id, taskId: '', type: 'slice', title: String(h.title || '切片').slice(0, 60),
      url: publicUrl(clipRel), thumbnail: '', duration: Math.round(dur), size: 0,
      format: 'mp4', resolution: '9:16', hasSubtitle: false, status: 'ready', createdAt: nowIso(),
    }, id)
    clips.push({ id, title: String(h.title || '切片').slice(0, 60), url: publicUrl(clipRel), duration: Math.round(dur) })
  }

  if (!clips.length) throw new ApiError(502, '切片全部失败，请检查 ffmpeg 与视频格式')
  return { transcript, highlights, clips }
}

/** 用 ffprobe 取视频时长（秒） */
async function probeDuration(videoPath: string): Promise<number> {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of',
      'default=noprint_wrappers=1:nokey=1', videoPath,
    ])
    return Number(stdout.trim()) || 0
  } catch {
    return 0
  }
}
