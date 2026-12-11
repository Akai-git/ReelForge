import type { FastifyInstance } from 'fastify'
import { ok, sendError, ApiError } from '../response.js'
import {
  setupAdmin, login, getRawUser, getUser, revokeSession,
  listSessions, deleteUserRecord, changePassword, audit, isInitialized,
  verifyPassword, type PublicUser,
} from '../control.js'
import { destroyTenant } from '../tenant.js'
import { sessionCookie, clearSessionCookie, resolveToken } from '../authToken.js'
import { config } from '../config.js'

/** 会话 Cookie 有效期（秒），与会话表 TTL 一致 */
const cookieMaxAge = (): number => config.auth.sessionTtlHours * 3600

/** 浏览器靠 httpOnly Cookie 保持登录；响应体仍返回 token 供小程序/Bearer 客户端使用 */
function setSessionCookie(reply: any, token: string): void {
  reply.header('Set-Cookie', sessionCookie(token, cookieMaxAge()))
}

/** 当前请求的用户令牌：优先 Cookie，其次 Bearer */
function currentToken(req: { headers: Record<string, unknown> }): string {
  return resolveToken(req.headers as any)
}

export async function authRoutes(app: FastifyInstance): Promise<void> {
  // 初始化状态：前端据此决定显示向导还是登录页
  app.get('/api/auth/setup/status', async (_req, reply) => {
    try {
      return ok({ initialized: isInitialized() })
    } catch (error) { return sendError(reply, error) }
  })

  // 首次启动向导：现场创建管理员账号密码，成功后永久关闭
  app.post('/api/auth/setup', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const result = await setupAdmin({
        password: String(body.password || ''),
        displayName: String(body.displayName || body.username || '管理员'),
      })
      setSessionCookie(reply, result.token)
      return ok(result, '管理员创建成功')
    } catch (error) { return sendError(reply, error) }
  })

  // 密码登录（返回账号到期信息，前端可提示续费）
  app.post('/api/auth/login', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const result = await login(String(body.displayName || body.username || ''), String(body.password || ''))
      setSessionCookie(reply, result.token)
      return ok(result)
    } catch (error) { return sendError(reply, error) }
  })

  // 当前用户信息：由租户中间件注入 req.userId
  app.get('/api/auth/me', async (req, reply) => {
    try {
      const userId = (req as any).userId as string
      const user: PublicUser | null = getUser(userId)
      if (!user) throw new ApiError(404, '用户不存在')
      // listSessions 只返回到期时间与创建时间，不含 token_hash
      return ok({ ...user, sessions: listSessions(userId) })
    } catch (error) { return sendError(reply, error) }
  })

  // 用户自助修改密码：验证原密码，保留当前会话、踢掉其他设备
  app.post('/api/auth/change-password', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const userId = (req as any).userId as string
      await changePassword(userId, String(body.oldPassword || ''), String(body.newPassword || ''), currentToken(req))
      return ok(null, '密码修改成功，其他设备已退出登录')
    } catch (error) { return sendError(reply, error) }
  })

  // 退出登录：撤销当前会话并清除浏览器 Cookie，不影响数据
  app.post('/api/auth/logout', async (req, reply) => {
    try {
      const token = currentToken(req)
      if (token) revokeSession(token)
      reply.header('Set-Cookie', clearSessionCookie())
      return ok(null)
    } catch (error) { return sendError(reply, error) }
  })

  // 注销账号：删除租户库与全部文件，再删主库记录；管理员不可注销（避免无人管理）
  app.delete('/api/auth/account', async (req, reply) => {
    try {
      const userId = (req as any).userId as string
      const raw = getRawUser(userId)
      if (!raw) throw new ApiError(404, '用户不存在')
      if (raw.role === 'owner' || raw.role === 'admin') {
        throw new ApiError(400, '管理员账号不可注销，请先转移管理员身份')
      }
      const body = (req.body || {}) as Record<string, any>
      // 注销必须验证密码，杜绝 confirm:true 绕过删库
      if (!raw.password_hash) throw new ApiError(400, '账号未设置密码，请联系管理员')
      if (!await verifyPassword(String(body.password || ''), raw.password_hash as string)) {
        throw new ApiError(401, '密码错误，无法注销')
      }
      audit(userId, 'account.delete.requested', {})
      destroyTenant(userId)
      deleteUserRecord(userId)
      const token = currentToken(req)
      if (token) revokeSession(token)
      reply.header('Set-Cookie', clearSessionCookie())
      return ok(null, '账号已注销，所有数据已删除')
    } catch (error) { return sendError(reply, error) }
  })
}
