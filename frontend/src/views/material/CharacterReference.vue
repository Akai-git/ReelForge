<script setup lang="ts">
/**
 * 角色参考库：平台二级页面，内容区承载子应用 /pose-costume/。
 *
 * 导航在平台侧栏（角色参考库 ▸ 姿势/服装/人物/收藏/一键生图），
 * 这里只做两件事：把 route.query.view 下发给 iframe；把 iframe 内部的视图变化回写路由。
 * 不用整页跳转，也不刷新 iframe。
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'

const route = useRoute()
const router = useRouter()
const frame = ref<HTMLIFrameElement | null>(null)
const loaded = ref(false)
/** 子应用是独立构建产物，可能没部署/端口不对：10 秒还没 load 就给出可操作提示，而不是一直转圈 */
const slow = ref(false)
let slowTimer: ReturnType<typeof setTimeout> | null = null

const VIEWS = ['pose', 'costume', 'character', 'generated', 'saved', 'studio'] as const

function viewOf(): string {
  const value = String(route.query.view || 'pose')
  return (VIEWS as readonly string[]).includes(value) ? value : 'pose'
}

/** 只在同源窗口之间通信：消息带 type，避免和第三方 iframe 消息混淆 */
function sendView() {
  frame.value?.contentWindow?.postMessage(
    { type: 'pose-costume:set-view', view: viewOf() },
    window.location.origin,
  )
}

function onLoad() {
  loaded.value = true
  slow.value = false
  if (slowTimer) { clearTimeout(slowTimer); slowTimer = null }
  sendView()
}

function reloadFrame() {
  if (!frame.value) return
  loaded.value = false
  slow.value = false
  // 重新赋值 src 才会真正重载（只调 reload 在部分浏览器里会走缓存失败页）
  const src = frame.value.src
  frame.value.src = 'about:blank'
  setTimeout(() => { if (frame.value) frame.value.src = src }, 30)
  if (slowTimer) clearTimeout(slowTimer)
  slowTimer = setTimeout(() => { if (!loaded.value) slow.value = true }, 10_000)
}

function onMessage(event: MessageEvent) {
  if (event.origin !== window.location.origin) return
  const data = (event.data || {}) as { type?: string; view?: string }
  // 子应用挂载完成：补发一次当前分类，避免 load 事件早于 React 监听
  if (data.type === 'pose-costume:ready') {
    sendView()
    return
  }
  if (data.type !== 'pose-costume:view') return
  const view = String(data.view || '')
  if (!(VIEWS as readonly string[]).includes(view) || view === viewOf()) return
  void router.replace({ query: { ...route.query, view } })
}

watch(() => route.query.view, () => sendView())

onMounted(() => {
  window.addEventListener('message', onMessage)
  slowTimer = setTimeout(() => { if (!loaded.value) slow.value = true }, 10_000)
})
onBeforeUnmount(() => {
  window.removeEventListener('message', onMessage)
  if (slowTimer) clearTimeout(slowTimer)
})
</script>

<template>
  <div class="reference-frame-page">
    <div v-if="!loaded" class="reference-frame-loading">
      <p>正在加载角色参考库…</p>
      <template v-if="slow">
        <p class="slow-tip">加载超过 10 秒，子应用可能未部署。</p>
        <el-button size="small" type="primary" @click="reloadFrame">重新加载</el-button>
      </template>
    </div>
    <iframe
      ref="frame"
      class="reference-frame"
      src="/pose-costume/?embed=1"
      title="角色参考库"
      @load="onLoad"
    />
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.reference-frame-page {
  position: relative;
  height: calc(100vh - #{$header-height} - #{$spacing-lg} * 2);
  min-height: 560px;
  overflow: hidden;
  border: 1px solid $border-color;
  border-radius: 10px;
  background: #0a0c10;
}

.reference-frame {
  display: block;
  width: 100%;
  height: 100%;
  border: 0;
  background: #0a0c10;
}

.reference-frame-loading {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  position: absolute;
  inset: 0;
  z-index: 1;
  display: grid;
  place-items: center;
  color: $text-secondary;
  font-size: 13px;
}
.slow-tip {
  max-width: 420px;
  font-size: 12px;
  line-height: 1.6;
  color: $text-secondary;
  text-align: center;
}
</style>
