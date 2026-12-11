import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { db, getSetting } from '../db.js'
import { removeStored } from '../storage.js'

/**
 * 成片保留策略。
 *
 * 以前视频只增不删：每出一条片就往 uploads/ 里落一个 mp4，永远不回收，磁盘只会涨。
 * 新成片落在 videos/（与素材分开，便于单独指定「视频输出目录」）。
 * 现在按「设置 → 数据管理 → 成片保留天数」（默认 30 天）清理：文件与 videos 记录一起删。
 * 任务记录（tasks 表）保留，任务中心仍能看到「什么时候出过一条片」，只是不再能播放。
 *
 * 与爆款库清理共用同一个 6h 调度（services/automation/schedule.ts），调用方负责切租户上下文。
 */

/** 成片保留天数：非法/缺失回落 30，上限 365 */
export function videoRetentionDays(): number {
  const app = getSetting<Record<string, any>>('app', {})
  const n = Math.round(Number(app?.videoRetentionDays))
  if (!Number.isFinite(n) || n <= 0) return 30
  return Math.min(365, Math.max(1, n))
}

/** 从库里存的 url 还原存储相对路径（uploads/xxx.mp4）；外部地址返回空串 */
function storedRelOf(raw: unknown): string {
  const text = String(raw || '')
  if (!text) return ''
  // 兼容三种写法：相对 /files/{uid}/x、绝对 http(s)://host/files/{uid}/x、裸存储路径
  const pathname = text.split('?')[0].split('#')[0].replace(/^https?:\/\/[^/]+/i, '')
  const match = pathname.match(/\/?files\/[^/]+\/(.+)$/)
  // 裸路径：历史成片在 uploads/，新成片在 videos/，两种都要认得
  return match ? match[1] : /^(uploads|videos)\//.test(pathname) ? pathname : ''
}

/**
 * 清理超过保留期的成片：先删文件再删记录。
 * 返回删掉多少条记录、多少个文件；单个文件删除失败不影响其它记录（记录照样删，
 * 否则一条坏记录会让整个租户的清理永远卡住）。
 */
export function purgeOldVideos(now = Date.now()): { removed: number; files: number } {
  const days = videoRetentionDays()
  const cutoff = new Date(now - days * 86400_000).toISOString()
  let rows: Array<{ id: string; url: string }> = []
  try {
    rows = db
      .prepare("SELECT id, url FROM videos WHERE created_at IS NOT NULL AND created_at <> '' AND created_at < ?")
      .all(cutoff) as Array<{ id: string; url: string }>
  } catch {
    return { removed: 0, files: 0 }
  }
  if (!rows.length) return { removed: 0, files: 0 }

  let files = 0
  const removeRow = db.prepare('DELETE FROM videos WHERE id = ?')
  for (const row of rows) {
    const rel = storedRelOf(row.url)
    if (rel) {
      try {
        if (removeStored(rel)) files += 1
      } catch {
        // 文件被占用/权限异常：记录仍然删掉，别让一条脏数据卡住后续清理
      }
    }
    try {
      removeRow.run(row.id)
    } catch {
      /* 并发删除：记录已不在，忽略 */
    }
  }
  return { removed: rows.length, files }
}

/** 渲染中间产物目录：拼接/配音的临时 mp4 与逐句音频都在这里 */
const RENDER_TMP = path.join(os.tmpdir(), 'ai-video-platform')

/**
 * 清理渲染临时文件：这些是出片过程中的中间产物，成片已经落进 videos/，
 * 原来只在进程退出时才可能被系统回收，长期运行会一直涨。默认留 2 天，够排查问题。
 *
 * **必须异步**：上一版用 readdirSync/lstatSync/unlinkSync 递归遍历。
 * 批量出片跑一晚上后这个目录可能上万个分镜文件，同步全遍历会把 Node 事件循环卡住
 * 数秒到数十秒 —— 与「mkdirSync('/proc/…') 把 6677 拖死」是同一类问题。
 */
export async function purgeRenderTemp(maxAgeMs = 2 * 86400_000, now = Date.now()): Promise<number> {
  let removed = 0
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4) return
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      let stat: fs.Stats
      try {
        stat = await fs.promises.lstat(full)
      } catch {
        continue
      }
      if (stat.isDirectory()) {
        await walk(full, depth + 1)
        try {
          if (now - stat.mtimeMs > maxAgeMs && (await fs.promises.readdir(full)).length === 0) {
            await fs.promises.rmdir(full)
          }
        } catch {
          /* 目录非空/被占用：留着下次再试 */
        }
      } else if (now - stat.mtimeMs > maxAgeMs) {
        try {
          await fs.promises.unlink(full)
          removed += 1
        } catch {
          /* 忽略单个文件失败 */
        }
      }
    }
  }
  await walk(RENDER_TMP, 0)
  return removed
}
