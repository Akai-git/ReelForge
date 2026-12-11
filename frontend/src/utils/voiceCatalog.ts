import { kokoroVoices } from '@/data/kokoroVoices'
import { mediaUrl } from './localMedia'
import type { Material } from '@/types'

export const KOKORO_PREFIX = 'kokoro:'
export const MATERIAL_PREFIX = 'material:'
/** 已在音色克隆模型上创建好的厂商 voice_id，直接交给 TTS 用 */
export const CLONE_PREFIX = 'clone:'

export interface VoiceOption {
  /** 提交给后端的音色标识 */
  id: string
  name: string
  source: 'library' | 'kokoro'
  /** 试听地址；没有样音时为空 */
  preview: string
  langLabel: string
  gender: string
  /** 预设样音时长（秒），素材没有 */
  duration?: number
  model?: string
}

function materialVoiceOptions(materials: Material[]): VoiceOption[] {
  return materials
    .filter((m) => m.type === 'voice')
    .map((m) => ({
      id: `${MATERIAL_PREFIX}${m.id}`,
      name: m.name || '未命名音色',
      source: 'library' as const,
      preview: mediaUrl(m.url || m.preview),
      langLabel: '上传音色',
      gender: '',
    }))
}

function kokoroOptions(): VoiceOption[] {
  return kokoroVoices.map((v) => ({
    id: `${KOKORO_PREFIX}${v.id}`,
    name: v.name,
    source: 'kokoro' as const,
    preview: v.file,
    langLabel: v.langLabel,
    gender: v.gender,
    duration: v.duration,
    model: v.model,
  }))
}

/** 全量音色：上传素材在前（自己的东西优先），Kokoro 预设在后面 */
export function buildVoiceOptions(materials: Material[] = []): VoiceOption[] {
  return [...materialVoiceOptions(materials), ...kokoroOptions()]
}

/** 旧数据里 voiceId 可能是裸素材 id，这里统一成带前缀的标识 */
export function normalizeVoiceId(value?: string | null): string {
  const id = String(value || '').trim()
  if (!id) return ''
  if (id.startsWith(KOKORO_PREFIX) || id.startsWith(MATERIAL_PREFIX) || id.startsWith(CLONE_PREFIX)) return id
  return `${MATERIAL_PREFIX}${id}`
}

/** 音色展示名：下拉、读数、任务卡片都用它，避免各页各写一份 */
export function voiceLabelOf(options: VoiceOption[], value?: string | null): string {
  const id = normalizeVoiceId(value)
  if (!id) return ''
  const hit = options.find((option) => option.id === id)
  return hit ? hit.name : id.replace(/^(kokoro|material):/, '')
}
