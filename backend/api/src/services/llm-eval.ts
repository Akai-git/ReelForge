
import { callLlm } from '../modules/ai/index.js'
import { resolveModel } from '../modules/ai/index.js'
import { checkScript } from '../modules/prompts/index.js'

/** 评估维度定义 */
export interface EvalDimension {
  key: string
  label: string
  weight: number
  description: string
}

export const EVAL_DIMENSIONS: EvalDimension[] = [
  { key: 'hook', label: '钩子质量', weight: 0.25, description: '前3秒是否抓人，痛点/反差/悬念等钩子类型是否有效' },
  { key: 'structure', label: '结构完整度', weight: 0.2, description: '开场→卖点→信任背书→CTA 结构是否完整' },
  { key: 'sellingPoints', label: '卖点密度', weight: 0.15, description: '卖点是否清晰、有证明画面、不少于3个' },
  { key: 'compliance', label: '合规性', weight: 0.15, description: '无违禁词、无夸大宣传、符合平台规范' },
  { key: 'oral', label: '口语化', weight: 0.1, description: '台词是否自然口语化，适合口播' },
  { key: 'duration', label: '时长匹配', weight: 0.1, description: '台词字数与目标时长是否匹配（÷4.5≈秒数）' },
  { key: 'visual', label: '画面感', weight: 0.05, description: 'visualPrompt 是否具体、有画面感' },
]

export interface EvalScore {
  dimension: string
  label: string
  score: number // 0-100
  comment: string
}

export interface EvalResult {
  overall: number // 加权总分
  scores: EvalScore[]
  suggestions: string[]
  model: string
}

/** 评估单个脚本 */
export async function evaluateScript(
  script: Record<string, any>,
  options: {
    modelId?: string
    category?: string
    duration?: number
    platform?: string
  } = {},
): Promise<EvalResult> {
  const model = resolveModel('llm', options.modelId)
  const duration = options.duration || 60
  const platform = options.platform || 'douyin'

  // 1. 本地合规检测（零 LLM，即时）
  const complianceResult = checkScript(
    String(script.script || ''),
    Array.isArray(script.hooks) ? script.hooks.map(String) : undefined,
    platform,
  )

  // 2. LLM 多维度评分
  const dims = EVAL_DIMENSIONS.map((d) => `${d.key}(${d.label},权重${d.weight})`).join('、')
  const prompt = [
    `评估以下带货短视频脚本，对每个维度打 0-100 分并给出简短评语。`,
    `评估维度：${dims}`,
    `目标时长：${duration}秒`,
    `目标平台：${platform}`,
    `品类：${options.category || '通用'}`,
    '',
    `脚本标题：${script.title || '未命名'}`,
    `钩子：${(script.hooks || []).join(' / ')}`,
    `正文：${script.script || ''}`,
    `卖点：${(script.sellingPoints || []).join('、')}`,
    `目标受众：${(script.targetAudience || []).join('、')}`,
    `痛点：${(script.painPoints || []).join('、')}`,
    `分镜数：${(script.scenes || []).length}`,
    '',
    '只输出 JSON：{"scores":[{"dimension":"hook","label":"钩子质量","score":85,"comment":"..."}], "suggestions":["..."]}',
  ].join('\n')

  const text = await callLlm({
    type: 'llm',
    modelId: options.modelId,
    system: '你是短视频脚本质量评估专家。只输出 JSON，不要解释文字。',
    prompt,
    json: true,
  })

  let llmData: { scores?: Array<{ dimension: string; label: string; score: number; comment: string }>; suggestions?: string[] }
  try {
    llmData = JSON.parse(text)
  } catch {
    llmData = { scores: [], suggestions: [] }
  }

  // 3. 合并本地合规检测结果
  const scores: EvalScore[] = []
  const dimMap = new Map(EVAL_DIMENSIONS.map((d) => [d.key, d]))

  for (const d of EVAL_DIMENSIONS) {
    const llmScore = llmData.scores?.find((s) => s.dimension === d.key)
    if (llmScore) {
      scores.push({
        dimension: d.key,
        label: d.label,
        score: Math.max(0, Math.min(100, Math.round(llmScore.score))),
        comment: String(llmScore.comment || ''),
      })
    } else {
      scores.push({ dimension: d.key, label: d.label, score: 50, comment: '未评估' })
    }
  }

  // 合规维度用本地检测结果覆盖
  if (complianceResult) {
    const hits = complianceResult.hits || []
    const complianceScore = Math.max(0, 100 - hits.length * 15)
    const complianceIdx = scores.findIndex((s) => s.dimension === 'compliance')
    if (complianceIdx >= 0) {
      scores[complianceIdx] = {
        dimension: 'compliance',
        label: '合规性',
        score: complianceScore,
        comment: hits.length
          ? `违禁词${hits.length}处：${hits.slice(0, 3).map((h) => h.word).join('、')}`
          : '合规通过',
      }
    }
  }

  // 4. 加权总分
  const overall = Math.round(
    scores.reduce((sum, s) => {
      const dim = dimMap.get(s.dimension)
      return sum + (s.score * (dim?.weight || 0))
    }, 0),
  )

  // 5. 建议汇总
  const suggestions = [
    ...(llmData.suggestions || []),
    ...(complianceResult?.hits?.map((h) => `合规违规：${h.word}`) || []),
  ]
  if (overall < 60) suggestions.push('整体质量偏低，建议重新生成或人工调整')
  if (overall >= 85) suggestions.unshift('脚本质量优秀，可直接使用')

  return { overall, scores, suggestions, model: model.name }
}

/** 多模型对比评估：同一脚本用多个模型分别评分 */
export async function compareModels(
  script: Record<string, any>,
  modelIds: string[],
  options: { category?: string; duration?: number; platform?: string } = {},
): Promise<EvalResult[]> {
  const results: EvalResult[] = []
  for (const modelId of modelIds) {
    try {
      const result = await evaluateScript(script, { ...options, modelId })
      results.push(result)
    } catch {
      // 单个模型失败不影响其他模型
    }
  }
  return results
}
