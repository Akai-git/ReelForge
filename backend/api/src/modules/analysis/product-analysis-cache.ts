import { db, parseJson, stringify } from '../../db.js'
import { newId, nowIso } from '../../ids.js'
import { getEntity } from '../data/index.js'
import { productDedupeKey } from './product-import.js'

export interface ProductAnalysisInput {
  /** 商品库内部记录 id（前端商品库选择器传的 productId） */
  productId?: string
  /** 平台侧商品 ID（1688 offerId 等），没有商品库记录时可直接传 */
  platformProductId?: string
  sourceUrl?: string
  platform?: string
}

export interface ProductAnalysisIdentity {
  /** 本行唯一键：优先平台商品 ID，其次规范化链接，最后商品库内部 id */
  cacheKey: string
  /** 平台侧商品 ID */
  productId: string
  /** 商品库内部记录 id */
  internalProductId: string
  /** 去掉 query / hash 后的链接键 */
  urlKey: string
  sourceUrl: string
  platform: string
}

interface AnalysisRow {
  id: string
  cache_key: string
  product_id: string
  internal_product_id: string
  url_key: string
  source_url: string
  platform: string
  data: string
  task_ids: string
  created_at: string
  updated_at: string
}

function text(value: unknown): string {
  return String(value ?? '').trim()
}

/** 从常见商品详情链接里认平台商品 ID，保证「先贴链接分析、后从商品库选择」能命中同一条缓存 */
function platformIdFromUrl(raw: string): string {
  if (!raw) return ''
  try {
    const url = new URL(raw)
    const byPath = url.pathname.match(/\/offer\/(\d+)/) || url.pathname.match(/\/(\d+)\.html/)
    if (byPath) return byPath[1]
    for (const key of ['offerId', 'offer_id', 'productId', 'product_id', 'id']) {
      const value = url.searchParams.get(key) || ''
      const digits = value.match(/\d{6,}/)?.[0]
      if (digits) return digits
    }
  } catch {
    // 非法链接交给后续 productDedupeKey 兜底
  }
  return ''
}

function libraryProduct(id: string): Record<string, any> | null {
  if (!id) return null
  try {
    return getEntity('products', id) as Record<string, any>
  } catch {
    // 不是商品库内部 id（例如调用方直接传了平台 offerId）时按平台 ID 处理
    return null
  }
}

function taskIdsOf(row: AnalysisRow): string[] {
  const list = parseJson<unknown>(row.task_ids, [])
  return Array.isArray(list) ? list.map(text).filter(Boolean) : []
}

function withMeta(row: AnalysisRow, data: Record<string, any>, fromCache: boolean): Record<string, any> {
  return {
    ...data,
    analysisId: row.id,
    fromCache,
    cachedAt: row.updated_at,
  }
}

/**
 * 把前端/路由传来的商品标识归一成可查询的键。
 * `productId` 在现有前端里是商品库内部 id；如果查不到该记录，就把它当作平台商品 ID。
 */
export function resolveProductIdentity(
  input: ProductAnalysisInput,
  contextProduct?: Record<string, any> | null,
): ProductAnalysisIdentity {
  const rawProductId = text(input.productId)
  const lib = libraryProduct(rawProductId)
  const internalProductId = lib ? text(lib.id) : ''
  const sourceUrl = text(
    lib?.sourceUrl
    || input.sourceUrl
    || contextProduct?.sourceUrl
    || contextProduct?.url,
  )
  const platformProductId = text(
    input.platformProductId
    || lib?.productId
    || contextProduct?.productId
    || (lib ? '' : rawProductId)
    || platformIdFromUrl(sourceUrl),
  )
  const urlKey = sourceUrl ? productDedupeKey({ productId: '', sourceUrl }) : ''
  const productKey = platformProductId ? `id:${platformProductId}` : ''
  const internalKey = internalProductId ? `lib:${internalProductId}` : ''
  return {
    cacheKey: productKey || urlKey || internalKey,
    productId: platformProductId,
    internalProductId,
    urlKey,
    sourceUrl,
    platform: text(input.platform || lib?.platform || contextProduct?.platform),
  }
}

function findRow(identity: ProductAnalysisIdentity): AnalysisRow | null {
  const clauses: string[] = []
  const params: string[] = []
  const add = (column: string, value: string) => {
    if (!value) return
    clauses.push(`${column} = ?`)
    params.push(value)
  }
  add('cache_key', identity.cacheKey)
  add('product_id', identity.productId)
  add('internal_product_id', identity.internalProductId)
  add('url_key', identity.urlKey)
  if (!clauses.length) return null
  return (db.prepare(`
    SELECT * FROM product_analyses
    WHERE ${clauses.join(' OR ')}
    ORDER BY updated_at DESC
    LIMIT 1
  `).get(...params) as AnalysisRow | undefined) || null
}

/** 查缓存；没有就返回 null。返回结果带 `fromCache: true` 与 `analysisId`。 */
export function findProductAnalysis(identity: ProductAnalysisIdentity): Record<string, any> | null {
  const row = findRow(identity)
  if (!row) return null
  const data = parseJson<Record<string, any> | null>(row.data, null)
  if (!data || typeof data !== 'object') return null
  return withMeta(row, data, true)
}

/** 只有真正抽到卖点/人群/痛点/钩子的结果才值得缓存，避免把「模型没配置」的空壳永久存下来 */
export function isProductAnalysisCacheable(result: Record<string, any> | null | undefined): boolean {
  if (!result?.verified) return false
  return ['sellingPoints', 'targetAudience', 'painPoints', 'hooks']
    .some((key) => Array.isArray(result[key]) && result[key].length > 0)
}

function payloadOf(result: Record<string, any>): Record<string, any> {
  const payload = { ...result }
  // 这三个是缓存读取时附加的展示字段，不写回数据库，避免下一次读出来像嵌套缓存
  delete payload.analysisId
  delete payload.fromCache
  delete payload.cachedAt
  return payload
}

function mergeTaskId(existing: string[], taskId?: string): string[] {
  const next = taskId ? [...existing, taskId] : [...existing]
  return [...new Set(next.filter(Boolean))].slice(-80)
}

/**
 * 保存（或更新）一份商品分析，并把当前创作任务挂上去。
 * 同一条缓存可能同时被多个任务复用，所以更新时不覆盖已有 task_ids。
 */
export function saveProductAnalysis(
  identity: ProductAnalysisIdentity,
  result: Record<string, any>,
  taskId?: string,
): Record<string, any> {
  const now = nowIso()
  const row = findRow(identity)
  const payload = stringify(payloadOf(result))

  if (row) {
    const nextTaskIds = mergeTaskId(taskIdsOf(row), taskId)
    const nextPlatformId = identity.productId || row.product_id
    const nextInternalId = identity.internalProductId || row.internal_product_id
    const nextUrlKey = identity.urlKey || row.url_key
    const nextSourceUrl = identity.sourceUrl || row.source_url
    const nextPlatform = identity.platform || row.platform
    db.prepare(`
      UPDATE product_analyses
      SET product_id = ?, internal_product_id = ?, url_key = ?, source_url = ?,
          platform = ?, data = ?, task_ids = ?, updated_at = ?
      WHERE id = ?
    `).run(
      nextPlatformId, nextInternalId, nextUrlKey, nextSourceUrl,
      nextPlatform, payload, stringify(nextTaskIds), now, row.id,
    )
    return withMeta(
      { ...row, product_id: nextPlatformId, internal_product_id: nextInternalId, url_key: nextUrlKey, source_url: nextSourceUrl, platform: nextPlatform, data: payload, task_ids: stringify(nextTaskIds), updated_at: now },
      payloadOf(result),
      false,
    )
  }

  if (!identity.cacheKey) return { ...payloadOf(result), fromCache: false }
  const id = newId('pa_')
  const taskIds = mergeTaskId([], taskId)
  try {
    db.prepare(`
      INSERT INTO product_analyses
        (id, cache_key, product_id, internal_product_id, url_key, source_url, platform, data, task_ids, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, identity.cacheKey, identity.productId, identity.internalProductId, identity.urlKey,
      identity.sourceUrl, identity.platform, payload, stringify(taskIds), now, now,
    )
  } catch {
    // 并发分析同一商品时唯一键可能撞车：退回更新已有那行，不把这次结果丢掉
    const raced = findRow(identity)
    if (!raced) throw new Error('商品分析保存失败')
    return saveProductAnalysis(identity, result, taskId)
  }
  return withMeta(
    {
      id, cache_key: identity.cacheKey, product_id: identity.productId,
      internal_product_id: identity.internalProductId, url_key: identity.urlKey,
      source_url: identity.sourceUrl, platform: identity.platform, data: payload,
      task_ids: stringify(taskIds), created_at: now, updated_at: now,
    },
    payloadOf(result),
    false,
  )
}

/** 缓存命中时把当前任务挂到这份分析上；返回带缓存元信息的结果。 */
export function attachTaskToProductAnalysis(
  identity: ProductAnalysisIdentity,
  taskId?: string,
): Record<string, any> | null {
  const row = findRow(identity)
  if (!row) return null
  const data = parseJson<Record<string, any> | null>(row.data, null)
  if (!data || typeof data !== 'object') return null
  let next = row
  const nextPlatformId = identity.productId || row.product_id
  const nextInternalId = identity.internalProductId || row.internal_product_id
  const nextUrlKey = identity.urlKey || row.url_key
  const nextSourceUrl = identity.sourceUrl || row.source_url
  const nextPlatform = identity.platform || row.platform
  if (taskId) {
    const taskIds = mergeTaskId(taskIdsOf(row), taskId)
    const now = nowIso()
    db.prepare(`
      UPDATE product_analyses
      SET product_id = ?, internal_product_id = ?, url_key = ?, source_url = ?,
          platform = ?, task_ids = ?, updated_at = ?
      WHERE id = ?
    `).run(
      nextPlatformId, nextInternalId, nextUrlKey, nextSourceUrl,
      nextPlatform, stringify(taskIds), now, row.id,
    )
    next = {
      ...row,
      product_id: nextPlatformId, internal_product_id: nextInternalId,
      url_key: nextUrlKey, source_url: nextSourceUrl, platform: nextPlatform,
      task_ids: stringify(taskIds), updated_at: now,
    }
  } else if (
    nextPlatformId !== row.product_id
    || nextInternalId !== row.internal_product_id
    || nextUrlKey !== row.url_key
    || nextSourceUrl !== row.source_url
    || nextPlatform !== row.platform
  ) {
    // 这次选择来自商品库，顺手把缺失的内部 id / 平台 id 补上，下次按任一键都能命中
    db.prepare(`
      UPDATE product_analyses
      SET product_id = ?, internal_product_id = ?, url_key = ?, source_url = ?, platform = ?
      WHERE id = ?
    `).run(nextPlatformId, nextInternalId, nextUrlKey, nextSourceUrl, nextPlatform, row.id)
    next = {
      ...row,
      product_id: nextPlatformId, internal_product_id: nextInternalId,
      url_key: nextUrlKey, source_url: nextSourceUrl, platform: nextPlatform,
    }
  }
  return withMeta(next, data, true)
}

/**
 * 任务/成片删除时解除引用。
 * 只有最后一个引用被删掉才清理分析记录，避免同一商品的其他任务还在用时缓存被误删。
 */
export function detachTaskFromProductAnalyses(taskId: string): void {
  const id = text(taskId)
  if (!id) return
  const rows = db.prepare('SELECT * FROM product_analyses WHERE task_ids LIKE ?').all(`%${id}%`) as AnalysisRow[]
  for (const row of rows) {
    const taskIds = taskIdsOf(row)
    if (!taskIds.includes(id)) continue
    const rest = taskIds.filter((item) => item !== id)
    if (rest.length) {
      db.prepare('UPDATE product_analyses SET task_ids = ?, updated_at = ? WHERE id = ?')
        .run(stringify(rest), nowIso(), row.id)
    } else {
      db.prepare('DELETE FROM product_analyses WHERE id = ?').run(row.id)
    }
  }
}

/** 商品从商品库删除时，一并清掉它的分析缓存 */
export function deleteProductAnalysesForProduct(product: {
  id?: string
  productId?: string
  sourceUrl?: string
}): void {
  const clauses: string[] = []
  const params: string[] = []
  const add = (column: string, value: string) => {
    if (!value) return
    clauses.push(`${column} = ?`)
    params.push(value)
  }
  add('internal_product_id', text(product.id))
  add('product_id', text(product.productId))
  const urlKey = product.sourceUrl ? productDedupeKey({ productId: '', sourceUrl: text(product.sourceUrl) }) : ''
  add('url_key', urlKey)
  if (!clauses.length) return
  db.prepare(`DELETE FROM product_analyses WHERE ${clauses.join(' OR ')}`).run(...params)
}
