import type Database from 'better-sqlite3'

type Migration = { version: number; up: (db: Database.Database) => void }

function columnExists(db: Database.Database, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  return rows.some((r) => r.name === column)
}

function tableExists(db: Database.Database, table: string): boolean {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table)
  return !!row
}

/** 控制库迁移：users 表在早期版本里没有 expires_at */
const CONTROL_MIGRATIONS: Migration[] = [
  {
    version: 1,
    up: (db) => {
      if (tableExists(db, 'users') && !columnExists(db, 'users', 'expires_at')) {
        db.exec('ALTER TABLE users ADD COLUMN expires_at INTEGER NOT NULL DEFAULT 0')
      }
    },
  },
  {
    version: 2,
    up: (db) => {
      // 显示名称作为登录名必须唯一；历史重复数据先加后缀再去重建索引
      if (!tableExists(db, 'users')) return
      const duplicates = db.prepare(
        'SELECT display_name FROM users GROUP BY display_name HAVING COUNT(*) > 1',
      ).all() as Array<{ display_name: string }>
      const rename = db.prepare('UPDATE users SET display_name = ? WHERE id = ?')
      const exists = db.prepare('SELECT 1 FROM users WHERE display_name = ?')
      for (const { display_name } of duplicates) {
        const rows = db.prepare(
          'SELECT id FROM users WHERE display_name = ? ORDER BY created_at, rowid',
        ).all(display_name) as Array<{ id: string }>
        for (let i = 1; i < rows.length; i++) {
          let suffix = i
          while (exists.get(`${display_name}-${suffix}`)) suffix++
          rename.run(`${display_name}-${suffix}`, rows[i].id)
        }
      }
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_display_name ON users(display_name)')
    },
  },
  {
    version: 3,
    up: (db) => {
      // feishu_bot_contacts 加上 app_id：open_id 是应用内标识，换机器人后旧的 open_id 失效。
      // 老表以 open_id 为主键，无法直接加列（主键要变成 app_id+open_id），必须重建表。
      if (!tableExists(db, 'feishu_bot_contacts')) return
      if (columnExists(db, 'feishu_bot_contacts', 'app_id')) return
      const rows = db.prepare('SELECT * FROM feishu_bot_contacts').all() as Array<Record<string, unknown>>
      db.exec('ALTER TABLE feishu_bot_contacts RENAME TO feishu_bot_contacts_legacy')
      db.exec(`
        CREATE TABLE feishu_bot_contacts (
          app_id TEXT NOT NULL DEFAULT '',
          open_id TEXT NOT NULL,
          name TEXT NOT NULL DEFAULT '',
          chat_id TEXT NOT NULL DEFAULT '',
          chat_type TEXT NOT NULL DEFAULT '',
          source TEXT NOT NULL DEFAULT 'message',
          last_seen_at TEXT NOT NULL,
          PRIMARY KEY (app_id, open_id)
        )
      `)
      const insert = db.prepare(`
        INSERT OR REPLACE INTO feishu_bot_contacts
          (app_id, open_id, name, chat_id, chat_type, source, last_seen_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      // 存量记录归属哪个应用已无从考证：标成空串（= 未知应用），
      // 页面只展示、不作为「自动获取 open_id」的候选，避免再次拿到旧机器人的 open_id。
      for (const row of rows) {
        insert.run(
          '',
          String(row.open_id ?? ''),
          String(row.name ?? ''),
          String(row.chat_id ?? ''),
          String(row.chat_type ?? ''),
          String(row.source ?? 'message'),
          String(row.last_seen_at ?? ''),
        )
      }
      db.exec('DROP TABLE feishu_bot_contacts_legacy')
    },
  },
]

/**
 * 租户库迁移：当前建表语句已是最新。
 * 后续升级（新增列/索引/表）在此追加，不要修改历史版本。
 */
const TENANT_MIGRATIONS: Migration[] = [
  {
    version: 1,
    up: (db) => {
      // 镜像表（clone_tasks/create_tasks/comic_tasks）废弃：任务状态与业务数据已
      // 统一进 tasks 表。项目未交付，直接物理删除存量表。
      for (const table of ['clone_tasks', 'create_tasks', 'comic_tasks']) {
        if (tableExists(db, table)) db.exec(`DROP TABLE IF EXISTS ${table}`)
      }
    },
  },
]

function apply(db: Database.Database, migrations: Migration[], label: string): void {
  const current = Number(db.pragma('user_version', { simple: true })) || 0
  const target = migrations.length ? migrations[migrations.length - 1].version : 0
  if (current >= target) return
  for (const migration of migrations) {
    if (migration.version <= current) continue
    const run = db.transaction(() => {
      migration.up(db)
      db.pragma(`user_version = ${migration.version}`)
    })
    try {
      run()
    } catch (error) {
      throw new Error(`[migrate] ${label} 迁移到版本 ${migration.version} 失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

/** 控制库建表之后调用 */
export function migrateControl(db: Database.Database): void {
  apply(db, CONTROL_MIGRATIONS, 'control.db')
}

/** 租户库建表之后调用 */
export function migrateTenant(db: Database.Database): void {
  apply(db, TENANT_MIGRATIONS, 'app.db')
}
