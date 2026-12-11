// 通用工具函数

// 格式化文件大小
export function formatFileSize(bytes: number): string {
  // 负数 / NaN / Infinity 不进入对数计算，否则会得到 NaN undefined
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const k = 1024
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i]
}

// 格式化时长（秒转 HH:MM:SS）
export function formatDuration(seconds: number): string {
  const hrs = Math.floor(seconds / 3600)
  const mins = Math.floor((seconds % 3600) / 60)
  const secs = Math.floor(seconds % 60)

  if (hrs > 0) {
    return `${hrs}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`
  }
  return `${mins}:${secs.toString().padStart(2, '0')}`
}

// 格式化日期
export function formatDate(date: string | Date, format = 'YYYY-MM-DD HH:mm'): string {
  const d = new Date(date)
  const year = d.getFullYear()
  const month = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  const hours = String(d.getHours()).padStart(2, '0')
  const minutes = String(d.getMinutes()).padStart(2, '0')
  const seconds = String(d.getSeconds()).padStart(2, '0')

  return format
    .replace('YYYY', String(year))
    .replace('MM', month)
    .replace('DD', day)
    .replace('HH', hours)
    .replace('mm', minutes)
    .replace('ss', seconds)
}

// 格式化相对时间
export function formatRelativeTime(date: string | Date): string {
  const now = new Date()
  const then = new Date(date)
  const diff = now.getTime() - then.getTime()

  const minute = 60 * 1000
  const hour = 60 * minute
  const day = 24 * hour
  const week = 7 * day
  const month = 30 * day
  const year = 365 * day

  if (diff < minute) {
    return '刚刚'
  } else if (diff < hour) {
    return `${Math.floor(diff / minute)}分钟前`
  } else if (diff < day) {
    return `${Math.floor(diff / hour)}小时前`
  } else if (diff < week) {
    return `${Math.floor(diff / day)}天前`
  } else if (diff < month) {
    return `${Math.floor(diff / week)}周前`
  } else if (diff < year) {
    return `${Math.floor(diff / month)}个月前`
  } else {
    return `${Math.floor(diff / year)}年前`
  }
}

// 生成唯一ID
export function generateId(prefix = ''): string {
  return `${prefix}${Date.now()}_${Math.random().toString(36).substr(2, 9)}`
}

// 检查文件类型是否允许
export function isFileTypeAllowed(file: File, allowedTypes: string[]): boolean {
  return allowedTypes.some((type) => {
    if (type.endsWith('/*')) {
      return file.type.startsWith(type.slice(0, -1))
    }
    return file.type === type || file.name.toLowerCase().endsWith(`.${type.toLowerCase()}`)
  })
}

// 创建文件预览URL
export function createFilePreview(file: File): string {
  return URL.createObjectURL(file)
}

// 释放文件预览URL
export function revokeFilePreview(url: string): void {
  URL.revokeObjectURL(url)
}

// 下载文件
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}

// 状态标签映射
const statusLabels: Record<string, { label: string; type: 'success' | 'warning' | 'info' | 'danger' }> = {
  pending: { label: '待处理', type: 'info' },
  parsing: { label: '解析中', type: 'info' },
  analyzing: { label: '分析中', type: 'info' },
  awaiting: { label: '待确认资料', type: 'warning' },
  scripting: { label: '生成脚本', type: 'info' },
  generating: { label: '生成中', type: 'warning' },
  ready: { label: '就绪', type: 'success' },
  completed: { label: '已完成', type: 'success' },
  failed: { label: '失败', type: 'danger' },
  processing: { label: '处理中', type: 'warning' },
  training: { label: '训练中', type: 'warning' },
}

export function getStatusInfo(status: string) {
  return statusLabels[status] || { label: status, type: 'info' as const }
}

// 任务类型标签（image / video 已下线，仅用于展示历史任务）
const taskTypeLabels: Record<string, string> = {
  image: '商品图创作（已下线）',
  link: '商品链接创作',
  video: '视频切片创作（已下线）',
}

export function getTaskTypeLabel(type: string): string {
  return taskTypeLabels[type] || type
}

/**
 * 外部链接统一校验：只放行 http(s)，挡掉内网/回环/链路本地等保留地址，
 * 避免 javascript: 协议与 SSRF 面。视频解析链接、window.open 共用此函数。
 */
export function isSafeHttpUrl(raw: string): boolean {
  if (!raw) return false
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host === '::1') return false
  const parts = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (parts) {
    const a = Number(parts[1])
    const b = Number(parts[2])
    if (
      a === 0 || a === 10 || a === 127 ||
      (a === 192 && b === 168) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 169 && b === 254)
    ) return false
  }
  // IPv6 的链路本地 / 唯一本地地址
  if (host.startsWith('fe80:') || host.startsWith('fc') || host.startsWith('fd')) return false
  return true
}

/** 安全打开外部链接：校验通过才 window.open，并禁用 opener */
export function openSafeUrl(raw?: string): boolean {
  if (!raw || !isSafeHttpUrl(raw)) return false
  window.open(raw, '_blank', 'noopener')
  return true
}

/**
 * 打开「本站相对路径或安全外链」。
 * 本地路径必须用 URL 解析后仍在本站同源，挡住 `/\evil.com`、`//evil.com` 这类跳转绕过。
 */
export function openLocalOrSafeUrl(raw?: string): boolean {
  const text = String(raw || '').trim()
  if (!text) return false
  if (text.startsWith('/') && !text.startsWith('//')) {
    try {
      const url = new URL(text, window.location.origin)
      if (url.origin !== window.location.origin) return false
      window.open(`${url.pathname}${url.search}${url.hash}`, '_blank', 'noopener')
      return true
    } catch {
      return false
    }
  }
  return openSafeUrl(text)
}