import type { FastifyInstance } from 'fastify'
import { authRoutes } from './auth.js'
import { adminRoutes } from './admin.js'
import { videoRoutes } from './video.js'
import { resourceRoutes } from './resources.js'
import { settingsRoutes } from './settings.js'
import { growthRoutes } from './growth.js'
import { localVideoRoutes } from './local-video.js'
import { comicRoutes } from './comic.js'
import { decomposeRoutes } from './decompose.js'
import { analyticsRoutes } from './analytics.js'
import { automationRoutes } from './automation.js'
import { audioRoutes } from './audio.js'
import { referenceRoutes } from './reference.js'

/**
 * 路由注册中心：全部业务路由在此一次性按序注册。
 * server.ts 只负责应用级配置（WS、插件、错误处理），路由清单不再散落主文件。
 * 注册顺序即优先级：auth/admin 先注册，静态资源与兜底 404 最后由 server.ts 设置。
 */
export async function registerRoutes(app: FastifyInstance): Promise<void> {
  await app.register(authRoutes)
  await app.register(adminRoutes)
  await app.register(videoRoutes)
  await app.register(resourceRoutes)
  await app.register(settingsRoutes)
  await app.register(growthRoutes)
  await app.register(localVideoRoutes)
  await app.register(comicRoutes)
  await app.register(decomposeRoutes)
  await app.register(analyticsRoutes)
  await app.register(automationRoutes)
  await app.register(audioRoutes)
  await app.register(referenceRoutes)
}
