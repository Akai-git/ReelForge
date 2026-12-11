import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { config } from './config.js'
import { getPlatformSetting, getPlatformSettings, setPlatformSetting } from './control/settings.js'
import { currentUserId, tenantRoot } from './tenant.js'

/**
 * 平台配置中心：管理端编辑的唯一入口。
 * - 能动态读取的参数存 control.db 的 platform_settings，改完立即生效；
 * - 启动期参数回写 .env / 前端 .env / conf.py / config.toml，按各自时机生效。
 * 租户自己的模型密钥、默认形象音色、登录态等不在这里，仍在客户端设置页。
 */

export type ConfigSource = 'db' | 'env' | 'frontend-env' | 'conf-py' | 'config-toml'
export type FieldType = 'text' | 'number' | 'boolean' | 'select' | 'password' | 'list'
export type ConfigEffect = 'immediate' | 'restart' | 'rebuild' | 'next-task'

export interface ConfigField {
  key: string
  label: string
  group: string
  source: ConfigSource
  type: FieldType
  defaultValue: string | number | boolean | string[]
  options?: Array<{ value: string; label: string }>
  min?: number
  max?: number
  hint?: string
  secret?: boolean
  readOnly?: boolean
  effect: ConfigEffect
}

const GROUP_TASKS = '任务调度（存数据库，立即生效）'
const GROUP_MODEL = '模型调用（存数据库，立即生效）'
const GROUP_TRENDS = '数据采集（搜索 / 代理）'
const GROUP_PUBLISH = '自动发布'
const GROUP_FILES = '文件与链接'
const GROUP_SECURITY = '登录与安全'
const GROUP_BACKEND = '后端服务（写入 .env，需重启）'
const GROUP_FRONTEND = '前端页面（写入前端 .env，需重新打包）'

export const PLATFORM_FIELDS: ConfigField[] = [
  // ---------- 任务调度：每次使用时读，立即生效 ----------
  { key: 'maxConcurrentTasks', label: '全局并发任务数', group: GROUP_TASKS, source: 'db', type: 'number', defaultValue: 2, min: 1, max: 10, effect: 'immediate', hint: '同时处理的任务数，立即生效' },
  { key: 'maxTasksPerTenant', label: '单用户任务上限', group: GROUP_TASKS, source: 'db', type: 'number', defaultValue: 20, min: 1, max: 500, effect: 'immediate', hint: '单用户最多排队 + 运行任务数' },

  // ---------- 模型调用 ----------
  { key: 'modelTimeoutMs', label: '模型调用超时（毫秒）', group: GROUP_MODEL, source: 'db', type: 'number', defaultValue: 120000, min: 1000, max: 3600000, effect: 'immediate' },
  { key: 'modelAllowPrivateEndpoint', label: '允许模型填私网地址', group: GROUP_MODEL, source: 'db', type: 'boolean', defaultValue: false, effect: 'immediate', hint: '允许 10.x/192.168.x 等私网与非标端口，但不放行 127.0.0.1 本机；公网模型用非标端口时开这一项。云元数据地址始终拒绝' },
  { key: 'modelAllowLocalEndpoint', label: '允许模型填本机地址', group: GROUP_MODEL, source: 'db', type: 'boolean', defaultValue: false, effect: 'immediate', hint: '仅本机部署 Ollama/vLLM 时需要；会同时放行私网（兼容旧配置），安全风险最高' },

  // ---------- 数据采集：关键词搜索 + 登录态采集 + 代理 ----------
  { key: 'searchLimit', label: '每次搜索条数', group: GROUP_TRENDS, source: 'db', type: 'number', defaultValue: 20, min: 1, max: 100, effect: 'immediate' },
  { key: 'crawlTimeoutMs', label: '采集任务超时（毫秒）', group: GROUP_TRENDS, source: 'db', type: 'number', defaultValue: 120000, min: 10000, max: 600000, effect: 'immediate', hint: '采集 / 搜索单次超时上限' },
  // 采集登录态目录不开放配置：服务按租户固定在 DATA_DIR/tenants/<用户>/catbus-home，
  // 允许改会让存量登录态失联（改了等于换一套登录态），因此不在管理端暴露。
  { key: 'proxy', label: '全局采集代理', group: GROUP_TRENDS, source: 'config-toml', type: 'text', defaultValue: '', effect: 'next-task', hint: '如 http://127.0.0.1:7890；租户代理优先' },
  { key: 'timeout', label: '采集请求超时（秒）', group: GROUP_TRENDS, source: 'config-toml', type: 'number', defaultValue: 30, min: 1, max: 3600, effect: 'next-task', hint: '下次采集生效' },
  { key: 'xhs.proxy', label: '小红书采集代理', group: GROUP_TRENDS, source: 'config-toml', type: 'text', defaultValue: '', effect: 'next-task' },
  { key: 'douyin.proxy', label: '抖音采集代理', group: GROUP_TRENDS, source: 'config-toml', type: 'text', defaultValue: '', effect: 'next-task' },
  { key: 'kuaishou.proxy', label: '快手采集代理', group: GROUP_TRENDS, source: 'config-toml', type: 'text', defaultValue: '', effect: 'next-task' },

  // ---------- 自动发布 ----------
  { key: 'publishTimeoutMs', label: '发布超时（毫秒）', group: GROUP_PUBLISH, source: 'db', type: 'number', defaultValue: 900000, min: 30000, max: 3600000, effect: 'immediate' },
  { key: 'publishQrcodeWaitMs', label: '扫码等待（毫秒）', group: GROUP_PUBLISH, source: 'db', type: 'number', defaultValue: 60000, min: 10000, max: 600000, effect: 'immediate' },
  { key: 'PUBLISH_PYTHON', label: '发布程序 Python 路径', group: GROUP_PUBLISH, source: 'env', type: 'text', defaultValue: '', effect: 'restart', hint: '留空自动探测；也可填服务器 Python 绝对路径' },
  { key: 'LOCAL_CHROME_HEADLESS', label: '浏览器无界面运行', group: GROUP_PUBLISH, source: 'conf-py', type: 'boolean', defaultValue: true, effect: 'next-task', hint: '首次扫码排错可临时关闭，生产建议开启' },
  { key: 'LOCAL_CHROME_PATH', label: 'Chrome 可执行文件路径', group: GROUP_PUBLISH, source: 'conf-py', type: 'text', defaultValue: '', effect: 'next-task', hint: '留空自动识别；也可填服务器浏览器路径' },
  { key: 'DEBUG_MODE', label: '发布调试模式', group: GROUP_PUBLISH, source: 'conf-py', type: 'boolean', defaultValue: false, effect: 'next-task' },
  { key: 'XHS_SERVER', label: '小红书旧签名服务地址', group: GROUP_PUBLISH, source: 'conf-py', type: 'text', defaultValue: '', effect: 'next-task', hint: '一般留空' },
  { key: 'YT_PROXY', label: 'YouTube 发布代理', group: GROUP_PUBLISH, source: 'conf-py', type: 'text', defaultValue: '', effect: 'next-task', hint: '例如 http://127.0.0.1:7890' },
  { key: 'BROWSER_LAUNCH_ARGS', label: '浏览器额外启动参数', group: GROUP_PUBLISH, source: 'conf-py', type: 'list', defaultValue: [], effect: 'next-task', hint: '多个参数用英文逗号分隔' },
  { key: 'GITHUB_TOKEN', label: 'GitHub Token（开源项目更新）', group: GROUP_PUBLISH, source: 'db', type: 'password', defaultValue: '', effect: 'immediate', secret: true, hint: '用于提升 GitHub API 额度，保存后生效' },
  { key: 'upstreamCheckMinutes', label: '开源项目检查间隔（分钟）', group: GROUP_TASKS, source: 'db', type: 'number', defaultValue: 360, min: 5, max: 10080, effect: 'immediate', hint: '检查上游的间隔，最小 5 分钟' },
  { key: 'upstreamEnabled', label: '开源项目自动采集', group: GROUP_TASKS, source: 'db', type: 'boolean', defaultValue: true, effect: 'immediate', hint: '关闭后不再请求上游，已采集数据保留' },
  { key: 'upstreamFeishuPush', label: '开源项目更新飞书推送', group: GROUP_TASKS, source: 'db', type: 'boolean', defaultValue: false, effect: 'immediate', hint: '有新提交时推送飞书卡片' },
  { key: 'upstreamFeishuMode', label: '开源项目更新飞书推送方式', group: GROUP_TASKS, source: 'db', type: 'select', defaultValue: 'app', options: [{ value: 'app', label: '开放平台应用机器人（推荐）' }, { value: 'webhook', label: '群自定义机器人 Webhook' }], effect: 'immediate', hint: '应用机器人或群 Webhook，独立于客户端配置' },
  { key: 'upstreamFeishuAppId', label: '开源项目更新飞书应用 App ID', group: GROUP_TASKS, source: 'db', type: 'text', defaultValue: '', effect: 'immediate', hint: '开放平台 → 凭证与基础信息 → App ID' },
  { key: 'upstreamFeishuAppSecret', label: '开源项目更新飞书应用 App Secret', group: GROUP_TASKS, source: 'db', type: 'password', defaultValue: '', effect: 'immediate', secret: true, hint: '开放平台 → 凭证与基础信息 → App Secret；加密存储' },
  { key: 'upstreamFeishuReceiveId', label: '开源项目更新飞书接收 ID', group: GROUP_TASKS, source: 'db', type: 'text', defaultValue: '', effect: 'immediate', hint: '填 open_id 或手机号；发群填 chat_id' },
  { key: 'upstreamFeishuReceiveType', label: '开源项目更新飞书接收类型', group: GROUP_TASKS, source: 'db', type: 'select', defaultValue: 'chat_id', options: [{ value: 'chat_id', label: '群聊 chat_id' }, { value: 'open_id', label: '个人 open_id' }, { value: 'user_id', label: '用户 user_id' }], effect: 'immediate' },
  { key: 'upstreamFeishuMsgType', label: '开源项目更新飞书消息类型', group: GROUP_TASKS, source: 'db', type: 'select', defaultValue: 'interactive', options: [{ value: 'interactive', label: '消息卡片（推荐，带按钮）' }, { value: 'text', label: '纯文本（兼容性最好）' }], effect: 'immediate', hint: '卡片或纯文本' },
  { key: 'upstreamFeishuWebhook', label: '开源项目更新飞书机器人 Webhook', group: GROUP_TASKS, source: 'db', type: 'password', defaultValue: '', effect: 'immediate', secret: true, hint: '群机器人 → 自定义机器人 → 复制 Webhook 地址' },
  { key: 'upstreamFeishuSignSecret', label: '开源项目更新飞书机器人签名密钥', group: GROUP_TASKS, source: 'db', type: 'password', defaultValue: '', effect: 'immediate', secret: true, hint: '可选；开启签名校验时填写' },

  // ---------- 文件与链接 ----------
  { key: 'signedUrlTtlSeconds', label: '文件链接有效期（秒）', group: GROUP_FILES, source: 'db', type: 'number', defaultValue: 86400, min: 60, max: 604800, effect: 'immediate' },
  { key: 'MAX_UPLOAD_MB', label: '单文件上传上限（MB）', group: GROUP_FILES, source: 'env', type: 'number', defaultValue: 100, min: 1, max: 4096, effect: 'restart' },
  { key: 'DATA_DIR', label: '数据目录', group: GROUP_FILES, source: 'env', type: 'text', defaultValue: './data', effect: 'restart', hint: '除非迁移数据，否则不要改' },

  // ---------- 登录与安全 ----------
  { key: 'sessionTtlHours', label: '登录有效期（小时）', group: GROUP_SECURITY, source: 'db', type: 'number', defaultValue: 720, min: 1, max: 87600, effect: 'immediate', hint: '只影响新登录' },
  { key: 'COOKIE_SECURE', label: 'HTTPS 安全 Cookie', group: GROUP_SECURITY, source: 'env', type: 'boolean', defaultValue: false, effect: 'restart', hint: 'HTTPS 部署必须开启' },
  { key: 'COOKIE_SAME_SITE', label: 'Cookie SameSite', group: GROUP_SECURITY, source: 'env', type: 'select', defaultValue: 'lax', options: [{ value: 'lax', label: 'lax（同域）' }, { value: 'strict', label: 'strict（严格）' }, { value: 'none', label: 'none（跨域，需同时开启 HTTPS）' }], effect: 'restart' },
  { key: 'MASTER_KEY_BASE64', label: '主加密密钥', group: GROUP_SECURITY, source: 'env', type: 'password', defaultValue: '', effect: 'restart', secret: true, readOnly: true, hint: '页面不可改；丢失后已存密钥无法解密' },

  // ---------- 后端服务 ----------
  { key: 'API_HOST', label: '后端监听地址', group: GROUP_BACKEND, source: 'env', type: 'text', defaultValue: '127.0.0.1', effect: 'restart', hint: '服务器部署通常填 0.0.0.0' },
  { key: 'API_PORT', label: '后端端口', group: GROUP_BACKEND, source: 'env', type: 'number', defaultValue: 6677, min: 1, max: 65535, effect: 'restart' },
  { key: 'PUBLIC_BASE_URL', label: '对外访问地址', group: GROUP_BACKEND, source: 'env', type: 'text', defaultValue: 'http://127.0.0.1:6677', effect: 'restart' },
  { key: 'CORS_ORIGINS', label: '允许访问的网页地址', group: GROUP_BACKEND, source: 'env', type: 'text', defaultValue: 'http://127.0.0.1:7788,http://localhost:7788,http://127.0.0.1:8899,http://localhost:8899', effect: 'restart', hint: '多个用英文逗号分隔，不能用 *' },

  // ---------- 前端页面 ----------
  { key: 'VITE_APP_MODE', label: '当前构建模式', group: GROUP_FRONTEND, source: 'frontend-env', type: 'select', defaultValue: 'client', options: [{ value: 'client', label: 'client（用户端）' }, { value: 'admin', label: 'admin（管理端）' }], effect: 'rebuild', hint: '改后需重新打包前端' },
  { key: 'VITE_CLIENT_URL', label: '客户端地址', group: GROUP_FRONTEND, source: 'frontend-env', type: 'text', defaultValue: 'http://127.0.0.1:7788', effect: 'rebuild' },
  { key: 'VITE_DEV_HOST', label: '开发监听地址', group: GROUP_FRONTEND, source: 'frontend-env', type: 'text', defaultValue: '127.0.0.1', effect: 'rebuild', hint: 'true 表示监听所有网卡' },
  { key: 'VITE_BACKEND_URL', label: '开发期后端地址', group: GROUP_FRONTEND, source: 'frontend-env', type: 'text', defaultValue: 'http://127.0.0.1:6677', effect: 'rebuild' },
  { key: 'VITE_API_BASE_URL', label: '网页 API 地址', group: GROUP_FRONTEND, source: 'frontend-env', type: 'text', defaultValue: '/api', effect: 'rebuild', hint: '跨域时填完整地址' },
  { key: 'VITE_WS_URL', label: '任务进度 WebSocket 地址', group: GROUP_FRONTEND, source: 'frontend-env', type: 'text', defaultValue: '', effect: 'rebuild', hint: '留空自动使用同源 /ws' },
]

const API_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BACKEND_ROOT = path.resolve(API_ROOT, '..')
const FRONTEND_ROOT = path.resolve(BACKEND_ROOT, '..', 'frontend')

const FILES: Record<Exclude<ConfigSource, 'db' | 'config-toml'>, string> = {
  env: path.join(API_ROOT, '.env'),
  'frontend-env': path.join(FRONTEND_ROOT, '.env'),
  'conf-py': path.join(BACKEND_ROOT, 'services', 'publish-proxy', 'conf.py'),
}

/**
 * 采集配置 config.toml：上游 CLI 从 $CATBUS_HOME/config.toml 读取，
 * 而 CATBUS_HOME 按租户隔离落在 data/tenants/<用户>/catbus-home，
 * 因此配置文件必须按当前租户解析，不能写成全局固定目录。
 */
function configTomlFile(): string {
  return path.join(tenantRoot(currentUserId()), 'catbus-home', 'config.toml')
}

function atomicWrite(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  if (fs.existsSync(file) && !fs.existsSync(`${file}.bak`)) {
    fs.copyFileSync(file, `${file}.bak`)
  }
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, content, 'utf8')
  fs.renameSync(tmp, file)
}

function readEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {}
  if (!fs.existsSync(file)) return out
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const idx = line.indexOf('=')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    let value = line.slice(idx + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    out[key] = value
  }
  return out
}

function writeEnvFile(file: string, values: Record<string, string>): void {
  const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/) : []
  const seen = new Set<string>()
  for (let i = 0; i < lines.length; i++) {
    const match = /^(\s*#?\s*)([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(lines[i])
    if (!match || !Object.prototype.hasOwnProperty.call(values, match[2])) continue
    lines[i] = `${match[2]}=${values[match[2]]}`
    seen.add(match[2])
  }
  for (const [key, value] of Object.entries(values)) {
    if (!seen.has(key)) lines.push(`${key}=${value}`)
  }
  atomicWrite(file, `${lines.join('\n').replace(/\n+$/, '')}\n`)
}

function parseText(raw: string): string | number | boolean | string[] {
  const text = raw.trim()
  if (text === 'True') return true
  if (text === 'False') return false
  if (/^-?\d+(\.\d+)?$/.test(text)) return Number(text)
  if (text.startsWith('[') && text.endsWith(']')) {
    try {
      const parsed = JSON.parse(text)
      if (Array.isArray(parsed)) return parsed.map(String)
    } catch { /* 保留原字符串 */ }
  }
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1)
  }
  return text
}

function readConfPy(file: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!fs.existsSync(file)) return out
  const text = fs.readFileSync(file, 'utf8')
  for (const field of PLATFORM_FIELDS) {
    if (field.source !== 'conf-py') continue
    const match = new RegExp(`^${field.key}\\s*=\\s*(.+)$`, 'm').exec(text)
    if (!match) continue
    const raw = match[1].trim()
    // conf.py 里有些值不是字面量，而是 os.environ.get("X", "默认").strip()。
    // 直接当字符串展示会让管理端把 Python 表达式原样写回配置，导致浏览器路径变成一段代码。
    const envGet = /^os\.environ\.get\(\s*['"]([A-Za-z_][A-Za-z0-9_]*)['"]\s*(?:,\s*['"]([^'"]*)['"])?\s*\)(?:\.strip\(\))?$/.exec(raw)
    if (envGet) {
      out[field.key] = process.env[envGet[1]] || envGet[2] || ''
      continue
    }
    // 非字面量表达式（如函数调用）一律视为空，等实际运行环境决定，避免展示成用户可保存的“值”
    if (!/^(['"]).*\1$/.test(raw) && !/^(True|False|-?\d+(\.\d+)?|\[.*\])$/.test(raw)) {
      out[field.key] = ''
      continue
    }
    out[field.key] = parseText(raw)
  }
  return out
}

function formatPy(value: unknown, field: ConfigField): string {
  if (field.type === 'boolean') return value ? 'True' : 'False'
  if (field.type === 'number') return String(Number(value))
  if (field.type === 'list') return JSON.stringify(Array.isArray(value) ? value : [])
  return JSON.stringify(String(value))
}

function writeConfPy(file: string, values: Record<string, unknown>): void {
  const fields = PLATFORM_FIELDS.filter((f) => f.source === 'conf-py' && Object.prototype.hasOwnProperty.call(values, f.key))
  let lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/) : []
  const seen = new Set<string>()
  for (const field of fields) {
    const replacement = `${field.key} = ${formatPy(values[field.key], field)}`
    let found = false
    lines = lines.map((line) => {
      if (found || !new RegExp(`^${field.key}\\s*=`).test(line)) return line
      found = true
      seen.add(field.key)
      return replacement
    })
    if (!found) lines.push(replacement)
  }
  atomicWrite(file, `${lines.join('\n').replace(/\n+$/, '')}\n`)
}

function readToml(file: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (!fs.existsSync(file)) return out
  let section = ''
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim()
    const head = /^\[([^\]]+)\]/.exec(line)
    if (head) { section = head[1].trim(); continue }
    const pair = /^([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line)
    if (!pair) continue
    const key = section ? `${section}.${pair[1]}` : pair[1]
    out[key] = parseText(pair[2])
  }
  return out
}

function formatToml(value: unknown, field: ConfigField): string {
  if (field.type === 'number') return String(Number(value))
  if (field.type === 'boolean') return value ? 'true' : 'false'
  return JSON.stringify(String(value ?? ''))
}

function writeToml(file: string, values: Record<string, unknown>): void {
  const fields = PLATFORM_FIELDS.filter((f) => f.source === 'config-toml' && Object.prototype.hasOwnProperty.call(values, f.key))
  let lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/) : []
  const seen = new Set<string>()
  let section = ''
  lines = lines.map((line) => {
    const head = /^\s*\[([^\]]+)\]/.exec(line)
    if (head) { section = head[1].trim(); return line }
    const pair = /^\s*([A-Za-z0-9_.-]+)\s*=\s*(.+)$/.exec(line)
    if (!pair) return line
    const fullKey = section ? `${section}.${pair[1]}` : pair[1]
    const field = fields.find((f) => f.key === fullKey)
    if (!field) return line
    seen.add(field.key)
    return `${pair[1]} = ${formatToml(values[field.key], field)}`
  })
  for (const field of fields) {
    if (seen.has(field.key)) continue
    if (field.key.includes('.')) {
      const [table, name] = field.key.split('.')
      const header = `[${table}]`
      const idx = lines.findIndex((line) => line.trim() === header)
      if (idx >= 0) lines.splice(idx + 1, 0, `${name} = ${formatToml(values[field.key], field)}`)
      else lines.push('', header, `${name} = ${formatToml(values[field.key], field)}`)
    } else {
      lines.push(`${field.key} = ${formatToml(values[field.key], field)}`)
    }
  }
  atomicWrite(file, `${lines.join('\n').replace(/\n+$/, '')}\n`)
}

function coerce(field: ConfigField, raw: unknown): string | number | boolean | string[] {
  if (field.type === 'boolean') return raw === true || String(raw) === 'true' || String(raw) === '1'
  if (field.type === 'number') {
    const n = Number(raw)
    if (!Number.isFinite(n)) throw new Error(`${field.label} 必须是数字`)
    if (field.min != null && n < field.min) throw new Error(`${field.label} 不能小于 ${field.min}`)
    if (field.max != null && n > field.max) throw new Error(`${field.label} 不能大于 ${field.max}`)
    return Math.floor(n)
  }
  if (field.type === 'list') {
    if (Array.isArray(raw)) return raw.map(String).map((s) => s.trim()).filter(Boolean)
    return String(raw || '').split(',').map((s) => s.trim()).filter(Boolean)
  }
  const text = String(raw ?? '')
  if (field.options && !field.options.some((o) => o.value === text)) throw new Error(`${field.label} 取值不合法`)
  return text
}

/** 供管理页渲染：字段定义 + 当前值（密钥脱敏） */
export function getPlatformConfigSchema(): { fields: ConfigField[]; values: Record<string, unknown> } {
  const values: Record<string, unknown> = {}
  const dbValues = getPlatformSettings()
  const envValues = readEnvFile(FILES.env)
  const feValues = readEnvFile(FILES['frontend-env'])
  const pyValues = readConfPy(FILES['conf-py'])
  const tomlValues = readToml(configTomlFile())

  for (const field of PLATFORM_FIELDS) {
    const fallback = field.defaultValue
    let raw: unknown = fallback
    if (field.source === 'db') raw = Object.prototype.hasOwnProperty.call(dbValues, field.key) ? readDbValue(field) : fallback
    else if (field.source === 'env') raw = envValues[field.key] ?? fallback
    else if (field.source === 'frontend-env') raw = feValues[field.key] ?? fallback
    else if (field.source === 'conf-py') raw = pyValues[field.key] ?? fallback
    else if (field.source === 'config-toml') raw = tomlValues[field.key] ?? fallback

    let value = raw
    try { value = coerce(field, raw) } catch { value = fallback }
    if (field.secret && String(value ?? '') !== '') value = '********'
    values[field.key] = value
  }
  return { fields: PLATFORM_FIELDS, values }
}

/**
 * 管理页保存：按来源分别落库或回写文件，返回生效提示。
 * 换机器人（App ID 变了）时会顺带作废属于旧机器人的 open_id 接收人。
 */
export function applyPlatformConfig(input: Record<string, unknown>): { restart: boolean; rebuild: boolean; nextTask: boolean; receiveIdCleared: boolean } {
  const bySource: Record<string, Record<string, unknown>> = {
    env: {}, 'frontend-env': {}, 'conf-py': {}, 'config-toml': {},
  }
  const result = { restart: false, rebuild: false, nextTask: false, receiveIdCleared: false }
  // 换机器人前的快照：open_id 是「应用内」标识，旧机器人的 open_id 对新机器人无效
  const prevAppId = runtime.upstreamFeishuAppId.trim()
  const prevReceiveId = runtime.upstreamFeishuReceiveId.trim()

  for (const [key, raw] of Object.entries(input)) {
    const field = PLATFORM_FIELDS.find((f) => f.key === key)
    if (!field || field.readOnly) continue
    // 密钥字段前端未改动时回传占位符，跳过写回，避免把星号存进去
    if (field.secret && (raw === '********' || raw === '__KEEP__' || raw === '')) continue
    // 监控页回显的是「前几位 + ****」掩码，原样提交时同样视为未修改
    if (field.secret && typeof raw === 'string' && raw.includes('****')) continue
    // 专用哨兵：管理端明确点「清除」时把密钥置空，而不是跳过
    if (field.secret && raw === '__CLEAR__') {
      if (field.source === 'db') storeDbValue(field, '')
      continue
    }
    const value = coerce(field, raw)

    if (field.source === 'db') {
      storeDbValue(field, value)
      if (field.key === 'maxConcurrentTasks') applyConcurrency(Number(value))
      continue
    }
    const source = field.source as Exclude<ConfigSource, 'db'>
    bySource[source][field.key] = value
    if (field.effect === 'restart') result.restart = true
    if (field.effect === 'rebuild') result.rebuild = true
    if (field.effect === 'next-task') result.nextTask = true
  }

  if (Object.keys(bySource.env).length) {
    const values: Record<string, string> = {}
    for (const [key, value] of Object.entries(bySource.env)) values[key] = String(value)
    writeEnvFile(FILES.env, values)
  }
  if (Object.keys(bySource['frontend-env']).length) {
    const values: Record<string, string> = {}
    for (const [key, value] of Object.entries(bySource['frontend-env'])) values[key] = String(value)
    writeEnvFile(FILES['frontend-env'], values)
  }
  if (Object.keys(bySource['conf-py']).length) writeConfPy(FILES['conf-py'], bySource['conf-py'])
  if (Object.keys(bySource['config-toml']).length) writeToml(configTomlFile(), bySource['config-toml'])

  // 换机器人后作废旧接收人：飞书的 open_id 是「应用内」的标识，
  // 同一个用户在新机器人上的 open_id 与旧的不同，旧值留着只会让推送一直报 230002。
  // 例外：本次提交里换了新的接收人（与旧值不同），说明用户是重新获取的，尊重用户选择。
  const nextAppId = runtime.upstreamFeishuAppId.trim()
  if (nextAppId && prevAppId && nextAppId !== prevAppId && prevReceiveId.startsWith('ou_')) {
    const submitted = Object.prototype.hasOwnProperty.call(input, 'upstreamFeishuReceiveId')
      ? String((input as Record<string, unknown>).upstreamFeishuReceiveId ?? '').trim()
      : ''
    const changedByUser = submitted && submitted !== prevReceiveId
    if (!changedByUser) {
      setPlatformSetting('upstreamFeishuReceiveId', '')
      setPlatformSetting('upstreamFeishuReceiveType', 'chat_id')
      setPlatformSetting('upstreamFeishuReceiveAppId', '')
      result.receiveIdCleared = true
    }
  }
  // 记录接收人归属的应用：open_id 只在签发它的那个应用里有效，
  // 存下归属后才能判断「这个 open_id 是不是当前机器人的」。
  if (Object.prototype.hasOwnProperty.call(input, 'upstreamFeishuReceiveId')) {
    const current = runtime.upstreamFeishuReceiveId.trim()
    setPlatformSetting('upstreamFeishuReceiveAppId', current.startsWith('ou_') ? nextAppId : '')
  }
  return result
}

let applyConcurrency: (value: number) => void = () => {}
export function registerConcurrencyApplier(fn: (value: number) => void): void {
  applyConcurrency = fn
  fn(runtime.maxConcurrentTasks)
}

/** 密钥字段加密由 crypto 模块在启动后注入，避免两模块循环依赖 */
let secretCodec: { encrypt: (plain: string) => string; decrypt: (payload: string) => string } | null = null
export function registerSecretCodec(codec: typeof secretCodec): void {
  secretCodec = codec
}

function storeDbValue(field: ConfigField, value: unknown): void {
  let stored = value
  if (field.secret && typeof stored === 'string' && stored) {
    stored = secretCodec ? `enc:${secretCodec.encrypt(stored)}` : stored
  }
  setPlatformSetting(field.key, stored)
}

function readDbValue(field: ConfigField): unknown {
  const raw = dbRaw<unknown>(field.key)
  if (field.secret && typeof raw === 'string' && raw.startsWith('enc:')) {
    if (!secretCodec) return ''
    try { return secretCodec.decrypt(raw.slice(4)) } catch { return '' }
  }
  return raw
}

function dbRaw<T>(key: string): T | undefined {
  const value = getPlatformSetting<T | undefined>(key, undefined)
  return value
}

function num(key: string, envValue: unknown, fallback: number, min: number, max: number): number {
  const stored = dbRaw<unknown>(key)
  const raw = stored !== undefined && stored !== null ? stored : envValue
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.floor(n)))
}

function str(key: string, envValue: unknown, fallback: string): string {
  const stored = dbRaw<unknown>(key)
  const raw = stored !== undefined && stored !== null ? stored : envValue
  const text = String(raw ?? '')
  return text || fallback
}

function secretStr(key: string, envValue: unknown): string {
  const field = PLATFORM_FIELDS.find((f) => f.key === key)
  const stored = field ? readDbValue(field) : undefined
  if (typeof stored === 'string') return stored
  return String(envValue ?? '')
}

function bool(key: string, envValue: unknown, fallback: boolean): boolean {
  const stored = dbRaw<unknown>(key)
  if (typeof stored === 'boolean') return stored
  const raw = stored !== undefined && stored !== null ? stored : envValue
  if (raw === undefined || raw === null || raw === '') return fallback
  return raw === true || raw === '1' || String(raw).toLowerCase() === 'true' || String(raw).toLowerCase() === 'yes'
}

/** 运行时参数：每次读取都优先查平台数据库，读不到才回退环境变量 / 默认值 */
export const runtime = {
  get maxConcurrentTasks() { return num('maxConcurrentTasks', process.env.MAX_CONCURRENT_TASKS, 2, 1, 10) },
  get maxTasksPerTenant() { return num('maxTasksPerTenant', process.env.MAX_TASKS_PER_TENANT, 20, 1, 500) },
  get modelTimeoutMs() { return num('modelTimeoutMs', config.modelTimeoutMs, 120000, 1000, 3600000) },
  get sessionTtlHours() { return num('sessionTtlHours', config.auth.sessionTtlHours, 168, 1, 336) },
  get signedUrlTtlSeconds() { return num('signedUrlTtlSeconds', process.env.SIGNED_URL_TTL_SECONDS, 86400, 60, 604800) },
  get githubToken() { return secretStr('GITHUB_TOKEN', process.env.GITHUB_TOKEN) },
  get upstreamCheckMinutes() { return num('upstreamCheckMinutes', process.env.UPSTREAM_CHECK_MINUTES, 360, 5, 10080) },
  get upstreamEnabled() { return bool('upstreamEnabled', process.env.UPSTREAM_ENABLED, true) },
  get upstreamFeishuPush() { return bool('upstreamFeishuPush', process.env.UPSTREAM_FEISHU_PUSH, false) },
  get upstreamFeishuMode() { return str('upstreamFeishuMode', process.env.UPSTREAM_FEISHU_MODE, 'app') === 'webhook' ? 'webhook' : 'app' },
  get upstreamFeishuAppId() { return str('upstreamFeishuAppId', process.env.UPSTREAM_FEISHU_APP_ID, '') },
  get upstreamFeishuAppSecret() { return secretStr('upstreamFeishuAppSecret', process.env.UPSTREAM_FEISHU_APP_SECRET) },
  get upstreamFeishuReceiveId() { return str('upstreamFeishuReceiveId', process.env.UPSTREAM_FEISHU_RECEIVE_ID, '') },
  /** 当前接收人 open_id 归属的应用（空串 = 未知，升级前的旧数据） */
  get upstreamFeishuReceiveAppId() { return str('upstreamFeishuReceiveAppId', process.env.UPSTREAM_FEISHU_RECEIVE_APP_ID, '') },
  get upstreamFeishuReceiveType() {
    const t = str('upstreamFeishuReceiveType', process.env.UPSTREAM_FEISHU_RECEIVE_TYPE, 'chat_id')
    return (['open_id', 'user_id'] as const).includes(t as any) ? (t as 'open_id' | 'user_id') : 'chat_id'
  },
  get upstreamFeishuMsgType() { return str('upstreamFeishuMsgType', process.env.UPSTREAM_FEISHU_MSG_TYPE, 'interactive') === 'text' ? 'text' : 'interactive' },
  get upstreamFeishuWebhook() { return secretStr('upstreamFeishuWebhook', process.env.UPSTREAM_FEISHU_WEBHOOK) },
  get upstreamFeishuSignSecret() { return secretStr('upstreamFeishuSignSecret', process.env.UPSTREAM_FEISHU_SIGN_SECRET) },
  get searchLimit() { return num('searchLimit', process.env.SEARCH_LIMIT, 20, 1, 100) },
  get crawlTimeoutMs() { return num('crawlTimeoutMs', process.env.CRAWL_TIMEOUT_MS, 120000, 10000, 600000) },
  get publishTimeoutMs() { return num('publishTimeoutMs', process.env.PUBLISH_TIMEOUT_MS, 900000, 30000, 3600000) },
  get publishQrcodeWaitMs() { return num('publishQrcodeWaitMs', process.env.PUBLISH_QRCODE_WAIT_MS, 60000, 10000, 600000) },
  get modelAllowPrivateEndpoint() { return bool('modelAllowPrivateEndpoint', process.env.MODEL_ALLOW_PRIVATE_ENDPOINT, false) },
  get modelAllowLocalEndpoint() { return bool('modelAllowLocalEndpoint', process.env.MODEL_ALLOW_LOCAL_ENDPOINT, false) },
}
