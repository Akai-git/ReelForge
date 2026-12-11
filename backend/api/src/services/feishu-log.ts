import { db } from '../db.js'
import { newId, nowIso } from '../ids.js'

/** 飞书运行日志（append-only，无 data 列，不适用 entities 通用 CRUD） */

/** 写入一条飞书日志；runId 为空时记到全局日志 */
export function logFeishuEvent(runId: string, kind: string, message: string): void {
  db.prepare('INSERT INTO feishu_logs(id, run_id, kind, message, at) VALUES(?,?,?,?,?)')
    .run(newId('log'), String(runId || ''), String(kind || 'system'), String(message), nowIso())
}

/** 读取日志：按 runId 过滤时取该 run 的最新 200 条，否则取全局最新 200 条 */
export function listFeishuLogs(runId?: string, limit = 200): any[] {
  return runId
    ? db.prepare('SELECT id, run_id AS runId, kind, message, at FROM feishu_logs WHERE run_id = ? ORDER BY at DESC LIMIT ?')
        .all(runId, limit)
    : db.prepare('SELECT id, run_id AS runId, kind, message, at FROM feishu_logs ORDER BY at DESC LIMIT ?')
        .all(limit)
}

/**
 * 删掉某条 run 的全部日志。
 * 审批中心支持删除记录后必须一起清：否则「历史记录」里会留一堆找不到归属的孤儿日志。
 */
export function deleteFeishuLogs(runId: string): void {
  if (!runId) return
  db.prepare('DELETE FROM feishu_logs WHERE run_id = ?').run(String(runId))
}
