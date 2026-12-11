
/** 钩子类型：前 3 秒决定完播，每条 ≤18 字；与 hook-3s-script 的 9 种基础类型对齐 */
export const HOOK_TYPES = [
  { key: 'pain', label: '痛点提问', template: '你是不是也…？' },
  { key: 'contrast', label: '反差', template: '看着像 A，其实 B' },
  { key: 'result', label: '结果先行', template: '先给结果画面，再解释' },
  { key: 'number', label: '数字', template: 'N 个 / N 秒 / N 块钱（必须真测过）' },
  { key: 'scene', label: '场景代入', template: '当你在 X 的时候…' },
  { key: 'mistake', label: '错误示范', template: '别再这样做了' },
  { key: 'compare', label: '对比', template: '左边普通款 vs 右边这只' },
  { key: 'firstperson', label: '第一人称安利', template: '我试过几个，最后留下这只' },
  { key: 'suspense', label: '悬念', template: '最后一个最关键' },
] as const

/** 生成多版钩子（A/B 测试用）：一次给 3-8 条不同类型，每条带第一帧画面与花字 */
export function buildHookPrompt(params: {
  title?: string
  sellingPoints?: string[]
  category?: string
  count?: number
}): string {
  const count = Math.min(Math.max(params.count ?? 6, 3), 8)
  const points = (params.sellingPoints || []).slice(0, 5).join('；')
  const types = HOOK_TYPES.map((t) => `${t.label}(${t.template})`).join('/')
  return [
    `你是电商短视频编导。按 hook-3s-script 步骤为商品「${params.title || '未命名'}」${params.category ? `（${params.category}）` : ''}写 ${count} 个前 3 秒开场，每个用不同钩子类型。`,
    `步骤 1 找最痛的场景：从「用户在什么时候会烦」出发，不从产品有多好出发。`,
    `步骤 2 按类型各写一条：${types}。`,
    '每条钩子都要有具体的主语和场景（谁、在什么时候、被什么卡住），不要写成产品广告语；不许编造「我用了三年」「销量第一」这类无法证明的经历与数据。',
    '步骤 3 配第一帧画面：必须出现商品或痛点，不要用 logo 片头。',
    '步骤 4 配花字：≤10 字，是台词的「标题版」，不是逐字重复。',
    '步骤 5 合规自检：只用下面的真实卖点；删掉无法证明的数字/效果；禁用「最/第一/顶级/国家级/100%/根治」；对比用「普通款」，不点名竞品。',
    points ? `真实卖点（只能用这些，不得编造价格/参数/销量）：${points}` : '真实卖点：未提供，只能写场景痛点，不许编造产品功效。',
    '只输出 JSON：{"hooks":["台词≤18字","…"],"types":["痛点提问","…"],"visuals":["第一帧画面","…"],"captions":["花字≤10字","…"]}，四个数组等长且一一对应。',
  ].filter(Boolean).join('\n')
}
