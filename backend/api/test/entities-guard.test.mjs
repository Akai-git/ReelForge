/**
 * entities 的防御性行为（针对编译产物 dist/）。
 *
 * 覆盖本次审计修掉的两个真实问题：
 * 1) listEntities 的 where 是原样拼进 SQL 的，必须只接受「列名 比较符 ?」形状；
 * 2) 布尔列写入时要接受字符串 'false'，读回时不能被 data 里的原始值盖掉
 *    （否则前端 `if (account.connected)` 把 'false' 判成真）。
 *
 * 运行：npm run build && npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

// DATA_DIR 必须在 import config 之前设置：config 在模块加载时读取环境变量
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivp-entities-'))
process.env.DATA_DIR = tmpDir

const { nowIso } = await import('../dist/ids.js')
const { runWithTenant } = await import('../dist/tenant.js')
const { insertEntity, listEntities, getEntity, deleteEntity } = await import('../dist/modules/data/index.js')
const { controlDb } = await import('../dist/control/db.js')

const TENANT = 'usr_entities_guard'

function registerTenant(userId) {
  const now = nowIso()
  controlDb.prepare("INSERT OR IGNORE INTO tenants(user_id, db_rel, status, created_at, updated_at) VALUES(?, ?, 'active', ?, ?)")
    .run(userId, path.join(userId, 'app.db'), now, now)
}
registerTenant(TENANT)

test('listEntities: 拒绝把值拼进 where 的写法（SQL 注入面）', () => {
  runWithTenant(TENANT, () => {
    const bad = [
      "platform = 'douyin'",            // 字面量值
      'platform = ? OR 1=1',            // 多个条件没走 AND 占位符
      '1=1',                            // 没有列名
      'platform = ?; DROP TABLE x',     // 语句拼接
      'platform LIKE ? AND x',          // 后半段不完整
    ]
    for (const where of bad) {
      assert.throws(
        () => listEntities('publish_accounts', { where, params: ['x'] }),
        /查询条件不合法/,
        `where 应被拒绝：${where}`,
      )
    }
  })
})

test('listEntities: 接受占位符形式的 where', () => {
  runWithTenant(TENANT, () => {
    assert.doesNotThrow(() => listEntities('publish_accounts', { where: 'platform = ?', params: ['douyin'] }))
    assert.doesNotThrow(() => listEntities('publish_accounts', { where: 'platform = ? AND connected = ?', params: ['douyin', 1] }))
  })
})

test('listEntities: excludeTags 把角色参考目录导入从「我的上传」里排除', () => {
  runWithTenant(TENANT, () => {
    insertEntity('materials', {
      id: 'mat_user_avatar',
      type: 'avatar',
      name: '用户上传人物',
      url: '/uploads/user-avatar.png',
      preview: '/uploads/user-avatar.png',
      tags: ['我的上传'],
    })
    insertEntity('materials', {
      id: 'mat_library_avatar',
      type: 'avatar',
      name: '角色参考目录人物',
      url: '/pose-costume/media/portrait/1.png',
      preview: '/pose-costume/media/portrait/1.png',
      tags: ['角色参考', 'ref:A001'],
    })
    insertEntity('materials', {
      id: 'mat_generated_avatar',
      type: 'avatar',
      name: '一键生图成品',
      url: '/uploads/generated.png',
      preview: '/uploads/generated.png',
      tags: ['一键生图', '姿势参考'],
    })

    const result = listEntities('materials', {
      where: 'type = ?',
      params: ['avatar'],
      excludeTags: ['角色参考', '一键生图'],
    })
    assert.deepEqual(result.list.map((row) => row.id), ['mat_user_avatar'])
    assert.equal(result.total, 1)

    const generated = listEntities('materials', {
      where: 'type = ?',
      params: ['avatar'],
      includeTags: ['一键生图'],
    })
    assert.deepEqual(generated.list.map((row) => row.id), ['mat_generated_avatar'])
    assert.equal(generated.total, 1)

    deleteEntity('materials', 'mat_user_avatar')
    deleteEntity('materials', 'mat_library_avatar')
    deleteEntity('materials', 'mat_generated_avatar')
  })
})

test('布尔列：字符串 "false" 写入为 0，读回仍是 0 而不是原始字符串', () => {
  runWithTenant(TENANT, () => {
    const created = insertEntity('publish_accounts', {
      id: 'acc_guard_1',
      platform: 'douyin',
      name: '守卫测试',
      connected: 'false',
    })
    // 写入返回体就应该已是规范化后的值
    assert.equal(created.connected, 0, 'insertEntity 应回读规范化后的列')

    const loaded = getEntity('publish_accounts', 'acc_guard_1')
    assert.equal(loaded.connected, 0, 'getEntity 不能被 data 里的字符串覆盖物理列')

    const flipped = insertEntity('publish_accounts', {
      id: 'acc_guard_2',
      platform: 'kuaishou',
      name: '守卫测试2',
      connected: true,
    })
    assert.equal(flipped.connected, 1)
    deleteEntity('publish_accounts', 'acc_guard_1')
    deleteEntity('publish_accounts', 'acc_guard_2')
  })
})
