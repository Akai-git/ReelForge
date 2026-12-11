/**
 * 机器人「配置完成」门禁的特征测试。
 *
 * 覆盖的 seam（都是后端真实调用路径）：
 * - createBot 只产生草稿：setupComplete=false
 * - updateBot(setupComplete:true) 之后才算配置完成，并落下时间戳
 * - copyBot 复制出来仍是草稿，需要重新走一遍配置完成
 * - 存量机器人没有 setupComplete 字段时按「已完成」处理，升级不会集体停摆
 *
 * 流程开始只走手动触发（飞书消息 / 页面手动运行），不再有定时调度判断。
 *
 * 运行：cd backend/api && npm run build && npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivp-bot-setup-'))
process.env.DATA_DIR = tmpDir

const { nowIso } = await import('../dist/ids.js')
const { runWithTenant, closeAllTenantDbs } = await import('../dist/tenant.js')
const { controlDb } = await import('../dist/control/db.js')
const { getSetting, setSetting } = await import('../dist/db.js')
const {
  createBot, updateBot, getBot, botPublic, copyBot, listBots,
} = await import('../dist/services/feishu-bots.js')

const USER = 'bot_setup_user'
const APP_ID = 'cli_1234567890123456'
controlDb.prepare(
  "INSERT OR IGNORE INTO tenants(user_id, db_rel, status, created_at, updated_at) VALUES(?, ?, 'active', ?, ?)",
).run(USER, path.join(USER, 'app.db'), nowIso(), nowIso())

const cfg = { appId: APP_ID, appSecretEnc: 'encrypted' }

test('草稿机器人不占用执行：新建默认是草稿，不能一落库就当配置完成', () => {
  runWithTenant(USER, () => {
    setSetting('feishu', cfg)
    const draft = createBot({
      name: '未保存的新机器人', appId: APP_ID, appSecret: 'secret', enabled: true,
    })
    assert.equal(draft.setupComplete, false, '新建机器人默认应是草稿')
    assert.ok(!botPublic(draft).setupComplete, '草稿下发后仍应是未配置完成')
  })
})

test('点保存后才生效：配置完成时落下时间戳', () => {
  runWithTenant(USER, () => {
    setSetting('feishu', cfg)
    const draft = createBot({
      name: '保存后的机器人', appId: APP_ID, appSecret: 'secret', enabled: true,
    })
    const saved = updateBot(draft.id, { setupComplete: true })
    assert.equal(saved.setupComplete, true)
    assert.ok(saved.setupCompletedAt, '配置完成时要落下时间戳')
  })
})

test('复制出来的机器人是草稿：不会继承「配置完成」状态', () => {
  runWithTenant(USER, () => {
    const bot = getBot(updateBot(createBot({ name: '模板机器人', appId: APP_ID, appSecret: 'secret' }).id, { setupComplete: true }).id)
    assert.equal(bot.setupComplete, true)
    const copy = copyBot(bot.id)
    assert.equal(copy.setupComplete, false, '副本必须重新走一遍配置完成，否则两个机器人同时跑')
    assert.equal(copy.enabled, false)
  })
})

test('存量机器人没有 setupComplete 字段时按「已完成」处理，升级不会集体停摆', () => {
  runWithTenant(USER, () => {
    setSetting('feishu_bots', {
      items: [{
        id: 'bot_legacy', name: '存量机器人', appId: APP_ID, appSecretEnc: 'encrypted',
        enabled: true, updatedAt: '2026-12-01T09:00:00.000Z',
      }],
    })
    const legacy = listBots()[0]
    assert.equal(legacy.setupComplete, true)
  })
})

test.after(() => closeAllTenantDbs())
