/**
 * 飞书「待处理会话」清理的回归测试。
 * 用户报的 bug：页面上的历史会话只增不减，没有删除入口。
 * 覆盖 seam：deleteManualSession / clearManualSessions 直接操作 settings 里的会话列表。
 *
 * 运行：cd backend/api && npm run build && npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivp-manual-sessions-'))
process.env.DATA_DIR = tmpDir

const { nowIso } = await import('../dist/ids.js')
const { runWithTenant, closeAllTenantDbs } = await import('../dist/tenant.js')
const { controlDb } = await import('../dist/control/db.js')
const { getSetting, setSetting } = await import('../dist/db.js')
const {
  deleteManualSession, clearManualSessions, listManualSessions,
} = await import('../dist/services/automation/feishu-manual-flow.js')

const USER = 'manual_session_user'
controlDb.prepare(
  "INSERT OR IGNORE INTO tenants(user_id, db_rel, status, created_at, updated_at) VALUES(?, ?, 'active', ?, ?)",
).run(USER, path.join(USER, 'app.db'), nowIso(), nowIso())

const session = (id, stage) => ({
  id, appId: 'cli_test', botName: 'test', userId: USER, openId: '', chatId: '', chatType: '',
  input: { kind: 'keyword', keyword: '测试' }, stage, missing: [], filter: {},
  candidates: [], createdAt: nowIso(), updatedAt: nowIso(), expiresAt: nowIso(),
})

function seed() {
  setSetting('feishu_manual_sessions', {
    items: [session('s1', 'timeout'), session('s2', 'await_candidate'), session('s3', 'done')],
  })
}

test('单条删除：只删指定会话，其它保留', () => {
  runWithTenant(USER, () => {
    seed()
    assert.equal(deleteManualSession('s1'), true)
    assert.deepEqual(listManualSessions().map((s) => s.id), ['s2', 's3'])
    assert.equal(deleteManualSession('s1'), false, '重复删除应明确返回 false')
  })
})

test('批量清理：默认只清结束态，进行中的会话不能误伤', () => {
  runWithTenant(USER, () => {
    seed()
    assert.equal(clearManualSessions(true), 2)
    assert.deepEqual(listManualSessions().map((s) => s.id), ['s2'])
    assert.equal(clearManualSessions(false), 1)
    assert.equal(listManualSessions().length, 0)
  })
})

test.after(() => closeAllTenantDbs())
