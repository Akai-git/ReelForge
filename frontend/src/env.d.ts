/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** 同一份代码按模式起两个实例：客户端 / 管理端 */
  readonly VITE_APP_MODE?: 'client' | 'admin'
  /** 管理端跳回客户端的地址 */
  readonly VITE_CLIENT_URL?: string
  /** 浏览器请求的 API 基址，dev 走同源代理 /api */
  readonly VITE_API_BASE_URL?: string
  /** 任务进度推送地址 */
  readonly VITE_WS_URL?: string
  /** dev server 代理的后端 API 地址 */
  readonly VITE_BACKEND_URL?: string
  /** dev server 监听地址，true 表示监听所有网卡 */
  readonly VITE_DEV_HOST?: string
}
