import { controlDb } from './db.js'
import { nowIso } from '../ids.js'

/**
 * 平台级配置：只存控制主库 control.db，跨租户共享。
 * 与租户库 getSetting/setSetting 严格区分，管理员改这里不会影响单个用户自己的设置。
 */
export function getPlatformSetting<T>(key: string, fallback: T): T {
  const row = controlDb.prepare('SELECT value FROM platform_settings WHERE key = ?').get(key) as { value: string } | undefined
  if (!row) return fallback
  try {
    return JSON.parse(row.value) as T
  } catch {
    return fallback
  }
}

export function getPlatformSettings(): Record<string, unknown> {
  const rows = controlDb.prepare('SELECT key, value FROM platform_settings').all() as Array<{ key: string; value: string }>
  const out: Record<string, unknown> = {}
  for (const row of rows) {
    try {
      out[row.key] = JSON.parse(row.value)
    } catch {
      // 脏数据跳过，回退到默认值，不让整个配置页打不开
    }
  }
  return out
}

export function setPlatformSetting(key: string, value: unknown): void {
  controlDb.prepare(`
    INSERT INTO platform_settings(key, value, updated_at) VALUES(?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, JSON.stringify(value ?? null), nowIso())
}
