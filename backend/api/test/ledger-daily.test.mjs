/**
 * 台账文档「每次会话一张」的命名契约。
 *
 * 现行约定：每轮飞书触发都在配置文件夹下新建一张表，表名带当天日期与时分
 * （`YYYY-MM-DD HH:mm <前缀>`）；同一轮内的多个商品写进这一张表，不复用当天
 * 早些时候建过的旧表。命名是这条约定的唯一依据 —— 名字必须带时分，不同时刻
 * 拿到的名字才不同，因此这里把它钉成测试。
 */
import './_isolate-data-dir.mjs'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const { ledgerDocName, ledgerTableNameAt } = await import('../dist/services/schedule-time.js')
const { ensureDailyLedgerTable } = await import('../dist/services/automation/feishu-pipeline.js')

// 上海时间 2026-12-07 09:30 / 17:57 / 23:59 对应 UTC 01:30 / 09:57 / 15:59
const morning = new Date('2026-12-07T01:30:00Z')
const evening = new Date('2026-12-07T09:57:00Z')
const lateNight = new Date('2026-12-07T15:59:00Z')
const nextDay = new Date('2026-12-07T16:05:00Z') // 上海 12-08 00:05

test('默认表名带日期与 HH:mm', () => {
  assert.equal(ledgerDocName(morning), '2026-12-07 09:30 带货台账')
  assert.equal(ledgerTableNameAt(morning), '2026-12-07 09:30 带货台账')
})

test('不同时刻拿到不同名字（每轮新建一张，不复用当天旧表）', () => {
  const a = ledgerDocName(morning)
  const b = ledgerDocName(evening)
  const c = ledgerDocName(lateNight)
  assert.notEqual(a, b, '上午与傍晚必须不同名，否则当天会复用同一张台账')
  assert.notEqual(b, c)
})

test('跨天换名字（新的一天自动新建）', () => {
  assert.equal(ledgerDocName(nextDay), '2026-12-08 00:05 带货台账')
  assert.notEqual(ledgerDocName(nextDay), ledgerDocName(lateNight))
})

test('产品池里配的表名前缀进名字：`日期 时分 + 前缀`', () => {
  assert.equal(ledgerDocName(evening, '带货任务'), '2026-12-07 17:57 带货任务')
  // 空前缀回落默认值，避免建出「2026-12-07 17:57 」这种半截名字
  assert.equal(ledgerDocName(evening, '   '), '2026-12-07 17:57 带货台账')
})

test('ensureDailyLedgerTable 作为每轮建表入口保留（不是直接调 createFeishuTable）', () => {
  assert.equal(typeof ensureDailyLedgerTable, 'function')
})
