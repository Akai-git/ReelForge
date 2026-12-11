import fs from 'node:fs'
import path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import Database from 'better-sqlite3'
import { config } from './config.js'
import { getTenant } from './control.js'
import { ApiError } from './response.js'
import { migrateTenant } from './migrate.js'

/**
 * 多租户核心：一个用户一个独立 SQLite 库 + 目录。
 * AsyncLocalStorage 保存当前请求所属租户，db 代理据此把 db.prepare() 路由到对应用户库，
 * 因此所有业务服务无需改动即可获得租户隔离。
 */

interface TenantContext {
  userId: string
  db: Database.Database
}

const store = new AsyncLocalStorage<TenantContext>()

export function runWithTenant<T>(userId: string, fn: () => T): T {
  return store.run({ userId, db: getTenantDb(userId) }, fn)
}

/**
 * 让租户上下文对当前异步链后续调用持续生效（Fastify onRequest hook 用）。
 * 与 runWithTenant 的区别：enterWith 不需要包裹函数，hook 返回后 handler 仍在同一上下文。
 */
export function enterTenant(userId: string): void {
  store.enterWith({ userId, db: getTenantDb(userId) })
}

export function currentTenant(): TenantContext {
  const ctx = store.getStore()
  if (!ctx) throw new ApiError(500, '租户上下文缺失：请求未经过租户中间件')
  return ctx
}

export function currentUserId(): string {
  return currentTenant().userId
}

/** 在任意上下文（含后台任务）里显式取得某用户库 */
function getTenantDb(userId: string): Database.Database {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(userId)) throw new ApiError(400, '用户 ID 格式不合法')
  const cached = connections.get(userId)
  if (cached && cached.open) return cached
  const tenant = getTenant(userId)
  if (!tenant || tenant.status !== 'active') throw new ApiError(403, '租户不存在或已停用')

  const dir = tenantDir(userId, tenant.db_rel)
  fs.mkdirSync(dir, { recursive: true })
  for (const name of Object.values(config.dirs)) fs.mkdirSync(path.join(dir, name), { recursive: true })

  const dbPath = path.join(dir, 'app.db')
  const db = new Database(dbPath)
  db.pragma('journal_mode = WAL')
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 5000')
  applySchema(db)
  connections.set(userId, db)
  return db
}

/** 从 db_rel（形如 admin/app.db）取目录名；缺失或不合法返回空串 */
function dirNameFromRel(dbRel?: string): string {
  const rel = String(dbRel || '').replace(/\\/g, '/')
  const dirName = rel.includes('/') ? rel.slice(0, rel.indexOf('/')) : ''
  // 必须单段：不含路径分隔符，不是 . / ..，长度受限，挡住 db_rel 被写坏后的越界
  if (!dirName || dirName === '.' || dirName === '..' || /[/\\]/.test(dirName) || dirName.length > 64) return ''
  return dirName
}

/**
 * 租户目录名：按登录账号生成，存在 tenants.db_rel（形如 admin/app.db）。
 * 老库 db_rel 缺失或仍写成 userId 时回退 userId，保证升级后仍能打开原有目录。
 */
export function tenantDirNameOf(userId: string): string {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(userId)) throw new ApiError(400, '用户 ID 格式不合法')
  return dirNameFromRel(getTenant(userId)?.db_rel) || userId
}

/** 租户数据根目录：app.db、uploads、登录态目录都在其下。所有租户文件必须落在这里 */
export function tenantRoot(userId: string = currentUserId()): string {
  return path.join(config.tenantsDir, tenantDirNameOf(userId))
}

function tenantDir(userId: string, dbRel?: string): string {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(userId)) throw new ApiError(400, '用户 ID 格式不合法')
  // dbRel 显式传入（注销场景记录已删）时优先用它，避免回查不到
  const name = dbRel !== undefined ? dirNameFromRel(dbRel) || tenantDirNameOf(userId) : tenantDirNameOf(userId)
  return path.join(config.tenantsDir, name)
}

/** 租户业务库表结构：与拆分前 app.db 完全一致，字段不新增 user_id（库本身就是隔离边界） */
function applySchema(db: Database.Database): void {
  db.exec(`
CREATE TABLE IF NOT EXISTS models (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT '',
  api_url TEXT NOT NULL DEFAULT '',
  api_key_enc TEXT NOT NULL DEFAULT '',
  model_name TEXT NOT NULL DEFAULT '',
  is_default INTEGER NOT NULL DEFAULT 0,
  is_enabled INTEGER NOT NULL DEFAULT 1,
  params TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_models_type ON models(type);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS materials (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  url TEXT NOT NULL DEFAULT '',
  preview TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  data TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_materials_type ON materials(type);

CREATE TABLE IF NOT EXISTS products (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'other',
  status TEXT NOT NULL DEFAULT 'active',
  data TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 商品分析缓存：视频复刻 / 视频创作共用同一份商品资料。
-- 一个商品只分析一次，后续按平台商品 ID 或去重后的商品链接直接复用；
-- task_ids 记录哪些创作任务正在使用这份分析，任务/成片删除时做引用清理。
CREATE TABLE IF NOT EXISTS product_analyses (
  id TEXT PRIMARY KEY,
  cache_key TEXT NOT NULL UNIQUE,
  product_id TEXT NOT NULL DEFAULT '',
  internal_product_id TEXT NOT NULL DEFAULT '',
  url_key TEXT NOT NULL DEFAULT '',
  source_url TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL,
  task_ids TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_product_analyses_product ON product_analyses(product_id);
CREATE INDEX IF NOT EXISTS idx_product_analyses_url ON product_analyses(url_key);
CREATE INDEX IF NOT EXISTS idx_product_analyses_internal ON product_analyses(internal_product_id);

CREATE TABLE IF NOT EXISTS videos (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ready',
  data TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_videos_created ON videos(created_at DESC);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  progress INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL DEFAULT '{}',
  error_message TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status, created_at DESC);

-- 后台轻量任务（一键生图 / 漫剧策划）：独立任务队列之外的一次性异步任务。
-- 持久化到租户库，服务重启后前端轮询仍能拿到明确状态（残留 running 启动时会标记为中断）。
CREATE TABLE IF NOT EXISTS background_jobs (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  result TEXT NOT NULL DEFAULT '{}',
  error TEXT NOT NULL DEFAULT '',
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_background_jobs_lookup ON background_jobs(user_id, kind, started_at DESC);

CREATE TABLE IF NOT EXISTS publish_accounts (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  connected INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS publish_records (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  data TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_publish_created ON publish_records(created_at DESC);

CREATE TABLE IF NOT EXISTS ab_tests (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'running',
  data TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS trend_items (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  data TEXT NOT NULL,
  captured_at TEXT NOT NULL
);

-- 参考拆解库：视频复刻/创作选中的爆款拆解结果落服务端，换设备/清缓存后仍能选。
-- 记录整份 ReferenceAnalysis 放在 data 里，trend_id/source_url 只做检索与去重索引。
CREATE TABLE IF NOT EXISTS reference_analyses (
  id TEXT PRIMARY KEY,
  trend_id TEXT NOT NULL DEFAULT '',
  source_url TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reference_trend ON reference_analyses(trend_id);
CREATE INDEX IF NOT EXISTS idx_reference_created ON reference_analyses(created_at DESC);

CREATE TABLE IF NOT EXISTS feishu_runs (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'queued',
  task_id TEXT,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feishu_runs_status ON feishu_runs(status, created_at DESC);

CREATE TABLE IF NOT EXISTS feishu_logs (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'system',
  message TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feishu_logs_run ON feishu_logs(run_id, at DESC);

CREATE TABLE IF NOT EXISTS analytics_snapshots (
  id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL DEFAULT '',
  views INTEGER NOT NULL DEFAULT 0,
  likes INTEGER NOT NULL DEFAULT 0,
  comments INTEGER NOT NULL DEFAULT 0,
  shares INTEGER NOT NULL DEFAULT 0,
  gmv REAL NOT NULL DEFAULT 0,
  captured_at TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_analytics_captured ON analytics_snapshots(captured_at DESC);
CREATE INDEX IF NOT EXISTS idx_analytics_video_captured ON analytics_snapshots(video_id, captured_at DESC);
CREATE INDEX IF NOT EXISTS idx_analytics_platform_captured ON analytics_snapshots(platform, captured_at DESC);
  `)
  // 迁移：给已存在的 feishu_runs 表补 task_id 列（CREATE TABLE IF NOT EXISTS 不会加列）
  try { db.exec('ALTER TABLE feishu_runs ADD COLUMN task_id TEXT') } catch { /* 列已存在则忽略 */ }
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_feishu_runs_task_id ON feishu_runs(task_id)') } catch { /* 列不存在则忽略 */ }
  migrateTenant(db)
}

const connections = new Map<string, Database.Database>()

function closeTenantDb(userId: string): void {
  const db = connections.get(userId)
  if (db && db.open) db.close()
  connections.delete(userId)
}

/** 注销用：关连接并删除整个用户目录（含 app.db、文件、WAL）。dbRel 需在删库记录前取好 */
export function destroyTenant(userId: string, dbRel?: string): void {
  closeTenantDb(userId)
  const dir = tenantDir(userId, dbRel)
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true })
}

export function closeAllTenantDbs(): void {
  for (const userId of [...connections.keys()]) closeTenantDb(userId)
}

/** 进程启动时恢复所有在册租户的库连接，便于后台任务/恢复逻辑访问 */
export function openAllTenants(userIds: string[]): void {
  for (const userId of userIds) {
    try { getTenantDb(userId) } catch (error) {
      console.error(`[tenant] 打开用户 ${userId} 的库失败`, error)
    }
  }
}
