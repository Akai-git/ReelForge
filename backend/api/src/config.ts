import path from 'node:path'
import { fileURLToPath } from 'node:url'
import dotenv from 'dotenv'
import { num, list } from '@app/shared'

// API 独立服务：src/ 与 dist/ 的上一级都是 api/ 自身目录，
// 数据(.env、data/)随服务走，可整体拷走独立部署
const here = path.dirname(fileURLToPath(import.meta.url))
export const BACKEND_ROOT = path.resolve(here, '..')
// 项目根：backend/api 的上两级，与 backend/、frontend/ 平级
export const PROJECT_ROOT = path.resolve(BACKEND_ROOT, '..', '..')

dotenv.config({ path: path.join(BACKEND_ROOT, '.env') })

// num / list 环境变量解析辅助函数由 @app/shared 提供，API 网关合并后仍复用同一份实现

/**
 * 数据目录独立于后端代码目录，放在项目根 data/，与 backend、frontend 平级。
 * 这样升级/替换后端代码时不会连带数据，备份也只需拷一个目录。
 * DATA_DIR 可覆盖：相对路径按 backend/api 解析，绝对路径原样使用。
 */
const dataDir = process.env.DATA_DIR
  ? path.resolve(BACKEND_ROOT, process.env.DATA_DIR)
  : path.join(PROJECT_ROOT, 'data')
// 主库：只存用户/租户/会话/授权/审计，不存业务数据
const controlDbPath = path.join(dataDir, 'control.db')
// 每个用户一个独立目录：app.db + uploads/videos/sessions
const tenantsDir = path.join(dataDir, 'tenants')
const publicBaseUrl = (process.env.PUBLIC_BASE_URL || `http://127.0.0.1:${num(process.env.API_PORT, 6677)}`).replace(/\/+$/, '')

export const config = Object.freeze({
  api: {
    host: process.env.API_HOST || '127.0.0.1',
    // 网关已合并进本进程，6677 是唯一对外 HTTP 入口
    port: num(process.env.API_PORT, 6677),
  },
  publicBaseUrl,
  corsOrigins: list(process.env.CORS_ORIGINS, [
    'http://127.0.0.1:7788', 'http://localhost:7788',
    'http://127.0.0.1:8899', 'http://localhost:8899',
  ]),
  dataDir,
  controlDbPath,
  tenantsDir,
  /**
   * 允许的存储根目录：默认只允许 data/。
   * 需要把素材放到大容量磁盘时用 STORAGE_ALLOWED_ROOTS=/mnt/av,/data2 显式授权，
   * 不能靠用户随便填一个绝对路径就把文件根目录搬到其他租户目录或系统目录。
   */
  storageAllowedRoots: [
    dataDir,
    ...list(process.env.STORAGE_ALLOWED_ROOTS, []).map((dir) => path.resolve(BACKEND_ROOT, dir)),
  ],
  masterKeyPath: path.join(dataDir, '.master_key'),
  masterKeyBase64: process.env.MASTER_KEY_BASE64 || '',
  dirs: {
    uploads: 'uploads',
    videos: 'videos',
    sessions: 'sessions',
  },
  auth: {
    // 默认 7 天（168h）；上限见 control/auth.ts 的 SESSION_TTL_MAX_HOURS（14 天）
    sessionTtlHours: num(process.env.SESSION_TTL_HOURS, 168),
    /** 首次初始化只允许本机或局域网访问，创建完成后接口自动关闭 */
    // HTTPS 部署（PUBLIC_BASE_URL 为 https）时自动启用 Secure；COOKIE_SECURE 显式 true/false 可覆盖。
    // 避免 HTTPS 反代后漏配导致 Cookie 在明文 HTTP 中发送被中间人窃取。
    cookieSecure: process.env.COOKIE_SECURE === 'true'
      ? true
      : process.env.COOKIE_SECURE === 'false'
        ? false
        : publicBaseUrl.startsWith('https://'),
    // 跨站部署（前端与 API 不同域）设 COOKIE_SAME_SITE=none，需同时开 Secure
    cookieSameSite: (process.env.COOKIE_SAME_SITE === 'none' ? 'none'
      : process.env.COOKIE_SAME_SITE === 'strict' ? 'strict' : 'lax') as 'lax' | 'strict' | 'none',
  },
  /** 反向代理信任范围：默认只信本机；代理网络用 TRUST_PROXY 显式放宽 */
  trustProxy: process.env.TRUST_PROXY || '127.0.0.1',
  maxUploadMb: num(process.env.MAX_UPLOAD_MB, 100),
  modelTimeoutMs: num(process.env.MODEL_TIMEOUT_MS, 120000),
  /**
   * 文件链接是否带域名：默认 relative（/files/...），由 nginx / vite 同源转发，
   * 换域名换端口都不用改库里已存的链接，也方便直接把链接转发给别人。
   * 前端与 API 不同域、且中间没有反代时设 FILE_URL_MODE=absolute 回退成完整地址。
   */
  fileUrlMode: (process.env.FILE_URL_MODE === 'absolute' ? 'absolute' : 'relative') as 'relative' | 'absolute',
} as const)

// SameSite=None 必须配合 Secure，否则现代浏览器直接拒绝 Cookie，登录会莫名失效。
// 只强警告不 crash：本地 http 开发仍可用 lax 正常启动。
if (config.auth.cookieSameSite === 'none' && !config.auth.cookieSecure) {
  console.warn('[api][安全警告] COOKIE_SAME_SITE=none 时必须同时设置 COOKIE_SECURE=true，否则浏览器将拒绝会话 Cookie，登录会失效！')
}
