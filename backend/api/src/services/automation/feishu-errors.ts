import { ApiError } from '../../response.js'

interface Hint {
  test: RegExp
  hint: string
}

const HINTS: Hint[] = [
  {
    test: /99991672/,
    hint: '缺少应用权限：到开放平台「权限管理」开通 bitable:app（读写多维表格）+ drive:drive，再「版本管理与发布 → 创建版本并发布」，管理员审核通过后才生效（刚开权限没发版本也会报这个）',
  },
  {
    test: /99991400/,
    hint: '请求频率超限：等一会儿再试，或减少并发',
  },
  {
    test: /230001/,
    hint: 'open_id 无效或不属于这个应用：重新点「自动获取」用本机器人捕获的 open_id（换过机器人后旧 open_id 会失效）',
  },
  {
    test: /230002/,
    hint: '机器人不在这个群里：先把机器人拉进群，或改用接收人 open_id',
  },
  {
    test: /230020/,
    hint: '发送太频繁（飞书限频），等一分钟再试',
  },
  {
    test: /1254005|1254045/,
    hint: '表格或数据表不存在：确认 app_token / table_id 没变，或重新建表',
  },
  {
    test: /1254001|1254002|WrongRequestBody/i,
    hint: '请求体格式不对：飞书要求创建数据表时把参数包在 table 里（{"table":{"name":"…","fields":[…]}}），字段值类型也要和字段类型一致',
  },
  {
    test: /1254302/,
    hint: '数据表名称重复：同一张多维表格里已有同名的表，换个名字再来',
  },
  {
    test: /99992402/,
    hint: '字段校验失败：检查字段类型（文本字段不能写数字、单选字段值必须是选项之一）',
  },
  {
    test: /10217/,
    hint: '应用已被删除或停用：到开放平台确认 App ID 对应的应用是否还存在',
  },
]

/** 飞书那句「去看文档」对用户没有任何信息量，留着的只有那串 URL */
const DOC_ONLY = /^refer to the documentation/i

function clean(msg: string): string {
  const text = msg.trim()
  if (!text || DOC_ONLY.test(text)) return ''
  // 有的接口把文档链接拼在正文后面，去掉链接只留人话
  return text.replace(/\s*https?:\/\/open\.feishu\.cn\/document\/\S+/gi, '').trim()
}

/** 按错误码/原文找回「下一步该干什么」，没有匹配返回空串 */
export function feishuHint(message: string): string {
  return HINTS.find((h) => h.test.test(message))?.hint || ''
}

/** 给一段飞书报错追加中文指引（已经带过指引的不重复追加） */
export function humanizeFeishu(message: string): string {
  const hint = feishuHint(message)
  return hint ? `${message}\n→ ${hint}` : message
}

/**
 * 把飞书业务响应（HTTP 200 但 `code !== 0`）转成 ApiError，并带上可执行的指引。
 * 传 fallback 用于飞书什么都没说的情况（例如只回了空 data）。
 */
export function feishuFailure(payload: any, fallback: string): ApiError {
  const code = Number(payload?.code ?? 0)
  const raw = String(payload?.msg || payload?.message || '')
  const text = clean(raw)
  if (!code && !text) return new ApiError(502, fallback)
  const headline = `${code ? `飞书返回 ${code}` : fallback}${text ? `：${text}` : ''}`
  return new ApiError(502, humanizeFeishu(headline))
}
