<script setup lang="ts">
import { computed, ref, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import {
  Moon,
  Sunny,
  Menu,
  Search,
  Tickets,
  Right,
  UserFilled,
  Bell,
  CircleCheck,
  Warning,
  CircleClose,
  InfoFilled,
} from '@element-plus/icons-vue'
import { useAppStore, useTaskStore, useAuthStore, useUserStore } from '@/stores'
import { formatRelativeTime } from '@/utils/helpers'

const props = withDefaults(
  defineProps<{
    mobile?: boolean
  }>(),
  { mobile: false },
)

const router = useRouter()
const route = useRoute()
const appStore = useAppStore()
const taskStore = useTaskStore()
const authStore = useAuthStore()
const userStore = useUserStore()

/* ============ 通知中心 ============ */
const notifyOpen = ref(false)
const recentNotifications = computed(() => userStore.notifications.slice(0, 8))
const notifyIcon = (type: string) => {
  if (type === 'error') return CircleClose
  if (type === 'warning') return Warning
  if (type === 'success') return CircleCheck
  return InfoFilled
}
function openNotification(item: { id: string }) {
  userStore.markRead(item.id)
  notifyOpen.value = false
  void router.push('/task-center')
}
function markAllNotificationsRead() {
  userStore.markAllRead()
}

function onUserCommand(command: string) {
  if (command === 'logout') {
    void authStore.logout()
    taskStore.disconnectWebSocket()
    void router.replace('/login')
  }
}

const pageTitles: Record<string, string> = {
  '/dashboard': '工作台',
  '/video-studio': '视频工坊',
  '/products': '商品库',
  '/voice-library': '音色库',
  '/character-reference': '角色参考库',
  '/pose-costume/': '角色参考库',
  '/viral-video': '爆款视频',
  '/ab-test': '测款实验室',
  '/publish-center': '分发中心',
  '/feishu-bot': '飞书机器人',
  '/task-center': '任务中心',
  '/settings': '设置',
}

const currentPageTitle = computed(
  () => (route.meta?.title as string) || pageTitles[route.path] || 'ReelForge',
)

const isDark = ref(document.documentElement.classList.contains('dark'))

function toggleTheme() {
  isDark.value = !isDark.value
  document.documentElement.classList.toggle('dark', isDark.value)
  try {
    localStorage.setItem('theme', isDark.value ? 'dark' : 'light')
  } catch {
    // 隐私模式下写不进去也不影响当前会话的主题切换
  }
}

function toggleMobileMenu() {
  appStore.setSidebarCollapsed(!appStore.sidebarCollapsed)
}

/* ============ 命令面板 ============ */
const paletteOpen = ref(false)
const query = ref('')
const activeIndex = ref(0)
const searchInputRef = ref<HTMLInputElement | null>(null)

interface Command {
  label: string
  hint: string
  group: string
  run: () => void
}

const commands = computed<Command[]>(() => {
  const nav = Object.entries(pageTitles).map(([path, label]) => ({
    label,
    hint: path,
    group: '页面',
    run: () => router.push(path),
  }))
  const actions: Command[] = [
    { label: '新建视频复刻', hint: '粘贴爆款链接', group: '操作', run: () => router.push('/video-studio?mode=clone') },
    { label: '新建视频创作', hint: '商品链接 / 商品图', group: '操作', run: () => router.push('/video-studio?mode=create') },
    { label: '新建漫剧带货', hint: '商品库选品后生成漫剧', group: '操作', run: () => router.push('/video-studio?mode=comic') },
    { label: '添加商品', hint: '建立 SKU 档案', group: '操作', run: () => router.push('/products') },
    { label: '配置大模型', hint: '视频 / 语言 / 语音', group: '操作', run: () => router.push('/settings') },
  ]
  return [...nav, ...actions]
})

const filteredCommands = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return commands.value.slice(0, 8)
  return commands.value
    .filter((c) => `${c.label} ${c.hint} ${c.group}`.toLowerCase().includes(q))
    .slice(0, 10)
})

function openPalette() {
  paletteOpen.value = true
  query.value = ''
  activeIndex.value = 0
}

function runCommand(cmd?: Command) {
  const target = cmd || filteredCommands.value[activeIndex.value]
  if (!target) return
  paletteOpen.value = false
  target.run()
}

function onKeydown(e: KeyboardEvent) {
  const isMeta = e.metaKey || e.ctrlKey
  if (isMeta && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    if (paletteOpen.value) paletteOpen.value = false
    else openPalette()
    return
  }
  if (!paletteOpen.value) return
  if (e.key === 'Escape') {
    paletteOpen.value = false
  } else if (e.key === 'ArrowDown') {
    e.preventDefault()
    activeIndex.value = Math.min(activeIndex.value + 1, filteredCommands.value.length - 1)
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    activeIndex.value = Math.max(activeIndex.value - 1, 0)
  } else if (e.key === 'Enter') {
    e.preventDefault()
    runCommand()
  }
}

watch(query, () => { activeIndex.value = 0 })

// 面板是 v-if 动态挂载的，autofocus 不会生效；等 DOM 出现后手动聚焦输入框
watch(paletteOpen, async (open) => {
  if (!open) return
  await nextTick()
  searchInputRef.value?.focus()
})

onMounted(() => window.addEventListener('keydown', onKeydown))
onUnmounted(() => window.removeEventListener('keydown', onKeydown))
</script>

<template>
  <header class="topbar" :class="{ mobile: props.mobile }">
    <div class="topbar-left">
      <button v-if="props.mobile" class="icon-btn" @click="toggleMobileMenu">
        <el-icon><Menu /></el-icon>
      </button>
      <div class="crumb">
        <span class="crumb-root">ReelForge</span>
        <el-icon class="crumb-sep"><Right /></el-icon>
        <span class="crumb-current">{{ currentPageTitle }}</span>
      </div>
    </div>

    <button class="search-trigger" @click="openPalette">
      <el-icon><Search /></el-icon>
      <span class="search-placeholder">搜索页面、功能或操作</span>
      <kbd class="search-kbd">⌘K</kbd>
    </button>

    <div class="topbar-right">
      <button class="status-pill" :class="{ busy: taskStore.activeTaskCount > 0 }" @click="router.push('/task-center')">
        <span :class="['status-dot', taskStore.activeTaskCount > 0 ? 'running' : 'ok']" />
        <span class="status-text">
          {{ taskStore.activeTaskCount > 0 ? `${taskStore.activeTaskCount} 个任务运行中` : '队列空闲' }}
        </span>
        <el-icon class="status-icon"><Tickets /></el-icon>
      </button>

      <el-popover
        v-model:visible="notifyOpen"
        trigger="click"
        placement="bottom-end"
        :width="340"
        popper-class="notify-pop"
      >
        <template #reference>
          <button class="icon-btn notify-btn" :title="userStore.unreadCount ? `${userStore.unreadCount} 条未读通知` : '通知'">
            <el-icon><Bell /></el-icon>
            <span v-if="userStore.unreadCount" class="notify-badge">
              {{ userStore.unreadCount > 99 ? '99+' : userStore.unreadCount }}
            </span>
          </button>
        </template>
        <div class="notify-panel">
          <div class="notify-head">
            <strong>通知</strong>
            <button v-if="userStore.unreadCount" class="notify-link" @click="markAllNotificationsRead">全部已读</button>
          </div>
          <div v-if="!recentNotifications.length" class="notify-empty">
            暂无通知。任务失败、后台异常会在这里提醒。
            <br />
            <button class="notify-link" @click="router.push('/settings#notify'); notifyOpen = false">
              配置飞书通知 →
            </button>
          </div>
          <button
            v-for="n in recentNotifications"
            :key="n.id"
            :class="['notify-item', { unread: !n.read }]"
            @click="openNotification(n)"
          >
            <el-icon :class="['notify-icon', n.type]"><component :is="notifyIcon(n.type)" /></el-icon>
            <span class="notify-body">
              <span class="notify-msg">{{ n.message }}</span>
              <span class="notify-time">{{ formatRelativeTime(new Date(n.at)) }}</span>
            </span>
          </button>
          <div class="notify-foot">
            <button class="notify-link" @click="router.push('/task-center'); notifyOpen = false">去任务中心</button>
            <button class="notify-link muted" @click="router.push('/settings#notify'); notifyOpen = false">通知设置</button>
            <button
              v-if="userStore.notifications.length"
              class="notify-link muted"
              @click="userStore.clearNotifications()"
            >
              清空
            </button>
          </div>
        </div>
      </el-popover>

      <button class="icon-btn" :title="isDark ? '切换浅色' : '切换深色'" @click="toggleTheme">
        <el-icon><Sunny v-if="isDark" /><Moon v-else /></el-icon>
      </button>

      <el-dropdown trigger="click" @command="onUserCommand">
        <button class="user-trigger" :title="authStore.user?.displayName || '账号'">
          <el-icon><UserFilled /></el-icon>
          <span class="user-name">{{ authStore.user?.displayName || '账号' }}</span>
        </button>
        <template #dropdown>
          <el-dropdown-menu>
            <el-dropdown-item disabled>
              {{ authStore.user?.displayName || '' }}<span v-if="authStore.user?.expired" class="expired-flag">· 登录已过期</span>
            </el-dropdown-item>
            <el-dropdown-item command="logout" divided>退出登录</el-dropdown-item>
          </el-dropdown-menu>
        </template>
      </el-dropdown>
    </div>
  </header>

  <!-- 命令面板 -->
  <Teleport to="body">
    <Transition name="palette">
      <div v-if="paletteOpen" class="palette-mask" @click.self="paletteOpen = false">
        <div class="palette">
          <div class="palette-search">
            <el-icon><Search /></el-icon>
            <input
              ref="searchInputRef"
              v-model="query"
              class="palette-input"
              placeholder="输入关键词，↑↓ 选择，回车执行"
            />
            <kbd>ESC</kbd>
          </div>
          <div class="palette-list">
            <button
              v-for="(cmd, i) in filteredCommands"
              :key="`${cmd.group}-${cmd.label}`"
              :class="['palette-item', { active: i === activeIndex }]"
              @mouseenter="activeIndex = i"
              @click="runCommand(cmd)"
            >
              <span class="palette-group">{{ cmd.group }}</span>
              <span class="palette-label">{{ cmd.label }}</span>
              <span class="palette-hint">{{ cmd.hint }}</span>
            </button>
            <div v-if="filteredCommands.length === 0" class="palette-empty">没有匹配的结果</div>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.topbar {
  position: fixed;
  top: 0;
  left: $sidebar-width;
  right: 0;
  z-index: $z-sticky;
  height: $header-height;
  display: flex;
  align-items: center;
  gap: $spacing-md;
  padding: 0 $spacing-lg;
  background: $bg-header;
  border-bottom: 1px solid $border-color;
  transition: left $transition-normal;
}

.topbar.mobile {
  left: 0;
  padding: 0 $spacing-md;
}

.topbar-left {
  display: flex;
  align-items: center;
  gap: $spacing-sm;
  min-width: 0;
}

.crumb {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: $font-size-sm;
  white-space: nowrap;
}

.crumb-root {
  color: $text-disabled;
  font-weight: 500;
}

.crumb-sep {
  font-size: 11px;
  color: $text-disabled;
  opacity: 0.6;
}

.crumb-current {
  color: $text-primary;
  font-weight: 600;
}

/* 搜索触发 */
.search-trigger {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 32px;
  min-width: 260px;
  max-width: 380px;
  flex: 1;
  margin: 0 auto;
  padding: 0 10px;
  border-radius: 9px;
  background: rgba(var(--app-primary-rgb), 0.05);
  border: 1px solid $border-color;
  color: $text-secondary;
  font-size: $font-size-xs;
  transition: all $transition-fast;

  &:hover {
    border-color: rgba(var(--app-primary-rgb), 0.4);
    background: rgba(var(--app-primary-rgb), 0.08);
  }

  .el-icon { font-size: 14px; }
}

.search-placeholder {
  flex: 1;
  text-align: left;
}

.search-kbd {
  font-family: $font-mono;
  font-size: 10px;
  padding: 1px 5px;
  border-radius: 4px;
  border: 1px solid $border-color;
  color: $text-disabled;
  background: rgba(255, 255, 255, 0.03);
}

/* 右侧 */
.topbar-right {
  display: flex;
  align-items: center;
  gap: $spacing-sm;
  margin-left: auto;
}

.status-pill {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 10px;
  border-radius: $radius-full;
  border: 1px solid $border-color;
  background: rgba(var(--app-primary-rgb), 0.04);
  color: $text-secondary;
  font-size: 11px;
  font-weight: 500;
  transition: all $transition-fast;

  &:hover {
    border-color: rgba(var(--app-primary-rgb), 0.38);
    color: $text-primary;
  }

  &.busy {
    border-color: rgba(var(--app-primary-rgb), 0.34);
    background: rgba(var(--app-primary-rgb), 0.1);
    color: $primary-color;
  }
}

.status-text { white-space: nowrap; }
.status-icon { font-size: 12px; opacity: 0.7; }

.icon-btn {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: 9px;
  color: $text-secondary;
  border: 1px solid transparent;
  transition: all $transition-fast;

  &:hover {
    background: rgba(var(--app-primary-rgb), 0.08);
    border-color: $border-color;
    color: $text-primary;
  }
}

.user-trigger {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 10px;
  border-radius: 9px;
  background: rgba(var(--app-primary-rgb), 0.08);
  border: 1px solid $border-color;
  color: $text-primary;
  font-size: 12px;
  font-weight: 500;

  .el-icon { font-size: 15px; color: $primary-color; }
  &:hover { border-color: rgba(var(--app-primary-rgb), 0.4); }
}
.user-name { max-width: 110px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.expired-flag { color: $danger-color; }

@media (max-width: 768px) {
  .search-trigger { display: none; }
  .status-text { display: none; }
}

/* ============ 命令面板 ============ */
.palette-mask {
  position: fixed;
  inset: 0;
  z-index: 2000;
  background: rgba(4, 6, 10, 0.62);
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding-top: 14vh;
}

.palette {
  width: min(620px, 92vw);
  border-radius: 14px;
  border: 1px solid $border-color;
  background: $bg-elevated;
  box-shadow: $shadow-xl;
  overflow: hidden;
}

.palette-search {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 14px 16px;
  border-bottom: 1px solid $border-color;
  color: $text-disabled;

  kbd {
    font-family: $font-mono;
    font-size: 10px;
    padding: 2px 6px;
    border-radius: 5px;
    border: 1px solid $border-color;
    color: $text-disabled;
  }
}

.palette-input {
  flex: 1;
  background: transparent;
  border: none;
  outline: none;
  color: $text-primary;
  font-size: 14px;

  &::placeholder { color: $text-disabled; }
}

.palette-list {
  max-height: 400px;
  overflow-y: auto;
  padding: 8px;
}

.palette-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 9px 10px;
  border-radius: 8px;
  color: $text-secondary;
  font-size: 13px;
  text-align: left;
  transition: background $transition-fast;

  &.active {
    background: rgba(var(--app-primary-rgb), 0.1);
    color: $text-primary;
  }
}

.palette-group {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: 4px;
  background: transparent;
  border: 1px solid $border-color;
  color: $text-secondary;
  flex-shrink: 0;
}

.palette-label { font-weight: 500; }

.palette-hint {
  margin-left: auto;
  font-size: 11px;
  color: $text-disabled;
}

.palette-empty {
  padding: 28px;
  text-align: center;
  color: $text-disabled;
  font-size: 13px;
}

.palette-enter-active,
.palette-leave-active {
  transition: opacity 160ms ease;

  .palette {
    transition: transform 160ms ease, opacity 160ms ease;
  }
}

.palette-enter-from,
.palette-leave-to {
  opacity: 0;

  .palette {
    transform: translateY(-12px) scale(0.98);
    opacity: 0;
  }
}

/* ============ 通知中心（popover 内容 teleport 到 body，必须用 :global） ============ */
.icon-btn.notify-btn { position: relative; }

.notify-badge {
  position: absolute;
  top: 2px;
  right: 2px;
  min-width: 15px;
  height: 15px;
  padding: 0 4px;
  border-radius: 8px;
  background: $danger-color;
  color: #fff;
  font-size: 10px;
  line-height: 15px;
  text-align: center;
  box-shadow: 0 0 0 2px $bg-header;
}

:global(.notify-pop) {
  padding: 0 !important;
  border-radius: 12px;
  overflow: hidden;
}

:global(.notify-panel) {
  display: flex;
  flex-direction: column;
  max-height: 420px;
}

:global(.notify-head) {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 14px 8px;

  strong { font-size: 13px; color: $text-primary; }
}

:global(.notify-link) {
  padding: 0;
  border: 0;
  background: none;
  color: rgba(var(--app-primary-rgb), 0.9);
  font-size: 12px;
  cursor: pointer;

  &.muted { color: $text-disabled; }
  &:hover { text-decoration: underline; }
}

:global(.notify-empty) {
  padding: 22px 16px;
  color: $text-disabled;
  font-size: 12px;
  line-height: 1.6;
  text-align: center;
}

:global(.notify-item) {
  display: flex;
  gap: 10px;
  width: 100%;
  padding: 10px 14px;
  border: 0;
  border-top: 1px solid $border-color;
  background: none;
  text-align: left;
  cursor: pointer;

  &:hover { background: rgba(var(--app-primary-rgb), 0.06); }
  &.unread { background: rgba(var(--app-primary-rgb), 0.04); }
  &.unread .notify-msg { color: $text-primary; font-weight: 500; }
}

:global(.notify-icon) {
  flex: none;
  margin-top: 2px;
  font-size: 15px;

  &.error { color: $danger-color; }
  &.warning { color: $warning-color; }
  &.success { color: $success-color; }
  &.info { color: $text-secondary; }
}

:global(.notify-body) { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
:global(.notify-msg) {
  font-size: 12px;
  line-height: 1.5;
  color: $text-secondary;
  word-break: break-word;
}
:global(.notify-time) { font-size: 10px; color: $text-disabled; }
:global(.notify-foot) {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 14px 10px;
  border-top: 1px solid $border-color;
}
</style>
