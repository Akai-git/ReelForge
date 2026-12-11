import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { controlDb } from './db.js'
import { config } from '../config.js'
import { newId, nowIso } from '../ids.js'
import { ApiError } from '../response.js'
import { issueSession } from './auth.js'
import type { AuthResult } from './auth.js'

export interface UserRow {
  id: string
  username: string
  password_hash: string
  display_name: string
  role: string
  status: string
  expires_at: number
  created_at: string
  updated_at: string
}

export interface PublicUser {
  id: string
  username: string
  displayName: string
  role: string
  status: string
  expiresAt: number
  expired: boolean
  createdAt: string
  updatedAt: string
}

export function toPublic(row: UserRow): PublicUser {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    status: row.status,
    expiresAt: row.expires_at,
    expired: isExpired(row),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/** 到期判断：expires_at>0 且已过当前时间。到期不删数据，续费延长时间戳即可恢复 */
export function isExpired(row: Pick<UserRow, 'expires_at'>): boolean {
  return row.expires_at > 0 && row.expires_at < Date.now()
}

/**
 * scrypt 派生：显式使用 N=16384（Node 默认强度），但走异步回调版本，
 * 避免登录/改密高峰期 scryptSync 阻塞事件循环拖慢整个 API。
 */
function scryptAsync(plain: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(plain, salt, 64, { N: 16384, r: 8, p: 1 }, (error, derived) => {
      if (error) reject(error)
      else resolve(derived as Buffer)
    })
  })
}

/** scrypt 密码哈希：salt:hash，常量时间比较 */
export async function hashPassword(plain: string): Promise<string> {
  const salt = crypto.randomBytes(16).toString('hex')
  const hash = await scryptAsync(plain, salt)
  return `${salt}:${hash.toString('hex')}`
}

export async function verifyPassword(plain: string, stored: string): Promise<boolean> {
  if (!stored || !stored.includes(':')) return false
  const [salt, hash] = stored.split(':')
  const actual = await scryptAsync(plain, salt)
  const expected = Buffer.from(hash, 'hex')
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected)
}

export function tokenHash(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex')
}

/** 解析到期时间：毫秒时间戳 / ISO 字符串 / 数字天数（相对现在）都接受；0 或空表示永不过期 */
export function parseExpiry(value: unknown): number {
  if (value === null || value === undefined || value === '' || value === 0 || value === '0') return 0
  if (typeof value === 'number' && Number.isFinite(value)) {
    // 小于 100000 视为"从现在起 N 天"，否则视为毫秒时间戳
    return value < 100000 ? Date.now() + Math.floor(value) * 86400_000 : Math.floor(value)
  }
  if (typeof value === 'string') {
    const asNum = Number(value)
    if (Number.isFinite(asNum) && value.trim() !== '') {
      return asNum < 100000 ? Date.now() + Math.floor(asNum) * 86400_000 : Math.floor(asNum)
    }
    const ts = Date.parse(value)
    if (!Number.isNaN(ts)) return ts
  }
  throw new ApiError(400, '到期时间格式不合法')
}

export function audit(userId: string, action: string, detail: Record<string, unknown> = {}): void {
  controlDb.prepare(
    'INSERT INTO audit_logs(id, user_id, action, detail, created_at) VALUES(?,?,?,?,?)',
  ).run(newId('audit'), userId, action, JSON.stringify(detail), nowIso())
}

/**
 * 清理超过保留期的审计日志（created_at 为 ISO 字符串，字典序即时间序）。
 * 保留天数可用 AUDIT_LOG_RETENTION_DAYS 覆盖，默认 180 天；设为 0 表示不清理。
 */
export function purgeOldAuditLogs(): number {
  const days = Number(process.env.AUDIT_LOG_RETENTION_DAYS ?? 180)
  if (!Number.isFinite(days) || days <= 0) return 0
  const cutoff = new Date(Date.now() - days * 86400_000).toISOString()
  return controlDb.prepare('DELETE FROM audit_logs WHERE created_at < ?').run(cutoff).changes
}

/**
 * 是否已初始化：只要建过管理员（哪怕后来被停用）就永久关闭向导。
 * 否则管理员把自己停用后，任何人都能通过公开的 setup 再建一个 owner。
 */
export function isInitialized(): boolean {
  const row = controlDb.prepare(
    "SELECT 1 FROM users WHERE role IN ('owner','admin') LIMIT 1",
  ).get()
  return !!row
}

/** 目录名禁用字符：路径分隔符、Windows 保留字符、控制字符 */
// eslint-disable-next-line no-control-regex -- 这里就是要匹配控制字符
const DIR_UNSAFE = /[/\\:*?"<>|\u0000-\u001f]/g

/**
 * 租户目录名：用登录账号（显示名称）命名，运维可直接按账号找到数据目录。
 * 过滤路径非法字符、空格转下划线、去首尾点号（防隐藏目录与 ..）、超长截断；
 * 再与已有目录做大小写不敏感去重——macOS/Windows 文件系统不区分大小写，
 * 只靠显示名称唯一约束不足以保证目录不撞。
 */
function tenantDirName(displayName: string): string {
  const base = displayName.normalize('NFC')
    .replace(DIR_UNSAFE, '')
    .replace(/\s+/g, '_')
    .replace(/^[._]+/, '')
    .replace(/[._]+$/, '')
    .slice(0, 40) || 'tenant'
  const taken = new Set(
    (controlDb.prepare('SELECT db_rel FROM tenants').all() as Array<{ db_rel: string }>)
      .map((r) => String(r.db_rel || '').replace(/\\/g, '/').split('/')[0].toLowerCase())
      .filter(Boolean),
  )
  let name = base
  for (let i = 2; i < 1000 && (taken.has(name.toLowerCase()) || fs.existsSync(path.join(config.tenantsDir, name))); i++) {
    name = `${base}-${i}`
  }
  return name
}

/** 创建用户 + 租户记录；租户库文件本身由 tenant.ts 惰性创建 */
export async function createUser(input: {
  username?: string
  password?: string
  displayName?: string
  role?: string
  expiresAt?: number
}): Promise<PublicUser> {
  const displayName = String(input.displayName || '').trim()
  if (!displayName) throw new ApiError(400, '请输入显示名称')
  // 内部账号由系统生成，不暴露给用户；登录统一使用显示名称
  const username = input.username
    ? String(input.username).trim().toLowerCase()
    : `u_${crypto.randomBytes(6).toString('hex')}`
  if (input.username && !/^[a-z0-9_-]{3,32}$/.test(username)) {
    throw new ApiError(400, '用户名需 3-32 位小写字母、数字、下划线或连字符')
  }
  const password = input.password ? String(input.password) : ''
  if (password && password.length < 8) throw new ApiError(400, '密码至少 8 位')
  const id = newId('usr')
  const now = nowIso()
  if (!password) throw new ApiError(400, '密码不能为空')
  const passwordHash = await hashPassword(password)
  controlDb.transaction(() => {
    // 检查与插入放在同一事务里，避免并发创建重名用户
    if (controlDb.prepare('SELECT id FROM users WHERE display_name = ?').get(displayName)) {
      throw new ApiError(409, '显示名称已存在，请换一个')
    }
    if (controlDb.prepare('SELECT id FROM users WHERE username = ?').get(username)) {
      throw new ApiError(409, '用户名已存在')
    }
    controlDb.prepare(`
      INSERT INTO users(id, username, password_hash, display_name, role, status, expires_at, created_at, updated_at)
      VALUES(?,?,?,?,?, 'active', ?, ?, ?)
    `).run(id, username, passwordHash,
      displayName, input.role || 'user', input.expiresAt || 0, now, now)
    // db_rel 的目录段即租户目录名（按登录账号生成），tenant.ts 据此定位 app.db
    controlDb.prepare(`
      INSERT INTO tenants(user_id, db_rel, status, created_at, updated_at) VALUES(?,?, 'active', ?, ?)
    `).run(id, path.join(tenantDirName(displayName), 'app.db'), now, now)
  })()
  audit(id, 'user.created', { username, role: input.role || 'user' })
  return getUser(id)!
}

/**
 * 首次初始化串行锁：Node 单线程下 isInitialized() 与 createUser() 之间不会被别的请求插入，
 * 这个形式上的锁只用于封住同一轮事件循环里的并发 setup；长期防线仍是 isInitialized()。
 */
let setupLock: Promise<unknown> | null = null

/**
 * 首次启动向导：创建管理员。仅当系统未初始化时可用；一旦有活跃管理员永久关闭。
 * 这样不存在任何写死的账号密码——第一个管理员由部署者现场设定。
 */
export async function setupAdmin(input: {
  password: string
  displayName?: string
}): Promise<AuthResult> {
  if (setupLock) throw new ApiError(409, '系统已初始化')
  let release!: () => void
  setupLock = new Promise<void>((resolve) => { release = resolve })
  try {
    if (isInitialized()) throw new ApiError(409, '管理员已初始化，不能再执行首次设置')
    const password = String(input.password || '')
    if (password.length < 8) throw new ApiError(400, '密码至少 8 位')
    const user = await createUser({
      password,
      displayName: String(input.displayName || '管理员'),
      role: 'owner',
      expiresAt: 0, // 管理员永不过期
    })
    const row = getRawUser(user.id)!
    audit(user.id, 'setup.completed', { username: user.username })
    return issueSession(row)
  } finally {
    release()
    setupLock = null
  }
}

export function getUser(id: string): PublicUser | null {
  const row = controlDb.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined
  return row ? toPublic(row) : null
}

export function getUserByUsername(username: string): (UserRow) | null {
  return (controlDb.prepare('SELECT * FROM users WHERE username = ?').get(username.trim().toLowerCase()) as UserRow) || null
}

/** 登录标识：显示名称（兼容旧的内部用户名） */
export function getUserByDisplayName(displayName: string): UserRow | null {
  return (controlDb.prepare('SELECT * FROM users WHERE display_name = ?').get(displayName.trim()) as UserRow) || null
}

export function getRawUser(id: string): UserRow | null {
  return (controlDb.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow) || null
}

export function listUsers(): PublicUser[] {
  const rows = controlDb.prepare('SELECT * FROM users ORDER BY created_at').all() as UserRow[]
  return rows.map(toPublic)
}

/** 管理员改用户：到期时间（续费）、状态（停用/启用）、显示名、角色 */
export function updateUser(id: string, patch: {
  expiresAt?: number
  status?: string
  displayName?: string
  role?: string
}): PublicUser {
  const row = getRawUser(id)
  if (!row) throw new ApiError(404, '用户不存在')
  const newDisplayName = patch.displayName === undefined ? undefined : String(patch.displayName).trim()
  if (newDisplayName === '') throw new ApiError(400, '显示名称不能为空')
  const sets: string[] = []
  const values: unknown[] = []
  if (patch.expiresAt !== undefined) {
    if (!Number.isFinite(patch.expiresAt)) throw new ApiError(400, '到期时间不合法')
    sets.push('expires_at = ?'); values.push(patch.expiresAt)
  }
  if (patch.status !== undefined) {
    if (!['active', 'disabled'].includes(patch.status)) throw new ApiError(400, '状态只能是 active 或 disabled')
    sets.push('status = ?'); values.push(patch.status)
  }
  if (newDisplayName !== undefined) { sets.push('display_name = ?'); values.push(newDisplayName) }
  if (patch.role !== undefined) {
    if (!['owner', 'admin', 'user'].includes(patch.role)) throw new ApiError(400, '角色不合法')
    sets.push('role = ?'); values.push(patch.role)
  }
  if (sets.length === 0) return toPublic(row)
  sets.push('updated_at = ?'); values.push(nowIso())
  values.push(id)
  controlDb.transaction(() => {
    // 唯一性检查与更新同一事务，排除自身，避免并发改名冲突
    if (newDisplayName !== undefined) {
      const dup = controlDb.prepare(
        'SELECT id FROM users WHERE display_name = ? AND id <> ?',
      ).get(newDisplayName, id)
      if (dup) throw new ApiError(409, '显示名称已存在，请换一个')
    }
    controlDb.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).run(...values)
    // 租户状态与账号状态保持一致：停用后后台调度器立即不再执行该用户的任务
    if (patch.status !== undefined) {
      controlDb.prepare('UPDATE tenants SET status = ? WHERE user_id = ?').run(patch.status, id)
    }
  })()
  // 停用 / 到期 / 改密都会让现有 token 立即失效（resolveSession 每次查库）
  audit(id, 'user.updated', { fields: sets })
  return getUser(id)!
}

/** 管理员重置密码：撤销该用户所有会话，强制重新登录 */
export async function resetPassword(id: string, newPassword: string): Promise<void> {
  const row = getRawUser(id)
  if (!row) throw new ApiError(404, '用户不存在')
  const password = String(newPassword || '')
  if (password.length < 8) throw new ApiError(400, '密码至少 8 位')
  const passwordHash = await hashPassword(password)
  controlDb.transaction(() => {
    controlDb.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
      .run(passwordHash, nowIso(), id)
    controlDb.prepare('DELETE FROM sessions WHERE user_id = ?').run(id)
  })()
  audit(id, 'password.reset.by_admin', {})
}

/** 用户自助改密：验证旧密码，保留当前会话、撤销其他会话 */
export async function changePassword(userId: string, oldPassword: string, newPassword: string, currentToken?: string): Promise<void> {
  const row = getRawUser(userId)
  if (!row) throw new ApiError(404, '用户不存在')
  if (!row.password_hash || !await verifyPassword(String(oldPassword || ''), row.password_hash)) {
    throw new ApiError(400, '原密码不正确')
  }
  const password = String(newPassword || '')
  if (password.length < 8) throw new ApiError(400, '新密码至少 8 位')
  if (await verifyPassword(password, row.password_hash)) throw new ApiError(400, '新密码不能与原密码相同')
  const currentHash = currentToken ? tokenHash(currentToken) : ''
  const passwordHash = await hashPassword(password)
  controlDb.transaction(() => {
    controlDb.prepare('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?')
      .run(passwordHash, nowIso(), userId)
    controlDb.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash != ?').run(userId, currentHash)
  })()
  audit(userId, 'password.changed', {})
}
