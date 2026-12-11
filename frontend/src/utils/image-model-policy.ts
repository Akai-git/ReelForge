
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

function modelLeaf(modelName: unknown): string {
  const raw = String(modelName || '').trim().toLowerCase()
  return raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw
}

export function isStrictImageModel(model: StrictImageModelInput): boolean {
  const host = hostOf(model.apiUrl)
  const name = modelLeaf(model.modelName)
  if (!host || !name) return false

  const dashscopeFamily = host === 'dashscope.aliyuncs.com'
    || host === 'dashscope-intl.aliyuncs.com'
    || host.endsWith('.maas.aliyuncs.com')
    || host === 'maas.qianwenaiapi.com'
    || host.endsWith('.qianwenaiapi.com')
  if (dashscopeFamily) {
    return /^(qwen-image-3\.0|qwen-image-2\.1|wan2\.7-image)(?:-|$)/.test(name)
  }

  const volcengine = host === 'ark.cn-beijing.volces.com' || host.endsWith('.volces.com')
  if (volcengine) {
    return /^doubao-seedream-(5[.-]5|5[.-]0|4[.-]0)(?:-|$)/.test(name)
  }

  return false
}
