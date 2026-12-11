import type { FastifyRequest, FastifyReply } from 'fastify'
import { ApiError, fail } from './response.js'
import { getRawUser, getUser } from './control.js'

/**
 * 管理员守卫 preHandler：仅 owner / admin 可调用，普通用户返回 403。
 * 直接在 reply 上写响应而不是 throw：preHandler 抛出的异常在部分 Fastify 版本下
 * 会走默认错误序列化（返回 HTTP 500 + 默认错误体），导致「普通用户越权」被记成服务端故障。
 */
export async function requireAdmin(req: FastifyRequest, reply: FastifyReply) {
  const userId = (req as any).userId as string
  const raw = userId ? getRawUser(userId) : null
  if (!raw || (raw.role !== 'owner' && raw.role !== 'admin')) {
    // 必须把 reply 返回给 Fastify，否则 preHandler 结束后路由仍会继续执行，
    // 出现「reply already sent」并可能让越权请求产生副作用。
    return reply.code(403).send(fail('需要管理员权限', 403))
  }
}

/** 管理员守卫（settings 语义）：使用 getUser 公开字段校验，message 按场景定制 */
export async function requireAdminSettings(req: { userId?: string }, message = '仅管理员可执行该操作'): Promise<void> {
  const user = getUser((req as any).userId as string)
  if (!user || (user.role !== 'owner' && user.role !== 'admin')) {
    throw new ApiError(403, message)
  }
}

/**
 * 目标账号保护：owner 账号只允许 owner 本人操作。
 * 否则任何一个 admin 都能重置 owner 的密码、停用或改期，等于垂直提权接管整个系统。
 */
export function denyOwnerTarget(req: FastifyRequest, reply: FastifyReply, targetId: string): boolean {
  const actorId = (req as any).userId as string
  const target = targetId ? getRawUser(targetId) : null
  if (target?.role === 'owner' && target.id !== actorId) {
    reply.code(403).send(fail('不能操作 owner 账号', 403))
    return true
  }
  return false
}
