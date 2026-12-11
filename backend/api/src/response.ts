import type { FastifyReply } from 'fastify'
import { fail, ok } from '@app/shared'

// 通用响应结构 ApiResponse / ok / fail 由 @app/shared 提供，API 与各工具共用一份实现，
// 避免两处重复定义发生漂移。这里仅保留 API 侧特有的 ApiError 与统一错误出口。
export type { ApiResponse } from '@app/shared'
export { ok, fail }

export class ApiError extends Error {
  public readonly code: number
  /**
   * HTTP 状态码：未显式传入时，从业务 code 派生（项目内 code 即 HTTP 语义）。
   * 这样 4xx/5xx 错误会返回真实状态码，监控/日志不再全是 200；
   * 前端拦截器同时处理「200 + body.code」与「真实 HTTP 错误」，行为不变。
   */
  public readonly httpStatus: number
  constructor(code: number, message: string, httpStatus?: number) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.httpStatus = httpStatus ?? (code >= 400 && code <= 599 ? code : 200)
  }

  /**
   * 框架（Fastify / 中间件钩子）默认读 statusCode 决定 HTTP 状态。
   * 缺了它，钩子里抛出的业务错误会被当成 500 返回（实测：普通用户访问 /api/admin/* 得 500）。
   */
  get statusCode(): number {
    return this.httpStatus
  }
}

/** 统一错误出口：业务错误码走真实 HTTP 状态，让前端拦截器统一按 code 处理 */
export function sendError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof ApiError) {
    return reply.code(error.httpStatus).send(fail(error.message, error.code))
  }
  // 非业务异常一律脱敏：详情只进服务端日志，不把原始 message 回传客户端（可能含 SQL/路径/密钥片段）
  console.error('[error]', error)
  return reply.code(500).send(fail('服务器内部错误，请稍后重试', 500))
}
