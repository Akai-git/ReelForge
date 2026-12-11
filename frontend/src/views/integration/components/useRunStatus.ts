import type { AutomationStatus } from '@/types'

export const statusMeta: Record<AutomationStatus, { label: string; tone: string }> = {
  queued: { label: '待生成', tone: 'muted' },
  generating: { label: '生成中', tone: 'run' },
  review: { label: '待确认', tone: 'warn' },
  /** 视频已生成、只存草稿：等人工到平台后台上传挂小黄车 */
  draft: { label: '草稿·待手动上传', tone: 'violet' },
  publishing: { label: '待发布', tone: 'violet' },
  /** 历史状态：以前到点自动发，现在统一落草稿 */
  scheduled: { label: '待定时处理', tone: 'violet' },
  published: { label: '已发布', tone: 'cyan' },
  monitoring: { label: '监控中', tone: 'cyan' },
  done: { label: '已完成', tone: 'ok' },
  failed: { label: '失败', tone: 'err' },
  rejected: { label: '已驳回', tone: 'muted' },
  /** 审批等待超时：成片保留、未发布，可重推审批或重新生成 */
  expired: { label: '审批超时·待处理', tone: 'warn' },
  /** 验证 run：只跑前半段（建表/采集/卡片），本来就不生成视频 */
  verify: { label: '验证', tone: 'violet' },
  verify_done: { label: '验证已提交', tone: 'muted' },
  /** 在飞书里等人工选人物/音色 */
  awaiting_profile: { label: '待选人物', tone: 'warn' },
}

/** 脏数据里的未知状态兜底成「失败」样式，避免读取 undefined.tone 崩掉 */
export function metaOf(status: AutomationStatus) {
  return statusMeta[status] || statusMeta.failed
}

export function timeOf(iso: string) {
  return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false })
}

export function shortTime(iso: string) {
  const d = new Date(iso)
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${timeOf(iso)}`
}
