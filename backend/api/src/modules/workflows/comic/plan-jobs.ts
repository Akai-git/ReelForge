import { randomUUID } from 'node:crypto'
import { ApiError } from '../../../response.js'
import { runWithTenant } from '../../../tenant.js'
import { generateProductPlan, type ProductPlan } from './plan.js'
import {
  finishJobIfRunning, getJobForUser, insertJob, interruptStaleJobs,
  pruneJobs, readResult, type BackgroundJobStatus,
} from '../job-store.js'

export interface PlanJobInput {
  productId: string
  modelId?: string
  duration?: number
  sceneDesc?: string
  style?: string
}

export interface PlanJobState {
  id: string
  status: BackgroundJobStatus
  plan?: ProductPlan
  error?: string
  startedAt: number
  finishedAt?: number
}

const JOB_KIND = 'plan'

/** 建任务并立刻返回 id；真正的模型调用在后台跑，必须在请求上下文里调用（要拿到 userId） */
export function createPlanJob(input: PlanJobInput, userId: string): { id: string } {
  const id = `planjob_${randomUUID().replace(/-/g, '').slice(0, 20)}`
  insertJob(id, userId, JOB_KIND, Date.now())
  pruneJobs(JOB_KIND)

  void runWithTenant(userId, async () => {
    try {
      const plan = await generateProductPlan(input)
      finishJobIfRunning(id, { status: 'success', result: { plan }, finishedAt: Date.now() })
    } catch (error) {
      finishJobIfRunning(id, {
        status: 'error',
        error: error instanceof ApiError
          ? error.message
          : error instanceof Error
            ? error.message.slice(0, 350)
            : '策划生成失败',
        finishedAt: Date.now(),
      })
    }
  })

  return { id }
}

export function getPlanJob(id: string, userId: string): PlanJobState {
  // 跨租户一律当作不存在，避免猜到 id 后串到别人的商品策划
  const row = getJobForUser(id, userId, JOB_KIND)
  if (!row) throw new ApiError(404, '策划任务不存在或已过期，请重新生成')
  const stored = readResult<{ plan?: ProductPlan }>(row)
  return {
    id: row.id,
    status: row.status,
    plan: stored.plan,
    error: row.error || undefined,
    startedAt: row.started_at,
    finishedAt: row.finished_at ?? undefined,
  }
}

/** 进程启动时调用（需带租户上下文）：上次运行遗留的 running 任务标记为中断 */
export function interruptStalePlanJobs(): number {
  return interruptStaleJobs(JOB_KIND)
}
