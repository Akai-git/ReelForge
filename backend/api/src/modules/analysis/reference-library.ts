import { db, parseJson, stringify } from '../../db.js'
import { ApiError } from '../../response.js'
import { newId, nowIso } from '../../ids.js'

const MAX_RECORDS = 100
const MAX_DATA_BYTES = 4 * 1024 * 1024
const ID_RE = /^[a-zA-Z0-9_-]{1,80}$/

function normalizeRecord(input: any): Record<string, any> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ApiError(400, '参考拆解记录格式不正确')
  }
  const id = String(input.id || newId('ref_')).trim()
  if (!ID_RE.test(id)) throw new ApiError(400, '参考拆解 ID 格式不正确')
  const record = {
    ...input,
    id,
    title: String(input.title || '未命名参考拆解').slice(0, 200),
    sourceUrl: String(input.sourceUrl || '').slice(0, 2000),
    platform: String(input.platform || '').slice(0, 40),
    trendId: String(input.trendId || '').slice(0, 120),
    createdAt: String(input.createdAt || ''),
  }
  const data = stringify(record)
  if (Buffer.byteLength(data, 'utf8') > MAX_DATA_BYTES) {
    throw new ApiError(413, '参考拆解内容过大，无法保存')
  }
  return record
}

/** 列表按创建时间倒序；最多 100 条，和前端 localStorage 上限一致 */
export function listReferenceAnalyses(): Record<string, any>[] {
  const rows = db.prepare(`
    SELECT id, data, created_at FROM reference_analyses
    ORDER BY created_at DESC LIMIT ?
  `).all(MAX_RECORDS) as Array<{ id: string; data: string; created_at: string }>
  return rows.map((row) => {
    const data = parseJson<Record<string, any>>(row.data, {})
    return {
      ...data,
      id: row.id,
      createdAt: String(data.createdAt || row.created_at),
    }
  })
}

/** 新增或覆盖一条记录；createdAt 以服务端首次落库时间为准，避免客户端改历史 */
export function saveReferenceAnalysis(input: any): Record<string, any> {
  const record = normalizeRecord(input)
  const existing = db.prepare('SELECT created_at FROM reference_analyses WHERE id = ?').get(record.id) as
    | { created_at: string }
    | undefined
  const createdAt = existing?.created_at || record.createdAt || nowIso()
  const saved: Record<string, any> = { ...record, createdAt }
  db.prepare(`
    INSERT INTO reference_analyses(id, trend_id, source_url, data, created_at, updated_at)
    VALUES(?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      trend_id = excluded.trend_id,
      source_url = excluded.source_url,
      data = excluded.data,
      updated_at = excluded.updated_at
  `).run(
    saved.id,
    saved.trendId,
    saved.sourceUrl,
    stringify(saved),
    createdAt,
    nowIso(),
  )
  return saved
}

export function deleteReferenceAnalysis(id: string): void {
  const key = String(id || '').trim()
  if (!ID_RE.test(key)) throw new ApiError(400, '参考拆解 ID 格式不正确')
  db.prepare('DELETE FROM reference_analyses WHERE id = ?').run(key)
}
