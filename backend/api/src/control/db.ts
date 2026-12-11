import fs from 'node:fs'
import Database from 'better-sqlite3'
import { config } from '../config.js'
import { migrateControl } from '../migrate.js'

/**
 * 控制主库 control.db：只存跨租户的元信息，绝不存用户业务数据。
 * 业务数据 / 模型密钥 / 文件全部在各用户自己的 tenant 库与目录里。
 */
fs.mkdirSync(config.dataDir, { recursive: true })
fs.mkdirSync(config.tenantsDir, { recursive: true })

export const controlDb = new Database(config.controlDbPath)
controlDb.pragma('journal_mode = WAL')
controlDb.pragma('foreign_keys = ON')
controlDb.pragma('busy_timeout = 5000')

controlDb.exec(`
-- 用户：password_hash 为 scrypt 的 salt:hash；expires_at 毫秒时间戳，0=永不过期
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'user',
  status TEXT NOT NULL DEFAULT 'active',
  expires_at INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);

-- 租户：一个用户一个独立库 + 目录，db_rel 相对 tenantsDir
CREATE TABLE IF NOT EXISTS tenants (
  user_id TEXT PRIMARY KEY,
  db_rel TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 会话：只存 token 的 sha256，明文 token 只在登录响应出现一次
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- 第三方身份绑定表：当前仅账号密码登录，但 deleteUserRecord 仍会清理此表，
-- 且历史库里可能存在绑定数据，故保留结构与索引。平台账号统一走 publish_accounts，与此无关。
CREATE TABLE IF NOT EXISTS auth_identities (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  external_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(provider, external_id)
);
CREATE INDEX IF NOT EXISTS idx_auth_identities_user ON auth_identities(user_id);

-- 审计：注册/登录/注销等关键操作，用户注销后仍保留（脱敏，不含业务数据）
CREATE TABLE IF NOT EXISTS audit_logs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_logs(user_id, created_at DESC);

-- 平台级配置：跨租户共享，只能由管理员在管理端修改。
-- 业务设置仍放各租户库 app_settings，两者不可混用。
CREATE TABLE IF NOT EXISTS platform_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 开源项目上游监控：项目基线 + 更新事件。仅存版本元数据，不存业务数据。
CREATE TABLE IF NOT EXISTS upstream_projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  repo TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT '',
  local_path TEXT NOT NULL DEFAULT '',
  license TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  baseline_sha TEXT NOT NULL DEFAULT '',
  baseline_date TEXT NOT NULL DEFAULT '',
  baseline_message TEXT NOT NULL DEFAULT '',
  latest_sha TEXT NOT NULL DEFAULT '',
  latest_date TEXT NOT NULL DEFAULT '',
  latest_message TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'unknown',
  has_update INTEGER NOT NULL DEFAULT 0,
  last_checked_at TEXT NOT NULL DEFAULT '',
  last_error TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS upstream_events (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  sha TEXT NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  date TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  acknowledged INTEGER NOT NULL DEFAULT 0,
  notified INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  UNIQUE(project_id, sha)
);
CREATE INDEX IF NOT EXISTS idx_upstream_events_project ON upstream_events(project_id, created_at DESC);

-- 管理端飞书应用机器人自动发现的成员（用户给机器人发消息时飞书事件里带 sender.open_id）
-- app_id 必带：open_id 是「应用内」的用户标识，同一个人换一台机器人（换 App ID）后 open_id 会变。
-- 不带 app_id 就会把旧机器人的 open_id 当成新机器人的用，推送必然失败。
CREATE TABLE IF NOT EXISTS feishu_bot_contacts (
  app_id TEXT NOT NULL DEFAULT '',
  open_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  chat_id TEXT NOT NULL DEFAULT '',
  chat_type TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'message',
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (app_id, open_id)
);
`)

// 版本化迁移：替代原来散落的老库补丁，按序执行并写入 user_version
migrateControl(controlDb)

// 兼容早期建过 upstream 表但缺列的本地库：CREATE TABLE IF NOT EXISTS 不会补列
function ensureColumn(table: string, column: string, ddl: string): void {
  const cols = controlDb.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
  if (cols.length && !cols.some((c) => c.name === column)) {
    controlDb.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`)
  }
}
ensureColumn('upstream_projects', 'note', "TEXT NOT NULL DEFAULT ''")
ensureColumn('upstream_events', 'acknowledged', 'INTEGER NOT NULL DEFAULT 0')
ensureColumn('upstream_events', 'notified', 'INTEGER NOT NULL DEFAULT 0')
