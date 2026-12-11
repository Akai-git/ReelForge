import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { AsyncLocalStorage } from 'node:async_hooks'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { ApiError } from '../../response.js'
import { runtime } from '../../platform-config.js'
import { currentUserId, tenantRoot } from '../../tenant.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// backend/api/src/services -> backend/
const BACKEND_ROOT = path.resolve(HERE, '../../../..')
const VENDOR_ROOT = path.join(BACKEND_ROOT, 'services', 'OpenMediaCrawl')
const DIST = path.join(VENDOR_ROOT, 'dist')

/**
 * 采集登录态目录：按租户隔离，每个用户一个 catbus-home。
 * 上游 CLI 每次调用 catbusHome() 都实时读取 process.env.CATBUS_HOME，
 * 因此在 runCli 执行期间临时切换该变量，结束后恢复，避免跨租户串用登录态。
 * 其他需要读该目录的子系统（如发布 worker）应**显式**取本函数返回值写进子进程 env，
 * 不要依赖 process.env 的瞬时值。
 */
export function crawlHome(userId?: string): string {
  return path.join(tenantRoot(userId || currentUserId()), 'catbus-home')
}

/** 串行队列：同一进程内采集 CLI 共用凭证文件锁，必须串行执行（也保证 env 切换不被并发交错） */
let cliQueue: Promise<unknown> = Promise.resolve()

/** 单次调用 stdout/stderr 累积上限，防止大搜索结果把进程内存打满 */
const SINK_LIMIT_CHARS = Math.max(1024 * 1024, Number(process.env.CRAWL_SINK_LIMIT) || 8 * 1024 * 1024)
/**
 * 超时后等待上游 CLI 真正结束的硬上限。
 * 进程内无法 kill 正在跑的 CLI，而它随时会读 process.env.CATBUS_HOME；
 * 只有等它结束才能安全切回原目录，否则会串到下一个租户的登录态。
 */
const RESIDUE_MAX_MS = Math.max(10_000, Number(process.env.CRAWL_RESIDUE_MAX_MS) || 300_000)
/** 排队等待上限：串行队列被超时任务占用时，新请求不能无限挂起 */
const QUEUE_WAIT_MAX_MS = Math.max(5_000, Number(process.env.CRAWL_QUEUE_WAIT_MS) || 30_000)

/** 本项目开放的平台白名单：TikTok 已于 2026-12 下线（内核仍有该平台，但不再对外暴露） */
const PLATFORMS = new Set(['xhs', 'douyin', 'kuaishou'])
const LOGIN_METHODS: Record<string, string[]> = {
  xhs: ['qrcode', 'sms', 'cookie'],
  douyin: ['qrcode', 'sms', 'cookie'],
  kuaishou: ['qrcode', 'sms', 'cookie'],
}
const LABELS: Record<string, string> = {
  xhs: '小红书', douyin: '抖音', kuaishou: '快手',
}

type Sink = {
  out: string[]
  err: string[]
  size: number
  overflow: boolean
  /** 调用方已超时放弃：后续输出继续吞掉（避免子模块写 stdout 报错），但不再累积占内存 */
  abandoned: boolean
}
const als = new AsyncLocalStorage<Sink>()
let captureInstalled = false

/** 一次性包装 stdout/stderr；ALS 外部完全走原始 write，不影响 API 自身日志 */
function installCapture(): void {
  if (captureInstalled) return
  captureInstalled = true
  const stdoutWrite = process.stdout.write.bind(process.stdout)
  const stderrWrite = process.stderr.write.bind(process.stderr)
  const wrap = (original: typeof stdoutWrite, key: 'out' | 'err') => {
    return (chunk: any, encoding?: any, callback?: any): boolean => {
      const sink = als.getStore()
      if (!sink) return original(chunk, encoding, callback)
      const cb = typeof encoding === 'function' ? encoding : callback
      const text = String(chunk)
      // 已超时放弃的调用：继续吞掉输出（避免子模块 EPIPE），但不再累积
      if (sink.abandoned) {
        if (typeof cb === 'function') cb()
        return true
      }
      // 超出上限后停止累积（继续吞掉输出，避免子模块写 stdout 报错），由调用方按 overflow 报错
      if (sink.size + text.length > SINK_LIMIT_CHARS) {
        sink.overflow = true
      } else {
        sink.size += text.length
        sink[key].push(text)
      }
      if (typeof cb === 'function') cb()
      return true
    }
  }
  ;(process.stdout as any).write = wrap(stdoutWrite, 'out')
  ;(process.stderr as any).write = wrap(stderrWrite, 'err')
}

function importVendor(rel: string): Promise<any> {
  // 变量路径动态 import：避开 strict 模式下 dist 无 .d.ts 的 TS7016
  return import(pathToFileURL(path.join(DIST, rel)).href) as Promise<any>
}

function ensureVendor(): void {
  const distFile = path.join(DIST, 'cli', 'dispatch.js')
  if (!existsSync(distFile)) {
    throw new ApiError(503, '采集内核未构建：请先运行 ./start.sh（会自动安装并构建 OpenMediaCrawl）')
  }
  // dist 不入库，src 更新后必须重建；否则会静默跑旧内核（版本漂移难以察觉）
  const srcFile = path.join(VENDOR_ROOT, 'src', 'cli', 'dispatch.ts')
  if (existsSync(srcFile)) {
    try {
      if (statSync(srcFile).mtimeMs > statSync(distFile).mtimeMs) {
        throw new ApiError(503, '采集内核落后于源码：请重新构建（cd backend/services/OpenMediaCrawl && npm run build）')
      }
    } catch (error) {
      if (error instanceof ApiError) throw error
      // 取不到时间戳时不影响主流程
    }
  }
}

/**
 * 采集内核是否可用（构建产物存在，且不比源码旧）。
 *
 * 搜索 / 登录态查询内部都会把内核缺失的错误吞掉并标成「未登录」，
 * 页面因此分不清「没装」和「没登录」；这里单独暴露一个探测给管理端监控用。
 */
export function crawlAvailability(): { available: boolean; message: string; hint?: string } {
  try {
    ensureVendor()
    return { available: true, message: '采集内核就绪' }
  } catch (error) {
    return {
      available: false,
      message: error instanceof Error ? error.message : '采集内核不可用',
      hint: '运行 ./start.sh 会自动安装并构建 OpenMediaCrawl（backend/services/OpenMediaCrawl）',
    }
  }
}

function parseEnvelope(text: string, stderr: string): any {
  // CLI 在 TTY 下输出缩进 JSON，先整体解析一次；非 TTY 才是单行信封
  const whole = String(text).trim()
  if (whole.startsWith('{')) {
    try { return JSON.parse(whole) } catch { /* 多行 JSONL 时走下面的逐行解析 */ }
  }
  const lines = whole.split('\n').map((l) => l.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].startsWith('{')) continue
    try { return JSON.parse(lines[i]) } catch { /* 继续向前找 */ }
  }
  // CLI 偶尔先打印人类可读错误再退出，stderr 里找一次结构化错误
  const errLines = String(stderr).split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{'))
  for (let i = errLines.length - 1; i >= 0; i -= 1) {
    try { return JSON.parse(errLines[i]) } catch { /* ignore */ }
  }
  return null
}

function envelopeError(env: any, fallback: string): ApiError {
  const message = sanitizeLog(String(env?.error?.message || env?.message || fallback || '采集失败'))
  const hint = env?.error?.hint ? `（提示：${sanitizeLog(String(env.error.hint))}）` : ''
  return new ApiError(502, `${message}${hint}`)
}

/** 日志脱敏：CLI 的 stderr/stdout 可能夹带 Cookie/令牌/密码，禁止原样透出给客户端 */
function sanitizeLog(text: string): string {
  return text
    .replace(/\b([A-Za-z_]*(?:cookie|token|authorization|secret|password|passwd)[A-Za-z_]*)\s*[=:]\s*([^\s"',;]+)/gi, '$1=***')
    .replace(/\b(bearer\s+)[A-Za-z0-9._\-+/=]{8,}/gi, '$1***')
}

/** 队列是否已因超时任务迟迟不结束而隔离（后续请求直接 503，提示重启） */
let queuePoisoned = false

/** 执行上游 CLI 分发器（进程内，不 spawn）。 */
export async function runCli(argv: string[], opts: { timeoutMs?: number } = {}): Promise<any> {
  ensureVendor()
  installCapture()
  if (queuePoisoned) {
    throw new ApiError(503, '采集内核在上一次超时后仍未释放，请重启服务后再试')
  }
  const timeoutMs = Math.max(10_000, opts.timeoutMs || runtime.crawlTimeoutMs)
  // 捕获当前租户 ID：AsyncLocalStorage 上下文在队列等待期间依然有效，
  // 但进入下游 await 后需要显式持有，避免 env 切换时用错租户。
  const userId = currentUserId()
  const waitStarted = Date.now()
  // 任务与队列尾共享的状态盒：队列尾据此决定「是否需要等上游真正结束再恢复 env」
  const box: {
    started: boolean
    abandoned: boolean
    previous?: string
    runner?: Promise<unknown>
  } = { started: false, abandoned: false }

  const task = cliQueue.then(async () => {
    if (queuePoisoned) {
      throw new ApiError(503, '采集内核在上一次超时后仍未释放，请重启服务后再试')
    }
    const waited = Date.now() - waitStarted
    if (waited > QUEUE_WAIT_MAX_MS) {
      throw new ApiError(503, `采集排队超时（等待 ${Math.round(waited / 1000)}s），请稍后重试`)
    }
    const previous = process.env.CATBUS_HOME
    box.previous = previous
    box.started = true
    process.env.CATBUS_HOME = crawlHome(userId)
    let timer: NodeJS.Timeout | undefined
    const sink: Sink = { out: [], err: [], size: 0, overflow: false, abandoned: false }
    try {
      // 原始调用：超时只影响「是否继续等待结果」，CLI 本身仍在进程内跑
      const runner = als.run(sink, async () => {
        const { run } = await importVendor('cli/dispatch.js')
        return run(argv)
      })
      box.runner = runner
      // 超时后 runner 仍可能 reject；先挂空 catch，避免 unhandledRejection 打断进程
      runner.catch(() => {})
      const code = await Promise.race([
        runner,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            sink.abandoned = true
            reject(new ApiError(504, `采集超时（${Math.round(timeoutMs / 1000)}s），请稍后重试或减少条数`))
          }, timeoutMs)
        }),
      ])
      if (sink.overflow) {
        throw new ApiError(502, `采集返回内容过大（超过 ${Math.round(SINK_LIMIT_CHARS / 1024 / 1024)}MB），请减少条数后重试`)
      }
      const env = parseEnvelope(sink.out.join(''), sink.err.join(''))
      if (code !== 0 || env?.ok === false) throw envelopeError(env, sink.err.join('') || sink.out.join(''))
      return env
    } finally {
      if (timer) clearTimeout(timer)
      // 只记录状态，不在这里恢复 env：恢复动作放到队列尾，
      // 因为超时路径下上游 CLI 还在跑，提前恢复会让它读到下一个租户的目录。
      box.abandoned = sink.abandoned
    }
  })

  // 队列尾：负责恢复 CATBUS_HOME。
  // - 正常结束：立刻恢复，队列马上放行下一个任务。
  // - 超时放弃：先等上游 CLI 真正结束（最多 RESIDUE_MAX_MS）再恢复，期间队列保持占用，
  //   保证遗留 CLI 全程读到的是它自己的租户目录。超过硬上限则隔离队列并提示重启。
  const tail = task.then(
    () => undefined,
    () => undefined,
  ).then(async () => {
    if (!box.started) return // 排队阶段就被拒（503），没动过 env
    if (box.abandoned && box.runner) {
      const drained = await Promise.race([
        box.runner.then(() => true).catch(() => true),
        new Promise<boolean>((resolve) => {
          const t = setTimeout(() => resolve(false), RESIDUE_MAX_MS)
          if (typeof (t as any).unref === 'function') (t as any).unref()
        }),
      ])
      if (!drained) {
        queuePoisoned = true
        console.error('[crawl] 上游采集在超时后仍未结束，已隔离采集队列；请重启服务')
      }
    }
    if (box.previous === undefined) delete process.env.CATBUS_HOME
    else process.env.CATBUS_HOME = box.previous
  })

  // 队列不因单次失败而中断；队列尾负责串行化与 env 恢复
  cliQueue = tail.catch(() => {})
  return task
}

function assertPlatform(platform: string): void {
  if (!PLATFORMS.has(platform)) throw new ApiError(400, `不支持的平台：${platform}`)
}

/** 各平台登录方式与当前登录态（对应原 /login/info） */
export async function loginInfo(): Promise<any> {
  const platforms: any[] = []
  // 串行：各平台共用 CATBUS_HOME 的凭证文件锁，并发查询会互相抢锁
  for (const p of PLATFORMS) {
    try {
      const env = await runCli([p, 'auth', 'status', '--quiet'])
      platforms.push({
        id: p,
        label: LABELS[p],
        methods: LOGIN_METHODS[p],
        logged_in: Boolean(env?.data?.logged_in),
        user: env?.data?.user || null,
      })
    } catch {
      platforms.push({ id: p, label: LABELS[p], methods: LOGIN_METHODS[p], logged_in: false, user: null })
    }
  }
  return { platforms, home: crawlHome() }
}

/** 查询单平台登录态（对应原 /login/status） */
export async function loginStatus(platform: string): Promise<any> {
  assertPlatform(platform)
  return runCli([platform, 'auth', 'status', '--quiet'])
}

/** 短信 / Cookie 登录第一步（对应原 /login/start 的非扫码分支） */
export async function loginStart(params: { platform: string; method: string; phone?: string; cookie?: string }): Promise<any> {
  const { platform, method } = params
  assertPlatform(platform)
  if (!LOGIN_METHODS[platform].includes(method)) {
    throw new ApiError(400, `${LABELS[platform]} 不支持该登录方式：${method}`)
  }
  if (method === 'sms') {
    const phone = String(params.phone || '').trim()
    if (!/^1\d{10}$/.test(phone)) throw new ApiError(400, '请输入 11 位手机号')
    const env = await runCli([platform, 'auth', 'login', '--method', 'sms', '--phone', phone, '--quiet'])
    return { sent: true, phone, message: env?.data?.message || `验证码已发送到 ${phone}，10 分钟内有效` }
  }
  if (method === 'cookie') {
    const cookie = String(params.cookie || '').trim()
    if (!cookie) throw new ApiError(400, '请粘贴浏览器里的 Cookie')
    // 进程内调用没有 ps 泄露问题，直接传参；上游 --cookie 接受字符串或 '-' 从 stdin 读
    const env = await runCli([platform, 'auth', 'login', '--method', 'cookie', '--cookie', cookie, '--quiet'])
    return env?.data || { ok: true }
  }
  throw new ApiError(400, '缺少登录方式')
}

/** 短信验证码登录第二步（对应原 /login/verify） */
export async function loginVerify(params: { platform: string; code: string }): Promise<any> {
  assertPlatform(params.platform)
  const code = String(params.code || '').trim()
  if (!/^\d{4,8}$/.test(code)) throw new ApiError(400, '请输入短信验证码')
  const env = await runCli([params.platform, 'auth', 'login', '--method', 'sms', '--code', code, '--quiet'])
  return env?.data || { ok: true }
}

/** 退出登录（对应原 /login/logout） */
export async function loginLogout(platform: string): Promise<any> {
  assertPlatform(platform)
  const listed = await runCli([platform, 'auth', 'list', '--quiet'])
  const current = (Array.isArray(listed?.data) ? listed.data : []).find((a: any) => a?.current)
  if (current?.account) {
    await runCli([platform, 'auth', 'logout', '-a', current.account, '--quiet'])
  }
  return { ok: true }
}

const qrcodeBusy = new Map<string, number>()

/** 开始扫码登录：后台跑上游登录流程，前台等二维码落盘后返回（对应原 /login/start 的 qrcode 分支） */
export async function loginStartQrcode(platform: string): Promise<any> {
  assertPlatform(platform)
  const busyUntil = qrcodeBusy.get(platform) || 0
  if (Date.now() < busyUntil) throw new ApiError(409, '已有一次扫码登录在进行中，请先完成或等待它结束')
  qrcodeBusy.set(platform, Date.now() + 3 * 60_000)

  // 上游 authLogin 内部轮询扫码最长 180s，必须后台化，不能让 HTTP 请求挂满 3 分钟。
  // 超时给到 4 分钟：扫码流程本身就要跑很久，默认 120s 会把它误判为超时并拖住采集队列。
  void runCli([platform, 'auth', 'login', '--method', 'qrcode', '--quiet'], { timeoutMs: 240_000 })
    .catch(() => {})
    .finally(() => qrcodeBusy.delete(platform))

  const png = path.join(crawlHome(), 'cache', platform, 'qrcode.png')
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 1500))
    if (existsSync(png)) {
      return {
        mode: 'qrcode',
        pngUrl: `/api/growth/trends/login/qrcode.png?platform=${encodeURIComponent(platform)}`,
        hint: `请用「${LABELS[platform]}」App 扫码并确认，页面会自动检测登录结果`,
      }
    }
  }
  return { mode: 'pending', pngUrl: `/api/growth/trends/login/qrcode.png?platform=${encodeURIComponent(platform)}` }
}

/** 读取扫码登录二维码 PNG（对应原 /login/qrcode.png） */
export async function qrcodePng(platform: string): Promise<Buffer> {
  assertPlatform(platform)
  const png = path.join(crawlHome(), 'cache', platform, 'qrcode.png')
  if (!existsSync(png)) throw new ApiError(404, '二维码还没生成，请先点击「开始扫码登录」')
  return readFileSync(png)
}

/**
 * 关键词搜作品的可选筛选。抖音 / 小红书的上游 `item search` 支持排序、时间窗、类型，
 * 直接下推给平台（比拉到本地再排序准得多）；快手没有这些筛选，只在本地排。
 */
export interface ItemSearchOptions {
  /** popular=最热 / latest=最新 / general=综合；小红书另支持 comments / collects */
  sort?: 'general' | 'popular' | 'latest' | 'comments' | 'collects'
  /** all / day / week / half_year（按平台发布时间） */
  time?: 'all' | 'day' | 'week' | 'half_year'
  /** all / video / image；找爆款视频默认 video */
  type?: 'all' | 'video' | 'image'
  /** 条数，默认取管理端「每次搜索条数」配置 */
  limit?: number
}

/** 平台 → 上游支持的筛选参数；不在表里的一律不下推，避免 CLI 报未知参数 */
const SEARCH_FILTER_SUPPORT: Record<string, Array<keyof ItemSearchOptions>> = {
  douyin: ['sort', 'time', 'type'],
  xhs: ['sort', 'time', 'type'],
}
const SEARCH_SORT_VALUES: Record<string, string[]> = {
  douyin: ['general', 'popular', 'latest'],
  xhs: ['general', 'latest', 'popular', 'comments', 'collects'],
}

/** 关键词搜索（对应原 /search）：返回归一化后的 Item 数组（stats.views / author.name / created_at） */
export async function searchRaw(platform: string, keyword: string, opts: ItemSearchOptions = {}): Promise<any[]> {
  assertPlatform(platform)
  if (!keyword.trim()) throw new ApiError(400, 'missing keyword')
  const limit = opts.limit && opts.limit > 0 ? Math.min(opts.limit, 100) : runtime.searchLimit
  const args = [platform, 'item', 'search', keyword, '--limit', String(limit), '--quiet']
  const supported = SEARCH_FILTER_SUPPORT[platform] || []
  if (opts.sort && supported.includes('sort')) {
    // 平台不支持的排序值不下推（例如抖音没有 comments 排序），退回综合
    const value = (SEARCH_SORT_VALUES[platform] || []).includes(opts.sort) ? opts.sort : 'general'
    args.push('--sort', value)
  }
  if (opts.time && opts.time !== 'all' && supported.includes('time')) args.push('--time', opts.time)
  if (opts.type && opts.type !== 'all' && supported.includes('type')) args.push('--type', opts.type)
  const env = await runCli(args)
  const rows = Array.isArray(env?.data) ? env.data : []
  return rows.filter((row: any) => row && typeof row === 'object' && !Array.isArray(row) && row.ok !== true)
}
