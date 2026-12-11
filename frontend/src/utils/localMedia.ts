import { ref } from 'vue'
import { downloadBlob } from './helpers'

const DB_NAME = 'ai-video-platform-media'
const STORE = 'files'
const PREFIX = 'idb://'

const mediaVersion = ref(0)

let dbPromise: Promise<IDBDatabase> | null = null
const urlCache = new Map<string, string>()

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE)
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => {
      // 打开失败不能永久缓存这个 rejected promise，清掉让下次调用重试
      dbPromise = null
      reject(request.error)
    }
  })
  return dbPromise
}

function keyOf(url: string): string | null {
  return url.startsWith(PREFIX) ? url.slice(PREFIX.length) : null
}

/** 供模板使用：读取 mediaVersion 以便缓存更新时触发重渲染 */
export function mediaUrl(url?: string | null): string {
  void mediaVersion.value
  if (!url) return ''
  const key = keyOf(url)
  return key ? urlCache.get(key) || '' : url
}

export function isLocalMedia(url?: string | null): boolean {
  return !!url && url.startsWith(PREFIX)
}

export async function saveMedia(key: string, blob: Blob): Promise<string> {
  const db = await openDb()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).put(blob, key)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
  const old = urlCache.get(key)
  if (old) URL.revokeObjectURL(old)
  urlCache.set(key, URL.createObjectURL(blob))
  mediaVersion.value++
  return `${PREFIX}${key}`
}

export async function getMediaBlob(url: string): Promise<Blob | null> {
  const key = keyOf(url)
  if (!key) return null
  const db = await openDb()
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readonly')
    const request = tx.objectStore(STORE).get(key)
    request.onsuccess = () => resolve((request.result as Blob | undefined) || null)
    request.onerror = () => reject(request.error)
  })
}

export async function removeMedia(url: string): Promise<void> {
  const key = keyOf(url)
  if (!key) return
  const db = await openDb()
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite')
    tx.objectStore(STORE).delete(key)
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
  })
  const cached = urlCache.get(key)
  if (cached) URL.revokeObjectURL(cached)
  urlCache.delete(key)
  mediaVersion.value++
}

export async function downloadMedia(url: string, filename: string): Promise<boolean> {
  const blob = await getMediaBlob(url)
  if (!blob) return false
  downloadBlob(blob, filename)
  return true
}
