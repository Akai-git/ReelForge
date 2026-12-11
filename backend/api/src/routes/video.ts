import fs from 'node:fs'
import { Readable, Transform } from 'node:stream'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { ApiError, ok, sendError } from '../response.js'
import { getEntity, listEntities, deleteEntity, updateEntity } from '../modules/data/index.js'
import { analyzeContent, generateScript, startVideoJob } from '../modules/workflows/index.js'
import { analyzeTrendVideo } from '../modules/workflows/index.js'
import { resolveLinkProductContext } from '../modules/analysis/index.js'
import { buildProductProfile, profileToAnalysis } from '../modules/analysis/index.js'
import {
  attachTaskToProductAnalysis,
  detachTaskFromProductAnalyses,
  findProductAnalysis,
  isProductAnalysisCacheable,
  resolveProductIdentity,
  saveProductAnalysis,
} from '../modules/analysis/index.js'
import { analyzeVideoLink, isVideoLink } from '../modules/workflows/index.js'
import { transcribe, callLlm } from '../modules/ai/index.js'
import { sliceVideo } from '../modules/workflows/index.js'
import { checkScript } from '../modules/prompts/index.js'
import { buildHookPrompt } from '../modules/prompts/index.js'
import { stylePrompt } from '../modules/prompts/index.js'
import { evaluateScript, compareModels } from '../services/llm-eval.js'
import { kouboAutoEdit } from '../modules/workflows/index.js'
import { storeBuffer, publicUrl, requireStoredPath, removeStored, resignStoredUrl } from '../storage.js'
import { getTask, listTasks, taskStatusCounts, taskToBusiness, cancelTask, createTask, updateTask, deleteTask, type TaskStatus } from '../modules/jobs/index.js'
import { assertSafeOutboundUrl, safeFetch } from '../security.js'
import { config } from '../config.js'
import { resolveModel } from '../modules/ai/index.js'
import type { MultipartFile } from '@fastify/multipart'

/**
 * 收 multipart 的文件与字段。
 *
 * **文件必须在循环里读完**：busboy 的文件流有背压，不消费就不会吐下一个 part、
 * 请求也永远不结束（前端 upload 到 99% 后一直转圈，最终 ECONNRESET）。
 * 返回对象保留 `toBuffer()`，调用方写法不用改。
 */
async function collectParts(parts: AsyncIterable<any>): Promise<{ files: MultipartFile[]; fields: Record<string, string> }> {
  const files: MultipartFile[] = []
  const fields: Record<string, string> = {}
  for await (const part of parts) {
    if (part.type === 'file') {
      const buffer: Buffer = await part.toBuffer()
      files.push({
        fieldname: part.fieldname,
        filename: part.filename,
        mimetype: part.mimetype,
        encoding: part.encoding,
        buffer,
        toBuffer: async () => buffer,
      } as unknown as MultipartFile)
    } else {
      fields[part.fieldname] = String(part.value ?? '')
    }
  }
  return { files, fields }
}

/**
 * 创作/复刻既接受 JSON，也接受 multipart（人物图、音色文件在 FormData 里）。
 * 文件先落到当前租户目录，再把签名 URL 交给云端视频模型。
 */
async function readJobInput(req: FastifyRequest): Promise<Record<string, any>> {
  const contentType = String(req.headers['content-type'] || '')
  if (!/^multipart\/form-data/i.test(contentType)) return (req.body || {}) as Record<string, any>

  const { files, fields } = await collectParts(req.parts())
  const body: Record<string, any> = {}
  const jsonFields = ['script', 'analysisResult', 'parsedInfo', 'input', 'preferences', 'trendSource']
  // FormData 会把布尔值转成 "true"/"false" 字符串，若原样透传，后端 `!!body.addSubtitle`
  // 对 "false" 也恒为 true（关掉字幕实际仍生成）。这里按字段名还原布尔值。
  const booleanFields = ['addSubtitle', 'enhanceQuality', 'keepExpression', 'autoGenerate']
  for (const [key, value] of Object.entries(fields)) {
    if (jsonFields.includes(key)) {
      try { body[key] = JSON.parse(value) } catch { body[key] = value }
    } else if (booleanFields.includes(key) && (value === 'true' || value === 'false')) {
      body[key] = value === 'true'
    } else {
      body[key] = value
    }
  }
  for (const file of files) {
    const buffer = await file.toBuffer()
    const stored = storeBuffer('uploads', buffer, file.filename)
    const url = publicUrl(stored.url)
    if (file.fieldname === 'avatarImage') {
      body.avatarUrl = url
      body.avatarRel = stored.rel
    } else if (file.fieldname === 'voiceAudio') {
      body.voiceUrl = url
      body.voiceRel = stored.rel
    } else {
      body.images = [...(body.images || []), url]
    }
  }
  return body
}

export async function videoRoutes(app: FastifyInstance): Promise<void> {
  // 解析商品链接：先取真实数据（商品库 → 页面抓取），再核验图片可达、
  // 抽取卖点/人群/年龄/痛点。都拿不到就 428 引导登录或导入，绝不用链接推演。
  const analyzeProductLink = async (body: Record<string, any>) => {
    const url = String(body.url || '').trim()
    if (!url) throw new ApiError(400, '请提供链接')
    const platform = String(body.platform || '').trim()
    const taskId = String(body.taskId || '').trim()
    const identityInput = {
      productId: body.productId ? String(body.productId) : undefined,
      platformProductId: body.platformProductId ? String(body.platformProductId) : undefined,
      sourceUrl: url,
      platform,
    }

    // 先按链接 / 商品库 id 查缓存：命中就不抓页面、不调用视觉/文本模型。
    // force=true 是「重新识别」，用于商品资料或模型换过之后手动刷新。
    let identity = resolveProductIdentity(identityInput)
    if (body.force !== true) {
      const cached = findProductAnalysis(identity)
      if (cached) return attachTaskToProductAnalysis(identity, taskId) || cached
    }

    const context = await resolveLinkProductContext(url, platform)
    // 商品库命中或页面抓取后可能补出平台商品 ID，再查一次：
    // 同一个 1688 offer 用不同分享链接进来时，也能命中同一条分析。
    identity = resolveProductIdentity(identityInput, context.product)
    if (body.force !== true) {
      const cached = findProductAnalysis(identity)
      if (cached) return attachTaskToProductAnalysis(identity, taskId) || cached
    }

    const profile = await buildProductProfile({
      raw: context.product,
      source: context.source,
      sourceLabel: context.sourceLabel,
      sourceUrl: url,
      platform,
      // 页面显式选的语言模型：同类配了多个平台时不能替用户决定用哪个
      modelId: body.modelId ? String(body.modelId) : undefined,
    })
    const result = profileToAnalysis(profile)
    // 只缓存真正抽到卖点/人群/痛点的结果；没配模型时返回的是空壳，
    // 存下来会让用户配好模型后仍然只能一直复用空结果。
    if (isProductAnalysisCacheable(result)) {
      return saveProductAnalysis(identity, result, taskId)
    }
    return { ...result, fromCache: false }
  }

  app.post('/api/video/parse', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const url = String(body.url || '').trim()
      // 复刻页传的是视频链接（抖音/快手/小红书/B站）：走页面公开文本拆解，不套商品 428 闸门；
      // 商品商城链接仍走商品分析链路。两类站点在 video-link-analysis / product-link-service 分开识别。
      const result = isVideoLink(url)
        ? await analyzeVideoLink({ url, platform: body.platform, modelId: body.modelId })
        : await analyzeProductLink(body)
      // 同时给出展开字段与 parsedInfo 包裹，任务详情与即时解析两条路径结构一致
      return ok({ ...result, parsedInfo: result })
    } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/video/analyze/url', async (req, reply) => {
    try {
      return ok(await analyzeProductLink((req.body || {}) as Record<string, any>))
    } catch (error) { return sendError(reply, error) }
  })

  // 商品图创作已于 2026-12-07 下线：入口只走商品链接，/video/analyze/images 一并移除，
  // 保留一个明确的 410 让旧客户端/脚本拿到「为什么不行」而不是 404。
  app.post('/api/video/analyze/images', async (_req, reply) => {
    return reply.code(410).send({ code: 410, message: '商品图创作已下线，请改用商品链接创作' })
  })

  app.post('/api/video/analyze/video', async (req, reply) => {
    try {
      const { files } = await collectParts(req.parts())
      if (!files.length) throw new ApiError(400, '没有收到视频')
      const file = files[0]
      const buffer = await file.toBuffer()
      const stored = storeBuffer('uploads', buffer, file.filename)
      // 有 ASR 模型就转写真实台词后再分析；没有配置或识别失败时只登记文件，绝不伪造结果
      let transcript = ''
      let warning = ''
      try {
        transcript = await transcribe({ audio: buffer, filename: file.filename })
      } catch (error) {
        warning = error instanceof Error ? error.message : '语音识别失败'
      }
      const video = { url: publicUrl(stored.url), rel: stored.rel }
      if (!transcript.trim()) {
        return ok({
          video, transcript: '', hooks: [], script: '', sellingPoints: [],
          targetAudience: [], painPoints: [], scenes: [],
          warning: warning || '未识别到台词，请先配置默认 ASR 模型',
        })
      }
      const analysis = await analyzeContent({ kind: 'video', content: transcript })
      return ok({ ...analysis, transcript, video })
    } catch (error) { return sendError(reply, error) }
  })

  // 从爆款链接下载原片 → ASR 转写 → LLM 拆解：复刻页的「分析中心」入口。
  // 与上传分析返回同一套字段，前端可以复用同一个回填/保存逻辑。
  app.post('/api/video/analyze/trend', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const url = String(body.url || '').trim()
      if (!url) throw new ApiError(400, '请提供爆款视频链接')
      const result = await analyzeTrendVideo({
        url,
        platform: body.platform ? String(body.platform) : undefined,
        modelId: body.modelId ? String(body.modelId) : undefined,
      })
      return ok({ ...result, parsedInfo: result })
    } catch (error) { return sendError(reply, error) }
  })

  app.post('/api/video/script', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      if (!body.type || (!body.profile && !body.analysisResult)) throw new ApiError(400, '缺少素材类型或商品资料')
      const script = await generateScript({
        type: body.type,
        // 以用户确认过的商品资料为准；老调用只传 analysisResult 时也能用
        analysisResult: body.profile || body.analysisResult,
        preferences: body.preferences,
        category: body.category,
        style: body.style,
        duration: Number(body.duration) || undefined,
        // 分镜构图必须跟着画幅走：9:16 要留字幕安全区，16:9 要留信息区
        ratio: body.ratio ? String(body.ratio) : undefined,
        modelId: body.modelId,
      })
      return ok(script)
    } catch (error) { return sendError(reply, error) }
  })

  // 钩子 A/B：一次生成多版不同类型钩子，供挑选或测款（纯 LLM，不落库）
  app.post('/api/video/script/hooks', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      if (!body.title?.trim() && !(body.sellingPoints || []).length) {
        throw new ApiError(400, '请提供商品名称或卖点')
      }
      const prompt = buildHookPrompt({
        title: body.title,
        sellingPoints: Array.isArray(body.sellingPoints) ? body.sellingPoints.map(String) : [],
        category: body.category,
        count: body.count,
      })
      const text = await callLlm({
        type: 'llm',
        modelId: body.modelId,
        system: [
          '你是电商短视频编导，按 hook-3s-script 输出前 3 秒开场。只输出 JSON，不要解释文字。',
          '每条钩子必须同时给台词（≤18 字）、第一帧画面（商品或痛点，不用 logo 片头）、花字（≤10 字，不是台词逐字重复）。',
          '禁用绝对化或无法证明的说法，对比用「普通款」，不得编造价格/参数/销量。',
        ].join('\n\n'),
        prompt,
        json: true,
      })
      const cleaned = String(text || '').replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
      let data: Record<string, any>
      try {
        data = JSON.parse(cleaned)
      } catch {
        throw new ApiError(502, '模型返回的钩子不是合法 JSON，请重试')
      }
      const arr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : [])
      return ok({
        hooks: arr(data.hooks),
        types: arr(data.types),
        visuals: arr(data.visuals),
        captions: arr(data.captions),
      })
    } catch (error) { return sendError(reply, error) }
  })

  // 违禁词检测：本地词表即时返回；传了 modelId 时再补一层 AI 复核。
  // 本地词表是硬底线（绝不能因模型失败而漏检），AI 复核只作增强，失败静默降级。
  app.post('/api/video/script/check', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const scriptText = String(body.script || '').trim()
      if (!scriptText) throw new ApiError(400, '请提供脚本正文')
      const local = checkScript(scriptText, body.hooks, body.platform)
      // 没给模型：保持原来的纯本地即时行为
      if (!body.modelId) return ok(local)
      try {
        // 本地词表跑全量（快且不能漏检），送 AI 的部分限量，避免超长脚本烧 token / 拖超时
        const hooks = Array.isArray(body.hooks)
          ? body.hooks.slice(0, 50).map((h) => String(h).slice(0, 100)).join('；').slice(0, 1000)
          : ''
        const text = await callLlm({
          type: 'llm',
          modelId: String(body.modelId),
          system: '你是广告法合规审核员。只输出 JSON，不要解释文字。',
          prompt: [
            '检查以下带货脚本的合规风险：绝对化用语（最/第一/顶级/国家级/100%）、虚假功效与医疗承诺、编造的价格/销量/评分/认证、贬低具名竞品、版权素材风险。',
            `脚本：${scriptText.slice(0, 4000)}`,
            hooks ? `钩子：${hooks}` : '',
            '只输出 JSON：{"risk":"low|medium|high","issues":[{"phrase":"原文短语","reason":"风险原因","suggestion":"改写建议"}]}；无风险时 issues 为空数组。',
          ].filter(Boolean).join('\n'),
          json: true,
        })
        let parsed: { risk?: string; issues?: Array<{ phrase: string; reason: string; suggestion: string }> } = {}
        try { parsed = JSON.parse(text) } catch { /* 输出非 JSON 时按无风险处理 */ }
        return ok({ ...local, aiReview: { risk: parsed.risk || 'low', issues: Array.isArray(parsed.issues) ? parsed.issues : [] } })
      } catch {
        // AI 复核失败不影响本地词表结果
        return ok(local)
      }
    } catch (error) { return sendError(reply, error) }
  })

  // 脚本质量评估：多维度评分（钩子/结构/卖点/合规/口语化/时长/画面感）
  app.post('/api/video/script/evaluate', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      if (!body.script) throw new ApiError(400, '请提供脚本')
      const result = await evaluateScript(body.script, {
        modelId: body.modelId,
        category: body.category,
        duration: body.duration ? Number(body.duration) : undefined,
        platform: body.platform,
      })
      return ok(result)
    } catch (error) { return sendError(reply, error) }
  })

  // 发布文案：标题 / 话题 / 描述。
  // 依赖 LLM；没配模型时由 resolveModel 抛业务错误，前端提示去设置。
  app.post('/api/video/script/publish-copy', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const title = String(body.title || '').trim()
      const script = String(body.script || '').trim()
      if (!title && !script) throw new ApiError(400, '请提供视频标题或脚本正文')
      const platform = String(body.platform || 'douyin')
      const system = [
        '你是短视频发布文案专家。为带货视频写发布标题、话题标签和描述。只输出 JSON，不要解释文字。',
        '字段：titles(string[]，3条，每条≤30字)、hashtags(string[]，5-8个)、description(string，80字内)。',
        '标题要有点击欲但不做绝对化承诺；话题覆盖品类词+场景词+热点泛词；描述口语化、带行动号召，不编造价格销量。',
      ].join('\n')
      const text = await callLlm({
        type: 'llm',
        modelId: body.modelId ? String(body.modelId) : undefined,
        system,
        prompt: `目标平台：${platform}\n视频标题：${title || '（无）'}\n脚本正文：${script.slice(0, 1200) || '（无）'}\n请生成发布文案。`,
        json: true,
      })
      let parsed: { titles?: string[]; hashtags?: string[]; description?: string } = {}
      try { parsed = JSON.parse(text) } catch { /* 非 JSON 时返回空，前端提示重试 */ }
      return ok({
        titles: Array.isArray(parsed.titles) ? parsed.titles.map(String).slice(0, 5) : [],
        hashtags: Array.isArray(parsed.hashtags) ? parsed.hashtags.map(String).slice(0, 10) : [],
        description: String(parsed.description || '').slice(0, 300),
      })
    } catch (error) { return sendError(reply, error) }
  })

  // 多模型对比评估：同一脚本用多个模型分别评分
  app.post('/api/video/script/compare', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      if (!body.script) throw new ApiError(400, '请提供脚本')
      const modelIds = Array.isArray(body.modelIds) ? body.modelIds.map(String) : []
      if (!modelIds.length) throw new ApiError(400, '请提供至少一个模型 ID')
      const results = await compareModels(body.script, modelIds, {
        category: body.category,
        duration: body.duration ? Number(body.duration) : undefined,
        platform: body.platform,
      })
      return ok(results)
    } catch (error) { return sendError(reply, error) }
  })

  // 视频切片：长视频 → 高光竖屏切片（集成 AutoClip/FunClip 思路，用本机 ffmpeg + ASR + LLM）
  app.post('/api/video/slice', async (req, reply) => {
    try {
      const { files, fields } = await collectParts(req.parts())
      if (!files.length) throw new ApiError(400, '没有收到视频')
      const file = files[0]
      // 切片时用的语音识别模型由页面显式指定，不传则走默认
      const result = await sliceVideo(await file.toBuffer(), file.filename, fields.asrModelId || undefined)
      return ok(result)
    } catch (error) { return sendError(reply, error) }
  })

  // 口播自动剪辑（koubo-pipeline）：静音检测 + 能量评分 + 高光切片
  app.post('/api/video/koubo', async (req, reply) => {
    try {
      const { files, fields } = await collectParts(req.parts())
      if (!files.length) throw new ApiError(400, '没有收到视频')
      const file = files[0]
      const result = await kouboAutoEdit(await file.toBuffer(), file.filename, fields.asrModelId || undefined)
      return ok(result)
    } catch (error) { return sendError(reply, error) }
  })

  // 视频复刻 / 创作：启动逻辑共用，差异仅在字段来源与必填校验
  const startVideoTask = async (req: FastifyRequest, kind: 'clone' | 'create') => {
    const body = await readJobInput(req)
    // 提交前先解析一次视频模型：不存在 / 类型不对 / 已停用都当场报错，
    // 别等任务排队跑起来再在后台失败（用户只看到「排队中」然后失败）
    resolveModel('video', body.modelId ? String(body.modelId) : undefined)
    if (body.cloneModelId) resolveModel('voice-clone', String(body.cloneModelId))
    if (kind === 'clone') {
      if (!body.sourceUrl && !body.script) throw new ApiError(400, '请提供源链接或脚本')
      const prompt = String(body.script?.script || body.script || body.sourceUrl || '')
      const task = startVideoJob({
        kind,
        prompt,
        sourceUrl: body.sourceUrl,
        sourcePlatform: body.sourcePlatform,
        script: body.script,
        analysis: body.parsedInfo,
        duration: Number(body.duration) || undefined,
        ratio: body.ratio,
        width: Number(body.width) || undefined,
        height: Number(body.height) || undefined,
        imageUrl: body.avatarUrl || body.imageUrl,
        avatarRel: body.avatarRel,
        voiceRel: body.voiceRel,
        voiceId: body.voiceId,
        modelId: body.modelId,
        ttsModelId: body.ttsModelId ? String(body.ttsModelId) : undefined,
        cloneModelId: body.cloneModelId ? String(body.cloneModelId) : undefined,
        voice: body.voice ? String(body.voice) : body.voiceId ? String(body.voiceId) : undefined,
        addSubtitle: !!body.addSubtitle,
        input: body,
        trendSource: body.trendSource,
      })
      return ok({ taskId: task.id, status: task.status, progress: task.progress })
    }
    const script = body.script || {}
    const prompt = String(script.script || body.prompt || '')
    if (!prompt) throw new ApiError(400, '缺少脚本内容，无法生成视频')
    if (body.cloneModelId) resolveModel('voice-clone', String(body.cloneModelId))
    const task = startVideoJob({
      kind,
      prompt,
      script,
      // 创作页分析阶段的前端 id：后端复用同一条记录，刷新后脚本/时长/尺寸/成片都在
      taskId: /^vct_[A-Za-z0-9_-]{1,80}$/.test(String(body.taskId || '')) ? String(body.taskId) : undefined,
      analysis: body.analysisResult,
      input: body.input || body,
      duration: Number(body.duration) || undefined,
      ratio: body.ratio,
      resolution: body.resolution ? String(body.resolution) : undefined,
      width: Number(body.width) || undefined,
      height: Number(body.height) || undefined,
      imageUrl: body.avatarUrl || body.imageUrl,
      avatarRel: body.avatarRel,
      voiceRel: body.voiceRel,
      voiceId: body.voiceId,
      modelId: body.modelId,
      ttsModelId: body.ttsModelId ? String(body.ttsModelId) : undefined,
      cloneModelId: body.cloneModelId ? String(body.cloneModelId) : undefined,
      voice: body.voice ? String(body.voice) : body.voiceId ? String(body.voiceId) : undefined,
      addSubtitle: !!body.addSubtitle,
    })
    return ok({ taskId: task.id, status: task.status, progress: task.progress })
  }

  /** 复刻改写：把原片台词逐句改写成同商品的复刻文案 */
  app.post('/api/video/clone/rewrite', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      // 条数与总字数都封顶：这个接口直接打 LLM，无限输入等于给在线租户一个烧 token /
      // 拖住任务线程的口子。单句 200 字、最多 200 句、合计 8000 字。
      const rawLines = (Array.isArray(body.lines) ? body.lines : [])
        .map((l: any) => String(l || '').trim().slice(0, 200))
        .filter(Boolean)
      const lines: string[] = []
      let used = 0
      for (const line of rawLines) {
        if (lines.length >= 200 || used + line.length > 8000) break
        lines.push(line)
        used += line.length
      }
      if (!lines.length) throw new ApiError(400, '请先解析出原片台词')

      const style = stylePrompt(body.style ? String(body.style) : '')
      const system = [
        '你是短视频复刻文案改写专家。把原片逐句台词改写成同一商品的复刻口播文案。',
        '只输出 JSON：{"lines":["..."]}，条数必须与输入完全一致，一句对一句。',
        '规则：每句保留原句的信息功能与节奏（钩子仍是钩子、卖点仍是卖点、结尾仍是促单），',
        '每句长度接近原文（中文约 4-5 字/秒，3 秒说完的句子不要写成 20 字）；',
        '不搬竞品品牌名、不编造价格/销量/资质/功效，不做绝对化承诺；口语化、可直接配音。',
        style ? `同时遵守以下转化风格要求：${style}` : '',
      ].filter(Boolean).join('\n')

      const prompt = [
        body.title ? `商品：${String(body.title).slice(0, 80)}` : '',
        Array.isArray(body.sellingPoints) && body.sellingPoints.length
          ? `卖点：${body.sellingPoints.map(String).join('、').slice(0, 200)}`
          : '',
        `原片台词（共 ${lines.length} 句）：`,
        lines.map((l: string, i: number) => `${i + 1}. ${l}`).join('\n'),
      ].filter(Boolean).join('\n')

      const text = await callLlm({
        type: 'llm',
        modelId: body.modelId ? String(body.modelId) : undefined,
        system,
        prompt,
        json: true,
      })

      let parsed: { lines?: unknown } = {}
      try { parsed = JSON.parse(text) } catch { /* 非 JSON 交给下面按句数兜底 */ }
      let out = Array.isArray(parsed.lines) ? parsed.lines.map((l) => String(l ?? '').trim()) : []
      // 句数必须与原文对齐：多给截断、少给留空，避免左右对照错行
      out = lines.map((_, i) => out[i] || '')
      if (!out.some(Boolean)) throw new ApiError(502, '模型没有给出可用的复刻文案，请重试')

      return ok({ lines: out, count: out.length })
    } catch (error) { return sendError(reply, error) }
  })

  // 视频复刻：创建任务并把生成放到后台队列
  app.post('/api/video/clone', async (req, reply) => {
    try { return await startVideoTask(req, 'clone') } catch (error) { return sendError(reply, error) }
  })

  // 镜像表废弃后，clone/create 查询统一走 tasks 表，形状适配给前端旧端点
  app.get('/api/video/clone/:id', async (req, reply) => {
    try {
      const { id } = req.params as { id: string }
      return ok(taskToBusiness(getTask(id)))
    } catch (error) { return sendError(reply, error) }
  })

  app.get('/api/video/clone', async (req, reply) => {
    try {
      const q = req.query as Record<string, string>
      // 前端传业务状态词（pending/generating…），映射回统一任务状态再过滤
      const unifiedStatus = ({ pending: 'queued', generating: 'running' } as Record<string, string>)[q.status || '']
      const page = Number(q.page) || 1
      const pageSize = Number(q.pageSize) || 20
      const result = listTasks('clone', unifiedStatus, pageSize, (page - 1) * pageSize)
      return ok({ ...result, list: result.list.map(taskToBusiness), page, pageSize })
    } catch (error) { return sendError(reply, error) }
  })

  // 视频创作
  app.post('/api/video/create', async (req, reply) => {
    try { return await startVideoTask(req, 'create') } catch (error) { return sendError(reply, error) }
  })

  app.get('/api/video/create/:id', async (req, reply) => {
    try {
      const { id } = req.params as { id: string }
      return ok(taskToBusiness(getTask(id)))
    } catch (error) { return sendError(reply, error) }
  })

  app.get('/api/video/create', async (req, reply) => {
    try {
      const q = req.query as Record<string, string>
      const unifiedStatus = ({ pending: 'queued', generating: 'running' } as Record<string, string>)[q.status || '']
      const page = Number(q.page) || 1
      const pageSize = Number(q.pageSize) || 20
      const result = listTasks('create', unifiedStatus, pageSize, (page - 1) * pageSize)
      return ok({ ...result, list: result.list.map(taskToBusiness), page, pageSize })
    } catch (error) { return sendError(reply, error) }
  })

  // 视频库
  app.get('/api/videos', async (req, reply) => {
    try {
      const q = req.query as Record<string, string>
      // type / taskId 都可筛：漫剧提交后只拿到 taskId，要按它把成片取回来
      const whereParts: string[] = []
      const params: any[] = []
      if (q.type) { whereParts.push('type = ?'); params.push(q.type) }
      if (q.taskId) { whereParts.push('task_id = ?'); params.push(q.taskId) }
      const result = listEntities('videos', {
        where: whereParts.length ? whereParts.join(' AND ') : undefined,
        params,
        page: Number(q.page) || 1,
        pageSize: Number(q.pageSize) || 20,
      })
      // 出参统一重签：库里可能是早年存下的无签名地址，或 24h 前签发的旧链接，
      // 原样返回会让前端 <video src> 直接吃 403（成片看着像丢了）
      return ok({
        ...result,
        list: result.list.map((v: any) => ({
          ...v,
          url: resignStoredUrl(v.url),
          thumbnail: resignStoredUrl(v.thumbnail),
        })),
      })
    } catch (error) { return sendError(reply, error) }
  })

  // 下载成片：云端返回的地址由服务端代理，本地文件按当前租户解析，绝不信任前端传来的路径
  app.get('/api/videos/:id/download', async (req, reply) => {
    try {
      const { id } = req.params as { id: string }
      const video = getEntity('videos', id) as Record<string, any> | null
      if (!video?.url) throw new ApiError(404, '这条视频还没有可下载的文件', 404)
      const filename = `${video.taskId || video.id}.${video.format || 'mp4'}`.replace(/[^\w.-]/g, '_')
      reply.header('Content-Disposition', `attachment; filename="${filename}"`)
      // 自己服务上的 /files/ 链接直接走本地文件，既避免 SSRF 也避免绕一圈自请求
      const selfPrefix = `${config.publicBaseUrl}/files/`
      const storedRef = video.url.startsWith(selfPrefix)
        ? video.url.slice(config.publicBaseUrl.length)
        : video.url
      if (!/^https?:\/\//i.test(storedRef)) {
        const local = requireStoredPath(storedRef)
        if (!local) throw new ApiError(404, '视频文件不存在或已清理', 404)
        reply.header('Content-Type', 'video/mp4')
        return reply.send(fs.createReadStream(local))
      }

      // 云端地址：校验目标、限制体积与超时，防止把成片表当成内网探测器
      assertSafeOutboundUrl(video.url)
      const upstream = await safeFetch(video.url, { signal: AbortSignal.timeout(60_000) })
      if (!upstream.ok || !upstream.body) throw new ApiError(502, '视频文件拉取失败', 502)
      const size = Number(upstream.headers.get('content-length') || 0)
      if (size > 500 * 1024 * 1024) throw new ApiError(413, '视频文件超过 500MB，请使用原地址下载', 413)
      // content-length 可能被伪造或缺失：流上累计真实字节数，超限立即报错并销毁上游流
      const maxBytes = 500 * 1024 * 1024
      let downloaded = 0
      const limiter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          downloaded += chunk.length
          if (downloaded > maxBytes) {
            callback(new ApiError(413, '视频文件超过 500MB，请使用原地址下载', 413))
            return
          }
          callback(null, chunk)
        },
      })
      const source = Readable.fromWeb(upstream.body as any)
      source.pipe(limiter)
      limiter.on('error', () => {
        source.destroy()
        void (upstream.body as any)?.cancel?.().catch(() => {})
      })
      reply.header('Content-Type', upstream.headers.get('content-type') || 'video/mp4')
      return reply.send(limiter)
    } catch (error) { return sendError(reply, error) }
  })

  app.get('/api/videos/:id', async (req, reply) => {
    try {
      const { id } = req.params as { id: string }
      const video = getEntity('videos', id) as Record<string, any> | null
      if (!video) return ok(video)
      return ok({
        ...video,
        url: resignStoredUrl(video.url),
        thumbnail: resignStoredUrl(video.thumbnail),
      })
    } catch (error) { return sendError(reply, error) }
  })

  // 成片信息编辑（标题 / 状态 / 备注）：只更新记录，不动已存文件
  app.patch('/api/videos/:id', async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id
      const body = (req.body || {}) as Record<string, any>
      const patch: Record<string, any> = {}
      for (const key of ['title', 'type', 'status', 'thumbnail', 'description']) {
        if (body[key] !== undefined) patch[key] = String(body[key])
      }
      return ok(updateEntity('videos', id, patch))
    } catch (error) { return sendError(reply, error) }
  })

  app.delete('/api/videos/:id', async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id
      const video = getEntity('videos', id) as Record<string, any>
      deleteEntity('videos', id)
      // 成片删了，关联的商品分析也解除引用；同一商品还有别的任务在用时保留缓存。
      detachTaskFromProductAnalyses(String(video.taskId || ''))
      // 成片文件随记录一起清理，避免租户目录里堆积孤儿文件。
      // 本地文件存的是绝对地址（publicBaseUrl + /files/...），要先还原成存储相对路径。
      if (typeof video.url === 'string') {
        const selfPrefix = `${config.publicBaseUrl}/files/`
        const storedRef = video.url.startsWith(selfPrefix)
          ? video.url.slice(config.publicBaseUrl.length)
          : (/^https?:\/\//i.test(video.url) ? '' : video.url)
        if (storedRef) removeStored(storedRef)
      }
      return ok(null)
    } catch (error) { return sendError(reply, error) }
  })

  // 任务中心：统一任务列表（真实任务表，queue_jobs 已废弃）
  app.get('/api/tasks', async (req, reply) => {
    try {
      const q = req.query as Record<string, string>
      const page = Number(q.page) || 1
      const pageSize = Number(q.pageSize) || 20
      const result = listTasks(q.kind, q.status, pageSize, (page - 1) * pageSize, q.q)
      // 与 listEntities 的分页契约保持一致，前端分页器可直接消费
      return ok({ ...result, page, pageSize })
    } catch (error) { return sendError(reply, error) }
  })

  // 任务中心顶栏统计：一次 GROUP BY 返回各状态数量
  app.get('/api/tasks/summary', async (_req, reply) => {
    try { return ok(taskStatusCounts()) } catch (error) { return sendError(reply, error) }
  })

  // 取消任务：调用队列服务的 AbortController，不再只改一条本地记录
  app.post('/api/tasks/:id/cancel', async (req, reply) => {
    try {
      return ok(cancelTask((req.params as { id: string }).id))
    } catch (error) { return sendError(reply, error) }
  })

  app.get('/api/tasks/:id', async (req, reply) => {
    try {
      return ok(getTask((req.params as { id: string }).id))
    } catch (error) { return sendError(reply, error) }
  })

  // 任务中心的手工登记：只创建记录，不启动执行器；真正的生成仍走 /api/video/* 或自动化入口
  const TASK_KINDS = new Set(['clone', 'create', 'digital_human', 'batch', 'feishu', 'analytics', 'publish', 'trends', 'schedule', 'skill'])
  app.post('/api/tasks', async (req, reply) => {
    try {
      const body = (req.body || {}) as Record<string, any>
      const kind = String(body.kind || '')
      if (!TASK_KINDS.has(kind)) throw new ApiError(400, '不支持的任务类型')
      // 创作页要按分析阶段的 vct_ id 登记，出片时复用同一条；其他 id 不接受，避免覆盖别人的任务
      const requestedId = String(body.id || '')
      const id = /^vct_[A-Za-z0-9_-]{1,80}$/.test(requestedId) ? requestedId : undefined
      return ok(createTask({ id, kind: kind as any, data: (body.data && typeof body.data === 'object' ? body.data : {}) }))
    } catch (error) { return sendError(reply, error) }
  })

  app.patch('/api/tasks/:id', async (req, reply) => {
    try {
      const id = (req.params as { id: string }).id
      const body = (req.body || {}) as Record<string, any>
      const task = getTask(id)
      const patch: Record<string, any> = {}
      const allowed: TaskStatus[] = ['queued', 'running', 'completed', 'failed', 'canceled']
      if (body.status !== undefined) {
        if (!allowed.includes(body.status)) throw new ApiError(400, '不支持的任务状态')
        patch.status = body.status as TaskStatus
      }
      if (body.progress !== undefined) patch.progress = Number(body.progress) || 0
      const data = { ...task.data }
      if (body.priority !== undefined) data.priority = String(body.priority)
      if (body.data && typeof body.data === 'object') Object.assign(data, body.data)
      if (Object.keys(data).length) patch.data = data
      return ok(updateTask(id, patch))
    } catch (error) { return sendError(reply, error) }
  })

  app.delete('/api/tasks/:id', async (req, reply) => {
    try {
      deleteTask((req.params as { id: string }).id)
      return ok(null)
    } catch (error) { return sendError(reply, error) }
  })
}
