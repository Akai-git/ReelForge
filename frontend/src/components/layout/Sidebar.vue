<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import {
  ArrowRight,
  Odometer,
  Film,
  Goods,
  Mic,
  MagicStick,
  TrendCharts,
  DataAnalysis,
  Promotion,
  Tickets,
  Setting,
  ChatDotRound,
} from '@element-plus/icons-vue'
import { useAppStore, useTaskStore } from '@/stores'
import { useFeishuStore } from '@/stores/feishu'

const router = useRouter()
const route = useRoute()
const appStore = useAppStore()
const taskStore = useTaskStore()
const feishuStore = useFeishuStore()

const isMobile = computed(() => appStore.isMobile)
const isCollapsed = computed(() => appStore.sidebarCollapsed)

interface NavChild {
  label: string
  /** 子应用里的视图名，通过 ?view= 下发（角色参考库） */
  view?: string
  /** 视频工坊的工作模式，通过 ?mode= 下发 */
  mode?: string
}

interface NavItem {
  index: string
  icon: any
  label: string
  badge?: number
  children?: NavChild[]
}

const groups = computed<Array<{ title: string; items: NavItem[] }>>(() => [
  {
    title: '概览',
    items: [{ index: '/dashboard', icon: Odometer, label: '工作台' }],
  },
  {
    title: '创作',
    items: [
      {
        index: '/video-studio',
        icon: Film,
        label: '视频工坊',
        children: [
          { label: '视频复刻', mode: 'clone' },
          { label: '视频创作', mode: 'create' },
          { label: '漫剧带货', mode: 'comic' },
        ],
      },
      { index: '/products', icon: Goods, label: '商品库' },
    ],
  },
  {
    title: '资产',
    items: [
      { index: '/voice-library', icon: Mic, label: '音色库' },
      {
        index: '/character-reference',
        icon: MagicStick,
        label: '角色参考库',
        children: [
          { label: '姿势参考', view: 'pose' },
          { label: '服装参考', view: 'costume' },
          { label: '人物参考', view: 'character' },
          { label: '我的生成', view: 'generated' },
          { label: '我的收藏', view: 'saved' },
          { label: '一键生图', view: 'studio' },
        ],
      },
    ],
  },
  {
    title: '增长',
    items: [
      { index: '/viral-video', icon: TrendCharts, label: '爆款视频' },
      { index: '/ab-test', icon: DataAnalysis, label: '测款实验室' },
      { index: '/publish-center', icon: Promotion, label: '分发中心' },
      {
        index: '/feishu-bot',
        icon: ChatDotRound,
        label: '飞书机器人',
        badge: feishuStore.pending.length,
      },
    ],
  },
  {
    title: '系统',
    items: [
      { index: '/task-center', icon: Tickets, label: '任务中心', badge: taskStore.activeTaskCount },
      { index: '/settings', icon: Setting, label: '设置' },
    ],
  },
])

function isActive(index: string) {
  // 子页面（如 /feishu-bot/:id 配置页）也要点亮上级菜单
  return route.path === index || route.path.startsWith(`${index}/`)
}

/** 展开的分组：默认展开当前所在的子应用，切走后再点仍能收起 */
const expanded = ref<string[]>(
  route.path.startsWith('/character-reference')
    ? ['/character-reference']
    : route.path === '/video-studio'
      ? ['/video-studio']
      : [],
)

function go(index: string) {
  // 视频工坊用 query.mode 区分模式，点当前菜单不能把 mode 冲掉退回默认复刻
  if (index === '/video-studio' && route.path === '/video-studio') {
    if (isMobile.value) appStore.setSidebarCollapsed(true)
    return
  }
  void router.push(index)
  if (isMobile.value) appStore.setSidebarCollapsed(true)
}

// 从别的页面直接进来（或前进后退）时，把当前所在的子应用自动展开
watch(
  () => route.path,
  (path) => {
    if (path.startsWith('/character-reference') && !expanded.value.includes('/character-reference')) {
      expanded.value = [...expanded.value, '/character-reference']
    }
    if (path === '/video-studio' && !expanded.value.includes('/video-studio')) {
      expanded.value = [...expanded.value, '/video-studio']
    }
  },
  { immediate: true },
)

function toggleGroup(index: string) {
  expanded.value = expanded.value.includes(index)
    ? expanded.value.filter((value) => value !== index)
    : [...expanded.value, index]
}

function onNav(item: NavItem) {
  if (item.children?.length) {
    // 不在这个子应用里：进入默认子项；已经在里面：只负责展开/收起
    if (route.path !== item.index) {
      if (!expanded.value.includes(item.index)) {
        expanded.value = [...expanded.value, item.index]
      }
      void router.push({ path: item.index, query: childQuery(item, item.children[0]) })
      return
    }
    toggleGroup(item.index)
    return
  }
  go(item.index)
}

function childQuery(item: NavItem, child: NavChild): Record<string, string> {
  if (item.index === '/video-studio') return { mode: child.mode || 'clone' }
  return { view: child.view || 'pose' }
}

function currentChildKey(index: string): string {
  if (index === '/video-studio') return String(route.query.mode || 'clone')
  return String(route.query.view || 'pose')
}

function isChildActive(index: string, child: NavChild): boolean {
  if (route.path !== index) return false
  return currentChildKey(index) === (child.mode || child.view)
}

function childKey(child: NavChild): string {
  return child.mode || child.view || child.label
}

function goChild(item: NavItem, child: NavChild) {
  if (!expanded.value.includes(item.index)) expanded.value = [...expanded.value, item.index]
  void router.push({ path: item.index, query: childQuery(item, child) })
  if (isMobile.value) appStore.setSidebarCollapsed(true)
}
</script>

<template>
  <aside :class="['sidebar', { mobile: isMobile, hidden: isMobile && isCollapsed }]">
    <div class="side-brand" @click="go('/dashboard')">
      <div class="brand-mark"><img src="/brand/mark.png" alt="ReelForge" /></div>
      <div class="brand-text">
        <span class="brand-name">ReelForge</span>
        <span class="brand-sub">AI 短视频带货平台</span>
      </div>
    </div>

    <nav class="side-nav">
      <div v-for="group in groups" :key="group.title" class="nav-group">
        <div class="nav-group-title">{{ group.title }}</div>
        <template v-for="item in group.items" :key="item.index">
          <button
            :class="['nav-item', { active: isActive(item.index), parent: !!item.children }]"
            @click="onNav(item)"
          >
            <el-icon class="nav-icon"><component :is="item.icon" /></el-icon>
            <span class="nav-label">{{ item.label }}</span>
            <span v-if="item.badge" class="nav-badge">{{ item.badge }}</span>
            <el-icon
              v-if="item.children"
              :class="['nav-caret', { open: expanded.includes(item.index) }]"
            >
              <ArrowRight />
            </el-icon>
          </button>
          <div v-if="item.children && expanded.includes(item.index)" class="nav-sub">
            <button
              v-for="child in item.children"
              :key="childKey(child)"
              :class="['nav-sub-item', { active: isChildActive(item.index, child) }]"
              @click="goChild(item, child)"
            >
              {{ child.label }}
            </button>
          </div>
        </template>
      </div>
    </nav>

  </aside>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.sidebar {
  position: fixed;
  top: 0;
  left: 0;
  z-index: $z-fixed;
  display: flex;
  flex-direction: column;
  width: $sidebar-width;
  height: 100vh;
  background: $bg-sidebar;
  border-right: 1px solid $border-color;
  transition: transform $transition-normal;
  overflow: hidden;
}

/* 品牌区 */
.side-brand {
  display: flex;
  align-items: center;
  gap: 10px;
  height: $header-height;
  padding: 0 16px;
  border-bottom: 1px solid $border-color;
  cursor: pointer;
  flex-shrink: 0;
}

.brand-mark {
  width: 28px;
  height: 28px;
  flex-shrink: 0;
  border-radius: 8px;
  overflow: hidden;
  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
}

.brand-text {
  display: flex;
  flex-direction: column;
  line-height: 1.2;
  min-width: 0;
}

.brand-name {
  font-size: 14px;
  font-weight: $font-weight-semibold;
  letter-spacing: 0;
  color: $text-primary;
}

.brand-sub {
  font-size: 11px;
  letter-spacing: 0;
  color: $text-disabled;
}

/* 导航：整条线索由发丝边与间距给出，不靠发光 */
.side-nav {
  flex: 1;
  overflow-y: auto;
  padding: 12px 10px 16px;
  display: flex;
  flex-direction: column;
  gap: 20px;

  &::-webkit-scrollbar { width: 4px; }
}

.nav-group {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.nav-group-title {
  /* 分组名离自己的条目更近：下 6、上由 .side-nav 的 20 给出 */
  padding: 0 10px 6px;
  font-size: 11px;
  font-weight: $font-weight-medium;
  letter-spacing: 0;
  color: $text-disabled;
}

.nav-item {
  position: relative;
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  height: 36px;
  padding: 0 10px;
  border-radius: $radius-md;
  font-size: $font-size-sm;
  font-weight: $font-weight-normal;
  color: $text-secondary;
  text-align: left;
  transition: background $transition-fast, color $transition-fast;

  &:hover {
    background: rgba(var(--app-primary-rgb), 0.06);
    color: $text-primary;
  }

  &.active {
    /* 选中 = 一级表面 + 发丝高光，不是渐变条 + 发光侧边 */
    background: $bg-elevated;
    box-shadow: inset 0 0 0 1px $border-color;
    color: $text-primary;
    font-weight: $font-weight-medium;

    .nav-icon {
      color: $primary-color;
    }
  }
}

.nav-icon {
  font-size: 16px;
  flex-shrink: 0;
  color: $text-disabled;
  transition: color $transition-fast;
}

.nav-label {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.nav-badge {
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 4px;
  background: transparent;
  border: 1px solid $border-color;
  color: $text-secondary;
  font-family: $font-mono;
  font-size: 10px;
  display: grid;
  place-items: center;
  font-variant-numeric: tabular-nums;
}

.nav-caret {
  font-size: 12px;
  color: $text-disabled;
  transition: transform $transition-fast;
  flex-shrink: 0;

  &.open { transform: rotate(90deg); }
}

/* 子菜单：靠缩进与左侧发丝线归属父级，不做浮层下拉 */
.nav-sub {
  display: flex;
  flex-direction: column;
  gap: 1px;
  margin: 2px 0 4px;
  padding-left: 22px;
  border-left: 1px solid $border-color;
  margin-left: 19px;
}

.nav-sub-item {
  display: flex;
  align-items: center;
  height: 30px;
  padding: 0 10px;
  border-radius: $radius-sm;
  font-size: 12px;
  color: $text-secondary;
  text-align: left;
  transition: background $transition-fast, color $transition-fast;

  &:hover {
    background: rgba(var(--app-primary-rgb), 0.06);
    color: $text-primary;
  }

  &.active {
    background: rgba(var(--app-primary-rgb), 0.12);
    color: $primary-color;
    font-weight: $font-weight-medium;
  }
}

/* 移动端抽屉 */
.sidebar.mobile {
  z-index: 1300;
  transform: translateX(0);
  box-shadow: $shadow-xl;

  &.hidden {
    transform: translateX(-100%);
    box-shadow: none;
  }
}
</style>
