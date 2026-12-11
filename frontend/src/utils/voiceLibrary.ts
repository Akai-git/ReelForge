import { generateId } from './helpers'
import { uploadMedia } from './serverMedia'
import { useAppStore } from '@/stores'
import type { Material } from '@/types'

/**
 * 只收三家声音复刻共同支持的格式：火山（wav/mp3/ogg/m4a/aac/pcm）、
 * 阿里（wav/mp3/m4a）、MiniMax（mp3/m4a/wav）三者交集只有 mp3 / wav / m4a。
 * 收窄到这个交集，音色才能在任何一家模型上直接克隆，不会因为换模型就传不上去。
 */
export const VOICE_ACCEPT = '.mp3,.wav,.m4a'
export const VOICE_FORMAT_HINT = '仅支持 MP3 / WAV / M4A（三家声音复刻共同的格式）'
/**
 * 三家声音复刻的共同规格，入库即三家通用：
 * - 时长 10–60 秒：下限来自 MiniMax（明确「不低于 10 秒」），上限来自阿里（「最长不超过 60 秒」）；
 * - 体积 ≤10MB：火山与阿里都是 10MB 上限；
 * - 采样率 ≥16kHz：阿里硬性要求（Kokoro 样音都是 24kHz）。
 */
export const VOICE_MAX_BYTES = 10 * 1024 * 1024
export const VOICE_MIN_DURATION_SEC = 10
export const VOICE_MAX_DURATION_SEC = 60
export const VOICE_MIN_SAMPLE_RATE = 16000
export const VOICE_SPEC_HINT = '需 10–60 秒、≤10MB、采样率 ≥16kHz'

const AUDIO_EXT = /\.(mp3|wav|m4a)$/i

export function isVoiceFile(file: File): boolean {
  return AUDIO_EXT.test(file.name) || file.type.startsWith('audio/')
}

export function voiceNameFromFile(file: File): string {
  return file.name.replace(/\.[^.]+$/, '')
}

/**
 * 读音频真实时长（秒）。纯前端解码，不上传文件，用于入库前的时长校验。
 * 部分 mp3 缺 Xing 头，metadata 阶段 duration 是 Infinity，需要跳到极靠后的位置
 * 触发浏览器重新估算时长，再从 durationchange 里取。
 * 必须带超时：某些环境（无音频后端、特殊编码）metadata 既不成功也不报错，
 * 不设超时会让「选完文件毫无反应」，用户以为卡死了。
 */
export function readAudioDuration(file: File, timeoutMs = 4000): Promise<number> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const audio = new Audio()
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      URL.revokeObjectURL(url)
      audio.onloadedmetadata = null
      audio.ondurationchange = null
      audio.onerror = null
    }
    const finish = (duration: number) => {
      if (settled) return
      settled = true
      cleanup()
      if (Number.isFinite(duration) && duration > 0) resolve(duration)
      else reject(new Error('无法读取音频时长'))
    }
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error('读取音频时长超时'))
    }, timeoutMs)
    audio.preload = 'metadata'
    audio.onloadedmetadata = () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        finish(audio.duration)
        return
      }
      audio.ondurationchange = () => {
        if (Number.isFinite(audio.duration) && audio.duration > 0) finish(audio.duration)
      }
      audio.currentTime = 1e7
    }
    audio.onerror = () => {
      if (settled) return
      settled = true
      cleanup()
      reject(new Error('音频文件无法解码，请换一个文件'))
    }
    audio.src = url
  })
}

export interface AudioInfo {
  /** 秒；0 表示没读到 */
  duration: number
  /** Hz；0 表示没读到（前端解码失败，交给后端 ffprobe 兜底） */
  sampleRate: number
  /** 声道数；0 表示没读到 */
  channels: number
}

function withTimeout<T>(task: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    task,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error('超时')), ms)),
  ])
}

/**
 * 读音频的时长 / 采样率 / 声道。
 *
 * 优先用 decodeAudioData：一次解码就能拿到三项，与后端 ffprobe 口径一致。
 * 失败（浏览器不支持该编码、无音频后端、超时挂起）回退 <audio> 元素只取时长，
 * 采样率与声道返回 0 —— 前端拿不到就交给后端 ffprobe 硬校验，不阻断用户。
 */
export async function readAudioInfo(file: File, timeoutMs = 8000): Promise<AudioInfo> {
  const Ctor = window.AudioContext
    || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
  if (Ctor) {
    let ctx: AudioContext | null = null
    try {
      ctx = new Ctor()
      const raw = await file.arrayBuffer()
      const decoded = await withTimeout(ctx.decodeAudioData(raw), timeoutMs)
      return {
        duration: decoded.duration,
        sampleRate: decoded.sampleRate,
        channels: decoded.numberOfChannels,
      }
    } catch {
      // 落到下面的 <audio> 回退
    } finally {
      if (ctx) void ctx.close().catch(() => {})
    }
  }
  const duration = await readAudioDuration(file, Math.min(timeoutMs, 4000))
  return { duration, sampleRate: 0, channels: 0 }
}

/**
 * 音色文件体检：error 非空表示不满足三家共同规格、不能入库。
 * 判定顺序按「用户最容易理解的原因」排：时长下限 → 时长上限 → 采样率。
 *
 * 「无法判定」（解码失败/超时）返回空 error 并放行：宁可让极少数特殊编码
 * 走到后端 ffprobe 再判，也别因为浏览器解不了就把用户彻底挡死。
 */
export async function inspectVoiceInfo(file: File): Promise<AudioInfo & { error: string }> {
  const name = voiceNameFromFile(file)
  if (file.size > VOICE_MAX_BYTES) {
    return {
      duration: 0, sampleRate: 0, channels: 0,
      error: `「${file.name}」有 ${(file.size / 1048576).toFixed(1)}MB，超过 ${VOICE_MAX_BYTES / 1048576}MB 上限，不能作为音色上传。`
        + '火山豆包与阿里百炼都只收 10MB 以内的参考音频，请压缩或剪短后再传。',
    }
  }
  let info: AudioInfo
  try {
    info = await readAudioInfo(file)
  } catch {
    return { duration: 0, sampleRate: 0, channels: 0, error: '' }
  }
  // 留 50ms 容差：编码器实测值常有零点几秒的舍入误差
  if (info.duration > 0 && info.duration + 0.05 < VOICE_MIN_DURATION_SEC) {
    return {
      ...info,
      error: `「${name}」只有 ${info.duration.toFixed(1)} 秒，短于 ${VOICE_MIN_DURATION_SEC} 秒，不能作为音色上传。`
        + `三家声音复刻都要求参考音频不短于 ${VOICE_MIN_DURATION_SEC} 秒，请换一段 ${VOICE_MIN_DURATION_SEC} 秒以上的清晰人声。`,
    }
  }
  if (info.duration > VOICE_MAX_DURATION_SEC + 0.05) {
    return {
      ...info,
      error: `「${name}」有 ${info.duration.toFixed(1)} 秒，超过 ${VOICE_MAX_DURATION_SEC} 秒上限，不能作为音色上传。`
        + `阿里百炼要求参考音频不超过 ${VOICE_MAX_DURATION_SEC} 秒，请剪到 ${VOICE_MAX_DURATION_SEC} 秒以内再上传。`,
    }
  }
  if (info.sampleRate > 0 && info.sampleRate < VOICE_MIN_SAMPLE_RATE) {
    return {
      ...info,
      error: `「${name}」采样率只有 ${(info.sampleRate / 1000).toFixed(1)}kHz，低于 ${VOICE_MIN_SAMPLE_RATE / 1000}kHz 下限，不能作为音色上传。`
        + '阿里百炼要求参考音频采样率不低于 16kHz，请用手机或录音笔重新录制，不要用电话录音或低码率压缩文件。',
    }
  }
  return { ...info, error: '' }
}

/** 同名音色自动加序号，避免库里出现一列“未命名.m4a” */
function uniqueName(base: string, type: Material['type']): string {
  const appStore = useAppStore()
  const used = new Set(appStore.materials.filter((m) => m.type === type).map((m) => m.name))
  if (!used.has(base)) return base
  let i = 2
  while (used.has(`${base} ${i}`)) i += 1
  return `${base} ${i}`
}

export interface AddVoiceOptions {
  name?: string
  tags?: string[]
  /** 默认按音色入库；音色库上传背景音乐时传 music */
  type?: Extract<Material['type'], 'voice' | 'music'>
}

/**
 * 把一段音频存进音色库：服务端为唯一数据源，IndexedDB 仅作离线兜底。
 * 返回登记后的 Material，调用方可直接拿 id 作为 voiceId 使用。
 */
export async function addVoiceToLibrary(file: File, options: AddVoiceOptions = {}): Promise<Material> {
  const appStore = useAppStore()
  const type = options.type ?? 'voice'
  // 兜底：所有上传入口都会过这里。音色要拿去声音复刻，必须同时满足三家规格
  // （10–60 秒 / ≤10MB / ≥16kHz）；背景音乐不参与复刻，不做限制。
  // 校验放在上传之前，避免白传一个文件。
  if (type === 'voice') {
    const { error } = await inspectVoiceInfo(file)
    if (error) throw new Error(error)
  }
  const isFirstVoice = type === 'voice' && !appStore.materials.some((m) => m.type === 'voice')
  const uploaded = await uploadMedia(file, type)

  const material: Material = uploaded.saved
    ? {
      ...uploaded.saved,
      name: uniqueName((options.name || '').trim() || voiceNameFromFile(file) || '未命名音色', type),
      tags: options.tags ?? [],
      isDefault: isFirstVoice,
    }
    : {
      id: generateId('mat_'),
      type,
      name: uniqueName((options.name || '').trim() || voiceNameFromFile(file) || '未命名音色', type),
      preview: '',
      url: uploaded.url,
      size: file.size,
      format: (file.name.split('.').pop() || '').toLowerCase(),
      tags: options.tags ?? [],
      isDefault: isFirstVoice,
      createdAt: new Date().toISOString(),
    }

  appStore.addMaterial(material)
  return material
}
