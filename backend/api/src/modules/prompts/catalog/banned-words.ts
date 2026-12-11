
interface BannedRule {
  pattern: RegExp
  label: string
  suggestion: string
}

/** 广告法极限词 */
const EXTREME_RULES: BannedRule[] = [
  { pattern: /最好|最佳|最优|最先进|最安全|最便宜|全网最|史上最强|顶级|极品|绝对|百分百|100%|全网第一|全国第一|销量第一|排名第一|遥遥领先/, label: '极限词（广告法）', suggestion: '改用可证明的表述，如「实测/对比/复购」' },
  { pattern: /首个|首选|独家|首个发明|首创|国家级|世界级|宇宙级|巅峰|完美|无与伦比|史无前例|万能|神器|秒杀一切/, label: '绝对化用语', suggestion: '删除或换成具体事实' },
]

/** 功效/医疗宣称（带货平台高危） */
const EFFICACY_RULES: BannedRule[] = [
  { pattern: /治愈|治疗|根治|药到病除|包治|消炎|杀菌(?!率)|抗菌(?!率)|防癌|抗癌|排毒|清体|提高免疫力|增强体质|降三高|降血压|降血糖|减肥|瘦身|丰胸|壮阳|延时|增大|增高/, label: '功效/医疗宣称', suggestion: '食品美妆不得宣称疾病治疗与减肥功效' },
  { pattern: /百分百有效|立竿见影|一次见效|永久|永不|终身|包治百病|祖传秘方|宫廷秘方|独家配方/, label: '绝对承诺', suggestion: '平台禁止绝对效果承诺' },
]

/** 诱导/虚假稀缺 */
const INDUCE_RULES: BannedRule[] = [
  { pattern: /今天不买就没了|最后一天|仅此一次|错过再无|马上涨价|即将涨价|最后X小时|仅剩X件/, label: '虚假稀缺', suggestion: '限时理由须真实可查' },
  { pattern: /免费送|免费领|不要钱|白送|亏本甩卖|跳楼价|清仓处理/, label: '诱导性话术', suggestion: '平台禁止诱导性低价话术' },
]

/** AIGC 标识合规（GB 45438-2025）：AI 生成内容须标识 */
const AIGC_RULES: BannedRule[] = [
  { pattern: /AI生成|人工智能生成|AIGC|由AI创作|AI创作/, label: 'AIGC标识缺失', suggestion: 'AI生成内容须按GB 45438-2025标识为「AI生成」，建议在视频画面/描述中添加标识' },
]

/** 抖音平台特定违禁词 */
const DOUYIN_RULES: BannedRule[] = [
  { pattern: /加微信|加V|微信号|私聊|私下交易|绕过平台/, label: '抖音-导流违规', suggestion: '抖音禁止引导用户绕过平台交易' },
  { pattern: /点击下方链接|左下角小黄车|购物车链接/, label: '抖音-引导用语', suggestion: '抖音规范引导用语，使用「点击下方按钮」' },
  { pattern: /免费领取|0元购|白嫖/, label: '抖音-虚假免费', suggestion: '抖音禁止虚假免费诱导' },
]

/** 快手平台特定违禁词 */
const KUAISHOU_RULES: BannedRule[] = [
  { pattern: /加微信|加V|微信号|私聊|私下交易/, label: '快手-导流违规', suggestion: '快手禁止引导用户绕过平台交易' },
  { pattern: /祖传|秘方|偏方/, label: '快手-虚假宣传', suggestion: '快手禁止虚构祖传秘方宣传' },
]

/** 平台 -> 规则集 */
const PLATFORM_RULES: Record<string, BannedRule[]> = {
  douyin: DOUYIN_RULES,
  kuaishou: KUAISHOU_RULES,
}

const ALL_RULES: BannedRule[] = [...EXTREME_RULES, ...EFFICACY_RULES, ...INDUCE_RULES, ...AIGC_RULES]

export interface BannedHit {
  word: string
  label: string
  suggestion: string
}

export interface BannedReport {
  clean: boolean
  hits: BannedHit[]
  checkedAt: string
}

/** 检测一段文本（脚本/钩子均可），返回命中词与修改建议；platform 参数启用平台特定规则 */
export function checkBannedWords(text: string, platform?: string): BannedReport {
  const hits: BannedHit[] = []
  const seen = new Set<string>()
  const rules = [...ALL_RULES, ...(platform ? (PLATFORM_RULES[platform] || []) : [])]
  for (const rule of rules) {
    const match = text.match(rule.pattern)
    if (!match || seen.has(match[0])) continue
    seen.add(match[0])
    hits.push({ word: match[0], label: rule.label, suggestion: rule.suggestion })
  }
  return { clean: hits.length === 0, hits, checkedAt: new Date().toISOString() }
}

/** 批量检测多段文本（脚本正文 + 各钩子），platform 参数启用平台特定规则 */
export function checkScript(text: string, hooks?: string[], platform?: string): BannedReport {
  const base = checkBannedWords(text, platform)
  const hookHits = (hooks || []).flatMap((h) => checkBannedWords(h, platform).hits)
  const merged = [...base.hits]
  for (const hit of hookHits) {
    if (!merged.some((m) => m.word === hit.word)) merged.push(hit)
  }
  return { clean: merged.length === 0, hits: merged, checkedAt: base.checkedAt }
}
