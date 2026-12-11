import axios, { AxiosInstance, AxiosRequestConfig, AxiosResponse } from 'axios'
import { ElMessage } from 'element-plus'

/**
 * 探测类请求（服务是否可用、登录态查询）用 `silent: true` 标记：
 * 失败时不弹全局红条，交由调用方内联提示。避免设置页因发布服务未启动而满屏报错。
 */
const isSilent = (config?: AxiosRequestConfig): boolean => Boolean((config as any)?.silent)

/**
 * 把 axios 异常换成带**中文原因**的 Error。
 *
 * 为什么必须换：axios 的 error.message 永远是 `Request failed with status code 502`
 * 这种英文，后端明明返回了 `{code, message}`（例如「飞书返回 10014：app secret invalid」），
 * 页面 `catch (e) { ElMessage.error(e.message) }` 却只能拿到英文 —— 用户看到「应用凭证有问题：
 * Request failed with status code 502」，既不知道哪错了也不知道该改什么。静默请求（silent）
 * 更糟：连全局提示都没有，只剩这串英文。这里统一带上后端 message，同时保留原始字段，
 * 调用方要判断 401 / response.data 仍然可用。
 */
const rejectWithMessage = (message: string, source: any): Promise<never> => {
  const err = new Error(message) as Error & Record<string, any>
  err.response = source?.response
  err.config = source?.config
  err.code = source?.code
  err.isAxiosError = true
  return Promise.reject(err)
}

/** 无需登录也能调用的路径：不触发 401 跳转 */
const PUBLIC_PATHS = [
  '/auth/setup/status', '/auth/setup', '/auth/login',
]

// 创建axios实例
const createApiClient = (): AxiosInstance => {
  const client = axios.create({
    baseURL: import.meta.env.VITE_API_BASE_URL || '/api',
    timeout: 30000,
    // 会话存在 httpOnly Cookie 里，浏览器自动携带；JS 不接触令牌，规避 XSS 窃取
    withCredentials: true,
    headers: {
      'Content-Type': 'application/json',
    },
  })

  // 请求头无需再注入令牌：Cookie 由浏览器在同源/凭证请求中自动带上。
  // 模型配置只存服务端租户库，浏览器不再透传任何模型引用或密钥。

  // 响应拦截器
  client.interceptors.response.use(
    (response: AxiosResponse) => {
      const { data } = response
      // 统一处理响应格式
      if (data && typeof data === 'object' && 'code' in data) {
        if (data.code !== 200 && data.code !== 0) {
          if (!isSilent(response.config)) ElMessage.error(data.message || '请求失败')
          return Promise.reject(new Error(data.message || '请求失败'))
        }
        return data.data
      }
      return response.data
    },
    (error) => {
      if (error.response) {
        const { status, data } = error.response
        // 业务明细（后端中文原因）保留，前缀统一成用户能看懂的中文提示
        const detail = String(data?.message || '')
        const friendly: Record<number, string> = {
          400: '请求未完成',
          401: '没有登录或登录已失效',
          403: '没有权限访问',
          404: '请求的资源不存在',
          409: '数据已被其他人修改，请刷新后重试',
          422: '内容不符合要求',
          429: '操作过于频繁，请稍后再试',
          500: '服务器内部错误',
          501: '功能未配置（服务端缺少必要配置）',
          502: '调用平台接口失败',
          503: '服务暂不可用，请稍后重试',
          504: '上游服务响应超时',
        }
        const prefix = friendly[status] || `请求失败 (${status})`
        const message = detail && detail !== prefix ? `${prefix}：${detail}` : prefix
        const silent = isSilent(error.config)
        switch (status) {
          case 401: {
            // 账号到期 / 停用 / 会话失效：Cookie 无效时踢回登录页。
            // 若当前就在登录/向导页，只提示不跳转，避免循环。
            window.dispatchEvent(new Event('auth:unauthorized'))
            if (!silent) ElMessage.warning(message)
            const url = error.config?.url || ''
            const isPublic = PUBLIC_PATHS.some((p) => url === p || url.startsWith(p + '/') || url.startsWith(p + '?'))
            if (!isPublic && window.location.pathname !== '/login' && window.location.pathname !== '/setup') {
              const redirect = encodeURIComponent(window.location.pathname + window.location.search)
              window.location.href = `/login?redirect=${redirect}`
            }
            break
          }
          case 403:
          case 404:
          case 409:
          case 429:
          case 500:
          case 501:
          case 502:
          case 503:
          case 504:
          default:
            if (!silent) ElMessage.error(message)
        }
        return rejectWithMessage(message, error)
      } else if (error.code === 'ECONNABORTED') {
        if (!isSilent(error.config)) ElMessage.error('请求超时')
        return rejectWithMessage('请求超时（服务端处理时间过长）', error)
      } else {
        if (!isSilent(error.config)) ElMessage.error('网络错误，请检查连接')
        return rejectWithMessage('网络错误，请检查与服务端的连接', error)
      }
    }
  )

  return client
}

export const api = createApiClient()

// 响应拦截器已经把 {code,data} 解包成业务数据，AxiosInstance 的返回值
// 在类型上仍是 AxiosResponse<T>，但运行时其实就是 T。直接 as T 即可，
// 绝不能再取 .data —— 否则真实后端返回的数据会被二次解包成 undefined。

// 通用请求方法：统一返回业务数据
export const request = {
  get: <T = any>(url: string, config?: AxiosRequestConfig) => api.get(url, config).then((res) => res as T),
  post: <T = any>(url: string, data?: any, config?: AxiosRequestConfig) => api.post(url, data, config).then((res) => res as T),
  put: <T = any>(url: string, data?: any, config?: AxiosRequestConfig) => api.put(url, data, config).then((res) => res as T),
  delete: <T = any>(url: string, config?: AxiosRequestConfig) => api.delete(url, config).then((res) => res as T),
  patch: <T = any>(url: string, data?: any, config?: AxiosRequestConfig) => api.patch(url, data, config).then((res) => res as T),
}

// 文件上传/下载单独放宽超时：500MB 级视频在 30 秒内传不完
const LONG_TIMEOUT = 30 * 60 * 1000

// 文件上传
export const uploadFile = <T = any>(
  url: string,
  file: File,
  onProgress?: (progress: number) => void,
  /** 额外表单字段（例如 asrModelId）：后端 readJobInput / collectParts 会一起读出来 */
  extra?: Record<string, string | undefined>,
) => {
  const formData = new FormData()
  formData.append('file', file)
  for (const [key, value] of Object.entries(extra || {})) {
    if (value) formData.append(key, value)
  }

  return api.post(url, formData, {
    timeout: LONG_TIMEOUT,
    headers: { 'Content-Type': 'multipart/form-data' },
    onUploadProgress: (progressEvent) => {
      if (onProgress && progressEvent.total) {
        const progress = Math.round((progressEvent.loaded * 100) / progressEvent.total)
        onProgress(progress)
      }
    },
  }).then((res) => res as T)
}

// 下载文件：blob 会被响应拦截器原样返回（没有 code 字段），直接就是 Blob
const downloadFile = (url: string, filename?: string) => {
  return api.get(url, { responseType: 'blob', timeout: LONG_TIMEOUT }).then((res) => {
    const blob = res as unknown as Blob
    const blobUrl = window.URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = blobUrl
    link.download = filename || 'download'
    document.body.appendChild(link)
    link.click()
    document.body.removeChild(link)
    window.URL.revokeObjectURL(blobUrl)
  })
}

/** 入参含 File 时改走 multipart：文件单独 append，复杂字段序列化成 JSON 字符串 */
function hasFile(data: Record<string, any>): boolean {
  return Object.values(data).some((v) => v instanceof File)
}

function toTaskFormData(data: Record<string, any>): FormData {
  const form = new FormData()
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined || value === null) continue
    if (value instanceof File) form.append(key, value)
    else if (typeof value === 'object') form.append(key, JSON.stringify(value))
    else form.append(key, String(value))
  }
  return form
}

/** 拆解后的单个镜头：制作方式来自 rea-video 的分类体系（实拍/AI/代码渲染…） */
export interface DecomposeShot {
  index: number
  start: number
  end: number
  method: string
  description: string
  confidence: number | null
  keyframe: string
  keyframeUrl: string
}

/** rea-video 能力探测：available=false 时按 hint 修复（通常是没跑 install.sh 或缺 ffmpeg） */
export interface ReaVideoHealth {
  available: boolean
  message: string
  hint: string
  vlm: boolean
}

/** 采集内核就绪：available=false 是没构建/落后于源码；available=true 但 platforms 全未登录则搜不到东西 */
export interface CrawlHealth {
  available: boolean
  message: string
  hint?: string
  platforms: Array<{ id: string; label: string; logged_in: boolean; user?: string | null }>
  home: string
}

// 视频相关API
export const videoApi = {
  // 视频复刻
  parseVideoUrl: (url: string, platform: string) =>
    request.post('/video/parse', { url, platform }),

  startCloneTask: (data: {
    sourceUrl: string
    sourcePlatform: string
    script?: string
    avatarImage?: File
    avatarUrl?: string
    voiceAudio?: File
    voiceId?: string
    /** TTS 配音模型：脚本台词逐句合成配音，字幕按真实语音时长对齐 */
    ttsModelId?: string
    /** 音色克隆模型：Kokoro / 音色库样音会上传到它换取 voice_id */
    cloneModelId?: string
    /** 成片画幅：9:16 三平台通用 / 3:4 小红书原生 */
    ratio?: string
    addSubtitle?: boolean
    /** 视频模型 / 语音识别模型：复刻同样由用户显式指定 */
    modelId?: string
    asrModelId?: string
    /** 关联的爆款来源（爆款库选片），随任务落库便于回溯 */
    trendSource?: { id: string; title: string; cover?: string; sourceUrl?: string; platform?: string }
  }) =>
    hasFile(data)
      ? request.post('/video/clone', toTaskFormData(data), {
          timeout: LONG_TIMEOUT,
          headers: { 'Content-Type': 'multipart/form-data' },
        })
      : request.post('/video/clone', data),

  getCloneTask: (id: string) => request.get(`/video/clone/${id}`),

  // 复刻改写：原片台词 → 本品复刻文案（逐句对齐，走 video-clone 能力位的技能）
  rewriteCloneScript: (data: { lines: string[]; title?: string; sellingPoints?: string[]; modelId?: string; style?: string }) =>
    request.post('/video/clone/rewrite', data, { timeout: LONG_TIMEOUT }),

  // 视频拆解（rea-video）：逐镜判断制作方式，输出分镜与画面描述。
  // rea-video 内嵌在 backend/services/rea-video/，由后端直接 spawn 调用。
  decomposeVideo: (data: {
    video?: File
    videoUrl?: string
    lang?: string
    vlm?: boolean
    autoScript?: boolean
    category?: string
    style?: string
    duration?: number
    modelId?: string
  }) =>
    hasFile(data)
      ? request.post('/video/decompose', toTaskFormData(data), {
          timeout: LONG_TIMEOUT,
          headers: { 'Content-Type': 'multipart/form-data' },
        })
      : request.post('/video/decompose', data),
  getDecomposeTask: (id: string) => request.get(`/video/decompose/${id}`),
  /** 视频拆解任务列表（后端已就绪，页面暂未接入） —— 暂无调用方，删前请连同后端路由一起下线 */
  listDecomposeTasks: (params?: { page?: number; pageSize?: number }) =>
    request.get('/video/decompose', { params }),
  cancelDecomposeTask: (id: string) => request.post(`/video/decompose/${id}/cancel`),
  deleteDecomposeTask: (id: string) => request.delete(`/video/decompose/${id}`),
  // 能力探测：没装 rea-video 或缺 ffmpeg 时给出明确修复提示，而不是提交后才失败
  reaVideoHealth: () => request.get('/rea-video/health'),

  // 视频切片：长视频 → 高光竖屏切片（本机 ffmpeg + ASR + LLM）
  sliceVideo: (file: File, asrModelId?: string) => uploadFile('/video/slice', file, undefined, { asrModelId }),

  // 口播自动剪辑（koubo-pipeline）：静音检测 + 能量评分 + 高光切片
  /** 口播自动剪辑（后端 /video/koubo 已就绪，页面暂未接入） —— 暂无调用方，删前请连同后端路由一起下线 */
  kouboAutoEdit: (file: File, asrModelId?: string) => uploadFile('/video/koubo', file, undefined, { asrModelId }),

// 视频创作
// 分析现在要做：页面可达性探测 → 图片逐张核验 → 模型看图抽取卖点/人群
// 商品图创作已下线（2026-12-07），创作入口只走链接；后端 /video/analyze/images 已返回 410
analyzeProductUrl: (
  url: string,
  platform: string,
  modelId?: string,
  options?: {
    /** 当前创作任务：后端把分析缓存和任务关联，删任务时一起清理 */
    taskId?: string
    /** 商品库内部 id */
    productId?: string
    /** 平台侧商品 id；商品库选择器会带过来 */
    platformProductId?: string
    /** 强制重新分析，不吃缓存 */
    force?: boolean
  },
) =>
  request.post('/video/analyze/url', { url, platform, modelId, ...options }, { timeout: 180000 }),

  analyzeVideo: (file: File, config?: any) =>
    uploadFile('/video/analyze/video', file).then((res) => ({ ...res, config })),

  // 从爆款/视频链接下载原片后做 ASR + 拆解；复刻页作为分析中心使用
  analyzeTrendVideo: (data: { url: string; platform?: string; modelId?: string }) =>
    request.post('/video/analyze/trend', data, { timeout: LONG_TIMEOUT }),

  generateScript: (data: {
    type: 'image' | 'link' | 'video'
    /** 用户确认过的商品资料；后端优先用它，老调用只传 analysisResult 也兼容 */
    profile?: any
    analysisResult?: any
    preferences?: any
    category?: string
    style?: string
    duration?: number
    ratio?: string
    /** 用户在本页选的语言模型；同类多平台时必须显式传 */
    modelId?: string
  }) => request.post('/video/script', data, { timeout: 180000 }),

  // 钩子 A/B：一次生成多版不同类型钩子
  generateHooks: (data: { title?: string; sellingPoints?: string[]; category?: string; count?: number }) =>
    request.post('/video/script/hooks', data),

  // 违禁词检测：纯本地，即时返回
  checkScript: (data: { script: string; hooks?: string[]; modelId?: string }) =>
    request.post('/video/script/check', data),

  // 脚本质量评估：多维度评分
  evaluateScript: (data: { script: any; modelId?: string; category?: string; duration?: number; platform?: string }) =>
    request.post<{ overall: number; scores: { dimension: string; label: string; score: number; comment: string }[]; suggestions: string[]; model: string }>('/video/script/evaluate', data),

  // 多模型对比评估
  compareScripts: (data: { script: any; modelIds: string[]; category?: string; duration?: number; platform?: string }) =>
    request.post('/video/script/compare', data),

  // 发布文案：标题 / 话题 / 描述（挂「发布文案」技能）
  publishCopy: (data: { title?: string; script?: string; platform?: string; modelId?: string }) =>
    request.post<{ titles: string[]; hashtags: string[]; description: string }>('/video/script/publish-copy', data),

  startCreateTask: (data: {
    script: any
    /** 复用分析阶段登记的任务 id，保证分析/出片/成片是同一条记录 */
    taskId?: string
    avatarImage?: File
    avatarUrl?: string
    /** 商品图直出时的首帧图；与 avatarUrl 二选一，优先 avatarUrl */
    imageUrl?: string
    voiceAudio?: File
    voiceId?: string
    /** TTS 配音模型：脚本台词逐句合成配音，字幕按真实语音时长对齐 */
    ttsModelId?: string
    /** 音色克隆模型：Kokoro / 音色库样音会上传到它换取 voice_id */
    cloneModelId?: string
    addSubtitle?: boolean
    /** 成片时长（秒）与画面尺寸：后端按 duration 出片、按 width×height 校验成片 */
    duration?: number
    ratio?: string
    /** 分辨率档位（720p/1080p…）：width/height 已按它折算，提交用于任务记录 */
    resolution?: string
    width?: number
    height?: number
    /** 用户选的视频生成模型：不传则由后端取默认 */
    modelId?: string
  }) =>
    hasFile(data)
      ? request.post('/video/create', toTaskFormData(data), {
          timeout: LONG_TIMEOUT,
          headers: { 'Content-Type': 'multipart/form-data' },
        })
      : request.post('/video/create', data),

  getCreateTask: (id: string) => request.get(`/video/create/${id}`),

  // 视频库
  getVideos: (params?: { page: number; pageSize: number; type?: string; taskId?: string }) =>
    request.get('/videos', { params }),

  deleteVideo: (id: string) => request.delete(`/videos/${id}`),

  downloadVideo: (id: string) => downloadFile(`/videos/${id}/download`),

  // 本地视频生成（MoneyPrinterTurbo 风格：topic → LLM脚本 → 素材匹配 → TTS → FFmpeg）
  localGenerate: (data: { topic: string; modelId?: string; duration?: number; ratio?: string; ttsModelId?: string; cloneModelId?: string; voice?: string; addSubtitle?: boolean; script?: any; productImageUrl?: string; characterImageUrl?: string; category?: string; style?: string }) =>
    request.post('/videos/local-generate', data),
  localGenerateBatch: (data: { items: { topic: string; modelId?: string; duration?: number; ratio?: string; ttsModelId?: string; cloneModelId?: string; voice?: string; addSubtitle?: boolean; script?: any; productImageUrl?: string; characterImageUrl?: string; category?: string; style?: string }[] }) =>
    request.post('/videos/local-generate/batch', data),

  // 短剧带货生成（ArcReel 风格：带货脚本 → 剧本拆解 → 分镜 → 漫画面板 → TTS → FFmpeg）
  comicGenerate: (data: { sourceText: string; productId?: string; avatarUrl?: string; modelId?: string; duration?: number; ratio?: string; resolution?: string; ttsModelId?: string; cloneModelId?: string; imageModelId?: string; videoModelId?: string; voice?: string; addSubtitle?: boolean; characterConsistency?: boolean; style?: string }) =>
    request.post('/comic/generate', data),
  comicAutoGenerate: (data: { productId: string; script?: string; episodes?: any[]; sceneDesc?: string; avatarUrl?: string; modelId?: string; duration?: number; clipSeconds?: number; ratio?: string; resolution?: string; ttsModelId?: string; cloneModelId?: string; imageModelId?: string; videoModelId?: string; voice?: string; addSubtitle?: boolean; characterConsistency?: boolean; style?: string }) =>
    request.post('/comic/auto-generate', data),
  /** 商品详情 → 场景偏好（只生成一段可拍场景，不生成完整策划；慢模型给足 120s） */
  comicProductScene: (data: { productId: string; modelId?: string; currentScene?: string }) =>
    request.post('/comic/product-scene', data, { timeout: 120000 }),
  /** 后台策划：提交后轮询，慢模型不会撞浏览器/nginx 的 180s 超时 */
  comicProductPlanJob: (data: { productId: string; modelId?: string; duration?: number; sceneDesc?: string; style?: string }) =>
    request.post('/comic/product-plan/jobs', data),
  comicProductPlanJobStatus: (id: string) =>
    request.get(`/comic/product-plan/jobs/${encodeURIComponent(id)}`),
  comicTasks: () => request.get('/comic/tasks'),
  comicTask: (id: string) => request.get(`/comic/tasks/${id}`),
}

// 素材库API
export const materialApi = {
  upload: (file: File, type: string, tags?: string[], name?: string) => {
    const formData = new FormData()
    formData.append('file', file)
    formData.append('type', type)
    if (name) formData.append('name', name)
    if (tags) formData.append('tags', JSON.stringify(tags))
    return request.post('/materials', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    })
  },

  getList: (params?: { type?: string; page: number; pageSize: number; includeTags?: string; excludeTags?: string }) =>
    request.get('/materials', { params }),

  get: (id: string) => request.get(`/materials/${id}`),

  delete: (id: string) => request.delete(`/materials/${id}`),

  update: (id: string, data: { name?: string; tags?: string[] }) =>
    request.patch(`/materials/${id}`, data),
}

// 角色参考库（内嵌子应用）只读接口：人物参考 1499 条，走服务端分页 + 搜索
export const referenceApi = {
  portraits: (params: { query?: string; category?: string; page?: number; pageSize?: number }) =>
    request.get('/reference/portraits', { params }),
  poses: (params: { query?: string; category?: string; page?: number; pageSize?: number }) =>
    request.get('/reference/poses', { params }),
  /** 拆解商品图：multipart 兼容原有上传接口，这里只传 imageUrl 让服务端下载 */
  decomposeByUrl: (data: { imageUrl: string; modelId?: string; name?: string }) => {
    const form = new FormData()
    form.append('imageUrl', data.imageUrl)
    if (data.modelId) form.append('modelId', data.modelId)
    if (data.name) form.append('name', data.name)
    return request.post('/reference/decompose', form, {
      timeout: 180000,
      headers: { 'Content-Type': 'multipart/form-data' },
    })
  },
  /** 平台内合成人物上身图：固定顺序 姿势 → 服饰 → 人物 */
  compose: (data: {
    references: Array<{ kind: 'pose' | 'costume' | 'character'; url: string }>
    modelId?: string
    extraPrompt?: string
    size?: string
    quality?: string
  }) => request.post('/reference/compose', data, { timeout: 180000 }),

  /** 参考拆解库：服务端持久化，换设备/清缓存后可恢复 */
  analyses: () => request.get('/reference/analyses', { silent: true } as any),
  saveAnalysis: (record: any) => request.post('/reference/analyses', record, { silent: true } as any),
  deleteAnalysis: (id: string) => request.delete(`/reference/analyses/${encodeURIComponent(id)}`, { silent: true } as any),
}

// 设置API
export const settingsApi = {  getModels: () => request.get('/settings/models'),

  saveModel: (data: any) => request.post('/settings/models', data),

  updateModel: (id: string, data: any) => request.patch(`/settings/models/${id}`, data),

  deleteModel: (id: string) => request.delete(`/settings/models/${id}`),

  /** modelId：编辑已有模型时密钥框是掩码，带上 id 让后端复用已保存的密钥 */
  testModel: (data: { type: string; provider?: string; apiUrl: string; apiKey: string; modelName: string; modelId?: string; params?: Record<string, unknown> }) =>
    request.post('/settings/models/test', data),

  /** 用 API 地址 + 密钥拉服务商的可用模型列表（不消耗生成额度） */
  discoverModels: (data: { apiUrl: string; apiKey: string; provider?: string; modelId?: string; type?: string }) =>
    request.post('/settings/models/discover', data),

  /** 音色克隆：列出该 Key 下的音色（含手动上传），或把样音上传成克隆音色 */
  listCloneVoices: (modelId?: string) =>
    request.get<{ voices: Array<{ id: string; name: string; source: string }> }>('/settings/voice-clone/voices', { params: { modelId } }),
  cloneVoice: (data: { modelId?: string; voice: string }) =>
    request.post<{ id: string; name: string; source: string }>('/settings/voice-clone/clone', data),

  getAppSettings: () => request.get('/settings/app'),

  updateAppSettings: (data: any) => request.patch('/settings/app', data),

  /** 发一条飞书测试消息：可带上还没保存的通道配置，先验证再落库 */
  testNotify: (data: {
    channel?: 'webhook' | 'app' | 'both'
    webhook?: string
    secret?: string
    botId?: string
    receiveId?: string
    receiveType?: 'open_id' | 'chat_id'
  }) => request.post('/settings/notify/test', data),

  /** 数据实际存储位置（服务端租户目录），设置页「数据存储位置」只读展示 */
  storageInfo: () =>
    request.get<{
      root: string
      dataDir: string
      rootRel: string
      items: Array<{ key: string; label: string; path: string; rel: string; note: string }>
    }>('/settings/storage'),
}

// 语音能力：走用户自己配置的 TTS / ASR 模型，服务端不伪造音频或台词
export const audioApi = {
  tts: (data: { text: string; modelId?: string; voice?: string; cloneModelId?: string }) =>
    request.post<{ url: string; rel: string }>('/audio/tts', data),
  asr: (file: File, modelId?: string) => {
    const formData = new FormData()
    formData.append('file', file)
    if (modelId) formData.append('modelId', modelId)
    return api.post('/audio/asr', formData, {
      headers: { 'Content-Type': 'multipart/form-data' },
    }).then((res) => res as unknown as { text: string })
  },
}

/** 通用 CRUD 封装：列表统一返回 { list, total, page, pageSize } */
function crudApi<T = any>(path: string) {
  return {
    list: (params?: Record<string, any>) => request.get<T>(path, { params }),
    get: (id: string) => request.get<T>(`${path}/${id}`),
    create: (data: Partial<T>) => request.post<T>(path, data),
    update: (id: string, data: Partial<T>) => request.patch<T>(`${path}/${id}`, data),
    remove: (id: string) => request.delete(`${path}/${id}`),
  }
}

// 商品库 API
export const productsApi = {
  ...crudApi('/products'),
  /**
   * 全量商品：列表接口默认 50/页（上限 100），商品库、导入分类下拉、
   * 机器人二级分类下拉都要「全部」，这里统一翻页收全，别再各处自己循环。
   */
  listAll: async (): Promise<any[]> => {
    const collected: any[] = []
    for (let page = 1; page <= 50; page += 1) {
      const res: any = await request.get('/products', { params: { page, pageSize: 100 } })
      const rows = Array.isArray(res?.list) ? res.list : []
      collected.push(...rows)
      const total = Number(res?.total ?? collected.length)
      if (!rows.length || collected.length >= total) break
    }
    return collected
  },
  // 从平台商品链接拉取信息（价格/图片/卖点/钩子），仅手动点击时调用
  fetchUrl: (data: { url: string; platform?: string }) =>
    request.post('/products/fetch-url', data),

  /**
   * 查商品是否已经分析过：视频复刻 / 视频创作共用。
   * 命中直接回填，不再重新调用模型；没命中返回 null。
   */
  lookupAnalysis: (params: {
    productId?: string
    platformProductId?: string
    url?: string
    platform?: string
  }) => request.get('/products/analysis/lookup', { params, silent: true } as any),

  /**
   * 1688 采集（源码内嵌 backend/services/1688-claw，真浏览器采集）。
   * 慢：每个商品要进详情页深采，单商品约 10-15 秒；max 默认 5 是刻意的。
   */
  claw1688: {
    /** 可用性 + profile 列表 + 最近失败事件；登录后才有 available=true */
    status: () => request.get('/products/1688/status'),
    search: (data: {
      keyword: string
      max?: number
      sort?: 'relevance' | 'price-asc' | 'price-desc'
      priceMin?: number
      priceMax?: number
      skuMax?: number
      profile?: string
      fallbackProfile?: string
    }) => request.post('/products/1688/search', data),
    /** 以图搜：传 imageBase64（前端选图）或公网 imageUrl */
    byImage: (data: { imageBase64?: string; imageUrl?: string; max?: number; profile?: string }) =>
      request.post('/products/1688/search-by-image', data),
    /** 官方相似款：给种子 offerId */
    similar: (data: { offerId: string; max?: number; profile?: string }) =>
      request.post('/products/1688/similar', data),
    /** 粘贴链接/ID 直接深采 */
    collect: (data: { urls: string; profile?: string; fallbackProfile?: string }) =>
      request.post('/products/1688/collect', data),
    /**
     * 扫码登录：等扫码是长任务，返回的是后台 task，要轮询。
     * force 默认 true（不吃 state.json 的「已登录」快捷返回，真的生成新码）；
     * refresh=true 时后端会先杀掉还在等扫码的旧会话，重新生成一张（「刷新二维码」用）。
     */
    login: (data: { profile?: string; force?: boolean; refresh?: boolean }) =>
      request.post('/products/1688/login', data),
    /** 采集历史（读上游 events.jsonl），failed='1' 只看失败 */
    history: (params?: { limit?: number; failed?: string }) =>
      request.get('/products/1688/history', { params }),
    /** 本地保存的采集批次（数据 + 主图落盘），新的在前 */
    collected: (params?: { limit?: number }) =>
      request.get('/products/1688/collected', { params }),
    /** 读回某一批：历史里点「载入」用，不用重跑浏览器 */
    collectedRun: (runId: string) =>
      request.get(`/products/1688/collected/${encodeURIComponent(runId)}`),
    /** 删掉某一批本地采集结果 */
    deleteCollected: (runId: string) =>
      request.delete(`/products/1688/collected/${encodeURIComponent(runId)}`),
  },

  /**
   * 从电商后台导出的 Excel（.xlsx）批量导入商品。
   * 后端只做「读表 → 映射 → 去重插入」，不抓详情，60 行的文件一两秒就完。
   * category / subCategory 是导入时人选的一级分类与手填的二级分类，会写到这一批每个商品上。
   */
  importXlsx: (
    file: File,
    meta: { category?: string; subCategory?: string } = {},
    onProgress?: (percent: number) => void,
  ) => {
    const form = new FormData()
    form.append('file', file)
    if (meta.category) form.append('category', meta.category)
    if (meta.subCategory) form.append('subCategory', meta.subCategory)
    // 必须显式声明 multipart：axios 实例默认头是 application/json，
    // 不覆盖的话它会把 FormData 转成 JSON 发出去，后端读不到文件（415）。
    return request.post<{
      sheet: string
      total: number
      created: number
      duplicated: number
      skipped: number
      skippedRows: Array<{ line: number; reason: string }>
      mapped: string[]
    }>('/products/import-xlsx', form, {
      timeout: 120000,
      headers: { 'Content-Type': 'multipart/form-data' },
      onUploadProgress: (e) => {
        if (!onProgress) return
        const total = Number(e.total) || 0
        if (total) onProgress(Math.min(99, Math.round((Number(e.loaded) / total) * 100)))
      },
    })
  },
}

// 增长 / 分发 / 爆款 API（统一 CRUD）
// 批量生产与定时计划的页面已下线，对应的 batchJobs / schedules / startBatchJob 等方法一并移除
export const growthApi = {
  publishAccounts: crudApi('/publish-accounts'),
  publishRecords: crudApi('/publish-records'),
  abTests: crudApi('/ab-tests'),
  trends: crudApi('/trends'),
  /** 爆款多选删除：ids 为空时后端会拒绝，页面自己也要先挡一道 */
  trendsBatchDelete: (ids: string[]) => request.post<{ deleted: number; requested: number }>('/trends/batch-delete', { ids }),
  // 关键词搜爆款视频（采集内核已内嵌到 API 进程）
  // platforms 逗号分隔；sort/time/type 会下推给抖音、小红书（快手只按关键词搜）
  // save='0' 只看不存，默认结果写入爆款库
  trendsSearch: (params: {
    keyword: string
    platforms?: string
    sort?: 'general' | 'popular' | 'latest' | 'comments' | 'collects'
    time?: 'all' | 'day' | 'week' | 'half_year'
    type?: 'all' | 'video' | 'image'
    limit?: number
    category?: string
    minHeat?: number
    minViews?: number
    minLikes?: number
    timeWindow?: string
    save?: '0' | '1'
  }) =>
    request.get<{ items: any[]; stats: Record<string, any> }>('/growth/trends/search', { params }),
  // 采集账号登录（OpenMediaCrawl 内嵌适配；首次搜索前需登录平台）
  // 登录态探测属可用性检查：服务未启动时静默失败，由面板内联提示，不弹全局红条
  loginInfo: () => request.get('/growth/trends/login/info', { silent: true } as AxiosRequestConfig),
  /**
   * 扫码登录：后端会阻塞到二维码落盘（采集侧最长 60s、发布侧由 publishQrcodeWaitMs 配置，
   * 默认 60s 可配到 600s），必须单独放宽超时。
   * 用全局 30s 会出现「前端先超时 → 用户重试 → 后端 409 已有扫码在进行中」的双重失败。
   */
  loginStart: (data: { platform: string; method: string; phone?: string; cookie?: string }) =>
    request.post('/growth/trends/login/start', data, { timeout: 180000 }),
  loginVerify: (data: { platform: string; code: string }) =>
    request.post('/growth/trends/login/verify', data),
  loginStatus: (platform: string) =>
    request.get('/growth/trends/login/status', { params: { platform }, silent: true } as AxiosRequestConfig),
  /** 扫码登录的二维码图片（同源相对路径，dev 由 vite 代理转发） */
  qrcodeUrl: (platform: string) =>
    `${import.meta.env.BASE_URL}api/growth/trends/login/qrcode.png?platform=${encodeURIComponent(platform)}`,
  // ===== 统一登录（页面唯一入口） =====
  // 一个平台只有一条登录态：登录一次，采集与发布共用同一份 cookie。
  // 状态以采集侧在线校验为准，发布侧快照由后端自动补齐，前端不再区分两条。
  // 因此这里不再暴露 webLoginStart / webLoginImport / webLoginVerify / webLoginLogout /
  // webQrcodeUrl / loginLogout ——「发布侧单独登录」这条路已经从产品里拿掉了。
  // （后端对应路由保留，飞书手动流程与发布前自愈仍在用，见 services/automation/*）
  unifiedLoginInfo: () =>
    request.get('/growth/login/info', { silent: true } as AxiosRequestConfig),
  /** 立即把采集登录态导出成发布侧快照（正常情况后端已自动做，这里给手动重试用） */
  unifiedLoginSync: (platform: string) =>
    request.post('/growth/login/sync', { platform }),
  /** 退出登录：采集与发布一起清 */
  unifiedLoginLogout: (platform: string) =>
    request.post('/growth/login/logout', { platform }),
  /** 发布侧的 cookie 快照状态：分发中心用它判断「今天能发哪几个平台」 */
  webLoginInfo: () => request.get('/growth/publish/login/info', { silent: true } as AxiosRequestConfig),
}

// 数据分析 API
export const analyticsApi = {
  getOverview: (days = 7) => request.get('/analytics/overview', { params: { days } }),
  // AiToEarn 互动洞察
  getEngagementInsights: (days = 7) =>
    request.get('/analytics/engagement-insights', { params: { days } }),
  // Easel 账号画像
  getAccountProfiles: () =>
    request.get('/analytics/account-profiles'),
  // Easel 归因分析
  getAttribution: (days = 30) =>
    request.get('/analytics/attribution', { params: { days } }),
}

// 自动化流水线 API（批量 / 定时 / 采集 / 发布 / 会话 / 测款 / 飞书）
export type TrendPreviewItem = {
  title: string
  platform: string
  label: string
  heat: number
  url: string
  cover: string
  capturedAt: string
}

export type TrendPreviewResult = {
  platforms: Array<{ platform: string; label: string; ok: boolean; fetched: number; inserted: number; source: string; fallback?: boolean; error?: string }>
  items: TrendPreviewItem[]
  /** 命中 0 条时给一份未过滤的样本，方便判断是词不对还是库里没数据 */
  samples: TrendPreviewItem[]
  fetched: number
  matched: number
  keywords: string[]
  limit: number
  note: string
}

export const automationApi = {
  getStatus: () => request.get('/automation/status'),
  /** 试采：按平台/关键词/采集数量/筛选条件真跑一次，返回条目样本给页面展示 */
  /** 爆款试采预览（后端 /automation 已就绪，页面暂未接入） —— 暂无调用方，删前请连同后端路由一起下线 */
  previewTrends: (data: {
    platforms: string[]
    keywords?: string
    limit?: number
    sort?: 'popular' | 'latest' | 'general'
    time?: 'day' | 'week' | 'half_year' | 'all'
    type?: 'video' | 'image' | 'all'
  }) => request.post<TrendPreviewResult>('/automation/trends/preview', data),
  publishRecord: (id: string, data?: any) => request.post(`/automation/publish-records/${id}/publish`, data),
  backfillABTest: (id: string) => request.post(`/automation/ab-tests/${id}/backfill`),
  feishuApprove: (runId: string, version?: number) =>
    request.post('/automation/feishu/approve', { runId, ...(version !== undefined ? { version } : {}) }),
  feishuReject: (runId: string) => request.post('/automation/feishu/reject', { runId }),
  /** 对成片不满意：按原脚本/卖点重新生成，完成后重新推审批卡 */
  feishuRegenerate: (runId: string) => request.post('/automation/feishu/regenerate', { runId }),
  /** 审批超时挂起后重新开一个审批窗口（成片保留，不重新生成） */
  feishuReopen: (runId: string) => request.post('/automation/feishu/reopen', { runId }),
  feishuPublish: (runId: string, platform: string, url: string, source: 'manual' | 'session' = 'manual') =>
    request.post('/automation/feishu/publish', { runId, platform, url, source }),
  feishuBackfill: (runId?: string) => request.post('/automation/feishu/backfill', runId ? { runId } : {}),
  feishuRecheck: (runId: string, platform: string) =>
    request.post('/automation/feishu/recheck', { runId, platform }),
  /** 建表失败的原因由 store.createTable 统一提示（含权限指引），这里静默避免同一条错误弹三次 */
  feishuCreateTable: () => request.post('/automation/feishu/table', {}, { silent: true } as AxiosRequestConfig),
  /** 流程一：全平台登录态（货源/采集 + 发布），登录中心据此提示未登录平台 */
  manualLoginStatus: () => request.get<{
    loggedIn: string[]
    missing: Array<{ id: string; label: string; group: 'source' | 'publish'; loginKind: string; platform?: string }>
  }>('/automation/manual/login-status', { silent: true } as AxiosRequestConfig),
  /** 流程一：待处理的飞书手动会话 */
  manualSessions: () => request.get<{ items: Array<Record<string, any>> }>('/automation/manual/sessions', { silent: true } as AxiosRequestConfig),
  /** 删一条飞书手动会话（连同它记的中间状态） */
  manualSessionDelete: (id: string) => request.delete<{ removed: number }>(`/automation/manual/sessions/${encodeURIComponent(id)}`),
  /** 清空会话；默认只清已结束的，传 false 会把进行中的也一起清掉 */
  manualSessionsClear: (onlyFinished = true) =>
    request.post<{ removed: number }>('/automation/manual/sessions/clear', { onlyFinished }),
  feishuProfileChoices: () => request.get<{
    avatars: Array<{ value: string; label: string }>
    voices: Array<{ value: string; label: string }>
  }>('/automation/feishu/profile-choices', { silent: true } as AxiosRequestConfig),
}

// 飞书机器人 API：配置 / 日志 / 单据 / 控制
/** 辅助操作按「正在编辑的机器人」取凭证；新增弹窗则用表单里的临时凭证（不落库） */
export interface FeishuCredScope {
  botId?: string
  appId?: string
  appSecret?: string
}

export const feishuApi = {
  getConfig: () => request.get('/feishu/config'),
  updateConfig: (data: any) => request.patch('/feishu/config', data),
  wsStatus: () => request.get('/feishu/ws-status'),
  /** 立即重建长连接并等结果（最多 6s）：自动获取 open_id 前必须先调这个 */
  syncWs: () => request.post('/feishu/ws/sync', {}, { silent: true } as AxiosRequestConfig),
  /** 飞书群列表：机器人配置页的「接收群」下拉在用（后端 `/api/feishu/chats`） */
  listChats: (botId?: string) =>
    request.get<{ chats: Array<{ chatId: string; name: string }> }>(
      '/feishu/chats',
      { params: botId ? { botId } : {}, silent: true } as AxiosRequestConfig,
    ),
  /** 群成员：长连接拿不到 open_id 时的兜底（需要 im:chat:readonly） */
  chatMembers: (chatId: string, botId?: string) =>
    request.get<{ members: Array<{ openId: string; name: string }> }>(
      `/feishu/chats/${encodeURIComponent(chatId)}/members`,
      { params: botId ? { botId } : {}, silent: true } as AxiosRequestConfig,
    ),
  /**
   * 连接自检：两条链路分开测，结论互不干扰。
   * - bot   机器人会话：凭证 → 机器人信息 → 发一条测试消息
   * - table 多维表格：凭证 → 读表 / 建临时表 → 写入读回 → 清理
   * 单步后端超时 8 秒，这里给 45 秒总超时兜底；超时也只会报错，不会把页面挂住。
   */
  selfTest: (scope: 'bot' | 'table', creds?: FeishuCredScope) =>
    request.post<{
      ok: boolean
      scope: 'bot' | 'table'
      botName: string
      steps: Array<{ key: string; label: string; status: 'ok' | 'fail' | 'skip'; detail: string }>
    }>('/feishu/selftest', creds || {}, { params: { scope }, silent: true, timeout: 45000 } as AxiosRequestConfig),
  testConnection: (creds?: FeishuCredScope) =>
    request.post('/feishu/test-connection', creds || {}, { silent: true } as AxiosRequestConfig),
  /**
   * 本应用捕获过的 open_id 候选：落库数据，不依赖长连接实时事件（与管理端同一张表）。
   * 传 appId 表示「用表单里刚填、还没保存的凭证」查 —— 新机器人也能先取到 open_id。
   */
  contacts: (appId?: string) =>
    request.get<{ contacts: Array<{ openId: string; name: string; chatType: string; lastSeenAt: string }> }>(
      '/feishu/contacts',
      { params: appId ? { appId } : {}, silent: true } as AxiosRequestConfig,
    ),
  /** 校验归属文件夹 token：可直接粘分享链接，后端会提取 fld… 并列出目录里的文件验证权限 */
  folderCheck: (token: string, creds?: FeishuCredScope) =>
    request.post<{ ok: boolean; token: string; count: number; names: string[]; hint: string }>(
      '/feishu/folder-check',
      { token, ...(creds || {}) },
      { silent: true } as AxiosRequestConfig,
    ),
  /** 列出文件夹（不传 = 应用根目录）里已有的多维表格，供「接管已有表」选择 */
  listBitables: (folderToken?: string, botId?: string) =>
    request.get<{ items: Array<{ name: string; token: string; url: string; createdAt: string }> }>(
      '/feishu/bitables',
      { params: { ...(folderToken ? { folder_token: folderToken } : {}), ...(botId ? { botId } : {}) }, silent: true } as AxiosRequestConfig,
    ),
  /** 列出某个多维表格文件里的数据表（选文件后再选表，避免后端替你挑错表） */
  listSheets: (appToken: string, opts: { botId?: string } = {}) =>
    request.get<{ items: Array<{ tableId: string; name: string }> }>(
      `/feishu/bitables/${encodeURIComponent(appToken)}/tables`,
      { params: { ...(opts.botId ? { botId: opts.botId } : {}) }, silent: true } as AxiosRequestConfig,
    ),
  /**
   * 粘贴多维表格链接 → 后端解析出表格/数据表并自动识别列名。
   * 新建机器人时凭证还没落库，可以把表单里的 appId/appSecret 一起带上。
   * 机器人配置页「粘贴表链接解析」在用。
   */
  resolveBitable: (body: { url: string; appId?: string; appSecret?: string; botId?: string }) =>
    request.post<{
      appToken: string
      tableId: string
      url: string
      tableName: string
      fields: Array<{ name: string; type: number }>
      mapping: {
        linkField: string
        generatedField: string
        videoLinkField: string
        cat1Field: string
        cat2Field: string
        noteField: string
        generatedAtField: string
        platformField: string
      }
      warnings: string[]
    }>('/feishu/bitables/resolve', body),
  /** 按产品池模板改造用户指定的表：补缺失的列 + 改文档名，不新建表格；返回与「解析链接」同构 */
  /** 产品池建表（后端已就绪，页面暂未接入） —— 暂无调用方，删前请连同后端路由一起下线 */
  preparePoolTable: (body: { url: string; botId?: string; appId?: string; appSecret?: string; name?: string }) =>
    request.post<{
      appToken: string
      tableId: string
      url: string
      tableName: string
      fields: Array<{ name: string; type: number }>
      mapping: {
        linkField: string
        generatedField: string
        videoLinkField: string
        cat1Field: string
        cat2Field: string
        noteField: string
        generatedAtField: string
        platformField: string
      }
      warnings: string[]
      addedFields: string[]
      renamedFrom: string
      renamedTo: string
      changes: string[]
      /** 表里现有行数：0 = 空表，列的先后顺序可以被安全重建 */
      recordCount: number
      /** 列顺序是否已符合模板（人工填写在左、系统回填在右） */
      ordered: boolean
      /** 模板列顺序（中文名） */
      fieldOrder: string[]
      /** 按模板顺序重建过的空列 */
      rebuiltFields: string[]
    }>('/feishu/bitables/prepare-pool', body),
  /** 接管已有表：后端补齐台账字段并写回 app_token / table_id，不会新建或删除 */
  adoptBitable: (appToken: string) =>
    request.post<{
      appToken: string
      tableId: string
      url: string
      tableName: string
      addedFields: string[]
      keptFields: string[]
    }>('/feishu/bitables/adopt', { appToken }),
  /**
   * 机器人自身信息：用于提示「去飞书里找哪个机器人发消息」。
   * 配置弹窗按 botId / 表单临时凭证取，避免非生效机器人误读全局的旧凭证。
   */
  botInfo: (creds?: FeishuCredScope) =>
    request.post<{ name: string; avatarUrl: string; openId: string }>(
      '/feishu/bot-info',
      creds || {},
      { silent: true } as AxiosRequestConfig,
    ),
  getLogs: (params?: { runId?: string }) => request.get('/feishu/logs', { params }),
  addLog: (data: { runId?: string; kind: string; message: string }) => request.post('/feishu/logs', data),
  runs: crudApi('/feishu/runs'),
  /** 停止飞书机器人（关闭 WebSocket 长连接，不再接受新的自动任务） */
  stopFeishuBot: () => request.post('/feishu/stop'),
}

// 统一任务中心 API：kind 决定数据源，clone/create 复用现有任务列表接口
interface TaskListParams {
  kind?: 'clone' | 'create' | 'queue'
  page?: number
  pageSize?: number
  status?: string
  /** 关键词：匹配任务 ID 与任务数据（商品标题、任务名等） */
  q?: string
}

export const tasksApi = {
  get: (id: string) => request.get(`/tasks/${id}`),
  list: (params: TaskListParams = {}) => {
    const { kind, ...rest } = params
    if (kind === 'clone') return request.get('/video/clone', { params: rest })
    if (kind === 'create') return request.get('/video/create', { params: rest })
    return request.get('/tasks', { params: rest })
  },
  /** 各状态任务数（任务中心顶栏），不随分页变化 */
  summary: () => request.get('/tasks/summary'),
  cancel: (id: string) => request.post(`/tasks/${id}/cancel`),
  create: (data: any) => request.post('/tasks', data),
  update: (id: string, data: any) => request.patch(`/tasks/${id}`, data),
  /** 删除任务：静默处理 404 —— 记录本来就没了（纯前端任务）也算删除成功，由调用方决定提示 */
  remove: (id: string) => request.delete(`/tasks/${id}`, { silent: true } as any),
}

// 认证 API
export const authApi = {
  setupStatus: () => request.get<{ initialized: boolean }>('/auth/setup/status'),
  // 会话写入 httpOnly Cookie，响应体不再含令牌
  setup: (data: { password: string; displayName?: string }) =>
    request.post<{ user: any }>('/auth/setup', { password: data.password, displayName: data.displayName }),
  login: (data: { displayName: string; password: string }) =>
    request.post<{ user: any }>('/auth/login', data),
  me: () => request.get<any>('/auth/me'),
  changePassword: (data: { oldPassword: string; newPassword: string }) =>
    request.post('/auth/change-password', data),
  logout: () => request.post('/auth/logout'),
  deleteAccount: (password: string) => request.delete('/auth/account', { data: { password } }),
}

// 管理员后台 API（用户注册 / 到期管理）
export interface AdminUser {
  id: string
  username: string
  displayName: string
  role: string
  status: string
  expiresAt: number
  expired: boolean
  createdAt: string
  updatedAt: string
}

export interface PlatformConfigField {
  key: string
  label: string
  group: string
  source: string
  type: 'text' | 'number' | 'boolean' | 'select' | 'password' | 'list'
  defaultValue: unknown
  options?: Array<{ value: string; label: string }>
  min?: number
  max?: number
  hint?: string
  secret?: boolean
  readOnly?: boolean
  effect: 'immediate' | 'restart' | 'rebuild' | 'next-task'
}

export interface PlatformConfigPayload {
  fields: PlatformConfigField[]
  values: Record<string, unknown>
}

export interface PlatformConfigEffect {
  restart: boolean
  rebuild: boolean
  nextTask: boolean
  /** 换机器人后旧 open_id 接收人已作废，需要重新获取 */
  receiveIdCleared: boolean
}

export interface UpstreamProject {
  id: string
  name: string
  repo: string
  category: string
  localPath: string
  license: string
  /** 这个项目在本平台里干什么用的 */
  purpose: string
  note: string
  repoUrl: string
  commitUrl: string
  baselineSha: string
  baselineDate: string
  baselineMessage: string
  latestSha: string
  latestDate: string
  latestMessage: string
  status: 'ok' | 'update' | 'error' | 'unknown'
  hasUpdate: boolean
  lastCheckedAt: string
  lastError: string
}

export interface UpstreamEvent {
  id: string
  projectId: string
  projectName: string
  sha: string
  message: string
  date: string
  url: string
  acknowledged: boolean
  createdAt: string
}

export interface UpstreamSnapshot {
  projects: UpstreamProject[]
  /** 已集成但拉不到上游的项目，只做清单说明 */
  unmonitored: Array<{ name: string; purpose: string; localPath: string; reason: string }>
  events: UpstreamEvent[]
  summary: {
    total: number
    updates: number
    errors: number
    pendingEvents: number
    lastCheckedAt: string
    githubTokenConfigured: boolean
    checkIntervalMinutes: number
    /** 自动采集开关（关闭后定时任务不再请求上游） */
    autoEnabled: boolean
    /** 下次自动检查时间（ISO），未排程时为空串 */
    nextCheckAt: string
    feishuPushEnabled: boolean
    feishuMode: 'app' | 'webhook'
    feishuAppIdConfigured: boolean
    feishuAppSecretConfigured: boolean
    feishuAppConfigured: boolean
    feishuWebhookConfigured: boolean
    feishuMsgType: 'interactive' | 'text'
    githubTokenMasked: string
    feishuAppId: string
    feishuAppSecretMasked: string
    feishuReceiveId: string
    feishuReceiveType: string
    feishuWebhookMasked: string
    feishuSignSecretMasked: string
    /** 当前接收人 open_id 归属的应用；与 feishuAppId 不一致说明属于旧机器人 */
    feishuReceiveAppId: string
    /** 接收人是旧机器人的 open_id，推送必然失败，需要重新获取 */
    feishuReceiveStale: boolean
  }
}

export interface FeishuCheckStep {
  name: string
  ok: boolean
  detail: string
}

export interface FeishuCheckResult {
  ok: boolean
  steps: FeishuCheckStep[]
  verdict: string
}

export const adminApi = {
  overview: () => request.get<{ total: number; active: number; expired: number; disabled: number }>('/admin/overview'),
  listUsers: () => request.get<AdminUser[]>('/admin/users'),
  getUser: (id: string) => request.get<AdminUser>(`/admin/users/${id}`),
  createUser: (data: { password: string; displayName: string; role?: string; expiresAt: number | string }) =>
    request.post<AdminUser>('/admin/users', data),
  updateUser: (id: string, data: { expiresAt?: number | string; status?: string; displayName?: string; role?: string }) =>
    request.patch<AdminUser>(`/admin/users/${id}`, data),
  renew: (id: string, days: number) => request.post<AdminUser>(`/admin/users/${id}/renew`, { days }),
  resetPassword: (id: string, password: string) =>
    request.post(`/admin/users/${id}/reset-password`, { password }),
  deleteUser: (id: string) => request.delete(`/admin/users/${id}`, { data: { confirm: true } }),
  getPlatformConfig: () => request.get<PlatformConfigPayload>('/admin/platform-config'),
  updatePlatformConfig: (values: Record<string, unknown>) =>
    request.patch<PlatformConfigEffect>('/admin/platform-config', { values }),
  getUpstream: () => request.get<UpstreamSnapshot>('/admin/upstream'),
  /** 采集内核就绪（管理端监控）：内核是否已构建 + 各平台登录态 */
  crawlHealth: () => request.get<CrawlHealth>('/crawl/health', { silent: true } as AxiosRequestConfig),
  checkUpstream: () => request.post<UpstreamSnapshot>('/admin/upstream/check'),
  acknowledgeUpstream: (id: string) => request.post<UpstreamSnapshot>(`/admin/upstream/${id}/acknowledge`),
  testUpstreamPush: () => request.post<{ ok: boolean }>('/admin/upstream/test-push'),
  /** 上游监控的飞书群列表（管理端当前用 diagnose 接口，这里保留） —— 暂无调用方，删前请连同后端路由一起下线 */
  listUpstreamFeishuChats: () => request.get<{ chats: Array<{ chatId: string; name: string }> }>('/admin/upstream/feishu/chats'),
  diagnoseUpstreamFeishu: () => request.get<FeishuCheckResult>('/admin/upstream/feishu/diagnose'),
  /** 长连接已捕获的成员（用户给机器人发过消息即可出现在这里） */
  getUpstreamFeishuContacts: () => request.get<AdminBotSnapshot>('/admin/upstream/feishu/contacts'),
  /** 手动解析：手机号 → open_id，ou_ / oc_ 原样返回 */
  resolveUpstreamFeishu: (value: string) => request.post<{ openId: string; type: string }>('/admin/upstream/feishu/resolve', { value }),
  /** 重建管理端长连接：刚保存凭证、或刚在开放平台改完事件订阅时手动触发 */
  syncUpstreamFeishuWs: () => request.post<AdminBotSnapshot>('/admin/upstream/feishu/ws/sync'),
  /** 长连接诊断：问飞书能否给该应用下发接入点 */
  diagnoseUpstreamFeishuWs: () => request.get<{
    state: string
    connected: boolean
    attempts: number
    lastError: string
    endpointOk: boolean
    endpointCode?: number
    endpointMessage: string
    hint: string
  }>('/admin/upstream/feishu/ws/diagnose'),
}

export interface AdminBotContact {
  openId: string
  name: string
  chatId: string
  chatType: string
  source: string
  lastSeenAt: string
}

export interface AdminBotSnapshot {
  connected: boolean
  /** SDK 生命周期：idle / connecting / connected / reconnecting / failed */
  state: 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'failed'
  attempts: number
  appId: string
  lastError: string
  lastEventAt: string
  /** 客户端配置了同一个飞书应用 → 共用这条长连接 */
  shared?: boolean
  contacts: AdminBotContact[]
}

export interface BotHotspot {
  platforms: string[]
  keywords: string
  /** 采集数量：每个平台 × 每个关键词各抓多少条（默认 20） */
  limit: number
  /** 采集筛选：旧记录可能没有，读取时回落默认 */
  sort?: 'popular' | 'latest' | 'general'
  time?: 'day' | 'week' | 'half_year' | 'all'
  type?: 'video' | 'image' | 'all'
}

/**
 * 机器人记录里的 productPool 配置。
 *
 * 2026-12-07 起流程二 **只从平台商品库取商品**，这张飞书表不再是输入：
 * source / appToken / tableId / 各列名都只为兼容历史记录而保留，前端不再展示、后端不再读表。
 * 仍然在用的只有 tablePrefix（台账名前缀）与 cat2Value（二级分类兜底）。
 */
export interface BotProductPool {
  /** 历史字段：商品来源。流程二已统一走商品库，不再生效 */
  source: 'feishu' | 'library'
  appToken: string
  tableId: string
  url: string
  linkField: string
  generatedField: string
  videoLinkField: string
  cat1Field: string
  cat2Field: string
  /** 备注列：失败原因/进度写这里 */
  noteField: string
  /** 生成日期列（日期类型）：提交生成时写当天日期 */
  generatedAtField: string
  /** 发布平台列（多选）：发布成功后写实际发出去的平台 */
  platformField: string
  /** 二级分类的值（手动输入）；一级分类取机器人「绑定品类」，两边是同一个值 */
  cat2Value: string
  tablePrefix: string
  /** 本轮最多处理商品数，1~100，缺省 20 */
  maxCount?: number
}

/** 流程类型：manual=飞书发关键词触发（流程一）；auto=商品库手动（流程二） */
export type BotFlowType = 'manual' | 'auto'

/** 机器人管理页用的记录：一份配置 = 一个品类的一套自动化 */
export interface FeishuBotItem {
  id: string
  name: string
  category: string
  appId: string
  /** 掩码（前 4 位 + ****），不是明文 */
  appSecret: string
  openId: string
  enabled: boolean
  autoGenerate: boolean
  requireApproval: boolean
  publishMode: string
  triggerStatus: string
  tableFolderToken: string
  bitableAppToken: string
  bitableTableId: string
  bitableUrl: string
  tableName: string
  /* 内容生成：每个品类自己的人物形象与音色 */
  avatarId: string
  avatarUrl: string
  avatarName: string
  voiceId: string
  voiceName: string
  /** 音色克隆模型：样音上传后换取厂商 voice_id */
  cloneModelId?: string
  /* 发布平台 */
  platforms: string[]
  publishTiming: string
  publishAt: string
  /** 发布平台与时机改由飞书卡片选择（默认开）：这里只当卡片里的默认勾选 */
  publishChooseInCard?: boolean
  /** 流程开始前先做连通性自检（默认开）：连不上先发报警卡片，等人确认继续/中断 */
  preflightCheck?: boolean
  /** 流程类型，缺省按 auto（兼容老记录） */
  flowType?: BotFlowType
  /** 审批卡等待人工处理的时长（分钟），两条流程共用；缺省 60 */
  reviewTtlMinutes?: number
  /** 审批超时处理：hold 挂起不发布（默认）/ publish 按默认平台与时机自动发布 */
  approvalTimeoutAction?: 'hold' | 'publish'
  /** 视频时长（秒）15/30/60；仅「手动」流程生效，全自动只认平台配置 */
  videoDuration?: number
  /** 视频画幅 9:16 / 3:4 / 16:9；同上 */
  videoRatio?: string
  /** 转化风格 key；完整风格提示词由后端 stylePrompt() 翻译 */
  style?: string
  /** 流程二产品池配置 */
  productPool?: BotProductPool
  hotspot: BotHotspot
  createdAt: string
  updatedAt: string
  lastCheckAt?: string
  lastCheckOk?: boolean
  lastCheckMsg?: string
  /** 那一轮的台账表名，后端按当前日期下发 */
  nextTableName?: string
  /** 是否点过最终保存；false = 草稿，不跑定时 / 不能设为生效 */
  setupComplete?: boolean
  /** 最终保存时刻，后端用它判断「不补跑保存前已过去的时刻」 */
  setupCompletedAt?: string
}

export const botsApi = {
  list: () =>
    request.get<{
      items: FeishuBotItem[]
      categories: Array<{ value: string; label: string }>
      activeAppId: string
      /** 有生效凭证但没有机器人记录：列表空着、飞书里机器人却还能应答，就是这个 appId 在撑着 */
      orphanAppId?: string
      /** 点过「停止机器人」：长连接被持久关闭，保存配置或设为生效才恢复 */
      wsPaused?: boolean
    }>(
      '/feishu/bots',
      { silent: true } as AxiosRequestConfig,
    ),
  create: (body: Partial<FeishuBotItem>) => request.post<FeishuBotItem>('/feishu/bots', body),
  get: (id: string) =>
    request.get<{
      bot: FeishuBotItem
      categories: Array<{ value: string; label: string }>
      activeAppId: string
      wsPaused?: boolean
    }>(
      `/feishu/bots/${id}`,
      { silent: true } as AxiosRequestConfig,
    ),
  update: (id: string, body: Partial<FeishuBotItem>) => request.patch<FeishuBotItem>(`/feishu/bots/${id}`, body),
  remove: (id: string) =>
    request.delete<{
      items: FeishuBotItem[]
      stopped: boolean
      stoppedAppId: string
      /** 管理端也配了同一个应用：客户端清完它仍会在同一条连接上应答 */
      adminSameApp?: boolean
    }>(`/feishu/bots/${id}`),
  /** 清理「有凭证、没有机器人记录」的残留接入（删完机器人后飞书仍在应答就是它） */
  cleanupOrphan: () =>
    request.post<{ cleared: boolean; appId: string; adminSameApp?: boolean }>('/feishu/bots/cleanup-orphan', {}),
  /** 复制机器人：整份配置照抄（名字加「副本」），复制出来默认未启用 */
  copy: (id: string) =>
    request.post<{ bot: FeishuBotItem; items: FeishuBotItem[]; activeAppId: string }>(
      `/feishu/bots/${id}/copy`,
      {},
    ),
  activate: (id: string) =>
    request.post<{ items: FeishuBotItem[]; activeAppId: string }>(`/feishu/bots/${id}/activate`, {}),
  /**
   * 手动运行：走后端统一链路（商品库选品 → LLM 写脚本 → 新建台账表 → 写行 → 生成）。
   */
  run: (id: string) =>
    request.post<{
      fetched: number
      created: number
      /** 本轮写进新表的候选行数 */
      written?: number
      runs: any[]
      errors: string[]
      table?: { name: string; url: string }
      /** 流程二：产品池没有待生成行 → 已发飞书提醒并提前终止 */
      skipped?: boolean
      message?: string
      /** 流程二：产品池待生成 / 抓到 / 回写的行数 */
      pending?: number
      collected?: number
      writtenBack?: number
    }>(`/feishu/bots/${id}/run`, {}, { timeout: 120000 } as AxiosRequestConfig),
  /** 页面上的「测试连通性」：只检查，不动数据 */
  connectivity: (id: string, body: { scope?: 'hotspot' | 'publish'; hotspotPlatforms?: string[]; publishPlatforms?: string[] } = {}) =>
    request.post<{
      ok: boolean
      items: Array<{ kind: 'hotspot' | 'publish' | 'feishu'; platform: string; label: string; ok: boolean; reason: string; fix?: string; action?: 'login' }>
      problems: Array<{ kind: 'hotspot' | 'publish' | 'feishu'; platform: string; label: string; ok: boolean; reason: string; fix?: string; action?: 'login' }>
      checkedAt: string
    }>(`/feishu/bots/${id}/connectivity`, body, { silent: true, timeout: 90000 } as AxiosRequestConfig),
  /** 接管已有表（按这台机器人落库，选完立刻生效） */
  adoptBitable: (id: string, appToken: string, tableId?: string) =>
    request.post<{ tableName: string; url: string; addedFields: string[]; bot: FeishuBotItem }>(
      `/feishu/bots/${id}/adopt-bitable`,
      { appToken, tableId: tableId || '' },
    ),
  /** 校验并补齐这台机器人台账表的固定字段（缺什么补什么，幂等） */
  ensureFields: (id: string) =>
    request.post<{ added: string[]; total: number }>(`/feishu/bots/${id}/ensure-fields`, {}),
  /**
   * 先把台账文档（飞书多维表格）建出来：用这台机器人自己的凭证，不写全局配置。
   * 创建机器人时会自动调一次，编辑配置里也可以手动点。
   */
  prepareLedger: (id: string) =>
    request.post<{ name: string; url: string; appToken: string; tableId: string; bot: FeishuBotItem }>(
      `/feishu/bots/${id}/ledger`,
      {},
      { timeout: 60000 } as AxiosRequestConfig,
    ),
}

export default api