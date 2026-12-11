import { db, parseJson } from '../../db.js'
import { newId, nowIso } from '../../ids.js'
import { ApiError } from '../../response.js'
import { currentUserId, runWithTenant } from '../../tenant.js'
import { resignStoredUrl } from '../../storage.js'
import { runtime } from '../../platform-config.js'
import { detachTaskFromProductAnalyses } from '../analysis/product-analysis-cache.js'
import type { JobSource } from './types.js'

export type TaskStatus = 'queued' | 'running' | 'completed' | 'failed' | 'canceled'

export interface TaskRecord {
  id: string
  kind: 'clone' | 'create' | 'digital_human' | 'batch' | 'feishu'
    | 'analytics' | 'publish' | 'trends' | 'schedule' | 'skill'
    | 'local_video' | 'comic' | 'decompose' | 'product_1688'
  status: TaskStatus
  progress: number
  data: Record<string, any>
  error?: string
  createdAt: string
  updatedAt: string
}

type TaskListener = (task: TaskRecord, userId: string) => void

const listeners = new Set<TaskListener>()
const running = new Map<string, AbortController>()
const queue: Array<{ id: string; ownerId: string; run: () => Promise<void> }> = []
let concurrent = 2
let active = 0

/**
 * 单租户任务配额：防止一个用户无限入队占满全局并发槽。
 * 统计口径 = 已排队 + 正在运行，completed/failed/canceled 不占用。
 */
const tenantLoad = new Map<string, number>()

function tenantUsage(userId: string): number {
  let inQueue = 0
  for (const item of queue) if (item.ownerId === userId) inQueue += 1
  return inQueue + (tenantLoad.get(userId) || 0)
}

export function onTaskEvent(listener: TaskListener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function emit(task: TaskRecord): void {
  // 事件必须在任务所属租户上下文里触发；无主事件一律不推送，避免跨租户泄漏
  let userId = ''
  try { userId = currentUserId() } catch { /* 无上下文 */ }
  if (!userId) return
  for (const fn of listeners) {
    try {
      fn(task, userId)
    } catch (error) {
      console.error('[task listener]', error)
    }
  }
}

function rowToTask(row: any): TaskRecord {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status as TaskStatus,
    progress: Number(row.progress) || 0,
    data: parseJson(row.data, {}),
    ...(row.error_message ? { error: row.error_message } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function getTask(id: string): TaskRecord {
  const task = findTask(id)
  if (!task) throw new ApiError(404, '任务不存在')
  return task
}

/** 读任务；已被删除时返回 null（后台回调不该因为用户删了记录而抛 404） */
function findTask(id: string): TaskRecord | null {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as any
  return row ? rowToTask(row) : null
}

/**
 * 统一任务记录 → 前端业务任务形状（兼容旧的 /api/video/clone|create、/api/comic/tasks 端点）。
 * 镜像表废弃后，业务字段随 data 落库，这里把 data 摊平回顶层并映射状态词表。
 */
const BUSINESS_STATUS: Record<string, string> = {
  queued: 'pending', running: 'generating', completed: 'completed', failed: 'failed', canceled: 'failed',
}

export function taskToBusiness(task: TaskRecord): Record<string, any> {
  const data = { ...task.data }
  if (data.video) {
    // 成片地址存的是带 exp 的签名链接：出参前重签一次，
    // 否则隔天再打开任务详情（任务中心 / 刷新页面）播放器会吃 403，看着像视频丢了
    const video = { ...(data.video as Record<string, any>) }
    if (typeof video.url === 'string') video.url = resignStoredUrl(video.url)
    if (typeof video.thumbnail === 'string') video.thumbnail = resignStoredUrl(video.thumbnail)
    data.generatedVideo = video
    delete data.video
  }
  const businessStatus = BUSINESS_STATUS[task.status] || task.status
  // 分析/写脚本是前端发起的阶段，统一任务表只有 queued/running；
  // 把 data.phase 摊平成业务状态，刷新后侧栏仍能显示「分析中 / 待确认资料 / 脚本中」。
  const phaseStatus = ['queued', 'running'].includes(task.status) && ['analyzing', 'awaiting', 'scripting'].includes(String(data.phase || ''))
    ? String(data.phase)
    : businessStatus
  return {
    ...data,
    id: task.id,
    status: phaseStatus,
    progress: task.progress,
    errorMessage: task.error || '',
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  }
}

interface CreateTaskInput {
  id?: string
  kind: TaskRecord['kind']
  data?: Record<string, any>
  source?: JobSource
}

export function createTask(input: CreateTaskInput): TaskRecord {
  const id = input.id || newId('task')
  const now = nowIso()
  const data = { ...(input.data || {}) }
  if (input.source) data.source = input.source
  db.prepare(`
    INSERT INTO tasks(id, kind, status, progress, data, error_message, created_at, updated_at)
    VALUES(?, ?, 'queued', 0, ?, '', ?, ?)
  `).run(id, input.kind, JSON.stringify(data), now, now)
  const task = getTask(id)
  emit(task)
  return task
}

export function updateTask(id: string, updates: Partial<Pick<TaskRecord, 'status' | 'progress' | 'data' | 'error'>>): TaskRecord | null {
  const row = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as any
  // 任务已被 deleteTask 删除：后台 finally / 进度回调的补写不应再抛 404，静默返回即可
  if (!row) return null
  const current = rowToTask(row)
  const status = updates.status ?? current.status
  const progress = updates.progress ?? current.progress
  const data = updates.data ?? current.data
  // 不传 error 就不动它：进度回调不该把上一轮的失败原因清成空串，
  // 否则任务重试后「上次为什么失败」这条线索就丢了
  const error = updates.error !== undefined ? updates.error : (current.error || '')
  const result = db.prepare(`
    UPDATE tasks SET status=?, progress=?, data=?, error_message=?, updated_at=? WHERE id=?
  `).run(status, progress, JSON.stringify(data), error, nowIso(), id)
  // 查询与更新之间被并发删除：同样静默返回
  if (result.changes === 0) return null
  const task = getTask(id)
  emit(task)
  return task
}

export function listTasks(kind?: string, status?: string, limit = 100, offset = 0, keyword?: string): { list: TaskRecord[]; total: number } {
  const where: string[] = []
  const params: any[] = []
  if (kind) { where.push('kind = ?'); params.push(kind) }
  if (status) { where.push('status = ?'); params.push(status) }
  const kw = String(keyword || '').trim()
  if (kw) {
    // 任务名/商品标题都在 data JSON 里，按整段文本匹配即可，不建额外索引
    where.push('(id LIKE ? OR data LIKE ?)')
    const like = `%${kw.replace(/[%_]/g, '')}%`
    params.push(like, like)
  }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : ''
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM tasks ${clause}`).get(...params) as any).n
  const rows = db.prepare(`SELECT * FROM tasks ${clause} ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...params, limit, offset) as any[]
  return { list: rows.map(rowToTask), total: Number(total) }
}

/** 各状态任务数：任务中心顶栏统计用，避免为了计数把整表拉到前端 */
export function taskStatusCounts(): Record<string, number> {
  const rows = db.prepare('SELECT status, COUNT(*) AS n FROM tasks GROUP BY status').all() as Array<{ status: string; n: number }>
  const counts: Record<string, number> = { queued: 0, running: 0, completed: 0, failed: 0, canceled: 0, total: 0 }
  for (const row of rows) {
    counts[row.status] = Number(row.n)
    counts.total += Number(row.n)
  }
  return counts
}

/** 进程启动时把上次遗留的 running 任务标为失败，不让它永远卡住 */
export function recoverStaleTasks(): void {
  const rows = db.prepare("SELECT id FROM tasks WHERE status IN ('queued', 'running')").all() as { id: string }[]
  for (const row of rows) {
    updateTask(row.id, { status: 'failed', error: '服务重启，任务已中断，请重新发起' })
  }
}

interface JobDefinition<T> {
  id: string
  kind: TaskRecord['kind']
  data: Record<string, any>
  /** 可选任务来源（batch/schedule/abtest 等），落到任务 data.source 供前端展示 */
  source?: JobSource
  /** 复用前端已登记的分析任务记录（分析 → 出片共用一条 id，刷新后才不会丢状态） */
  reuseExisting?: boolean
  execute: (ctx: {
    task: TaskRecord
    signal: AbortSignal
    progress: (value: number, patch?: Record<string, any>) => void
  }) => Promise<T>
  onDone?: (result: T, task: TaskRecord) => Record<string, any> | undefined
}

/** 把任务放进队列；execute 在后台跑，进度实时落库并广播 */
export function enqueue<T>(job: JobDefinition<T>): TaskRecord {
  // 提交时锁定租户：后台异步执行时即使原请求上下文已消失，也能回到正确用户库
  const ownerId = currentUserId()
  if (tenantUsage(ownerId) >= runtime.maxTasksPerTenant) {
    throw new ApiError(429, '任务积压过多，请等待已有任务完成后再提交', 429)
  }
  // 创作页分析阶段已经用同一个 id 建过记录：这里只把业务字段补齐并重置到排队态，
  // 不能 INSERT 同一个主键（会报 UNIQUE 约束），也不能另起一个 id（刷新后出现两条同源任务）。
  let task: TaskRecord
  if (job.reuseExisting) {
    // 用 findTask 而不是 getTask：getTask 找不到会直接抛「任务不存在」，
    // 那样下面这句业务文案（引导用户重新分析素材）永远不会被执行到
    const existing = findTask(job.id)
    if (!existing) throw new ApiError(404, '待出片的分析任务不存在或已被删除，请重新分析素材')
    if (existing.kind !== job.kind || !['analyzing', 'scripting'].includes(String(existing.data.phase || ''))) {
      throw new ApiError(409, '这条任务不是可出片的分析任务，请重新分析素材')
    }
    const merged = updateTask(job.id, {
      status: 'queued',
      progress: 0,
      data: { ...existing.data, ...job.data },
      // 重新出片是一次全新的执行，把上一次的失败原因清掉
      error: '',
    })
    if (!merged) throw new ApiError(404, '待出片的分析任务已被删除')
    task = merged
  } else {
    task = createTask({ id: job.id, kind: job.kind, data: job.data, source: job.source })
  }
  queue.push({
    id: task.id,
    ownerId,
    /**
     * tenantLoad 的 +1/-1 必须包在 runWithTenant 外面，且 run 要是 async 函数：
     * runWithTenant 里的 getTenantDb 在「租户停用 / 记录被删 / 租户库打不开」时是**同步抛错**的
     * （参数先求值），同步抛会直接穿透到 pump 的 while 里，.catch 与 .finally 都不生效 ——
     * 配额永久 +1、active 也不会减。async 函数会把同步抛转成 rejected，这里才兜得住。
     */
    run: async () => {
      tenantLoad.set(ownerId, (tenantLoad.get(ownerId) || 0) + 1)
      try {
        await runWithTenant(ownerId, async () => {
          const controller = new AbortController()
          running.set(task.id, controller)
          updateTask(task.id, { status: 'running', progress: 5 })
          try {
            const result = await job.execute({
              task: getTask(task.id),
              signal: controller.signal,
              progress: (value, patch) => {
                const current = findTask(task.id)
                if (!current) return
                updateTask(task.id, { progress: Math.max(0, Math.min(100, Math.round(value))), data: { ...current.data, ...(patch || {}) } })
              },
            })
            const current = findTask(task.id)
            // 用户已取消（或删除）时，任务体即使「成功」返回也不能把状态改回 completed
            if (!current || current.status === 'canceled') return
            updateTask(task.id, {
              status: 'completed',
              progress: 100,
              data: { ...current.data, ...(job.onDone?.(result, current) || {}) },
              // 成功后必须显式清空错误：updateTask 现在「不传就不动」，留着旧文案会让
              // 任务中心把成功的任务显示成「完成（有错误）」
              error: '',
            })
          } catch (error) {
            const current = findTask(task.id)
            if (!current) return
            if (controller.signal.aborted || current.status === 'canceled') {
              updateTask(task.id, { status: 'canceled', error: '任务已取消' })
            } else {
              updateTask(task.id, {
                status: 'failed',
                error: error instanceof Error ? error.message : '任务失败',
              })
            }
          } finally {
            running.delete(task.id)
          }
        })
      } finally {
        tenantLoad.set(ownerId, Math.max(0, (tenantLoad.get(ownerId) || 1) - 1))
      }
    },
  })
  pump()
  return task
}

export function cancelTask(id: string): TaskRecord {
  const task = getTask(id)
  if (task.status === 'completed' || task.status === 'failed') throw new ApiError(400, '任务已结束，无法取消')
  const controller = running.get(id)
  if (controller) {
    controller.abort()
  } else {
    // 仍在队列中尚未开始：必须从队列移除，否则 pump 取出后会把状态改回 running 并照常执行，取消失效
    const queued = queue.findIndex((item) => item.id === id)
    if (queued >= 0) queue.splice(queued, 1)
  }
  // 并发删除下 updateTask 可能返回 null，回退到取消前的记录，避免非空断言崩溃
  return updateTask(id, { status: 'canceled', error: '任务已取消' }) ?? task
}

/**
 * 从任务中心彻底删除一条记录；若仍在执行则先中止并从队列移除。
 *
 * 幂等：记录已经不存在（用户连点两次删除、或另一处清理先删掉了）时不再抛 404。
 * 前端删除失败会回滚列表，把已经删掉的卡片又塞回来 —— 那种「删了还在」的错觉
 * 十有八九就是这条 404 造成的。
 */
export function deleteTask(id: string): void {
  const controller = running.get(id)
  if (controller) controller.abort()
  const queued = queue.findIndex((item) => item.id === id)
  if (queued >= 0) queue.splice(queued, 1)
  // 删除创作任务时解除商品分析引用；没有别的任务在用时缓存记录随之清理。
  detachTaskFromProductAnalyses(id)
  db.prepare('DELETE FROM tasks WHERE id = ?').run(id)
}

function pump(): void {
  while (active < concurrent && queue.length > 0) {
    const next = queue.shift()!
    active += 1
    void next.run()
      /**
       * 兜底：runWithTenant 在进入任务体之前就会抛错（租户被停用/删除、租户库打不开），
       * 任务体里的 catch 根本覆盖不到。过去这里写的是 `.catch(() => {})`，
       * 结果是任务永远停在 queued、前端无限转圈且没有任何错误提示。
       * 现在必须把失败写回记录，让「为什么没开始」在任务中心里看得见。
       */
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error || '任务无法启动')
        // 写回状态本身也需要租户库：租户库打不开时这里同样会抛，
        // 那只能留日志，重启后由 recoverStaleTasks 收尾
        try {
          runWithTenant(next.ownerId, () => {
            updateTask(next.id, { status: 'failed', error: `任务无法启动：${message}` })
          })
        } catch (writeError) {
          console.error(`[task] 任务 ${next.id} 无法启动且状态写不回：${message}`, writeError)
        }
      })
      .finally(() => {
        active -= 1
        pump()
      })
  }
}

export function setConcurrency(value: number): void {
  concurrent = Math.max(1, Math.min(10, Math.floor(value) || 2))
  pump()
}
