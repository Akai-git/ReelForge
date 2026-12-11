import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { ElMessage } from 'element-plus'
import { useUserStore } from './stores'
import router from './router'
import ElementPlus from 'element-plus'
import 'element-plus/dist/index.css'
import 'element-plus/theme-chalk/dark/css-vars.css'
import * as ElementPlusIconsVue from '@element-plus/icons-vue'

import './styles/global.scss'
import './styles/dark-tech.css'

import App from './App.vue'

// 默认启用深色科技风：SCSS 变量为深色，需给 html 加 dark 让 Element 组件同步深色
let savedTheme: string | null = null
try {
  savedTheme = localStorage.getItem('theme')
} catch {
  // 隐私模式下 localStorage 不可用，按默认深色继续，不能让应用白屏
}
if (savedTheme === 'light') {
  document.documentElement.classList.remove('dark')
} else {
  document.documentElement.classList.add('dark')
}

const app = createApp(App)

// 注册所有Element Plus图标
for (const [key, component] of Object.entries(ElementPlusIconsVue)) {
  app.component(key, component)
}

const pinia = createPinia()
app.use(pinia)
app.use(router)
app.use(ElementPlus, {
  size: 'default',
  zIndex: 3000,
})

/**
 * 兜底错误出口：组件渲染异常、未捕获的 Promise、懒加载 chunk 拉取失败
 * 以前只进控制台，用户看到的是白屏或按钮没反应。
 * 这里统一写进通知中心（Header 铃铛里能回看），同样的错误 5 秒内只报一次。
 */
const recentErrors = new Map<string, number>()
function reportFatal(message: string, detail?: unknown) {
  const text = String(message || '').slice(0, 300)
  if (!text) return
  const now = Date.now()
  const last = recentErrors.get(text) || 0
  if (now - last < 5000) return
  recentErrors.set(text, now)
  if (detail) console.error('[app]', detail)
  try {
    useUserStore(pinia).addNotification('error', text)
  } catch {
    ElMessage.error(text)
  }
}

app.config.errorHandler = (err, _instance, info) => {
  const message = err instanceof Error ? err.message : String(err)
  reportFatal(`页面异常：${message}`, { err, info })
}

window.addEventListener('unhandledrejection', (event) => {
  const reason: any = event.reason
  // 主动取消的请求（AbortError）属于正常流程，不打扰用户
  if (reason?.name === 'AbortError' || reason?.code === 'ERR_CANCELED') return
  const message = reason instanceof Error ? reason.message : String(reason || '未知错误')
  reportFatal(`操作失败：${message}`, reason)
})

// 静态部署发版后旧 chunk 失效，动态 import 会 404：自动刷新一次拿新版本
let chunkReloaded = false
router.onError((error) => {
  const message = error instanceof Error ? error.message : String(error)
  if (!/Failed to fetch dynamically imported module|Importing a module script failed/i.test(message)) return
  if (chunkReloaded) return
  chunkReloaded = true
  ElMessage.warning('页面资源已更新，正在重新加载…')
  setTimeout(() => window.location.reload(), 800)
})

app.mount('#app')