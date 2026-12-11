import { ApiError } from '../../response.js'
import { fetchFeishuJson } from './engagement.js'
import { humanizeFeishu } from './feishu-errors.js'
import { feishuConfig, feishuToken, normalizeFolderToken, type FeishuCredScope } from './feishu-pipeline.js'

const FEISHU_BASE = 'https://open.feishu.cn/open-apis'
/** 单步超时：8 秒足够飞书响应，超了就是真不通，早点告诉用户比一直转圈强 */
const STEP_TIMEOUT = 8000

export type SelfTestScope = 'bot' | 'table'
export type SelfTestStatus = 'ok' | 'fail' | 'skip'

export interface SelfTestStep {
  key: string
  label: string
  status: SelfTestStatus
  detail: string
}

export interface SelfTestResult {
  ok: boolean
  scope: SelfTestScope | 'all'
  botName: string
  steps: SelfTestStep[]
}

/**
 * 把飞书的错误码翻成人话。翻译表放在 feishu-errors.ts —— 自检、建表、读表共用一份，
 * 免得同一条 99991672 在三个地方有三种说法。
 */
function detail(error: unknown): string {
  if (error instanceof ApiError) return humanizeFeishu(error.message)
  if (error instanceof Error) return humanizeFeishu(error.message)
  return humanizeFeishu(String(error))
}

function auth(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' }
}

interface Prepared {
  steps: SelfTestStep[]
  token: string
  cfg: Record<string, any>
  botName: string
}

/** 两条链路共用的前提：读取已保存的凭证并换 token */
async function prepare(scope: FeishuCredScope = {}): Promise<Prepared> {
  const steps: SelfTestStep[] = []
  let cfg: Record<string, any> = {}
  let appId = ''
  let appSecret = ''

  try {
    const loaded = feishuConfig(scope)
    ;({ cfg, appId, appSecret } = loaded)
    steps.push({
      key: 'config',
      label: '读取应用凭证',
      status: 'ok',
      detail: `App ID ${appId.slice(0, 10)}…（${loaded.ephemeral ? '本次检验专用，不写入全局配置' : '已保存，密钥不出服务端'}）`,
    })
  } catch (error) {
    steps.push({ key: 'config', label: '读取应用凭证', status: 'fail', detail: detail(error) })
    return { steps, token: '', cfg, botName: '' }
  }

  try {
    const token = await feishuToken(appId, appSecret)
    steps.push({ key: 'token', label: '换取 tenant_access_token', status: 'ok', detail: '凭证有效' })
    return { steps, token, cfg, botName: '' }
  } catch (error) {
    steps.push({ key: 'token', label: '换取 tenant_access_token', status: 'fail', detail: detail(error) })
    return { steps, token: '', cfg, botName: '' }
  }
}

/* ============ 一、机器人会话 ============ */

/** 机器人自身信息：顺带告诉用户「等下就去飞书里找这个名字」，多个应用时不容易发错 */
async function testBotInfo(token: string): Promise<{ step: SelfTestStep; name: string }> {
  try {
    const payload = await fetchFeishuJson(`${FEISHU_BASE}/bot/v3/info`, { method: 'GET', headers: auth(token) }, STEP_TIMEOUT)
    const name = String(payload?.bot?.app_name || '')
    return {
      name,
      step: {
        key: 'bot-info',
        label: '读取机器人信息',
        status: 'ok',
        detail: name ? `机器人名称「${name}」—— 等下就去飞书里找这个名字发消息` : '机器人已启用，但没有返回名称',
      },
    }
  } catch (error) {
    return {
      name: '',
      step: {
        key: 'bot-info',
        label: '读取机器人信息',
        status: 'fail',
        detail: `${detail(error)} —— 到「应用功能 → 机器人」确认已启用`,
      },
    }
  }
}

/** 发一条文本消息：接收人优先 open_id，其次群 chat_id */
/**
 * 上传素材权限（im:resource）：成片视频要传进飞书群靠的就是这条。
 * 用 1×1 透明 PNG 试传，只验证权限、不往任何会话发东西。
 * 单独一步是因为缺这条时「发文字消息」照样成功，用户会以为连接没问题，
 * 直到出片那天才发现群里只有一行打不开的链接。
 */
async function testMedia(token: string): Promise<SelfTestStep> {
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  )
  try {
    const form = new FormData()
    form.append('image_type', 'message')
    form.append('image', new Blob([png], { type: 'image/png' }), 'probe.png')
    const res = await fetchFeishuJson(`${FEISHU_BASE}/im/v1/images`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    }, STEP_TIMEOUT)
    return String(res?.data?.image_key || '')
      ? { key: 'media', label: '上传素材权限（成片视频）', status: 'ok', detail: '可上传，出片后会直接把视频发到群里' }
      : { key: 'media', label: '上传素材权限（成片视频）', status: 'fail', detail: '飞书没有返回 image_key' }
  } catch (error) {
    return {
      key: 'media',
      label: '上传素材权限（成片视频）',
      status: 'fail',
      detail: `${detail(error)}（需要给应用开通 im:resource 权限并发布版本）`,
    }
  }
}

async function testMessage(token: string, cfg: Record<string, any>): Promise<SelfTestStep> {
  const openId = String(cfg.openId || '').trim()
  const chatId = String(cfg.chatId || '').trim()
  if (!openId && !chatId) {
    return {
      key: 'bot-message',
      label: '发送测试消息',
      status: 'skip',
      detail: '还没有接收人：点「自动获取」拿到 open_id，或填接收群 chat_id 后再测',
    }
  }
  const receiveIdType = openId ? 'open_id' : 'chat_id'
  const receiveId = openId || chatId
  const text = `【ReelForge 自检】机器人会话正常（${new Date().toLocaleString('zh-CN', { hour12: false })}）`
  try {
    await fetchFeishuJson(`${FEISHU_BASE}/im/v1/messages?receive_id_type=${receiveIdType}`, {
      method: 'POST',
      headers: auth(token),
      body: JSON.stringify({
        receive_id: receiveId,
        msg_type: 'text',
        content: JSON.stringify({ text }),
      }),
    }, STEP_TIMEOUT)
    return {
      key: 'bot-message',
      label: '发送测试消息',
      status: 'ok',
      detail: `已发送到 ${receiveIdType === 'open_id' ? '接收人 open_id' : '群 chat_id'}（${receiveId.slice(0, 12)}…），去飞书看看收到没有`,
    }
  } catch (error) {
    return { key: 'bot-message', label: '发送测试消息', status: 'fail', detail: detail(error) }
  }
}

/* ============ 二、多维表格读写 ============ */

/** 已配置表：读字段 + 写一条测试记录再删除 */
async function testExistingTable(token: string, appToken: string, tableId: string): Promise<SelfTestStep[]> {
  const steps: SelfTestStep[] = []
  const base = `${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}`
  try {
    const payload = await fetchFeishuJson(`${base}/records?page_size=1`, { method: 'GET', headers: auth(token) }, STEP_TIMEOUT)
    const items = payload?.data?.items
    const total = Array.isArray(items) ? items.length : 0
    steps.push({
      key: 'table-read',
      label: '读取多维表格',
      status: 'ok',
      detail: `读表成功，当前至少 ${total} 条记录（只取 1 条做探测，不改动数据）`,
    })
  } catch (error) {
    steps.push({ key: 'table-read', label: '读取多维表格', status: 'fail', detail: detail(error) })
    return steps
  }

  // 找一个文本字段写入：不同表字段不同，硬写「备注」在自定义表上必然失败
  let fieldName = ''
  try {
    const fields = await fetchFeishuJson(`${base}/fields?page_size=50`, { method: 'GET', headers: auth(token) }, STEP_TIMEOUT)
    const list: any[] = fields?.data?.items || []
    fieldName = String(list.find((f) => Number(f?.type) === 1)?.field_name || '')
  } catch {
    // 字段列表读不到就没法安全写入，直接跳过写测试
  }
  if (!fieldName) {
    steps.push({
      key: 'table-write',
      label: '写入多维表格',
      status: 'skip',
      detail: '表里没有文本字段可用于写测试；读表已通过，权限通常是够的',
    })
    return steps
  }

  let recordId = ''
  try {
    const created = await fetchFeishuJson(`${base}/records`, {
      method: 'POST',
      headers: auth(token),
      body: JSON.stringify({ fields: { [fieldName]: `自检 ${new Date().toISOString()}` } }),
    }, STEP_TIMEOUT)
    recordId = String(created?.data?.record?.record_id || '')
    steps.push({
      key: 'table-write',
      label: '写入多维表格',
      status: 'ok',
      detail: `写入成功（字段「${fieldName}」）${recordId ? '，测试记录已自动删除' : ''}`,
    })
  } catch (error) {
    steps.push({ key: 'table-write', label: '写入多维表格', status: 'fail', detail: detail(error) })
    return steps
  }

  // 删除失败不影响结论（写已经成功），但要告诉用户表里留了一行
  if (recordId) {
    try {
      await fetchFeishuJson(`${base}/records/${encodeURIComponent(recordId)}`, { method: 'DELETE', headers: auth(token) }, STEP_TIMEOUT)
    } catch {
      steps.push({
        key: 'table-cleanup',
        label: '清理测试记录',
        status: 'skip',
        detail: `测试记录没删掉（record_id=${recordId}），可在表格里手动删除该行`,
      })
    }
  }
  return steps
}

/** 未配置表：临时建表 → 写入 → 读回 → 删除，验证「创建 + 读写」整条链 */
async function testTempTable(token: string, cfg: Record<string, any>): Promise<SelfTestStep[]> {
  const steps: SelfTestStep[] = []
  const name = `自检-${new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)}`
  let appToken = ''
  let appUrl = ''
  try {
    const created = await fetchFeishuJson(`${FEISHU_BASE}/bitable/v1/apps`, {
      method: 'POST',
      headers: auth(token),
      body: JSON.stringify({
        name,
        ...(normalizeFolderToken(cfg.tableFolderToken || cfg.folderToken)
          ? { folder_token: normalizeFolderToken(cfg.tableFolderToken || cfg.folderToken) }
          : {}),
      }),
    }, STEP_TIMEOUT)
    appToken = String(created?.data?.app?.app_token || '')
    appUrl = String(created?.data?.app?.url || '')
    if (!appToken) throw new ApiError(502, String(created?.msg || '飞书没有返回 app_token'))
    steps.push({
      key: 'table-create',
      label: '创建多维表格',
      status: 'ok',
      detail: `已临时建表「${name}」，测完会删除${appUrl ? `（${appUrl}）` : ''}`,
    })
  } catch (error) {
    steps.push({
      key: 'table-create',
      label: '创建多维表格',
      status: 'fail',
      detail: `${detail(error)}${
        String(cfg.tableFolderToken || cfg.folderToken || '')
          ? '\n→ 已填归属文件夹：确认这个文件夹的「协作者」里加上了本应用（可编辑），只加机器人成员不算'
          : ''
      }`,
    })
    return steps
  }

  try {
    const tablePayload = await fetchFeishuJson(`${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables`, {
      method: 'POST',
      headers: auth(token),
      // 飞书要求包一层 table，平铺会回 1254001 WrongRequestBody
      body: JSON.stringify({
        table: {
          name: '自检表',
          default_view_name: '自检表',
          fields: [{ field_name: '自检项', type: 1 }, { field_name: '结果', type: 1 }],
        },
      }),
    }, STEP_TIMEOUT)
    const tableId = String(tablePayload?.data?.table_id || tablePayload?.data?.table?.table_id || '')
    if (!tableId) throw new ApiError(502, '飞书没有返回 table_id')
    const base = `${FEISHU_BASE}/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}`

    await fetchFeishuJson(`${base}/records`, {
      method: 'POST',
      headers: auth(token),
      body: JSON.stringify({ fields: { 自检项: '连接自检', 结果: 'ok' } }),
    }, STEP_TIMEOUT)
    const read = await fetchFeishuJson(`${base}/records?page_size=5`, { method: 'GET', headers: auth(token) }, STEP_TIMEOUT)
    const rows = Array.isArray(read?.data?.items) ? read.data.items.length : 0
    steps.push({
      key: 'table-write',
      label: '写入并读回',
      status: rows > 0 ? 'ok' : 'fail',
      detail: rows > 0 ? `写入 1 条并成功读回（共 ${rows} 条）` : '写入后读不到数据，检查 bitable:app 是否已发布',
    })
  } catch (error) {
    steps.push({ key: 'table-write', label: '写入并读回', status: 'fail', detail: detail(error) })
  }

  // 无论上面成败都尝试删掉临时表，避免在云空间留垃圾
  try {
    await fetchFeishuJson(`${FEISHU_BASE}/drive/v1/files/${encodeURIComponent(appToken)}?type=bitable`, {
      method: 'DELETE',
      headers: auth(token),
    }, STEP_TIMEOUT)
    steps.push({ key: 'table-cleanup', label: '删除临时表', status: 'ok', detail: `临时表「${name}」已删除` })
  } catch (error) {
    steps.push({
      key: 'table-cleanup',
      label: '删除临时表',
      status: 'skip',
      detail: `临时表没删掉，可在飞书云空间手动删除${appUrl ? `：${appUrl}` : ''}（${detail(error)}）`,
    })
  }
  return steps
}

/**
 * 自检入口。
 * @param scope bot = 只看机器人会话；table = 只看多维表格；all = 两条都跑（旧接口兼容）
 */
export async function selfTestFeishu(scope: SelfTestScope | 'all' = 'all', credScope: FeishuCredScope = {}): Promise<SelfTestResult> {
  const prepared = await prepare(credScope)
  const steps: SelfTestStep[] = [...prepared.steps]
  let botName = ''

  if (!prepared.token) return { ok: false, scope, botName, steps }

  if (scope !== 'table') {
    const info = await testBotInfo(prepared.token)
    botName = info.name
    steps.push(info.step)
    steps.push(await testMessage(prepared.token, prepared.cfg))
    steps.push(await testMedia(prepared.token))
  }

  if (scope !== 'bot') {
    const appToken = String(prepared.cfg.bitableAppToken || '').trim()
    const tableId = String(prepared.cfg.bitableTableId || '').trim()
    if (appToken && tableId) {
      steps.push(...(await testExistingTable(prepared.token, appToken, tableId)))
    } else {
      steps.push({
        key: 'table-target',
        label: '读取已配置的表格',
        status: 'skip',
        detail: '还没建表：下面用一张临时表验证「建表 + 读写」，测完立即删除，不影响你的台账',
      })
      steps.push(...(await testTempTable(prepared.token, prepared.cfg)))
    }
  }

  return { ok: steps.every((s) => s.status !== 'fail'), scope, botName, steps }
}
