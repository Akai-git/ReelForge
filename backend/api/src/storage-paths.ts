import path from 'node:path'
import { config } from './config.js'
import { getSetting } from './db.js'
import { currentUserId, runWithTenant, tenantDirNameOf, tenantRoot } from './tenant.js'

/**
 * 文件存储目录：默认落在租户目录下（data/tenants/<账号>/uploads、videos），
 * 客户可以在「设置 → 应用设置 → 文件存储位置」把它指到大容量磁盘。
 *
 * 库里存的永远是相对路径（uploads/xxx.mp4），磁盘根目录在读写时现算，
 * 所以改目录不需要改库、也不影响已存的链接格式。
 *
 * 改动只影响「之后新写入」的文件：旧文件还在原目录，读取时按
 * [配置目录, 默认租户目录] 顺序回退，保证历史成片照常能播、也能被保留策略删掉。
 */

type Overrides = {
  material: string
  /** 上一个非空的素材目录：用户把目录改回默认后，旧文件仍要能读 */
  materialPrev: string
  video: string
  videoPrev: string
}

/** 按用户缓存目录配置，避免每个 /files 请求都去开一次 app.db */
const cache = new Map<string, Overrides>()

export function invalidateStorageRoots(userId?: string): void {
  if (userId) cache.delete(userId)
  else cache.clear()
}

/**
 * 规范化用户填的目录：只接受绝对路径（相对路径在不同 cwd 下含义不同，
 * 很容易把文件写到意料之外的地方），支持 {tenant} 占位替换成账号目录名。
 * 空值/非法值返回空串，表示「用默认位置」。
 */
export function isAllowedStorageDir(dir: string, userId = currentUserId()): boolean {
  const resolved = path.resolve(dir)
  const dataRoot = path.resolve(config.dataDir)
  const tenantsRoot = path.resolve(config.tenantsDir)
  // data 根和 tenants 根只放数据库/租户目录，不能直接当素材目录
  if (resolved === dataRoot || resolved === tenantsRoot) return false
  // 多租户隔离：允许自定义到 data 下，但只能落在当前账号自己的租户目录内，
  // 不能把存储位置指到 data/tenants/<别人的账号>/uploads 去读别人的文件。
  if (resolved === tenantsRoot || resolved.startsWith(tenantsRoot + path.sep)) {
    const ownRoot = path.resolve(tenantRoot(userId))
    return resolved === ownRoot || resolved.startsWith(ownRoot + path.sep)
  }
  return config.storageAllowedRoots.some((root) => {
    const base = path.resolve(root)
    return resolved === base || resolved.startsWith(base + path.sep)
  })
}

export function expandStorageDir(raw: unknown, userId: string): string {
  const text = String(raw ?? '').trim()
  if (!text || !path.isAbsolute(text)) return ''
  const resolved = path.resolve(text.replace(/\{tenant\}/g, tenantDirNameOf(userId)))
  // 历史配置里可能已经存了越界目录：读的时候直接当空值回退默认目录，
  // 不能等 /files 请求时才发现能读到别的租户。
  return isAllowedStorageDir(resolved, userId) ? resolved : ''
}

function readOverrides(userId: string): Overrides {
  const hit = cache.get(userId)
  if (hit) return hit
  let app: Record<string, any> = {}
  try {
    app = runWithTenant(userId, () => getSetting<Record<string, any>>('app', {})) || {}
  } catch {
    // 没有租户上下文或库读失败：退回默认目录，不能因此让文件服务整体 500
    app = {}
  }
  const value: Overrides = {
    material: expandStorageDir(app.materialStoragePath, userId),
    materialPrev: expandStorageDir(app.materialStoragePathPrev, userId),
    video: expandStorageDir(app.videoOutputPath, userId),
    videoPrev: expandStorageDir(app.videoOutputPathPrev, userId),
  }
  cache.set(userId, value)
  return value
}

/**
 * 某个 kind 的候选磁盘目录，按优先级排列：先用户配置的，再上一个配置过的目录，
 * 最后默认租户目录。读/删依次尝试（切换目录前的老文件照常能读），写只用第一个。
 */
export function kindBases(userId: string, kind: string): string[] {
  const fallback = path.join(tenantRoot(userId), kind)
  const overrides = readOverrides(userId)
  const custom = kind === 'uploads' ? overrides.material : kind === 'videos' ? overrides.video : ''
  const prev = kind === 'uploads' ? overrides.materialPrev : kind === 'videos' ? overrides.videoPrev : ''
  const seen = new Set<string>()
  const list: string[] = []
  for (const candidate of [custom, prev, fallback]) {
    if (!candidate) continue
    const resolved = path.resolve(candidate)
    if (seen.has(resolved)) continue
    seen.add(resolved)
    list.push(resolved)
  }
  return list
}

/**
 * 新文件写到哪里：配置了就用配置目录，否则用默认租户目录。
 * 不能用 kindBases()[0]——它可能回退到「上一个目录」，那会把新文件写回准备弃用的盘。
 */
export function kindBase(userId: string, kind: string): string {
  const overrides = readOverrides(userId)
  const custom = kind === 'uploads' ? overrides.material : kind === 'videos' ? overrides.video : ''
  return path.resolve(custom || path.join(tenantRoot(userId), kind))
}

/** kind 白名单，挡住路径穿越（与 config.dirs 一致） */
export function isStorageKind(kind: string): boolean {
  return Object.prototype.hasOwnProperty.call(config.dirs, kind)
}
