import type { GeneratedVideo } from '@/types'
import { videoApi } from './api'
import { generateId } from './helpers'

type TaskKind = 'clone' | 'create'

interface PollOptions {
  taskId: string
  kind: TaskKind
  intervalMs?: number
  maxAttempts?: number
  onProgress?: (progress: number) => void
  /** 组件卸载时中止轮询，避免回调操作已销毁的组件 */
  signal?: AbortSignal
}

function hasVideoShape(value: any): value is GeneratedVideo {
  return !!value && typeof value === 'object' && typeof value.url === 'string' && value.url.length > 0
}

/** 把后端给的视频片段补成完整的 GeneratedVideo */
function normalizeVideo(raw: any, taskId: string): GeneratedVideo {
  if (hasVideoShape(raw)) {
    return {
      id: raw.id || `video_${generateId()}`,
      taskId: raw.taskId || taskId,
      url: raw.url,
      thumbnail: raw.thumbnail || '',
      duration: Number(raw.duration) || 0,
      size: Number(raw.size) || 0,
      format: raw.format || (raw.url.split('.').pop()?.split('?')[0] || 'mp4'),
      resolution: raw.resolution || '',
      hasSubtitle: !!raw.hasSubtitle,
      status: raw.status === 'failed' ? 'failed' : 'ready',
      createdAt: raw.createdAt || new Date().toISOString(),
    }
  }
  if (typeof raw === 'string' && raw) {
    return normalizeVideo({ url: raw }, taskId)
  }
  throw new Error('后端未返回有效的视频地址')
}

/** 从后端响应里找出视频；返回 null 表示需要轮询 */
function extractVideo(payload: any): GeneratedVideo | null {
  if (typeof payload === 'string') return payload ? normalizeVideo(payload, '') : null
  if (!payload || typeof payload !== 'object') return null
  // 候选可能是字符串形式的视频地址，逐个按 { url } 归一化，别让它误进轮询
  const candidates = [payload.video, payload.generatedVideo, payload.result, payload]
  for (const raw of candidates) {
    if (typeof raw === 'string') {
      if (raw) return normalizeVideo(raw, '')
      continue
    }
    if (hasVideoShape(raw)) return raw
  }
  return null
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 轮询后端任务，直到 status=completed 且拿到视频，或失败/超时。
 * 成功返回视频，失败或超时则抛出异常。
 */
async function pollTask(options: PollOptions): Promise<GeneratedVideo> {
  const { taskId, kind, intervalMs = 1500, maxAttempts = 120, onProgress, signal } = options
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (signal?.aborted) throw new Error('轮询已中止')
    await sleep(intervalMs)
    if (signal?.aborted) throw new Error('轮询已中止')
    const task: any = kind === 'clone'
      ? await videoApi.getCloneTask(taskId)
      : await videoApi.getCreateTask(taskId)

    if (!task) continue
    const status = String(task.status || '').toLowerCase()
    if (typeof task.progress === 'number') onProgress?.(task.progress)
    const video = extractVideo(task)

    if (video) return normalizeVideo(video, taskId)
    if (status === 'failed' || status === 'error') {
      throw new Error(task.errorMessage || task.error || '后端任务失败')
    }
    // completed 但没视频也是异常，不能静默成功
    if (status === 'completed' || status === 'succeeded' || status === 'success') {
      throw new Error('后端任务已完成但未返回视频文件')
    }
  }
  throw new Error('等待后端生成超时，请稍后到任务列表查看')
}

/**
 * 统一入口：消费真实后端的生成结果。
 * 抛出的错误会由调用方捕获并把任务标记为 failed。
 */
export async function resolveBackendVideo(
  payload: any,
  options: { taskId: string; kind: TaskKind; onProgress?: (progress: number) => void; signal?: AbortSignal },
): Promise<GeneratedVideo> {
  const direct = extractVideo(payload)
  if (direct) return normalizeVideo(direct, options.taskId)

  // 后端可能直接回传进度，先同步一下
  if (typeof payload?.progress === 'number') options.onProgress?.(payload.progress)

  // 找到可轮询的后端任务 ID；优先用后端给的，其次用本地任务 ID
  const backendTaskId = payload?.taskId || payload?.id || options.taskId
  const video = await pollTask({
    taskId: String(backendTaskId),
    kind: options.kind,
    onProgress: options.onProgress,
    signal: options.signal,
  })
  options.onProgress?.(100)
  return video
}
