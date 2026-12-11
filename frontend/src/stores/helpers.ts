import type {
  AutomationProduct,
  AutomationTarget,
  FeishuBotConfig,
  Product,
} from '@/types'
import { FEISHU_PLATFORMS } from '@/constants/feishu'
import { generateId } from '@/utils/helpers'

export const now = () => new Date().toISOString()

/** 仅用于本地乐观条目与日志占位，真正 id 由后端响应覆盖 */
export const uid = (p: string) => generateId(`${p}_`)

// batchSize 已从配置中下线：每次只按商品库顺序取一条，不再有「单次条数」开关
export const defaultFeishuConfig = {
  enabled: false,
  appId: '',
  appSecret: '',
  bitableUrl: '',
  tableName: '',
  tableFolderToken: '',
  tableCreatedAt: '',
  autoBackfill: true,
  bitableAppToken: '',
  bitableTableId: '',
  chatId: '',
  openId: '',
  useWebSocket: true,
  triggerStatus: '待生成',
  autoGenerate: true,
  requireApproval: true,
  reviewTtlMinutes: 60,
  approvalTimeoutAction: 'hold',
  videoDuration: 30,
  videoRatio: '9:16',
  style: '',
  publishMode: 'manual',
  monitorIntervalMin: 30,
} as FeishuBotConfig

/** 商品库的一条商品 → 流水线商品。没有商品就直接拒绝，不再用假数据凑 */
export function toAutomationProduct(p: Product): AutomationProduct {
  return {
    sku: p.id,
    title: p.name,
    price: p.price,
    image: p.images?.[0] || '',
    // 商品链接只认用户自己填的，不按平台规则拼一个看起来像真的地址
    url: '',
    shop: p.platform,
    source: 'manual',
  }
}

export function makeTargets(): AutomationTarget[] {
  return FEISHU_PLATFORMS.map((platform) => ({ platform, state: 'pending' }))
}

/** 后端列表统一返回 { list, total, ... }；兼容个别接口直接返回数组 */
export function toList<T>(res: unknown): T[] {
  if (Array.isArray(res)) return res as T[]
  if (res && typeof res === 'object' && Array.isArray((res as any).list)) return (res as any).list as T[]
  return []
}

/** 万级数字紧凑展示：12345 → 1.2w */
export function formatCompactNumber(n: number): string {
  return n >= 10000 ? `${(n / 10000).toFixed(1)}w` : String(n)
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  const data = (err as any)?.response?.data
  return String(data?.message || (err as any)?.message || err || '操作失败')
}

export function warnSync(action: string, err: unknown): void {
  console.warn(`[app] ${action}同步后端失败：`, err)
}
