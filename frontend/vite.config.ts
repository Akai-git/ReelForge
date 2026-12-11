import { defineConfig, loadEnv } from 'vite'
import vue from '@vitejs/plugin-vue'
import { resolve } from 'path'

export default defineConfig(({ mode }) => {
  // 默认只监听本机，避免 dev server 暴露到局域网；需要真机/局域网调试时显式设置 VITE_DEV_HOST
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  const devHost = env.VITE_DEV_HOST || '127.0.0.1'
  // 后端 API 地址：dev 把 /api、/files、/ws 统一代理过去，可用 VITE_BACKEND_URL 覆盖
  const backendUrl = env.VITE_BACKEND_URL || 'http://127.0.0.1:6677'
  const wsBackendUrl = backendUrl.replace(/^https?/, (s) => (s === 'https' ? 'wss' : 'ws'))
  // 同一份代码按 VITE_APP_MODE 起两个实例：客户端 7788 / 管理端 8899
  const appMode = env.VITE_APP_MODE === 'admin' ? 'admin' : 'client'
  return {
    plugins: [vue()],
    resolve: {
      alias: {
        '@': resolve(__dirname, 'src'),
      },
    },
    // 静态托管：两个实例构建到不同目录，nginx 分别指向（dev 模式不受影响）
    build: {
      outDir: appMode === 'admin' ? 'dist-admin' : 'dist',
      // 主包原来 1.3MB 单文件：拆出 vue / element-plus / 图标，首屏并行下载且升级缓存友好
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (!id.includes('node_modules')) return
            if (id.includes('@element-plus/icons-vue')) return 'vendor-icons'
            if (id.includes('element-plus')) return 'vendor-element'
            if (id.includes('/vue/') || id.includes('vue-router') || id.includes('pinia')) return 'vendor-vue'
            if (id.includes('axios')) return 'vendor-axios'
            return 'vendor'
          },
        },
      },
      chunkSizeWarningLimit: 700,
    },
    server: {
      port: appMode === 'admin' ? 8899 : 7788,
      // VITE_DEV_HOST=true 才监听所有网卡，其余按传入的 host 字符串处理
      host: devHost === 'true' ? true : devHost,
      // 浏览器统一用同源 /api、/files、/ws，dev 由这层代理转到 API 进程；
      // 静态部署时由 nginx 做同样的反代（见 frontend/nginx.conf.template）。
      proxy: {
        // 后端 API：浏览器用同源 /api，dev server 转发到 API 进程
        '/api': {
          target: backendUrl,
          changeOrigin: true,
        },
        // 上传文件的静态访问地址
        '/files': {
          target: backendUrl,
          changeOrigin: true,
        },
        // 任务进度推送：ws true 开启 WebSocket 代理
        '/ws': {
          target: wsBackendUrl,
          ws: true,
          changeOrigin: true,
        },
      },
    },
    css: {
      preprocessorOptions: {
        scss: {
          additionalData: `@use "@/styles/variables.scss" as *;`,
        },
      },
    },
  }
})