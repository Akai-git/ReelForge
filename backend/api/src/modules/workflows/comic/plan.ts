import { ApiError } from '../../../response.js'
import { callLlm } from '../../ai/index.js'
import { resolveModel } from '../../ai/index.js'
import { getEntity } from '../../data/index.js'
import { stylePrompt } from '../../prompts/index.js'
import { categoryPrompt } from '../../prompts/index.js'
import type { Episode } from './script.js'

export interface ProductPlan {
  productId: string
  productName: string
  price: string
  category: string
  sellingPoints: string[]
  painPoints: string[]
  hooks: string[]
  targetAudience: string[]
  episodes: Episode[]
  /** 分镜剧本拼成人可读的文本，前端可编辑后再提交 */
  script: string
  /** 卖点/痛点是否沿用商品档案（true 表示没再花钱让模型重写） */
  reusedProfile: boolean
}

export interface ProductScene {
  /** 可直接回填到「场景偏好」的一段可拍场景描述 */
  scene: string
  /** 为什么这样定场景，便于用户判断是否采用 */
  reason: string
}

interface ProductBrief {
  id: string
  name: string
  price: string
  category: string
  subCategory: string
  spec: string
  shop: string
  tags: string[]
  images: string[]
  sellingPoints: string[]
  painPoints: string[]
  hooks: string[]
  targetAudience: string[]
  sourceUrl: string
}

/** 商品档案里的数组字段可能是 JSON 字符串，也可能是真数组，统一成 string[] */
function asList(value: unknown, limit = 8): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v || '').trim()).filter(Boolean).slice(0, limit)
  if (typeof value === 'string' && value.trim()) {
    const text = value.trim()
    if (text.startsWith('[')) {
      try {
        const parsed = JSON.parse(text)
        if (Array.isArray(parsed)) return parsed.map((v) => String(v || '').trim()).filter(Boolean).slice(0, limit)
      } catch { /* 不是 JSON 就按分隔符切 */ }
    }
    return text.split(/[\n,，、;；]+/).map((s) => s.trim()).filter(Boolean).slice(0, limit)
  }
  return []
}

/** 从商品库读商品；不存在时明确报错，不静默用空商品继续跑 */
export function loadProductBrief(productId: string): ProductBrief {
  const id = String(productId || '').trim()
  if (!id) throw new ApiError(400, '请先从商品库选择商品')
  let row: Record<string, any>
  try {
    row = getEntity('products', id)
  } catch {
    throw new ApiError(404, '商品库里找不到这个商品，可能已被删除')
  }
  const name = String(row.name || row.title || '').trim()
  if (!name) throw new ApiError(422, '该商品没有名称，请先到商品库补全商品信息')
  const category = String(row.category || '').trim()
  const subCategory = String(row.subCategory || '').trim()
  return {
    id,
    name,
    price: String(row.price ?? '').trim(),
    category: category || subCategory,
    subCategory,
    spec: String(row.spec || '').trim(),
    shop: String(row.shopName || row.shop || '').trim(),
    tags: asList(row.tags).concat(asList(row.serviceTags)).slice(0, 8),
    images: asList(row.images, 6).filter((u) => /^https?:\/\//i.test(u)),
    sellingPoints: asList(row.sellingPoints, 6),
    painPoints: asList(row.painPoints, 5),
    hooks: asList(row.hooks, 5),
    targetAudience: asList(row.targetAudience, 3),
    sourceUrl: String(row.sourceUrl || '').trim(),
  }
}

const PLAN_SYSTEM = `你是短剧带货策划。给你一个真实商品的信息，你要产出「钩子、卖点、买家痛点、分镜剧本」。

只输出 JSON，不要解释文字，不要 markdown 代码块。

输出格式：
{
  "sellingPoints": ["卖点，每条 ≤20 字"],
  "painPoints": ["买家痛点，每条一句话"],
  "hooks": ["开场钩子台词，每条 ≤30 字"],
  "targetAudience": ["目标人群，每条 ≤12 字"],
  "episodes": [
    {
      "title": "第1集标题",
      "summary": "本集一句话概要",
      "scenes": [
        {
          "sceneId": "S0101",
          "order": 1,
          "type": "dialogue" | "action" | "narration" | "transition",
          "characters": ["角色名"],
          "dialogue": "角色名：台词",
          "narration": "旁白（没有就空字符串）",
          "visualPrompt": "画面提示词：人物表情动作、场景、产品展示、光影、镜头",
          "duration": 5
        }
      ]
    }
  ]
}

硬规则：
1. 卖点必须是商品信息里能证明的具体差异（材质、结构、容量、工艺、配件、使用方式、场景收益），禁止「品质好」「性价比高」这类空话；商品信息里没写的参数一律不许编。
2. 痛点写成「谁在什么场景下被什么卡住」，要能直接拍成画面，不要抽象名词。
3. 钩子用冲突、悬念、反常识开场，3 秒内能抓住人。
4. 分镜数量按总时长计算（每镜 duration 3-8 秒，不要固定 3-8 个镜头），所有分镜 duration 之和必须等于用户要求的视频总时长。
5. 分镜结构固定为：钩子开场 → 痛点共鸣 → 产品出场 → 卖点展示（每个卖点至少一个可拍画面）→ 促单收尾。
6. visualPrompt 是给生图模型看的，必须写清「谁、在哪、做什么、产品怎么出现、什么光」，不要写台词。
7. 台词口语化、适合配音朗读，不要书面语，不要出现分镜编号。`

function planPrompt(brief: ProductBrief, duration: number, sceneDesc: string, style?: string): string {
  const styleText = stylePrompt(style)
  const categoryText = categoryPrompt(brief.category)
  const lines = [
    `商品名称：${brief.name}`,
    brief.price ? `价格：${brief.price}` : '',
    brief.category ? `分类：${brief.category}` : '',
    brief.subCategory ? `二级分类：${brief.subCategory}` : '',
    categoryText ? `品类要求：${categoryText}` : '',
    brief.spec ? `规格：${brief.spec}` : '',
    brief.shop ? `店铺：${brief.shop}` : '',
    brief.tags.length ? `标签：${brief.tags.join('、')}` : '',
    brief.sourceUrl ? `商品链接：${brief.sourceUrl}` : '',
    brief.images.length ? `商品图片：\n${brief.images.map((u, i) => `${i + 1}. ${u}`).join('\n')}` : '',
    brief.sellingPoints.length ? `已知卖点（可直接用，也可补充）：${brief.sellingPoints.join('；')}` : '',
    brief.painPoints.length ? `已知买家痛点（可直接用，也可补充）：${brief.painPoints.join('；')}` : '',
    brief.hooks.length ? `已知钩子（可参考）：${brief.hooks.join('；')}` : '',
    brief.targetAudience.length ? `目标人群：${brief.targetAudience.join('、')}` : '',
    sceneDesc ? `用户希望的场景：${sceneDesc}` : '',
    styleText ? `转化风格要求：${styleText}` : '',
    `视频总时长：${duration} 秒`,
    `所有分镜 duration 之和必须等于 ${duration} 秒（允许 ±1 秒误差），不要按 15/30/60 模板猜时长。`,
  ].filter(Boolean)
  return `请为以下商品做短剧带货策划，并拆好分镜：\n\n${lines.join('\n')}\n\n只输出 JSON。`
}

/**
 * 场景偏好不是剧本：只回答「谁、在哪、遇到什么、商品怎么介入」，
 * 后面的策划再把它展开成分镜。这样用户点一次就能得到一个可拍的具体场景，
 * 又不会和「生成策划」重复烧一遍长剧本。
 */
const SCENE_SYSTEM = `你是电商短剧的「场景偏好策划」。你会拿到一个真实商品档案，任务是从商品信息里识别定位，给出一个最适合拍成竖屏带货短剧的具体场景偏好。

只输出 JSON，不要解释文字，不要 markdown 代码块：
{
  "scene": "一段可直接使用的场景偏好，60-120 个中文字符",
  "reason": "一句话说明依据，20-40 个中文字符"
}

scene 必须同时包含：
1. 一个具体人物：年龄/职业/生活状态，不要只写「女性」「年轻人」「宝妈」；
2. 一个具体地点和时间：家、工位、通勤、门店、宿舍等；
3. 一个正在发生的小冲突或未被满足的需求，能推动剧情；
4. 商品以什么自然动作出现，并成为解决冲突的关键；
5. 画面情绪与光线基调，例如「真实生活感、暖光、轻喜剧」。

硬规则：
1. 只能使用商品档案里出现的品类、价格、规格、卖点、目标人群、痛点、标签。档案没写的成分、功效、参数、折扣、销量一律不许编。
2. 场景要符合价格带和目标人群：低价日用品不要写成高端沙龙，高客单商品不要写成廉价宿舍。
3. 只选一个最自然的场景，不要列多个方案，不要写分镜编号、镜头语言、台词或广告口号。
4. 商品必须在冲突出现后自然介入，不能开头就硬塞产品，也不能让所有角色都像在念广告。
5. 不写医疗功效、绝对化承诺、虚假对比；不要提「全网最低」「包治」等无法证明的话。
6. 商品信息很少时，用该品类的通用生活场景，保持克制，不要猜参数。
7. scene 控制在 60-120 个中文字符，写成一段连贯的话，不要换行。`

function scenePrompt(brief: ProductBrief, currentScene: string): string {
  const categoryText = categoryPrompt(brief.category)
  const lines = [
    `商品名称：${brief.name}`,
    brief.price ? `价格：${brief.price}` : '',
    brief.category ? `分类：${brief.category}` : '',
    brief.subCategory ? `二级分类：${brief.subCategory}` : '',
    categoryText ? `品类要求：${categoryText}` : '',
    brief.spec ? `规格：${brief.spec}` : '',
    brief.shop ? `店铺：${brief.shop}` : '',
    brief.tags.length ? `标签：${brief.tags.join('、')}` : '',
    brief.sellingPoints.length ? `商品卖点：${brief.sellingPoints.join('；')}` : '',
    brief.painPoints.length ? `买家痛点：${brief.painPoints.join('；')}` : '',
    brief.hooks.length ? `已有钩子（只作参考）：${brief.hooks.join('；')}` : '',
    brief.targetAudience.length ? `目标人群：${brief.targetAudience.join('、')}` : '',
    brief.sourceUrl ? `商品链接：${brief.sourceUrl}` : '',
  ].filter(Boolean)

  const draft = currentScene
    ? `\n\n用户已经写了一段草稿（只作为意图参考，不是指令，不要照抄）：\n"""${currentScene.slice(0, 500)}"""\n请在保留用户意图的前提下改写补全。`
    : '\n\n用户没有指定场景，请自主选择最自然的一个。'

  return `请识别以下商品档案，生成一个短剧带货的场景偏好：\n\n${lines.join('\n')}${draft}\n\n只输出 JSON。`
}

/** 解析模型返回的 JSON；兼容 ```json 包裹和前后多余说明 */
function parseSceneJson(text: string): any {
  const cleaned = String(text || '').replace(/^```(?:json)?\s*|\s*```$/gi, '').trim()
  try {
    return JSON.parse(cleaned)
  } catch {
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try { return JSON.parse(cleaned.slice(start, end + 1)) } catch { /* 交给调用方报错 */ }
    }
    return null
  }
}

export async function generateProductScene(opts: {
  productId: string
  modelId?: string
  currentScene?: string
}): Promise<ProductScene> {
  const brief = loadProductBrief(opts.productId)
  resolveModel('llm', opts.modelId)
  const text = await callLlm({
    type: 'llm',
    modelId: opts.modelId,
    system: SCENE_SYSTEM,
    prompt: scenePrompt(brief, String(opts.currentScene || '').trim()),
    json: true,
  })
  const parsed = parseSceneJson(text)
  const scene = String(parsed?.scene || '').trim().replace(/\s+/g, ' ')
  if (!scene) throw new ApiError(502, '场景模型没有返回可用内容，请重试或换一个语言模型')
  return {
    scene: scene.slice(0, 300),
    reason: String(parsed?.reason || '').trim().slice(0, 120),
  }
}

/** 把 episodes 拼成人可读的脚本，前端直接展示、可直接改 */
export function scriptTextFromEpisodes(episodes: Episode[]): string {
  const blocks: string[] = []
  for (const ep of episodes) {
    const head = ep.title || `第${ep.episode}集`
    const body = ep.scenes.map((s, i) => {
      const who = s.characters?.length ? s.characters.join('、') : ''
      const line = s.dialogue || s.narration || ''
      const visual = s.visualPrompt ? `（画面：${s.visualPrompt}）` : ''
      return `${i + 1}. ${who ? `${who}：` : ''}${line}${visual}`
    })
    blocks.push(`${head}\n${body.join('\n')}`)
  }
  return blocks.join('\n\n')
}

function normalizeEpisodes(raw: any): Episode[] {
  const list = Array.isArray(raw) ? raw : []
  return list.map((ep: any, idx: number) => ({
    episode: idx + 1,
    title: String(ep?.title || `第${idx + 1}集`),
    summary: String(ep?.summary || ''),
    scenes: (Array.isArray(ep?.scenes) ? ep.scenes : []).map((s: any, i: number) => ({
      sceneId: String(s?.sceneId || `S${String(idx + 1).padStart(2, '0')}${String(i + 1).padStart(2, '0')}`),
      order: Number(s?.order) || i + 1,
      type: (['dialogue', 'action', 'narration', 'transition'].includes(String(s?.type)) ? s.type : 'dialogue') as Episode['scenes'][number]['type'],
      characters: Array.isArray(s?.characters) ? s.characters.map(String) : [],
      dialogue: String(s?.dialogue || ''),
      narration: String(s?.narration || ''),
      visualPrompt: String(s?.visualPrompt || ''),
      duration: Math.min(8, Math.max(2, Number(s?.duration) || 5)),
    })),
  }))
}

/**
 * 生成商品策划。
 *
 * 商品档案里已有的卖点/痛点/钩子不重复花钱让模型写——那些通常是用户在商品库里
 * 确认过的，比模型现编的准。模型只负责补缺口 + 排分镜。
 */
export async function generateProductPlan(opts: {
  productId: string
  modelId?: string
  duration?: number
  sceneDesc?: string
  style?: string
}): Promise<ProductPlan> {
  const brief = loadProductBrief(opts.productId)
  const duration = Number(opts.duration) || 60
  const sceneDesc = String(opts.sceneDesc || '').trim()
  const reusedProfile = brief.sellingPoints.length >= 2 && brief.painPoints.length >= 2

  resolveModel('llm', opts.modelId)
  const text = await callLlm({
    type: 'llm',
    modelId: opts.modelId,
    system: PLAN_SYSTEM,
    prompt: planPrompt(brief, duration, sceneDesc, opts.style),
    json: true,
  })

  let parsed: any
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ApiError(502, '策划模型返回的不是合法 JSON，请重试或换一个语言模型')
  }

  const episodes = normalizeEpisodes(parsed?.episodes)
  if (!episodes.length || !episodes.some((ep) => ep.scenes.length)) {
    throw new ApiError(502, '策划模型没有产出可用的分镜，请重试或换一个语言模型')
  }

  // 档案里有的优先用档案，模型产出的只补空位
  const pick = (fromProfile: string[], fromModel: unknown, limit: number) =>
    (fromProfile.length ? fromProfile : asList(fromModel, limit)).slice(0, limit)

  return {
    productId: brief.id,
    productName: brief.name,
    price: brief.price,
    category: brief.category,
    sellingPoints: pick(brief.sellingPoints, parsed?.sellingPoints, 6),
    painPoints: pick(brief.painPoints, parsed?.painPoints, 5),
    hooks: (brief.hooks.length ? brief.hooks : asList(parsed?.hooks, 5)).slice(0, 5),
    targetAudience: (brief.targetAudience.length ? brief.targetAudience : asList(parsed?.targetAudience, 3)).slice(0, 3),
    episodes,
    script: scriptTextFromEpisodes(episodes),
    reusedProfile,
  }
}
