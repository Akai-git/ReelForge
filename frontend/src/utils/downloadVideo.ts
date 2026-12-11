import { ElMessage } from 'element-plus'
import type { GeneratedVideo } from '@/types'
import { isLocalMedia, downloadMedia } from './localMedia'
import { videoApi } from './api'

/** 统一下载入口：本地 IndexedDB 视频直接下载，后端视频走下载接口 */
export async function downloadGeneratedVideo(video: GeneratedVideo): Promise<void> {
  const filename = `${video.taskId}.${video.format}`
  if (isLocalMedia(video.url)) {
    const ok = await downloadMedia(video.url, filename)
    ElMessage[ok ? 'success' : 'error'](ok ? '已开始下载' : '本地文件不存在，可能已被清理')
    return
  }
  try {
    await videoApi.downloadVideo(video.id)
    ElMessage.success('已开始下载')
  } catch {
    ElMessage.error('下载失败')
  }
}
