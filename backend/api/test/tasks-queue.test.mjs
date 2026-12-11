/**
 * 任务队列的行为（针对编译产物 dist/）。
 *
 * 覆盖本次审计修掉的 P1：`pump` 过去用 `.catch(() => {})` 吞掉租户级异常，
 * 任务会永远停在 queued；`tenantLoad` 也在任务体内的 finally 里递减，
 * runWithTenant 提前抛错就永久泄漏配额。
 *
 * 这里只验证「正常路径能走完、失败路径能落 failed、成功后 error 被清空」，
 * 租户停用的异常路径无法在单测里稳定构造（要改 control.db 状态），靠代码审查 + 接口回归。
 *
 * 运行：npm run build && npm test
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aivp-tasks-'))
process.env.DATA_DIR = tmpDir

const { nowIso } = await import('../dist/ids.js')
const { runWithTenant } = await import('../dist/tenant.js')
const { enqueue, getTask } = await import('../dist/modules/jobs/index.js')
const { controlDb } = await import('../dist/control/db.js')

const TENANT = 'usr_tasks_queue'
{
  const now = nowIso()
  controlDb.prepare("INSERT OR IGNORE INTO tenants(user_id, db_rel, status, created_at, updated_at) VALUES(?, ?, 'active', ?, ?)")
    .run(TENANT, path.join(TENANT, 'app.db'), now, now)
}

/** 等任务离开 queued/running（最多 2 秒） */
async function waitSettled(id) {
  for (let i = 0; i < 40; i++) {
    const t = runWithTenant(TENANT, () => getTask(id))
    if (t.status === 'completed' || t.status === 'failed' || t.status === 'canceled') return t
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error('任务在 2 秒内没有结束')
}

test('tasks: 正常任务跑完是 completed，且 error 被清空', async () => {
  const task = runWithTenant(TENANT, () => enqueue({
    id: 'task_ok',
    kind: 'skill',
    data: { hello: 'world' },
    execute: async ({ progress }) => {
      progress(60)
      return { done: true }
    },
    onDone: (result) => ({ result }),
  }))
  assert.equal(task.status, 'queued')

  const settled = await waitSettled('task_ok')
  assert.equal(settled.status, 'completed')
  assert.equal(settled.progress, 100)
  // TaskRecord.error 是可选的：库中 error_message 为空串时 rowToTask 不带该字段
  assert.ok(!settled.error, '成功后不应残留错误文案（应为空或未定义）')
  assert.deepEqual(settled.data.result, { done: true }, 'onDone 的返回值要合并进 data')
})

test('tasks: 抛错的任务落 failed 并带原因', async () => {
  runWithTenant(TENANT, () => enqueue({
    id: 'task_fail',
    kind: 'skill',
    data: {},
    execute: async () => { throw new Error('模型返回 500') },
  }))
  const settled = await waitSettled('task_fail')
  assert.equal(settled.status, 'failed')
  assert.match(String(settled.error), /模型返回 500/)
})

test('tasks: 连续跑多个任务后配额不累积（tenantLoad 正常递减）', async () => {
  for (let i = 0; i < 5; i++) {
    runWithTenant(TENANT, () => enqueue({
      id: `task_multi_${i}`,
      kind: 'skill',
      data: {},
      execute: async () => i,
    }))
  }
  for (let i = 0; i < 5; i++) await waitSettled(`task_multi_${i}`)

  // 若 tenantLoad 泄漏，这里会因为「配额满」抛 429
  assert.doesNotThrow(() => runWithTenant(TENANT, () => enqueue({
    id: 'task_after_multi',
    kind: 'skill',
    data: {},
    execute: async () => 'ok',
  })))
  await waitSettled('task_after_multi')
})
