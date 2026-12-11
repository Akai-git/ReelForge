
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readFile } from 'node:fs/promises'
import { ApiError } from '../../response.js'
import { transcribe, callLlm } from '../ai/index.js'
import { storeBuffer, publicUrl, requireStoredPath } from '../../storage.js'
import { insertEntity } from '../data/index.js'
import { newId, nowIso } from '../../ids.js'

const execFileP = promisify(execFile)

export interface SilenceSegment {
  start: number
  end: number
}

export interface EnergyScore {
  start: number
  end: number
  score: number // 0-100
  energy: 'high' | 'medium' | 'low'
}

export interface KouboClip {
  id: string
  title: string
  url: string
  duration: number
  start: number
  end: number
  energy: string
  score: number
}

/** 检测静音段 */
async function detectSilence(videoPath: string, threshold: number = -30, minDuration: number = 0.5): Promise<SilenceSegment[]> {
  try {
    const { stdout } = await execFileP('ffmpeg', [
      '-i', videoPath,
      '-af', `silencedetect=noise=${threshold}dB:d=${minDuration}`,
      '-f', 'null', '-',
    ])
    const segments: SilenceSegment[] = []
    const starts: number[] = []
    const matches = stdout.matchAll(/silence_start: ([\d.]+)/g)
    for (const m of matches) starts.push(parseFloat(m[1]))
    const ends: number[] = []
    const endMatches = stdout.matchAll(/silence_end: ([\d.]+)/g)
    for (const m of endMatches) ends.push(parseFloat(m[1]))
    for (let i = 0; i < starts.length; i++) {
      segments.push({ start: starts[i], end: ends[i] || starts[i] + minDuration })
    }
    return segments
  } catch {
    return []
  }
}

/** 计算能量评分（基于音量波动） */
async function computeEnergyScores(videoPath: string, duration: number, segmentLength: number = 5): Promise<EnergyScore[]> {
  const scores: EnergyScore[] = []
  try {
    // 用 ffmpeg 的 astats 获取每段音量统计
    for (let t = 0; t < duration; t += segmentLength) {
      const end = Math.min(duration, t + segmentLength)
      try {
        const { stdout } = await execFileP('ffmpeg', [
          '-ss', String(t), '-t', String(segmentLength), '-i', videoPath,
          '-af', 'astats=metadata=1:reset=1', '-f', 'null', '-',
        ])
        // 提取 RMS 音量和峰值
        const rmsMatch = stdout.match(/RMS level dB:\s*(-?[\d.]+)/)
        const peakMatch = stdout.match(/Peak level dB:\s*(-?[\d.]+)/)
        const rms = rmsMatch ? parseFloat(rmsMatch[1]) : -60
        const peak = peakMatch ? parseFloat(peakMatch[1]) : -60

        // 能量分：RMS 越高越有能量，峰值与 RMS 差值越大越有起伏
        const levelScore = Math.max(0, Math.min(100, (rms + 60) * (100 / 60)))
        const dynamicScore = Math.max(0, Math.min(100, (peak - rms) * 10))
        const score = Math.round(levelScore * 0.6 + dynamicScore * 0.4)
        scores.push({
          start: t,
          end: end,
          score,
          energy: score >= 70 ? 'high' : score >= 40 ? 'medium' : 'low',
        })
      } catch {
        scores.push({ start: t, end, score: 0, energy: 'low' })
      }
    }
  } catch {
    // ffmpeg 失败时返回空
  }
  return scores
}

/** 自动去除静音段，返回可用时间段 */
function removeSilence(duration: number, silences: SilenceSegment[], buffer: number = 0.3): Array<{ start: number; end: number }> {
  const segments: Array<{ start: number; end: number }> = []
  let cursor = 0
  for (const s of silences) {
    if (s.start > cursor + buffer) {
      segments.push({ start: cursor, end: s.start })
    }
    cursor = Math.max(cursor, s.end)
  }
  if (cursor < duration) {
    segments.push({ start: cursor, end: duration })
  }
  return segments.filter((s) => s.end - s.start >= 2) // 至少 2 秒
}

/** koubo-pipeline 主函数：口播视频自动剪辑 */
export async function kouboAutoEdit(buffer: Buffer, filename: string, asrModelId?: string): Promise<{
  transcript: string
  clips: KouboClip[]
  silenceRemoved: number
  energyScores: EnergyScore[]
}> {
  const source = storeBuffer('uploads', buffer, filename)
  const sourcePath = requireStoredPath(source.rel)

  // 1) 获取时长
  const duration = await probeDuration(sourcePath)
  if (duration <= 0) throw new ApiError(400, '无法读取视频时长')

  // 2) 静音检测
  const silences = await detectSilence(sourcePath)
  const silenceDuration = silences.reduce((sum, s) => sum + (s.end - s.start), 0)
  /**
   * 可用（有声）区间。
   *
   * 上一版算出来就丢了：prompt 里对模型说「已去除静音段」，切片却直接按原始时间轴
   * `-ss/-to` 截取 —— 静音根本没被删，模型按「去静音后的时间轴」挑片段，切出来两头带静音。
   * 这里不再假装去静音（真正去静音要重编码整条时间轴，风险大），改成：
   *   ① prompt 里如实给出静音区间，让模型主动避开；
   *   ② 切片后按可用区间占比过滤，静音过半的片段直接丢弃。
   */
  const usableSegments = removeSilence(duration, silences)
  const usableRatio = (start: number, end: number): number => {
    const total = end - start
    if (total <= 0) return 0
    const usable = usableSegments.reduce(
      (acc, seg) => acc + Math.max(0, Math.min(end, seg.end) - Math.max(start, seg.start)),
      0,
    )
    return usable / total
  }

  // 3) 能量评分
  const energyScores = await computeEnergyScores(sourcePath, duration)

  // 4) 抽音轨 + ASR 转写
  const audioPath = source.rel.replace(/uploads\//, 'uploads/_koubo_audio.wav')
  const audioAbs = requireStoredPath(audioPath, { mustExist: false })
  try {
    await execFileP('ffmpeg', ['-y', '-i', sourcePath, '-vn', '-ac', '1', '-ar', '16000', audioAbs])
  } catch {
    throw new ApiError(502, 'ffmpeg 抽音轨失败')
  }

  let transcript = ''
  try {
    const audioBuf = await readFile(audioAbs)
    transcript = await transcribe({ modelId: asrModelId, audio: audioBuf, filename: 'audio.wav' })
  } catch (error) {
    throw new ApiError(502, error instanceof Error ? `语音识别失败：${error.message}` : '语音识别失败')
  }

  if (!transcript.trim()) {
    throw new ApiError(400, '未识别到台词，请上传有人说话的视频')
  }

  // 5) LLM 选高光段（结合能量评分）
  const energyText = energyScores
    .filter((e) => e.energy === 'high')
    .map((e) => `${e.start.toFixed(0)}-${e.end.toFixed(0)}s(${e.energy},${e.score})`)
    .join(', ')
  const system = '你是口播短视频高光剪辑助手。只输出 JSON，不要解释。字段：clips([{start(number,秒), end(number,秒), title(string)}])。挑出最值得单独成片的高光片段，每段 5-30 秒，优先选高能量时段，按时间先后排序。'
  const prompt = `视频时长约 ${Math.round(duration)} 秒（原始时间轴）。
静音区间：${silences.length ? silences.map((s) => `${Math.round(s.start)}-${Math.round(s.end)}s`).join(', ') : '无'}
高能量时段：${energyText || '无明显高能量段'}
台词转写：\n${transcript}\n请挑出高光片段（时间码用原始视频时间轴，单位秒），并避开静音区间。`
  const text = await callLlm({ system, prompt, json: true })
  const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
  let parsed: { clips?: Array<{ start: number; end: number; title: string }> }
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    throw new ApiError(502, '模型返回的高光段不是合法 JSON')
  }

  const rawClips = (parsed.clips || [])
    .filter((c) => Number(c?.start) >= 0 && Number(c?.end) > Number(c?.start))
    .slice(0, 12)

  // 6) ffmpeg 切片
  const clips: KouboClip[] = []
  for (const c of rawClips) {
    const start = Math.max(0, Number(c.start))
    const end = Math.min(duration, Number(c.end))
    const dur = Math.max(1, end - start)
    // 静音占比过半的片段不算高光：模型偶尔会给出跨静音的时间码
    if (usableRatio(start, end) < 0.5) continue

    // 查找该段落的能量评分
    const energyScore = energyScores.find((e) => start >= e.start && end <= e.end)
    const energy = energyScore?.energy || 'medium'
    const score = energyScore?.score || 50

    const clipRel = `videos/${newId()}.mp4`
    const clipAbs = requireStoredPath(clipRel, { mustExist: false })
    try {
      await execFileP('ffmpeg', [
        '-y', '-ss', String(start), '-to', String(end), '-i', sourcePath,
        '-vf', 'crop=ih*9/16:ih',
        '-r', '30', '-c:v', 'libx264', '-preset', 'fast', '-crf', '23',
        '-c:a', 'aac', '-b:a', '128k', clipAbs,
      ])
    } catch {
      continue
    }

    const id = newId('video')
    insertEntity('videos', {
      id, taskId: '', type: 'slice', title: String(c.title || '口播切片').slice(0, 60),
      url: publicUrl(clipRel), thumbnail: '', duration: Math.round(dur), size: 0,
      format: 'mp4', resolution: '9:16', hasSubtitle: false, status: 'ready', createdAt: nowIso(),
    }, id)
    clips.push({ id, title: String(c.title || '口播切片').slice(0, 60), url: publicUrl(clipRel), duration: Math.round(dur), start, end, energy, score })
  }

  if (!clips.length) throw new ApiError(502, '切片全部失败')

  return {
    transcript,
    clips,
    /** 检测到的静音总时长（不是「已删除」：切片是原始时间轴直接截取，未重编码） */
    silenceRemoved: Math.round(silenceDuration),
    energyScores: energyScores.filter((e) => e.energy === 'high'),
  }
}

async function probeDuration(videoPath: string): Promise<number> {
  try {
    const { stdout } = await execFileP('ffprobe', [
      '-v', 'error', '-show_entries', 'format=duration', '-of',
      'default=noprint_wrappers=1:nokey=1', videoPath,
    ])
    return Number(stdout.trim()) || 0
  } catch {
    return 0
  }
}
