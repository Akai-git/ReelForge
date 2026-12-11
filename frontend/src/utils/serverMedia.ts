import { materialApi } from './api'
import { saveMedia } from './localMedia'
import { generateId } from './helpers'

interface UploadedMedia {
  url: string
  /** true 表示只存在本机 IndexedDB，联网后需重新上传 */
  offline: boolean
  /** 后端登记后的素材实体，含服务端 id；离线时为 null */
  saved: any | null
}

/**
 * 上传文件并返回可用的 URL。
 * @param file 文件
 * @param type 素材类型（avatar/background/template/voice）
 * @param onOffline 离线兜底时的提示回调
 */
export async function uploadMedia(
  file: File,
  type: string,
  onOffline?: (message: string) => void,
): Promise<UploadedMedia> {
  try {
    const saved: any = await materialApi.upload(file, type)
    const url = String(saved?.url || '')
    if (!url) throw new Error('服务端未返回文件地址')
    return { url, offline: false, saved }
  } catch (error: any) {
    // 有响应说明是 4xx/5xx（如超限、格式错误），必须抛出让页面提示真实原因，不能伪装成离线
    if (error?.response) throw error
    // 仅断网或纯网络错误（无 response）才回退本机临时预览，并明确提示不是持久化存储
    const message = '服务端不可用，文件暂存在本机浏览器，换设备或清缓存后会丢失'
    onOffline?.(message)
    console.warn('[serverMedia] 服务端上传失败，回退本机存储：', error)
    return { url: await saveMedia(generateId('offline_'), file), offline: true, saved: null }
  }
}
