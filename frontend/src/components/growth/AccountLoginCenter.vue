<script setup lang="ts">
/**
 * 账号登录中心：一个平台一次性登录，采集与发布共用同一份 cookie。
 *
 * 之前的做法是每个平台两条独立登录态（采集扫一次、发布再扫一次），卡片上并排显示
 * 「采集 · 未登录 / 发布 · 未登录」，用户根本分不清自己到底登没登。现在统一成一条：
 *  - 卡片只显示一条「账号」状态；
 *  - 弹窗只有一个登录面板（扫码 / Cookie / 短信），登录一次两处生效；
 *  - 发布侧需要的 storage_state 快照由服务端从采集登录态自动导出，前端不用再点「复用」。
 *
 * 状态以采集侧在线校验为准（`auth status` 能拿到真实登录用户与 cookie 到期时间）；
 * 发布侧快照缺失只在弹窗里作一句提示，不把「采集好好的」显示成「未登录」。
 *
 * 1688 仍是单独一路（只有选品登录，没有采集/发布之分）。
 * TikTok 与视频号已于 2026-12 整块下线，不在卡片墙里出现。
 */
import { computed, onBeforeUnmount, reactive, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { Connection, Loading, Refresh, User } from '@element-plus/icons-vue'
import { growthApi, productsApi } from '@/utils/api'
import { COLLECT_METHODS, LOGIN_CARDS, type LoginCardMeta } from '@/data/loginPlatforms'

const emit = defineEmits<{ (e: 'change'): void }>()

interface UnifiedState {
  logged_in: boolean
  user?: { name?: string; id?: string } | null
  /** 发布侧 cookie 快照是否就绪：仅作提示，不参与登录/未登录判定 */
  publish_ready?: boolean
  publish_hint?: string
  publish_sync_error?: string
}
interface DetailState {
  expiresAt?: string
  checkedAt?: string
}

const state = reactive<Record<string, UnifiedState>>({})
const detail = reactive<Record<string, DetailState>>({})
const claw = ref<any>(null)
const clawHistory = ref<Array<{ at: string; cmd: string; status: string; errorCode?: string }>>([])
const serviceError = ref('')
const loadingAll = ref(false)
const checking = ref('')
const syncing = ref('')

const cards = LOGIN_CARDS

const clawOn = computed(() => Boolean(claw.value?.available))

function errorText(error: any): string {
  return String(error?.response?.data?.message || error?.message || '')
}

function fmt(ts?: string | null): string {
  if (!ts) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return String(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function loggedIn(card: LoginCardMeta): boolean {
  if (card.id === '1688') return clawOn.value
  return Boolean(state[card.id]?.logged_in)
}

/** 卡片上的状态文案：1688 归到「选品」，其余统一叫「账号」 */
function stateText(card: LoginCardMeta): string {
  return loggedIn(card) ? '已登录' : '未登录'
}

/* ============ 状态读取 ============ */

function applyInfo(res: any) {
  for (const c of (res?.cards || [])) {
    const id = String(c?.id || '')
    if (!id) continue
    state[id] = {
      ...(state[id] || { logged_in: false }),
      logged_in: Boolean(c.logged_in),
      user: c.user || null,
      publish_ready: Boolean(c.publish_ready),
      publish_hint: String(c.publish_hint || ''),
      publish_sync_error: String(c.publish_sync_error || ''),
    }
  }
  // 单个服务掉线不影响已拿到的状态，只作内联提示
  const notes = [
    res?.collectError ? `采集内核：${res.collectError}` : '',
    res?.publishError ? `发布服务：${res.publishError}` : '',
  ].filter(Boolean)
  serviceError.value = notes.join('；')
}

async function loadAll(notify = false) {
  loadingAll.value = true
  try {
    applyInfo(await growthApi.unifiedLoginInfo())
  } catch (error) {
    serviceError.value = errorText(error) || '登录服务暂不可用'
  } finally {
    loadingAll.value = false
  }
  void loadClaw()
  if (notify) ElMessage.success('登录状态已刷新')
}

async function loadClaw() {
  try {
    claw.value = await productsApi.claw1688.status()
  } catch (error) {
    claw.value = null
    console.warn('[account-login] 1688 环境探测失败：', error)
  }
}

/** 刷新一张卡（其实是全量刷新，接口一次回所有平台）：在线校验，返回是否已登录 */
async function probe(card: LoginCardMeta, silent = true): Promise<boolean> {
  if (card.id === '1688') return probeClaw(silent)
  applyInfo(await growthApi.unifiedLoginInfo())
  const ok = Boolean(state[card.id]?.logged_in)
  if (!silent) {
    ElMessage[ok ? 'success' : 'warning'](
      ok
        ? `${card.label} 登录有效${detail[card.id]?.expiresAt ? `，有效期至 ${detail[card.id]?.expiresAt}` : ''}`
        : `${card.label} 未登录或登录态已过期，请重新扫码`,
    )
  }
  void checkDetail(card)
  return ok
}

/** 采集侧的登录态接口能给出 cookie 到期时间，单独取一次补到弹窗上 */
async function checkDetail(card: LoginCardMeta) {
  if (!card.collectId) return
  try {
    const res: any = await growthApi.loginStatus(card.collectId)
    const data = res?.data || res || {}
    detail[card.id] = {
      expiresAt: data.expires_at ? fmt(data.expires_at) : '',
      checkedAt: new Date().toISOString(),
    }
  } catch {
    /* 单平台探测失败不覆盖卡片结论，统一接口已经给了登录态 */
  }
}

async function probeClaw(silent = true): Promise<boolean> {
  await loadClaw()
  const ok = Boolean(claw.value?.available)
  if (!silent) {
    ElMessage[ok ? 'success' : 'warning'](
      ok ? `1688 登录有效${clawProfileText()}` : (claw.value?.message || '1688 未登录或登录态已过期'),
    )
  }
  return ok
}

/** 发布侧快照还没同步过来时的手动兜底：正常情况服务端在状态读取时已自动导出 */
async function syncPublishNow(card: LoginCardMeta) {
  if (syncing.value) return
  syncing.value = card.id
  try {
    const res: any = await growthApi.unifiedLoginSync(card.id)
    ElMessage.success(Number(res?.cookies || 0)
      ? `已同步 ${Number(res.cookies)} 条 cookie，发布可以直接用`
      : '发布侧登录态已同步')
    await loadAll()
  } catch (error: any) {
    ElMessage.error(errorText(error) || '同步失败：请重新登录一次')
  } finally {
    syncing.value = ''
  }
}

function clawProfileText(): string {
  const who = (claw.value?.profiles || [])
    .filter((p: any) => p.loggedIn)
    .map((p: any) => p.nick || p.name)
    .join(' / ')
  return who ? ` · ${who}` : ''
}

/* ============ 弹窗与表单 ============ */

const dlgOpen = ref(false)
const activeId = ref('')
const panel = ref<'account' | 'claw'>('account')
const method = ref<'qrcode' | 'cookie' | 'sms'>('qrcode')
const cookieText = ref('')
const cookieResult = ref('')
const smsPhone = ref('')
const smsCode = ref('')
const smsSent = ref(false)
const busy = ref(false)
const clawProfile = ref('default')

const active = computed(() => cards.find((c) => c.id === activeId.value))
const activeMethods = computed(() => {
  const id = active.value?.collectId
  return (id && COLLECT_METHODS[id]) || ['qrcode', 'cookie']
})
const activeState = computed(() => (active.value ? state[active.value.id] : null))
/** 登录有效但发布侧快照还没就绪：只在弹窗里作一句提示，不影响卡片 */
const publishPending = computed(() =>
  Boolean(active.value && active.value.id !== '1688' && activeState.value?.logged_in && !activeState.value?.publish_ready),
)

function openCard(card: LoginCardMeta) {
  activeId.value = card.id
  panel.value = card.id === '1688' ? 'claw' : 'account'
  method.value = (activeMethods.value[0] as any) || 'cookie'
  resetWork()
  dlgOpen.value = true
  // 打开就静默校验一次，省掉用户先点「检查」这一步
  if (panel.value === 'claw') {
    void probeClaw(true)
    void loadClawHistory()
  } else {
    probe(card).catch(() => {})
  }
  // 还没登录就直接把二维码拉出来，用户点开卡片就能扫（已登录的只显示状态，不白起进程）
  autoStartQr(card)
}

function autoStartQr(card: LoginCardMeta) {
  if (card.collectId && !loggedIn(card) && activeMethods.value.includes('qrcode')) {
    void startQr(card)
  }
}

function resetWork() {
  stopPoll()
  qr.src = ''
  qr.busy = false
  qr.hint = ''
  qr.retry = 0
  cookieText.value = ''
  cookieResult.value = ''
  smsPhone.value = ''
  smsCode.value = ''
  smsSent.value = false
}

function switchMethod(m: 'qrcode' | 'cookie' | 'sms') {
  method.value = m
  stopPoll()
  qr.src = ''
  qr.busy = false
  qr.hint = ''
  cookieResult.value = ''
}

/** 1688 的二维码图片地址（CLI 落盘的 PNG，过期会被重写，所以每次都要带时间戳读） */
const CLAW_QR = '/api/products/1688/login/qr'

/* ============ 二维码 ============ */

const qr = reactive({ src: '', busy: false, hint: '', retry: 0 })
let pollTimer: ReturnType<typeof setInterval> | null = null
let retryTimer: ReturnType<typeof setTimeout> | null = null

function stopPoll() {
  if (pollTimer) clearInterval(pollTimer)
  if (retryTimer) clearTimeout(retryTimer)
  pollTimer = null
  retryTimer = null
  qr.busy = false
}

onBeforeUnmount(stopPoll)

/** 二维码还没落盘时（CLI/浏览器启动有延迟）自动重试读图，别让用户对着空白点刷新 */
function onQrError() {
  qr.retry += 1
  if (qr.retry > 20) {
    qr.hint = '二维码未生成，请刷新重试'
    return
  }
  if (retryTimer) clearTimeout(retryTimer)
  retryTimer = setTimeout(() => {
    retryTimer = null
    qr.src = withStamp(qr.src)
  }, 1500)
}

function withStamp(url: string): string {
  if (!url) return url
  const base = url.split(/[?&]t=/)[0]
  return `${base}${base.includes('?') ? '&' : '?'}t=${Date.now()}`
}

function startPoll(card: LoginCardMeta) {
  if (pollTimer) clearInterval(pollTimer)
  const deadline = Date.now() + 5 * 60 * 1000
  pollTimer = setInterval(async () => {
    if (Date.now() > deadline) {
      stopPoll()
      qr.hint = '等待扫码超时，请刷新重试'
      return
    }
    try {
      // 1688 的二维码是 CLI 落盘的 PNG，过期会换文件，轮询时顺带重读
      if (panel.value === 'claw' && qr.src) qr.src = withStamp(qr.src)
      const ok = panel.value === 'claw' ? await probeClaw(true) : await probe(card)
      if (ok) {
        stopPoll()
        qr.src = ''
        qr.hint = ''
        ElMessage.success(`${card.label} 登录成功：采集与发布都已生效`)
        emit('change')
      }
    } catch { /* 轮询期间服务抖动忽略，等下一轮 */ }
  }, panel.value === 'claw' ? 3000 : 2500)
}

/** 扫码登录：后端会阻塞到二维码落盘（最多 60s），期间按钮保持 loading */
async function startQr(card: LoginCardMeta) {
  if (!card.collectId || busy.value) return
  busy.value = true
  qr.src = ''
  qr.retry = 0
  qr.hint = '正在生成二维码…'
  try {
    const res: any = await growthApi.loginStart({ platform: card.collectId, method: 'qrcode' })
    if (res?.mode === 'success') {
      await probe(card, false)
      emit('change')
      return
    }
    qr.src = withStamp(growthApi.qrcodeUrl(card.collectId))
    qr.hint = '请用对应 App 扫码；过期后刷新'
    qr.busy = true
    startPoll(card)
  } catch (error: any) {
    // 409：已有一次扫码在进行（用户连点或刚关掉弹窗又打开）——直接把现有二维码读出来
    const msg = errorText(error)
    if (msg.includes('进行中')) {
      qr.src = withStamp(growthApi.qrcodeUrl(card.collectId))
      qr.hint = '已有一张二维码在等待扫码'
      qr.busy = true
      startPoll(card)
    } else {
      qr.hint = msg || '二维码生成失败'
    }
  } finally {
    busy.value = false
  }
}

async function startClawQr(refresh = false) {
  if (busy.value) return
  busy.value = true
  qr.src = ''
  qr.retry = 0
  try {
    const task: any = await productsApi.claw1688.login({ profile: clawProfile.value || 'default', force: true, refresh })
    qr.hint = task?.id ? '二维码生成中，约 3~10 秒' : '登录任务已提交'
    qr.src = CLAW_QR
    qr.busy = true
    startPoll(cards.find((c) => c.id === '1688')!)
  } catch (error: any) {
    qr.hint = errorText(error) || '扫码登录启动失败'
  } finally {
    busy.value = false
  }
}

/** 刷新二维码：重读图片文件（各家都会在换码时重写同一个 PNG），不重复起登录流程 */
function refreshQr() {
  const card = active.value
  if (!card) return
  qr.retry = 0
  if (panel.value === 'claw') {
    // 1688 的一分钟就失效，且上游不会自己换码 —— 必须让后端重开一次
    void startClawQr(true)
    return
  }
  qr.src = withStamp(growthApi.qrcodeUrl(card.collectId || ''))
  qr.hint = '已重新读取；如提示失效，等十几秒再刷新'
}

/* ============ Cookie / 短信 ============ */

async function saveCookie(card: LoginCardMeta) {
  if (!card.collectId) return
  if (!cookieText.value.trim()) {
    ElMessage.warning('请粘贴浏览器里的 Cookie')
    return
  }
  busy.value = true
  cookieResult.value = ''
  try {
    await growthApi.loginStart({ platform: card.collectId, method: 'cookie', cookie: cookieText.value.trim() })
    // 保存后立刻在线校验一次：cookie 存下来不等于没过期
    const ok = await probe(card)
    cookieResult.value = ok
      ? '已验证：Cookie 有效，采集与发布都可以用'
      : 'Cookie 已保存，但校验没通过：可能已过期、或粘的不是这个平台的 Cookie'
    if (ok) {
      cookieText.value = ''
      emit('change')
      ElMessage.success(`${card.label} 登录成功`)
    } else {
      ElMessage.warning(cookieResult.value)
    }
  } catch (error: any) {
    cookieResult.value = errorText(error) || '保存失败'
  } finally {
    busy.value = false
  }
}

async function sendSms(card: LoginCardMeta) {
  if (!card.collectId) return
  if (!/^1\d{10}$/.test(smsPhone.value.trim())) {
    ElMessage.warning('请输入 11 位手机号')
    return
  }
  busy.value = true
  try {
    await growthApi.loginStart({ platform: card.collectId, method: 'sms', phone: smsPhone.value.trim() })
    smsSent.value = true
    ElMessage.success('验证码已发送，10 分钟内有效')
  } catch (error: any) {
    ElMessage.error(errorText(error) || '发送失败')
  } finally {
    busy.value = false
  }
}

async function verifySms(card: LoginCardMeta) {
  if (!card.collectId) return
  if (!smsCode.value.trim()) {
    ElMessage.warning('请输入短信验证码')
    return
  }
  busy.value = true
  try {
    await growthApi.loginVerify({ platform: card.collectId, code: smsCode.value.trim() })
    smsCode.value = ''
    smsSent.value = false
    await probe(card, false)
    emit('change')
  } catch (error: any) {
    ElMessage.error(errorText(error) || '验证失败')
  } finally {
    busy.value = false
  }
}

/* ============ 退出 / 检查 ============ */

async function logout() {
  const card = active.value
  if (!card || panel.value === 'claw') return
  busy.value = true
  try {
    await growthApi.unifiedLoginLogout(card.id)
    ElMessage.success(`${card.label} 已退出登录（采集与发布同时失效）`)
    stopPoll()
    qr.src = ''
    detail[card.id] = {}
    await probe(card)
    emit('change')
  } catch (error: any) {
    ElMessage.error(errorText(error) || '退出失败')
  } finally {
    busy.value = false
  }
}

async function checkNow() {
  const card = active.value
  if (!card || checking.value) return
  checking.value = card.id
  try {
    if (panel.value === 'claw') await probeClaw(false)
    else {
      await probe(card, false)
      await checkDetail(card)
    }
  } catch (error: any) {
    ElMessage.error(errorText(error) || '检查失败')
  } finally {
    checking.value = ''
  }
}

async function loadClawHistory() {
  try {
    const res: any = await productsApi.claw1688.history({ limit: 5 })
    clawHistory.value = res?.events || []
  } catch {
    clawHistory.value = []
  }
}

void loadAll()
</script>

<template>
  <section id="account-login" class="panel account-center">
    <div class="section-head">
      <div>
        <div class="section-title"><el-icon><User /></el-icon>账号登录</div>
        <p class="section-sub">登录一次，采集与发布共用。</p>
      </div>
      <el-button size="small" text :loading="loadingAll" @click="loadAll(true)">
        <el-icon><Refresh /></el-icon>刷新状态
      </el-button>
    </div>

    <el-alert v-if="serviceError" type="warning" :closable="false" show-icon class="svc-alert">
      <template #title>登录服务未完全就绪</template>
      <p>{{ serviceError }}</p>
      <p>采集内核与发布服务由 <code>./start.sh</code> 安装依赖后启动。</p>
    </el-alert>

    <div class="card-grid">
      <div v-for="card in cards" :key="card.id" class="lg-card" @click="openCard(card)">
        <div class="lg-top">
          <span class="lg-avatar" :style="{ background: card.color }" :class="{ compact: card.short.length > 2 }">{{ card.short }}</span>
          <div class="lg-info">
            <div class="lg-name">
              {{ card.label }}
              <span v-if="card.tag" class="lg-tag">{{ card.tag }}</span>
            </div>
            <span class="lg-note">{{ card.note }}</span>
          </div>
        </div>
        <div class="lg-states">
          <span class="lg-state">
            <i class="dot" :class="loggedIn(card) ? 'on' : 'off'" />
            {{ card.id === '1688' ? '选品' : '账号' }} · {{ stateText(card) }}
          </span>
        </div>
        <button class="lg-btn">管理登录</button>
      </div>
    </div>

    <el-dialog
      v-model="dlgOpen"
      :title="active ? `${active.label} · 账号登录` : '账号登录'"
      width="600px"
      append-to-body
      destroy-on-close
      @closed="stopPoll"
    >
      <template v-if="active">
        <div class="dlg-state">
          <div class="dlg-state-main">
            <div class="dlg-state-title">
              <template v-if="panel === 'claw'">
                1688 选品登录
                <el-tag :type="clawOn ? 'success' : 'info'" size="small">{{ clawOn ? '已登录' : '未登录' }}</el-tag>
              </template>
              <template v-else>
                登录账号
                <el-tag :type="activeState?.logged_in ? 'success' : 'info'" size="small">
                  {{ activeState?.logged_in ? '已登录' : '未登录' }}
                </el-tag>
              </template>
            </div>
            <div class="dlg-state-sub">
              <template v-if="panel === 'claw'">
                {{ claw?.available ? `登录有效${clawProfileText()}` : (claw && !claw.built ? '采集组件未安装' : '未登录：扫码后才能按链接抓商品详情') }}
              </template>
              <template v-else-if="activeState?.logged_in">
                {{ activeState?.user?.name || '已登录' }}{{ detail[active.id]?.expiresAt ? ` · 有效期至 ${detail[active.id].expiresAt}` : '' }}
              </template>
              <template v-else>
                未登录或登录态已过期
              </template>
            </div>
          </div>
          <el-button size="small" :icon="Connection" :loading="checking === active.id" @click="checkNow">
            检查状态
          </el-button>
        </div>

        <!-- 登录有效但发布侧快照没导出：服务端已自动补，失败才需要手动重试 -->
        <p v-if="publishPending" class="dlg-warn">
          发布侧登录态未同步；采集侧仍有效。
          <el-button size="small" text type="primary" :loading="syncing === active.id" @click="syncPublishNow(active)">
            立即同步
          </el-button>
          <span v-if="activeState?.publish_sync_error" class="dlg-hint-inline">{{ activeState.publish_sync_error }}</span>
          <span v-else-if="activeState?.publish_hint" class="dlg-hint-inline">{{ activeState.publish_hint }}</span>
        </p>

        <!-- available=false 有两种原因：环境坏了（要装浏览器）或单纯没登录（扫码就行）。
             只有前者才值得报警，没登录还给警告等于把用户劝走。 -->
        <p v-if="panel === 'claw' && claw && !claw.built" class="dlg-warn">
          采集组件未安装：{{ claw.message }}
          <br />
          在后端执行 <code>npx playwright install chromium</code>（或安装本机 Chrome）后再扫码。
        </p>
        <p v-else-if="panel === 'claw' && claw && claw.loggedIn && !claw.available" class="dlg-warn">
          环境异常：{{ claw.message }}
        </p>
        <p v-if="panel === 'claw' && claw && !claw.available && claw.hint" class="dlg-hint-line">{{ claw.hint }}</p>

        <!-- 统一登录：扫码 / Cookie / 短信，登录一次采集与发布同时生效 -->
        <template v-if="panel === 'account'">
          <div class="method-switch">
            <button
              v-for="m in activeMethods"
              :key="m"
              :class="['method-btn', { active: method === m }]"
              @click="switchMethod(m as any)"
            >
              {{ m === 'qrcode' ? '扫码登录' : m === 'cookie' ? 'Cookie 登录' : '短信登录' }}
            </button>
          </div>

          <div v-if="method === 'qrcode'" class="qr-area">
            <div class="qr-box">
              <img v-if="qr.src" :src="qr.src" alt="登录二维码" class="qr-img" @error="onQrError" />
              <div v-else class="qr-placeholder">
                <el-icon :class="{ 'is-loading': qr.busy }"><Loading /></el-icon>
                <span>{{ qr.busy ? '二维码生成中…' : '点下方按钮获取二维码' }}</span>
              </div>
            </div>
            <div class="qr-side">
              <p class="qr-tip">用{{ active.label }} App 扫码，页面会自动检测结果。</p>
              <div class="qr-actions">
                <el-button type="primary" size="small" :loading="busy || qr.busy" @click="startQr(active)">
                  {{ qr.src ? '重新生成' : '获取二维码' }}
                </el-button>
                <el-button size="small" :disabled="!qr.src" @click="refreshQr">刷新二维码</el-button>
                <el-button size="small" text @click="checkNow">检查是否过期</el-button>
              </div>
              <p v-if="qr.hint" class="qr-hint">{{ qr.hint }}</p>
            </div>
          </div>

          <div v-else-if="method === 'cookie'" class="cookie-area">
            <el-input
              v-model="cookieText"
              type="textarea"
              :rows="3"
              placeholder="粘贴浏览器开发者工具里请求头的 Cookie 字符串"
            />
            <div class="cookie-actions">
              <el-button type="primary" size="small" :loading="busy" @click="saveCookie(active)">保存并检查</el-button>
              <span class="qr-hint">保存后立即校验登录态。</span>
            </div>
            <p v-if="cookieResult" class="cookie-result">{{ cookieResult }}</p>
          </div>

          <div v-else class="sms-area">
            <div class="sms-row">
              <el-input v-model="smsPhone" size="small" placeholder="手机号" class="sms-input" />
              <el-button size="small" :loading="busy" @click="sendSms(active)">发送验证码</el-button>
            </div>
            <div v-if="smsSent" class="sms-row">
              <el-input v-model="smsCode" size="small" placeholder="短信验证码" class="sms-input" />
              <el-button size="small" type="primary" :loading="busy" @click="verifySms(active)">验证登录</el-button>
            </div>
          </div>

          <p v-if="activeState?.logged_in" class="dlg-note">登录态仅存本机。</p>
        </template>

        <!-- 1688 -->
        <template v-else>
          <div class="qr-area">
            <div class="qr-box">
              <img v-if="qr.src" :src="qr.src" alt="1688 登录二维码" class="qr-img" @error="onQrError" />
              <div v-else class="qr-placeholder">
                <el-icon :class="{ 'is-loading': qr.busy }"><Loading /></el-icon>
                <span>{{ qr.busy ? '正在生成二维码…' : '点下方按钮获取二维码' }}</span>
              </div>
            </div>
            <div class="qr-side">
              <p class="qr-tip">用 1688 / 淘宝 App 扫码；失效后点「刷新二维码」。</p>
              <div class="qr-actions">
                <el-button
                  type="primary"
                  size="small"
                  :loading="busy || qr.busy"
                  :disabled="Boolean(claw && !claw.available && !claw.built)"
                  @click="startClawQr(false)"
                >
                  {{ qr.src ? '重新生成' : '扫码登录' }}
                </el-button>
                <el-button size="small" :loading="busy" @click="refreshQr">刷新二维码</el-button>
                <el-button size="small" text @click="checkNow">检查是否过期</el-button>
              </div>
              <p v-if="qr.hint" class="qr-hint">{{ qr.hint }}</p>
            </div>
          </div>

          <details v-if="clawHistory.length" class="claw-log">
            <summary>最近采集记录</summary>
            <div v-for="(h, i) in clawHistory" :key="i" class="log-row">
              <span :class="['log-dot', h.status]" />
              <span>{{ h.cmd }}</span>
              <span class="log-time">{{ (h.at || '').replace('T', ' ').slice(0, 19) }}</span>
              <span v-if="h.errorCode" class="log-err">{{ h.errorCode }}</span>
            </div>
          </details>

          <p class="dlg-note">登录态仅存本机；选品用 1688 导出 Excel 导入。</p>
        </template>
      </template>

      <template #footer>
        <div class="dlg-footer">
          <el-button
            v-if="panel === 'account' && activeState?.logged_in"
            size="small"
            text
            type="danger"
            :loading="busy"
            @click="logout()"
          >
            退出登录
          </el-button>
          <el-button size="small" @click="dlgOpen = false">关闭</el-button>
        </div>
      </template>
    </el-dialog>
  </section>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.account-center { padding: $spacing-lg; margin-bottom: $spacing-lg; }
.section-head {
  display: flex; align-items: flex-start; justify-content: space-between; gap: $spacing-md;
  margin-bottom: $spacing-md;
}
.section-sub { margin: 4px 0 0; font-size: 12px; color: $text-disabled; }
.svc-alert { margin-bottom: $spacing-md; font-size: 12px; p { margin: 2px 0; } }

.card-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(158px, 1fr));
  gap: $spacing-md;
}

.lg-card {
  display: flex; flex-direction: column; gap: $spacing-sm;
  padding: $spacing-md; border: 1px solid $border-color; border-radius: $radius-lg;
  background: $bg-card; cursor: pointer; transition: all $transition-fast;
  &:hover { border-color: rgba(var(--app-primary-rgb), 0.5); transform: translateY(-1px); }
}
.lg-top { display: flex; align-items: center; gap: $spacing-sm; }
.lg-avatar {
  display: inline-flex; align-items: center; justify-content: center;
  width: 34px; height: 34px; border-radius: 10px; flex-shrink: 0;
  color: #fff; font-size: 14px; font-weight: 600;
  /* 1688 这种四字符缩写按原字号会撑破方块，压小一点 */
  &.compact { font-size: 10px; letter-spacing: -0.5px; }
}
.lg-info { min-width: 0; }
.lg-name {
  display: flex; align-items: center; gap: 6px; white-space: nowrap;
  font-size: $font-size-sm; font-weight: $font-weight-semibold; color: $text-primary;
}
.lg-tag {
  flex-shrink: 0; padding: 0 5px; border-radius: 4px; font-size: 10px; font-weight: 400; white-space: nowrap;
  color: $warning-color; background: rgba(234, 179, 8, 0.12); border: 1px solid rgba(234, 179, 8, 0.3);
}
.lg-note {
  display: block; margin-top: 2px; font-size: 11px; color: $text-disabled;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}

.lg-states { display: flex; flex-direction: column; gap: 4px; }
.lg-state { display: flex; align-items: center; gap: 6px; font-size: 11px; color: $text-secondary; }
.dot {
  width: 7px; height: 7px; border-radius: 50%; background: $text-disabled; flex-shrink: 0;
  &.on { background: #22c55e; }
  &.off { background: rgba(148, 163, 184, 0.55); }
  &.na { background: transparent; border: 1px dashed rgba(148, 163, 184, 0.5); }
}

.lg-btn {
  margin-top: 2px; padding: 6px 0; width: 100%;
  border: 1px solid rgba(var(--app-primary-rgb), 0.35); border-radius: $radius-md;
  background: rgba(var(--app-primary-rgb), 0.08); color: $primary-light;
  font-size: 12px; cursor: pointer; transition: all $transition-fast;
  &:hover { background: rgba(var(--app-primary-rgb), 0.16); }
}

.dlg-state {
  display: flex; align-items: center; justify-content: space-between; gap: $spacing-md;
  padding: 10px 12px; margin-bottom: $spacing-md;
  border: 1px solid $border-color; border-radius: $radius-md; background: $bg-elevated;
}
.dlg-state-main { min-width: 0; }
.dlg-state-title { display: flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 600; }
.dlg-state-sub { margin-top: 3px; font-size: 12px; color: $text-secondary; }
.dlg-warn {
  margin: 0 0 $spacing-md; padding: 8px 10px; font-size: 12px; line-height: 1.7;
  border-radius: $radius-md; border: 1px solid rgba(234, 179, 8, 0.35); color: $text-secondary;
  code { padding: 1px 4px; border-radius: 3px; background: rgba(255, 255, 255, 0.08); }
}
.dlg-hint-line { margin: 0 0 $spacing-md; font-size: 11px; line-height: 1.7; color: $text-disabled; }
.dlg-hint-inline { display: block; margin-top: 2px; font-size: 11px; color: $text-disabled; }

.method-switch { display: flex; gap: 6px; margin-bottom: $spacing-md; }
.method-btn {
  padding: 5px 12px; border-radius: $radius-md; cursor: pointer; font-size: 12px;
  border: 1px solid $border-color; background: transparent; color: $text-secondary;
  &.active { border-color: rgba(var(--app-primary-rgb), 0.5); color: $primary-light; background: rgba(var(--app-primary-rgb), 0.12); }
}

.qr-area {
  display: flex; gap: $spacing-lg; align-items: flex-start;
  padding: 12px; border: 1px dashed $border-color; border-radius: $radius-lg; background: $bg-card;
}
.qr-box { flex-shrink: 0; }
.qr-img {
  width: 172px; height: 172px; object-fit: contain; padding: 6px;
  background: #fff; border-radius: $radius-md; border: 1px solid $border-color;
}
.qr-placeholder {
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px;
  width: 172px; height: 172px; font-size: 12px; color: $text-secondary;
  border: 1px dashed $border-color; border-radius: $radius-md; background: $bg-elevated;
  .el-icon { font-size: 20px; }
}
.qr-side { min-width: 0; }
.qr-tip { margin: 0 0 8px; font-size: 12px; line-height: 1.7; color: $text-secondary; }
.qr-actions { display: flex; flex-wrap: wrap; gap: 6px; }
.qr-hint { margin: 8px 0 0; font-size: 11px; line-height: 1.6; color: $text-disabled; }

.cookie-area { display: flex; flex-direction: column; gap: 8px; }
.cookie-actions { display: flex; align-items: center; gap: $spacing-sm; }
.cookie-result { margin: 0; font-size: 12px; color: $text-secondary; }

.sms-area { display: flex; flex-direction: column; gap: $spacing-sm; }
.sms-row { display: flex; gap: $spacing-sm; }
.sms-input { width: 180px; }

.dlg-note { margin: $spacing-md 0 0; font-size: 11px; line-height: 1.7; color: $text-disabled; }
.dlg-footer { display: flex; align-items: center; justify-content: space-between; }

.claw-log {
  margin-top: $spacing-sm; font-size: 12px;
  summary { cursor: pointer; color: $text-secondary; }
}
.log-row {
  display: flex; align-items: center; gap: 10px; padding: 4px 0;
  border-bottom: 1px dashed $border-color;
}
.log-dot {
  width: 6px; height: 6px; border-radius: 50%; background: $text-disabled;
  &.ok { background: #22c55e; }
  &.error { background: #ef4444; }
}
.log-time { color: $text-secondary; }
.log-err { color: #ef4444; }
</style>
