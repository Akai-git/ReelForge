import type { ModelConfig } from '@/types'
import { isStrictImageModel } from '@/utils/image-model-policy'

export type PickableModelType = 'video' | 'image' | 'llm' | 'tts' | 'asr' | 'voice-clone'

/** 报错/提示文案用的中文类型名，和设置页保持一致 */
export const MODEL_TYPE_LABEL: Record<PickableModelType, string> = {
  video: '视频生成模型',
  image: '图片生成模型',
  llm: '语言模型',
  tts: '语音合成模型',
  asr: '语音识别模型',
  'voice-clone': '音色克隆模型',
}

/** 窄容器（弹窗、表单单行）里的短名，避免 placeholder 被截断成半句话 */
export const MODEL_TYPE_SHORT: Record<PickableModelType, string> = {
  video: '视频模型',
  image: '图片模型',
  llm: '语言模型',
  tts: '配音模型',
  asr: '语音识别',
  'voice-clone': '音色克隆',
}

/** 语言模型与旧的文本模型是同一类东西，选择列表里合并展示 */
function typeMatches(modelType: string, type: PickableModelType): boolean {
  if (type === 'llm') return modelType === 'llm' || modelType === 'text'
  return modelType === type
}

/** 可用模型：启用且填了接口地址，否则选了也调不通 */
export function modelsOfType(models: ModelConfig[] | undefined, type: PickableModelType): ModelConfig[] {
  const list = (models || []).filter((m) =>
    typeMatches(String(m?.type || ''), type)
    && m?.isEnabled !== false
    && String(m?.apiUrl || '').trim(),
  )
  // 图片模型有硬性白名单：一键生图固定三张参考图，非严格模型不进入任何图片模型下拉
  return type === 'image' ? list.filter((m) => isStrictImageModel(m)) : list
}

/** 主标题：用户填的名字优先，退到模型名 */
export function modelTitle(model: ModelConfig): string {
  return String(model?.name || model?.modelName || '未命名模型').trim()
}

/** 副标题：平台 + 模型名，多平台同名时靠它区分 */
export function modelSubtitle(model: ModelConfig): string {
  const parts = [String(model?.provider || '').trim(), String(model?.modelName || '').trim()]
    .filter((part, index, arr) => Boolean(part) && arr.indexOf(part) === index)
  return parts.join(' · ')
}

/** 某个 id 对应的展示名（读数用）；空值给 fallback */
export function modelNameOf(models: ModelConfig[] | undefined, type: PickableModelType, id?: string, fallback = '未选择'): string {
  if (!id) return fallback
  const hit = modelsOfType(models, type).find((m) => m.id === id)
  return hit ? modelTitle(hit) : fallback
}

/**
 * 提交前的校验：返回错误文案（空串表示通过）。
 * 一个模型都没有 → 引导去设置；有多个但没选 → 要求手动选。
 */
export function requireModel(models: ModelConfig[] | undefined, type: PickableModelType, id?: string): string {
  const list = modelsOfType(models, type)
  const label = MODEL_TYPE_LABEL[type]
  if (!list.length) return `未配置${label}，请到「设置 → 模型配置」添加`
  if (!id) {
    return list.length > 1
      ? `${label}有 ${list.length} 个可用配置，请先手动选择使用哪一个`
      : `请选择${label}`
  }
  if (!list.some((m) => m.id === id)) return `所选${label}已停用或已删除，请重新选择`
  return ''
}
