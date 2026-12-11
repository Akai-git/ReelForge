import type { FastifyInstance } from 'fastify'
import { ok, sendError } from '../response.js'
import { requireAdminSettings } from '../middleware.js'
import { getEntity, insertEntity, listEntities, updateEntity, deleteEntity } from '../modules/data/index.js'
import { getSetting, setSetting } from '../db.js'
import { encrypt, decrypt } from '../crypto.js'
import { ApiError } from '../response.js'
import {
  searchTrends,
  saveViralItems,
  splitTrendKeywords,
  trendsLoginInfo,
  trendsLoginStart,
  trendsLoginVerify,
  trendsLoginStatus,
  trendsLoginLogout,
  trendsQrcodePng,
  webLoginInfo,
  webLoginStart,
  webLoginImport,
  webLoginStatus,
  webLoginVerify,
  webLoginLogout,
  webQrcodePng,
  unifiedLoginInfo,
  unifiedLogout,
  syncPublish,
} from '../services/automation.js'
import { logFeishuEvent, listFeishuLogs } from '../services/feishu-log.js'
import { crawlAvailability, loginInfo } from '../modules/analysis/index.js'
import type { FeishuCredScope } from '../services/automation/feishu-pipeline.js'

/**
 * 配置弹窗里的辅助操作要按「正在编辑的那台机器人」取凭证，不能用全局那份：
 * 非生效机器人不会同步到全局，只读全局就会报「飞书配置不完整」。
 * 新增机器人没有 id 时，POST 请求可带表单里的临时凭证（只用于本次请求，不落库）。
 * 密钥只从 body 读，不放 URL，避免浏览器历史/日志泄漏。
 */
function credScope(req: any): FeishuCredScope {
  const query = (req?.query || {}) as Record<string, any>
  const body = (req?.body || {}) as Record<string, any>
  return {
    botId: String(body.botId || query.botId || ''),
    appId: String(body.appId || query.appId || ''),
    appSecret: String(body.appSecret || ''),
  }
}

/**
 * 回显密钥用：解密后只给前 4 位 + ****。
 * 目的是让用户「看得出已经存过、是哪个密钥」，而不是满屏圆点分不清有没有填。
 * 解密失败（换过加密密钥、老数据）时退回圆点，不要把异常抛给页面。
 */
export function maskedSecret(enc: unknown): string {
  const cipher = String(enc || '')
  if (!cipher) return ''
  try {
    const plain = decrypt(cipher)
    if (!plain) return '••••••••'
    return plain.length <= 6 ? `${plain.slice(0, 1)}****` : `${plain.slice(0, 4)}****`
  } catch {
    return '••••••••'
  }
}

/** 前端回显的占位符：abcd**** 或 ••••••••，都不能当作新密钥写库 */
export function isSecretMask(value: string): boolean {
  return value.includes('****') || value.includes('••')
}

/** 增长/分发/飞书相关实体：发布、A/B、爆款、队列任务、飞书（批量与定时计划已下线） */
export async function growthRoutes(app: FastifyInstance): Promise<void> {
  const crud = (
    table: 'publish_accounts' | 'publish_records' | 'ab_tests' | 'trend_items' | 'feishu_runs',
    prefix: string,
  ) => {
    app.get(`/api/${prefix}`, async (req, reply) => {
      try {
        const q = req.query as Record<string, string>
        const filters: string[] = []
        const params: any[] = []
        const filterMap: Record<string, string> = {
          publish_accounts: 'platform',
          publish_records: 'status', ab_tests: 'status', trend_items: 'platform', feishu_runs: 'status',
        }
        const col = filterMap[table]
        if (col && q[col] !== undefined) {
          filters.push(`${col} = ?`)
          params.push(col === 'enabled' ? (q[col] === 'true' ? 1 : 0) : q[col])
        }
        return ok(listEntities(table, {
          where: filters.length ? filters.join(' AND ') : undefined,
          params,
          page: Number(q.page) || 1,
          pageSize: Number(q.pageSize) || 50,
        }))
      } catch (error) { return sendError(reply, error) }
    })

    app.post(`/api/${prefix}`, async (req, reply) => {
      try {
        return ok(insertEntity(table, (req.body || {}) as Record<string, any>))
      } catch (error) { return sendError(reply, error) }
    })

    app.get(`/api/${prefix}/:id`, async (req, reply) => {
      try {
        return ok(getEntity(table, (req.params as { id: string }).id))
      } catch (error) { return sendError(reply, error) }
    })

    app.patch(`/api/${prefix}/:id`, async (req, reply) => {
      try {
        return ok(updateEntity(table, (req.params as { id: string }).id, (req.body || {}) as Record<string, any>))
      } catch (error) { return sendError(reply, error) }
    })

    app.delete(`/api/${prefix}/:id`, async (req, reply) => {
      try {
        const id = (req.params as { id: string }).id
        deleteEntity(table, id)
        // 飞书 run 的日志是按 run_id 单独存的：删记录时一起清，免得历史记录里留孤儿日志
        if (table === 'feishu_runs') {
          const { deleteFeishuLogs } = await import('../services/feishu-log.js')
          deleteFeishuLogs(id)
        }
        return ok(null)
      } catch (error) { return sendError(reply, error) }
    })
  }

  crud('publish_accounts', 'publish-accounts')
  crud('publish_records', 'publish-records')
  crud('ab_tests', 'ab-tests')
  crud('trend_items', 'trends')

  // 爆款多选删除：列表页勾选一批后一次删掉，逐条删会把 200 条变成 200 个请求
  app.post('/api/trends/batch-delete', async (req, reply) => {
    try {
      const body = (req.body || {}) as { ids?: unknown }
      const ids = Array.isArray(body.ids) ? body.ids.map((x) => String(x)).filter(Boolean) : []
      if (!ids.length) throw new ApiError(400, '没有选择要删除的爆款')
      let deleted = 0
      for (const id of ids) {
        try {
          deleteEntity('trend_items', id)
          deleted += 1
        } catch {
          // 已经被删掉的 id 不算失败，最终按实际删除数回报
        }
      }
      return ok({ deleted, requested: ids.length })
    } catch (error) { return sendError(reply, error) }
  })

  // 关键词搜爆款视频：进程内直接调用 OpenMediaCrawl
  // 排序 / 时间窗 / 类型（video）下推给平台；本地再做一次过滤与兜底，结果默认写进爆款库
  app.get('/api/growth/trends/search', async (req, reply) => {
    try {
      const q = req.query as Record<string, string>
      const rawKeyword = String(q.keyword || '').trim()
      if (!rawKeyword) throw new ApiError(400, '请提供搜索关键词')
      // 一个搜索框支持多个关键词（逗号/顿号/空格分隔，最多 3 个）：
      // 同一个词反复搜只能拿到同样一批热门视频，多词才能让爆款库真正积累起来
      const keywords = [...new Set(splitTrendKeywords(rawKeyword))].slice(0, 3)
      if (!keywords.length) throw new ApiError(400, '请提供搜索关键词')

      const platforms = String(q.platforms || '')
        .split(',')
        .map((p) => p.trim())
        .filter(Boolean)
      const baseParams = {
        platform: q.platform && q.platform !== 'all' ? q.platform : undefined,
        platforms: platforms.length ? platforms : undefined,
        sort: (q.sort as any) || 'popular',
        time: (q.time as any) || undefined,
        type: (q.type as any) || 'video',
        limit: q.limit ? Number(q.limit) : undefined,
      }
      // 多词之间互不依赖：并发搜，单个词失败不影响其他词
      const keywordErrors: string[] = []
      const batches = await Promise.all(keywords.map(async (keyword) => {
        try {
          return await searchTrends({ keyword, ...baseParams })
        } catch (error) {
          keywordErrors.push(`${keyword}：${error instanceof Error ? error.message : '搜索失败'}`)
          return []
        }
      }))

      // 不同关键词会搜到同一条视频：按主键去重，再统一按爆款指数排
      const merged = new Map<string, any>()
      for (const batch of batches) {
        for (const item of batch) if (!merged.has(String(item.id))) merged.set(String(item.id), item)
      }
      const items = [...merged.values()].sort((a, b) => (Number(b.viral) || 0) - (Number(a.viral) || 0))
      if (!items.length) {
        throw new ApiError(502, `没搜到结果${keywordErrors.length ? ` —— ${keywordErrors.slice(0, 3).join('；')}` : ''}`)
      }

      // 平台 / 排序 / 时间窗 / 类型 全部下推给采集内核，本地不再二次过滤
      // 默认入库：爆款库能复用、机器人流水线也能拿这些视频当线索；save=0 时只看不存
      const saved = q.save === '0' ? 0 : saveViralItems(items as any[])
      return ok({
        items,
        stats: { count: items.length, saved, keywords, keywordErrors },
      })
    } catch (error) { return sendError(reply, error) }
  })

  // 采集内核就绪（管理端监控用）：内核是否已构建 + 各平台登录态
  // loginInfo 内部会吞掉内核缺失的错误，所以先单独探一次构建产物，再查登录态
  app.get('/api/crawl/health', async (req, _reply) => {
    try {
      await requireAdminSettings(req as any, '仅管理员可查看采集内核状态')
      const avail = crawlAvailability()
      if (!avail.available) return ok({ ...avail, platforms: [], home: '' })
      const info = await loginInfo()
      return ok({
        ...avail,
        platforms: Array.isArray(info?.platforms) ? info.platforms : [],
        home: String(info?.home || ''),
      })
    } catch (error) {
      // 登录态查不到不算致命：内核可能刚构建好，只是凭证目录读不了
      const avail = crawlAvailability()
      return ok({ ...avail, platforms: [], home: '' })
    }
  })

  // 采集账号登录（OpenMediaCrawl 内嵌适配器）：首次使用搜索功能前需登录平台
  app.get('/api/growth/trends/login/info', async (_req, reply) => {
    try {
      return ok(await trendsLoginInfo())
    } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/growth/trends/login/start', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const platform = String(body.platform || '')
      if (!platform) throw new ApiError(400, '请选择平台')
      return ok(await trendsLoginStart({
        platform,
        method: String(body.method || ''),
        phone: body.phone,
        cookie: body.cookie,
      }))
    } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/growth/trends/login/verify', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const platform = String(body.platform || '')
      const code = String(body.code || '')
      if (!platform) throw new ApiError(400, '请选择平台')
      if (!code.trim()) throw new ApiError(400, '请输入短信验证码')
      return ok(await trendsLoginVerify({ platform, code }))
    } catch (error) { return sendError(reply, error) }
  })

  app.get('/api/growth/trends/login/status', async (req, reply) => {
    try {
      const platform = String((req.query as Record<string, string>).platform || '')
      if (!platform) throw new ApiError(400, '请选择平台')
      return ok(await trendsLoginStatus(platform))
    } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/growth/trends/login/logout', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const platform = String(body.platform || '')
      if (!platform) throw new ApiError(400, '请选择平台')
      return ok(await trendsLoginLogout(platform))
    } catch (error) { return sendError(reply, error) }
  })

  app.get('/api/growth/trends/login/qrcode.png', async (req, reply) => {
    try {
      const platform = String((req.query as Record<string, string>).platform || '')
      if (!platform) throw new ApiError(400, '请选择平台')
      const png = await trendsQrcodePng(platform)
      reply.header('Content-Type', 'image/png').header('Cache-Control', 'no-store')
      return reply.send(png)
    } catch (error) { return sendError(reply, error) }
  })

  // 网页版发布（social-auto-upload 源码集成，扫码即可）：
  // 登录态可复用采集账号 Cookie，一次扫码同时服务「搜索爆款」与「网页版发布」。
  // TikTok / 视频号已于 2026-12 下线，不在白名单内，见 WEB_PUBLISH_PLATFORMS。
  const webPlatforms = ['douyin', 'xiaohongshu', 'kuaishou']
  const requireWebPlatform = (platform: string): string => {
    const p = String(platform || '')
    if (!webPlatforms.includes(p)) throw new ApiError(400, `网页版发布暂不支持平台「${p}」，目前支持：${webPlatforms.join(' / ')}`)
    return p
  }

  app.get('/api/growth/publish/login/info', async (_req, reply) => {
    try {
      return ok(await webLoginInfo())
    } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/growth/publish/login/start', async (req, reply) => {
    try {
      const platform = requireWebPlatform(String(((req.body as Record<string, any>) || {}).platform || ''))
      return ok(await webLoginStart(platform))
    } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/growth/publish/login/import', async (req, reply) => {
    try {
      const platform = requireWebPlatform(String(((req.body as Record<string, any>) || {}).platform || ''))
      return ok(await webLoginImport(platform))
    } catch (error) { return sendError(reply, error) }
  })

  app.get('/api/growth/publish/login/status', async (req, reply) => {
    try {
      const platform = requireWebPlatform(String((req.query as Record<string, string>).platform || ''))
      return ok(await webLoginStatus(platform))
    } catch (error) { return sendError(reply, error) }
  })

  // 检查发布登录态是否过期：只读本地 cookie 的 expires，不拉起浏览器（秒回）
  app.post('/api/growth/publish/login/verify', async (req, reply) => {
    try {
      const platform = requireWebPlatform(String(((req.body as Record<string, any>) || {}).platform || ''))
      return ok(await webLoginVerify(platform))
    } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/growth/publish/login/logout', async (req, reply) => {
    try {
      const platform = requireWebPlatform(String(((req.body as Record<string, any>) || {}).platform || ''))
      return ok(await webLoginLogout(platform))
    } catch (error) { return sendError(reply, error) }
  })

  app.get('/api/growth/publish/login/qrcode.png', async (req, reply) => {
    try {
      const platform = requireWebPlatform(String((req.query as Record<string, string>).platform || ''))
      const png = await webQrcodePng(platform)
      reply.header('Content-Type', 'image/png').header('Cache-Control', 'no-store')
      return reply.send(png)
    } catch (error) { return sendError(reply, error) }
  })

  /**
   * 统一登录（设置页账号卡片墙的唯一状态源）：一个平台一条状态。
   * 采集侧在线校验是权威口径；发布侧 cookie 快照缺失时由服务端自动补齐，
   * 前端不需要再区分「采集登录 / 发布登录」。
   */
  app.get('/api/growth/login/info', async (_req, reply) => {
    try {
      return ok(await unifiedLoginInfo())
    } catch (error) { return sendError(reply, error) }
  })

  // 手动补同步发布侧 cookie（后端在状态读取时已自动做一次，这里给「立即重试」用）
  app.post('/api/growth/login/sync', async (req, reply) => {
    try {
      const platform = String(((req.body as Record<string, any>) || {}).platform || '')
      if (!platform) throw new ApiError(400, '请选择平台')
      const res = await syncPublish(platform, { force: true })
      if (!res.ok) throw new ApiError(400, res.error || '同步发布登录态失败')
      return ok(res)
    } catch (error) { return sendError(reply, error) }
  })

  // 退出登录：采集与发布一起清，避免卡片上出现「采集已退、发布还在」的矛盾状态
  app.post('/api/growth/login/logout', async (req, reply) => {
    try {
      const platform = String(((req.body as Record<string, any>) || {}).platform || '')
      if (!platform) throw new ApiError(400, '请选择平台')
      return ok(await unifiedLogout(platform))
    } catch (error) { return sendError(reply, error) }
  })

  crud('feishu_runs', 'feishu/runs')

  // 飞书配置：appSecret 加密保存到 appSecretEnc，密文绝不下发。
  // 回显只给「前 4 位 + ****」——既能看出已经存过、是哪个密钥，又不泄漏完整值。
  app.get('/api/feishu/config', async (_req, reply) => {
    try {
      const current = getSetting('feishu', {}) as Record<string, any>
      const safe: Record<string, any> = { ...current }
      delete safe.appSecretEnc
      delete safe.appSecret
      return ok({
        ...safe,
        appSecret: maskedSecret(current.appSecretEnc),
        _encrypted: true,
      })
    } catch (error) { return sendError(reply, error) }
  })

  app.patch('/api/feishu/config', async (req, reply) => {
    try {
      // 与其它配置类端点口径一致：普通用户不得改飞书配置。
      await requireAdminSettings(req as any, '仅管理员可修改飞书配置')
      const body = (req.body || {}) as Record<string, any>
      const current = getSetting('feishu', {}) as Record<string, any>
      // App ID 严格校验：多粘一个字符只会换来飞书的「10003 invalid param」，这里先挡
      const incomingAppId = String(body.appId ?? '').trim()
      if (incomingAppId && !/^cli_[A-Za-z0-9]{16}$/.test(incomingAppId)) {
        throw new ApiError(400, `App ID 格式不对：应为 cli_ + 16 位字母数字（共 20 个字符），当前 ${incomingAppId.length} 个字符`)
      }
      const merged = { ...current, ...body }
      // 掩码（abcd**** / ••••••••）是回显占位符，绝不能当成新密钥写回去
      const incoming = String(body.appSecret || '')
      if (incoming && !isSecretMask(incoming)) {
        merged.appSecretEnc = encrypt(incoming)
      }
      delete merged.appSecret
      // 重新保存配置 = 明确要用这台机器人：清掉「已停止」标记，长连接随之恢复
      delete merged.wsPaused
      setSetting('feishu', merged)
      // 机器人管理页读的是另一份清单：这里保存完同步过去，两个页面才不会各说各的
      try {
        const { syncActiveBotFromConfig } = await import('../services/feishu-bots.js')
        syncActiveBotFromConfig(merged)
      } catch (error) {
        console.warn('[feishu] 同步机器人记录失败：', error instanceof Error ? error.message : error)
      }
      // 与管理端保存后 syncAdminBot(true) 同一口径：保存即建连，不用等 60s 定时任务。
      // 重建失败不能让保存报 500（配置本身已经存好了），只记 warn，页面点「自动获取」还会再试。
      try {
        const { syncFeishuWs } = await import('../services/feishu-ws.js')
        syncFeishuWs(true)
      } catch (error) {
        console.warn('[feishu] 保存后重建长连接失败：', error instanceof Error ? error.message : error)
      }
      const safe: Record<string, any> = { ...merged }
      delete safe.appSecretEnc
      return ok({ ...safe, appSecret: maskedSecret(merged.appSecretEnc) })
    } catch (error) { return sendError(reply, error) }
  })

  /* ============ 多机器人管理 ============
   * 一个商品品类一套自动化：每个机器人独立凭证、接收人、台账、流程开关。
   * 「启用」= 把该机器人配置写回 settings('feishu')，现有链路零改动。 */
  app.get('/api/feishu/bots', async (_req, reply) => {
    try {
      const { listBots, botPublic, BOT_CATEGORIES, seedBotFromConfig } = await import('../services/feishu-bots.js')
      const current = getSetting('feishu', {}) as Record<string, any>
      // 老租户只有单例配置：首次进页面自动迁成「默认机器人」，不让列表空着
      seedBotFromConfig(current)
      const items = listBots()
      const activeAppId = String(current.appId || '')
      // 有生效凭证、但没有任何机器人记录 = 残留接入：列表空着、飞书里机器人照样应答。
      // 把 appId 带出去，页面显示一条提示和一个「停用」按钮（不自动清，避免误伤只配了平台凭据的场景）
      const orphanAppId = activeAppId && !items.some((b) => String(b.appId || '') === activeAppId)
        ? activeAppId
        : ''
      return ok({
        items: items.map(botPublic),
        categories: BOT_CATEGORIES,
        activeAppId,
        orphanAppId,
        /** 用户点过「停止机器人」：连接被持久关闭，保存配置或设为生效才会恢复 */
        wsPaused: current.wsPaused === true,
      })
    } catch (error) { return sendError(reply, error) }
  })

  app.get('/api/feishu/bots/:id', async (req, reply) => {
    try {
      const { getBot, botPublic, BOT_CATEGORIES } = await import('../services/feishu-bots.js')
      const current = getSetting('feishu', {}) as Record<string, any>
      const bot = botPublic(getBot(String((req.params as any)?.id || '')))
      return ok({
        bot,
        categories: BOT_CATEGORIES,
        activeAppId: String(current.appId || ''),
        wsPaused: current.wsPaused === true,
      })
    } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/feishu/bots', async (req, reply) => {
    try {
      await requireAdminSettings(req as any, '仅管理员可新增飞书机器人')
      const { createBot, botPublic } = await import('../services/feishu-bots.js')
      return ok(botPublic(createBot((req.body || {}) as Record<string, any>)))
    } catch (error) { return sendError(reply, error) }
  })

  app.patch('/api/feishu/bots/:id', async (req, reply) => {
    try {
      await requireAdminSettings(req as any, '仅管理员可修改飞书机器人')
      const { updateBot, botPublic, getBot } = await import('../services/feishu-bots.js')
      const id = String((req.params as any)?.id || '')
      const saved = botPublic(updateBot(id, (req.body || {}) as Record<string, any>))
      // 改的是「当前生效」且已点过最终保存的机器人：配置才同步过去。
      // 草稿（辅助操作留下的半成品）即使带着 appId 也不能写进全局配置，
      // 否则凭证一填进去长连接就重建、流程跟着启动。
      const current = getSetting('feishu', {}) as Record<string, any>
      if (saved.setupComplete && (saved.enabled || String(current.appId || '') === String(saved.appId || '-'))) {
        const { botToFeishuConfig } = await import('../services/feishu-bots.js')
        const nextCfg: Record<string, any> = botToFeishuConfig(getBot(id), current)
        // 列表上把开关打开 = 明确要让这个机器人工作：顺带解除「已停止」，否则开关是开的、连接还是断的
        const revive = (req.body as any)?.enabled === true && current.wsPaused === true
        if ((req.body as any)?.enabled === true) delete nextCfg.wsPaused
        setSetting('feishu', nextCfg)
        if (revive) {
          try {
            const { syncFeishuWs } = await import('../services/feishu-ws.js')
            syncFeishuWs(true)
          } catch (error) {
            console.warn('[feishu] 开启机器人后重建长连接失败：', error instanceof Error ? error.message : error)
          }
        }
      }
      return ok(saved)
    } catch (error) { return sendError(reply, error) }
  })

  /**
   * 清掉「当前生效配置」里的机器人身份（凭证 / 接收人 / 默认会话）。
   * 机器人记录只是一份配置，真正在跑的是 settings('feishu')；不清这份，
   * 页面列表空了、飞书里的机器人却照样应答 —— 长连接还挂在旧 appId 上。
   * 平台级参数（时长、画幅、审批窗口、发布平台…）保留，删的是「接入身份」。
   */
  function clearActiveBotIdentity(): { appId: string; changed: boolean } {
    const current = getSetting('feishu', {}) as Record<string, any>
    const appId = String(current.appId || '')
    if (!appId) return { appId: '', changed: false }
    const next: Record<string, any> = { ...current }
    for (const key of ['appId', 'appSecretEnc', 'openId', 'chatId', 'chatType']) delete next[key]
    setSetting('feishu', next)
    return { appId, changed: true }
  }

  app.delete('/api/feishu/bots/:id', async (req, reply) => {
    try {
      await requireAdminSettings(req as any, '仅管理员可删除飞书机器人')
      const { deleteBot, listBots, botPublic } = await import('../services/feishu-bots.js')
      const removed = deleteBot(String((req.params as any)?.id || ''))
      const current = getSetting('feishu', {}) as Record<string, any>
      // 删的是当前生效的那个：顺手把全局配置里的接入身份也停掉，否则长连接继续收事件、
      // 机器人继续在飞书里应答（列表却显示「还没有机器人」）
      let stopped = false
      if (removed.appId && String(removed.appId) === String(current.appId || '')) {
        clearActiveBotIdentity()
        try {
          const { syncFeishuWs } = await import('../services/feishu-ws.js')
          syncFeishuWs(true) // 配置里已无凭证 → unsubscribeBot，连接真正断开
        } catch (error) {
          console.warn('[feishu] 删除机器人后关闭长连接失败：', error instanceof Error ? error.message : error)
        }
        stopped = true
      }
      // 管理端也配了同一个应用时，客户端这边清完它仍会在同一条连接上应答 —— 得在提示里说清楚
      let adminSameApp = false
      if (stopped) {
        try {
          const { adminBotStatus } = await import('../services/admin-bot-ws.js')
          adminSameApp = !!adminBotStatus.appId && adminBotStatus.appId === removed.appId
        } catch { /* 管理端模块不可用就当没配 */ }
      }
      return ok({
        items: listBots().map(botPublic),
        stopped,
        stoppedAppId: stopped ? removed.appId : '',
        adminSameApp,
      })
    } catch (error) { return sendError(reply, error) }
  })

  /**
   * 清理「有凭证、但没有机器人记录」的残留接入（历史上只删记录没清配置留下的）。
   * 表现就是：列表显示「还没有机器人」，飞书里发消息机器人却还在回。
   * 只清身份、不动机器人记录与平台级参数；仍被某个机器人使用的 appId 会被拒绝。
   */
  app.post('/api/feishu/bots/cleanup-orphan', async (req, reply) => {
    try {
      await requireAdminSettings(req as any, '仅管理员可清理飞书接入')
      const { listBots } = await import('../services/feishu-bots.js')
      const current = getSetting('feishu', {}) as Record<string, any>
      const appId = String(current.appId || '')
      if (!appId) return ok({ cleared: false, appId: '' })
      if (listBots().some((b) => String(b.appId || '') === appId)) {
        throw new ApiError(400, '这份凭证仍被某个机器人使用，请先删除那个机器人')
      }
      clearActiveBotIdentity()
      try {
        const { syncFeishuWs } = await import('../services/feishu-ws.js')
        syncFeishuWs(true)
      } catch (error) {
        console.warn('[feishu] 清理残留接入后关闭长连接失败：', error instanceof Error ? error.message : error)
      }
      // 管理端配了同一个应用时，它还在同一条连接上应答，得让用户知道去哪儿关
      let adminSameApp = false
      try {
        const { adminBotStatus } = await import('../services/admin-bot-ws.js')
        adminSameApp = !!adminBotStatus.appId && adminBotStatus.appId === appId
      } catch { /* 不可用就当没配 */ }
      return ok({ cleared: true, appId, adminSameApp })
    } catch (error) { return sendError(reply, error) }
  })

  /** 复制机器人：整份配置照抄，名字加「副本」，强制未启用；复制后自己改要变的几项即可 */
  app.post('/api/feishu/bots/:id/copy', async (req, reply) => {
    try {
      await requireAdminSettings(req as any, '仅管理员可复制飞书机器人')
      const { copyBot, botPublic, listBots } = await import('../services/feishu-bots.js')
      const copy = copyBot(String((req.params as any)?.id || ''))
      const current = getSetting('feishu', {}) as Record<string, any>
      return ok({ bot: botPublic(copy), items: listBots().map(botPublic), activeAppId: String(current.appId || '') })
    } catch (error) { return sendError(reply, error) }
  })

  /** 启用：写回 settings('feishu') 并重建长连接，同时把其它机器人标成未启用 */
  app.post('/api/feishu/bots/:id/activate', async (req, reply) => {
    try {
      await requireAdminSettings(req as any, '仅管理员可切换飞书机器人')
      const { listBots, getBot, botToFeishuConfig, botPublic } = await import('../services/feishu-bots.js')
      const id = String((req.params as any)?.id || '')
      const bot = getBot(id)
      if (!bot.appId || !bot.appSecretEnc) throw new ApiError(400, '这个机器人还没填 App ID / App Secret')
      if (!bot.setupComplete) throw new ApiError(400, '机器人配置还没保存完成：先在编辑弹窗点「创建并继续配置 / 保存」，再设为生效')
      const current = getSetting('feishu', {}) as Record<string, any>
      setSetting('feishu', { ...botToFeishuConfig(bot, current), wsPaused: false })
      // 不再把其它机器人的 enabled 置 false：enabled 是「是否启用飞书连接 / 接收消息」的开关，
      // 与「谁是当前生效配置」是两件事（后者由 activeAppId 判断）。
      try {
        const { syncFeishuWs } = await import('../services/feishu-ws.js')
        syncFeishuWs(true)
      } catch (error) {
        console.warn('[feishu] 切换机器人后重建长连接失败：', error instanceof Error ? error.message : error)
      }
      return ok({ items: listBots().map(botPublic), activeAppId: bot.appId })
    } catch (error) { return sendError(reply, error) }
  })

  /**
   * 手动运行一个机器人：从商品库挑未生成商品 → 创作流程生成。
   * 只有「当前生效」的机器人能跑：流水线读的是 settings('feishu') 那份配置，
   * 别的机器人的凭证/台账根本不在里面，硬跑只会写错表。
   */
  app.post('/api/feishu/bots/:id/run', async (req, reply) => {
    try {
      await requireAdminSettings(req as any, '仅管理员可手动运行机器人')
      const { getBot, botToFeishuConfig } = await import('../services/feishu-bots.js')
      const bot = getBot(String((req.params as any)?.id || ''))
      if (!bot.setupComplete) throw new ApiError(400, '机器人配置还没保存完成：先点「创建并继续配置 / 保存」，再运行')
      const current = getSetting('feishu', {}) as Record<string, any>
      if (!bot.appId || String(current.appId || '') !== bot.appId) {
        throw new ApiError(400, '这个机器人还没生效：先在列表里点「设为生效」，再手动运行')
      }
      setSetting('feishu', botToFeishuConfig(bot, current))
      // 商品只来自平台商品库，手动运行统一走商品库链路（LLM 写脚本 → 生成 → 回写商品库）。
      const { runProductPool } = await import('../services/automation/feishu-product-pool.js')
      return ok(await runProductPool({ startAt: new Date(), pool: bot.productPool, botId: bot.id }))
    } catch (error) { return sendError(reply, error) }
  })

  /**
   * 页面上的「测试连通性」：只跑检查，不动数据。
   * scope=hotspot 只测采集平台，scope=publish 只测发布平台，不传则两项都测。
   */
  app.post('/api/feishu/bots/:id/connectivity', async (req, reply) => {
    try {
      const { getBot } = await import('../services/feishu-bots.js')
      const { runPreflight } = await import('../services/automation/feishu-preflight.js')
      const body = (req.body || {}) as Record<string, any>
      const scope = String(body.scope || '')
      const bot = getBot(String((req.params as any)?.id || ''))
      const hotspotPlatforms = Array.isArray(body.hotspotPlatforms)
        ? body.hotspotPlatforms.map(String)
        : (scope === 'publish' ? [] : bot.hotspot.platforms)
      const publishPlatforms = Array.isArray(body.publishPlatforms)
        ? body.publishPlatforms.map(String)
        : (scope === 'hotspot' ? [] : bot.platforms)
      // 空列表不能算「通过」：跑出来 items 为空，前端会显示成「全部可发布」，
      // 那是在夸一个根本没配的东西。这里回一条明确的未选择提示。
      const wanted = (scope === 'hotspot' ? hotspotPlatforms : publishPlatforms).filter(Boolean)
      if (scope === 'hotspot' || scope === 'publish') {
        if (!wanted.length) {
          const label = scope === 'hotspot' ? '采集平台' : '发布平台'
          const item = {
            kind: scope,
            platform: '',
            label,
            ok: false,
            reason: `还没有选择${label}`,
            fix: scope === 'hotspot'
              ? '先在上方「采集平台」里勾至少一个'
              : '先在「默认发布到」里勾至少一个（若只在飞书卡片里让人选，这里就没得测）',
          }
          return ok({ ok: false, items: [item], problems: [item], checkedAt: new Date().toISOString() })
        }
      }
      const result = await runPreflight({ hotspotPlatforms, publishPlatforms })
      return ok(result)
    } catch (error) { return sendError(reply, error) }
  })

  /** 手动触发一次完整的流程前检查，并在不通过时发报警卡片（带继续/中断按钮） */
  app.post('/api/feishu/bots/:id/preflight', async (req, reply) => {
    try {
      const { getBot, botToFeishuConfig, updateBot } = await import('../services/feishu-bots.js')
      const { runPreflight, summarizeProblems } = await import('../services/automation/feishu-preflight.js')
      const bot = getBot(String((req.params as any)?.id || ''))
      const current = getSetting('feishu', {}) as Record<string, any>
      if (!bot.appId || String(current.appId || '') !== bot.appId) {
        throw new ApiError(400, '这个机器人还没生效：自检要用它自己的凭证，先在列表里点「设为生效」')
      }
      setSetting('feishu', botToFeishuConfig(bot, current))
      const result = await runPreflight({
        hotspotPlatforms: bot.hotspot.platforms,
        publishPlatforms: bot.platforms,
      })
      updateBot(bot.id, {
        lastCheckAt: new Date().toISOString(),
        lastCheckOk: result.ok,
        lastCheckMsg: result.ok ? '连通正常' : summarizeProblems(result.problems).join('；').slice(0, 200),
      })
      return ok(result)
    } catch (error) { return sendError(reply, error) }
  })

  /**
   * 接管已有表（按机器人落库）。
   * 之前只写全局配置 + 只同步「生效中」的机器人，非生效机器人选完表刷新还是旧值，
   * 页面就表现成「选了没生效」。这里接管完显式写回这台机器人的记录。
   */
  app.post('/api/feishu/bots/:id/adopt-bitable', async (req, reply) => {
    try {
      await requireAdminSettings(req as any, '仅管理员可接管多维表格')
      const { getBot, updateBot, botToFeishuConfig } = await import('../services/feishu-bots.js')
      const { adoptFeishuBitable } = await import('../services/automation/feishu-pipeline.js')
      const bot = getBot(String((req.params as any)?.id || ''))
      const current = getSetting('feishu', {}) as Record<string, any>
      // 只要求「这台机器人自己填了凭证」：接管要用的是它的凭证，不是必须先设为生效。
      // 未生效时不动全局 settings，只写这台机器人的记录（以前这里会把全局台账换掉）。
      if (!bot.appId || !bot.appSecretEnc) throw new ApiError(400, '这个机器人还没填 App ID / App Secret')
      const body = (req.body || {}) as Record<string, any>
      // 产品池是输入：接管成台账会让「写商品」把产品池覆盖成另一种结构，必须挡住
      const pool = (bot.productPool || {}) as Record<string, any>
      const poolApps = new Set([String(pool.appToken || ''), String(pool.tableId || '')].filter(Boolean))
      if (poolApps.has(String(body.appToken || '')) || poolApps.has(String(body.tableId || ''))) {
        throw new ApiError(400, '这是产品池表（流程的输入），不能当台账用：台账由程序按天新建')
      }
      const isActive = String(current.appId || '') === bot.appId
      if (isActive) setSetting('feishu', botToFeishuConfig(bot, current))
      const res = await adoptFeishuBitable(
        String(body.appToken || ''),
        String(body.tableId || ''),
        { botId: bot.id },
        { persist: isActive },
      )
      const saved = updateBot(bot.id, {
        bitableAppToken: String(res.appToken || ''),
        bitableTableId: String(res.tableId || ''),
        bitableUrl: String(res.url || ''),
        tableName: String(res.tableName || ''),
      })
      return ok({ ...res, bot: saved })
    } catch (error) { return sendError(reply, error) }
  })

  // 校验/补齐台账固定字段：表由程序管理，列不许缺，缺了写记录会直接失败
  /**
   * 给这台机器人先把台账文档建出来（「编辑配置」里点一下就建，创建机器人时也会自动调一次）。
   *
   * 以前台账只在「运行一次」时才建，所以配完配置页一直写着「未建表（到点会自动建）」，
   * 用户不知道商品到底会写进哪张表、也没法提前看字段。
   * 这里用<b>这台机器人自己的凭证</b>建表，且不写全局 settings —— 未生效的机器人也要能建，
   * 但绝不能把别人的台账换掉。
   */
  app.post('/api/feishu/bots/:id/ledger', async (req, reply) => {
    try {
      await requireAdminSettings(req as any, '仅管理员可创建台账文档')
      const { getBot, updateBot } = await import('../services/feishu-bots.js')
      const { feishuConfig, ensureDailyLedgerTable } = await import('../services/automation/feishu-pipeline.js')
      const bot = getBot(String((req.params as any)?.id || ''))
      if (!bot.appId) throw new ApiError(400, '先填 App ID / App Secret，再建台账文档')
      const body = (req.body || {}) as Record<string, any>
      // 表单里刚填、还没落库的凭证也要能用（新增态）
      const scope = feishuConfig({
        botId: bot.id,
        ...(body.appId && body.appSecret ? { appId: String(body.appId), appSecret: String(body.appSecret) } : {}),
      })
      // 名字必须和「运行时自动建」的那张一致（同一天一张），否则配置页建的和流程用的对不上
      const created = await ensureDailyLedgerTable({
        name: String(body.name || '').trim() || undefined,
        tableNamePrefix: bot.productPool?.tablePrefix,
        creds: { appId: scope.appId, appSecret: scope.appSecret },
        folderToken: String(scope.cfg.tableFolderToken || ''),
        persist: false,
      })
      const saved = updateBot(bot.id, {
        bitableAppToken: String(created.appToken || ''),
        bitableTableId: String(created.tableId || ''),
        bitableVideoTableId: String(created.videoTableId || ''),
        bitableUrl: String(created.url || ''),
        tableName: String(created.name || ''),
        tableCreatedAt: new Date().toISOString(),
      })
      return ok({
        name: String(created.name || ''),
        url: String(created.url || ''),
        appToken: String(created.appToken || ''),
        tableId: String(created.tableId || ''),
        bot: saved,
      })
    } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/feishu/bots/:id/ensure-fields', async (req, reply) => {
    try {
      await requireAdminSettings(req as any, '仅管理员可校验台账字段')
      const { getBot } = await import('../services/feishu-bots.js')
      const { ensureLedgerFields, FEISHU_LEDGER_FIELDS } = await import('../services/automation/feishu-pipeline.js')
      const bot = getBot(String((req.params as any)?.id || ''))
      const body = (req.body || {}) as Record<string, any>
      const appToken = String(body.appToken || bot.bitableAppToken || '')
      const tableId = String(body.tableId || bot.bitableTableId || '')
      if (!appToken || !tableId) throw new ApiError(400, '这台机器人还没有台账表：到「编辑配置 → 写入台账」点「生成台账文档」')
      // 用这台机器人自己的凭证：非生效机器人也要能校验它自己的表
      const added = await ensureLedgerFields(appToken, tableId, { botId: bot.id })
      return ok({ added, total: FEISHU_LEDGER_FIELDS.length })
    } catch (error) { return sendError(reply, error) }
  })

  // 自动发现接收群：用当前租户的 App ID/Secret 列出机器人所在的群
  app.get('/api/feishu/chats', async (req, reply) => {
    try {
      const { listFeishuChats } = await import('../services/automation/feishu-pipeline.js')
      return ok({ chats: await listFeishuChats(credScope(req)) })
    } catch (error) { return sendError(reply, error) }
  })

  /**
   * 长连接快照。除了 wsStatus 还回查「本应用最近捕获到的 open_id」：
   * 客户端填的若是管理端同一个机器人，消息事件可能由管理端那条连接收走（飞书对同一应用的
   * 多条长连接是负载均衡的），wsStatus 里就不会有 lastOpenId。open_id 已落在
   * feishu_bot_contacts（按 app_id 存），这里一并下发，页面「自动获取」才不会白点。
   */
  async function feishuWsPayload(): Promise<Record<string, any>> {
    const { wsStatus } = await import('../services/feishu-ws.js')
    const cfg = getSetting('feishu', {}) as Record<string, any>
    const appId = String(cfg.appId || '')
    let contacts: Array<{ openId: string; name: string; chatType: string; lastSeenAt: string }> = []
    if (appId) {
      try {
        const { listBotContacts } = await import('../services/admin-bot-ws.js')
        contacts = listBotContacts(10, appId).map((c) => ({
          openId: c.openId,
          name: c.name,
          chatType: c.chatType,
          lastSeenAt: c.lastSeenAt,
        }))
      } catch {
        // 老控制库没有这张表：没有候选而已，不影响主流程
      }
    }
    return {
      connected: wsStatus.connected,
      /** idle / connecting / connected / reconnecting / failed */
      state: wsStatus.state,
      /** 与管理端机器人共用同一条连接（App ID 相同） */
      shared: wsStatus.shared,
      appId: String(wsStatus.appId || '').slice(0, 6),
      lastError: wsStatus.lastError,
      lastEventAt: wsStatus.lastEventAt,
      // 用户给机器人发过消息 / 点过卡片按钮后，这里就有值，页面「自动获取」直接填入
      lastOpenId: wsStatus.lastContactOpenId,
      lastChatId: wsStatus.lastContactChatId,
      lastChatType: wsStatus.lastContactChatType,
      lastAction: wsStatus.lastAction,
      /** 最近捕获到的 open_id 候选（长连接抢不到事件时的兜底，页面可让用户挑） */
      contacts,
    }
  }

  // 飞书长连接状态：前端连接条展示真实连接情况
  app.get('/api/feishu/ws-status', async (_req, reply) => {
    try {
      return ok(await feishuWsPayload())
    } catch (error) { return sendError(reply, error) }
  })

  /**
   * 立即重建长连接并等待结果（最多 6 秒）。
   * 「自动获取 open_id」必须先走这里：页面打开时连接可能还没建/已断开，
   * 只读 ws-status 会一直拿到 connected=false，用户以为功能坏了。
   */
  app.post('/api/feishu/ws/sync', async (_req, reply) => {
    try {
      const { syncFeishuWs, wsStatus } = await import('../services/feishu-ws.js')
      const cfg = getSetting('feishu', {}) as Record<string, any>
      if (!String(cfg.appId || '') || !String(cfg.appSecretEnc || '')) {
        return ok({
          connected: false,
          state: 'idle',
          shared: false,
          lastError: '请先填写并保存 App ID 与 App Secret',
          lastEventAt: '', lastOpenId: '', lastChatId: '', lastChatType: '', lastAction: '',
          contacts: [],
        })
      }
      syncFeishuWs(true)
      const deadline = Date.now() + 6000
      while (!wsStatus.connected && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 300))
      }
      return ok(await feishuWsPayload())
    } catch (error) { return sendError(reply, error) }
  })

  /**
   * 本应用捕获过的 open_id 候选。
   * 与管理端共用同一个机器人时，事件由谁收到不确定，所以单独给一个只读接口，
   * 页面可以直接列出来让用户选，不依赖长连接的实时事件。
   *
   * 支持 ?appId=：机器人还没保存时，页面把表单里刚填的 App ID 带过来 ——
   * feishu_bot_contacts 是按 app_id 存的，不用等凭证落库就能读到这个应用收过的 open_id。
   */
  app.get('/api/feishu/contacts', async (req, reply) => {
    try {
      const cfg = getSetting('feishu', {}) as Record<string, any>
      const asked = String((req.query as any)?.appId || '').trim()
      const appId = asked || String(cfg.appId || '')
      if (!appId) return ok({ contacts: [] })
      const { listBotContacts } = await import('../services/admin-bot-ws.js')
      const contacts = listBotContacts(10, appId).map((c) => ({
        openId: c.openId,
        name: c.name,
        chatType: c.chatType,
        lastSeenAt: c.lastSeenAt,
      }))
      return ok({ contacts, appId })
    } catch (error) { return sendError(reply, error) }
  })

  // 机器人自身信息：让页面能说「去飞书里找『XXX』发消息」，多应用时不会发给错的机器人
  // 校验「归属文件夹」：把整条分享链接粘进来也能用，返回 token 与目录里能看到几个文件
  const folderCheckHandler = async (req: any, reply: any) => {
    try {
      const { checkFeishuFolder } = await import('../services/automation/feishu-pipeline.js')
      const query = (req.query || {}) as Record<string, any>
      const body = (req.body || {}) as Record<string, any>
      const token = String(body.token || query.token || '')
      if (!token.trim()) throw new ApiError(400, '请先填写文件夹 token 或文件夹链接')
      return ok(await checkFeishuFolder(token, credScope(req)))
    } catch (error) { return sendError(reply, error) }
  }
  app.get('/api/feishu/folder-check', folderCheckHandler)
  app.post('/api/feishu/folder-check', folderCheckHandler)

  // 列出文件夹里已有的多维表格：用户自己先建好了表时，可以直接接管，不必再建一张
  app.get('/api/feishu/bitables', async (req, reply) => {
    try {
      const { listFeishuBitables } = await import('../services/automation/feishu-pipeline.js')
      const folderToken = String((req.query as any)?.folder_token || '')
      return ok({ items: await listFeishuBitables(folderToken, credScope(req)) })
    } catch (error) { return sendError(reply, error) }
  })

  // 列出某个多维表格里的数据表：一个文件常有多张表，让用户自己点要接管哪张
  app.get('/api/feishu/bitables/:appToken/tables', async (req, reply) => {
    try {
      const { listFeishuBitableSheets } = await import('../services/automation/feishu-pipeline.js')
      return ok({ items: await listFeishuBitableSheets(String((req.params as any)?.appToken || ''), credScope(req)) })
    } catch (error) { return sendError(reply, error) }
  })

  // 解析多维表格链接：app_token / table_id / 数据表名 + 列名自动识别，省掉页面上的手工填写
  app.post('/api/feishu/bitables/resolve', async (req, reply) => {
    try {
      const { resolveBitable } = await import('../services/automation/bitable-resolve.js')
      const body = (req.body || {}) as Record<string, any>
      return ok(await resolveBitable({
        url: String(body.url || ''),
        // 新建机器人时凭证还在表单里没落库，允许显式带上
        appId: String(body.appId || ''),
        appSecret: String(body.appSecret || ''),
        // 编辑态：按机器人 id 取它自己的凭证（非生效机器人也能解析）
        botId: String(body.botId || ''),
      }))
    } catch (error) { return sendError(reply, error) }
  })

  // 按产品池模板「改造」用户指定的表：不新建表格，只补缺失的列 + 改文档名，
  // 返回和「解析链接」同构的结果（外加 changes 说明动了什么），页面拿到直接回填
  app.post('/api/feishu/bitables/prepare-pool', async (req, reply) => {
    try {
      await requireAdminSettings(req as any, '仅管理员可改造产品池模板')
      const { prepareProductPoolTable } = await import('../services/automation/bitable-resolve.js')
      const body = (req.body || {}) as Record<string, any>
      return ok(await prepareProductPoolTable({
        url: String(body.url || ''),
        botId: String(body.botId || ''),
        appId: String(body.appId || ''),
        appSecret: String(body.appSecret || ''),
        ...(body.name === undefined ? {} : { name: String(body.name || '') }),
      }))
    } catch (error) { return sendError(reply, error) }
  })

  // 接管已有表：补齐台账字段 + 写回 app_token/table_id，不新建也不删除
  app.post('/api/feishu/bitables/adopt', async (req, reply) => {
    try {
      const { adoptFeishuBitable } = await import('../services/automation/feishu-pipeline.js')
      const body = (req.body || {}) as Record<string, any>
      return ok(await adoptFeishuBitable(String(body.appToken || ''), String(body.tableId || '')))
    } catch (error) { return sendError(reply, error) }
  })

  /** 机器人名：GET 供旧页面用；POST 让配置弹窗带 botId / 临时凭证，避免读到全局旧配置 */
  const botInfoHandler = async (req: any, reply: any) => {
    try {
      const { getFeishuBotInfo } = await import('../services/automation/feishu-pipeline.js')
      return ok(await getFeishuBotInfo(credScope(req)))
    } catch (error) { return sendError(reply, error) }
  }
  app.get('/api/feishu/bot-info', botInfoHandler)
  app.post('/api/feishu/bot-info', botInfoHandler)

  // 群成员（兜底取 open_id）：长连接没配好时，从机器人所在群里直接选人
  app.get('/api/feishu/chats/:chatId/members', async (req, reply) => {
    try {
      const { listFeishuChatMembers } = await import('../services/automation/feishu-pipeline.js')
      const chatId = String((req.params as any)?.chatId || '')
      if (!chatId) return ok({ members: [] })
      return ok({ members: await listFeishuChatMembers(chatId, credScope(req)) })
    } catch (error) { return sendError(reply, error) }
  })

  // 飞书连接测试：用 appId/appSecret 获取 tenant_access_token 验证凭证有效性
  /**
   * 连接自检：`?scope=bot` 只测机器人会话（凭证 → 机器人信息 → 发消息），
   * `?scope=table` 只测多维表格（凭证 → 读表 / 建临时表 → 写入读回 → 清理）。
   * 两者权限与错误码完全独立，合成一次测会让用户误判「连不通」。
   */
  app.post('/api/feishu/selftest', async (req, reply) => {
    try {
      const { selfTestFeishu } = await import('../services/automation/feishu-selftest.js')
      const raw = String((req.query as any)?.scope || '').trim()
      const scope = raw === 'bot' || raw === 'table' ? raw : 'all'
      return ok(await selfTestFeishu(scope, credScope(req)))
    } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/feishu/test-connection', async (req) => {
    try {
      const { feishuConfig } = await import('../services/automation/feishu-pipeline.js')
      const { appId, appSecret } = feishuConfig(credScope(req))
      // 调用飞书开放平台获取 tenant_access_token
      const tokenUrl = 'https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal'
      const res = await fetch(tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      })
      const data = await res.json() as any
      if (data.code === 0 && data.tenant_access_token) {
        return ok({ ok: true, reason: `连接成功（App ID: ${appId.slice(0, 6)}…）` })
      }
      const msg = data.msg || data.message || '未知错误'
      return ok({ ok: false, reason: `飞书返回错误：${msg}` })
    } catch (error) {
      // 不回传底层原始错误（可能含内部地址 / 密钥片段 / 栈信息），明细写日志，客户端只给通用文案
      req.log.warn({ err: error }, '[feishu] 连接测试请求失败')
      return ok({ ok: false, reason: '连接请求失败：无法访问飞书服务，请检查网络与 App ID / App Secret 后重试' })
    }
  })

  // 飞书日志（写入经共享模块 feishu-log.ts，runId 必须对应真实 run）
  app.get('/api/feishu/logs', async (req, reply) => {
    try {
      const q = req.query as Record<string, string>
      const rows = listFeishuLogs(q.runId)
      return ok({ list: rows, total: rows.length })
    } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/feishu/logs', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const runId = String(body.runId || '')
      if (!runId) throw new ApiError(400, '缺少 runId')
      getEntity('feishu_runs', runId) // 不存在时抛 404，杜绝任意写入日志
      const message = String(body.message || '').trim()
      if (!message) throw new ApiError(400, '日志内容不能为空')
      logFeishuEvent(runId, String(body.kind || 'system'), message)
      return ok({ ok: true })
    } catch (error) { return sendError(reply, error) }
  })

  // 停止飞书机器人：关闭长连接，并记一个持久标记 —— 否则 60s 一次的定时同步
  // 会按现有凭证把连接重新建起来，页面写着已停止、飞书里机器人却照旧应答
  app.post('/api/feishu/stop', async (_req, reply) => {
    try {
      const { stopFeishuWs } = await import('../services/feishu-ws.js')
      const current = getSetting('feishu', {}) as Record<string, any>
      setSetting('feishu', { ...current, wsPaused: true })
      stopFeishuWs()
      return ok({ stopped: true })
    } catch (error) { return sendError(reply, error) }
  })
}
