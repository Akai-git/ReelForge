import { randomUUID } from 'node:crypto'
import { ApiError } from '../../response.js'
import { runWithTenant } from '../../tenant.js'
import { composeCharacter } from './pose-costume.js'
import {
  finishJobIfRunning, getJobForUser, insertJob, interruptStaleJobs,
  pruneJobs, readResult, updateJob, type BackgroundJobStatus,
} from './job-store.js'

export interface ReferenceJobReference {
  kind: 'pose' | 'costume' | 'character'
  buffer: Buffer
  filename?: string
}

export interface ReferenceJobInput {
  references: ReferenceJobReference[]
  modelId?: string
  extraPrompt?: string
  size?: string
  quality?: string
}

export interface ReferenceJobState {
  id: string
  status: BackgroundJobStatus
  url?: string
  materialId?: string
  error?: string
  startedAt: number
  finishedAt?: number
}

interface StoredResult {
  url?: string
  materialId?: string
}

const JOB_KIND = 'reference'

/** 建任务并立即返回 id；真正的生成在后台跑。
 * 必须在请求上下文里调用（要带 userId 才能在后台重新进入该租户、并把任务写进对应用户库）。
 */
export function createReferenceJob(input: ReferenceJobInput, userId: string): { id: string } {
  const id = `refjob_${randomUUID().replace(/-/g, '').slice(0, 20)}`
  insertJob(id, userId, JOB_KIND, Date.now())
  pruneJobs(JOB_KIND)

  // runWithTenant 显式绑定租户：请求结束后异步链仍需 currentUserId 才能写对库、签对文件
  void runWithTenant(userId, async () => {
    try {
      const result = await composeCharacter({
        references: input.references,
        modelId: input.modelId,
        extraPrompt: input.extraPrompt,
        size: input.size,
        quality: input.quality,
      })
      // 取消后不再翻转状态；生成结果仍由 composeCharacter 存入素材库
      finishJobIfRunning(id, {
        status: 'success', result: { url: result.url, materialId: result.materialId }, finishedAt: Date.now(),
      })
    } catch (error) {
      finishJobIfRunning(id, {
        status: 'error',
        error: error instanceof ApiError
          ? error.message
          : error instanceof Error
            ? error.message.slice(0, 350)
            : '生成失败',
        finishedAt: Date.now(),
      })
    }
  })

  return { id }
}

export function getReferenceJob(id: string, userId: string): ReferenceJobState {
  // 跨租户一律当作不存在，避免任务 id 被猜到后串数据
  const row = getJobForUser(id, userId, JOB_KIND)
  if (!row) throw new ApiError(404, '生成任务不存在或已过期，请重新生成')
  const result = readResult<StoredResult>(row)
  return {
    id: row.id,
    status: row.status,
    url: result.url,
    materialId: result.materialId,
    error: row.error || undefined,
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? undefined,
  }
}

/** 前端「取消」只代表不再等待：模型已开始出图，结果仍会存入素材库，但任务状态保持 cancelled */
export function cancelReferenceJob(id: string, userId: string): ReferenceJobState {
  const row = getJobForUser(id, userId, JOB_KIND)
  if (!row) throw new ApiError(404, '生成任务不存在或已过期')
  if (row.status === 'running') {
    updateJob(id, { status: 'cancelled', finishedAt: Date.now() })
  }
  return getReferenceJob(id, userId)
}

/** 进程启动时调用（需带租户上下文）：上次运行遗留的 running 任务标记为中断 */
export function interruptStaleReferenceJobs(): number {
  return interruptStaleJobs(JOB_KIND)
}
