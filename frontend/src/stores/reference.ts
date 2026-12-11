import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { ReferenceAnalysis, VideoScene } from '@/types'
import { generateId } from '@/utils/helpers'
import { referenceApi } from '@/utils/api'

const STORAGE_KEY = 'reelforge:reference-analyses'
const MAX_RECORDS = 30

type ReferenceInput = Omit<ReferenceAnalysis, 'id' | 'createdAt'> & {
  id?: string
  createdAt?: string
}

function normalizeScenes(input: unknown): VideoScene[] {
  if (!Array.isArray(input)) return []
  return input.map((raw: any) => ({
    id: String(raw?.id || generateId('ref_scene_')),
    startTime: Number(raw?.startTime ?? 0),
    endTime: Number(raw?.endTime ?? 0),
    description: String(raw?.description || ''),
    visualPrompt: String(raw?.visualPrompt || raw?.description || ''),
    narration: String(raw?.narration || ''),
    duration: Number(raw?.duration ?? 0),
    shoot: raw?.shoot,
    evidence: raw?.evidence,
    confidence: raw?.confidence,
    remake: raw?.remake,
    assets: raw?.assets,
    jobStatus: raw?.jobStatus,
  })) as VideoScene[]
}

function normalizeRecord(raw: any): ReferenceAnalysis | null {
  if (!raw || typeof raw !== 'object') return null
  const id = String(raw.id || '').trim()
  if (!id) return null
  return {
    id,
    title: String(raw.title || '未命名参考拆解'),
    sourceUrl: String(raw.sourceUrl || ''),
    platform: String(raw.platform || ''),
    cover: String(raw.cover || ''),
    transcript: String(raw.transcript || ''),
    hooks: Array.isArray(raw.hooks) ? raw.hooks.map(String) : [],
    script: String(raw.script || ''),
    sellingPoints: Array.isArray(raw.sellingPoints) ? raw.sellingPoints.map(String) : [],
    targetAudience: Array.isArray(raw.targetAudience) ? raw.targetAudience.map(String) : [],
    painPoints: Array.isArray(raw.painPoints) ? raw.painPoints.map(String) : [],
    scenes: normalizeScenes(raw.scenes),
    createdAt: String(raw.createdAt || new Date().toISOString()),
    origin: ['upload', 'link', 'trend'].includes(raw.origin) ? raw.origin : 'link',
    trendId: String(raw.trendId || ''),
    warning: String(raw.warning || ''),
  }
}

function readStored(): ReferenceAnalysis[] {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]')
    return Array.isArray(raw) ? raw.map(normalizeRecord).filter(Boolean) as ReferenceAnalysis[] : []
  } catch {
    return []
  }
}

export const useReferenceStore = defineStore('reference', () => {
  const analyses = ref<ReferenceAnalysis[]>(readStored())
  const hydrated = ref(false)

  const sorted = computed(() =>
    [...analyses.value].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
  )

  function persist() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(analyses.value.slice(0, MAX_RECORDS)))
    } catch {
      // localStorage 满了也不能阻断拆解本身，页面内存里仍可用
    }
  }

  /** 把服务端记录合并进本地缓存；服务端同 id 覆盖本地，本地未同步的保留 */
  function mergeRemote(rows: unknown) {
    if (!Array.isArray(rows)) return
    const map = new Map(analyses.value.map((item) => [item.id, item]))
    for (const raw of rows) {
      const record = normalizeRecord(raw)
      if (record) map.set(record.id, record)
    }
    analyses.value = [...map.values()]
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, MAX_RECORDS)
    persist()
  }

  /** 首次进页面拉一次服务端；失败时继续用 localStorage，不阻塞拆解 */
  async function hydrate() {
    if (hydrated.value) return
    hydrated.value = true
    try {
      mergeRemote(await referenceApi.analyses())
    } catch {
      // 离线/未登录：本地缓存仍可用
    }
  }
  void hydrate()

  function save(input: ReferenceInput): ReferenceAnalysis {
    const record: ReferenceAnalysis = {
      ...input,
      id: String(input.id || generateId('ref_')),
      createdAt: String(input.createdAt || new Date().toISOString()),
      scenes: normalizeScenes(input.scenes),
    }
    const index = analyses.value.findIndex((item) => item.id === record.id)
    if (index >= 0) analyses.value[index] = record
    else analyses.value.unshift(record)
    analyses.value = analyses.value.slice(0, MAX_RECORDS)
    persist()
    // 先落本地，再异步同步服务端；网络失败不影响当前创作
    void referenceApi.saveAnalysis(record).catch(() => {})
    return record
  }

  function get(id: string): ReferenceAnalysis | null {
    return analyses.value.find((item) => item.id === id) || null
  }

  function findByTrend(trendId: string): ReferenceAnalysis | null {
    if (!trendId) return null
    return analyses.value.find((item) => item.trendId === trendId) || null
  }

  function remove(id: string) {
    analyses.value = analyses.value.filter((item) => item.id !== id)
    persist()
    void referenceApi.deleteAnalysis(id).catch(() => {})
  }

  function clear() {
    analyses.value = []
    persist()
  }

  return { analyses, sorted, save, get, findByTrend, remove, clear, hydrate }
})
