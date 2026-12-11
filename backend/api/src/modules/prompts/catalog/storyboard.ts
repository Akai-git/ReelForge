
export interface StoryboardBeat {
  time: string
  role: string
  content: string
  /** 线索标记：关键道具/场景，跨镜头保持视觉连贯 */
  clue?: string
}

/**
 * 结构公式来自 ecommerce-video-skills/selling-point-storyboard：
 * 15s 钩子→亮相→卖点→CTA；30s 钩子→痛点放大→亮相→卖点×3(说+证明)→场景→CTA；
 * 60s 钩子→经历→开箱→卖点演示→对比→适合谁→CTA。
 * 一镜一信息，每个卖点必须配可拍到的证明画面。
 */
const STORYBOARDS: Record<string, { label: string; beats: StoryboardBeat[] }> = {
  '15s': {
    label: '15 秒种草',
    beats: [
      { time: '0-3s', role: '钩子', content: '痛点提问/反差/结果先行，≤18 字；第一帧出现商品或痛点，配花字≤10 字' },
      { time: '3-5s', role: '产品亮相', content: '商品入画，一句话说清是什么；不要用 logo 片头', clue: '商品主图' },
      { time: '5-9s', role: '卖点1', content: '用户最在意的卖点 + 演示/细节证明', clue: '商品细节' },
      { time: '9-12s', role: '卖点2', content: '第二卖点或单次成本折算，仍要配证明画面', clue: '使用场景' },
      { time: '12-15s', role: 'CTA', content: '一句行动指令，不承诺无法证明的优惠' },
    ],
  },
  '30s': {
    label: '30 秒标准带货',
    beats: [
      { time: '0-3s', role: '钩子', content: '痛点提问/反差/结果先行，≤18 字；第一帧出现商品或痛点' },
      { time: '3-7s', role: '痛点放大', content: '把「什么时候会烦」说具体，不从产品有多好说起' },
      { time: '7-10s', role: '产品亮相', content: '商品入画，一句话说清是什么', clue: '核心商品特写' },
      { time: '10-16s', role: '卖点1', content: '最强卖点：说一句 + 演示/细节证明一句', clue: '核心商品特写' },
      { time: '16-22s', role: '卖点2', content: '第二卖点 + 使用场景代入，配证明画面', clue: '使用场景画面' },
      { time: '22-26s', role: '卖点3', content: '第三卖点或单次成本折算，仍要配证明画面', clue: '价格/对比画面' },
      { time: '26-30s', role: 'CTA', content: '行动号召 + 真实可兑现的理由；最后一镜不放空镜' },
    ],
  },
  '60s': {
    label: '60 秒深度测评',
    beats: [
      { time: '0-3s', role: '钩子', content: '痛点提问/反差/结果先行，≤18 字' },
      { time: '3-10s', role: '我的经历', content: '第一人称讲清为什么换/为什么挑，坦白式开场更可信' },
      { time: '10-16s', role: '开箱', content: '包装、配件、第一眼细节，画面与台词一一对应', clue: '商品全貌' },
      { time: '16-28s', role: '卖点1-2', content: '两个核心卖点各自「说+证明」，不念说明书', clue: '细节特写' },
      { time: '28-40s', role: '卖点3-4', content: '继续演示，第三个以后可换成单次成本或场景代入', clue: '使用场景' },
      { time: '40-48s', role: '对比', content: '和普通款对比，不点名竞品；只比可拍到的点', clue: '对比画面' },
      { time: '48-55s', role: '适合谁/缺点', content: '说清适合谁、不适合谁，主动交代一个真实局限', clue: '真实使用场景' },
      { time: '55-60s', role: 'CTA', content: '行动号召，真实可兑现的理由收尾' },
    ],
  },
}

/** 目标时长统一成整数秒；非法值回退 15 秒，范围 5-180 秒 */
export function normalizeDurationSeconds(duration?: number, fallback = 15): number {
  const n = Math.round(Number(duration))
  return Number.isFinite(n) && n > 0 ? Math.min(180, Math.max(5, n)) : fallback
}

function formatSeconds(value: number): string {
  const rounded = Math.round(value * 10) / 10
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)
}

/** 把模板里的「0-3s」按比例缩放，保证时间轴覆盖用户选择的真实总时长 */
function scaleTimeRange(time: string, ratio: number): string {
  const match = time.match(/^([\d.]+)-([\d.]+)s$/)
  if (!match) return time
  const start = Number(match[1]) * ratio
  const end = Number(match[2]) * ratio
  return `${formatSeconds(start)}-${formatSeconds(end)}s`
}

/**
 * 按用户选择的秒数返回分镜结构。
 *
 * 以前直接返回 15/30/60 三套模板：用户选 45 秒时，提示词仍写「30 秒标准带货」，
 * 模型按 30 秒写、成片却按 45 秒合成。这里保留模板的角色顺序，但把时间轴按
 * target / 模板基准秒数 等比缩放，并让 label 始终等于真实选择值。
 */
export function storyboardOf(duration?: number): { label: string; beats: StoryboardBeat[] } {
  const target = normalizeDurationSeconds(duration)
  const key = target >= 50 ? '60s' : target >= 25 ? '30s' : '15s'
  const template = STORYBOARDS[key]
  const base = key === '60s' ? 60 : key === '30s' ? 30 : 15
  const ratio = target / base
  return {
    label: `${target} 秒带货视频`,
    beats: template.beats.map((beat) => ({ ...beat, time: scaleTimeRange(beat.time, ratio) })),
  }
}
