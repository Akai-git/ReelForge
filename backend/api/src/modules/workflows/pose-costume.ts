import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { ApiError } from '../../response.js'
import { publicUrl, requireStoredPath, storeBuffer } from '../../storage.js'
import { currentUserId } from '../../tenant.js'
import { safeFetch } from '../../security.js'
import { insertEntity } from '../data/index.js'
import { generateImageWithReferences } from '../ai/index.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// services -> src -> api -> backend
const BACKEND_ROOT = path.resolve(HERE, '../../../..')
// 参考素材已随产品本地化：/pose-costume/media/... 直接映射到 embedded 里的文件，
// 出图时读本地文件，不再回源到外部站点（外站慢/不可达会让出图直接 502）
const MEDIA_ROOT = path.resolve(BACKEND_ROOT, '../embedded/pose-costume/media')

/** 本地化素材地址 → 磁盘绝对路径；非本站参考素材（如商品图 /files）返回 null */
export function localMediaPath(url: unknown): string | null {
  const clean = String(url ?? '').split('?')[0].split('#')[0]
  if (!clean.startsWith('/pose-costume/media/')) return null
  const rel = decodeURIComponent(clean.slice('/pose-costume/media/'.length))
  const abs = path.resolve(MEDIA_ROOT, rel)
  // 防目录穿越：解析后必须仍在 MEDIA_ROOT 内
  if (abs !== MEDIA_ROOT && !abs.startsWith(`${MEDIA_ROOT}${path.sep}`)) return null
  return fs.existsSync(abs) ? abs : null
}

/**
 * 人物参考目录：内嵌子应用的 catalog.json（1499 条 character）。
 *
 * 为什么后端要读一份：平台侧「人物图片」选择器要能选参考素材，但把 3.3MB 的整份
 * catalog 丢给浏览器解析太蠢，子应用里的静态目录浏览器也拿不到分页/搜索。
 * 这里只挑 character，压成 {id,code,name,category,hair,thumb,url} 并在内存里按 mtime 缓存。
 */
const CATALOG_FILE = path.resolve(BACKEND_ROOT, '../embedded/pose-costume/public/data/catalog.json')

export interface PortraitReference {
  /** 目录里的条目 id（portrait-xxxx） */
  id: string
  /** 图片文件名主干，缩略图/原图路径都由它拼出来 */
  code: string
  name: string
  series: string
  category: string
  categoryLabel: string
  hair: string
  thumb: string
  url: string
}

interface PortraitIndex {
  items: PortraitReference[]
  categories: Array<{ id: string; label: string; count: number }>
}

let portraitIndex: { mtimeMs: number; data: PortraitIndex } | null = null

function buildPortraitIndex(): PortraitIndex {
  let mtimeMs = 0
  try {
    mtimeMs = fs.statSync(CATALOG_FILE).mtimeMs
  } catch {
    throw new ApiError(500, '人物参考目录不存在（embedded/pose-costume/public/data/catalog.json）')
  }
  if (portraitIndex && portraitIndex.mtimeMs === mtimeMs) return portraitIndex.data

  const raw = JSON.parse(fs.readFileSync(CATALOG_FILE, 'utf8')) as { items?: any[] }
  const items: PortraitReference[] = []
  const counts = new Map<string, { label: string; count: number }>()
  for (const item of raw.items || []) {
    if (item?.kind !== 'character') continue
    const code = String(item.code || '').trim()
    if (!code) continue
    const variant = Array.isArray(item.variants) ? item.variants[0] : null
    const categoryId = String(item.category?.id || 'other')
    const categoryLabel = String(item.category?.zh || item.category?.en || '人物')
    items.push({
      id: String(item.id || code),
      code,
      name: String(item.title?.zh || item.title?.en || code),
      series: String(item.series?.zh || ''),
      category: categoryId,
      categoryLabel,
      hair: String(item.portrait?.hair || ''),
      // 目录里每条人物只有一个 front 变体，路径规律固定；缺字段时按规律兜底
      thumb: String(variant?.thumbnail || `/pose-costume/media/portrait/covers/${code}.webp`),
      url: String(variant?.image || `/pose-costume/media/portrait/originals/${code}.png`),
    })
    const hit = counts.get(categoryId)
    if (hit) hit.count += 1
    else counts.set(categoryId, { label: categoryLabel, count: 1 })
  }
  const categories = Array.from(counts.entries())
    .map(([id, v]) => ({ id, label: v.label, count: v.count }))
    .sort((a, b) => b.count - a.count)
  const data = { items, categories }
  portraitIndex = { mtimeMs, data }
  return data
}

/** 人物参考分页查询：给平台侧「从角色参考库选人物」用 */
export function listPortraitReferences(query: {
  query?: string
  category?: string
  page?: number
  pageSize?: number
}): { list: PortraitReference[]; total: number; page: number; pageSize: number; categories: PortraitIndex['categories'] } {
  const { items, categories } = buildPortraitIndex()
  const keyword = String(query.query || '').trim().toLowerCase()
  const category = String(query.category || '').trim()
  const filtered = items.filter((item) => {
    if (category && category !== 'all' && item.category !== category) return false
    if (!keyword) return true
    return `${item.name} ${item.series} ${item.code}`.toLowerCase().includes(keyword)
  })
  const pageSize = Math.min(60, Math.max(1, Math.floor(query.pageSize || 24)))
  const total = filtered.length
  const page = Math.min(Math.max(1, Math.floor(query.page || 1)), Math.max(1, Math.ceil(total / pageSize)))
  return {
    list: filtered.slice((page - 1) * pageSize, page * pageSize),
    total,
    page,
    pageSize,
    categories,
  }
}

/** 姿势参考：视频创作页「人物上身图」选动作，只返回展示所需字段 */
export interface PoseReference {
  id: string
  code: string
  name: string
  series: string
  category: string
  categoryLabel: string
  thumb: string
  url: string
}

interface PoseIndex {
  items: PoseReference[]
  categories: Array<{ id: string; label: string; count: number }>
}

let poseIndex: { mtimeMs: number; data: PoseIndex } | null = null

function buildPoseIndex(): PoseIndex {
  let mtimeMs = 0
  try {
    mtimeMs = fs.statSync(CATALOG_FILE).mtimeMs
  } catch {
    throw new ApiError(500, '姿势参考目录不存在（embedded/pose-costume/public/data/catalog.json）')
  }
  if (poseIndex && poseIndex.mtimeMs === mtimeMs) return poseIndex.data

  const raw = JSON.parse(fs.readFileSync(CATALOG_FILE, 'utf8')) as { items?: any[] }
  const items: PoseReference[] = []
  const counts = new Map<string, { label: string; count: number }>()
  for (const item of raw.items || []) {
    if (item?.kind !== 'pose') continue
    const code = String(item.code || '').trim()
    if (!code) continue
    // 每个姿势有多个角度；列表里统一用正面图，避免点进去和缩略图不是同一个动作
    const variants = Array.isArray(item.variants) ? item.variants : []
    const variant = variants.find((v: any) => String(v?.angle || '').toLowerCase() === 'front') || variants[0] || {}
    const categoryId = String(item.category?.id || 'other')
    const categoryLabel = String(item.category?.zh || item.category?.en || '姿势')
    const series = String(item.series?.zh || item.series || '')
    items.push({
      id: String(item.id || code),
      code,
      name: String(item.title?.zh || item.title?.en || code),
      series,
      category: categoryId,
      categoryLabel,
      thumb: String(variant?.thumbnail || ''),
      url: String(variant?.image || variant?.original || ''),
    })
    const hit = counts.get(categoryId)
    if (hit) hit.count += 1
    else counts.set(categoryId, { label: categoryLabel, count: 1 })
  }
  const categories = Array.from(counts.entries())
    .map(([id, v]) => ({ id, label: v.label, count: v.count }))
    .sort((a, b) => b.count - a.count)
  const data = { items, categories }
  poseIndex = { mtimeMs, data }
  return data
}

/** 姿势参考分页查询：给视频创作页合成人物上身图用 */
export function listPoseReferences(query: {
  query?: string
  category?: string
  page?: number
  pageSize?: number
}): { list: PoseReference[]; total: number; page: number; pageSize: number; categories: PoseIndex['categories'] } {
  const { items, categories } = buildPoseIndex()
  const keyword = String(query.query || '').trim().toLowerCase()
  const category = String(query.category || '').trim()
  const filtered = items.filter((item) => {
    if (category && category !== 'all' && item.category !== category) return false
    if (!keyword) return true
    return `${item.name} ${item.series} ${item.code} ${item.categoryLabel}`.toLowerCase().includes(keyword)
  })
  const pageSize = Math.min(60, Math.max(1, Math.floor(query.pageSize || 24)))
  const total = filtered.length
  const page = Math.min(Math.max(1, Math.floor(query.page || 1)), Math.max(1, Math.ceil(total / pageSize)))
  return {
    list: filtered.slice((page - 1) * pageSize, page * pageSize),
    total,
    page,
    pageSize,
    categories,
  }
}

/** 拆解提示词的共同约束：去人物、去背景、忠实还原、单图输出 */
const COSTUME_DECOMPOSE_BASE = `从附图中提取服装，生成一张干净的服装参考图。
用正面平铺或隐形人台的方式整齐摆在纯白背景上；各件服装不要互相遮挡。
必须去掉人物：不要脸、头发、皮肤、身体、手、脚的人体部分，不要人台、模特姿势、动作、原图背景和家具。
忠实保留每件服装的款式、轮廓、比例、颜色、面料质感、图案和细节；图中没出现的衣服或物件不要凭空补出。
整张图只有一套服装拆解展示，不要文字、标签、水印、logo、边框，也不要拼贴多张人物或多个角度。`

/** 保留配饰：帽子、围巾、腰带、包袋、首饰等都按原图可见部分一起拆解 */
export const COSTUME_DECOMPOSE_WITH_ACCESSORIES = `${COSTUME_DECOMPOSE_BASE}
服装范围包含上衣、下装、连衣裙、外套、鞋子，以及图片中真实可见的穿戴配饰（帽子、围巾、领带、腰带、包袋、首饰、手表、眼镜）。
配饰按原图款式、颜色和材质一并平铺展示，位置贴近其搭配的服装；没出现的配饰不要补出。`

/** 仅服装本体：连配饰一起去掉，只留衣服和鞋子 */
export const COSTUME_DECOMPOSE_CLOTHING_ONLY = `${COSTUME_DECOMPOSE_BASE}
只保留图片中真实可见的上衣、下装、连衣裙、外套与鞋子的本体。
不要任何配饰：去掉帽子、围巾、领带、腰带、包袋、项链、耳环、戒指、手表、眼镜及挂件，即使原图里有也不要画出来。
服装上的纽扣、拉链、口袋、印花属于本体细节，照常保留。`


/** 用户选择：保留可见配饰 / 只要衣服本体 */
export type AccessoryMode = 'keep' | 'remove'

export function costumeDecomposePrompt(mode?: AccessoryMode): string {
  return mode === 'remove' ? COSTUME_DECOMPOSE_CLOTHING_ONLY : COSTUME_DECOMPOSE_WITH_ACCESSORIES
}

/**
 * 上传服装图 → 拆解为白底服装参考图。
 * 只走参考图编辑链路（multipart /images/edits 或 JSON /images/generations），
 * 不用纯文生图接口，避免模型用想象替代原图细节。
 * 拆解结果直接写入图片素材库（type=costume），用户不用再手动上传一次。
 */
export async function decomposeCostume(input: {
  buffer: Buffer
  filename: string
  modelId?: string
  accessories?: AccessoryMode
  name?: string
}): Promise<{ rel: string; url: string; size: number; materialId: string }> {
  const result = await generateImageWithReferences({
    modelId: input.modelId,
    prompt: costumeDecomposePrompt(input.accessories),
    images: [{ buffer: input.buffer, filename: input.filename }],
    size: '1024x1536',
  })
  const stored = storeBuffer('uploads', result, 'costume-decomposed.png')
  let materialId = ''
  try {
    const material = insertEntity('materials', {
      type: 'costume',
      name: input.name?.trim().slice(0, 80) || `服装拆解 ${new Date().toLocaleString('zh-CN', { hour12: false })}`,
      url: publicUrl(stored.url),
      preview: publicUrl(stored.url),
      rel: stored.rel,
      size: stored.size,
      format: stored.ext,
      tags: ['服装拆解', input.accessories === 'remove' ? '仅服装' : '含配饰'],
      isDefault: false,
    })
    materialId = String(material.id || '')
  } catch {
    // 素材入库失败不影响已生成的图片：用户仍可在结果面板里下载/继续使用
  }
  // 出参必须是签名后的地址：/files/* 无签名一律 403，前端拿 stored.url 会显示破图
  return { rel: stored.rel, url: publicUrl(stored.url), size: stored.size, materialId }
}

/**
 * 读取一张图片为 Buffer：本站 /files 走租户存储，外部商品图走安全出站校验。
 * 只给「用户已选中」的商品图/参考图用，不做批量抓取。
 */
export async function fetchImageSource(source: string): Promise<Buffer> {
  const url = String(source || '').trim()
  if (!url) throw new ApiError(400, '缺少图片地址')
  // 本站参考素材：直接读磁盘，绝不回源外部站点
  const media = localMediaPath(url)
  if (media) return fs.readFileSync(media)
  const local = url.replace(/^https?:\/\/[^/]+/i, '')
  const match = local.match(/^\/?files\/([^/]+)\/(.+)$/)
  if (match) {
    if (match[1] !== currentUserId()) throw new ApiError(400, '图片地址不合法')
    return fs.readFileSync(requireStoredPath(decodeURIComponent(match[2].split('?')[0])))
  }
  const response = await safeFetch(url)
  if (!response.ok) throw new ApiError(502, `商品图下载失败（HTTP ${response.status}）`)
  const buffer = Buffer.from(await response.arrayBuffer())
  if (!buffer.length) throw new ApiError(502, '商品图内容为空')
  if (buffer.length > 25 * 1024 * 1024) throw new ApiError(413, '单张图片不能超过 25MB')
  return buffer
}

/**
 * 参考组合：姿势决定动作视角，服饰决定穿搭，人物决定身份画风。
 * 三张图分别只取自己那一部分，避免把姿势图的人偶线条或服装图的模特脸带进结果。
 */
export function composePrompt(kinds: string[]): string {
  const parts: string[] = []
  if (kinds.includes('pose')) parts.push('姿势参考：只采用图中动作、重心、手部位置、腿部弯曲、遮挡关系与单一观察角度，不迁移人偶线条和关节。')
  if (kinds.includes('costume')) parts.push('服饰参考：只提取可见服装、鞋履与配饰的款式、颜色、材质和穿戴方式，穿到同一个人物身上，不复制模特的脸、站姿和陈列排版。')
  if (kinds.includes('character')) parts.push('人物参考：只保留身份、五官、脸型、发型发色、肤色与画风，不复制这张图的动作和穿着。')
  return `结合所附参考图生成一张完整的角色图。${parts.join('')}让服装随动作自然形变，人物完整着装。最终只有一张连续画面、一个人物、一个视角；禁止多面板、分栏、分镜、角色设定页、局部特写或重复人物。背景简洁，不添加文字或水印。`
}

/** 把用户选中的参考图交给图像模型做融合，结果落当前租户存储 */
export async function composeCharacter(input: {
  references: Array<{ kind: 'pose' | 'costume' | 'character'; url?: string; buffer?: Buffer; filename?: string }>
  modelId?: string
  extraPrompt?: string
  size?: string
  quality?: string
}): Promise<{ rel: string; url: string; size: number; materialId: string }> {
  if (!input.references.length) throw new ApiError(400, '请至少选择一张参考图')
  if (input.references.length > 8) throw new ApiError(400, '参考图最多 8 张')
  const kinds = [...new Set(input.references.map((r) => r.kind))]
  const kindLabel: Record<string, string> = { pose: '姿势参考', costume: '服饰参考', character: '人物参考' }
  // 图号必须和 references 数组顺序一致：角色参考库一键生图固定「姿势→服饰→人物」，
  // 其他调用方（视频创作页）也按这个顺序传，模型才知道哪张图取什么。
  const orderHint = `参考图顺序：${input.references
    .map((ref, index) => `图${index + 1}=${kindLabel[ref.kind] || ref.kind}`)
    .join('；')}。\n`
  // 图号提示放最前，后面的提示词无论来自角色参考库还是旧调用方，都按这个顺序取图。
  const supplied = input.extraPrompt?.trim()
  const prompt = `${orderHint}${supplied || composePrompt(kinds)}`
  const result = await generateImageWithReferences({
    modelId: input.modelId,
    prompt,
    images: input.references.map((ref, index) => {
      if (ref.buffer) {
        return { buffer: ref.buffer, filename: ref.filename || `${ref.kind}-${index + 1}.png` }
      }
      // 索引里的参考素材已本地化：读磁盘，避免为了三张图去外站下载（慢则超时、断了就 502）
      const media = localMediaPath(ref.url)
      if (media) {
        return { buffer: fs.readFileSync(media), filename: path.basename(media) }
      }
      return { url: ref.url || '', filename: ref.filename || `${ref.kind}-${index + 1}.png` }
    }),
    size: input.size || '1024x1536',
    quality: input.quality,
  })
  const stored = storeBuffer('uploads', result, 'character-composed.png')
  const url = publicUrl(stored.url)
  // 一键生图的结果也归档到素材（avatar）：用户在「我的生成」里能直接找到、再拿去创作，
  // 而不用回头翻任务记录。入库失败不影响这次生成结果的返回。
  let materialId = ''
  try {
    const material = insertEntity('materials', {
      type: 'avatar',
      name: `一键生图 ${new Date().toLocaleString('zh-CN', { hour12: false })}`,
      url,
      preview: url,
      rel: stored.rel,
      size: stored.size,
      format: stored.ext,
      tags: ['一键生图', ...kinds.map((kind) => kindLabel[kind]).filter(Boolean)],
      isDefault: false,
    })
    materialId = String(material.id || '')
  } catch {
    // 素材入库失败不影响已生成的图片
  }
  return { rel: stored.rel, url, size: stored.size, materialId }
}
