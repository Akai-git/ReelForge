import { db, parseJson } from '../../db.js'

/**
 * 后台轻量任务的持久化存取（一键生图 / 漫剧策划共用）。
 *
 * 任务状态写在租户库的 background_jobs 表里，内存不再是唯一真相源：
 * - 服务重启后，前端拿旧 jobId 轮询仍能读到结果，而不是拿到 404「已过期」；
 * - 取消状态写库后，后台完成回调再写 success 前会先比对，避免被结果覆盖。
 *
 * 所有函数都假设调用方已有租户上下文（请求中间件，或 runWithTenant 包裹的后台链）。
 */

export type BackgroundJobStatus = 'running' | 'success' | 'error' | 'cancelled'

export interface BackgroundJobRow {
  id: string
  user_id: string
  kind: string
  status: BackgroundJobStatus
  result: string
  error: string
  started_at: number
  finished_at: number | null
}

export interface JobPatch {
  status?: BackgroundJobStatus
  result?: unknown
  error?: string
  finishedAt?: number
}

export function insertJob(id: string, userId: string, kind: string, startedAt: number): void {
  db.prepare(`
    INSERT OR REPLACE INTO background_jobs(id, user_id, kind, status, result, error, started_at, finished_at)
    VALUES(?, ?, ?, 'running', '{}', '', ?, NULL)
  `).run(id, userId, kind, startedAt)
}

export function updateJob(id: string, patch: JobPatch): void {
  const sets: string[] = []
  const values: unknown[] = []
  if (patch.status !== undefined) { sets.push('status = ?'); values.push(patch.status) }
  if (patch.result !== undefined) { sets.push('result = ?'); values.push(JSON.stringify(patch.result ?? null)) }
  if (patch.error !== undefined) { sets.push('error = ?'); values.push(patch.error) }
  if (patch.finishedAt !== undefined) { sets.push('finished_at = ?'); values.push(patch.finishedAt) }
  if (!sets.length) return
  values.push(id)
  db.prepare(`UPDATE background_jobs SET ${sets.join(', ')} WHERE id = ?`).run(...values)
}

/**
 * 只在任务仍处于 running 时才写入结果；若已被取消则跳过，避免取消态被成功结果覆盖。
 * cancelled 时结果（如已生成的图片）仍由生成逻辑本身入库，这里只保证任务状态不被翻转。
 */
export function finishJobIfRunning(id: string, patch: JobPatch): void {
  const row = getJobRow(id)
  if (!row || row.status === 'cancelled') return
  updateJob(id, patch)
}

export function getJobRow(id: string): BackgroundJobRow | undefined {
  return db.prepare('SELECT * FROM background_jobs WHERE id = ?').get(String(id || '')) as BackgroundJobRow | undefined
}

/** 跨租户一律当作不存在：调用方需校验 user_id 与 kind，防止猜到 id 后串数据 */
export function getJobForUser(id: string, userId: string, kind: string): BackgroundJobRow | undefined {
  const row = getJobRow(id)
  if (!row || row.user_id !== userId || row.kind !== kind) return undefined
  return row
}

export function readResult<T>(row: BackgroundJobRow): T {
  return parseJson<T>(row.result, {} as T)
}

/** 启动时把上次进程遗留的 running 任务标记为 error，配明确文案让前端停止轮询并提示重试 */
export function interruptStaleJobs(kind?: string): number {
  const sql = `
    UPDATE background_jobs
    SET status = 'error', error = ?, finished_at = ?
    WHERE status = 'running'${kind ? ' AND kind = ?' : ''}
  `
  const args: unknown[] = ['服务已重启，任务中断，请重新生成', Date.now()]
  if (kind) args.push(kind)
  return db.prepare(sql).run(...args).changes
}

/** 只保留每个 kind 最近若干条已完成记录，避免长期运行库无限增长 */
export function pruneJobs(kind: string, keep = 40): void {
  db.prepare(`
    DELETE FROM background_jobs
    WHERE kind = ? AND status != 'running' AND id NOT IN (
      SELECT id FROM background_jobs WHERE kind = ? ORDER BY started_at DESC LIMIT ?
    )
  `).run(kind, kind, keep)
}
