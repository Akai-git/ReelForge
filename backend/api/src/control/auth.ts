import crypto from 'node:crypto'
import { config } from '../config.js'
import { controlDb } from './db.js'
import { ApiError } from '../response.js'
import { nowIso } from '../ids.js'
import {
  type UserRow, type PublicUser, toPublic, isExpired,
  hashPassword, verifyPassword, tokenHash,
  getUserByUsername, getUserByDisplayName, audit,
} from './users.js'

export interface AuthResult {
  token: string
  expiresAt: number
  user: PublicUser
}

// 缓存一个假哈希：用户不存在时也跑一次 scrypt，消除"存在→慢 / 不存在→快"的时序侧信道
let dummyPasswordHash = ''
async function ensureDummyHash(): Promise<string> {
  if (!dummyPasswordHash) dummyPasswordHash = await hashPassword('timing-equalizer-dummy')
  return dummyPasswordHash
}

/** 登录：先校验密码再判断状态/到期，消除账号存在性与状态的时序/消息枚举；明文 token 只在此返回一次 */
export async function login(identifier: string, password: string): Promise<AuthResult> {
  const name = String(identifier || '').trim()
  const row = getUserByDisplayName(name) || getUserByUsername(name)
  if (!row) {
    await verifyPassword(password, await ensureDummyHash())
    throw new ApiError(401, '账号或密码错误')
  }
  // 密码校验放在状态/到期判断之前：让到期账号与正常账号的响应时延一致，避免用时延区分账号状态
  if (row.status !== 'active' || !row.password_hash || !await verifyPassword(password, row.password_hash)) {
    throw new ApiError(401, '账号或密码错误')
  }
  if (isExpired(row)) throw new ApiError(403, '账号已到期，请联系管理员续费')
  return issueSession(row)
}

/** 清理过期会话，返回删除条数；签发会话时调用，也可由启动/定时任务调用 */
export function purgeExpiredSessions(): number {
  return controlDb.prepare('DELETE FROM sessions WHERE expires_at < ?').run(Date.now()).changes
}

/** 会话有效期上限（14 天）与单用户会话数上限；默认 7 天，见 config.auth.sessionTtlHours */
const SESSION_TTL_MAX_HOURS = 336
const MAX_SESSIONS_PER_USER = 10

export function issueSession(row: UserRow): AuthResult {
  purgeExpiredSessions()
  const ttlHours = Math.min(Math.max(1, config.auth.sessionTtlHours), SESSION_TTL_MAX_HOURS)
  const token = crypto.randomBytes(32).toString('base64url')
  const expiresAt = Date.now() + ttlHours * 3600_000
  const now = nowIso()
  controlDb.transaction(() => {
    controlDb.prepare(
      'INSERT INTO sessions(token_hash, user_id, expires_at, created_at) VALUES(?,?,?,?)',
    ).run(tokenHash(token), row.id, expiresAt, now)
    // 单用户最多保留 10 个会话，超出删除最旧的
    controlDb.prepare(`
      DELETE FROM sessions WHERE user_id = ? AND token_hash NOT IN (
        SELECT token_hash FROM sessions WHERE user_id = ?
        ORDER BY created_at DESC, rowid DESC LIMIT ?
      )
    `).run(row.id, row.id, MAX_SESSIONS_PER_USER)
  })()
  audit(row.id, 'session.created', {})
  return { token, expiresAt, user: toPublic(row) }
}

export type TokenResult =
  | { ok: true; userId: string }
  | { ok: false; reason: 'invalid' | 'expired' | 'disabled' }

/** 校验 token：返回明确原因，到期/停用的账号所有会话立即失效（数据保留，续费后可重新登录） */
export function checkToken(token: string): TokenResult {
  if (!token) return { ok: false, reason: 'invalid' }
  const row = controlDb.prepare(`
    SELECT s.user_id, s.expires_at AS session_expiry, u.status, u.expires_at AS user_expiry
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `).get(tokenHash(token)) as {
    user_id: string; session_expiry: number; status: string; user_expiry: number
  } | undefined
  if (!row) return { ok: false, reason: 'invalid' }
  if (row.session_expiry < Date.now()) return { ok: false, reason: 'invalid' }
  if (row.status !== 'active') return { ok: false, reason: 'disabled' }
  if (row.user_expiry > 0 && row.user_expiry < Date.now()) return { ok: false, reason: 'expired' }
  return { ok: true, userId: row.user_id }
}

export function revokeSession(token: string): void {
  controlDb.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash(token))
}

export function listSessions(userId: string): Array<{ expiresAt: number; createdAt: string }> {
  const rows = controlDb.prepare(
    'SELECT expires_at, created_at FROM sessions WHERE user_id = ?',
  ).all(userId) as Array<{ expires_at: number; created_at: string }>
  return rows.map((r) => ({ expiresAt: r.expires_at, createdAt: r.created_at }))
}
