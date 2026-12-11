import { mediaUrl } from './localMedia'
import type { Material } from '@/types'

export interface AvatarOption {
  id: string
  name: string
  /** 缩略图地址（列表里显示） */
  thumb: string
  /** 出片用的原图地址 */
  url: string
  source: 'library'
  note?: string
}

export function buildAvatarOptions(materials: Material[] = []): AvatarOption[] {
  return materials
    .filter((m) => m.type === 'avatar')
    .map((m) => ({
      id: String(m.id),
      name: m.name || '未命名人物',
      thumb: mediaUrl(m.preview || m.url),
      url: m.url || m.preview || '',
      source: 'library' as const,
    }))
}

/** 把选择值解析成可出片的 url；取不到时返回空串，由调用方决定报错文案 */
export function avatarUrlOf(value: string | undefined | null, options: AvatarOption[]): string {
  const id = String(value || '').trim()
  if (!id) return ''
  const hit = options.find((o) => o.id === id) || options.find((o) => o.source === 'library' && o.id === id.replace(/^material:/, ''))
  return hit?.url || ''
}

export function avatarNameOf(value: string | undefined | null, options: AvatarOption[]): string {
  const id = String(value || '').trim().replace(/^material:/, '')
  const hit = options.find((o) => o.id === id || o.id === `material:${id}`)
  return hit?.name || ''
}
