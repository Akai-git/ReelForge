import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { controlDb } from '../control/db.js'
import { setPlatformSetting } from '../control/settings.js'
import { runtime } from '../platform-config.js'
import { receiveIdAppOwnership } from './admin-bot-ws.js'
import { pushUpstreamUpdates } from './upstream-notify.js'

/**
 * 开源项目上游监控：只查 GitHub 默认分支最新 commit，与本地基线对比。
 * 数据存在控制主库（跨租户元信息），不碰任何租户业务数据。
 * 网络走 curl（start.sh 已保证安装），支持 HTTPS_PROXY / GITHUB_API_PROXY；
 * 无 curl 时降级为 fetch。任何失败只标记该项目 error，不影响其他项目与服务启动。
 */
const execFileAsync = promisify(execFile)
const FIRST_CHECK_DELAY_MS = 90 * 1000
const MIN_INTERVAL_MS = 5 * 60 * 1000
const CONCURRENCY = 4

export type UpstreamCategory = '源码内嵌' | '文件级移植' | '静态资源'

export interface UpstreamProjectDef {
  id: string
  name: string
  repo: string
  category: UpstreamCategory
  localPath: string
  license: string
  /** 一句话说明这个项目在本平台里负责什么（卡片上显示，看名字猜不出用途的项目全靠它） */
  purpose: string
  /** 上游改名/迁移等需要向管理员说明的情况 */
  note?: string
  /**
   * 内嵌源码拷贝时的上游 commit。首次入库写为基线，
   * 管理端才能看出「当前内置的是哪一版」，而不是只显示一个未知的 latest。
   * 已有基线不会被覆盖（见 ensureRows）。
   */
  seedBaseline?: { sha: string; date: string; message: string }
}

/** 清单来自 THIRD-PARTY-NOTICES.md 中有公开仓库地址的项目（新增内嵌项目时同步这里） */
export const UPSTREAM_PROJECTS: UpstreamProjectDef[] = [
  { id: 'openmediacrawl', name: 'OpenMediaCrawl', repo: 'Tommyapi/OpenMediaCrawl', category: '源码内嵌', localPath: 'backend/services/OpenMediaCrawl/', license: 'MIT', purpose: '采集抖音/小红书等平台的爆款视频与图文（搜爆款的内核）' },
  { id: 'social-auto-upload', name: 'social-auto-upload', repo: 'dreammis/social-auto-upload', category: '源码内嵌', localPath: 'backend/services/social-auto-upload/', license: 'MIT', purpose: '成片一键分发到抖音、小红书、快手等 18+ 平台（本项目只开放３个）' },
  { id: 'rea-video', name: 'rea-video', repo: 'JuneYaooo/rea-video', category: '源码内嵌', localPath: 'backend/services/rea-video/', license: 'Apache-2.0', purpose: '长视频逐镜拆解成分镜脚本与画面描述，供复刻参考', note: '视频逐镜拆解；上游版本号仍是 0.1.0 且更新频繁，升级前先确认 breakdown.json 字段是否变化', seedBaseline: { sha: '14438825700334edff1292d09ede43dc4213018b', date: '2026-12-04T11:05:14Z', message: 'Update H3 prompting notes' } },
  {
    id: '1688-claw',
    name: '1688-claw',
    repo: 'yifan4243-sketch/1688_claw-skill',
    category: '源码内嵌',
    localPath: 'backend/services/1688-claw/',
    license: 'MIT',
    purpose: '登录 1688 抓商品标题/价格/主图，直接进商品库',
    note: '本地改过三处：doctor 的 Chromium 检查（原来按目录名判断会假阳性）、postinstall 的版本判断、登录提示命令名 auto-ozon→1688-claw；升级上游时不要整目录覆盖。上游无 repository 字段，npm 包与仓库的对应关系靠发布者一致确认',
    seedBaseline: { sha: '4a8c3dc884ec74e42068c9f32ecbcf6ead3f899d', date: '2026-07-16T09:00:12Z', message: 'docs: update README' },
  },
  {
    id: 'open-pose-costume',
    name: 'open-pose-costume',
    repo: 'hongye007/open-pose-costume',
    category: '源码内嵌',
    localPath: 'embedded/pose-costume/',
    license: 'MIT（仅代码；素材另有限制）',
    purpose: '角色参考库：姿势/服装/人像素材检索 + 一键生图',
    note: '角色参考库子应用：本地改造过品牌（ReelForge）、导航、暗色主题与平台接口对接，升级上游不要整目录覆盖；素材图按上游条款不得再分发，仓库内的 media/ 不入版本控制',
    seedBaseline: { sha: '322882a344948a7d8a205f955fcde6833848ba24', date: '2026-12-06T17:13:44Z', message: 'Optimize first-load speed with preview catalog, WebP thumbs, and cache headers' },
  },
  { id: 'moneyprinterturbo', name: 'MoneyPrinterTurbo', repo: 'harry0703/MoneyPrinterTurbo', category: '文件级移植', localPath: 'backend/api/src/modules/workflows/moneyprinter.ts', license: 'MIT', purpose: '「主题→脚本→素材→配音→合成」的自动成片编排' },
  { id: 'promptfoo', name: 'promptfoo / OpenEvals', repo: 'promptfoo/promptfoo', category: '文件级移植', localPath: 'backend/api/src/services/llm-eval.ts', license: 'MIT', purpose: '多模型 7 维评分对比，用来选模型、查模型差异' },
  { id: 'clipforge', name: 'ClipForge', repo: 'xixihhhh/clipforge', category: '文件级移植', localPath: 'backend/api/src/modules/prompts/catalog/categories.ts', license: 'AGPL-3.0', purpose: '品类卖点骨架与钩子话术模板，喂给脚本生成' },
  { id: 'streamer-sales', name: 'Streamer-Sales', repo: 'PeterH0323/Streamer-Sales', category: '文件级移植', localPath: 'backend/api/src/modules/prompts/catalog/styles.ts', license: 'AGPL-3.0', purpose: '带货口播的情绪风格与转化话术风格库' },
  { id: 'arcreel', name: 'ArcReel', repo: 'ArcReel/ArcReel', category: '文件级移植', localPath: 'backend/api/src/modules/workflows/comic-pipeline.ts', license: 'AGPL-3.0', purpose: '漫剧分镜编排与角色一致性约束' },
  { id: 'funclip', name: 'FunClip', repo: 'modelscope/FunClip', category: '文件级移植', localPath: 'backend/api/src/modules/workflows/slice.ts', license: 'MIT', purpose: '长视频转写 + 选高光段，自动切竖屏短视频', note: '本地只用「转写→选段→切片」思路，未引入 FunASR（转写走平台 ASR 模型）' },
  { id: 'aitoearn', name: 'AiToEarn', repo: 'yikart/AiToEarn', category: '文件级移植', localPath: 'backend/api/src/services/engagement.ts', license: 'MIT', purpose: '互动率/转化率/CPM 与变现漏斗的指标口径' },
  { id: 'kokoro-voices', name: 'Kokoro 音色样音库', repo: 'purryc/TTS-kokoro-voice-gallery', category: '静态资源', localPath: 'frontend/public/kokoro/', license: 'Apache-2.0', purpose: '预置 157 条音色样音，音色库试听用' },
]

/**
 * 已集成但无法监控上游的项目：没有可核实的公开仓库（或只是运行时依赖 Python 包），
 * 拉不到 commit 就永远显示「检测失败」，反而干扰真正需要跟进的仓库。
 * 列在这里是为了让管理员看到「清单是全的」，知道这些改动要自己盯，别指望更新提醒。
 */
export const UNMONITORED_PROJECTS: Array<{ name: string; purpose: string; localPath: string; reason: string }> = [
  { name: 'koubo-pipeline', purpose: '口播自动剪辑：静音检测 + 能量评分挑高光段', localPath: 'backend/api/src/modules/workflows/koubo-pipeline.ts', reason: '上游未公开仓库，仅借鉴功能形态' },
  { name: 'Easel', purpose: '账号画像与归因：哪条视频带来最多 GMV', localPath: 'backend/api/src/services/account-profile.ts', reason: '商业产品，无开源仓库可对比' },
  { name: 'ecommerce-video-skills', purpose: '电商短视频脚本结构（主题→卖点→分镜）', localPath: 'backend/api/src/modules/workflows/pipeline.ts', reason: '来源未核实，无可监控仓库' },
  { name: 'AutoClip', purpose: '视频切片选段思路（与 FunClip 同类）', localPath: 'backend/api/src/modules/workflows/slice.ts', reason: '来源未核实，已由 FunClip 卡片覆盖同类更新' },
  { name: 'voxtral-tts', purpose: '本地 Python TTS worker（不走云厂商，离线配音）', localPath: 'backend/api/src/modules/ai/adapters.ts', reason: '运行时 pip 依赖，非源码内嵌，版本随部署环境' },
]

/** 用途文案只存在定义里，不落库：改措辞不用迁移表结构 */
const PURPOSE_BY_ID = new Map(UPSTREAM_PROJECTS.map((d) => [d.id, d.purpose]))


interface ProjectRow {
  id: string
  name: string
  repo: string
  category: string
  local_path: string
  license: string
  note: string
  baseline_sha: string
  baseline_date: string
  baseline_message: string
  latest_sha: string
  latest_date: string
  latest_message: string
  status: string
  has_update: number
  last_checked_at: string
  last_error: string
}

interface EventRow {
  id: string
  project_id: string
  sha: string
  message: string
  date: string
  url: string
  acknowledged: number
  created_at: string
}

export interface UpstreamProjectView {
  id: string
  name: string
  repo: string
  category: string
  localPath: string
  license: string
  /** 这个项目在本平台里干什么用的 */
  purpose: string
  note: string
  repoUrl: string
  commitUrl: string
  baselineSha: string
  baselineDate: string
  baselineMessage: string
  latestSha: string
  latestDate: string
  latestMessage: string
  status: 'ok' | 'update' | 'error' | 'unknown'
  hasUpdate: boolean
  lastCheckedAt: string
  lastError: string
}

export interface UpstreamEventView {
  id: string
  projectId: string
  projectName: string
  sha: string
  message: string
  date: string
  url: string
  acknowledged: boolean
  createdAt: string
}

export interface UpstreamSnapshot {
  projects: UpstreamProjectView[]
  /** 已集成但拉不到上游的项目：不计入「检测失败」，只做清单说明 */
  unmonitored: Array<{ name: string; purpose: string; localPath: string; reason: string }>
  events: UpstreamEventView[]
  summary: {
    total: number
    updates: number
    errors: number
    pendingEvents: number
    lastCheckedAt: string
    githubTokenConfigured: boolean
    checkIntervalMinutes: number
    /** 自动采集是否开启（页面开关） */
    autoEnabled: boolean
    /** 下次自动检查时间（ISO）；未排程时为空串 */
    nextCheckAt: string
    feishuPushEnabled: boolean
    feishuMode: 'app' | 'webhook'
    feishuAppIdConfigured: boolean
    feishuAppSecretConfigured: boolean
    feishuAppConfigured: boolean
    feishuWebhookConfigured: boolean
    feishuMsgType: 'interactive' | 'text'
    /** 以下为回显用的掩码值：已保存时页面显示「前几位 + ****」，避免用户误以为没填 */
    githubTokenMasked: string
    feishuAppId: string
    feishuAppSecretMasked: string
    feishuReceiveId: string
    feishuReceiveType: string
    feishuWebhookMasked: string
    feishuSignSecretMasked: string
    /** 当前接收人 open_id 归属的应用；与 feishuAppId 不一致说明这个 open_id 属于旧机器人 */
    feishuReceiveAppId: string
    /** 接收人是旧机器人的 open_id，推送必然失败，页面应提示重新获取 */
    feishuReceiveStale: boolean
  }
}

/** 回显掩码：保留前 head 位，其余用 **** 代替；过短的密钥只留 1 位，绝不回传全文 */
export function maskSecret(value: string, head = 4): string {
  const v = String(value || '').trim()
  if (!v) return ''
  if (v.length <= head + 2) return `${v.slice(0, 1)}****`
  return `${v.slice(0, head)}****`
}

function nowIso(): string {
  return new Date().toISOString()
}

/**
 * 接收人 open_id 是否已失效（属于旧机器人）。
 * 飞书的 open_id 是「应用内」标识，同一个人换一台机器人后 open_id 就会变，
 * 旧值留着推送一定失败（230002），必须重新获取。
 * 三条判据任一命中即视为失效：
 * ① 记录的归属应用与当前 App ID 不一致；
 * ② 该 open_id 曾被别的应用（或归属未知的旧数据）捕获过；
 * ③ 当前机器人从未捕获过这个 open_id，但它出现在历史捕获里。
 */
function isStaleReceiveId(): boolean {
  const receiveId = runtime.upstreamFeishuReceiveId.trim()
  // 只有 open_id 是应用内标识；chat_id / 手机号跨应用通用
  if (!receiveId.startsWith('ou_')) return false
  const appId = runtime.upstreamFeishuAppId.trim()
  const owner = runtime.upstreamFeishuReceiveAppId.trim()
  if (owner && appId && owner !== appId) return true
  if (!appId) return false
  return receiveIdAppOwnership(receiveId, appId) === 'no'
}

/**
 * 启动自愈：清掉「属于旧机器人」的 open_id 接收人。
 *
 * 为什么需要：管理员往往是在换 App ID **之前**就把旧机器人的 open_id 存进了配置
 * （或升级前遗留的存量数据）。换机动作本身不会清掉这条记录，于是推送一直报 230002，
 * 只有「再改一次 App ID」才能触发清理 —— 门槛太高。这里在服务启动时主动判定并清空，
 * 让问题一次重启就自愈，管理员只需重新点一次「自动获取 open_id」。
 *
 * 只清 ou_ 前缀的 open_id：chat_id / 手机号跨应用通用，动了会误伤。
 * 只在有「确凿证据」时清（该 open_id 确实被别的应用捕获过），
 * 手工填写、从未被捕获过的 open_id 保持原样。
 */
export function purgeStaleReceiveId(): boolean {
  if (!isStaleReceiveId()) return false
  const stale = runtime.upstreamFeishuReceiveId.trim()
  setPlatformSetting('upstreamFeishuReceiveId', '')
  setPlatformSetting('upstreamFeishuReceiveType', 'chat_id')
  setPlatformSetting('upstreamFeishuReceiveAppId', '')
  console.warn(
    `[upstream] 接收人 open_id 属于旧机器人，已自动清空：${stale.slice(0, 12)}…`
    + '（请在管理端点「自动获取 open_id」重新获取）',
  )
  return true
}

function shortSha(sha: string): string {
  return sha.slice(0, 7)
}

function cleanMessage(raw: unknown): string {
  return String(raw || '').split('\n')[0].slice(0, 240)
}

function projectView(row: ProjectRow): UpstreamProjectView {
  const status = (['ok', 'update', 'error', 'unknown'].includes(row.status) ? row.status : 'unknown') as UpstreamProjectView['status']
  return {
    id: row.id,
    name: row.name,
    repo: row.repo,
    category: row.category,
    localPath: row.local_path,
    license: row.license,
    purpose: PURPOSE_BY_ID.get(row.id) || '',
    note: row.note,
    repoUrl: `https://github.com/${row.repo}`,
    commitUrl: row.latest_sha ? `https://github.com/${row.repo}/commit/${row.latest_sha}` : '',
    baselineSha: shortSha(row.baseline_sha),
    baselineDate: row.baseline_date,
    baselineMessage: row.baseline_message,
    latestSha: shortSha(row.latest_sha),
    latestDate: row.latest_date,
    latestMessage: row.latest_message,
    status,
    hasUpdate: row.has_update === 1,
    lastCheckedAt: row.last_checked_at,
    lastError: row.last_error,
  }
}

/**
 * 清理已下线项目：UPSTREAM_PROJECTS 是唯一来源，定义里删掉的项目
 * 连同它的历史检测事件一并从库里移除，避免管理端继续显示已下线的集成。
 */
function pruneRetiredProjects(): void {
  const ids = UPSTREAM_PROJECTS.map((d) => d.id)
  if (!ids.length) return
  const marks = ids.map(() => '?').join(',')
  controlDb.prepare(`DELETE FROM upstream_events WHERE project_id NOT IN (${marks})`).run(...ids)
  controlDb.prepare(`DELETE FROM upstream_projects WHERE id NOT IN (${marks})`).run(...ids)
}

/**
 * 首次启动时补齐项目行；已有行只更新静态元信息，不动基线。
 * 带 seedBaseline 的项目在首次插入时就写入内嵌版本，避免管理端把「本地已有代码」
 * 显示成从未检测过；INSERT OR IGNORE 保证已确认过的基线不会被重置。
 */
function ensureRows(): void {
  const insert = controlDb.prepare(`
    INSERT OR IGNORE INTO upstream_projects
      (id, name, repo, category, local_path, license, note, status,
       baseline_sha, baseline_date, baseline_message)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'unknown', ?, ?, ?)
  `)
  const updateMeta = controlDb.prepare(`
    UPDATE upstream_projects SET name = ?, repo = ?, category = ?, local_path = ?, license = ?, note = ? WHERE id = ?
  `)
  for (const def of UPSTREAM_PROJECTS) {
    insert.run(
      def.id, def.name, def.repo, def.category, def.localPath, def.license, def.note || '',
      def.seedBaseline?.sha || '', def.seedBaseline?.date || '', def.seedBaseline?.message || '',
    )
    updateMeta.run(def.name, def.repo, def.category, def.localPath, def.license, def.note || '', def.id)
  }
  pruneRetiredProjects()
}

export function getUpstreamSnapshot(): UpstreamSnapshot {
  ensureRows()
  const rows = controlDb.prepare('SELECT * FROM upstream_projects ORDER BY category, name').all() as ProjectRow[]
  const nameById = new Map(rows.map((r) => [r.id, r.name]))
  const events = (controlDb.prepare(`
    SELECT * FROM upstream_events ORDER BY created_at DESC LIMIT 60
  `).all() as EventRow[]).map((e): UpstreamEventView => ({
    id: e.id,
    projectId: e.project_id,
    projectName: nameById.get(e.project_id) || e.project_id,
    sha: shortSha(e.sha),
    message: e.message,
    date: e.date,
    url: e.url,
    acknowledged: e.acknowledged === 1,
    createdAt: e.created_at,
  }))
  const projects = rows.map(projectView)
  return {
    projects,
    unmonitored: UNMONITORED_PROJECTS,
    events,
    summary: {
      total: projects.length,
      updates: projects.filter((p) => p.hasUpdate).length,
      errors: projects.filter((p) => p.status === 'error').length,
      pendingEvents: events.filter((e) => !e.acknowledged).length,
      lastCheckedAt: projects.reduce((max, p) => (p.lastCheckedAt > max ? p.lastCheckedAt : max), ''),
      githubTokenConfigured: Boolean(runtime.githubToken),
      checkIntervalMinutes: runtime.upstreamCheckMinutes,
      autoEnabled: runtime.upstreamEnabled,
      nextCheckAt: nextCheckAt ? new Date(nextCheckAt).toISOString() : '',
      feishuPushEnabled: runtime.upstreamFeishuPush,
      feishuMode: runtime.upstreamFeishuMode,
      // 接收 ID 可留空：发送时自动取机器人所在的第一个群
      feishuAppIdConfigured: Boolean(runtime.upstreamFeishuAppId.trim()),
      feishuAppSecretConfigured: Boolean(runtime.upstreamFeishuAppSecret.trim()),
      feishuAppConfigured: Boolean(runtime.upstreamFeishuAppId.trim() && runtime.upstreamFeishuAppSecret.trim()),
      feishuWebhookConfigured: Boolean(runtime.upstreamFeishuWebhook.trim()),
      feishuMsgType: runtime.upstreamFeishuMsgType,
      // 掩码只用于「让人看出已经存了」；App ID 不是密钥，明文回显便于核对
      githubTokenMasked: maskSecret(runtime.githubToken, 8),
      feishuAppId: runtime.upstreamFeishuAppId.trim(),
      feishuAppSecretMasked: maskSecret(runtime.upstreamFeishuAppSecret, 4),
      feishuReceiveId: runtime.upstreamFeishuReceiveId.trim(),
      feishuReceiveType: runtime.upstreamFeishuReceiveType,
      // 45 = "https://open.feishu.cn/open-apis/bot/v2/hook/" 的长度：掩码里保留完整前缀，
      // 一眼能看出存的是飞书机器人地址而不是别的东西
      feishuWebhookMasked: maskSecret(runtime.upstreamFeishuWebhook, 45),
      feishuSignSecretMasked: maskSecret(runtime.upstreamFeishuSignSecret, 3),
      feishuReceiveAppId: runtime.upstreamFeishuReceiveAppId.trim(),
      // open_id 是「应用内」标识：归属应用与当前 App ID 不一致 = 换过机器人，旧值已失效
      feishuReceiveStale: isStaleReceiveId(),
    },
  }
}

function proxyEnv(): Record<string, string | undefined> {
  const env = { ...process.env }
  const gitProxy = process.env.GIT_PROXY || process.env.GH_PROXY || ''
  // GIT_PROXY 常见值是 ghfast.top 这类反向代理前缀，不是 HTTP CONNECT 代理；
  // 只有带端口的 http(s)://host:port 才当作代理使用，避免把 API 请求发到错误的网关。
  const looksLikeConnectProxy = /^https?:\/\/[^/]+:\d+\/?$/.test(gitProxy)
  const proxy = process.env.GITHUB_API_PROXY || process.env.HTTPS_PROXY || process.env.https_proxy || (looksLikeConnectProxy ? gitProxy : '')
  if (proxy) {
    env.HTTPS_PROXY = proxy
    env.https_proxy = proxy
  }
  return env
}

function safeError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  // 代理地址里可能带用户名密码，绝不回传到管理端
  return raw.replace(/https?:\/\/[^@\s]+@/g, 'https://***@').slice(0, 500)
}

function githubToken(): string {
  return runtime.githubToken
}

function authHeaders(): string[] {
  const token = githubToken()
  return token ? ['-H', `Authorization: Bearer ${token}`] : []
}

/** 把 GitHub 的错误响应翻译成管理员能看懂的中文原因，不再回显整条 curl 命令 */
function githubError(status: number, body: string): string {
  let upstreamMessage = ''
  try {
    const parsed = JSON.parse(body) as { message?: unknown }
    upstreamMessage = String(parsed.message || '')
  } catch { /* 非 JSON 响应，用状态码兜底 */ }
  if (status === 403 && /rate limit/i.test(upstreamMessage)) {
    return 'GitHub API 匿名额度已用完（60 次/小时），请设置 GITHUB_TOKEN 提升额度，或等待额度恢复'
  }
  if (status === 403) return `GitHub 拒绝访问（403）${upstreamMessage ? `：${upstreamMessage}` : '，请检查网络或代理'}`
  if (status === 404) return '仓库不存在或已迁移，请核对上游地址'
  if (status === 401) return 'GitHub Token 认证失败：需填写 Personal Access Token（ghp_/github_pat_ 开头），不是浏览器 Cookie；请确认 Token 未过期且未填错'
  if (status === 429) return '请求过于频繁，请稍后再试'
  if (status >= 400) return `GitHub API 返回 ${status}${upstreamMessage ? `：${upstreamMessage}` : ''}`
  return `GitHub API 返回异常状态 ${status}`
}

async function curlRequest(url: string): Promise<{ body: string; status: number }> {
  // 不用 -f：需要读取 403/404 的响应体才能告诉管理员真实原因
  const { stdout } = await execFileAsync('curl', [
    '-sSL', '--max-time', '15', '-w', '\n%{http_code}',
    '-H', 'Accept: application/vnd.github+json',
    '-H', 'User-Agent: novacast-upstream-monitor',
    ...authHeaders(),
    '--',
    url,
  ], { env: proxyEnv(), maxBuffer: 2 * 1024 * 1024 })
  const split = stdout.lastIndexOf('\n')
  return {
    body: split >= 0 ? stdout.slice(0, split) : '',
    status: Number(stdout.slice(split + 1).trim()) || 0,
  }
}

async function fetchRequest(url: string): Promise<{ body: string; status: number }> {
  const response = await fetch(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'novacast-upstream-monitor',
      ...(githubToken() ? { Authorization: `Bearer ${githubToken()}` } : {}),
    },
    signal: AbortSignal.timeout(15_000),
  })
  return { body: await response.text(), status: response.status }
}

async function getJson(url: string): Promise<unknown> {
  let result: { body: string; status: number }
  try {
    result = await curlRequest(url)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    result = await fetchRequest(url)
  }
  if (result.status >= 400) throw new Error(githubError(result.status, result.body))
  try {
    return JSON.parse(result.body)
  } catch {
    throw new Error('GitHub API 返回内容无法解析')
  }
}

interface LatestCommit {
  sha?: unknown
  html_url?: unknown
  commit?: { message?: unknown; author?: { date?: unknown } }
}

async function checkOne(row: ProjectRow): Promise<void> {
  const url = `https://api.github.com/repos/${row.repo}/commits?per_page=1`
  const checkedAt = nowIso()
  try {
    const payload = await getJson(url)
    const latest = (Array.isArray(payload) ? payload[0] : null) as LatestCommit | null
    if (!latest || typeof latest.sha !== 'string' || !latest.sha) {
      throw new Error('上游未返回提交记录（仓库可能已改名、私有或触发 GitHub 限流）')
    }
    const sha = latest.sha
    const date = String(latest.commit?.author?.date || '')
    const message = cleanMessage(latest.commit?.message)
    const changed = Boolean(row.baseline_sha && row.baseline_sha !== sha)
    controlDb.prepare(`
      UPDATE upstream_projects
      SET latest_sha = ?, latest_date = ?, latest_message = ?,
          baseline_sha = CASE WHEN ? = 1 THEN ? ELSE baseline_sha END,
          status = ?, has_update = CASE WHEN ? = 1 THEN 1 ELSE has_update END,
          last_checked_at = ?, last_error = ''
      WHERE id = ?
    `).run(sha, date, message, row.baseline_sha ? 0 : 1, sha, changed ? 'update' : 'ok', changed ? 1 : 0, checkedAt, row.id)

    if (changed) {
      controlDb.prepare(`
        INSERT OR IGNORE INTO upstream_events (id, project_id, sha, message, date, url, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(`${row.id}:${sha.slice(0, 12)}`, row.id, sha, message, date, String(latest.html_url || `https://github.com/${row.repo}/commit/${sha}`), checkedAt)
    }
  } catch (error) {
    controlDb.prepare(`
      UPDATE upstream_projects SET status = 'error', last_error = ?, last_checked_at = ? WHERE id = ?
    `).run(safeError(error), checkedAt, row.id)
  }
}

let checking = false

/** 手动 / 定时检查全部项目；并发控制在 4，避免触发 GitHub 限流 */
export async function checkAllUpstreams(): Promise<UpstreamSnapshot> {
  if (checking) return getUpstreamSnapshot()
  checking = true
  ensureRows()
  try {
    const rows = controlDb.prepare('SELECT * FROM upstream_projects').all() as ProjectRow[]
    for (let i = 0; i < rows.length; i += CONCURRENCY) {
      await Promise.all(rows.slice(i, i + CONCURRENCY).map(checkOne))
    }
    const snapshot = getUpstreamSnapshot()
    // 有新提交时推送飞书卡片（开关关闭/未配置则静默跳过，失败不阻断检查）
    if (snapshot.events.some((e) => !e.acknowledged)) {
      void pushUpstreamUpdates()
    }
    return snapshot
  } finally {
    checking = false
  }
}

/** 标记已同步：把基线推进到当前上游最新版，并把该项目未确认事件置为已读 */
export function acknowledgeUpstream(id: string): UpstreamSnapshot {
  const row = controlDb.prepare('SELECT * FROM upstream_projects WHERE id = ?').get(id) as ProjectRow | undefined
  if (!row) throw new Error('项目不存在')
  if (!row.latest_sha) throw new Error('尚未检测到上游版本，无需标记')
  controlDb.prepare(`
    UPDATE upstream_projects
    SET baseline_sha = ?, baseline_date = ?, baseline_message = ?,
        has_update = 0, status = 'ok', last_error = ''
    WHERE id = ?
  `).run(row.latest_sha, row.latest_date, row.latest_message, id)
  controlDb.prepare(`
    UPDATE upstream_events SET acknowledged = 1 WHERE project_id = ? AND acknowledged = 0
  `).run(id)
  return getUpstreamSnapshot()
}

let checkTimer: ReturnType<typeof setTimeout> | null = null
let monitorStarted = false
/** 下一次自动检查的时间戳：页面拿它显示「下次检查」，用户才看得出间隔设置到底生没生效 */
let nextCheckAt = 0

function scheduleNext(delayMs: number): void {
  if (checkTimer) clearTimeout(checkTimer)
  nextCheckAt = Date.now() + delayMs
  checkTimer = setTimeout(() => {
    checkTimer = null
    nextCheckAt = 0
    // 自动采集关掉时完全不向上游发请求，但仍按原节奏重新排程：
    // 用户重新打开开关后不用重启服务就能恢复
    if (!runtime.upstreamEnabled) {
      if (monitorStarted) scheduleNext(Math.max(MIN_INTERVAL_MS, runtime.upstreamCheckMinutes * 60_000))
      return
    }
    void checkAllUpstreams().finally(() => {
      // 每次检查结束后重新排程：间隔从配置实时读取，改完立即按新值生效
      if (monitorStarted) scheduleNext(Math.max(MIN_INTERVAL_MS, runtime.upstreamCheckMinutes * 60_000))
    })
  }, delayMs)
  checkTimer.unref()
}

/** 服务启动后接入：首次部署 90 秒后建基线，之后严格按配置间隔检查；返回停止函数供优雅退出 */
export function startUpstreamMonitor(): () => void {
  if (monitorStarted) return stopUpstreamMonitor
  monitorStarted = true
  ensureRows()
  // 已有基线时不再「启动就立刻采一次」：用户把间隔设成 24 小时，
  // 每次重启都先跑一轮，看起来就像间隔没生效（这是之前的实际反馈）
  let checked = 0
  try {
    const row = controlDb.prepare(`SELECT COUNT(*) AS n FROM upstream_projects WHERE last_checked_at != ''`).get() as { n?: number }
    checked = Number(row?.n) || 0
  } catch {
    checked = 0
  }
  const interval = Math.max(MIN_INTERVAL_MS, runtime.upstreamCheckMinutes * 60_000)
  scheduleNext(checked > 0 ? interval : FIRST_CHECK_DELAY_MS)
  return stopUpstreamMonitor
}

/** 管理端改了检查间隔后立即重新排程，不必等下次检查跑完 */
export function rescheduleUpstreamMonitor(): void {
  if (!monitorStarted) return
  scheduleNext(Math.max(MIN_INTERVAL_MS, runtime.upstreamCheckMinutes * 60_000))
  console.log(`[upstream] 检查间隔已更新为 ${runtime.upstreamCheckMinutes} 分钟`)
}

function stopUpstreamMonitor(): void {
  monitorStarted = false
  if (checkTimer) clearTimeout(checkTimer)
  checkTimer = null
}
