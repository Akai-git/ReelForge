import type Database from 'better-sqlite3'
import { currentTenant } from './tenant.js'
import { nowIso } from './ids.js'

/**
 * db 是租户库的上下文代理：业务代码照旧写 db.prepare(...)，
 * 实际连接由 AsyncLocalStorage 里的当前用户决定，实现零改动隔离。
 */
export const db: Database.Database = new Proxy({} as Database.Database, {
  get(_target, prop) {
    const conn = currentTenant().db
    const value = Reflect.get(conn, prop)
    return typeof value === 'function' ? value.bind(conn) : value
  },
})

export function parseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function stringify(value: unknown): string {
  return JSON.stringify(value ?? null)
}

export function getSetting<T>(key: string, fallback: T): T {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as { value: string } | undefined
  return row ? parseJson<T>(row.value, fallback) : fallback
}

export function setSetting(key: string, value: unknown): void {
  db.prepare(`
    INSERT INTO app_settings(key, value, updated_at) VALUES(?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, stringify(value), nowIso())
}

export function deleteSetting(key: string): void {
  db.prepare('DELETE FROM app_settings WHERE key = ?').run(key)
}
