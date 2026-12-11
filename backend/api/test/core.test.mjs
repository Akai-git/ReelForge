/**
 * 核心纯逻辑路径的特征测试（针对编译产物 dist/）。
 * 目的：代码瘦身前的安全网——把当前行为钉死，瘦身改动后跑 npm test 验证零行为漂移。
 *
 * 覆盖（seam = 模块公开接口）：
 * - engagement: 爆款筛选参数归一化（旧趋势过滤模块已下线，改测现行实现）
 * - ids: newId 前缀格式 / nowIso ISO 格式
 * - migrate: 租户库迁移 v1 物理删除镜像表
 * - entities: 表注册表驱动的 CRUD + assertTable 拒绝未知表
 * - tasks: taskToBusiness 状态词表映射 + data 摊平
 *
 * 运行：npm run build && npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

// DATA_DIR 必须在 import config 之前设置：config 在模块加载时读取环境变量
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivp-test-'))
process.env.DATA_DIR = tmpDir

const { normalizeTrendFilter } = await import('../dist/services/automation/engagement.js')
const { newId, nowIso } = await import('../dist/ids.js')
const { migrateTenant } = await import('../dist/migrate.js')
const { runWithTenant, closeAllTenantDbs } = await import('../dist/tenant.js')
const { insertEntity, getEntity, listEntities, updateEntity, deleteEntity } = await import('../dist/modules/data/index.js')
const { taskToBusiness } = await import('../dist/modules/jobs/index.js')
const { LOGIN_REQUIRED_CODE, LOGIN_REQUIRED_MESSAGE } = await import('../dist/modules/analysis/index.js')
const { extractJsonObject } = await import('../dist/modules/analysis/index.js')
const { controlDb } = await import('../dist/control/db.js')
const { isAllowedStorageDir } = await import('../dist/storage-paths.js')

/** 注册租户：runWithTenant 要求 user_id 已登记在 control.db 的 tenants 表（db_rel 与 users.ts 注册时同格式） */
function registerTenant(userId) {
  const now = nowIso()
  controlDb.prepare('INSERT OR IGNORE INTO tenants(user_id, db_rel, status, created_at, updated_at) VALUES(?, ?, \'active\', ?, ?)')
    .run(userId, path.join(userId, 'app.db'), now, now)
}

test('engagement: 爆款筛选参数归一化到白名单', () => {
  assert.equal(normalizeTrendFilter('sort', 'latest'), 'latest')
  assert.equal(normalizeTrendFilter('time', 'day'), 'day')
  assert.equal(normalizeTrendFilter('type', 'video'), 'video')
})

test('engagement: 旧值 / 脏值回落默认值（最热 · 一周内 · 视频）', () => {
  assert.equal(normalizeTrendFilter('sort', 'weird'), 'popular')
  assert.equal(normalizeTrendFilter('time', undefined), 'week')
  assert.equal(normalizeTrendFilter('type', ''), 'video')
})

test('ids: newId 带前缀且全局唯一', () => {
  const a = newId('task')
  const b = newId('task')
  assert.match(a, /^task_/)
  assert.match(b, /^task_/)
  assert.notEqual(a, b)
  assert.equal(newId().length > 0, true)
})

test('ids: nowIso 返回 ISO 8601 字符串', () => {
  const t = nowIso()
  assert.match(t, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
  assert.ok(Number.isNaN(Date.parse(t)) === false)
})

test('migrate: v1 物理删除存量镜像表并记录版本', async () => {
  const Database = (await import('better-sqlite3')).default
  const dbPath = path.join(tmpDir, 'tenants', 'mig_user', 'app.db')
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new Database(dbPath)
  db.exec(`
    CREATE TABLE clone_tasks (id TEXT PRIMARY KEY);
    CREATE TABLE create_tasks (id TEXT PRIMARY KEY);
    CREATE TABLE comic_tasks (id TEXT PRIMARY KEY);
    CREATE TABLE tasks (id TEXT PRIMARY KEY);
  `)
  db.prepare('INSERT INTO clone_tasks VALUES(?)').run('c1')
  migrateTenant(db)
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='clone_tasks'").get(), undefined)
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='create_tasks'").get(), undefined)
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='comic_tasks'").get(), undefined)
  assert.ok(db.prepare('SELECT * FROM tasks').get() === undefined)
  assert.equal(db.pragma('user_version', { simple: true }), 1)
  db.close()
})

test('entities: insert/get/list/update/delete 全链路', async () => {
  const userId = 'ent_user'
  registerTenant(userId)
  fs.rmSync(path.join(tmpDir, 'tenants', userId), { recursive: true, force: true })
  runWithTenant(userId, () => {
    const created = insertEntity('videos', { title: '测试视频', url: 'http://x/y.mp4', type: 'create' })
    assert.equal(created.title, '测试视频')
    assert.equal(created.id.length > 0, true)

    const got = getEntity('videos', created.id)
    assert.equal(got.title, '测试视频')

    const listed = listEntities('videos')
    assert.equal(listed.list.length, 1)

    updateEntity('videos', created.id, { title: '改后' })
    assert.equal(getEntity('videos', created.id).title, '改后')

    deleteEntity('videos', created.id)
    assert.throws(() => getEntity('videos', created.id))
  })
})

test('entities: assertTable 拒绝未知表', async () => {
  const userId = 'ent_user2'
  registerTenant(userId)
  fs.rmSync(path.join(tmpDir, 'tenants', userId), { recursive: true, force: true })
  runWithTenant(userId, () => {
    assert.throws(() => insertEntity('no_such_table', {}), (err) => err.code === 400)
  })
})

test('tasks: taskToBusiness 状态映射 + data 摊平', () => {
  const business = taskToBusiness({
    id: 't1', kind: 'clone', status: 'running', progress: 50,
    data: { title: '复刻任务', video: { url: 'http://x/v.mp4' } },
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:01:00Z',
  })
  assert.equal(business.status, 'generating')
  assert.equal(business.title, '复刻任务')
  assert.deepEqual(business.generatedVideo, { url: 'http://x/v.mp4' })
  assert.equal('video' in business, false)

  const failed = taskToBusiness({
    id: 't2', kind: 'create', status: 'canceled', progress: 0,
    data: { title: '创作任务' }, error: '任务已取消',
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
  })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.errorMessage, '任务已取消')
})

test('tasks: 分析阶段 phase 摊平成业务状态，刷新后仍是分析中/脚本中', () => {
  const base = {
    id: 't3', kind: 'create', status: 'running', progress: 20,
    createdAt: '2026-12-07T00:00:00Z', updatedAt: '2026-12-07T00:00:00Z',
  }
  const analyzing = taskToBusiness({ ...base, data: { phase: 'analyzing', duration: 30, ratio: '9:16' } })
  assert.equal(analyzing.status, 'analyzing')
  assert.equal(analyzing.duration, 30)
  assert.equal(analyzing.ratio, '9:16')

  const scripting = taskToBusiness({ ...base, data: { phase: 'scripting' } })
  assert.equal(scripting.status, 'scripting')

  // 资料已识别但用户还没确认：不能一直显示「分析中」，也不能当成已生成脚本
  const awaiting = taskToBusiness({ ...base, data: { phase: 'awaiting' } })
  assert.equal(awaiting.status, 'awaiting')

  // 出片后 phase 被清掉，不能再把生成中任务显示成分析中
  const generating = taskToBusiness({ ...base, data: { phase: '' } })
  assert.equal(generating.status, 'generating')
})

test('商品链接取数失败必须用登录/导入出路，不再退回 LLM 推演假数据', () => {
  assert.equal(LOGIN_REQUIRED_CODE, 428)
  assert.match(LOGIN_REQUIRED_MESSAGE, /设置 → 1688 选品登录/)
  assert.match(LOGIN_REQUIRED_MESSAGE, /商品库导入/)
  assert.doesNotMatch(LOGIN_REQUIRED_MESSAGE, /推测|推演/)
})

test('product-profile: 容忍代码块与前后解释，抠出商品资料 JSON', () => {
  const wrapped = '```json\n{"name":"测试商品","sellingPoints":["a"]}\n```'
  assert.equal(extractJsonObject(wrapped)?.name, '测试商品')
  const noisy = '这是结果：\n{"name":"带解释","audienceAge":"25-40 岁"}\n以上。'
  assert.equal(extractJsonObject(noisy)?.audienceAge, '25-40 岁')
  assert.equal(extractJsonObject('完全不是 JSON'), null)
})

test.after(() => {
  closeAllTenantDbs()
  fs.rmSync(tmpDir, { recursive: true, force: true })
})

test('storage: 自定义存储目录不能跨租户，也不能指向 data/tenants 根', () => {
  const a = 'usr_storage_a'
  const b = 'usr_storage_b'
  registerTenant(a)
  registerTenant(b)
  runWithTenant(a, () => {
    assert.equal(isAllowedStorageDir(path.join(tmpDir, 'tenants', a, 'uploads')), true)
    assert.equal(isAllowedStorageDir(path.join(tmpDir, 'tenants', b, 'uploads')), false)
    assert.equal(isAllowedStorageDir(tmpDir), false)
    assert.equal(isAllowedStorageDir(path.join(tmpDir, 'tenants')), false)
  })
})
