import { ApiError } from '../../response.js'
import { fetchFeishuJson } from './engagement.js'
import { CARD_PLATFORM_CHOICES, feishuConfig, feishuToken } from './feishu-pipeline.js'
import { BOT_CATEGORIES } from '../feishu-bots.js'

const FEISHU_BASE = 'https://open.feishu.cn/open-apis'

export interface BitableFieldInfo {
  name: string
  type: number
  /** 列 id：改造表（删列/改名）要用；老调用方不关心，可缺省 */
  fieldId?: string
  /** 列配置（单选/多选的选项、日期格式等）：重建列时原样带过去，选项不会丢 */
  property?: any
}

export interface BitableFieldMapping {
  linkField: string
  generatedField: string
  videoLinkField: string
  cat1Field: string
  cat2Field: string
  noteField: string
  /** 生成日期列（日期类型），任务提交生成时写入 */
  generatedAtField: string
  /** 发布平台列（多选），发布成功后写入实际平台 */
  platformField: string
}

export interface ResolvedBitable {
  appToken: string
  tableId: string
  /** 规范化后的表格链接（带 table 参数，直接可点） */
  url: string
  /** 命中的数据表名，页面上只读展示 */
  tableName: string
  /** 表里全部字段，前端折叠展示，方便用户确认没认错 */
  fields: BitableFieldInfo[]
  mapping: BitableFieldMapping
  /** 没认出来的列 + 人话说明 */
  warnings: string[]
}

/** 从链接里抠 appToken / tableId；知识库链接额外返回 wikiToken */
export function parseBitableUrl(input: string): { appToken: string; tableId: string; wikiToken: string } {
  const raw = String(input || '').trim()
  if (!raw) throw new ApiError(400, '请粘贴飞书多维表格的链接')
  // 允许直接粘 appToken（20 位左右的 base62），方便脚本调用
  if (!/[/?]/.test(raw)) return { appToken: raw, tableId: '', wikiToken: '' }

  let url: URL
  try {
    url = new URL(raw.startsWith('http') ? raw : `https://${raw}`)
  } catch {
    throw new ApiError(400, '链接格式不对：应形如 https://xxx.feishu.cn/base/xxxx?table=tblxxxx')
  }
  const parts = url.pathname.split('/').filter(Boolean)
  const head = parts[0] || ''
  const token = parts[1] || ''
  const tableId = url.searchParams.get('table') || url.searchParams.get('tableId') || ''
  if (head === 'base' && token) return { appToken: token, tableId, wikiToken: '' }
  if (head === 'wiki' && token) return { appToken: '', tableId, wikiToken: token }
  if (head === 'bitable' && token) return { appToken: token, tableId, wikiToken: '' }
  throw new ApiError(400, '这不是多维表格链接：请复制表格页地址，形如 https://xxx.feishu.cn/base/xxxx?table=tblxxxx')
}

async function listTables(token: string, appToken: string): Promise<Array<{ tableId: string; name: string }>> {
  const base = `${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables`
  const out: Array<{ tableId: string; name: string }> = []
  let pageToken = ''
  for (;;) {
    const query = new URLSearchParams({ page_size: '100' })
    if (pageToken) query.set('page_token', pageToken)
    const payload = await fetchFeishuJson(`${base}?${query}`, { method: 'GET', headers: { Authorization: `Bearer ${token}` } })
    for (const item of (Array.isArray(payload?.data?.items) ? payload.data.items : [])) {
      out.push({ tableId: String(item?.table_id || ''), name: String(item?.name || '') })
    }
    pageToken = String(payload?.data?.page_token || '')
    if (!payload?.data?.has_more || !pageToken) break
  }
  return out.filter((t) => t.tableId)
}

async function listFields(token: string, appToken: string, tableId: string): Promise<BitableFieldInfo[]> {
  const base = `${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/fields`
  const out: BitableFieldInfo[] = []
  let pageToken = ''
  for (;;) {
    const query = new URLSearchParams({ page_size: '200' })
    if (pageToken) query.set('page_token', pageToken)
    const payload = await fetchFeishuJson(`${base}?${query}`, { method: 'GET', headers: { Authorization: `Bearer ${token}` } })
    for (const item of (Array.isArray(payload?.data?.items) ? payload.data.items : [])) {
      out.push({
        name: String(item?.field_name || ''),
        type: Number(item?.type || 0),
        fieldId: String(item?.field_id || ''),
        property: item?.property,
      })
    }
    pageToken = String(payload?.data?.page_token || '')
    if (!payload?.data?.has_more || !pageToken) break
  }
  return out.filter((f) => f.name)
}

/** 飞书字段类型：15=超链接，1=多行文本，3=单选，7=复选框 */
const T_LINK = 15

/**
 * 按列名 + 列类型认列。
 * 先按语义关键词排优先级，再退回类型，尽量不让人改：
 * - 商品链接：优先超链接列且名字带 商品/产品；否则任意含「链接」的列
 * - 视频链接：含「视频」且含「链接/地址/url」
 * - 是否生成视频：含「生成」（排除视频链接列）
 * - 一级/二级分类：含「一级」/「二级」
 */
export function detectMapping(fields: BitableFieldInfo[]): { mapping: BitableFieldMapping; warnings: string[] } {
  const names = fields.map((f) => f.name)
  const used = new Set<string>()
  const pick = (candidates: Array<(f: BitableFieldInfo) => boolean>): string => {
    for (const test of candidates) {
      const hit = fields.find((f) => !used.has(f.name) && test(f))
      if (hit) { used.add(hit.name); return hit.name }
    }
    return ''
  }
  const has = (f: BitableFieldInfo, ...keys: string[]) => keys.every((k) => f.name.toLowerCase().includes(k.toLowerCase()))
  const hasAny = (f: BitableFieldInfo, ...keys: string[]) => keys.some((k) => f.name.toLowerCase().includes(k.toLowerCase()))

  const linkField = pick([
    (f) => f.type === T_LINK && hasAny(f, '商品', '产品', '货品') && hasAny(f, '链接', '网址', 'url'),
    (f) => f.type === T_LINK && hasAny(f, '商品', '产品', 'url', '链接'),
    (f) => hasAny(f, '商品链接', '产品链接', '商品地址', '商品 url', '商品url'),
    (f) => hasAny(f, '链接') && !hasAny(f, '视频'),
    (f) => f.type === T_LINK,
  ])
  const videoLinkField = pick([
    (f) => has(f, '视频') && hasAny(f, '链接', '地址', 'url'),
    (f) => has(f, '成片') && hasAny(f, '链接', '地址'),
  ])
  // 先认「生成日期」：「是否生成视频」的候选里有裸「生成」，
  // 不先占用的话「生成日期」会被抢去当状态列，日期就永远写不进去
  const generatedAtField = pick([
    (f) => has(f, '生成') && hasAny(f, '日期', '时间'),
    (f) => hasAny(f, '生成日期', '生成时间', '创建日期'),
  ])
  const platformField = pick([
    (f) => has(f, '发布') && hasAny(f, '平台', '渠道'),
    (f) => hasAny(f, '分发平台', '投放平台', '发布渠道'),
  ])
  const generatedField = pick([
    (f) => has(f, '生成') && hasAny(f, '视频', '状态') && !has(f, '视频链接') && !hasAny(f, '日期', '时间'),
    (f) => hasAny(f, '是否生成', '已生成') && !hasAny(f, '日期', '时间'),
    (f) => has(f, '生成') && !hasAny(f, '日期', '时间', '平台'),
  ])
  const cat1Field = pick([(f) => hasAny(f, '一级分类', '一级品类', '一级')])
  const cat2Field = pick([(f) => hasAny(f, '二级分类', '二级品类', '二级')])
  const noteField = pick([(f) => hasAny(f, '备注', '说明', 'note')])

  const warnings: string[] = []
  if (!linkField) warnings.push(`没认出「商品链接」列：表里现有 ${names.join(' / ')}，请把列名改成含「商品链接」或做成超链接列`)
  if (!generatedField) warnings.push('没认出「是否生成视频」列：建议新增一列单选，选项为「是 / 否」')
  if (!videoLinkField) warnings.push('没认出「视频链接」列：生成结果会写不回去（不影响生成，只影响回写）')
  if (!cat1Field) warnings.push('没认出「一级分类」列：会跳过一级分类的写入')
  if (!cat2Field) warnings.push('没认出「二级分类」列：会跳过二级分类的写入')
  if (!generatedAtField) warnings.push('没认出「生成日期」列：生成日期不会回写（不影响生成）')
  if (!platformField) warnings.push('没认出「发布平台」列：发布结果不会回写（不影响发布）')

  return { mapping: { linkField, generatedField, videoLinkField, cat1Field, cat2Field, noteField, generatedAtField, platformField }, warnings }
}

/** 取一份能用的应用凭证：显式传入 > 指定机器人 > 当前生效配置 */
async function resolveCreds(opts: { appId?: string; appSecret?: string; botId?: string }): Promise<{ appId: string; appSecret: string }> {
  let appId = String(opts.appId || '').trim()
  let appSecret = String(opts.appSecret || '').trim()
  // 编辑态下表单里的 secret 是掩码（••••），拿去请求飞书只会 401，直接退回当前生效配置的凭证
  if (/[•*]{2,}/.test(appSecret)) appSecret = ''
  // 按机器人 id 取它自己的凭证：非生效机器人也能解析自己的产品池表
  if ((!appId || !appSecret) && opts.botId) {
    try {
      const { getBot } = await import('../feishu-bots.js')
      const { decrypt } = await import('../../crypto.js')
      const bot = getBot(String(opts.botId))
      appId = appId || bot.appId
      appSecret = appSecret || (bot.appSecretEnc ? decrypt(bot.appSecretEnc) : '')
    } catch { /* 取不到就用全局配置兜底 */ }
  }
  if (!appId || !appSecret) {
    const cfg = feishuConfig()
    appId = appId || cfg.appId
    appSecret = appSecret || cfg.appSecret
  }
  if (!appId || !appSecret) throw new ApiError(400, '还没有飞书应用凭证：先在上面填 App ID / App Secret（或先保存一次机器人）再解析表格')
  return { appId, appSecret }
}

/** 链接 → appToken（知识库链接先换成实际对象 token）+ 链接里带的 tableId */
async function appTokenFromUrl(token: string, input: string): Promise<{ appToken: string; tableId: string }> {
  const parsed = parseBitableUrl(input)
  let appToken = parsed.appToken
  // 知识库链接：wikiToken → 实际对象 token（只支持多维表格类型的节点）
  if (!appToken && parsed.wikiToken) {
    const node = await fetchFeishuJson(
      `${FEISHU_BASE}/wiki/v2/spaces/get_node?token=${encodeURIComponent(parsed.wikiToken)}&obj_type=wiki`,
      { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
    )
    const obj = node?.data?.node
    if (String(obj?.obj_type || '') !== 'bitable') {
      throw new ApiError(400, '这个知识库链接指向的不是多维表格，请打开表格本身再复制链接')
    }
    appToken = String(obj?.obj_token || '')
  }
  if (!appToken) throw new ApiError(400, '没从链接里解析出表格 ID，请重试复制表格地址')
  return { appToken, tableId: parsed.tableId }
}

/**
 * 解析链接 + 读表结构 + 认列，一次做完。
 * appId/appSecret 不传就用当前生效机器人的凭证（新建机器人时表单里的凭证还没落库，可以显式传进来）。
 */
export async function resolveBitable(opts: { url: string; appId?: string; appSecret?: string; botId?: string }): Promise<ResolvedBitable> {
  const { appId, appSecret } = await resolveCreds(opts)
  const token = await feishuToken(appId, appSecret)
  const resolved = await appTokenFromUrl(token, opts.url)
  const appToken = resolved.appToken
  let tableId = resolved.tableId

  const tables = await listTables(token, appToken)
  if (!tables.length) throw new ApiError(400, '这张多维表格里没有数据表，请先建一张')
  let table = tables.find((t) => t.tableId === tableId)
  if (!table) {
    if (tableId) throw new ApiError(400, `链接里的数据表不在这个表格里：现有 ${tables.map((t) => t.name).join(' / ')}`)
    table = tables[0]
  }
  tableId = table.tableId

  const fields = await listFields(token, appToken, tableId)
  const { mapping, warnings } = detectMapping(fields)
  return {
    appToken,
    tableId,
    url: `https://feishu.cn/base/${appToken}?table=${tableId}`,
    tableName: table.name,
    fields,
    mapping,
    warnings,
  }
}

/* ==========================================================================
 * 按产品池模板改造用户已有的表格（不新建表格）
 * ========================================================================== */

/**
 * 模板里的 8 列，**这个顺序就是飞书里的列顺序**：人工填写的在左、系统回填的在右。
 * - 商品链接用「多行文本」：飞书新建数据表自带的主字段（叫「文本」）只能是文本类型，
 *   用文本才能把它改名顶上，省掉一列永远空着的「文本」；读链接靠正则，文本列同样能读
 * - 视频链接必须用「多行文本」：回写的是裸 URL，超链接列不接收纯文本会写不进去
 * - 是否生成视频 / 一级分类用「单选」：飞书里点一下就能改，也不怕手打出错别字
 * - 生成日期用「日期」：提交生成时写毫秒时间戳，飞书自己按日期展示
 * - 发布平台用「多选」：一次可能发多个平台，选项按发布平台清单预置，写入时按中文名匹配
 */
export const POOL_TEMPLATE_FIELDS: Array<{ field_name: string; type: number; property?: any }> = [
  { field_name: '商品链接', type: 1 },
  {
    field_name: '产品一级分类',
    type: 3,
    property: { options: BOT_CATEGORIES.map((c) => ({ name: c.label })) },
  },
  { field_name: '产品二级分类', type: 1 },
  { field_name: '是否生成视频', type: 3, property: { options: [{ name: '否' }, { name: '是' }] } },
  { field_name: '视频链接', type: 1 },
  { field_name: '生成日期', type: 5 },
  {
    field_name: '发布平台',
    type: 4,
    property: { options: CARD_PLATFORM_CHOICES.map((c) => ({ name: c.label })) },
  },
  { field_name: '备注', type: 1 },
]

/** 产品池 8 个语义列 ↔ 模板列定义的下标一一对应（改顺序时两处一起改） */
const POOL_SLOT_KEYS: Array<keyof BitableFieldMapping> = [
  'linkField', 'cat1Field', 'cat2Field',
  'generatedField', 'videoLinkField', 'generatedAtField', 'platformField', 'noteField',
]

const FIELD_TYPE_NAMES: Record<number, string> = {
  1: '多行文本', 2: '数字', 3: '单选', 4: '多选', 5: '日期', 7: '复选框',
  11: '人员', 13: '电话', 15: '超链接', 17: '附件', 18: '单向关联',
  20: '公式', 21: '双向关联', 22: '地理位置', 1001: '创建时间', 1002: '最后更新时间',
}
function fieldTypeName(type: number): string {
  return FIELD_TYPE_NAMES[type] || `类型 ${type}`
}

function fieldsUrl(appToken: string, tableId: string, fieldId = ''): string {
  const base = `${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/fields`
  return fieldId ? `${base}/${encodeURIComponent(fieldId)}` : base
}

/** 表里有多少行。读不到就当作「有数据」，宁可只补列，也不要在不确定的情况下删列 */
async function countRecords(token: string, appToken: string, tableId: string): Promise<number> {
  try {
    const payload = await fetchFeishuJson(
      `${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records?page_size=1`,
      { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
    )
    const total = Number(payload?.data?.total)
    if (Number.isFinite(total) && total >= 0) return total
    return Array.isArray(payload?.data?.items) ? payload.data.items.length : 0
  } catch {
    return 1
  }
}

async function createField(
  token: string,
  appToken: string,
  tableId: string,
  def: { field_name: string; type: number; property?: any },
): Promise<{ fieldId: string; name: string }> {
  const payload = await fetchFeishuJson(fieldsUrl(appToken, tableId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ field_name: def.field_name, type: def.type, ...(def.property ? { property: def.property } : {}) }),
  })
  return {
    fieldId: String(payload?.data?.field?.field_id || ''),
    name: String(payload?.data?.field?.field_name || def.field_name),
  }
}

async function deleteField(token: string, appToken: string, tableId: string, fieldId: string): Promise<void> {
  await fetchFeishuJson(fieldsUrl(appToken, tableId, fieldId), {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
  })
}

/** 改名（顺带定类型）：用于把飞书自带的「文本」主字段改造成「商品链接」、临时列改回原名 */
async function renameField(
  token: string,
  appToken: string,
  tableId: string,
  fieldId: string,
  name: string,
  type: number,
  property?: any,
): Promise<void> {
  await fetchFeishuJson(fieldsUrl(appToken, tableId, fieldId), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ field_name: name, type, ...(property ? { property } : {}) }),
  })
}

/* ==========================================================================
 * 记录读写（挪列时要先把值搬走）
 * ========================================================================== */

interface PoolRecord {
  recordId: string
  fields: Record<string, any>
}

/** 读全部记录。产品池一般几十上百行，500 一页足够；超了就翻页 */
async function listRecords(token: string, appToken: string, tableId: string): Promise<PoolRecord[]> {
  const base = `${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records`
  const out: PoolRecord[] = []
  let pageToken = ''
  for (;;) {
    const query = new URLSearchParams({ page_size: '500' })
    if (pageToken) query.set('page_token', pageToken)
    const payload = await fetchFeishuJson(`${base}?${query}`, { method: 'GET', headers: { Authorization: `Bearer ${token}` } })
    for (const item of (Array.isArray(payload?.data?.items) ? payload.data.items : [])) {
      out.push({ recordId: String(item?.record_id || ''), fields: item?.fields || {} })
    }
    pageToken = String(payload?.data?.page_token || '')
    if (!payload?.data?.has_more || !pageToken) break
  }
  return out.filter((r) => r.recordId)
}

/** 批量改记录：飞书单次上限 500 条，这里按 200 分片更稳 */
async function batchUpdateRecords(
  token: string,
  appToken: string,
  tableId: string,
  records: Array<{ record_id: string; fields: Record<string, any> }>,
): Promise<Array<{ record_id: string; fields: Record<string, any> }>> {
  const url = `${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records/batch_update`
  const out: Array<{ record_id: string; fields: Record<string, any> }> = []
  for (let i = 0; i < records.length; i += 200) {
    const payload = await fetchFeishuJson(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ records: records.slice(i, i + 200) }),
    })
    for (const item of (Array.isArray(payload?.data?.records) ? payload.data.records : [])) {
      out.push({ record_id: String(item?.record_id || ''), fields: item?.fields || {} })
    }
  }
  return out
}

function cellEmpty(value: any): boolean {
  if (value === null || value === undefined) return true
  if (typeof value === 'string') return value.trim() === ''
  if (Array.isArray(value)) return value.length === 0
  return false
}

/** 读回来的值 → 可写回的值。只处理会变形的两种：文本/超链接，其余原样回写 */
function cellForWrite(value: any, type: number): any {
  if (cellEmpty(value)) return null
  if (type === 1) {
    if (Array.isArray(value)) {
      return value.map((s: any) => (typeof s === 'string' ? s : String(s?.text ?? s?.link ?? ''))).join('')
    }
    if (typeof value === 'object') return String((value as any).text || (value as any).link || '')
    return String(value)
  }
  if (type === T_LINK) {
    if (typeof value === 'string') return { link: value, text: value }
    const link = String((value as any)?.link || '')
    return link ? { link, text: String((value as any)?.text || link) } : null
  }
  return value
}

/**
 * 把读回来的列配置洗成「能写回去」的形状：
 * 单选/多选的选项带 id 和颜色，带 id 重建时飞书会报冲突，只留名字（颜色保留做展示）。
 */
function sanitizeProperty(property: any): any {
  if (!property || typeof property !== 'object') return undefined
  const out: any = { ...property }
  if (Array.isArray(out.options)) {
    out.options = out.options
      .map((o: any) => ({ name: String(o?.name ?? ''), ...(o?.color !== undefined ? { color: Number(o.color) } : {}) }))
      .filter((o: any) => o.name)
  }
  return out
}

/**
 * 把一列搬到表尾（调用顺序 = 最终顺序），数据原样迁移。
 *
 * 飞书开放接口**没有「移动列」**（只有增、改、删字段），想让「人工填写的在左、系统回填的在右」，
 * 只能：建同类型临时列 → 把每行值复制过去 → 核对没丢 → 删旧列 → 临时列改回原名。
 * 任何一步不达标都**不删旧列**（值还在旧列里，顺序难看而已），宁可排不齐也不能丢数据。
 */
async function moveFieldToEnd(
  token: string,
  appToken: string,
  tableId: string,
  field: BitableFieldInfo,
  records: PoolRecord[],
  tmpName: string,
): Promise<void> {
  // 用「当前列的类型和选项」重建，而不是模板的定义：用户可能自己加过选项，重建时带过去才写得上
  const property = sanitizeProperty(field.property)
  const created = await createField(token, appToken, tableId, {
    field_name: tmpName,
    type: field.type,
    property,
  })
  const tmpId = created.fieldId
  try {
    const pending = records
      .map((r) => ({ record_id: r.recordId, value: cellForWrite(r.fields[field.name], field.type) }))
      .filter((x) => !cellEmpty(x.value))
    if (pending.length) {
      const updated = await batchUpdateRecords(
        token, appToken, tableId,
        pending.map((p) => ({ record_id: p.record_id, fields: { [tmpName]: p.value } })),
      )
      const got = new Map(updated.map((u) => [u.record_id, u.fields || {}]))
      const lost = pending.filter((p) => cellEmpty((got.get(p.record_id) || {})[tmpName]))
      if (lost.length) throw new Error(`${lost.length} 行的值没搬过去`)
    }
    if (!tmpId) throw new Error('临时列没建出来')
    await deleteField(token, appToken, tableId, String(field.fieldId))
    await renameField(token, appToken, tableId, tmpId, field.name, field.type, property)
  } catch (error) {
    // 回滚：删掉临时列，旧列原封不动（数据一直在旧列里）
    try { if (tmpId) await deleteField(token, appToken, tableId, tmpId) } catch { /* 删不掉就留个空列，下面会提示 */ }
    throw error
  }
}

export interface PreparePoolTableOptions {
  /** 用户提供的多维表格链接（base / wiki 都行） */
  url: string
  botId?: string
  appId?: string
  appSecret?: string
  /** 文档新名字：不传按「产品池 · 机器人名」自动命名，传空串表示不改名 */
  name?: string
}

export interface PreparedBitable extends ResolvedBitable {
  /** 本次补建的列（表里已有同义列时为空） */
  addedFields: string[]
  /** 文档改名前后的名字，没改名时都为空 */
  renamedFrom: string
  renamedTo: string
  /** 本次实际做了什么，前端直接逐行展示，不用自己拼话术 */
  changes: string[]
  /** 表里现有记录数；0 = 空表 */
  recordCount: number
  /** 列的先后顺序是否已经符合模板（人工填写在左、系统回填在右） */
  ordered: boolean
  /** 模板列顺序（中文名），页面按它分组展示，和飞书里的列对齐 */
  fieldOrder: string[]
  /** 为了排顺序搬过位置的列（有数据的会把值原样搬过去） */
  rebuiltFields: string[]
}

/** 读多维表格当前名字；失败返回空串（改名只是锦上添花，不该拖垮整个改造） */
async function readAppName(token: string, appToken: string): Promise<string> {
  try {
    const payload = await fetchFeishuJson(
      `${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}`,
      { method: 'GET', headers: { Authorization: `Bearer ${token}` } },
    )
    return String(payload?.data?.app?.name || '')
  } catch {
    return ''
  }
}

/** 机器人名，用来给文档起名 */
async function botNameOf(botId?: string): Promise<string> {
  if (!botId) return ''
  try {
    const { getBot } = await import('../feishu-bots.js')
    return String(getBot(String(botId)).name || '')
  } catch {
    return ''
  }
}

/**
 * 按产品池模板改造用户指定的表（不新建任何表格）。
 *
 * 做四件事：
 * 1) 改名：多维表格名字统一成「产品池 · 机器人名」；已经叫「产品池」的不叠加前缀。
 * 2) 补列：表里缺哪个语义列就建哪个（商品链接 / 一级 / 二级分类 / 是否生成视频 / 视频链接 / 生成日期 / 发布平台 / 备注）。
 *    已能识别出的列一律不动 —— 用户可能叫「链接」「生成状态」，再建一列标准名会出现两列同义、
 *    数据留在旧列里、机器人读新列读空，整轮跑空。
 * 3) 排顺序：模板是「人工填写在左（链接/一级/二级）、系统回填在右（是否生成/视频链接/生成日期/发布平台/备注）」。
 *    飞书接口没有「移动列」，新列只会往表尾加，所以按模板顺序把每列「搬到表尾」，搬的时候
 *    **先把值复制到临时列、核对没丢，再删旧列** —— 有数据的表也照样排得整齐，且一行都不改。
 * 4) 认列：返回和「解析链接」同构的结果，前端拿到直接回填。
 *
 * 复用一个细节：飞书新建数据表自带的主字段（「文本」）删不掉，只要里面是空的，就直接把它
 * 改名成「商品链接」（有链接列时先把链接值搬过来），这样不会多出一列永远用不上的空文本。
 */
export async function prepareProductPoolTable(opts: PreparePoolTableOptions): Promise<PreparedBitable> {
  const { appId, appSecret } = await resolveCreds(opts)
  const token = await feishuToken(appId, appSecret)
  const { appToken, tableId: wantTableId } = await appTokenFromUrl(token, opts.url)
  const changes: string[] = []
  const warnings: string[] = []

  const tables = await listTables(token, appToken)
  if (!tables.length) {
    throw new ApiError(400, '这张多维表格里还没有数据表：先在飞书里建一张空表，再把带 table 参数的链接贴进来')
  }
  let table = tables.find((t) => t.tableId === wantTableId)
  if (!table) {
    if (wantTableId) throw new ApiError(400, `链接里的数据表不在这个表格里：现有 ${tables.map((t) => t.name).join(' / ')}`)
    table = tables[0]
    changes.push(`链接里没带 table 参数，已用第一张数据表「${table.name}」`)
  }
  const tableId = table.tableId

  /* ---------- 1) 改文档名 ---------- */
  let renamedFrom = ''
  let renamedTo = ''
  const explicitName = opts.name === undefined ? undefined : String(opts.name).trim()
  if (explicitName === undefined || explicitName) {
    const current = await readAppName(token, appToken)
    const botName = await botNameOf(opts.botId)
    const today = new Date()
    const dateTag = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
    const target = explicitName || (botName ? `产品池 · ${botName}` : `产品池 · ${dateTag}`)
    // 已经叫「产品池…」的不再叠一层前缀（否则会变成「产品池 · 产品池 · xxx」）
    const skip = !explicitName && /产品池/.test(current)
    if (!skip && current !== target) {
      try {
        await fetchFeishuJson(
          `${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}`,
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ name: target }),
          },
        )
        renamedFrom = current
        renamedTo = target
        changes.push(current ? `文档名「${current}」→「${target}」` : `文档名改为「${target}」`)
      } catch (error) {
        warnings.push(`文档名没改成（${error instanceof Error ? error.message : '未知错误'}）：需要这份文档的编辑权限，不影响补列和使用`)
      }
    }
  }

  /* ---------- 2) 主字段接管：把飞书自带的空「文本」列变成「商品链接」 ---------- */
  let fields = await listFields(token, appToken, tableId)
  let detected = detectMapping(fields)
  const recordCount = await countRecords(token, appToken, tableId)
  const addedFields: string[] = []
  const rebuiltFields: string[] = []
  const failedFields: string[] = []
  const primary = fields[0]
  const primaryId = String(primary?.fieldId || '')
  const primaryName = String(primary?.name || '')
  const records = recordCount > 0 ? await listRecords(token, appToken, tableId) : []
  const fieldErr = (error: unknown) => (error instanceof Error ? error.message : '未知错误')

  // 主字段（数据表第一列）删不掉也移不动。名字还是飞书默认的「文本」、里面又没数据时，
  // 直接把它当「商品链接」用：链接列正好落在最左边（模板第一列），也不再留一列永远空的文本。
  const primaryIsGeneric = /^(文本|多行文本|text|字段\s*\d+|列\s*\d+)$/i.test(primaryName)
  if (primaryId && primary?.type === 1 && primaryIsGeneric && primaryName !== '商品链接') {
    const primaryFilled = records.some((r) => !cellEmpty(r.fields[primaryName]))
    const linkName = detected.mapping.linkField
    if (!primaryFilled) {
      let merged = 0
      if (linkName && linkName !== primaryName) {
        // 先把链接值搬进主字段（超链接 → 整串 URL 文本），搬成功才删掉原来那列
        const pending = records.filter((r) => !cellEmpty(r.fields[linkName]))
        try {
          if (pending.length) {
            const updated = await batchUpdateRecords(token, appToken, tableId, pending.map((r) => ({
              record_id: r.recordId,
              fields: { [primaryName]: cellForWrite(r.fields[linkName], 1) },
            })))
            const got = new Map(updated.map((u) => [u.record_id, u.fields || {}]))
            const lost = pending.filter((r) => cellEmpty((got.get(r.recordId) || {})[primaryName]))
            if (lost.length) throw new Error(`${lost.length} 行的链接没搬过去`)
          }
          const extra = fields.find((f) => f.name === linkName)
          if (extra?.fieldId) {
            await deleteField(token, appToken, tableId, extra.fieldId)
            rebuiltFields.push(extra.name)
          }
          merged = pending.length
        } catch (error) {
          warnings.push(`没能把「${linkName}」并进主字段（${fieldErr(error)}）：保持原样，链接列照常可读`)
        }
      }
      if (merged || !linkName) {
        try {
          await renameField(token, appToken, tableId, primaryId, '商品链接', 1)
          changes.push(
            `「${primaryName}」改名为「商品链接」：飞书自带的主字段直接用起来，不再多一列空文本${merged ? `（${merged} 行链接原样搬过去）` : ''}`,
          )
        } catch (error) {
          failedFields.push(`「${primaryName}」改名为「商品链接」（${fieldErr(error)}）`)
        }
      }
    }
  }

  /* ---------- 3) 排顺序：人工填写的在左、系统回填的在右 ---------- */
  fields = await listFields(token, appToken, tableId)
  // 上一次挪列中途失败可能留下临时列（名字是我们自己起的，不会是用户数据），先清干净再排
  const leftovers = fields.filter((f) => f.fieldId && /^__pool_tmp_/.test(f.name))
  if (leftovers.length) {
    for (const f of leftovers) {
      try { await deleteField(token, appToken, tableId, String(f.fieldId)) } catch { /* 删不掉就跳过 */ }
    }
    fields = await listFields(token, appToken, tableId)
  }
  detected = detectMapping(fields)
  const orderNames = POOL_SLOT_KEYS.map((k) => detected.mapping[k])
  const positions = orderNames.map((n) => (n ? fields.findIndex((f) => f.name === n) : -1))
  const presentIdx = positions.filter((i) => i >= 0)
  // 只认出一个语义列时谈不上「顺序」，按已就位处理：直接补缺的列，不为了一列去搬整张表
  const alreadyOrdered = presentIdx.length < 2 || presentIdx.every((p, i) => i === 0 || p > presentIdx[i - 1])

  if (!alreadyOrdered) {
    // 飞书没有「移动列」的接口，新建的列只会往表尾加 —— 所以按模板顺序挨个「搬到表尾」，
    // 全部搬完表尾自然就是模板顺序。有数据的列先复制值、核对没丢，再删旧列。
    const allRecords = records.length ? records : (recordCount > 0 ? await listRecords(token, appToken, tableId) : [])
    for (let i = 0; i < POOL_TEMPLATE_FIELDS.length; i++) {
      const def = POOL_TEMPLATE_FIELDS[i]
      const name = orderNames[i]
      const cur = name ? fields.find((f) => f.name === name) : undefined
      // 主字段不能删也不能移：它已经在第 0 列，正好占着模板的第一列
      if (cur && cur.fieldId && cur.fieldId === primaryId) continue
      if (!cur) {
        try {
          await createField(token, appToken, tableId, def)
          addedFields.push(def.field_name)
        } catch (error) {
          failedFields.push(`${def.field_name}（${fieldErr(error)}）`)
        }
        continue
      }
      try {
        await moveFieldToEnd(token, appToken, tableId, cur, allRecords, `__pool_tmp_${i}_${Date.now().toString(36)}`)
        rebuiltFields.push(cur.name)
      } catch (error) {
        failedFields.push(`「${cur.name}」调整位置（${fieldErr(error)}）`)
      }
    }
  } else {
    // 顺序本来就对：只补缺的列，一列都不动
    const existing = new Set(fields.map((f) => f.name))
    for (let i = 0; i < POOL_TEMPLATE_FIELDS.length; i++) {
      const def = POOL_TEMPLATE_FIELDS[i]
      if (existing.has(def.field_name)) continue
      // 表里已有同义列（比如叫「链接」「生成状态」）就不建标准名，否则两列同义、数据读空
      if (orderNames[i]) continue
      try {
        await createField(token, appToken, tableId, def)
        addedFields.push(def.field_name)
        existing.add(def.field_name)
      } catch (error) {
        failedFields.push(`${def.field_name}（${fieldErr(error)}）`)
      }
    }
  }

  if (addedFields.length) changes.push(`新增 ${addedFields.length} 列：${addedFields.join(' / ')}`)
  if (rebuiltFields.length) {
    changes.push(
      recordCount > 0
        ? `列顺序已按模板排好（人工填写在左、系统回填在右），${recordCount} 行数据原样搬过去了：${rebuiltFields.join(' / ')}`
        : `列顺序已按模板排好（人工填写在左、系统回填在右）：${rebuiltFields.join(' / ')}`,
    )
  }
  if (!addedFields.length && !rebuiltFields.length && !changes.some((c) => c.includes('改名为'))) {
    changes.push(`${POOL_TEMPLATE_FIELDS.length} 个语义列都已存在、顺序也符合模板，没有改动`)
  }
  if (failedFields.length) {
    warnings.push(`这几列没处理成：${failedFields.join('；')}（检查应用是否有这份文档的编辑权限）`)
  }

  /* ---------- 4) 重新读表、认列、核对顺序 ---------- */
  fields = await listFields(token, appToken, tableId)

  // 同名列但类型不符：只提示，不动类型（改类型会清空该列现有数据）
  for (const def of POOL_TEMPLATE_FIELDS) {
    const cur = fields.find((f) => f.name === def.field_name)
    // 商品链接可能是被复用的主字段（文本类型），那也是能读的，不算不符
    if (def.field_name === '商品链接' && cur?.type === 1) continue
    if (cur && cur.type !== def.type) {
      warnings.push(
        `「${def.field_name}」现有类型是${fieldTypeName(cur.type)}，模板是${fieldTypeName(def.type)}：保持原样不改（改类型会清空这一列已有数据），回写可能受影响`,
      )
    }
  }

  const finalDetected = detectMapping(fields)
  const slotNames = POOL_SLOT_KEYS.map((k) => finalDetected.mapping[k]).filter(Boolean)
  const finalPositions = slotNames.map((n) => fields.findIndex((f) => f.name === n))
  const ordered = finalPositions.length >= 2 && finalPositions.every((p, i) => p >= 0 && (i === 0 || p > finalPositions[i - 1]))
  if (!ordered) {
    warnings.push(
      '列顺序还没完全对齐：第一列是主字段，飞书不允许删除或移动它；其余列可以继续在飞书里拖动列头调整，拖动只换位置、不动数据',
    )
  }

  return {
    appToken,
    tableId,
    url: `https://feishu.cn/base/${appToken}?table=${tableId}`,
    tableName: table.name,
    fields,
    mapping: finalDetected.mapping,
    warnings: [...warnings, ...finalDetected.warnings],
    addedFields,
    renamedFrom,
    renamedTo,
    changes,
    recordCount,
    ordered,
    fieldOrder: POOL_TEMPLATE_FIELDS.map((f) => f.field_name),
    rebuiltFields,
  }
}
