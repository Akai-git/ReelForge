
export const STRICT_IMAGE_MODEL_HINT =
  '图片生成仅允许使用：阿里云百炼 / 千问 AI 平台的 qwen-image-3.0 / qwen-image-2.1 / wan2.7-image，'
  + '以及火山方舟的 doubao-seedream-5.5 / 5.0 / 4.0。'
  + 'OpenAI、硅基流动、智谱、天翼等其他图片模型已停用。'

export interface StrictImageModelInput {
  apiUrl?: string
  modelName?: string
}

function hostOf(url: unknown): string {
  try {
    return new URL(String(url || '')).hostname.toLowerCase()
  } catch {
    return ''
  }
}

function isAliyunHost(host: string): boolean {
  return host === 'dashscope.aliyuncs.com'
    || host === 'dashscope-intl.aliyuncs.com'
    || host.endsWith('.maas.aliyuncs.com')
}

function isQianwenHost(host: string): boolean {
  return host === 'maas.qianwenaiapi.com' || host.endsWith('.qianwenaiapi.com')
}

function isVolcengineHost(host: string): boolean {
  return host === 'ark.cn-beijing.volces.com' || host.endsWith('.volces.com')
}

/** 模型名可能是 `Qwen/Qwen-Image-...` 这种带组织前缀的形式，只取最后一段匹配 */
function modelLeaf(modelName: unknown): string {
  const raw = String(modelName || '').trim().toLowerCase()
  return raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw
}

export function isStrictImageModel(model: StrictImageModelInput): boolean {
  const host = hostOf(model.apiUrl)
  const name = modelLeaf(model.modelName)
  if (!host || !name) return false

  if (isAliyunHost(host) || isQianwenHost(host)) {
    return /^(qwen-image-3\.0|qwen-image-2\.1|wan2\.7-image)(?:-|$)/.test(name)
  }
  if (isVolcengineHost(host)) {
    return /^doubao-seedream-(5[.-]5|5[.-]0|4[.-]0)(?:-|$)/.test(name)
  }
  return false
}

export function strictImageModelError(model?: StrictImageModelInput): string {
  const name = String(model?.modelName || '').trim()
  const prefix = name ? `当前图片模型「${name}」不在允许范围。` : ''
  return `${prefix}${STRICT_IMAGE_MODEL_HINT}`
}
