
export interface ScriptStage {
  key: 'hook' | 'pain' | 'selling' | 'trust' | 'cta'
  label: string
  /** 这一步在成片里干什么 */
  role: string
  hint: string
}

export const SCRIPT_STAGES: ScriptStage[] = [
  { key: 'hook', label: '钩子', role: '3 秒开场', hint: '首帧出现商品或痛点，≤18 字' },
  { key: 'pain', label: '痛点', role: '放大问题', hint: '从用户真实困扰切入，不夸产品' },
  { key: 'selling', label: '卖点', role: '说 + 证明', hint: '一镜一信息，配演示/细节/对比' },
  { key: 'trust', label: '背书', role: '证据链', hint: '只用可证明的资质、销量、评价' },
  { key: 'cta', label: '促单', role: '行动号召', hint: '优惠与下一步指令要真实可兑现' },
]

/** 五段在成片里的大致时间窗，和后端 storyboard.ts 的 beats 对齐 */
const WINDOWS: Record<string, string[]> = {
  short: ['0–3s', '3–5s', '5–12s', '12–14s', '14–15s'],
  standard: ['0–3s', '3–10s', '10–22s', '22–26s', '26–30s'],
  deep: ['0–3s', '3–16s', '16–40s', '40–55s', '55–60s'],
}

function formatSecond(value: number): string {
  const rounded = Math.round(value * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

/** 和 backend storyboardOf 一样：按真实时长等比缩放，不再直接展示 30/60 秒模板时间窗 */
function scaleWindow(window: string, ratio: number): string {
  const match = window.match(/^([\d.]+)[–-]([\d.]+)s$/)
  if (!match) return window
  return `${formatSecond(Number(match[1]) * ratio)}–${formatSecond(Number(match[2]) * ratio)}s`
}

export function scriptStageWindow(duration: number, index: number): string {
  const target = Math.max(5, Math.min(180, Math.round(Number(duration) || 15)))
  const band = target >= 50 ? 'deep' : target >= 25 ? 'standard' : 'short'
  const base = band === 'deep' ? 60 : band === 'standard' ? 30 : 15
  const window = WINDOWS[band][Math.min(Math.max(index, 0), WINDOWS[band].length - 1)]
  return scaleWindow(window, target / base)
}

/** 用户可核对的生成步骤：Skill 里写明的步骤，不额外编造 */
export function scriptMethodSteps(duration: number): string[] {
  const target = Math.max(5, Math.min(180, Math.round(Number(duration) || 15)))
  const shots = target >= 50 ? '14–18 镜' : target >= 25 ? '8–10 镜' : '5–6 镜'
  return [
    `先定结构：${target} 秒 → ${shots}，钩子开场、卖点居中、行动号召收尾。`,
    '钩子：从 9 种类型里选，台词 ≤18 字，第一帧出现商品或痛点，花字 ≤10 字。',
    '卖点：按「用户最在意 × 画面最好证明」排序，一镜一信息，每个卖点配证明画面。',
    `台词：每镜 ≤2 句，总字数约 ${Math.round(target * 4.5)} 字；超了删台词，不靠加速。`,
    '合规：只用真实卖点，不编造价格/参数/销量/认证；禁用「最/第一/100%/根治」，对比用「普通款」。',
  ]
}
