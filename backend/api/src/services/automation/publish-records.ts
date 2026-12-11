import { nowIso } from '../../ids.js'
import { ApiError } from '../../response.js'
import { getEntity, updateEntity } from '../../modules/data/index.js'
import { requireStoredPath } from '../../storage.js'
import { publish as runBrowserPublish } from '../browserPublish.js'
import { WEB_PUBLISH_PLATFORMS, webLoginStatus, webLoginImport } from './publish-web.js'

/**
 * 发布记录执行器：一律走浏览器网页版发布（social-auto-upload），失败落 errorMessage。
 * 发布登录态先看网页版是否已登录，没有就尝试复用采集登录态。
 */

/** 发布执行器：一律走浏览器网页版发布（social-auto-upload），失败落 errorMessage */

/** 进程内发布锁：同一条记录并发触发时只放行一个，避免同一视频被重复发帖 */
const publishing = new Set<string>()
/** publishing 状态的保鲜期：超过即视为上次进程中断，允许重试 */
const PUBLISHING_STALE_MS = 10 * 60_000

export async function publishRecord(id: string): Promise<Record<string, any>> {
  const record = getEntity('publish_records', id)
  const fail = (message: string): never => {
    updateEntity('publish_records', id, { status: 'failed', errorMessage: message })
    throw new ApiError(400, message)
  }
  // 幂等：已发布成功的记录直接返回，重试按钮不会重复发帖
  if (record.status === 'published' && record.publishedAt) {
    return record
  }
  if (publishing.has(id)) throw new ApiError(409, '该发布任务正在执行中，请勿重复触发')
  const lastStart = Date.parse(String(record.publishingStartedAt || ''))
  if (record.status === 'publishing' && Number.isFinite(lastStart) && Date.now() - lastStart < PUBLISHING_STALE_MS) {
    throw new ApiError(409, '该发布任务正在执行中，请稍后查看结果')
  }
  publishing.add(id)
  try {
    return await runPublish(id, record, fail)
  } finally {
    publishing.delete(id)
  }
}

async function runPublish(
  id: string,
  record: Record<string, any>,
  fail: (message: string) => never,
): Promise<Record<string, any>> {
  const platform = String(record.platform || '')
  const videoUrl = String(record.videoUrl || record.url || '')
  if (!videoUrl) return fail('发布记录没有可发布的视频地址')
  const title = String(record.videoTitle || record.title || '')
  if (!WEB_PUBLISH_PLATFORMS.includes(platform)) {
    const supported = '抖音 / 小红书 / 快手'
    return fail(`平台「${platform}」暂不支持浏览器发布；当前仅支持 ${supported} 网页版`)
  }

  // 本地视频文件：videoUrl 形如 {publicBaseUrl}/files/{uid}/uploads/x.mp4?s=...
  let filePath = ''
  try {
    filePath = requireStoredPath(videoUrl)
  } catch {
    return fail('视频文件不在本机存储中，无法走网页版发布（请重新上传素材后再分发）')
  }
  // 发布登录态：先看网页版是否已登录，没有就尝试复用采集登录态
  let loggedIn = false
  try {
    const st = await webLoginStatus(platform)
    loggedIn = Boolean(st?.logged_in)
  } catch { /* 服务未启动等，按未登录处理 */ }
  if (!loggedIn) {
    try {
      await webLoginImport(platform)
      const st = await webLoginStatus(platform)
      loggedIn = Boolean(st?.logged_in)
    } catch (error) {
      return fail(`网页版发布尚未登录：${error instanceof Error ? error.message : '请先在设置页完成「网页版发布登录」扫码'}`)
    }
  }
  if (!loggedIn) return fail('网页版发布登录态校验失败，请先在设置页重新扫码登录')

  // 定时发布：scheduledAt 为 ISO 串，只在未来时才传 schedule（过去的时间直接立即发布）。
  // 用 en-CA（ISO YYYY-MM-DD HH:MM，不依赖地区文化，绝不崩 strptime），
  // 替代 sv-SE（可能返回 "12/01/2026 14:09" 美式格式导致 strptime ValueError 断流程；见 P0-4）。
  const scheduledAt = String(record.scheduledAt || '')
  const schedule = scheduledAt && Date.parse(scheduledAt) > Date.now() + 30 * 60_000
    ? new Date(scheduledAt).toLocaleString('en-CA', { hour12: false, hour: '2-digit', minute: '2-digit', year: 'numeric', month: '2-digit', day: '2-digit' })
    : ''
  const attempt = Number(record.attempt || 0) + 1
  updateEntity('publish_records', id, {
    status: 'publishing',
    errorMessage: '',
    attempt,
    publishingStartedAt: nowIso(),
  })
  try {
    const payload = await runBrowserPublish({
      platform,
      file: filePath,
      title,
      desc: String(record.desc || record.description || ''),
      tags: Array.isArray(record.tags) ? record.tags.join(',') : '',
      ...(schedule ? { schedule } : {}),
    })
    if (payload?.ok) {
      return updateEntity('publish_records', id, {
        status: 'published',
        publishedAt: nowIso(),
        errorMessage: '',
        attempt,
      })
    }
    return fail(String(payload?.error || '网页版发布失败'))
  } catch (error) {
    const message = error instanceof Error ? error.message : '网页版发布失败'
    updateEntity('publish_records', id, { status: 'failed', errorMessage: message, attempt })
    throw new ApiError(502, message)
  }
}
