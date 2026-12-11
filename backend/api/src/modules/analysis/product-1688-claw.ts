
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ApiError } from '../../response.js'
import { currentUserId, tenantDirNameOf, tenantRoot } from '../../tenant.js'
import { publicUrl, requireStoredPath, isStoredImageUrl } from '../../storage.js'
import { safeFetch } from '../../security.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// backend/api/src/services -> backend/
const BACKEND_ROOT = path.resolve(HERE, '../../../..')
const CLAW_ROOT = path.resolve(process.env.CLAW_1688_DIR || path.join(BACKEND_ROOT, 'services', '1688-claw'))
const CLI_ENTRY = path.join(CLAW_ROOT, 'apps', 'cli', 'dist', 'cli.js')

const INSTALL_HINT = 'bash backend/services/1688-claw/install.sh'
const NODE_BIN = process.env.NODE_BIN || process.execPath

/** 深采每个商品要 3-5s + 6-10s 随机延迟，--max 给大就必然超时，这里卡住上限 */
const MAX_ITEMS = 20
const SEARCH_TIMEOUT_MS = Number(process.env.CLAW_1688_TIMEOUT_MS || 8 * 60 * 1000)

/**
 * 采集根目录：默认按租户隔离。
 *
 * - BB1688_HOME 支持 {tenant} 占位：如 /mnt/1688/{tenant}，仍然一人一目录；
 * - 只有显式设置 BB1688_SINGLE_TENANT=1 才允许全局共享 BB1688_HOME（单租户部署）；
 * - 否则忽略全局 BB1688_HOME，避免多租户共用同一份 cookie/登录态。
 */
export function clawHome(userId?: string): string {
  const explicit = String(process.env.BB1688_HOME || '').trim()
  if (explicit && process.env.BB1688_SINGLE_TENANT === '1') return path.resolve(explicit)
  if (explicit && explicit.includes('{tenant}')) {
    return path.resolve(explicit.replace(/\{tenant\}/g, tenantDirNameOf(userId || currentUserId())))
  }
  if (explicit) {
    // 旧部署可能只配了一个全局目录；不静默继续共享，改用租户目录并留日志提醒迁移。
    console.warn('[1688] 已忽略全局 BB1688_HOME：多租户下会共享登录态。单租户请显式设置 BB1688_SINGLE_TENANT=1')
  }
  return path.join(tenantRoot(userId || currentUserId()), 'bb1688-home')
}

/** profile 只允许单段名，挡住 ../../<其他租户>/bb1688-home 这类登录态目录穿越。 */
export function normalizeClawProfileName(raw: unknown): string | undefined {
  const name = String(raw ?? '').trim()
  if (!name) return undefined
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
    throw new ApiError(400, 'profile 名称不合法，只允许字母、数字、下划线和短横线')
  }
  return name
}

export interface ClawProfile {
  name: string
  loggedIn: boolean
  /** 有进程正在用这个 profile（.lock 存在）——前端据此禁用重复触发 */
  locked: boolean
  memberId?: string
  nick?: string
  loggedInAt?: string
  lastVerifiedAt?: string
}

/**
 * 运行事件（内存环形缓冲，最近 50 条）。
 *
 * 为什么不建表：采集失败是高频、低价值、可自愈的事件（登录过期、风控、限流），
 * 落库会让租户库变成日志坟场；但「管理端要能看见报警」是硬需求。
 * 折中做法是留最近 N 条在内存 + 对严重事件打固定前缀日志（[ALERT:1688]），
 * 由现有日志采集去捞；status 接口再把这些事件回给管理端展示。
 */
export interface ClawEvent {
  at: string
  level: 'warn' | 'error'
  code: number
  message: string
}

const CLAW_EVENTS: ClawEvent[] = []
const CLAW_EVENT_MAX = 50
/** 告警日志去重：message → 上次打印时间，避免同一故障刷满日志 */
const CLAW_ALERT_PRINTED = new Map<string, number>()
const ALERT_DEDUPE_MS = 10 * 60 * 1000

/** 401 登录失效 / 429 风控限流 / 503 环境缺失：这三种必须吵醒人，其余只记录 */
const ALERT_CODES = new Set([401, 429, 503])

export function recordClawEvent(code: number, message: string): void {
  const level: ClawEvent['level'] = ALERT_CODES.has(code) ? 'error' : 'warn'
  const event: ClawEvent = { at: new Date().toISOString(), level, code, message: message.slice(0, 300) }
  CLAW_EVENTS.unshift(event)
  if (CLAW_EVENTS.length > CLAW_EVENT_MAX) CLAW_EVENTS.length = CLAW_EVENT_MAX
  if (ALERT_CODES.has(code)) {
    // 同一个错误 10 分钟内只吵一次：登录态失效会被多个入口（面板刷新、抓链接）反复读到，
    // 每读一次打一行日志，看日志的人会误以为后台在不停地请求 1688
    const dup = CLAW_ALERT_PRINTED.get(event.message)
    if (!dup || Date.now() - dup > ALERT_DEDUPE_MS) {
      CLAW_ALERT_PRINTED.set(event.message, Date.now())
      console.error(`[ALERT:1688] code=${code} ${event.message}`)
    }
  }
}

export function recentClawEvents(limit = 10): ClawEvent[] {
  return CLAW_EVENTS.slice(0, Math.max(1, limit))
}

export interface ClawAvailability {
  available: boolean
  /** CLI 构建产物是否存在 */
  built: boolean
  /** 是否至少有一个已登录 profile */
  loggedIn: boolean
  home: string
  profiles: ClawProfile[]
  chromium: string
  /** 最近的失败事件，管理端用来展示报警 */
  recent?: ClawEvent[]
  message: string
  hint: string
}

/**
 * 锁文件只是「有人正在用这个 profile」的提示。上游用 proper-lockfile，
 * 持锁期间会持续刷新 mtime；进程被强杀后文件会残留，纯看存在性会永远显示
 * 「采集中」。所以超过 90s 没刷新就当作陈旧锁。
 */
const CLAW_LOCK_STALE_MS = 90_000

function isLockHeld(lockPath: string): boolean {
  try {
    return Date.now() - statSync(lockPath).mtimeMs < CLAW_LOCK_STALE_MS
  } catch {
    return false
  }
}

/**
 * 列出本地 profile 与其登录态。
 * 上游布局：default profile 直接落在 home 根（home/state.json），
 * 其余在 home/profiles/<name>/state.json —— 两种都要扫，漏一个就误报未登录。
 * 注意 profiles/<name> 同时也是 Chromium 的 user-data-dir，浏览器跑过就会建目录，
 * 没有 state.json 的目录不能当成 profile，否则列表里会出现一堆同名空号。
 */
export function listClawProfiles(home: string): ClawProfile[] {
  const read = (name: string, statePath: string, lockPath: string): ClawProfile => {
    const locked = isLockHeld(lockPath)
    try {
      const raw = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>
      const memberId = raw.memberId ? String(raw.memberId) : undefined
      return {
        name,
        loggedIn: Boolean(memberId),
        locked,
        memberId,
        nick: raw.nick ? String(raw.nick) : undefined,
        loggedInAt: raw.loggedInAt ? String(raw.loggedInAt) : undefined,
        lastVerifiedAt: raw.lastVerifiedAt ? String(raw.lastVerifiedAt) : undefined,
      }
    } catch {
      return { name, loggedIn: false, locked }
    }
  }

  // default 的运行目录是 home 根，具名 profile 在 home/profiles/<name>/
  const out: ClawProfile[] = [read('default', path.join(home, 'state.json'), path.join(home, '.lock'))]
  try {
    for (const entry of readdirSync(path.join(home, 'profiles'), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const dir = path.join(home, 'profiles', entry.name)
      const statePath = path.join(dir, 'state.json')
      if (!existsSync(statePath)) continue
      out.push(read(entry.name, statePath, path.join(dir, '.lock')))
    }
  } catch {
    // 目录还不存在：只有 default
  }
  return out
}

/**
 * 浏览器是否可用。
 * 直接问 playwright 它期望哪个可执行文件，而不是看缓存目录里有没有 chromium-*
 * —— 缓存里常留着别的版本装的 revision，按目录名判断会假阳性（实测踩过）。
 * 走子进程而不是 import：playwright 是子项目的依赖，不在本服务的依赖树里。
 */
function probeChromium(): string {
  try {
    const res = spawnSync(
      NODE_BIN,
      ['-e', "try{const{chromium}=require('playwright');process.stdout.write(chromium.executablePath()||'')}catch{}"],
      { cwd: CLAW_ROOT, timeout: 10_000, encoding: 'utf8' },
    )
    const exe = (res.stdout || '').trim()
    if (exe && existsSync(exe)) return exe
    return ''
  } catch {
    return ''
  }
}

let availabilityCache: { at: number; key: string; value: ClawAvailability } | null = null
const AVAILABILITY_TTL_MS = 30_000

/**
 * 真·登录校验结果（whoami）。
 *
 * state.json 只记「哪一天扫过码」，cookie 过期它照样写着 memberId —— 页面因此显示
 * 「已就绪 · 复杂的人生i」，实际采集却拿到验证码页。whoami 是一次真实请求（约 0.7s），
 * 用它兜这个谎：查过一次就把结论缓存起来，失效结论保留 10 分钟，避免反复 spawn。
 */
const sessionChecks = new Map<string, { at: number; ok: boolean; who: string }>()
/** 成功态缓存 10 分钟：whoami 要起 chromium 真连一次 1688，问得太勤本身就是风控信号 */
const SESSION_OK_TTL_MS = 10 * 60 * 1000
const SESSION_BAD_TTL_MS = 10 * 60 * 1000

/**
 * 扫码登录会话（按 home）。
 *
 * 必须在 `verifyClawSession` 里能被读到，否则会出现这个连锁：
 * 用户扫完码 → 登录进程退出、state.json 刚写完 → 前端 3 秒一次的轮询立刻 spawn 一个
 * whoami → 两个 chromium 抢同一个 profile 目录，后起的那个读到的是「还没落盘的新 cookie」
 * 之前的旧库，退出时又把自己的空视图写回去 —— 结果 cookie 被覆盖成空，
 * 页面停在「未登录」，而且这次扫码等于白扫了。
 */
const loginInFlight = new Map<string, Promise<ClawLoginResult>>()
/** 登录会话结束时间：结束后留一段静默期再允许 whoami 打开 profile */
const loginFinishedAt = new Map<string, number>()
const LOGIN_VERIFY_GRACE_MS = 20_000

/** 可用性探测，结果缓存 30 秒：登录态与构建产物不会秒变，但每次都 spawn 会白等 */
export function detectClawAvailability(userId?: string): ClawAvailability {
  const home = clawHome(userId)
  const now = Date.now()
  if (availabilityCache && availabilityCache.key === home && now - availabilityCache.at < AVAILABILITY_TTL_MS) {
    return availabilityCache.value
  }

  const built = existsSync(CLI_ENTRY)
  const profiles = built ? listClawProfiles(home) : []
  const session = sessionChecks.get(home)
  // whoami 已判定失效：state.json 说登录了也不算数（cookie 过期是最常见的坑）
  const sessionBad = !!session && !session.ok && now - session.at < SESSION_BAD_TTL_MS
  const loggedIn = !sessionBad && profiles.some((p) => p.loggedIn)
  const chromium = built ? probeChromium() : ''

  let value: ClawAvailability
  if (!built) {
    value = {
      available: false,
      built: false,
      loggedIn: false,
      home,
      profiles: [],
      chromium: '',
      message: `1688 采集未安装（找不到 ${CLI_ENTRY}）`,
      hint: `在部署机器执行 ${INSTALL_HINT}`,
    }
  } else if (!chromium) {
    value = {
      available: false,
      built: true,
      loggedIn,
      home,
      profiles,
      chromium: '',
      message: '浏览器缺失：当前 playwright 版本要求的 Chromium 未安装',
      hint: '在 backend/services/1688-claw 执行 npx playwright install chromium，或安装 Google Chrome',
    }
  } else if (!loggedIn) {
    value = {
      available: false,
      built: true,
      loggedIn: false,
      home,
      profiles,
      chromium,
      message: sessionBad
        ? `1688 登录已失效（${session?.who || '原账号'}）：本机还留着扫码记录，但 1688 已经要求重新验证，采集只会拿到验证码页`
        : '未登录 1688 账号，采集命令会直接返回 Session expired',
      hint: '到「设置 → 1688 选品登录 → 扫码登录」，用 1688/淘宝 App 扫一次即可；登录态只存在本机',
    }
  } else {
    value = {
      available: true,
      built: true,
      loggedIn: true,
      home,
      profiles,
      chromium,
      message: `就绪（${profiles.filter((p) => p.loggedIn).map((p) => p.nick || p.memberId).join(' / ')}）`,
      hint: '',
    }
  }

  value.recent = recentClawEvents()
  availabilityCache = { at: now, key: home, value }
  return value
}

/** 清缓存：登录成功后必须清，否则前端还得等 30 秒才看到「已登录」 */
export function invalidateClawAvailability(): void {
  availabilityCache = null
}

/** 上游偶尔不释放 .lock.lock（whoami 这种只读命令尤其明显），留着会让下一次采集 LOCK_BUSY */
function sweepClawLock(home: string): void {
  const dirs = [home]
  try {
    for (const name of readdirSync(path.join(home, 'profiles'))) dirs.push(path.join(home, 'profiles', name))
  } catch {
    /* 只有默认 profile */
  }
  for (const dir of dirs) {
    try {
      rmSync(path.join(dir, '.lock.lock'), { recursive: true, force: true })
    } catch {
      /* 没有锁或删不掉：交给上游自己处理 */
    }
  }
}

export interface ClawSessionCheck {
  /** 是否真的问了 1688（有采集在跑时会跳过，不阻塞队列） */
  checked: boolean
  ok: boolean
  who: string
  checkedAt: number
}

/**
 * 问一次 1688「这个 profile 还认不认」。
 *
 * 只在需要判断登录态的地方调用（状态接口 / 采集被跳到验证码页时）：
 * - 同一个 home 的命令是串行队列，采集正在跑时直接跳过，绝不让状态页卡在队列后面
 * - 结论缓存：有效 2 分钟、失效 10 分钟
 * - whoami 结束后顺手清掉它留下的锁，否则下一轮采集会 LOCK_BUSY
 */
export async function verifyClawSession(userId?: string, force = false): Promise<ClawSessionCheck> {
  const home = clawHome(userId)
  const now = Date.now()
  const hit = sessionChecks.get(home)
  if (!force && hit && now - hit.at < (hit.ok ? SESSION_OK_TTL_MS : SESSION_BAD_TTL_MS)) {
    return { checked: true, ok: hit.ok, who: hit.who, checkedAt: hit.at }
  }
  // 有进程正在用这个 profile：此刻问必然排队/锁冲突，直接放弃，沿用上次结论
  if (isLockHeld(path.join(home, '.lock.lock'))) {
    return { checked: false, ok: hit?.ok ?? true, who: hit?.who ?? '', checkedAt: hit?.at ?? 0 }
  }
  // 正在扫码 / 刚扫完：绝不能在这时候起第二个 chromium 去开同一个 profile，
  // 会把刚落盘的 cookie 覆盖成空（见 loginInFlight 的注释）。沿用缓存，没有缓存就按「有效」。
  if (loginInFlight.has(home) || now - (loginFinishedAt.get(home) ?? 0) < LOGIN_VERIFY_GRACE_MS) {
    return { checked: false, ok: hit?.ok ?? true, who: hit?.who ?? '', checkedAt: hit?.at ?? 0 }
  }
  const target = listClawProfiles(home).find((p) => p.loggedIn)
  try {
    const args = ['whoami']
    if (target && target.name && target.name !== 'default') args.push('--profile', target.name)
    const data = await runClaw<{ loggedIn?: boolean; nick?: string; memberId?: string }>(args, {
      userId,
      timeoutMs: 30_000,
    })
    const ok = Boolean(data?.loggedIn)
    const who = String(data?.nick || (data as any)?.memberId || target?.nick || target?.memberId || '')
    sessionChecks.set(home, { at: Date.now(), ok, who })
    if (!ok) recordClawEvent(401, `1688 登录态已失效${who ? `（${who}）` : ''}：采集会拿到验证码页，请重新扫码登录`)
    invalidateClawAvailability()
    return { checked: true, ok, who, checkedAt: Date.now() }
  } catch (error) {
    // 校验失败（超时/锁）不代表登录有效，但也不能据此把用户赶去重新扫码
    console.warn('[1688] 登录态校验失败：', error instanceof Error ? error.message : error)
    return { checked: false, ok: hit?.ok ?? true, who: hit?.who ?? '', checkedAt: hit?.at ?? 0 }
  } finally {
    sweepClawLock(home)
  }
}

/** 上游 --json-v2 的信封 */
interface ClawEnvelope<T> {
  ok: boolean
  cmd?: string | null
  requestId?: string | null
  durationMs?: number | null
  data?: T
  error?: { code: string; message: string; details?: Record<string, unknown> }
  warnings?: unknown
  artifactDir?: string
}

/**
 * 同一 BB1688_HOME 下的命令串行执行：上游对 profile 有文件锁，并发调用必然互相 LOCK_BUSY。
 * 队列按 home 分桶而不是全局一把 —— 全局队列会让租户 A 的长采集（几分钟）堵死租户 B，
 * 而不同租户的 home 本来就不同，锁也不共享，没理由互相等。
 */
const queues = new Map<string, Promise<unknown>>()

export interface ClawRunOptions {
  userId?: string
  timeoutMs?: number
}

/** 上游 proper-lockfile 的锁刷新间隔是 stale/2=150s，超过 3 分钟没刷新基本可以判定是残留 */
const CLAW_LOCK_REAP_MS = 3 * 60 * 1000

function isLockBusy(stdout: string, stderr: string): boolean {
  return /LOCK_BUSY|Another 1688 inline command/i.test(`${stdout}\n${stderr}`)
}

/**
 * 清理残留的采集锁（`.lock.lock` 目录），返回是否真的清掉了。
 * 只清「确实很久没被刷新」的，避免把正在跑的另一次采集的锁抢掉。
 */
function clearStaleClawLock(home: string): boolean {
  const dirs = [home]
  try {
    for (const name of readdirSync(path.join(home, 'profiles'))) {
      dirs.push(path.join(home, 'profiles', name))
    }
  } catch {
    /* 没有 profiles 目录：只有默认 profile */
  }
  let cleared = false
  for (const dir of dirs) {
    const lockDir = path.join(dir, '.lock.lock')
    try {
      if (Date.now() - statSync(lockDir).mtimeMs < CLAW_LOCK_REAP_MS) continue
      rmSync(lockDir, { recursive: true, force: true })
      cleared = true
    } catch {
      /* 没有锁或删不掉：交给上游自己的过期判定 */
    }
  }
  return cleared
}

/**
 * 正在跑的 CLI 子进程（按 home）。只用于「刷新二维码」时把已经死掉的扫码会话换掉 ——
 * 别的地方不要拿它做并发控制，runClaw 自身的队列已经保证同一 home 串行。
 */
const activeChildren = new Map<string, ReturnType<typeof spawn>>()

/**
 * 跑一次 CLI 并解析 JSON 信封。
 * stdout 只有信封（--json-v2 时日志走 stderr），但上游偶尔会在前面打提示，
 * 所以取最后一个能解析的 JSON 行，而不是整段 JSON.parse。
 */
export async function runClaw<T>(args: string[], opts: ClawRunOptions = {}): Promise<T> {
  const home = clawHome(opts.userId)
  const timeoutMs = opts.timeoutMs ?? SEARCH_TIMEOUT_MS
  const bins = [NODE_BIN, CLI_ENTRY, '--json-v2', ...args]

  const run = () =>
    new Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
      const child = spawn(bins[0], bins.slice(1), {
        cwd: CLAW_ROOT,
        env: { ...process.env, BB1688_HOME: home, BB1688_JSON_V2: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      activeChildren.set(home, child)
      let stdout = ''
      let stderr = ''
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        child.kill('SIGKILL')
      }, timeoutMs)
      child.stdout.on('data', (c: Buffer) => {
        // 深采结果可能有几百 KB，要限一下，避免异常输出把内存打满
        if (stdout.length < 16 * 1024 * 1024) stdout += c.toString('utf8')
      })
      child.stderr.on('data', (c: Buffer) => {
        if (stderr.length < 256 * 1024) stderr += c.toString('utf8')
      })
      child.on('error', (error) => {
        clearTimeout(timer)
        resolve({ code: -1, stdout, stderr: String(error.message), timedOut })
      })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (activeChildren.get(home) === child) activeChildren.delete(home)
        resolve({ code, stdout, stderr, timedOut })
      })
    })

  const task = (queues.get(home) ?? Promise.resolve()).then(run, run)
  queues.set(home, task)
  let result = await task
  // 队尾出清，避免长驻进程里 Map 无限增长
  if (queues.get(home) === task) queues.delete(home)

  // 进程被杀 / 容器重启会让上游的 proper-lockfile 锁目录（<home>/.lock.lock）留下来，
  // 之后每次采集都在 2ms 内报 LOCK_BUSY。上游自己只在锁「超过 5 分钟」才认作过期，
  // 用户等不了那么久：这里在确证锁目录已经很久没被刷新（>3 分钟）时清掉重跑一次。
  if (!result.timedOut && isLockBusy(result.stdout, result.stderr)) {
    if (clearStaleClawLock(home)) {
      recordClawEvent(409, '检测到 1688 采集残留锁，已自动清理并重试')
      result = await run()
    }
  }

  if (result.timedOut) {
    recordClawEvent(504, `采集超时（${Math.round(timeoutMs / 1000)}s）`)
    throw new ApiError(504, `1688 采集超时（${Math.round(timeoutMs / 1000)}s）。深采每个商品约 10-15s，先用较小的采集数量重试`)
  }

  const output = parseOutput<T>(result.stdout)

  // 上游有两套输出协议，必须都认：
  //  - emit() 走的命令（whoami/profile/debug）在 --json-v2 下给 {ok, cmd, requestId, data}
  //  - source 系列（keyword/image/offers/similar）走 cli.ts#runCollection，
  //    直接 process.stdout.write(JSON.stringify(data))，**绕过 emit、没有信封**。
  // 只认信封的话，采集成功反而会被判成失败，这是之前埋着的坑。
  if (output.kind === 'envelope') {
    if (output.envelope.ok) return output.envelope.data as T
    const mapped = mapClawError(output.envelope.error ?? { code: 'CLAW_FAILED', message: '采集失败' })
    recordClawEvent(mapped.code, mapped.message)
    throw mapped
  }
  if (output.kind === 'data') return output.value

  // 没有任何 JSON（未登录/风控这类是纯文本 error: 写 stderr，退出码带语义）
  const mapped = mapClawError({
    code: EXIT_CODE_CODES[result.code ?? -1] ?? 'CLAW_FAILED',
    message: stderrMessage(result.stderr) || stderrMessage(result.stdout) || '采集失败',
  })
  recordClawEvent(mapped.code, mapped.message)
  throw mapped
}

/** 上游 CliError.exitCode 语义（errors.ts + 各命令 new CliError 的首参） */
const EXIT_CODE_CODES: Record<number, string> = {
  2: 'BAD_INPUT',
  3: 'NOT_LOGGED_IN',
  4: 'RISK_CONTROL',
  6: 'DOCTOR_FAILED',
  9: 'NETWORK_ERROR',
  130: 'CANCELED',
}

type ClawOutput<T> =
  | { kind: 'envelope'; envelope: ClawEnvelope<T> }
  | { kind: 'data'; value: T }
  | { kind: 'none' }

/**
 * 区分「信封」和「裸数据」。
 * 判据是 cmd/requestId 字段是否存在（makeEnvelope 必定写入，值可以是 null）；
 * 只凭 ok 字段会误判 doctor 这类自带 ok 的裸输出。
 */
function parseOutput<T>(stdout: string): ClawOutput<T> {
  const text = stdout.trim()
  if (!text) return { kind: 'none' }
  const candidates = [text, ...text.split('\n').filter((l) => l.trim().startsWith('{')).reverse()]
  for (const candidate of candidates) {
    const parsed = tryParse<Record<string, unknown>>(candidate)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue
    if ('ok' in parsed && ('cmd' in parsed || 'requestId' in parsed)) {
      return { kind: 'envelope', envelope: parsed as unknown as ClawEnvelope<T> }
    }
    return { kind: 'data', value: parsed as T }
  }
  return { kind: 'none' }
}

/** 从 stderr 里捞上游的 `error: xxx` 行；没有就取最后几行，别把整段日志塞进报错 */
function stderrMessage(stderr: string): string {
  const lines = stderr.split('\n').map((l) => l.trim()).filter(Boolean)
  if (!lines.length) return ''
  const errLine = [...lines].reverse().find((l) => /^error:/i.test(l))
  if (errLine) return errLine.replace(/^error:\s*/i, '').slice(0, 500)
  return lines.slice(-3).join(' ').slice(0, 500)
}

function tryParse<T>(input: string): T | null {
  try {
    return JSON.parse(input) as T
  } catch {
    return null
  }
}

/**
 * 把上游错误码翻成人话并带上处理动作。
 * 登录失效和风控必须分开：前者用户扫个码就好，后者要停下来等，不能一直重试。
 */
/**
 * 上游几条固定英文报错翻成人话。
 * `All requested products failed after retry and fallback-account attempts.` 这类是
 * 采集器内部的 playbook 收尾语，原样抛给用户只会得到一句「看起来像技术问题」的英文。
 */
const CLAW_MESSAGE_ZH: Array<[RegExp, string]> = [
  [/All requested products failed[^.]*\.?/i, '所有商品都没抓到（详情页被风控或登录态失效）'],
  [/fallback-account/i, '备用账号也失败'],
]

function humanizeClawMessage(message: string): string {
  let out = message
  for (const [re, zh] of CLAW_MESSAGE_ZH) out = out.replace(re, zh)
  return out.replace(/\s+/g, ' ').trim()
}

function mapClawError(error: { code: string; message: string }): ApiError {
  const code = String(error.code || '').toUpperCase()
  const message = humanizeClawMessage(String(error.message || ''))
  if (code === 'NOT_LOGGED_IN' || /session expired/i.test(message)) {
    return new ApiError(401, '1688 登录态已失效，请在管理端重新扫码登录')
  }
  if (code === 'LOCK_BUSY' || /another 1688 inline command/i.test(message)) {
    return new ApiError(
      409,
      '这个 1688 账号正在被另一个采集任务占用：多半是上一次采集没正常退出，锁还没释放。请等 1-3 分钟再试（残留锁会自动过期），或重启采集服务立即释放',
    )
  }
  if (code === 'CHROMIUM_MISSING') {
    return new ApiError(503, '1688 采集缺少浏览器：执行 npx playwright install chromium')
  }
  if (code === 'RISK_CONTROL' || /risk|验证码|滑块|captcha/i.test(`${code}${message}`)) {
    return new ApiError(429, `1688 触发风控（${message || code}）。需要人工处理，不要连续重试，否则账号会被限流`)
  }
  if (code === 'RATE_LIMITED' || /rate.?limit/i.test(message)) {
    return new ApiError(429, `1688 限流：${message || '请求过快'}，请降低采集频率`)
  }
  if (code === 'NETWORK_ERROR') return new ApiError(502, `1688 网络异常：${message || '连接超时'}`)
  if (code === 'CANCELED') return new ApiError(499, `1688 采集已取消：${message || '浏览器被关闭'}`)
  if (code === 'BAD_INPUT') return new ApiError(400, message)
  return new ApiError(502, `1688 采集失败：${message || code}`)
}

// ---------- 业务入口 ----------

/**
 * 上游深采结果（offers.ts#OfferResult）。
 * 注意没有 soldCount / shopName / commission —— 页面不采，别在这里臆造。
 */
interface RawOfferDetail {
  offerId: string
  title: string
  url: string
  categoryPathZh: string[]
  priceRange: string | null
  priceMin: number | null
  priceMax: number | null
  unitName: string | null
  minOrderQty: number | null
  mixOrderQty: number | null
  priceTiers: Array<{ minQty: number; price: number }>
  detailUrl: string | null
  attributes: Array<{ name: string; value: string }>
  /** 件重尺，卖家没填时为空数组 */
  packageInfo?: Array<{ skuId?: string; weightKg?: number | null; lengthCm?: number | null; widthCm?: number | null; heightCm?: number | null }>
  options: Array<{ prop: string; values: Array<{ name: string; imageUrl: string | null }> }>
  skus: Array<{ skuId: string; specs: string; price: number | null; multiPrice: number | null; image: string | null }>
  mainImage: string | null
  images: string[]
}

/** offers.ts#OfferBatchResult */
interface RawBatch {
  mode: 'offers'
  total: number
  success: number
  failed: number
  offerIds: string[]
  offers: RawOfferDetail[]
  failures: Array<{ offerId: string; code: string; message: string; attempts?: number; profilesTried?: string[] }>
}

/**
 * 上游 client.ts#CollectedSourcingRun —— **所有 source 子命令的统一返回**。
 * keyword / image / similar / offers 四个都长这样：detail 全在 details.offers 里，
 * 没有顶层 offers 数组。按 {offers, details} 去解析会拿到空列表（踩过）。
 */
interface RawSourcingRun {
  mode: 'keyword' | 'image' | 'similar' | 'offers'
  query: string | null
  imagePath: string | null
  details: RawBatch
  filtering?: Record<string, unknown>
}

export interface ClawProduct {
  id: string
  title: string
  url: string
  detailUrl: string
  /** 展示用地址：落盘后是本站 /files/...，落盘失败才回退成 1688 CDN 原链 */
  image: string
  /** 1688 原始主图地址（CDN 有 Referer 防盗链，只做留痕，不直接给浏览器用） */
  imageRemote?: string
  /** 本地镜像图的相对路径（1688-collected/images/xxx.jpg），入库只存这个 */
  imageRel?: string
  priceMin: number | null
  priceMax: number | null
  priceText: string
  unit: string
  minOrderQty: number | null
  mixOrderQty: number | null
  priceTiers: Array<{ minQty: number; price: number }>
  skus: Array<{ skuId: string; specs: string; price: number | null; image: string }>
  options: Array<{ prop: string; values: string[] }>
  attributes: Array<{ name: string; value: string }>
  categoryPath: string[]
  /** 件重尺（物流估算用），多为空 */
  packageInfo: Array<{ skuId?: string; weightKg?: number | null; lengthCm?: number | null; widthCm?: number | null; heightCm?: number | null }>
  /** 平台固定：1688 页面不公开佣金 */
  commissionRate: null
  /** 上游没有采销量，留空而不是造一个 0 */
  soldCount: null
}

export interface ClawFailure {
  offerId: string
  code: string
  message: string
}

/** 深采结果直接转成前端结构：这里没有「列表兜底」，因为上游只回传深采结果 */
function canonicalOfferUrl(id: string): string {
  return /^\d+$/.test(id) ? `https://detail.1688.com/offer/${id}.html` : ''
}

function toProduct(detail: RawOfferDetail): ClawProduct {
  return {
    id: String(detail.offerId),
    title: detail.title || '',
    url: detail.url || '',
    // 上游深采回的 detailUrl 是 itemcdn.tmall.com/1688offer/... 这类 CDN 别名，
    // 桌面直接打开不稳定；用商品 ID 拼标准详情页更可靠
    detailUrl: canonicalOfferUrl(String(detail.offerId)) || detail.detailUrl || detail.url || '',
    image: detail.mainImage || detail.images?.[0] || '',
    priceMin: detail.priceMin,
    priceMax: detail.priceMax,
    priceText: detail.priceRange || (detail.priceMin != null ? String(detail.priceMin) : ''),
    unit: detail.unitName || '',
    minOrderQty: detail.minOrderQty ?? null,
    mixOrderQty: detail.mixOrderQty ?? null,
    priceTiers: detail.priceTiers ?? [],
    skus: (detail.skus ?? []).map((s) => ({
      skuId: s.skuId,
      specs: s.specs,
      price: s.price,
      image: s.image || '',
    })),
    options: (detail.options ?? []).map((o) => ({ prop: o.prop, values: o.values.map((v) => v.name) })),
    attributes: detail.attributes ?? [],
    categoryPath: detail.categoryPathZh ?? [],
    packageInfo: detail.packageInfo ?? [],
    commissionRate: null,
    soldCount: null,
  }
}

export interface ClawSearchInput {
  keyword: string
  max?: number
  sort?: 'relevance' | 'price-asc' | 'price-desc'
  priceMin?: number
  priceMax?: number
  skuMax?: number
  /** 主账号 profile，不传则由上游用 default */
  profile?: string
  /**
   * 备账号 profile。上游只在**非安全类**失败时换号（每个账号最多 3 次）：
   * 登录失效 / 风控 / 验证码 / 限流属于 isSafetyStop，直接失败不换号
   * —— 这是上游刻意的设计，换号绕限制只会把两个号一起打废。
   */
  fallbackProfile?: string
  /** 风控时打开真实浏览器窗口人工过滑块；无 GUI 的环境传了也没用 */
  headed?: boolean
  userId?: string
}

/** 以图搜：本地路径 / 公网 URL / base64 三选一（前端选图走 base64，不用操心外网可达性） */
export interface ClawImageSearchInput extends ClawRunAccountOptions {
  imagePath?: string
  imageUrl?: string
  /** 形如 data:image/png;base64,xxx 或裸 base64 */
  imageBase64?: string
  max?: number
}

/** 官方相似款：给一个种子 offerId */
export interface ClawSimilarInput extends ClawRunAccountOptions {
  offerId: string
  max?: number
}

export interface ClawRunAccountOptions {
  userId?: string
  profile?: string
  fallbackProfile?: string
  headed?: boolean
}

export interface ClawSearchResult {
  items: ClawProduct[]
  note: string
  /** keyword / image / similar / offers，前端据此显示来源 */
  mode: string
  /** 搜索词或种子 ID */
  query: string
  /** 部分商品深采失败时带上原因，不静默吞掉 */
  failures: ClawFailure[]
  /** 本地落盘批次 ID（success 时一定有；前端据此引用历史批次） */
  runId?: string
}

/** 未就绪就早点报错，别让用户等 8 分钟才发现没登录 */
function requireReady(userId?: string): void {
  const availability = detectClawAvailability(userId)
  if (!availability.available) {
    throw new ApiError(503, availability.hint ? `${availability.message}。${availability.hint}` : availability.message)
  }
}

/**
 * 跑一个 source 子命令并统一成 ClawSearchResult。
 * 上游四个子命令返回同一种 CollectedSourcingRun，深采结果都在 details.offers 里，
 * 所以这里只有一条解析路径 —— 不要再按「列表 + 详情」两段拼。
 */
async function runSource(args: string[], opts: ClawRunAccountOptions & { label: string; query: string }): Promise<ClawSearchResult> {
  const run = await runClaw<RawSourcingRun>(args, { userId: opts.userId })
  const batch = run?.details
  const items = (Array.isArray(batch?.offers) ? batch!.offers : []).map(toProduct)
  const failures = (batch?.failures ?? []).map((f) => ({
    offerId: String(f.offerId),
    code: String(f.code || 'DEEP_COLLECT_FAILED'),
    message: String(f.message || ''),
  }))

  if (!items.length) {
    // 上游 requireCollectedOffer 正常会先抛错，走到这里说明结构变了
    throw new ApiError(502, `1688 ${opts.label}没有返回可用商品（返回结构可能已变更，核对 details.offers）`)
  }

  const tail = failures.length ? `，${failures.length} 个商品深采失败（${failures[0].code}）` : ''
  const result: ClawSearchResult = {
    items,
    mode: String(run?.mode || ''),
    query: opts.query,
    failures,
    note: `1688 ${opts.label}采到 ${items.length} 个商品${tail}`,
  }
  // 落盘失败不影响这次采集的结果展示，只在 note 里提一句
  const saved = await persistCollectedRun(result, opts.userId)
  return saved ?? result
}

/** 一个租户的采集落盘根目录：数据 + 主图都在这里，和登录态（BB1688_HOME）分开存 */
export function collectedDir(userId?: string): string {
  return path.join(tenantRoot(userId || currentUserId()), '1688-collected')
}

/** 只留最近 30 批，采集是高频动作，无限堆会吃掉租户盘 */
const COLLECTED_RUNS_KEEP = 30
const MIRROR_IMAGE_MAX_BYTES = 8 * 1024 * 1024

const EXT_BY_TYPE: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
}

/**
 * 把 1688 主图镜像到本地。
 * 必须带空 Referer 且不能带站点 Referer —— cbu01.alicdn.com 只放行空 Referer 和 localhost，
 * 用 127.0.0.1 / 局域网 IP / 线上域名打开平台时，浏览器直连图床一律 403。
 * 落本地后既不受防盗链影响，也不会因为 1688 下架 / 链接过期变成死图。
 */
async function mirrorOfferImage(
  url: string,
  offerId: string,
  userId: string,
): Promise<{ imageRel?: string }> {
  if (!/^https?:\/\//i.test(url)) return {}
  try {
    // 图片地址来自被采集页面 DOM（第三方可写），必须走出站校验：
    // 裸 fetch 会让恶意商品页把服务端引向内网图片地址
    const res = await safeFetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'image/*,*/*;q=0.8' },
      signal: AbortSignal.timeout(12000),
    })
    if (!res.ok) return {}
    const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
    const ext = EXT_BY_TYPE[type] || 'jpg'
    const buf = Buffer.from(await res.arrayBuffer())
    if (!buf.length || buf.length > MIRROR_IMAGE_MAX_BYTES) return {}
    const rel = path.posix.join('1688-collected', 'images', `${offerId}.${ext}`)
    const dest = path.join(tenantRoot(userId), rel)
    mkdirSync(path.dirname(dest), { recursive: true })
    writeFileSync(dest, buf)
    return { imageRel: rel }
  } catch {
    // 图床挂了不该让整次采集失败：不回 rel，前端按原链渲染并带 error 兜底
    return {}
  }
}

/**
 * 本地图片 -> 可访问 URL。
 * 库里/文件里只存相对路径（相对路径不会过期），读的时候现签一次：
 * 签名链接带 exp，存死了第二天就全变成「无效的文件链接」。
 */
function localImageUrl(rel?: string): string {
  if (!rel) return ''
  try {
    return publicUrl(rel)
  } catch {
    return ''
  }
}

/** 出参前把本地图路径换成签名链接；没镜像成功就保留原 CDN 链 */
function hydrateItemImage<T extends ClawProduct>(item: T): T {
  const local = localImageUrl(item.imageRel)
  return local ? { ...item, image: local } : item
}

/**
 * 采集结果落盘：<tenantsDir>/<uid>/1688-collected/runs/<runId>.json。
 * 落盘而不是存表的原因——采集结果是「选品过程的快照」，字段随上游变化、体积大（SKU/属性几百行），
 * 塞进业务表会把商品库搞脏；但用户要求「采到的数据要在本地留着」，所以按批次存文件，
 * 采集历史里可以原样重新载入，不用再跑一遍浏览器。
 */
async function persistCollectedRun(
  result: ClawSearchResult,
  userId?: string,
): Promise<ClawSearchResult | null> {
  let uid: string
  try {
    uid = userId || currentUserId()
  } catch {
    // 没有租户上下文（例如运维手工调 CLI）就不落盘，别把数据写到别人目录
    return null
  }
  try {
    const dir = collectedDir(uid)
    const runsDir = path.join(dir, 'runs')
    mkdirSync(runsDir, { recursive: true })
    const at = new Date()
    const runId = `${at.toISOString().replace(/[:.]/g, '-')}-${Math.random().toString(36).slice(2, 6)}`

    const items = await Promise.all(
      result.items.map(async (item) => {
        const mirrored = await mirrorOfferImage(item.image, item.id, uid)
        // 落盘只写相对路径 + 原始外链；签名链接带有效期，不能存进文件
        return mirrored.imageRel
          ? { ...item, imageRel: mirrored.imageRel, imageRemote: item.image }
          : item
      }),
    )
    const localCount = items.filter((i) => i.imageRel).length
    if (localCount) {
      // 镜像成功数写进 note，用户一眼能看出「这次是真存下来了」
      result = { ...result, note: `${result.note}，主图已存本地 ${localCount}/${items.length} 张` }
    }
    const payload = { ...result, items, runId, at: at.toISOString() }
    writeFileSync(path.join(runsDir, `${runId}.json`), JSON.stringify(payload))

    // 超出保留数的旧批次直接删（含它们的主图不去重清理，图小、量少，留个简单一致的规则）
    const all = readdirSync(runsDir)
      .filter((f) => f.endsWith('.json'))
      .sort()
    for (const old of all.slice(0, Math.max(0, all.length - COLLECTED_RUNS_KEEP))) {
      try {
        rmSync(path.join(runsDir, old), { force: true })
      } catch {
        /* 删不掉就留着，不影响本次结果 */
      }
    }
    return { ...result, items: items.map(hydrateItemImage), runId }
  } catch {
    return null
  }
}

/** 采集历史：本地落盘的批次列表（新的在前，不带 items，省流量） */
export function listCollectedRuns(userId?: string, limit = 20): Array<{
  runId: string
  at: string
  mode: string
  query: string
  note: string
  count: number
  failed: number
  localImages: number
}> {
  const runsDir = path.join(collectedDir(userId), 'runs')
  try {
    return readdirSync(runsDir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .reverse()
      .slice(0, limit)
      .map((f) => {
        const parsed = tryParse<ClawSearchResult & { runId: string; at: string }>(
          readFileSync(path.join(runsDir, f), 'utf8'),
        )
        if (!parsed) return null
        return {
          runId: parsed.runId || f.replace(/\.json$/, ''),
          at: parsed.at || '',
          mode: parsed.mode || '',
          query: parsed.query || '',
          note: parsed.note || '',
          count: parsed.items?.length ?? 0,
          failed: parsed.failures?.length ?? 0,
          localImages: (parsed.items ?? []).filter((i) => !!i.imageRel).length,
        }
      })
      .filter((r): r is NonNullable<typeof r> => !!r)
  } catch {
    return []
  }
}

/** 读回某一批本地采集结果（历史里点「载入」用） */
export function readCollectedRun(
  runId: string,
  userId?: string,
): (ClawSearchResult & { at: string }) | null {
  // runId 是本服务自己生成的文件名，仍要挡掉 ../ 这类穿越
  if (!/^[A-Za-z0-9._-]+$/.test(runId)) return null
  const run = tryParse<ClawSearchResult & { at: string }>(
    readFileSync(path.join(collectedDir(userId), 'runs', `${runId}.json`), 'utf8'),
  )
  // 每次读都重新签名：文件里存的是相对路径，签名链接 24h 就过期
  return run ? { ...run, items: (run.items ?? []).map(hydrateItemImage) } : null
}

/** 删掉某一批本地采集结果 */
export function deleteCollectedRun(runId: string, userId?: string): boolean {
  if (!/^[A-Za-z0-9._-]+$/.test(runId)) return false
  try {
    rmSync(path.join(collectedDir(userId), 'runs', `${runId}.json`), { force: true })
    return true
  } catch {
    return false
  }
}

/**
 * 关键词搜商品：搜索候选 → 逐个进详情页深采。
 * 注意这是真浏览器采集，慢（单商品 10-15s）。max 默认压到 5，够选品用。
 */
export async function search1688ByKeyword(input: ClawSearchInput): Promise<ClawSearchResult> {
  const keyword = String(input.keyword || '').trim()
  if (!keyword) throw new ApiError(400, '请填写搜索关键词')

  const max = Math.min(MAX_ITEMS, Math.max(1, Number(input.max) || 5))
  const args = ['source', 'keyword', keyword, '--max', String(max)]
  if (input.sort) args.push('--sort', input.sort)
  if (input.priceMin != null) args.push('--price-min', String(input.priceMin))
  if (input.priceMax != null) args.push('--price-max', String(input.priceMax))
  if (input.skuMax != null) args.push('--sku-max', String(input.skuMax))
  args.push(...accountArgs(input))
  requireReady(input.userId)

  return runSource(args, { ...input, label: `关键词「${keyword}」`, query: keyword })
}

/** 以图搜：上传/下载图片 → 1688 图搜 → 逐个深采 */
export async function search1688ByImage(input: ClawImageSearchInput): Promise<ClawSearchResult> {
  // 参数校验先于就绪检查：非法本地路径/内网 URL 应直接 400，不能先被“浏览器未安装”掩盖。
  // base64 落成临时文件再交给 CLI；本地路径只允许当前租户 uploads 下的图片；
  // 外链先经 safeFetch 下载到临时文件，不能让采集器自己去访问任意 URL。
  let tmpFile = ''
  let source = ''
  if (input.imagePath) {
    if (!isStoredImageUrl(input.imagePath)) {
      throw new ApiError(400, '本地图片路径只能是当前账号 uploads 下的图片')
    }
    source = requireStoredPath(input.imagePath)
  } else if (input.imageUrl) {
    const url = String(input.imageUrl).trim()
    if (isStoredImageUrl(url)) source = requireStoredPath(url)
    else {
      tmpFile = await fetchClawImageToTemp(url)
      source = tmpFile
    }
  } else if (input.imageBase64) {
    const raw = String(input.imageBase64)
    const b64 = raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw
    const buf = Buffer.from(b64, 'base64')
    if (!buf.length) throw new ApiError(400, '图片内容为空')
    if (buf.length > 20 * 1024 * 1024) throw new ApiError(400, `图片过大（${(buf.length / 1024 / 1024).toFixed(1)}MB > 20MB）`)
    tmpFile = path.join(os.tmpdir(), `claw1688-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`)
    writeFileSync(tmpFile, buf)
    source = tmpFile
  }
  if (!source) throw new ApiError(400, '请提供图片地址、本地路径或图片内容')

  const max = Math.min(MAX_ITEMS, Math.max(1, Number(input.max) || 5))
  const args = ['source', 'image', source, '--max', String(max), ...accountArgs(input)]
  requireReady(input.userId)
  try {
    return await runSource(args, { ...input, label: '以图搜', query: source })
  } finally {
    if (tmpFile) {
      try { rmSync(tmpFile, { force: true }) } catch { /* 临时文件删不掉不影响结果 */ }
    }
  }
}

/** 以图搜外链：先安全下载到临时文件，限制类型、大小、超时和私网跳转。 */
async function fetchClawImageToTemp(rawUrl: string): Promise<string> {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new ApiError(400, '图片地址格式不正确')
  }
  if (!/^https?:$/.test(url.protocol)) throw new ApiError(400, '图片地址只支持 http / https')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 20_000)
  try {
    const res = await safeFetch(url.href, { signal: controller.signal }, 3)
    if (!res.ok) throw new ApiError(502, `图片下载失败（HTTP ${res.status}）`)
    const type = String(res.headers.get('content-type') || '').toLowerCase()
    if (type && !type.startsWith('image/')) throw new ApiError(400, '该地址不是图片')
    const length = Number(res.headers.get('content-length') || 0)
    if (length > 20 * 1024 * 1024) throw new ApiError(413, '图片超过 20MB')
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > 20 * 1024 * 1024) throw new ApiError(413, '图片超过 20MB')
    if (!buf.length) throw new ApiError(400, '图片内容为空')
    const ext = type.includes('png') ? 'png' : type.includes('webp') ? 'webp' : type.includes('gif') ? 'gif' : 'jpg'
    const file = path.join(os.tmpdir(), `claw1688-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`)
    writeFileSync(file, buf)
    return file
  } catch (error) {
    if (error instanceof ApiError) throw error
    throw new ApiError(502, `图片下载失败：${error instanceof Error ? error.message : '网络异常'}`)
  } finally {
    clearTimeout(timer)
  }
}

/** 官方相似款：从一个已知 offerId 出发找同款/相似款，再逐个深采 */
export async function search1688Similar(input: ClawSimilarInput): Promise<ClawSearchResult> {
  const offerId = String(input.offerId || '').replace(/\D/g, '')
  if (!offerId) throw new ApiError(400, '请提供种子商品 ID')

  const max = Math.min(MAX_ITEMS, Math.max(1, Number(input.max) || 5))
  const args = ['source', 'similar', offerId, '--max', String(max), ...accountArgs(input)]
  requireReady(input.userId)
  return runSource(args, { ...input, label: `相似款（种子 ${offerId}）`, query: offerId })
}

/** 账号相关参数拼装：四个 source 子命令都支持同一组 --profile / --fallback-profile / --headed */
function accountArgs(opts: ClawRunAccountOptions): string[] {
  const args: string[] = []
  const profile = normalizeClawProfileName(opts.profile)
  const fallbackProfile = normalizeClawProfileName(opts.fallbackProfile)
  if (profile) args.push('--profile', profile)
  if (fallbackProfile) args.push('--fallback-profile', fallbackProfile)
  if (opts.headed) args.push('--headed')
  return args
}

/** 上游 events.jsonl 的一行（已在内核里脱敏，含 cookie/token 的键会被替换成 [redacted]） */
export interface ClawHistoryEvent {
  ts: string
  requestId: string
  cmd: string
  status: 'running' | 'ok' | 'error'
  durationMs?: number
  profile?: string
  errorCode?: string
  pageState?: string
  artifactDir?: string
  retryable?: boolean
}

/**
 * 读上游的持久化事件流（home/events.jsonl）。
 * 比内存环形缓冲强的地方：重启不丢、带 artifactDir（失败时的页面截图目录）、已脱敏。
 * 直接读文件而不是 spawn `debug list` —— 后者只打印不返回，还得开一次进程。
 */
export function readClawHistory(home: string, limit = 20, failedOnly = false): ClawHistoryEvent[] {
  const file = path.join(home, 'events.jsonl')
  try {
    // 事件流只会追加，超过 8MB 说明积压很久，截断风险大于收益，直接放弃解析
    if (statSync(file).size > 8 * 1024 * 1024) return []
    const lines = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim())
    const out: ClawHistoryEvent[] = []
    for (let i = lines.length - 1; i >= 0 && out.length < limit; i -= 1) {
      const parsed = tryParse<ClawHistoryEvent>(lines[i])
      if (!parsed) continue
      if (failedOnly && parsed.status !== 'error') continue
      out.push(parsed)
    }
    return out
  } catch {
    return []
  }
}

/** 按 offerId 深采（用户粘贴链接时用） */
export async function collect1688Offers(
  offerIds: string[],
  opts: ClawRunAccountOptions = {},
): Promise<ClawSearchResult> {
  const ids = offerIds.map((id) => String(id).replace(/\D/g, '')).filter(Boolean).slice(0, MAX_ITEMS)
  if (!ids.length) throw new ApiError(400, '请提供 1688 商品 ID 或商品链接')
  requireReady(opts.userId)

  const args = ['source', 'offers', ...ids, ...accountArgs(opts)]
  return runSource(args, { ...opts, label: '深采', query: ids.join(',') })
}

/**
 * 扫码登录。headless 下上游会把二维码画到终端并落盘 login-qr.png，
 * 所以服务端没有 GUI 也能登录：这里只负责起进程、把图片路径交给前端展示。
 * 登录是长任务（等用户扫码，最长 300s），调用方必须开后台任务，不能堵请求。
 */
export function clawQrPath(userId?: string): string {
  return path.join(clawHome(userId), 'login-qr.png')
}

export interface ClawLoginResult {
  ok: boolean
  alreadyLoggedIn: boolean
  memberId?: string
  nick?: string
  qrPath: string
}

/**
 * 登录参数：
 * - force=false  沿用 state.json 的快捷返回（只有明确「已经登录就别打扰」时才用）
 * - force=true   默认。强制重新扫码，但**已有扫码会话在跑就复用它**（不清码、不重起进程）
 * - refresh=true 用户点了「刷新二维码」：上一轮页面的码已经死了（1688 不会自己换），
 *                必须杀掉旧会话、重新起一张，否则复用回来的还是那张失效的图
 */
export async function loginClaw(
  profile: string | undefined,
  userId?: string,
  opts: { force?: boolean; refresh?: boolean } = {},
): Promise<ClawLoginResult> {
  const home = clawHome(userId)
  const running = loginInFlight.get(home)
  if (running && !opts.refresh) return running
  if (running) {
    // 先结束旧会话：SIGTERM 给 playwright 收尾的机会，最多等 4s（超时也继续起新的）
    try {
      activeChildren.get(home)?.kill('SIGTERM')
    } catch { /* 已退出 */ }
    await Promise.race([
      running.catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 4000)),
    ])
    if (loginInFlight.get(home) === running) loginInFlight.delete(home)
  }
  const task = doLoginClaw(profile, userId, opts).finally(() => {
    loginFinishedAt.set(home, Date.now())
    if (loginInFlight.get(home) === task) loginInFlight.delete(home)
  })
  loginInFlight.set(home, task)
  return task
}

async function doLoginClaw(
  profile: string | undefined,
  userId: string | undefined,
  opts: { force?: boolean },
): Promise<ClawLoginResult> {
  /*
   * 旧二维码必须先删掉。
   *
   * 上游 login 只在 state.json 里没有昵称时才走扫码流程；而「cookie 过期、state.json 还在」
   * 恰恰是最常见的场景（页面显示『登录已失效（昵称）』就是这样）。此时点「扫码登录」，
   * 上游立刻返回 alreadyLoggedIn、不生成新码，前端轮询 /login/qr 读到的却是**上一次
   * 登录时落盘的 PNG**——用户看到码就扫，手机上必定提示「二维码已失效」。
   *
   * 删掉旧文件有两个作用：前端在拿到新码之前只会看到「生成中」，飞书侧
   * waitForQrFile 也会真正等新文件落盘，而不是立刻把旧码推过去。
   */
  try {
    rmSync(clawQrPath(userId), { force: true })
  } catch { /* 文件不存在或被占用：交给上游覆盖写 */ }

  const args = ['login']
  const safeProfile = normalizeClawProfileName(profile)
  if (safeProfile) args.push('--profile', safeProfile)
  // 默认 --force：不走 state.json 的快捷返回，强制重新起扫码会话（同时清掉失效 cookie）
  if (opts.force !== false) args.push('--force')
  const data = await runClaw<{ ok: boolean; alreadyLoggedIn?: boolean; memberId?: string; nick?: string }>(args, {
    userId,
    timeoutMs: 320_000,
  })
  const home = clawHome(userId)
  invalidateClawAvailability()
  /*
   * 扫码成功就以 CLI 拿到的身份为结论，**不要删缓存让前端立刻去 whoami 复验**：
   * 这一步会立刻再起一个 chromium，和刚退出那个抢 profile 目录，把刚落盘的 cookie
   * 覆盖成空 —— 表现就是「手机提示登录成功，页面一直停在未登录，而且再采集又要重扫」。
   * 写进缓存还能让状态接口马上回「已登录」，前端那一轮轮询就能停下来。
   */
  sessionChecks.set(home, {
    at: Date.now(),
    ok: true,
    who: String(data?.nick || (data as any)?.memberId || ''),
  })
  return {
    ok: true,
    alreadyLoggedIn: Boolean(data?.alreadyLoggedIn),
    memberId: data?.memberId,
    nick: data?.nick,
    qrPath: clawQrPath(userId),
  }
}
