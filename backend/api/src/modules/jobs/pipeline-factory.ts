import { ApiError } from '../../response.js'
import { newId } from '../../ids.js'
import { enqueue, type TaskRecord } from './tasks.js'

export interface PipelineContext {
  taskId: string
  progress: (value: number, patch?: Record<string, unknown>) => void
  signal: AbortSignal
}

export interface PipelineOptions {
  /** 统一任务表的 kind（local_video / comic / create 等） */
  kind: TaskRecord['kind']
  /** 外部指定的任务 ID；缺省时自动生成 */
  taskId?: string
  /** 业务字段（title/script/duration 等），整体写入统一任务表 data */
  fields: Record<string, unknown>
  /** 额外的统一任务表 data 字段，taskId 由工厂自动附带 */
  data?: Record<string, unknown>
  /** 实际执行的业务步骤，返回最终产物地址 */
  run: (ctx: PipelineContext) => Promise<string>
  /** 失败且无具体错误信息时的兜底文案 */
  failureMessage: string
}

/**
 * 流水线任务公共骨架：入统一任务表（业务字段随 data 落库）→ 入队 → 统一错误包装。
 * 各流水线（本地视频、漫剧等）只提供自己的业务步骤，避免骨架代码重复。
 */
export function createPipeline(options: PipelineOptions): TaskRecord {
  const taskId = options.taskId || newId('task')
  return enqueue({
    id: taskId,
    kind: options.kind,
    data: { ...options.fields, ...options.data, taskId },
    execute: async ({ progress, signal }) => {
      try {
        return await options.run({ taskId, progress, signal })
      } catch (error) {
        // 取消信号原样透传，不包装成 502
        if ((error as any)?.message === '任务已取消') throw error
        throw new ApiError(502, error instanceof Error ? error.message : options.failureMessage)
      }
    },
  })
}
