import { defineStore } from 'pinia'
import { storeToRefs } from 'pinia'
import { ref, computed } from 'vue'
import { ElMessage } from 'element-plus'
import type {
  AutomationRun,
  AutomationStatus,
  FeishuLog,
  PublishPlatformId,
} from '@/types'
import { useAppStore } from '@/stores'
import { FEISHU_PLATFORM_NAMES } from '@/constants/feishu'
import { feishuApi, automationApi } from '@/utils/api'
import { useFeishuConfigStore } from './feishu-config'
import { now, toList, errorMessage } from './helpers'

export const useFeishuRunsStore = defineStore('feishu-runs', () => {
  const configStore = useFeishuConfigStore()
  // 子 store 的 state / getters（storeToRefs 保持响应式）
  const { config } = storeToRefs(configStore)
  // 子 store 的 actions（setup store 的 action 是普通函数，解构安全）
  const { log } = configStore

  const runs = ref<AutomationRun[]>([])

  const pending = computed(() => runs.value.filter((r) => r.status === 'review'))
  const activeCount = computed(
    () => runs.value.filter((r) => r.status === 'generating' || r.status === 'publishing').length,
  )
  /** 当前用于卡片预览的任务：优先待确认的，其次最新一条 */
  const previewRun = computed(() => pending.value[0] || runs.value[0])

  const appStore = useAppStore()

  function touch(run: AutomationRun) {
    run.updatedAt = now()
  }

  function setStatus(run: AutomationRun, next: AutomationStatus, note: string) {
    const from = run.status
    run.status = next
    run.version += 1
    touch(run)
    log('state', `${labelOf(from)} → ${labelOf(next)}：${note}`, run.id)
  }

  function labelOf(s: AutomationStatus) {
    const labels = {
      queued: '待生成',
      generating: '生成中',
      review: '待确认',
      draft: '草稿',
      publishing: '待发布',
      published: '已发布',
      monitoring: '监控中',
      done: '完成',
      failed: '失败',
      rejected: '已驳回',
      expired: '审批超时·待处理',
      verify: '验证',
      verify_done: '验证已提交',
      awaiting_profile: '待选人物',
    } as Record<AutomationStatus, string>
    // 历史数据可能带未知状态，兜底文案避免日志里出现 undefined
    return labels[s] || '未知状态'
  }

  /**
   * 默认形象：设置页的「默认人物形象」已下线——机器人任务必须由用户在卡片里显式选人，
   * 这里只把素材库标了 isDefault 的那张（或第一张）作为下拉的预选建议，不再当「已选」用。
   */
  function defaultAvatar() {
    const list = appStore.getMaterialsByType('avatar')
    const m = list.find((x) => x.isDefault) || list[0]
    return m ? { id: m.id, name: m.name, image: m.preview || m.url } : undefined
  }

  function avatarPool() {
    return appStore.getMaterialsByType('avatar')
  }

  /** 给单条任务指定人物形象 */
  function setAvatar(runId: string, materialId: string, source: AutomationRun['avatarSource'] = 'library') {
    const run = runs.value.find((r) => r.id === runId)
    const m = avatarPool().find((x) => x.id === materialId)
    if (!run || !m) return false
    run.avatarId = m.id
    run.avatarName = m.name
    run.avatarImage = m.preview || m.url
    run.avatarSource = source
    touch(run)
    log('human', `指定人物形象：${m.name}（${run.product.title}）`, run.id)
    void feishuApi.runs.update(runId, {
      avatarId: m.id,
      avatarName: m.name,
      avatarImage: m.preview || m.url,
      avatarSource: source,
    }).catch((e) => console.warn('[feishu] 形象同步失败：', e))
    return true
  }

  /** 批量指定：一次给多条任务换成同一个形象 */
  function setAvatarBatch(runIds: string[], materialId: string) {
    const m = avatarPool().find((x) => x.id === materialId)
    if (!m) return 0
    let n = 0
    for (const id of runIds) {
      const run = runs.value.find((r) => r.id === id)
      if (!run) continue
      run.avatarId = m.id
      run.avatarName = m.name
      run.avatarImage = m.preview || m.url
      run.avatarSource = 'library'
      touch(run)
      void feishuApi.runs.update(id, {
        avatarId: m.id,
        avatarName: m.name,
        avatarImage: m.preview || m.url,
        avatarSource: 'library',
      }).catch((e) => console.warn('[feishu] 批量形象同步失败：', e))
      n += 1
    }
    if (n) log('human', `批量指定形象「${m.name}」到 ${n} 条任务`)
    return n
  }

  /** 生成进度由后端 WebSocket / 任务轮询驱动，本地不再跑假进度 */
  function beginGenerate(runId: string) {
    const run = runs.value.find((r) => r.id === runId)
    if (!run) return
    if (!['queued', 'failed', 'review'].includes(run.status)) return
    run.progress = 0
    if (run.status !== 'queued') setStatus(run, 'queued', '等待后端生成回执')
    log('system', '生成由后端执行，前端只展示回执，不写假进度与假成片', run.id)
  }

  /** 飞书卡片确认：真实 await 后端结果，成功/失败由返回值告知调用方 */
  async function approve(runId: string, expectedVersion?: number): Promise<{ ok: boolean; reason?: string }> {
    const run = runs.value.find((r) => r.id === runId)
    if (!run) return { ok: false, reason: '任务不存在' }
    if (run.status !== 'review') return { ok: false, reason: '任务不在待确认状态' }
    if (expectedVersion !== undefined && expectedVersion !== run.version) {
      log('card', `忽略重复回调：卡片版本 ${expectedVersion}，当前 ${run.version}`, run.id)
      return { ok: false, reason: '重复回调已忽略' }
    }
    log('human', '飞书卡片点击「保存为草稿」：不再自动上传，需人工到平台后台传片并挂小黄车', run.id)
    // 版本号必须在本地状态变更前捕获：setStatus 会自增本地 version，后端仍持有旧版本
    const expected = run.version
    setStatus(run, 'draft', '已存为草稿，等待人工上传')
    try {
      await automationApi.feishuApprove(runId, expected)
      return { ok: true }
    } catch (e) {
      const reason = errorMessage(e)
      setStatus(run, 'failed', `确认失败：${reason}`)
      ElMessage.error(`审批确认失败：${reason}`)
      return { ok: false, reason }
    }
  }

  /** 重新生成：对成片不满意时按原脚本再排一次；完成后后端会推新审批卡 */
  async function regenerate(runId: string): Promise<{ ok: boolean; reason?: string }> {
    const run = runs.value.find((r) => r.id === runId)
    if (!run) return { ok: false, reason: '任务不存在' }
    if (!['review', 'expired', 'failed', 'rejected', 'queued'].includes(run.status)) {
      return { ok: false, reason: '当前状态不能重新生成' }
    }
    log('human', `重新生成视频（原成片作废，完成后重新推审批卡）`, run.id)
    const prev = run.status
    const prevVideo = run.videoUrl
    setStatus(run, 'generating', '重新生成视频')
    run.videoUrl = ''
    try {
      await automationApi.feishuRegenerate(runId)
      return { ok: true }
    } catch (e) {
      const reason = errorMessage(e)
      // 后端拒绝时把本地状态还原，别让页面停在「生成中」骗人
      run.status = prev
      run.videoUrl = prevVideo
      touch(run)
      ElMessage.error(`重新生成失败：${reason}`)
      return { ok: false, reason }
    }
  }

  /**
   * 「再次发送」：成片保留，重新开一个审批窗口并把卡片再推一次。
   * 待审批（含卡片没发出去）、审批超时、生成成功后失败 —— 这三类都能靠这一下救回来。
   */
  async function reopenApproval(runId: string): Promise<{ ok: boolean; reason?: string }> {
    const run = runs.value.find((r) => r.id === runId)
    if (!run) return { ok: false, reason: '任务不存在' }
    if (!['review', 'expired', 'failed'].includes(run.status)) {
      return { ok: false, reason: '只有待审批 / 审批超时 / 生成后失败的任务可以再次发送' }
    }
    if (!run.videoUrl) return { ok: false, reason: '这条任务没有成片，请用「重新生成」' }
    try {
      const saved: any = await automationApi.feishuReopen(runId)
      log('human', '再次发送审批卡（成片保留）', run.id)
      // 后端返回的是重推后的完整 run：用它覆盖本地，卡片 id / 窗口时长都以服务端为准
      Object.assign(run, normalizeRun({ ...run, ...(saved || {}) } as AutomationRun))
      if (!saved) setStatus(run, 'review', '已再次发送审批卡，等待确认')
      touch(run)
      return { ok: true }
    } catch (e) {
      const reason = errorMessage(e)
      // 502 = 状态已重置但卡片仍没发出去：本地同步成待审批，人可以在这里直接确认发布
      if (/卡片推送失败/.test(reason)) {
        run.status = 'review'
        run.cardError = reason
        touch(run)
      }
      ElMessage.error(`再次发送失败：${reason}`)
      return { ok: false, reason }
    }
  }

  /**
   * 删除一条运行记录（连同它的日志）。
   * 审批中心允许删是因为会积累大量「验证/跑错了」的记录，留着只是噪音；
   * 还在生成/发布中的不让删 —— 后端任务还在跑，删了记录会留下没人认领的任务。
   */
  async function removeRun(runId: string): Promise<{ ok: boolean; reason?: string }> {
    const run = runs.value.find((r) => r.id === runId)
    if (!run) return { ok: false, reason: '任务不存在' }
    if (['generating', 'publishing'].includes(run.status)) {
      return { ok: false, reason: '任务还在执行中，先「中止」或等它结束再删' }
    }
    try {
      await feishuApi.runs.remove(runId)
    } catch (e) {
      const reason = errorMessage(e)
      ElMessage.error(`删除失败：${reason}`)
      return { ok: false, reason }
    }
    runs.value = runs.value.filter((r) => r.id !== runId)
    return { ok: true }
  }

  /** 卡片里勾选/取消发布平台：对应飞书卡片上的平台按钮组 */
  function toggleTarget(runId: string, platform: PublishPlatformId) {
    const run = runs.value.find((r) => r.id === runId)
    if (!run || run.status !== 'review') return
    const idx = run.targets.findIndex((t) => t.platform === platform)
    if (idx >= 0) {
      if (run.targets.length <= 1) {
        log('human', '至少保留一个发布平台', run.id)
        return
      }
      run.targets.splice(idx, 1)
      log('human', `取消发布平台：${platform}`, run.id)
    } else {
      run.targets.push({ platform, state: 'pending' })
      log('human', `增加发布平台：${platform}`, run.id)
    }
    touch(run)
    void feishuApi.runs.update(runId, { targets: run.targets }).catch((e) => console.warn('[feishu] 发布平台同步失败：', e))
  }

  function reject(runId: string) {
    const run = runs.value.find((r) => r.id === runId)
    if (!run || run.status !== 'review') return
    log('human', '飞书卡片点击「驳回」，任务终止', run.id)
    setStatus(run, 'rejected', '人工驳回，不再发布')
    void automationApi.feishuReject(runId).catch((e) => {
      ElMessage.error(`驳回提交失败：${errorMessage(e)}`)
    })
  }

  /** 人工回填发布链接（半自动发布的收尾动作），返回是否真正写入 */
  function markPublished(
    runId: string,
    platform: PublishPlatformId,
    url: string,
    source: 'manual' | 'session' = 'manual',
  ): boolean {
    const run = runs.value.find((r) => r.id === runId)
    if (!run) return false
    // 只有待发布状态才接受回填。唯一调用方 onPublish 就在 publishing 分支，
    // 加状态守卫不会破坏正常流程，还能防止已结束/已失败的任务被误改。
    if (run.status !== 'publishing') return false
    // 链接必须是 http(s)，否则拒绝并记日志，不把垃圾地址当成发布回执
    if (!/^https?:\/\/\S+/i.test(url)) {
      log('system', `拒绝回填非 http(s) 发布链接（${FEISHU_PLATFORM_NAMES[platform]}）：${url}`, run.id)
      return false
    }
    const target = run.targets.find((t) => t.platform === platform)
    if (!target) return false
    target.url = url
    target.publishedAt = now()
    target.state = 'live'
    target.backfill = source
    log(
      source === 'session' ? 'adapter' : 'human',
      `${source === 'session' ? '登录态自动抓取' : '人工回填'}发布链接（${FEISHU_PLATFORM_NAMES[platform]}）：${url}`,
      run.id,
    )
    // targets 为空时 every() 恒为 true，必须显式判空，否则会误标 published
    const allLive = run.targets.length > 0 && run.targets.every((t) => !!t.url)
    if (allLive) {
      setStatus(run, 'published', '全部平台链接已回填')
      run.errorMessage = undefined
      log('adapter', '播放 / 互动 / GMV 由后端定时拉取，前端不生成随机数', run.id)
    }
    touch(run)
    void automationApi.feishuPublish(runId, platform, url, source)
      .then((res: any) => {
        if (res?.stats) target.stats = res.stats
      })
      .catch((e) => {
        ElMessage.error(`发布回执提交失败：${errorMessage(e)}`)
      })
    return true
  }

  /** 重新校验平台回执：真实 await 后端拉取结果，成功/失败由返回值告知调用方 */
  async function recheck(runId: string, platform: PublishPlatformId): Promise<{ ok: boolean; reason?: string } | null> {
    const run = runs.value.find((r) => r.id === runId)
    const target = run?.targets.find((t) => t.platform === platform)
    if (!run || !target?.url) {
      ElMessage.warning('该平台还没有发布链接，无法校验')
      return null
    }
    try {
      const res: any = await automationApi.feishuRecheck(runId, platform)
      if (res?.stats) target.stats = res.stats
      touch(run)
      log('adapter', `平台数据已回收（${FEISHU_PLATFORM_NAMES[platform]}）`, run.id)
      return { ok: true }
    } catch (e) {
      const reason = errorMessage(e)
      log('system', `回执校验失败（${platform}）：${reason}`, run.id)
      ElMessage.error(`回执校验失败：${reason}`)
      return { ok: false, reason }
    }
  }

  // 人工中止只改本地展示状态：后端暂无 cancel 接口，未接入服务端状态机
  function cancel(runId: string) {
    const run = runs.value.find((r) => r.id === runId)
    if (!run) return
    log('human', '人工中止任务', run.id)
    setStatus(run, 'failed', '人工中止')
    run.errorMessage = '人工中止'
  }

  /* ============ 平台账号托管 / 自动回填 ============ */

  /** 自动回填：后端用登录态访问创作者中心，按标题与时间窗口匹配作品 */
  async function autoBackfillRun(runId: string): Promise<{
    ok: boolean
    reason?: string
    filled: number
    skipped?: number
    needBind?: PublishPlatformId[]
  }> {
    const run = runs.value.find((r) => r.id === runId)
    if (!run) return { ok: false, reason: '任务不存在', filled: 0 }
    if (!config.value.autoBackfill) return { ok: false, reason: '自动回填总开关已关闭', filled: 0 }
    const todo = run.targets.filter((t) => !t.url)
    if (!todo.length) return { ok: false, reason: '没有待回填的平台', filled: 0 }
    try {
      const res: any = await automationApi.feishuBackfill(runId)
      const filled = Number(res?.filled) || 0
      if (Array.isArray(res?.targets)) {
        for (const t of res.targets) {
          const local = run.targets.find((x) => x.platform === t.platform)
          if (local && t.url) {
            local.url = t.url
            local.state = 'live'
            local.backfill = t.backfill || 'session'
            local.publishedAt = t.publishedAt || now()
          }
        }
      }
      if (filled && run.targets.length && run.targets.every((t) => !!t.url)) {
        setStatus(run, 'published', '全部平台链接已回填')
      }
      log('adapter', `自动回填完成：${filled} 条`, run.id)
      return {
        ok: !!res?.ok || filled > 0,
        reason: res?.reason,
        filled,
        skipped: res?.skipped,
        needBind: res?.needBind,
      }
    } catch (e) {
      const reason = errorMessage(e)
      log('adapter', `自动回填失败：${reason}`, run.id)
      ElMessage.error(`自动回填失败：${reason}`)
      return { ok: false, reason, filled: 0, needBind: todo.map((t) => t.platform) }
    }
  }

  /**
   * 后端单据表里没有前端视图专有字段（trendHeat 等），直接透传会让模板里的
   * `.toLocaleString()` 炸掉整页。统一在入口补齐默认值。
   */
  function normalizeRun(raw: AutomationRun): AutomationRun {
    return {
      ...raw,
      trendKeyword: raw.trendKeyword || '',
      trendHeat: typeof raw.trendHeat === 'number' ? raw.trendHeat : 0,
      targets: Array.isArray(raw.targets) ? raw.targets : [],
      sellingPoints: raw.sellingPoints || [],
      painPoints: raw.painPoints || [],
      product: {
        sku: raw.product?.sku || '',
        title: raw.product?.title || '',
        price: raw.product?.price ?? 0,
        image: raw.product?.image || '',
        url: raw.product?.url || '',
        shop: raw.product?.shop || '',
        source: raw.product?.source || 'manual',
      },
    }
  }

  /** 后端为数据源：单据 / 日志从 API 拉取，老任务补默认形象 */
  async function loadRuns() {
    const [lg, rs] = await Promise.all([
      feishuApi.getLogs(),
      feishuApi.runs.list({ page: 1, pageSize: 100 }),
    ])
    const { logs } = storeToRefs(configStore)
    logs.value = toList<FeishuLog>(lg).slice(0, 200)
    runs.value = toList<AutomationRun>(rs).map(normalizeRun)

    // 老任务没有形象，补一个默认形象，避免卡片上永远显示「未指定」
    const dft = defaultAvatar()
    if (dft) {
      for (const run of runs.value) {
        if (run.avatarId) continue
        run.avatarId = dft.id
        run.avatarName = dft.name
        run.avatarImage = dft.image
        run.avatarSource = 'library'
      }
    }
  }

  return {
    runs,
    pending,
    activeCount,
    previewRun,
    labelOf,
    beginGenerate,
    approve,
    toggleTarget,
    reject,
    regenerate,
    reopenApproval,
    removeRun,
    cancel,
    markPublished,
    recheck,
    avatarPool,
    setAvatar,
    setAvatarBatch,
    autoBackfillRun,
    loadRuns,
  }
})
