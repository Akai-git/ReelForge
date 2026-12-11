import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ApiError } from '../response.js'
import { runtime } from '../platform-config.js'
import { currentUserId, tenantRoot } from '../tenant.js'
import { crawlHome } from '../modules/analysis/index.js'

const HERE = fileURLToPath(import.meta.url)
const BACKEND_ROOT = path.resolve(HERE, '../../../../')
const PYTHON_WORKER = path.join(BACKEND_ROOT, 'services', 'publish-proxy', 'publish_worker.py')

// 配置用：Publish worker 命令行由 .env / conf.py 注入，这里只指定解释器环境。
// 留空时优先用 publish-proxy 自己的虚拟环境（发布依赖都装在这里），
// 否则回退系统 Python —— 否则默认 python3 常缺 patchright 直接报 import 错误。
const VENV_PYTHON = path.join(BACKEND_ROOT, 'services', 'publish-proxy', '.venv', 'bin', 'python')

function publishPython(): string {
  const configured = String(process.env.PUBLISH_PYTHON || '').trim()
  if (configured) return configured
  if (existsSync(VENV_PYTHON)) return VENV_PYTHON
  return process.env.PYTHON_CMD || 'python3'
}

/** 扫码进行中的判定有效期：超过该时长视为上次进程已异常退出，允许重新发起 */
const LOGIN_STALE_MS = 5 * 60_000

/** 各 mode 的进程超时。扫码走 detached 不计时；publish 上传大文件可达数分钟 */
const FIXED_TIMEOUTS: Record<string, number> = {
  'login-info': 30_000,
  'login-check': 30_000,
  'login-import': 30_000,
  'login-logout': 15_000,
  qrcode: 30_000,
}

function timeoutFor(mode: string): number {
  if (mode === 'publish') return runtime.publishTimeoutMs
  return FIXED_TIMEOUTS[mode] ?? 60_000
}

/** 当前租户的 publish 数据目录：cookies/state 都落在这里，避免跨租户复用登录态 */
function tenantPublishDir(userId?: string): string {
  return path.join(tenantRoot(userId || currentUserId()), 'publish')
}

function stateFile(platform: string, userId?: string): string {
  return path.join(tenantPublishDir(userId), 'state', `${platform}.json`)
}

/** 读取 worker 写下的登录状态；文件不存在/损坏时返回 null */
function readState(platform: string, userId?: string): Record<string, any> | null {
  try {
    return JSON.parse(readFileSync(stateFile(platform, userId), 'utf8')) as Record<string, any>
  } catch {
    return null
  }
}

/** 上次扫码流程是否仍在进行（按 updated_at 判活，避免僵尸状态锁死入口） */
function loginInProgress(platform: string, userId?: string): boolean {
  const state = readState(platform, userId)
  if (!state) return false
  if (state.status !== 'logging_in' && state.status !== 'waiting_scan') return false
  const ts = Date.parse(String(state.updated_at || ''))
  return Number.isFinite(ts) ? Date.now() - ts < LOGIN_STALE_MS : true
}

/** 子进程统一环境：显式指定本租户 CATBUS_HOME，不依赖 process.env 的瞬时值 */
function childEnv(userId: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PYTHONUNBUFFERED: '1',
    // 采集与发布共用同一份登录态来源；显式传入可避免并发采集切换 env 时串租户
    CATBUS_HOME: crawlHome(userId),
  }
}

/** spawn 一个 Python 发布 worker 子进程，stdin 发送 JSON，stdout 取 JSON 信封；stderr 捕获用于错误诊断 */
function run(payload: Record<string, any>): Promise<any> {
  return new Promise((resolve, reject) => {
    const userId = currentUserId()
    const fullPayload = { ...payload, tenantDir: tenantPublishDir(userId) }
    const timeoutMs = timeoutFor(payload.mode)
    const child = spawn(publishPython(), [PYTHON_WORKER], {
      cwd: BACKEND_ROOT,
      env: childEnv(userId),
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill('SIGKILL')
    }, timeoutMs)

    child.stdout.on('data', (chunk) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString() })
    child.stdin.on('error', () => { /* 子进程提前退出时写 stdin 会 EPIPE，错误由 close 分支统一上报 */ })
    child.on('error', (err) => {
      clearTimeout(timer)
      reject(new ApiError(503, `无法启动发布 worker：${err.message}（请先运行 ./start.sh 安装依赖）`))
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      const text = stdout.trim()
      if (timedOut) {
        reject(new ApiError(504, `发布 worker 执行超时（${Math.round(timeoutMs / 1000)}s）：${payload.mode}`))
        return
      }
      if (code !== 0) {
        // worker 的业务失败也会以非 0 退出，但 stdout 里仍是合法 JSON 信封（{ok:false,error}）。
        // 先尝试解析，交给调用方按业务语义处理，避免把 JSON 原样当错误文案抛给前端。
        try {
          const parsed = JSON.parse(text)
          if (parsed && typeof parsed === 'object') { resolve(parsed); return }
        } catch { /* 非 JSON，按进程失败处理 */ }
        // 优先展示 stderr（通常是 Python traceback），stdout 作为补充
        const errMsg = stderr || text || '发布 worker 执行失败'
        reject(new ApiError(502, errMsg.slice(0, 1000)))
        return
      }
      try { resolve(JSON.parse(text)) } catch {
        const errMsg = stderr || `输出不是合法 JSON：${text.slice(0, 200)}`
        reject(new ApiError(502, errMsg.slice(0, 1000)))
      }
    })
    child.stdin.write(JSON.stringify(fullPayload))
    child.stdin.end()
  })
}

/**
 * 后台 spawn（不等待）：扫码登录要阻塞到用户扫完，HTTP 请求不能挂那么久。
 * stdout/stderr 直接丢弃（worker 会把进度与失败原因写进 state 文件），
 * stdin 写入后立即 end，子进程 unref 不阻塞事件循环退出。
 */
function spawnDetached(payload: Record<string, any>): ChildProcess {
  const userId = currentUserId()
  const child = spawn(publishPython(), [PYTHON_WORKER], {
    cwd: BACKEND_ROOT,
    env: childEnv(userId),
    stdio: ['pipe', 'ignore', 'ignore'],
  })
  child.on('error', () => { /* 启动失败由 state 缺失 + 前端超时提示兜底 */ })
  child.stdin.on('error', () => {})
  child.stdin.write(JSON.stringify({ ...payload, tenantDir: tenantPublishDir(userId) }))
  child.stdin.end()
  child.unref()
  return child
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

function qrcodeUrl(platform: string): string {
  return `/api/growth/publish/login/qrcode.png?platform=${encodeURIComponent(platform)}`
}

function requireArgs(payload: Record<string, any>, keys: string[]) {
  for (const k of keys) if (!(k in payload) || payload[k] === undefined || payload[k] === null) {
    throw new ApiError(400, `缺少参数：${k}`)
  }
  return payload
}

/** 返回各平台登录态；结构同 OpenMediaCrawl 的 loginInfo */
export async function loginInfo(_payload: Record<string, any> = {}): Promise<any> {
  return run({ mode: 'login-info' })
}

/**
 * 扫码登录：后台起 worker，前台等二维码落盘后立即返回（同采集侧 loginStartQrcode 的形态）。
 * 返回 mode='qrcode' 时前端展示二维码并轮询 login/status，扫完由轮询发现 logged_in。
 */
export async function loginStart(platform: string): Promise<any> {
  requireArgs({ platform }, ['platform'])
  const userId = currentUserId()
  if (loginInProgress(platform, userId)) {
    throw new ApiError(409, '已有一次扫码登录在进行中，请先完成或等待它结束')
  }
  // 清掉上一次的终态，避免刚点就返回旧的 success/failed
  try { rmSync(stateFile(platform, userId), { force: true }) } catch { /* 忽略清理失败 */ }

  const child = spawnDetached({ mode: 'login-wait', platform, headless: true })

  const deadline = Date.now() + runtime.publishQrcodeWaitMs
  let exitCode: number | null = null
  child.on('close', (code) => { exitCode = code ?? -1 })
  while (Date.now() < deadline) {
    await sleep(1000)
    const state = readState(platform, userId)
    if (!state) {
      // 子进程已退出却没有任何 state：通常是依赖缺失/解释器不对，立即报错而不是干等 60s
      if (exitCode !== null) {
        throw new ApiError(502, `扫码登录进程异常退出（退出码 ${exitCode}）：请运行 ./start.sh 安装 social-auto-upload 依赖后重试`)
      }
      continue
    }
    if (state.status === 'success') {
      return { mode: 'success', platform, pngUrl: '', hint: '登录成功' }
    }
    if (state.status === 'failed') {
      throw new ApiError(502, `扫码登录失败：${String(state.message || '未知错误')}`)
    }
    if (state.status === 'waiting_scan') {
      if (state.image_path) {
        return {
          mode: 'qrcode',
          platform,
          pngUrl: qrcodeUrl(platform),
          hint: '请用对应平台 App 扫码并确认，页面会自动检测登录结果',
        }
      }
      return {
        mode: 'pending',
        platform,
        pngUrl: qrcodeUrl(platform),
        hint: '浏览器已启动但二维码未取到，请稍后刷新；若持续失败请改用「复用采集登录态」',
      }
    }
  }
  return {
    mode: 'pending',
    platform,
    pngUrl: qrcodeUrl(platform),
    hint: '二维码生成较慢，请稍后刷新重试',
  }
}

/** 复用 catbus-home 的 AuthFile，导出登录态（小红书需映射 xiaohongshu → xhs） */
export async function loginImport(platform: string): Promise<any> {
  const res = await run(requireArgs({ mode: 'login-import', platform }, ['mode', 'platform']))
  // worker 的业务失败是 {ok:false,error} 的 HTTP 200 信封；不在这里抛，
  // 前端就会先弹「已复用」再被「没有本地登录态」打脸（.douyin schema 1 之类）
  if (res && typeof res === 'object' && res.ok === false) {
    throw new ApiError(400, String(res.error || '复用采集登录态失败'))
  }
  return res
}

/**
 * 校验登录态：**只读本地文件**，不启动浏览器。
 * 前端每 2.5s 轮询一次，若每次都拉起 Chromium 会拖垮机器；真实有效性由 publish 前的
 * setup(handle=False) 校验，失效时会返回明确提示。
 * 同时回传 logged_in 别名（前端轮询按该字段判断）与当前流程 status。
 */
export async function loginStatus(platform: string): Promise<any> {
  requireArgs({ mode: 'login-check', platform }, ['mode', 'platform'])
  const userId = currentUserId()
  const info = await run({ mode: 'login-check', platform })
  const state = readState(platform, userId)
  return {
    ...info,
    logged_in: Boolean(info?.valid),
    status: info?.status || state?.status || 'logged_out',
    platform,
  }
}

/**
 * 检查发布登录态是否过期：worker 只读 storage_state 里关键 cookie 的 expires，不启动浏览器。
 * 返回 `{logged_in, expired, expires_at, checked, hint}`；`checked=false` 表示
 * 这份登录态没写过期时间（会话级 cookie），只能等发布时由上游 setup 做最终裁决。
 */
export async function loginVerify(platform: string): Promise<any> {
  requireArgs({ mode: 'login-verify', platform }, ['mode', 'platform'])
  return run({ mode: 'login-verify', platform })
}

/** 退出登录：删除 publish-proxy 的 cookies 文件 */
export async function loginLogout(platform: string): Promise<any> {
  return run(requireArgs({ mode: 'login-logout', platform }, ['mode', 'platform']))
}

/** 发布：playwright compose 配合 file/title/tags/schedule/strategy 一次完成 */
export async function publish(payload: Record<string, any>): Promise<any> {
  return run(requireArgs({ ...payload, mode: 'publish' }, ['platform', 'file', 'title', 'mode']))
}

/** 二维码 PNG：worker 以 base64 JSON 信封返回，这里解码成字节 */
export async function qrcodePng(platform: string): Promise<Buffer> {
  const raw = await run(requireArgs({ mode: 'qrcode', platform }, ['mode', 'platform'])) as any
  if (raw?.error) throw new ApiError(404, String(raw.error))
  const b64 = typeof raw === 'string' ? raw : (raw?.png || raw?.base64 || '')
  if (!b64) throw new ApiError(404, '二维码尚未生成')
  return Buffer.from(b64, 'base64')
}
