/**
 * 飞书「配置弹窗」读凭证的特征测试。
 *
 * 用户报的 bug：弹窗里应用凭证显示「已配置」，但「读取机器人信息」报
 * 「飞书配置不完整，请先填写 App ID 与 App Secret」。
 * 根因：机器人自己的凭证只存在 bot 记录里，getFeishuBotInfo / selfTest 等
 * 辅助接口却只读全局 settings('feishu')，而非生效机器人根本没有同步过去。
 *
 * 覆盖的 seam：feishuConfig(scope) —— 所有辅助接口取凭证的统一入口。
 * 运行：cd backend/api && npm run build && npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivp-cred-scope-'))
process.env.DATA_DIR = tmpDir

const { nowIso } = await import('../dist/ids.js')
const { runWithTenant, closeAllTenantDbs } = await import('../dist/tenant.js')
const { controlDb } = await import('../dist/control/db.js')
const { setSetting } = await import('../dist/db.js')
const { encrypt } = await import('../dist/crypto.js')
const { createBot, updateBot } = await import('../dist/services/feishu-bots.js')
const { feishuConfig } = await import('../dist/services/automation/feishu-pipeline.js')

const USER = 'cred_scope_user'
const BOT_ID = 'cli_1111111111111111'
const BOT_SECRET = 'bot-secret-1234'
const OTHER_ID = 'cli_2222222222222222'
controlDb.prepare(
  "INSERT OR IGNORE INTO tenants(user_id, db_rel, status, created_at, updated_at) VALUES(?, ?, 'active', ?, ?)",
).run(USER, path.join(USER, 'app.db'), nowIso(), nowIso())

runWithTenant(USER, () => {
  // 全局没有凭证：这正是「编辑一个未设为生效的机器人」时的状态
  setSetting('feishu', {})
  const bot = updateBot(createBot({
    name: '未生效的机器人', appId: BOT_ID, appSecret: BOT_SECRET,
  }).id, { setupComplete: true })

  test('按 botId 取这台机器人自己的凭证，不再读全局配置', () => {
    const got = feishuConfig({ botId: bot.id })
    assert.equal(got.appId, BOT_ID)
    assert.equal(got.appSecret, BOT_SECRET, '辅助接口必须用 bot 自己的密钥')
    assert.equal(got.cfg.appId, BOT_ID, '机器人自己的表格配置也要一并带上')
  })

  test('新增弹窗可显式传表单里的临时凭证，不落库也能验凭证', () => {
    const got = feishuConfig({ appId: OTHER_ID, appSecret: 'draft-secret' })
    assert.equal(got.appId, OTHER_ID)
    assert.equal(got.appSecret, 'draft-secret')
  })

  test('显式凭证优先于 botId，避免编辑旧机器人时误用旧凭证', () => {
    const got = feishuConfig({ botId: bot.id, appId: OTHER_ID, appSecret: 'draft-secret' })
    assert.equal(got.appId, OTHER_ID)
  })

  test('不传 scope 时仍走全局配置（定时任务等原有链路不变）', () => {
    setSetting('feishu', { appId: OTHER_ID, appSecretEnc: encrypt('global-secret') })
    const got = feishuConfig()
    assert.equal(got.appId, OTHER_ID)
    assert.equal(got.appSecret, 'global-secret')
  })

  test('botId 指向未保存完成的机器人时直接拒绝，不把草稿凭证拿去用', () => {
    const draft = createBot({ name: '草稿机器人', appId: BOT_ID, appSecret: BOT_SECRET })
    assert.throws(() => feishuConfig({ botId: draft.id }), /配置还没保存完成/)
  })
})

test.after(() => closeAllTenantDbs())
