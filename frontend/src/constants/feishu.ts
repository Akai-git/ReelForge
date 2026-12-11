import type { PublishPlatformId } from '@/types'
import { PLATFORM_NAMES, ACTIVE_PLATFORMS } from './platforms'
import { VIDEO_SIZE_PRESETS } from '@/utils/videoSpec'

/**
 * 飞书自建应用所需权限与事件订阅清单（客户端 = 租户侧业务机器人）
 *
 * 与管理端「开源项目更新」机器人是两套独立应用，权限也不同：
 * 管理端只需「发消息 + 读单聊 + 获取用户 ID」；
 * 客户端要真的读写多维表格、并把卡片按钮的回传接回来，所以多了云文档权限。
 *
 * 校对依据（开放平台文档）：
 * - 创建多维表格 POST /open-apis/bitable/v1/apps：需「查看、评论、编辑和管理多维表格」bitable:app
 * - 多维表格记录读写：bitable:app（读写）或 bitable:app:readonly（只读）
 * - 多维表格记录变更事件 drive.file.bitable_record_changed_v1：需 bitable:app 或 drive:drive；
 *   且以应用身份订阅时，飞书要求同时开通「应用身份」和「用户身份」权限
 * - 发消息（含消息卡片）im:message:send_as_bot；读单聊消息 im:message.p2p_msg:readonly；
 *   上传下载资源 im:resource；取群信息 im:chat:read；取用户信息 contact:user.base:readonly
 * - 卡片按钮回传：回调订阅 card.action.trigger（长连接接收，不需要公网地址）
 */

/** 发布平台清单：仅保留当前能发布的 3 个平台（TikTok / 视频号已下线） */
export const FEISHU_PLATFORMS: PublishPlatformId[] = ACTIVE_PLATFORMS

/**
 * 画幅 → 允许发布的平台（与后端 RATIO_PLATFORM_MATRIX 保持一致）。
 *
 * 尺寸不对的平台发上去就是废片：3:4 发抖音会被上下补边、主体缩成中间一条。
 * 所以这里不是提示，而是直接置灰不让勾。
 */
export const RATIO_PLATFORM_MATRIX: Record<string, PublishPlatformId[]> = {
  '9:16': ['douyin', 'kuaishou', 'xiaohongshu'],
  '3:4': ['xiaohongshu'],
}

export function platformsForRatio(ratio: string): PublishPlatformId[] {
  return RATIO_PLATFORM_MATRIX[String(ratio || '')] || RATIO_PLATFORM_MATRIX['9:16']
}

export function isPlatformAllowedForRatio(ratio: string, platform: string): boolean {
  return platformsForRatio(ratio).includes(platform as PublishPlatformId)
}

/**
 * 画幅候选（唯一真源）。
 *
 * 只保留 `RATIO_PLATFORM_MATRIX` 里的两种画幅：选项文案由平台矩阵 + 平台中文名派生，
 * 不再手写「三个平台通用」这类描述 —— 以前这里和 ConfigForm 各有一份常量，
 * 平台下线后只改一处，另一处就成了「五个发布平台」这种过期文案。
 */
export const VIDEO_RATIO_OPTIONS = (Object.keys(RATIO_PLATFORM_MATRIX) as string[]).map((ratio) => {
  const size = videoRatioSize(ratio)
  const names = RATIO_PLATFORM_MATRIX[ratio].map((p) => PLATFORM_NAMES[p]).join(' / ')
  return {
    value: ratio,
    label: `${ratio} 竖屏 ${size.width}×${size.height}（${names}）`,
    hint: `${names} 可用`,
  }
})

/**
 * 画幅对应像素，卡片/看板展示用。
 * 直接取 `utils/videoSpec` 的 VIDEO_SIZE_PRESETS —— 以前这里有第二份手写的
 * 「3:4 / 16:9 / 默认」映射，两处一旦改一处就会出现「选项写 1080×1920、看板写别的」。
 */
export function videoRatioSize(ratio: string): { width: number; height: number } {
  const preset = VIDEO_SIZE_PRESETS[String(ratio || '')] || VIDEO_SIZE_PRESETS['9:16']
  return { width: preset.width, height: preset.height }
}

/** 平台中文名：统一取 platforms.ts，飞书卡片/看板/监控表共用 */
export { PLATFORM_NAMES as FEISHU_PLATFORM_NAMES }

interface FeishuScope {
  id: string
  label: string
  why: string
  /** 能力分组：页面按组展示，用户能直接对上「我要它能干什么」 */
  group: '表格' | '消息与卡片' | '资源与成员'
  /** 可选权限：不开也能跑，只影响部分便利功能 */
  optional?: boolean
}

interface FeishuEvent {
  id: string
  label: string
  why: string
  /** event = 事件订阅；callback = 回调订阅（卡片按钮回传走这里） */
  kind: 'event' | 'callback'
}

/** 应用身份（tenant）需要开通的权限 */
export const FEISHU_TENANT_SCOPES: FeishuScope[] = [
  {
    id: 'bitable:app',
    label: '查看、创建、编辑和管理多维表格',
    group: '表格',
    why: '建表（POST /bitable/v1/apps）、加字段、读写记录、回写发布链接',
  },
  {
    id: 'bitable:app:readonly',
    label: '查看、评论和导出多维表格（可选，只读）',
    group: '表格',
    optional: true,
    why: '只希望机器人看表、不允许改表时，用这条替代上面那条（二选一即可）',
  },
  {
    id: 'drive:drive',
    label: '查看、编辑和管理云空间文件',
    group: '表格',
    why: '把表建到指定文件夹，并订阅表格记录变更事件（飞书双身份要求）',
  },
  {
    id: 'wiki:wiki:readonly',
    label: '查看知识库',
    group: '表格',
    optional: true,
    why: '产品池链接是 /wiki/ 形式时，需要它把知识库链接换成真实的多维表格 token；用 /base/ 链接可以不看这条',
  },
  {
    id: 'im:message:send_as_bot',
    label: '以应用身份发消息（含消息卡片）',
    group: '消息与卡片',
    why: '推送审批卡片、发布回执；卡片里的按钮依赖这条权限才能送达',
  },
  {
    id: 'im:message.p2p_msg:readonly',
    label: '读取用户发给机器人的单聊消息',
    group: '消息与卡片',
    why: '接收用户消息与人物图片；顺带自动获取发送者 open_id',
  },
  {
    id: 'im:resource',
    label: '上传、下载图片与文件',
    group: '资源与成员',
    why: '下载用户发来的形象图，上传视频封面',
  },
  {
    id: 'im:chat:read',
    label: '获取群组信息',
    group: '资源与成员',
    why: '按 chat_id 校验接收群，机器人进群时自动记录',
  },
  {
    id: 'im:chat:readonly',
    label: '获取群列表与群成员',
    group: '资源与成员',
    why: '「自动获取群」列出机器人所在的群；「从群成员选」直接取 open_id，长连接收不到消息时靠它兜底',
    optional: true,
  },
  {
    id: 'contact:user.base:readonly',
    label: '获取用户基本信息',
    group: '资源与成员',
    why: '按 open_id 找到接收人并 @ 到人',
    optional: true,
  },
]

/** 用户身份（user）需要开通的权限：订阅多维表格事件时飞书强制要求两个身份都有 */
const FEISHU_USER_SCOPES: FeishuScope[] = [
  { id: 'bitable:app', label: '查看、编辑和管理多维表格', why: '订阅表格记录变更事件的双身份要求', group: '表格' },
  { id: 'drive:drive', label: '查看、编辑和管理云空间文件', why: '同上，二者任一即可，这里一并开通避免回退', group: '表格' },
]

/** 需要在「事件配置」里添加的事件（kind=event）与「回调配置」里的卡片回传（kind=callback） */
export const FEISHU_EVENTS: FeishuEvent[] = [
  {
    id: 'drive.file.bitable_record_changed_v1',
    label: '多维表格记录变更',
    kind: 'event',
    why: '状态字段变成「待生成」时驱动流水线',
  },
  {
    id: 'im.message.receive_v1',
    label: '接收消息',
    kind: 'event',
    why: '用户给机器人发消息/发图；同时把 sender.open_id 记下来，页面可「自动获取」',
  },
  {
    id: 'im.chat.member.bot.added_v1',
    label: '机器人被拉进群',
    kind: 'event',
    why: '自动记录 chat_id，不用手填',
  },
  {
    id: 'card.action.trigger',
    label: '卡片按钮回传交互',
    kind: 'callback',
    why: '用户点「确认发布 / 重新生成 / 驳回」，飞书把按钮 value（runId、version、action）回传到平台',
  },
]

/** 页面按这个顺序分组展示权限，顺序 = 用户理解的顺序：先表格，再消息卡片，最后资源 */
export const FEISHU_SCOPE_GROUPS = ['表格', '消息与卡片', '资源与成员'] as const

/** 开放平台「权限管理 - 批量导入」可直接粘贴的 JSON */
function buildScopeJson() {
  return JSON.stringify(
    {
      scopes: {
        tenant: FEISHU_TENANT_SCOPES.map((s) => s.id),
        user: FEISHU_USER_SCOPES.map((s) => s.id),
      },
    },
    null,
    2,
  )
}

export const FEISHU_SCOPE_JSON = buildScopeJson()

/**
 * App ID 校验：飞书自建应用的 App ID 固定是 `cli_` + 16 位字母数字（共 20 字符）。
 *
 * 为什么连长度一起查：粘贴时多带一个字符（`cli_ab98c7f09161dbb31`）格式上完全合法，
 * 但换 tenant_access_token 会得到「10003 invalid param」，飞书不说是哪个字段错了，
 * 用户只看到「未填接收人，且自动获取群失败」，根本想不到是 App ID 多了一位。
 * 返回空串表示通过，否则返回给用户看的错误文案。
 */
export function checkFeishuAppId(value: string): string {
  const v = String(value || '').trim()
  if (!v) return '请填写 App ID'
  if (!/^cli_[A-Za-z0-9]+$/.test(v)) {
    return 'App ID 以 cli_ 开头，请到开放平台「凭证与基础信息」复制'
  }
  if (v.length !== 20) {
    return `App ID 应为 cli_ + 16 位（共 20 个字符），当前 ${v.length} 个字符，检查是否多粘/少粘了字符`
  }
  return ''
}
