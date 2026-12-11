import { mkdir, writeFile } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { ApiError } from '../../response.js'
import { synthesize } from '../ai/index.js'
import type { SubtitleCue } from './ffmpeg.js'

const execFileP = promisify(execFile)

/**
 * 生成一段静音 WAV（44 字节 RIFF 头 + 全 0 的 PCM 数据），不依赖 ffmpeg。
 * 单句 TTS 失败时用它占住音频轨的时间位：字幕时间轴按真实时长排，
 * 音频轨也必须有一段等长的东西顶着，否则下游 filter(Boolean) 把空路径
 * 丢掉后，后面所有句子会整体提前，造成音字错位。
 */
export async function writeSilentAudio(path: string, seconds: number): Promise<void> {
  const sampleRate = 44100
  const channels = 1
  const bitsPerSample = 16
  const byteRate = sampleRate * channels * (bitsPerSample / 8)
  const blockAlign = channels * (bitsPerSample / 8)
  // 单段封顶 120 秒，避免异常估时产出超大临时文件
  const dur = Math.min(Math.max(1, Number(seconds) || 1), 120)
  const dataSize = Math.round(byteRate * dur)
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)          // PCM
  buf.writeUInt16LE(channels, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(byteRate, 28)
  buf.writeUInt16LE(blockAlign, 32)
  buf.writeUInt16LE(bitsPerSample, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataSize, 40)
  // data 区默认是 0，即静音
  await writeFile(path, buf)
}

export interface VoiceLine {
  /** 送去 TTS 的口播文本 */
  text: string
  /** 显示成字幕的文字；缺省用 text */
  subtitle?: string
  /** 该句失败时的兜底时长（秒）；缺省按字数估 */
  fallbackDuration?: number
}

export interface AlignedAudioSegment {
  path: string
  /** ffprobe 实测的真实时长（秒） */
  duration: number
  text: string
  subtitle: string
}

/** 用 ffprobe 读音频真实时长（秒）；读不到时返回 0，由调用方决定是否兜底 */
export async function probeAudioDuration(audioPath: string): Promise<number> {
  try {
    const { stdout } = await execFileP('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      audioPath,
    ], { timeout: 30_000 })
    const seconds = Number(String(stdout).trim())
    return Number.isFinite(seconds) && seconds > 0 ? seconds : 0
  } catch {
    return 0
  }
}

/** 中文口播按 4.5 字/秒估时；仅用于 TTS 失败且拿不到真实音频时兜底 */
export function estimateSpeechSeconds(text: string): number {
  const clean = String(text || '').replace(/\s/g, '')
  return Math.max(1, clean.length / 4.5)
}

/**
 * 逐句走 TTS 模型合成语音，并实测每句真实时长。
 *
 * @returns 按播放顺序排列的音频段，每段带真实时长；成功与兜底都在数组里，
 *          全失败时抛 502（绝不用空音频假装成功）。
 */
export async function synthesizeAlignedLines(options: {
  lines: VoiceLine[]
  ttsModelId?: string
  voice?: string
  /** 音色克隆模型： kokoro:/material: 音色会按它把样音上传到厂商并换成 voice_id */
  cloneModelId?: string
  dir: string
  signal?: AbortSignal
}): Promise<AlignedAudioSegment[]> {
  const { lines, ttsModelId, voice, cloneModelId, dir, signal } = options
  const valid = lines.filter((l) => String(l?.text || '').trim())
  if (!valid.length) throw new ApiError(400, '没有可配音的台词，无法合成语音')
  // 创作/复刻的 voiceover/<taskId>/audio 与漫剧的 comic/audio/<taskId> 都走这里，
  // 调用方只算路径不建目录，统一在这里建，否则第一次写盘就 ENOENT。
  await mkdir(dir, { recursive: true })

  const failures: string[] = []
  const segments: AlignedAudioSegment[] = []
  let realAudioCount = 0
  for (const [index, line] of valid.entries()) {
    if (signal?.aborted) throw new ApiError(499, '任务已取消')
    const text = String(line.text).trim()
    let realDuration = 0
    let audioPath = ''
    try {
      const audio = await synthesize({ modelId: ttsModelId, text, voice, cloneModelId })
      // 落盘后缀按常见 TTS 返回格式给 .mp3；ffprobe 按内容探测，后缀不影响时长读取
      audioPath = join(dir, `line_${index}_${Date.now()}.mp3`)
      await writeFile(audioPath, audio)
      realDuration = await probeAudioDuration(audioPath)
      if (!realDuration) throw new Error('ffprobe 未读到音频时长')
      realAudioCount++
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error))
      // 单句失败不中断整条，但必须放一段真实的静音音频占住音频轨的时间位。
      // 若只留空路径，下游 filter(Boolean) 会把它丢掉，字幕却仍按这段时长排，
      // 结果失败句之后的所有真实音频整体提前、音字错位。静音段用估时兜底，
      // 与字幕 cuesFromAlignedLines 用的 duration 完全是同一个值，保证对齐。
      audioPath = join(dir, `line_${index}_silence.wav`)
      const fallback = Number(line.fallbackDuration) || estimateSpeechSeconds(text)
      try {
        await writeSilentAudio(audioPath, fallback)
        realDuration = fallback
      } catch {
        // 连静音都写不出来（磁盘满等）：留空路径让本句从音轨里缺席，
        // 至少不把损坏路径喂给 ffmpeg；这种情况极罕见。
        audioPath = ''
      }
    }
    segments.push({
      path: audioPath,
      duration: realDuration || Number(line.fallbackDuration) || estimateSpeechSeconds(text),
      text,
      subtitle: String(line.subtitle ?? line.text ?? '').trim(),
    })
  }

  // 全失败判断只看真实 TTS 成功的句数：静音段是兜底，不算「配上了音」。
  if (!realAudioCount) {
    throw new ApiError(502, `配音全部失败：${failures[0] || '未配置可用的 TTS 模型'}`)
  }
  return segments
}

/**
 * 从带真实时长的音频段构建字幕时间轴：文字用脚本原文，起止按真实语音时长累加。
 * 失败的静音位没有字幕文字，但它的时长仍计入时间轴，保证后面句子不提前。
 */
export function cuesFromAlignedLines(segments: AlignedAudioSegment[]): SubtitleCue[] {
  const cues: SubtitleCue[] = []
  let elapsed = 0
  for (const seg of segments) {
    const dur = Math.max(0.4, Number(seg.duration) || 0)
    if (seg.subtitle) cues.push({ text: seg.subtitle, start: elapsed, end: elapsed + dur })
    elapsed += dur
  }
  return cues
}

/** 配音总时长 = 各句真实时长之和（含静音位），供画面铺排与 FFmpeg 总时长使用 */
export function alignedTotalDuration(segments: AlignedAudioSegment[]): number {
  return segments.reduce((sum, s) => sum + Math.max(0.4, Number(s.duration) || 0), 0)
}
