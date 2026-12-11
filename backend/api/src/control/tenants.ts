import { controlDb } from './db.js'
import { audit } from './users.js'

export interface TenantRow {
  user_id: string
  db_rel: string
  status: string
  created_at: string
  updated_at: string
}

export function getTenant(userId: string): TenantRow | null {
  return (controlDb.prepare('SELECT * FROM tenants WHERE user_id = ?').get(userId) as TenantRow) || null
}

export function listTenants(): TenantRow[] {
  return controlDb.prepare('SELECT * FROM tenants ORDER BY created_at').all() as TenantRow[]
}

/** 注销：删除用户记录（含会话/绑定），业务库与文件由 tenant.ts 删除后调用 */
export function deleteUserRecord(userId: string): void {
  controlDb.transaction(() => {
    controlDb.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId)
    controlDb.prepare('DELETE FROM auth_identities WHERE user_id = ?').run(userId)
    controlDb.prepare('DELETE FROM tenants WHERE user_id = ?').run(userId)
    controlDb.prepare('DELETE FROM users WHERE id = ?').run(userId)
  })()
  audit(userId, 'user.deleted', {})
}
