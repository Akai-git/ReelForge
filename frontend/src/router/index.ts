import { createRouter, createWebHistory, RouteRecordRaw } from 'vue-router'
import Layout from '@/views/Layout.vue'
import { useAuthStore } from '@/stores'

const routes: RouteRecordRaw[] = [
  // 认证相关（独立页面，不带主布局）
  {
    path: '/setup',
    name: 'Setup',
    component: () => import('@/views/auth/Setup.vue'),
    meta: { title: '初始化', public: true, hideInMenu: true },
  },
  {
    path: '/login',
    name: 'Login',
    component: () => import('@/views/auth/Login.vue'),
    meta: { title: '登录', public: true, hideInMenu: true },
  },
  {
    path: '/',
    component: Layout,
    redirect: '/dashboard',
    children: [
      {
        path: 'dashboard',
        name: 'Dashboard',
        component: () => import('@/views/Dashboard.vue'),
        meta: { title: '工作台', icon: 'Odometer' },
      },
      // 创作：复刻 / 创作 / 漫剧三个模式统一收进视频工坊，用顶栏下拉切换
      {
        path: 'video-studio',
        name: 'VideoStudio',
        component: () => import('@/views/video/VideoStudio.vue'),
        meta: { title: '视频工坊', icon: 'Film' },
      },
      // 旧地址保留跳转：收藏夹、任务中心、爆款页、商品库里的链接不能 404
      {
        path: 'video-clone',
        redirect: (to) => ({ path: '/video-studio', query: { ...to.query, mode: 'clone' } }),
      },
      {
        path: 'video-create',
        redirect: (to) => ({ path: '/video-studio', query: { ...to.query, mode: 'create' } }),
      },
      {
        path: 'comic-studio',
        redirect: (to) => ({ path: '/video-studio', query: { ...to.query, mode: 'comic' } }),
      },
      {
        path: 'products',
        name: 'ProductLibrary',
        component: () => import('@/views/products/ProductLibrary.vue'),
        meta: { title: '商品库', icon: 'Goods' },
      },
      // 资产
      {
        path: 'voice-library',
        name: 'VoiceLibrary',
        component: () => import('@/views/material/VoiceLibrary.vue'),
        meta: { title: '音色库', icon: 'Mic' },
      },
      {
        path: 'character-reference',
        name: 'CharacterReference',
        component: () => import('@/views/material/CharacterReference.vue'),
        meta: { title: '角色参考库', icon: 'Avatar' },
      },
      // 增长
      {
        path: 'viral-video',
        name: 'ViralVideo',
        component: () => import('@/views/growth/ViralVideo.vue'),
        meta: { title: '爆款视频', icon: 'TrendCharts' },
      },
      // 旧地址（原热点雷达，已改为爆款视频）保留跳转，避免收藏夹和机器人页里的链接 404
      { path: 'trend-radar', redirect: '/viral-video' },
      {
        path: 'ab-test',
        name: 'ABTest',
        component: () => import('@/views/growth/ABTest.vue'),
        meta: { title: '测款实验室', icon: 'DataAnalysis' },
      },
      {
        path: 'publish-center',
        name: 'PublishCenter',
        component: () => import('@/views/growth/PublishCenter.vue'),
        meta: { title: '分发中心', icon: 'Promotion' },
      },
      {
        path: 'feishu-bot',
        name: 'FeishuBot',
        component: () => import('@/views/integration/FeishuBot.vue'),
        meta: { title: '飞书机器人', icon: 'ChatDotRound' },
      },
      // 单个机器人的配置页：从「飞书机器人 → 机器人管理」列表点进来的
      {
        path: 'feishu-bot/:id',
        name: 'FeishuBotDetail',
        component: () => import('@/views/integration/BotDetail.vue'),
        meta: { title: '机器人配置', icon: 'Connection' },
      },
      // 系统
      {
        path: 'task-center',
        name: 'TaskCenter',
        component: () => import('@/views/production/TaskCenter.vue'),
        meta: { title: '任务中心', icon: 'Tickets' },
      },
      {
        path: 'settings',
        name: 'Settings',
        component: () => import('@/views/settings/Settings.vue'),
        meta: { title: '设置', icon: 'Setting' },
      },
      {
        path: 'change-password',
        redirect: '/settings#password',
        meta: { title: '修改密码', hideInMenu: true, requiresAuth: true },
      },
    ],
  },
  // 管理后台：完全独立于客户端布局，单独地址访问
  {
    path: '/admin',
    component: () => import('@/views/admin/AdminLayout.vue'),
    redirect: '/admin/users',
    meta: { title: '管理后台', adminOnly: true, hideInMenu: true },
    children: [
      {
        path: 'users',
        name: 'AdminUsers',
        component: () => import('@/views/admin/Users.vue'),
        meta: { title: '用户管理', adminOnly: true, hideInMenu: true },
      },
      {
        path: 'users/create',
        name: 'AdminUserCreate',
        component: () => import('@/views/admin/CreateUser.vue'),
        meta: { title: '创建用户', adminOnly: true, hideInMenu: true },
      },
      {
        path: 'settings',
        name: 'AdminSettings',
        component: () => import('@/views/admin/PlatformSettings.vue'),
        meta: { title: '平台配置', adminOnly: true, hideInMenu: true },
      },
      {
        path: 'upstream',
        name: 'AdminUpstream',
        component: () => import('@/views/admin/UpstreamMonitor.vue'),
        meta: { title: '开源项目更新', adminOnly: true, hideInMenu: true },
      },
    ],
  },
  {
    path: '/:pathMatch(.*)*',
    name: 'NotFound',
    component: () => import('@/views/NotFound.vue'),
    meta: { title: '404', hideInMenu: true },
  },
]

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL),
  routes,
  scrollBehavior(to) {
    if (to.hash) return { el: to.hash, behavior: 'smooth' }
    return { top: 0 }
  },
})

// 路由守卫：未初始化去向导、未登录去登录、非管理员禁止进后台
router.beforeEach(async (to, _from, next) => {
  document.title = `${to.meta.title as string} - ReelForge AI 短视频带货`
  const auth = useAuthStore()
  const isPublic = to.meta.public === true

  try {
    await auth.checkInitialized()
  } catch (e) {
    // 后端未连接：initialized 保持 null（未知），放行到目标页，由接口层提示网络错误，避免白屏
    console.warn('[router] 初始化状态探测失败，放行路由：', e)
  }

  // 未初始化：只允许 /setup
  if (auth.initialized === false && to.path !== '/setup') {
    next('/setup')
    return
  }
  // 已初始化：/setup 不再可访问
  if (auth.initialized === true && to.path === '/setup') {
    await auth.probe()
    next(auth.isLoggedIn ? '/dashboard' : '/login')
    return
  }
  // 公开页放行（登录页若已有有效会话，交给下方逻辑回工作台）
  if (isPublic) {
    if (to.path === '/login' && auth.initialized === true) await auth.probe()
    next()
    return
  }
  // 受保护页：会话在 httpOnly Cookie 里，靠 /auth/me 探测真实登录态
  await auth.probe()
  // 双端口隔离：客户端端口不暴露管理页，管理端端口只保留管理页
  const isAdminApp = import.meta.env.VITE_APP_MODE === 'admin'
  if (isAdminApp && !to.path.startsWith('/admin')) {
    next('/admin')
    return
  }
  if (!isAdminApp && to.path.startsWith('/admin')) {
    next('/dashboard')
    return
  }
  // 未登录：去登录页，带来源
  if (!auth.isLoggedIn) {
    next({ path: '/login', query: { redirect: to.fullPath } })
    return
  }
  // 已登录访问登录页：回工作台（管理端模式回管理后台）
  if (to.path === '/login') {
    next(import.meta.env.VITE_APP_MODE === 'admin' ? '/admin' : '/dashboard')
    return
  }
  // 管理员页权限校验：角色已在 probe 时拉取，无需重复请求
  if (to.meta.adminOnly && !auth.isAdmin) {
    next(import.meta.env.VITE_APP_MODE === 'admin' ? '/login' : '/dashboard')
    return
  }
  next()
})

export default router
