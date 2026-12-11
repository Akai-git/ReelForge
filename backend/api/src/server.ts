import path from 'node:path'
import fs from 'node:fs'
import Fastify, { type FastifyRequest } from 'fastify'
import cors from '@fastify/cors'
import multipart from '@fastify/multipart'
import staticPlugin from '@fastify/static'
import websocket from '@fastify/websocket'
import { config } from './config.js'
import { isInlineMediaExt, isServableStoredRel } from './storage.js'
import { kindBases } from './storage-paths.js'
import { decrypt, encrypt, initCrypto, checkFileUrl } from './crypto.js'
import { ok, fail, ApiError } from './response.js'
import { db } from './db.js'
import {
  checkToken, listTenants, listUsers, isInitialized,
  purgeExpiredSessions, purgeOldAuditLogs, type TokenResult,
} from './control.js'
import {
  runWithTenant, enterTenant, openAllTenants, closeAllTenantDbs,
} from './tenant.js'
import { registerRoutes } from './routes/index.js'
import { registerConcurrencyApplier, registerSecretCodec } from './platform-config.js'
import { onTaskEvent, recoverStaleTasks, setConcurrency } from './modules/jobs/index.js'
import { interruptStaleJobs } from './modules/workflows/job-store.js'
import {
  startAutomationScheduler, stopAutomationScheduler, startManualFlowSweeper,
  startFeishuRunTimeoutSweeper,
} from './services/automation.js'
import { startFeishuWsSync } from './services/feishu-ws.js'
import { startFeishuNotifyBridge } from './services/notify-feishu.js'
import { startBotScheduler } from './services/bot-scheduler.js'
import { startAdminBotSync } from './services/admin-bot-ws.js'
import { purgeStaleReceiveId, startUpstreamMonitor } from './services/upstream-monitor.js'
import { allowRequest, pruneRateLimit } from './rateLimit.js'
import { migrateLegacyFileUrls } from './urlMigration.js'
import { resolveToken, tokenFromProtocol } from './authToken.js'

const app = Fastify({
  logger: { level: 'warn' },
  bodyLimit: config.maxUploadMb * 1024 * 1024,
  // nginx / 反向代理与 API 同机，读取其写入的 X-Forwarded-For 作为客户端 IP；
  // 代理必须覆盖而不能追加该头，防止客户端伪造 IP 绕过登录限流
  trustProxy: config.trustProxy,
})

/** 同机局域网访问时，浏览器 Origin 是本机私网地址；只放行前端两个端口，避免任意来源带 Cookie 调用。 */
function isAllowedBrowserOrigin(origin: string): boolean {
  if (!origin) return true
  if (config.corsOrigins.includes(origin)) return true
  try {
    const parsed = new URL(origin)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
    const host = parsed.hostname.replace(/^\[|\]$/g, '')
    const privateHost = host === 'localhost' || host === '127.0.0.1' || host === '::1'
      || /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|fc|fd|fe80:)/i.test(host)
    return privateHost && ['', '7788', '8899'].includes(parsed.port)
  } catch {
    return false
  }
}

/**
 * /files 的提示页：把「链接过期」「文件被清理」和「链接无效」区分开。
 *
 * 用户最容易误解的是过期——从聊天记录里点开昨天的链接，看到 403 就以为视频被删了。
 * 所以过期给 410 + 一段说明，并指回平台里还能看到这条视频的页面。
 * 浏览器（Accept 含 text/html）给页面，<video> / 脚本给 JSON，免得播放器收到一坨 HTML。
 */
function fileNotice(request: FastifyRequest, kind: 'expired' | 'missing', exp = 0): { html: boolean; body: any } {
  const when = exp
    ? new Date(exp * 1000).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
    : ''
  const title = kind === 'expired' ? '链接已过期' : '文件已被清理'
  const detail = kind === 'expired'
    ? `这个文件链接的有效期到了${when ? `（${when}）` : ''}。视频没有被删除，文件仍然在服务器上，只是访问链接超时了。`
    : '这个文件的保留期到了，已按「成片保留天数」自动清理。任务记录还在，历史记录可以在任务中心查到。'
  const hint = kind === 'expired'
    ? '回到平台里重新打开这条视频，系统会自动签发一个新的可用链接。'
    : '需要重新生成的话，回到平台找到这条任务重跑一次即可。'

  const accept = String(request.headers?.accept || '')
  if (!accept.includes('text/html')) {
    return {
      html: false,
      body: { code: kind === 'expired' ? 410 : 404, message: `${title}：${detail}`, expiredAt: when || undefined },
    }
  }

  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
  :root{color-scheme:light dark}
  *{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;
    font:15px/1.7 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
    background:#f5f6f8;color:#1f2329}
  @media (prefers-color-scheme:dark){body{background:#14161a;color:#e6e8eb}}
  .card{width:100%;max-width:520px;padding:32px 30px;border-radius:16px;background:#fff;
    box-shadow:0 12px 32px rgba(16,24,40,.10);border:1px solid rgba(16,24,40,.06)}
  @media (prefers-color-scheme:dark){.card{background:#1c1f25;border-color:rgba(255,255,255,.08);
    box-shadow:0 12px 32px rgba(0,0,0,.4)}}
  .badge{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;
    font-size:12px;font-weight:600;background:#fff4e5;color:#b25e00}
  @media (prefers-color-scheme:dark){.badge{background:rgba(255,168,64,.14);color:#ffb357}}
  h1{margin:14px 0 10px;font-size:20px;line-height:1.4}
  p{margin:0 0 10px;color:#4e5969}
  @media (prefers-color-scheme:dark){p{color:#a9b0bb}}
  .hint{margin-top:16px;padding:12px 14px;border-radius:10px;background:#f2f4f7;color:#4e5969;font-size:13.5px}
  @media (prefers-color-scheme:dark){.hint{background:#242830;color:#a9b0bb}}
  .ops{display:flex;flex-wrap:wrap;gap:10px;margin-top:22px}
  a.btn{flex:0 0 auto;padding:9px 16px;border-radius:10px;text-decoration:none;font-size:14px;
    font-weight:600;background:#3370ff;color:#fff}
  a.btn.ghost{background:transparent;color:#3370ff;border:1px solid rgba(51,112,255,.4)}
</style></head>
<body><main class="card">
  <span class="badge">${kind === 'expired' ? '链接超时' : '已清理'}</span>
  <h1>${title}</h1>
  <p>${detail}</p>
  <div class="hint">${hint}</div>
  <div class="ops">
    <a class="btn" href="/task-center">去任务中心</a>
    <a class="btn ghost" href="/video-create">视频创作</a>
    <a class="btn ghost" href="/video-clone">视频复刻</a>
  </div>
</main></body></html>`
  return { html: true, body: html }
}

async function main(): Promise<void> {
  initCrypto()
  registerSecretCodec({ encrypt, decrypt })
  purgeExpiredSessions()
  // 审计日志只增不删会撑大 control.db；启动时清理一次，之后每天随限流清理定时器再清
  purgeOldAuditLogs()
  // 飞书审批卡、多维表格「视频链接」用的都是 PUBLIC_BASE_URL 拼的绝对地址。
  // 还是本机地址时，手机或别人电脑点开等于访问自己，卡片上的「点此查看」必然打不开。
  // 注意：飞书群里的成片现在走「上传素材 + 视频消息」，不再依赖这个地址；
  // 这里只影响卡片/多维表格里的链接，以及平台页面能否从外网打开。
  if (/^https?:\/\/(127\.0\.0\.1|localhost|0\.0\.0\.0)(:|\/|$)/i.test(config.publicBaseUrl)) {
    console.warn(
      `[api] PUBLIC_BASE_URL 仍是本机地址（${config.publicBaseUrl}）：飞书群里的成片会直接发视频消息不受影响，`
      + '但卡片/多维表格里的链接在手机或其他电脑上打不开，平台页面也无法从外网访问；'
      + '需要外网访问时请在 backend/api/.env 里改成实际可访问的域名或局域网 IP 后重启',
    )
  }
  // 启动时恢复所有在册租户的库，供后台任务与设置读取。
  // 必须按 status 过滤：停用用户的租户行仍在表里，但 getTenantDb 会拒绝打开，
  // 不过滤会让 main() 在启动阶段抛 403 直接退出（实测：停用任意用户后 API 无法重启）。
  const tenants = listTenants()
  const tenantIds = tenants.filter((t) => t.status === 'active').map((t) => t.user_id)
  const skipped = tenants.length - tenantIds.length
  if (skipped > 0) console.warn(`[api] 跳过 ${skipped} 个非活跃租户（停用/注销中）`)
  openAllTenants(tenantIds)
  // 旧版文件签名没有过期时间，升级后把存量链接重签一次
  migrateLegacyFileUrls()

  // 恢复中断任务：逐租户执行（各用户库独立）。并发度由管理端平台配置控制，默认 2
  registerConcurrencyApplier(setConcurrency)
  for (const userId of tenantIds) {
    runWithTenant(userId, () => {
      recoverStaleTasks()
      // 一键生图 / 漫剧策划等后台轻量任务：上次进程遗留的 running 标记为中断，
      // 否则重启后前端轮询会一直卡在 running，或拿到 404「任务不存在」
      const interrupted = interruptStaleJobs()
      if (interrupted) console.log(`[api] 用户 ${userId} 将 ${interrupted} 个遗留后台任务标记为中断`)
    })
  }
  // 数据回收的后台调度器（幂等启动；批量生产、定时计划、榜单采集均已下线）
  startAutomationScheduler()
  // 流程一等待卡的 10 分钟超时巡检（登录中心 / 筛选 / 候选，超时自动终止并回卡）
  startManualFlowSweeper()
  // 审批卡 / 选人物卡的 10 分钟超时巡检（两条流程共用，超时自动终止并回卡）
  startFeishuRunTimeoutSweeper()

  // 清理已废弃的 OddTTS / EdgeTTS 模型（代码已移除，数据库中可能残留旧注册）
  for (const userId of tenantIds) {
    try {
      const removed = runWithTenant(userId, () => {
        const r = db.prepare("DELETE FROM models WHERE provider = 'oddtts' OR name LIKE '%EdgeTTS%' OR name LIKE '%OddTTS%' OR name LIKE '%OddTts%'").run()
        return r.changes
      })
      if (removed) console.log(`[api] 用户 ${userId} 清理了 ${removed} 个废弃的 OddTTS 模型`)
    } catch { /* 忽略 */ }
  }

  const ratePruner = setInterval(pruneRateLimit, 5 * 60_000)
  ratePruner.unref()
  // 审计日志保留期清理：每 24 小时一次（启动时已先清一遍）
  const auditPruner = setInterval(purgeOldAuditLogs, 24 * 60 * 60_000)
  auditPruner.unref()
  // 飞书长连接：配置保存后最多 60s 内自动生效，重启/改配置无需手动操作。
  // 真正开连放到 listen 之后（见 bootFeishuWs）：容器/虚拟机刚起来时 DNS 常常还没就绪，
  // 立刻连只会打一串 getaddrinfo ENOTFOUND，再等 SDK 自动重连兜回来。
  let wsSyncTimer: NodeJS.Timeout | undefined
  let adminBotTimer: NodeJS.Timeout | undefined
  const bootTimers: NodeJS.Timeout[] = []
  // 机器人定时发布：到点把审批卡里选了「定时发送」的视频自动上传（开始生成只走手动触发）
  const botScheduler = startBotScheduler()
  botScheduler.unref()
  // 启动自愈：清掉属于旧机器人的 open_id 接收人（换机器人后推送必报 230002）
  purgeStaleReceiveId()
  // 开源项目上游监控：90 秒后首检，之后每 6 小时；失败只记录在该项目上
  const stopUpstreamMonitor = startUpstreamMonitor()

  // 网关已合并进本进程，CORS 必须在这里统一处理（前端带 Cookie 凭证请求）
  await app.register(cors, {
    origin: (origin, cb) => cb(null, isAllowedBrowserOrigin(origin || '')),
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  })
  await app.register(multipart, {
    limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 10 },
  })
  // 选择 bearer.* 子协议完成握手回显：非浏览器客户端用 Sec-WebSocket-Protocol 传令牌，
  // 必须回显所选子协议，否则严格客户端会判定握手失败。浏览器走 Cookie，不发送子协议。
  await app.register(websocket, {
    options: {
      handleProtocols: (protocols: Set<string>) => {
        for (const p of protocols) if (p.toLowerCase().startsWith('bearer.')) return p
        return false
      },
    },
  })
  // 全站基础安全头：禁用 MIME 嗅探、限制 referrer、禁止被第三方页面 iframe 套壳。
  // 角色参考库是本站同源 iframe，SAMEORIGIN 不影响；/files 下面还有更严格的 CSP sandbox。
  app.addHook('onSend', async (_request, reply, payload) => {
    if (!reply.hasHeader('X-Content-Type-Options')) reply.header('X-Content-Type-Options', 'nosniff')
    if (!reply.hasHeader('Referrer-Policy')) reply.header('Referrer-Policy', 'strict-origin-when-cross-origin')
    if (!reply.hasHeader('X-Frame-Options')) reply.header('X-Frame-Options', 'SAMEORIGIN')
    return payload
  })
  // 文件响应加固：紧邻 static 注册处挂载，确保所有 /files/ 响应都经过。
  // 禁 MIME 嗅探 + CSP sandbox；白名单图片/视频/音频仍可 inline 预览，其余强制附件下载。
  app.addHook('onSend', async (request, reply, payload) => {
    if (!request.url.startsWith('/files/')) return payload
    // 过期/已清理的提示页是 HTML，不能套 sandbox CSP 与 attachment 头
    if (String(reply.getHeader('content-type') || '').includes('text/html')) return payload
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('Content-Security-Policy', 'sandbox')
    const ext = path.extname(request.url.split('?')[0]).replace(/^\./, '').toLowerCase()
    reply.header('Content-Disposition', isInlineMediaExt(ext) ? 'inline' : 'attachment')
    return payload
  })
  // 文件服务：URL 仍是 /files/<userId>/<rel>（签名也覆盖这一段），
  // 但磁盘目录按登录账号命名，所以这里把 userId 解析成目录名再交给 sendFile。
  // serve:false 只借用 sendFile 的 Range/ETag 能力，视频拖动进度条依赖它。
  await app.register(staticPlugin, {
    root: config.tenantsDir,
    prefix: '/files/',
    decorateReply: true,
    serve: false,
  })
  app.get('/files/*', async (request, reply) => {
    const raw = String((request.params as Record<string, string>)['*'] || '')
    const [userId, ...rest] = raw.split('/')
    if (!userId || rest.length === 0 || rest.some((s) => !s || s === '.' || s === '..')) {
      return reply.code(404).send(fail('文件不存在', 404))
    }
    // 目录可能被用户改到别的盘（设置 → 文件存储位置）：只允许 uploads / videos，
    // 不再回退租户根目录，否则 app.db、sessions 等内部文件会被签名链接直接读走。
    const [kind, ...names] = rest
    if (names.length === 0 || !isServableStoredRel(rest.join('/'))) {
      return reply.code(404).send(fail('文件不存在', 404))
    }
    let bases: string[] = []
    try { bases = kindBases(userId, kind) } catch { bases = [] }
    const hit = bases
      .map((base) => ({ base, file: path.resolve(base, ...names) }))
      .find(({ base, file }) => {
        try {
          if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return false
          // 防止租户目录里的符号链接指向目录外；sendFile 只接收真实位于 base 下的文件。
          const realBase = fs.realpathSync(base)
          const realFile = fs.realpathSync(file)
          return realFile === realBase || realFile.startsWith(realBase + path.sep)
        } catch {
          return false
        }
      })
    if (!hit) {
      // 签名有效但文件不在：多半是按「成片保留天数」清理掉了，给页面说明而不是裸 404
      const notice = fileNotice(request, 'missing')
      reply.code(404)
      if (notice.html) reply.type('text/html; charset=utf-8')
      return reply.send(notice.body)
    }
    return reply.sendFile(path.relative(hit.base, hit.file), hit.base)
  })

  app.get('/health', async () => ok({ status: 'ok', service: 'api', time: Date.now() }))
  // /api/health 与 /health 保持一致（部署探活常用统一前缀）
  app.get('/api/health', async () => ok({ status: 'ok', service: 'api', time: Date.now() }))

  /**
   * 租户中间件：解析会话 Cookie 或 Bearer token -> userId，进入该用户的库上下文。
   * 公开路径：初始化向导、登录（首次 setup 只能建一个管理员）。
   * 其余 /api/* 一律需要有效 token；到期 / 停用 / 无效分别给出明确提示。
   * /files/* 由 static 插件服务，但 URL 必须带 storage.publicUrl 生成的签名，
   * 否则把路径里的 userId 换成别人的就能直接读别人租户的文件。
   */
  app.addHook('onRequest', async (request, reply) => {
    const url = request.url.split('?')[0]
    if (url.startsWith('/files/')) {
      const signature = (request.query as { s?: string } | undefined)?.s || ''
      const payload = url.slice('/files/'.length)
      const check = checkFileUrl(payload, signature)
      if (check.status === 'invalid') {
        reply.code(403).send(fail('无效的文件链接', 403))
        return reply
      }
      // 过期不是「视频被删了」：给一个说清楚的提示页，并指回去哪里还能看到
      if (check.status === 'expired') {
        const notice = fileNotice(request, 'expired', check.exp)
        reply.code(410)
        if (notice.html) reply.type('text/html; charset=utf-8')
        return reply.send(notice.body)
      }
      return
    }
    if (!url.startsWith('/api/')) return

    // CSRF 防护：SameSite=none 时浏览器会跨站携带会话 Cookie，
    // 此时对状态变更请求校验 Origin 必须在 CORS 白名单内（与 WebSocket 握手一致）。
    // Bearer 客户端通常不带 Origin；只有携带 Cookie 的跨站浏览器请求才需拦截，
    // 因此仅在请求确实带 Cookie 时校验，避免误伤服务端脚本调用。
    if (config.auth.cookieSameSite === 'none'
      && ['POST', 'PATCH', 'PUT', 'DELETE'].includes(request.method)
      && request.headers.cookie) {
      const origin = String(request.headers.origin || '')
      // 缺少 Origin 的原生请求（脚本/curl）放行；有 Origin 但不在白名单则拒绝
      if (origin && !isAllowedBrowserOrigin(origin)) {
        reply.code(403).send(fail('跨站请求被拒绝（CSRF 防护）', 403))
        return reply
      }
    }

    const publicPaths = [
      '/api/health',
      '/api/auth/setup/status', '/api/auth/setup',
      '/api/auth/login',
    ]
    // 公开接口按 IP 限流：登录爆破必须挡在鉴权之前
    if (publicPaths.includes(url)) {
      // 首次初始化会在未初始化时创建 owner：只允许本机或局域网直连，
      // 避免公网暴露时被陌生人抢先创建管理员。创建完成后接口自动关闭。
      if (url === '/api/auth/setup') {
        const ip = String(request.ip || '').replace(/^::ffff:/, '')
        const loopback = ip === '127.0.0.1' || ip === '::1'
        const privateNetwork =
          /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|fc|fd|fe80:)/i.test(ip)
        if (!loopback && !privateNetwork) {
          reply.code(403).send(fail('首次初始化只允许本机或局域网访问', 403))
          return reply
        }
      }
      if (!allowRequest(request.ip, url)) {
        reply.code(429).send(fail('请求过于频繁，请稍后再试', 429))
        return reply
      }
      return
    }

    const token = resolveToken(request.headers)
    if (!token) {
      reply.code(401).send(fail('未登录，请先登录', 401))
      return reply
    }
    const result: TokenResult = checkToken(token)
    if (!result.ok) {
      const msg = result.reason === 'expired' ? '账号已到期，请联系管理员续费'
        : result.reason === 'disabled' ? '账号已被停用，请联系管理员'
          : '登录已过期或 token 无效，请重新登录'
      reply.code(401).send(fail(msg, 401))
      return reply
    }
    // 登录后按用户限流：反向代理后所有请求的 IP 相同，按 IP 会让一个用户锁死所有人
    if (!allowRequest(`u:${result.userId}`, url)) {
      reply.code(429).send(fail('请求过于频繁，请稍后再试', 429))
      return reply
    }
    // 让当前用户上下文贯穿后续 handler（enterWith 对同一异步链持续生效）
    enterTenant(result.userId)
    ;(request as any).userId = result.userId
    ;(request as any).authToken = token
  })

  // WebSocket：按用户隔离推送。浏览器握手自动带会话 Cookie；非浏览器客户端用
  // Authorization 头或 Sec-WebSocket-Protocol: bearer.<token> 子协议，令牌不再允许出现在 URL 查询串。
  app.get('/ws', { websocket: true }, (socket, req) => {
    const origin = String(req.headers.origin || '')
    if (origin && !isAllowedBrowserOrigin(origin)) {
      socket.close()
      return
    }
    const token = resolveToken(req.headers) || tokenFromProtocol(req.headers['sec-websocket-protocol'])
    const result: TokenResult = checkToken(token)
    if (!result.ok) {
      const msg = result.reason === 'expired' ? '账号已到期，请联系管理员续费'
        : result.reason === 'disabled' ? '账号已被停用，请联系管理员'
          : '未授权，请重新登录'
      socket.send(JSON.stringify({ type: 'notification', payload: { type: 'error', message: msg } }))
      socket.close()
      return
    }
    const userId = result.userId

    const unsubscribe = onTaskEvent((task, eventUserId) => {
      // 严格按用户隔离：无主事件也不推送，防止任务数据串到别的租户
      if (eventUserId !== userId) return
      if (socket.readyState !== socket.OPEN) return
      const base = { taskId: task.id }
      if (task.status === 'completed') {
        socket.send(JSON.stringify({ type: 'task_complete', payload: { ...base, result: task.data } }))
      } else if (task.status === 'failed') {
        socket.send(JSON.stringify({ type: 'task_error', payload: { ...base, error: task.error || '任务失败' } }))
      } else {
        socket.send(JSON.stringify({
          type: 'task_progress',
          payload: { ...base, status: task.status, progress: task.progress, currentStep: task.kind },
        }))
      }
    })
    socket.on('close', () => unsubscribe())
  })

  await registerRoutes(app)

  app.setNotFoundHandler(async (_req, reply) => {
    reply.code(404).send(fail('接口不存在', 404))
  })
  app.setErrorHandler(async (error, _req, reply) => {
    // 路由里已经用 sendError 明确回过业务错误时，Fastify 仍可能因为 async
    // handler 返回 undefined 再走一次错误出口。此时不能再写响应，否则日志会刷
    // “Reply was already sent / Cannot write headers after they are sent”。
    if (reply.sent) return
    if (error instanceof ApiError) {
      reply.code(error.httpStatus).send(fail(error.message, error.code))
      return
    }
    const err = error as Error & { statusCode?: number }
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500
    // 5xx 不回传原始异常：可能含 SQL、绝对路径或上游密钥片段
    if (status >= 500) console.error('[api] 未处理异常', err)
    reply.code(status).send(fail(
      status >= 500 ? '服务器内部错误，请稍后重试' : (err.message || '请求失败'),
      status,
    ))
  })

  // 任务终态 → 飞书群通知（可选，设置页里配 webhook 后生效）。
  // 服务端发出，不依赖浏览器是否打开：后台运行也能收到失败提醒。
  const stopNotifyBridge = startFeishuNotifyBridge((fn) => onTaskEvent((task) => fn(task)))

  // 优雅退出：关闭所有租户库连接，避免 WAL 损坏
  const shutdown = async () => {
    clearInterval(ratePruner)
    stopNotifyBridge()
    for (const timer of bootTimers) clearTimeout(timer)
    if (wsSyncTimer) clearInterval(wsSyncTimer)
    if (adminBotTimer) clearInterval(adminBotTimer)
    stopUpstreamMonitor()
    stopAutomationScheduler()
    closeAllTenantDbs()
    await app.close()
    process.exit(0)
  }
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)

  await app.listen({ host: config.api.host, port: config.api.port })
  const initHint = isInitialized() ? '' : ' | 未初始化：请访问 /api/auth/setup 创建管理员'
  console.log(`[api] listening on http://${config.api.host}:${config.api.port} (users: ${listUsers().length}, tenants: ${listTenants().length})${initHint}`)

  // 端口通了再把飞书长连接拉起来：启动瞬间 DNS 未就绪是最常见的 ENOTFOUND 来源。
  // 3s 足够让容器网络/内网 DNS 稳定，也不影响「重启后自动连」的体验。
  const bootWs = setTimeout(() => {
    try {
      wsSyncTimer = startFeishuWsSync()
      wsSyncTimer.unref()
      // 管理端飞书应用机器人长连接：用于「自动获取 open_id」（收 im.message.receive_v1）
      adminBotTimer = startAdminBotSync()
      adminBotTimer.unref()
    } catch (error) {
      console.warn('[api] 飞书长连接启动失败：', error instanceof Error ? error.message : error)
    }
  }, 3_000)
  bootWs.unref()
  bootTimers.push(bootWs)
}

main().catch((error) => {
  console.error('[api] 启动失败', error)
  process.exit(1)
})
