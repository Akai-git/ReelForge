import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { ElMessage } from 'element-plus'
import type { FeishuBotConfig, FeishuLog } from '@/types'
import { feishuApi, automationApi } from '@/utils/api'
import { useFeishuConnectionStore } from './feishu-connection'
import { defaultFeishuConfig, errorMessage, now, uid } from './helpers'

export const useFeishuConfigStore = defineStore('feishu-config', () => {
  const config = ref<FeishuBotConfig>({ ...defaultFeishuConfig })
  const conn = useFeishuConnectionStore()

  /** 本地日志先展示；后端日志必须挂在某条 run 下，没有 runId 时只保留本地日志 */
  const logs = ref<FeishuLog[]>([])

  function log(kind: FeishuLog['kind'], message: string, runId?: string) {
    logs.value.unshift({ id: uid('log'), runId, at: now(), kind, message })
    if (logs.value.length > 200) logs.value.length = 200
    if (!runId) return
    void feishuApi.addLog({ runId, kind, message }).catch((e) => {
      console.warn('[feishu] 日志写入后端失败：', e)
    })
  }

  /**
   * 表名固定为「YYYY-MM-DD 带货台账」，不开放自定义。
   * 早期版本允许自定义模板，历史配置里可能留着带占位符的脏数据，统一在这里覆盖掉。
   */
  function renderTableName(d = new Date()) {
    const p2 = (n: number) => String(n).padStart(2, '0')
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} 带货台账`
  }

  const namingPreview = computed(() => renderTableName(new Date()))

  /** 表是否需要按天轮换：表不是今天建的就需要新建一张 */
  const tableFresh = computed(() => {
    if (!config.value.bitableAppToken) return false
    if (!config.value.tableCreatedAt) return true
    const made = new Date(config.value.tableCreatedAt)
    const today = new Date()
    return (
      made.getFullYear() === today.getFullYear() &&
      made.getMonth() === today.getMonth() &&
      made.getDate() === today.getDate()
    )
  })

  const connection = computed(() => {
    const items = [
      {
        key: 'credential',
        label: '应用凭证',
        ok: !!config.value.appId && !!config.value.appSecret,
        onText: '已配置',
        offText: '未配置',
      },
      {
        key: 'bitable',
        label: '多维表格',
        ok: !!config.value.bitableAppToken && !!config.value.bitableTableId,
        onText: '已配置',
        offText: '未配置',
      },
      {
        key: 'receiver',
        label: '接收群 / 人',
        ok: !!config.value.chatId || !!config.value.openId,
        onText: '已配置',
        offText: '未配置',
      },
      {
        key: 'ws',
        label: '飞书长连接',
        ok: conn.ws.connected,
        onText: '已连接',
        offText: conn.ws.lastError ? `未连接：${conn.ws.lastError}` : '未连接',
      },
    ]
    // 长连接为真实后端状态；配置未填齐时不阻塞「配置齐全」判定（卡片推送会明确提示缺什么）
    const core = items.filter((i) => i.key !== 'ws')
    return { items, ready: core.every((i) => i.ok), running: conn.ws.connected }
  })

  /* ============ 机器人自动建表 ============ */

  const creatingTable = ref(false)

  /** 创建多维表格：由后端用 tenant_access_token 调飞书开放平台 */
  async function createTable(
    _force = false,
  ): Promise<{ ok: boolean; reused?: boolean; name?: string; url?: string; reason?: string }> {
    creatingTable.value = true
    try {
      const res: any = await automationApi.feishuCreateTable()
      const name = res?.name || res?.tableName || renderTableName()
      const url = res?.url || res?.bitableUrl || ''
      config.value = {
        ...config.value,
        ...(res?.config || {}),
        ...(name ? { tableName: name } : {}),
        ...(url ? { bitableUrl: url } : {}),
      }
      log('system', `机器人已建表：${name}`)
      return { ok: true, name, url, reused: !!res?.reused }
    } catch (e) {
      const reason = errorMessage(e)
      log('system', `建表失败：${reason}`)
      // 后端会把飞书错误码翻成「原因 + → 缺哪个权限、去哪儿开」，多行文本给足阅读时间
      ElMessage.error({ message: `建表失败：${reason}`, duration: 12000, showClose: true, customClass: 'wide-message' })
      return { ok: false, reason }
    } finally {
      creatingTable.value = false
    }
  }

  /**
   * 接管飞书里已经存在的多维表格（用户自己先建好的那种）。
   * 与 createTable 的区别：这里不新建任何东西，只把 app_token/table_id 记下来，
   * 缺的字段由后端补齐，已有字段原样保留。
   */
  async function adoptTable(
    appToken: string,
  ): Promise<{ ok: boolean; name?: string; url?: string; added?: number; reason?: string }> {
    creatingTable.value = true
    try {
      const res: any = await feishuApi.adoptBitable(appToken)
      const name = res?.tableName || ''
      const url = res?.url || ''
      config.value = {
        ...config.value,
        ...(res?.config || {}),
        ...(name ? { tableName: name } : {}),
        ...(url ? { bitableUrl: url } : {}),
      }
      const added = res?.addedFields?.length || 0
      log('system', `已接管表格「${name}」${added ? `，补齐 ${added} 个字段` : '，字段已齐全'}`)
      return { ok: true, name, url, added }
    } catch (e) {
      const reason = errorMessage(e)
      log('system', `接管表格失败：${reason}`)
      ElMessage.error({ message: `接管失败：${reason}`, duration: 12000, showClose: true, customClass: 'wide-message' })
      return { ok: false, reason }
    } finally {
      creatingTable.value = false
    }
  }

  /** 手动运行开跑前确保今天有表；跨天自动轮换，旧表留作历史台账 */
  async function ensureTableForToday(): Promise<{ ok: boolean; name?: string; reason?: string } | null> {
    if (tableFresh.value) return null
    const res = await createTable(true)
    if (res.ok) log('system', `跨天轮换：新表「${res.name}」已接管，上一张表保留为历史`)
    return res
  }

  /**
   * 保存配置。返回是否真的落库成功 —— 「自动获取 open_id」需要在保存后立刻用新凭证，
   * 以前是 fire-and-forget，调用方拿不到结果，只能让用户「先点保存再来一次」。
   */
  async function saveConfig(next: Partial<FeishuBotConfig>, silent = false): Promise<boolean> {
    config.value = { ...config.value, ...next }
    if (!silent) log('system', '飞书机器人配置已保存')
    try {
      const saved: any = await feishuApi.updateConfig(next)
      // 服务端只回掩码（abcd****）：直接用它覆盖，页面上就不会一直留着明文密钥，
      // 状态也能正确显示「已配置」而不是「待保存」
      const { appSecretEnc: _enc, ...rest } = saved || {}
      config.value = { ...config.value, ...rest }
      return true
    } catch (e) {
      ElMessage.error(`飞书配置保存失败：${errorMessage(e)}`)
      return false
    } finally {
      // 保存后立即刷一次；后端重建连接后防抖再刷一次
      void conn.loadWsStatus()
      conn.scheduleWsStatusRefresh()
    }
  }

  function testConnection() {
    const { ready } = connection.value
    log('system', ready ? '配置完整性检查通过：凭证 / 表格 / 接收方 / 长连接字段齐全' : '配置完整性检查未通过，请补全配置项')
    return ready
  }

  /** 后端为数据源：配置从 API 拉取，含表名固定化与历史脏数据清理 */
  async function loadConfig() {
    const cfg: any = await feishuApi.getConfig()
    const saved = (cfg && typeof cfg === 'object' ? cfg : {}) as Record<string, any>
    // 表名固定 + 机器人自动建表后，这几个可配置项已下线，迁移时直接丢弃
    for (const key of ['tableMode', 'tableNameTemplate', 'tableRotateDaily', 'tableOwner', 'batchSize']) {
      delete saved[key]
    }
    config.value = { ...defaultFeishuConfig, ...(saved as Partial<FeishuBotConfig>) }

    // 表名固定为「YYYY-MM-DD 带货台账」：历史自定义表名一律按建表时间重算
    if (!/^\d{4}-\d{2}-\d{2} 带货台账$/.test(config.value.tableName)) {
      const made = config.value.tableCreatedAt ? new Date(config.value.tableCreatedAt) : null
      config.value.tableName = made && !Number.isNaN(made.getTime()) ? renderTableName(made) : ''
    }

    // 保守清理历史假表：只清除明显带 fake/demo/mock/placeholder/test 或长度异常的残留
    const looksLikeFake = (v: unknown) =>
      typeof v !== 'string' || v.length < 8 || /fake|demo|mock|placeholder|test/i.test(v)
    if (looksLikeFake(config.value.bitableAppToken)) config.value.bitableAppToken = ''
    if (looksLikeFake(config.value.bitableTableId)) config.value.bitableTableId = ''
    if (looksLikeFake(config.value.bitableUrl)) config.value.bitableUrl = ''
    if (looksLikeFake(config.value.tableCreatedAt)) config.value.tableCreatedAt = ''
    if (looksLikeFake(config.value.tableName)) config.value.tableName = ''
  }

  return {
    config,
    logs,
    connection,
    namingPreview,
    tableFresh,
    creatingTable,
    renderTableName,
    createTable,
    adoptTable,
    ensureTableForToday,
    saveConfig,
    testConnection,
    loadConfig,
    log,
  }
})
