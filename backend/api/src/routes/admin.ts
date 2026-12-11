import type { FastifyInstance } from 'fastify'
import { ok, sendError, ApiError } from '../response.js'
import {
  createUser, listUsers, getUser, getRawUser, updateUser, resetPassword,
  deleteUserRecord, getTenant, parseExpiry, audit, type PublicUser,
} from '../control.js'
import { destroyTenant } from '../tenant.js'
import { requireAdmin, denyOwnerTarget } from '../middleware.js'
import { applyPlatformConfig, getPlatformConfigSchema, runtime } from '../platform-config.js'
import {
  acknowledgeUpstream, checkAllUpstreams, getUpstreamSnapshot, rescheduleUpstreamMonitor,
} from '../services/upstream-monitor.js'
import { diagnoseFeishu, listBotChats, resolveAdminReceive, testUpstreamPush } from '../services/upstream-notify.js'
import { clearBotContacts, diagnoseAdminBot, getAdminBotSnapshot, syncAdminBot } from '../services/admin-bot-ws.js'

export async function adminRoutes(app: FastifyInstance): Promise<void> {
  // 用户列表：含到期时间、状态、是否到期（供后台页展示）
  app.get('/api/admin/users', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      return ok(listUsers())
    } catch (error) { return sendError(reply, error) }
  })

  // 创建用户：管理员只能创建普通用户；管理员账号仅在初始化向导中创建
  app.post('/api/admin/users', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const user = await createUser({
        password: String(body.password || ''),
        displayName: String(body.displayName || body.username || ''),
        role: 'user',
        expiresAt: parseExpiry(body.expiresAt),
      })
      audit((req as any).userId as string, 'admin.user.created', {
        target: user.username, expiresAt: user.expiresAt,
      })
      return ok(user, '用户创建成功')
    } catch (error) { return sendError(reply, error) }
  })

  // 用户详情
  app.get('/api/admin/users/:id', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id
      const user: PublicUser | null = getUser(id)
      if (!user) throw new ApiError(404, '用户不存在')
      return ok(user)
    } catch (error) { return sendError(reply, error) }
  })

  // 修改用户：改到期时间、停用/启用、改显示名；角色不可通过后台接口修改
  app.patch('/api/admin/users/:id', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id
      if (denyOwnerTarget(req, reply, id)) return
      const body = (req.body || {}) as Record<string, any>
      const patch: Record<string, unknown> = {}
      if (body.expiresAt !== undefined) patch.expiresAt = parseExpiry(body.expiresAt)
      if (body.status !== undefined) patch.status = String(body.status)
      if (body.displayName !== undefined) patch.displayName = String(body.displayName)
      // 角色字段完全不接受：传 role: 'user' 同样可把 owner/admin 降级
      if (body.role !== undefined) {
        throw new ApiError(400, '不能通过后台接口修改角色，管理员账号仅在初始化时创建')
      }
      const user = updateUser(id, patch)
      audit((req as any).userId as string, 'admin.user.updated', {
        target: user.username, fields: Object.keys(patch),
      })
      return ok(user, '用户已更新')
    } catch (error) { return sendError(reply, error) }
  })

  // 续费快捷接口：在现有到期时间基础上顺延 N 天（默认 30 天）
  app.post('/api/admin/users/:id/renew', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id
      if (denyOwnerTarget(req, reply, id)) return
      const body = (req.body || {}) as Record<string, any>
      const raw = getRawUser(id)
      if (!raw) throw new ApiError(404, '用户不存在')
      const days = Math.max(1, Math.floor(Number(body.days) || 30))
      const base = raw.expires_at > Date.now() ? raw.expires_at : Date.now()
      const user = updateUser(id, { expiresAt: base + days * 86400_000, status: 'active' })
      audit((req as any).userId as string, 'admin.user.renewed', {
        target: user.username, days,
      })
      return ok(user, `已续费 ${days} 天`)
    } catch (error) { return sendError(reply, error) }
  })

  // 重置密码：管理员为用户设新密码，该用户所有会话立即失效
  app.post('/api/admin/users/:id/reset-password', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id
      if (denyOwnerTarget(req, reply, id)) return
      const body = (req.body || {}) as Record<string, any>
      await resetPassword(id, String(body.password || ''))
      audit((req as any).userId as string, 'admin.password.reset', { target: id })
      return ok(null, '密码已重置，该用户需重新登录')
    } catch (error) { return sendError(reply, error) }
  })

  // 删除用户：连同租户库与所有文件一起删除（不可逆）
  app.delete('/api/admin/users/:id', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id
      const raw = getRawUser(id)
      if (!raw) throw new ApiError(404, '用户不存在')
      if (raw.role === 'owner') throw new ApiError(400, '不能删除管理员账号')
      const body = (req.body || {}) as Record<string, any>
      if (!body.confirm) throw new ApiError(400, '请确认删除操作（confirm=true）')
      const username = raw.username
      // db_rel 决定租户目录名（按登录账号生成），必须在删记录前取到
      const tenantDbRel = getTenant(id)?.db_rel
      // 先删主库记录再删目录：反过来的话，删目录成功后删记录失败会留下
      // 「记录存在但数据已删」的僵尸账号（登录后全部接口 403）
      deleteUserRecord(id)
      try {
        destroyTenant(id, tenantDbRel)
      } catch (error) {
        // 记录已删，目录清理失败只告警：数据不可登录，残留目录可由运维清理
        console.error(`[admin] 租户目录清理失败（用户记录已删除）：${error instanceof Error ? error.message : String(error)}`)
      }
      audit((req as any).userId as string, 'admin.user.deleted', { target: username })
      return ok(null, '用户及其全部数据已删除')
    } catch (error) { return sendError(reply, error) }
  })

  // 管理员概览：用户总数、活跃/到期/停用数量
  app.get('/api/admin/overview', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      const users = listUsers()
      return ok({
        total: users.length,
        active: users.filter((u) => u.status === 'active' && !u.expired).length,
        expired: users.filter((u) => u.expired).length,
        disabled: users.filter((u) => u.status === 'disabled').length,
      })
    } catch (error) { return sendError(reply, error) }
  })

  // 平台配置：只返回全平台字段，租户自己的配置不走这里
  app.get('/api/admin/platform-config', { preHandler: requireAdmin }, async (_req, reply) => {
    try {
      return ok(getPlatformConfigSchema())
    } catch (error) { return sendError(reply, error) }
  })

  app.patch('/api/admin/platform-config', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const values = body.values
      if (!values || typeof values !== 'object' || Array.isArray(values)) {
        throw new ApiError(400, '配置格式不正确')
      }
      // App ID 严格校验：多粘一个字符（cli_xxx1）格式上合法，但飞书只回「10003 invalid param」，
      // 用户看到的是「未填接收人，且自动获取群失败」，根本联想不到是 ID 多了一位
      const incomingAppId = (values as Record<string, any>).upstreamFeishuAppId
      if (typeof incomingAppId === 'string' && incomingAppId.trim() && !/^cli_[A-Za-z0-9]{16}$/.test(incomingAppId.trim())) {
        throw new ApiError(400, `App ID 格式不对：应为 cli_ + 16 位字母数字（共 20 个字符），当前 ${incomingAppId.trim().length} 个字符。请到开放平台「凭证与基础信息」重新复制`)
      }
      const prevAppId = runtime.upstreamFeishuAppId.trim()
      const effect = applyPlatformConfig(values as Record<string, unknown>)
      const changed = Object.keys(values as Record<string, unknown>).filter((key) => key !== 'MASTER_KEY_BASE64')
      // 检查间隔改完立即重新排程，不用等当前这一轮检查跑完
      if (Object.prototype.hasOwnProperty.call(values, 'upstreamCheckMinutes')
        || Object.prototype.hasOwnProperty.call(values, 'upstreamEnabled')) {
        rescheduleUpstreamMonitor()
      }
      // 应用凭证变化后立刻重建长连接：「自动获取 open_id」依赖它接收 im.message.receive_v1
      if (Object.prototype.hasOwnProperty.call(values, 'upstreamFeishuAppId')
        || Object.prototype.hasOwnProperty.call(values, 'upstreamFeishuAppSecret')) {
        // 换机器人时清掉旧应用捕获的成员：open_id 是应用内标识，旧值对新机器人无效
        const nextAppId = runtime.upstreamFeishuAppId.trim()
        if (prevAppId && nextAppId && prevAppId !== nextAppId) clearBotContacts(prevAppId)
        // 长连接重建失败不能把「配置已保存」变成 500：页面还要靠这次响应刷新状态
        try { syncAdminBot(true) } catch (error) { console.warn('[admin-bot] 重建长连接失败', error) }
      }
      audit((req as any).userId as string, 'admin.platform-config.updated', { keys: changed })
      return ok(effect, '平台配置已保存')
    } catch (error) { return sendError(reply, error) }
  })

  // 开源项目上游监控：基线 + 更新事件（GET 只读，不触发外部请求）
  app.get('/api/admin/upstream', { preHandler: requireAdmin }, async (_req, reply) => {
    try {
      return ok(getUpstreamSnapshot())
    } catch (error) { return sendError(reply, error) }
  })

  // 立即检查全部项目：走 GitHub API，单个项目失败不影响其他项目
  app.post('/api/admin/upstream/check', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      const snapshot = await checkAllUpstreams()
      audit((req as any).userId as string, 'admin.upstream.checked', {
        updates: snapshot.summary.updates,
        errors: snapshot.summary.errors,
      })
      return ok(snapshot, '检查完成')
    } catch (error) { return sendError(reply, error) }
  })

  // 标记已同步：把基线推进到当前上游版本
  app.post('/api/admin/upstream/:id/acknowledge', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      const id = String((req.params as { id: string }).id || '')
      if (!id) throw new ApiError(400, '项目 ID 不能为空')
      const snapshot = acknowledgeUpstream(id)
      audit((req as any).userId as string, 'admin.upstream.acknowledged', { project: id })
      return ok(snapshot, '已标记为同步')
    } catch (error) { return sendError(reply, error) }
  })

  // 飞书推送测试：按当前配置模式（应用机器人 / 群 Webhook）发一张测试卡
  app.post('/api/admin/upstream/test-push', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      await testUpstreamPush()
      audit((req as any).userId as string, 'admin.upstream.test-push', {})
      return ok({ ok: true }, '测试卡片已发送，请查看飞书')
    } catch (error) { return sendError(reply, error) }
  })

  // 自动发现接收方：用 App ID/Secret 列出应用机器人所在的群，供页面下拉选择
  app.get('/api/admin/upstream/feishu/chats', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      const chats = await listBotChats()
      return ok({ chats })
    } catch (error) { return sendError(reply, error) }
  })

  // 连接自检：凭证 / 租户令牌 / 群列表三步分别报告，用来区分 21001 的真实原因
  app.get('/api/admin/upstream/feishu/diagnose', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      return ok(await diagnoseFeishu())
    } catch (error) { return sendError(reply, error) }
  })

  // 自动获取 open_id：返回长连接已捕获的成员（用户给机器人发过消息即会出现在这里）+ 连接状态
  app.get('/api/admin/upstream/feishu/contacts', { preHandler: requireAdmin }, async (_req, reply) => {
    try {
      return ok(getAdminBotSnapshot())
    } catch (error) { return sendError(reply, error) }
  })

  // 手动解析接收方：ou_ / oc_ 直接返回，纯数字按手机号换成 open_id（需 contact:user.id:readonly）
  app.post('/api/admin/upstream/feishu/resolve', { preHandler: requireAdmin }, async (req, reply) => {
    try {
      const value = String((req.body as { value?: string } | undefined)?.value || '')
      if (!value.trim()) throw new ApiError(400, '请填写 open_id、群 chat_id 或手机号')
      const resolved = await resolveAdminReceive(value)
      audit((req as any).userId as string, 'admin.upstream.resolve', { type: resolved.type })
      return ok(resolved)
    } catch (error) { return sendError(reply, error) }
  })

  // 重建长连接：页面刚保存凭证、或用户确认已完成事件订阅后手动触发
  app.post('/api/admin/upstream/feishu/ws/sync', { preHandler: requireAdmin }, async (_req, reply) => {
    try {
      syncAdminBot(true)
      return ok(getAdminBotSnapshot())
    } catch (error) { return sendError(reply, error) }
  })

  // 长连接诊断：直接问飞书「能不能给这个应用下发接入点」，区分平台拒绝 / 本机出网被拦
  app.get('/api/admin/upstream/feishu/ws/diagnose', { preHandler: requireAdmin }, async (_req, reply) => {
    try {
      return ok(await diagnoseAdminBot())
    } catch (error) { return sendError(reply, error) }
  })
}
