import { db, parseJson, getSetting, setSetting } from './db.js'
import { listTenants } from './control.js'
import { runWithTenant } from './tenant.js'
import { publicUrl } from './storage.js'

/**
 * 旧版 /files 链接签名没有过期时间（32 字节 hex），升级到 v2 签名后会被拒绝。
 * 启动时把库里存量的旧链接重签一次，避免用户已保存的素材/成片突然打不开。
 */
const LEGACY_SIGNATURE = /[?&]s=[0-9a-f]{64}(?:&|$)/i

function resignUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !LEGACY_SIGNATURE.test(raw)) return null
  const pathname = raw.split('?')[0]
  const match = pathname.match(/^\/files\/([^/]+)\/(.+)$/)
  if (!match) return null
  // publicUrl 会用当前租户上下文签名；调用方已切到该用户库
  return publicUrl(match[2])
}

function resignRow(table: string, row: any, columns: string[]): Record<string, any> | null {
  const patch: Record<string, any> = {}
  for (const column of columns) {
    const fresh = resignUrl(row[column])
    if (fresh) patch[column] = fresh
  }
  return Object.keys(patch).length ? patch : null
}

function resignData(dataRaw: string): string | null {
  let changed = false
  const data = parseJson<Record<string, any>>(dataRaw, {})
  for (const key of Object.keys(data)) {
    const fresh = resignUrl(data[key])
    if (fresh) {
      data[key] = fresh
      changed = true
    }
  }
  return changed ? JSON.stringify(data) : null
}

function migrateTenant(): void {
  const tables: Array<{ name: string; columns: string[] }> = [
    { name: 'materials', columns: ['url', 'preview'] },
    { name: 'videos', columns: ['url'] },
  ]
  for (const { name, columns } of tables) {
    let rows: any[] = []
    try { rows = db.prepare(`SELECT * FROM ${name}`).all() as any[] } catch { continue } // NON-USER-INPUT: name 来自下方硬编码 tables 数组，非用户输入
    for (const row of rows) {
      const patch = resignRow(name, row, columns)
      const freshData = resignData(String(row.data || '{}'))
      if (!patch && !freshData) continue
      const sets: string[] = []
      const params: any[] = []
      for (const [key, value] of Object.entries(patch || {})) {
        sets.push(`${key} = ?`)
        params.push(value)
      }
      if (freshData) {
        sets.push('data = ?')
        params.push(freshData)
      }
      try {
        db.prepare(`UPDATE ${name} SET ${sets.join(', ')} WHERE id = ?`).run(...params, row.id) // NON-USER-INPUT: name 来自硬编码 tables 数组，sets 为列名=? 占位符
      } catch (error) {
        console.warn(`[urlMigration] 更新 ${name}/${row.id} 失败`, error)
      }
    }
  }
}

/** 一次性标记：重签全表只在升级后做一轮，避免每次启动都扫描所有租户的全部记录 */
const RESIGNED_FLAG = 'legacyUrlResigned'

/** 幂等：只处理仍带旧签名的 URL，新签名不会被重复改写 */
export function migrateLegacyFileUrls(): void {
  for (const tenant of listTenants()) {
    try {
      runWithTenant(tenant.user_id, () => {
        if (getSetting<boolean>(RESIGNED_FLAG, false)) return
        migrateTenant()
        // 迁移成功才写标记；中途失败下次启动仍会重试（重签本身也是幂等的）
        setSetting(RESIGNED_FLAG, true)
      })
    } catch (error) {
      console.warn(`[urlMigration] 租户 ${tenant.user_id} 迁移失败`, error)
    }
  }
}
