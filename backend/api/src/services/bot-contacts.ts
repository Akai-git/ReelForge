import { controlDb } from '../control/db.js'
import { runtime } from '../platform-config.js'

export interface BotContact {
  openId: string
  name: string
  chatId: string
  chatType: string
  source: string
  lastSeenAt: string
  /** 捕获该 open_id 的应用；空串表示归属未知（升级前的老数据） */
  appId: string
}

/** open_id 形态校验：飞书的 open_id 一定是 ou_ 开头，脏数据不落库避免选中后发送报 230001 */
export function isOpenId(value: string): boolean {
  return /^ou_[A-Za-z0-9_-]{6,}$/.test(value)
}

/**
 * 当前生效的机器人应用 ID（管理端配置的那个）。
 * open_id 是「应用内」标识：同一个用户换一台机器人后 open_id 会变，
 * 所以所有捕获/查询都必须带上应用维度，否则会把旧机器人的 open_id 冒充成新机器人的。
 */
export function currentAppId(): string {
  return runtime.upstreamFeishuAppId.trim()
}

/**
 * 记录/更新一个成员。同名同 open_id 只保留最新活跃时间，页面按活跃时间倒序展示。
 * @param appId 捕获该 open_id 的应用；不传则用当前生效的应用
 */
export function recordBotContact(input: Partial<BotContact> & { openId: string; appId?: string }): void {
  const openId = String(input.openId || '').trim()
  if (!isOpenId(openId)) return
  const appId = String(input.appId ?? currentAppId()).trim()
  const now = new Date().toISOString()
  try {
    controlDb.prepare(`
      INSERT INTO feishu_bot_contacts (app_id, open_id, name, chat_id, chat_type, source, last_seen_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(app_id, open_id) DO UPDATE SET
        name = CASE WHEN excluded.name <> '' THEN excluded.name ELSE feishu_bot_contacts.name END,
        chat_id = CASE WHEN excluded.chat_id <> '' THEN excluded.chat_id ELSE feishu_bot_contacts.chat_id END,
        chat_type = CASE WHEN excluded.chat_type <> '' THEN excluded.chat_type ELSE feishu_bot_contacts.chat_type END,
        last_seen_at = excluded.last_seen_at
    `).run(
      appId,
      openId,
      String(input.name || ''),
      String(input.chatId || ''),
      String(input.chatType || ''),
      String(input.source || 'message'),
      now,
    )
  } catch (error) {
    // 老控制库可能还没有这张表：落库失败不影响消息处理本身
    console.warn('[bot-contacts] 记录 open_id 失败：', error instanceof Error ? error.message : error)
  }
}

/**
 * 列出已捕获的成员。
 * @param limit 返回条数
 * @param appId 只看该应用捕获的；不传则用当前生效的应用
 * @param includeUnknown 是否带上归属未知的老数据（只展示，不作为候选）
 */
export function listBotContacts(limit = 10, appId = currentAppId(), includeUnknown = false): BotContact[] {
  const sql = includeUnknown
    ? `SELECT open_id, name, chat_id, chat_type, source, last_seen_at, app_id
       FROM feishu_bot_contacts
       WHERE app_id = ? OR app_id = ''
       ORDER BY (app_id = '') ASC, last_seen_at DESC
       LIMIT ?`
    : `SELECT open_id, name, chat_id, chat_type, source, last_seen_at, app_id
       FROM feishu_bot_contacts
       WHERE app_id = ?
       ORDER BY last_seen_at DESC
       LIMIT ?`
  try {
    const rows = controlDb.prepare(sql).all(appId, limit) as Array<Record<string, any>>
    return rows.map((r) => ({
      openId: String(r.open_id || ''),
      name: String(r.name || ''),
      chatId: String(r.chat_id || ''),
      chatType: String(r.chat_type || ''),
      source: String(r.source || ''),
      lastSeenAt: String(r.last_seen_at || ''),
      appId: String(r.app_id || ''),
    }))
  } catch {
    // 表不存在（极旧控制库）时当作没有候选，不要让页面整体 500
    return []
  }
}

/**
 * 最近一次出现的 open_id：接收人留空时用它兜底，比「必须建群」友好得多。
 * 只取当前应用捕获的：旧机器人的 open_id 在新机器人上无效，用了必然推送失败。
 */
export function latestBotOpenId(): string {
  return listBotContacts(1)[0]?.openId || ''
}

/** 清除某个应用捕获的全部成员（换机器人后调用，避免旧 open_id 继续被选中） */
export function clearBotContacts(appId: string): void {
  controlDb.prepare('DELETE FROM feishu_bot_contacts WHERE app_id = ?').run(appId.trim())
}

/**
 * 判断一个接收人 open_id 是否属于某个机器人应用。
 * - 'yes'    确认属于（该应用的长连接捕获过它）
 * - 'no'     确认不属于（它属于别的应用 / 归属未知的旧数据）
 * - 'unknown' 无法判断（从未被任何长连接捕获过，可能是用户手工填的）
 */
export function receiveIdAppOwnership(openId: string, appId: string): 'yes' | 'no' | 'unknown' {
  const id = String(openId || '').trim()
  if (!id) return 'unknown'
  let row: { app_id?: string } | undefined
  try {
    row = controlDb.prepare(
      'SELECT app_id FROM feishu_bot_contacts WHERE open_id = ? ORDER BY last_seen_at DESC LIMIT 1',
    ).get(id) as { app_id?: string } | undefined
  } catch {
    // 表还没迁移出 app_id 列（极旧的控制库）：判不出来就不要乱清用户的接收人
    return 'unknown'
  }
  if (!row) return 'unknown'
  const owner = String(row.app_id || '').trim()
  // 归属为空 = 升级前的旧数据：无法证明它属于当前应用，保守当作「不属于」
  if (!owner) return 'no'
  return owner === appId.trim() ? 'yes' : 'no'
}
