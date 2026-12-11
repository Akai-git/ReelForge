// 通用类型定义

// 视频复刻相关
/** 复刻任务关联的爆款来源（来自爆款视频库） */
export interface TrendSource {
  id: string
  title: string
  cover?: string
  sourceUrl?: string
  platform?: string
}

/** 公共参考拆解：复刻页产出，创作页/爆款页共同引用 */
export interface ReferenceAnalysis {
  id: string
  title: string
  sourceUrl: string
  platform: string
  cover?: string
  /** 原片台词转写；链接解析可能为空 */
  transcript: string
  hooks: string[]
  script: string
  sellingPoints: string[]
  targetAudience: string[]
  painPoints: string[]
  scenes: VideoScene[]
  createdAt: string
  /** 来源：本地上传 / 链接解析 / 爆款库下载 */
  origin: 'upload' | 'link' | 'trend'
  /** 关联的爆款 id，便于同一条爆款复用 */
  trendId?: string
  warning?: string
}

export interface VideoCloneTask {
  id: string
  sourceUrl: string
  sourcePlatform: string
  title: string
  description: string
  duration: number
  ratio?: string
  thumbnail: string
  status: 'pending' | 'parsing' | 'analyzing' | 'ready' | 'generating' | 'completed' | 'failed'
  progress: number
  parsedInfo?: ParsedVideoInfo
  generatedVideo?: GeneratedVideo
  errorMessage?: string
  /** 关联的爆款来源：从爆款库选片时带上，刷新后仍能回溯 */
  trendSource?: TrendSource
  createdAt: string
  updatedAt: string
}

interface ParsedVideoInfo {
  hooks: string[]
  script: string
  sellingPoints: string[]
  targetAudience: string[]
  painPoints: string[]
  scenes: VideoScene[]
  /** 解析时的降级提示：风控 / 脚本渲染拿不到公开文案时后端回传 */
  warning?: string
}

/** 单镜制作方式判定：实拍 / AI 生成 / 代码动效 / 混合 */
export type ShotShoot = 'live' | 'ai' | 'code' | 'hybrid'

/** 判定证据等级：hard 硬证据（元数据、帧节奏、AIGC 标记）/ visual 视觉观察 / unsure 存疑待复核 */
export type ShotConfidence = 'hard' | 'visual' | 'unsure'

/** 逐镜 AI 生成任务状态 */
export type ShotJobStatus = 'idle' | 'queued' | 'running' | 'done' | 'failed'

export interface VideoScene {
  id: string
  startTime: number
  endTime: number
  description: string
  visualPrompt: string
  /** 原片该镜台词 */
  narration?: string
  /** 镜头时长（秒），缺省用 endTime - startTime */
  duration?: number
  /** 制作方式判定 */
  shoot?: ShotShoot
  /** 判定依据：可核对的客观证据，而不是“看起来像” */
  evidence?: string
  /** 证据等级 */
  confidence?: ShotConfidence
  /** 复刻方式建议（怎么拍 / 用什么模型 / 用什么组件） */
  remake?: string
  /** 需要自己准备的素材 */
  assets?: string
  /** 逐镜生成状态 */
  jobStatus?: ShotJobStatus
  /** 逐镜生成结果地址 */
  resultUrl?: string
}

// 视频创作相关
export interface VideoCreateTask {
  id: string
  type: 'image' | 'link' | 'video'
  status: 'pending' | 'analyzing' | 'awaiting' | 'scripting' | 'generating' | 'completed' | 'failed'
  progress: number
  input: VideoCreateInput
  script?: VideoScript
  /** 分析阶段结果、数据来源与商品快照：刷新后要把工作台恢复成离开时的样子 */
  analysisResult?: any
  dataSource?: string
  dataSourceLabel?: string
  dataSourceWarning?: string
  productSnapshot?: { name?: string; price?: string; spec?: string }
  /** 本次出片参数，必须和提交给后端的保持一致 */
  duration?: number
  ratio?: string
  /** 分辨率档位；缺省的历史任务按 1080p 解释 */
  resolution?: string
  width?: number
  height?: number
  /** 用户是否显式确认过时长/画幅；未确认不允许进入识别与脚本生成 */
  specConfirmed?: boolean
  /** 商品资料是否已由用户确认；未确认不生成脚本 */
  profileConfirmed?: boolean
  /** 全自动用的人物形象素材 id 与音色 id（刷新后要能恢复） */
  avatarMaterialId?: string
  /** 商品库一级分类（label，例如「服饰」）与二级分类；分类决定创作方式 */
  productCategory?: string
  productSubCategory?: string
  /** 商品图直出时作为首帧的商品图 */
  productImageUrl?: string
  voiceId?: string
  generatedVideo?: GeneratedVideo
  errorMessage?: string
  createdAt: string
  updatedAt: string
}

export interface VideoCreateInput {
  // 图片上传
  productImages?: File[]
  // 链接
  productUrl?: string
  platform?: '1688' | 'kuaishou' | 'douyin' | 'other'
  /** 商品库一级分类（label），用于脚本品类模板和创作方式判断 */
  productCategory?: string
  productSubCategory?: string
  productId?: string
  // 视频上传
  sourceVideo?: File
  clipConfig?: ClipConfig
  // 通用
  avatarImage?: File
  voiceAudio?: File
  voiceId?: string
  addSubtitle?: boolean
}

interface ClipConfig {
  clipDuration: number // 切片时长（秒）
  maxClips: number
  autoHighlight: boolean
}

export interface VideoScript {
  title: string
  hooks: string[]
  script: string
  sellingPoints: string[]
  targetAudience: string[]
  painPoints: string[]
  scenes: ScriptScene[]
}

interface ScriptScene {
  id: string
  order: number
  visualPrompt: string
  narration: string
  duration: number
  subtitle?: string
}

// 生成的视频
export interface GeneratedVideo {
  id: string
  taskId: string
  url: string
  thumbnail: string
  duration: number
  size: number
  format: string
  resolution: string
  hasSubtitle: boolean
  status: 'processing' | 'ready' | 'failed'
  createdAt: string
}

// 素材库
export interface Material {
  id: string
  type: 'avatar' | 'voice' | 'background' | 'music' | 'template' | 'costume'
  name: string
  preview: string
  url: string
  size: number
  format: string
  tags: string[]
  isDefault: boolean
  createdAt: string
}

// 设置
export interface ModelConfig {
  id: string
  type: 'video' | 'image' | 'llm' | 'text' | 'tts' | 'asr' | 'embedding' | 'voice-clone'
  name: string
  provider: string
  apiUrl: string
  apiKey: string
  modelName: string
  isDefault: boolean
  isEnabled: boolean
  params?: Record<string, any>
  /** 图片模型：后端判定的参考图能力 */
  supportsReference?: boolean
  /** 图片模型：是否在严格三图白名单内（仅这些模型可被选择） */
  strictImageModel?: boolean
}

export interface AppSettings {
  models: ModelConfig[]
  /** 商家自定义的成片存放目录（绝对路径）；空串表示用默认租户目录 */
  videoOutputPath: string
  /** 商家自定义的素材存放目录（绝对路径）；空串表示用默认租户目录 */
  materialStoragePath: string
  maxConcurrentTasks: number
  autoSave: boolean
  /** 爆款库保留天数（1~30，默认 7）：超期记录后台自动清理，只删本地库 */
  trendRetentionDays: number
  /** 成片保留天数（1~365，默认 30）：超期视频文件与记录后台自动清理 */
  videoRetentionDays: number
  /** 视频/文件链接有效期（小时，1~720，默认 24）：过期只影响访问，不影响文件 */
  fileUrlTtlHours: number
  /** 通知通道：webhook = 群自定义机器人；app = 复用「飞书机器人」页的应用凭证 */
  notifyChannel: 'webhook' | 'app' | 'both'
  /** 飞书群机器人 Webhook（服务端推送任务完成/失败通知，空串表示关闭） */
  notifyFeishuWebhook: string
  /** 飞书自定义机器人「签名校验」密钥；未开启签名校验时留空 */
  notifyFeishuSecret: string
  /** app 通道使用的机器人记录 id；留空 = 当前生效机器人 */
  notifyBotId: string
  /** 接收人覆盖：ou_ 开头 open_id / oc_ 开头群 chat_id；留空用机器人默认接收人 */
  notifyReceiveId: string
  notifyReceiveType: 'open_id' | 'chat_id'
  /** 任务失败时推送到飞书群 */
  notifyOnTaskFailed: boolean
  /** 任务完成时推送到飞书群 */
  notifyOnTaskCompleted: boolean
}

// 任务进度
export interface TaskProgress {
  taskId: string
  status: string
  progress: number
  message?: string
  currentStep?: string
}

// ============ 商品库 ============
export interface Product {
  id: string
  name: string
  platform: '1688' | 'kuaishou' | 'douyin' | 'other'
  price: number
  originalPrice?: number
  images: string[]
  /** 一级分类（导入/编辑时手动选，取 PRODUCT_CATEGORIES 的 label，如「服饰」） */
  category: string
  /** 二级分类（手填，如「防晒衣」）；流程二把它写进台账「二级分类」 */
  subCategory?: string
  /**
   * 商品档案：由模型识别或手动填写，创作时直接复用。
   * 商品库不再录入这些字段（只展示商品本身），创作页按需现场补全，所以可选。
   */
  sellingPoints?: string[]
  targetAudience?: string[]
  painPoints?: string[]
  hooks?: string[]
  stock?: number
  /** 佣金率（%） */
  commission?: number
  status: 'active' | 'archived'
  tags: string[]
  /** 平台侧商品 ID（1688 offerId 等）：导入去重、回链详情用 */
  productId?: string
  /** 商品详情页链接（Excel 导入的那一列「商品链接」） */
  sourceUrl?: string
  /** 以下为电商后台导出带的店铺信息，商品库只展示不编辑 */
  shopName?: string
  shopUrl?: string
  shopIdentity?: string
  location?: string
  /** 回头率（%） */
  repeatRate?: number
  shopAge?: string
  serviceTags?: string[]
  /**
   * 流程二（商品库手动）的生成状态：机器人从商品库挑商品生成视频后回写。
   * 没有这个字段 = 还没进过流程，同样算「待生成」。
   */
  generationStatus?: 'generating' | 'generated' | 'failed'
  /** 最近一次的成片地址（生成完成后回写） */
  generatedVideoUrl?: string
  /** 提交生成时刻（ISO），也用于判断「生成中」是不是卡住了 */
  generatedAt?: string
  /** 发布成功后实际发出去的平台 */
  publishedPlatforms?: string[]
  /** 回写备注：失败原因 / 进度说明 */
  generationNote?: string
  generationUpdatedAt?: string
  createdAt: string
  updatedAt: string
}

// ============ 分发中心 ============
/** 已下线 TikTok / 视频号（2026-12）；历史记录里若仍带旧值，渲染处按未知平台兜底 */
export type PublishPlatform = 'douyin' | 'xiaohongshu' | 'kuaishou'

/** 平台登录态：扫码接管后才有，凭据由本地代理保存，前端只留指纹 */
export interface AccountSession {
  status: 'none' | 'binding' | 'bound' | 'expired'
  boundAt?: string
  expiresAt?: string
  cookieCount?: number
  sessionRef?: string
  lastSyncAt?: string
  lastError?: string
}

export interface PublishAccount {
  id: string
  platform: PublishPlatform
  name: string
  handle: string
  followers: number
  connected: boolean
  /** 登录态，飞书机器人与分发中心共用 */
  session?: AccountSession
  /** 发布后是否允许从该账号自动抓回作品链接 */
  autoBackfill?: boolean
  /** 平台接口配置（发布接口 / 数据接口等），后端按账号保存 */
  data?: Record<string, any>
}

export interface PublishRecord {
  id: string
  videoId: string
  videoTitle: string
  platform: PublishPlatform
  accountId: string
  status: 'queued' | 'publishing' | 'published' | 'failed'
  scheduledAt?: string
  publishedAt?: string
  views?: number
  likes?: number
  orders?: number
  gmv?: number
  createdAt: string
}

// ============ 爆款视频（关键词搜索 / 爆款库） ============
export interface TrendItem {
  id: string
  title: string
  platform: string
  category: string
  cover: string
  author: string
  views: number
  likes: number
  /** 近 24h 增长百分比 */
  growth: number
  duration: number
  tags: string[]
  /** 热度分 0-100 */
  heat: number
  capturedAt: string
  /** 原帖链接（搜索结果返回；旧数据可能为空） */
  sourceUrl?: string
  /** 平台作品 id（搜索结果才有） */
  itemId?: string
  /** 平台发布时间：搜索结果的「时间窗」按它算，capturedAt 只是抓取时间 */
  publishedAt?: string
  comments?: number
  collects?: number
  shares?: number
  /** 爆款指数 0-100（搜索结果计算；旧数据没有，用 heat 兜底） */
  viral?: number
  /** 采集搜索时拿到的媒体直链：可播放/下载，可能带时效（旧数据没有） */
  videoUrl?: string
}

// ============ 测款实验室 ============
export interface ABVariant {
  id: string
  name: string
  /** 变体角度：钩子 / 形象 / 卖点顺序 */
  hookAngle: string
  videoId?: string
  thumbnail?: string
  status: 'draft' | 'generating' | 'ready'
  views: number
  likes: number
  comments: number
  orders: number
  gmv: number
}

export interface ABTest {
  id: string
  name: string
  productId?: string
  productName: string
  /** 关联商品的封面缩略图（商品库首图），随测试落库便于列表展示 */
  productImage?: string
  status: 'running' | 'paused' | 'decided'
  variants: ABVariant[]
  winnerId?: string
  startedAt: string
  createdAt: string
}

// ============ 统一后台任务（任务中心） ============
type JobSource = 'clone' | 'create' | 'batch' | 'schedule' | 'abtest'

export interface QueueJob {
  id: string
  name: string
  source: JobSource
  status: 'queued' | 'running' | 'completed' | 'failed' | 'canceled'
  priority: 'high' | 'normal' | 'low'
  progress: number
  /** 关联的业务对象 id */
  refId?: string
  /** 出片规格：任务中心也要能看到时长与画幅 */
  duration?: number
  ratio?: string
  width?: number
  height?: number
  resolution?: string
  errorMessage?: string
  createdAt: string
  startedAt?: string
  finishedAt?: string
}
// ============ 飞书机器人 / 自动化流水线 ============

/** 流水线阶段：与后端状态机一一对应，前端只做投影 */
export type AutomationStatus =
  | 'queued' // 待生成
  | 'generating' // 生成中
  | 'review' // 待人工确认
  | 'publishing' // 待发布（仅手动发布接口会进这个状态）
  | 'draft' // 草稿：视频已生成，等人工到平台后台上传（不再自动发布）
  | 'scheduled' // 已排程（历史状态，现在定时到点也落草稿）
  | 'published' // 已发布
  | 'monitoring' // 监控中
  | 'done' // 完成
  | 'failed' // 失败
  | 'rejected' // 已驳回
  | 'expired' // 等待人工处理超时，已自动终止
  /** 验证 run（只跑前半段、不生成视频）：没被识别时会被兜底成「失败」，所以必须显式列出 */
  | 'verify'
  | 'verify_done'
  /** 在飞书里等人工选人物/音色，超时会自动终止 */
  | 'awaiting_profile'

export type PublishPlatformId = 'douyin' | 'xiaohongshu' | 'kuaishou'

export interface AutomationTarget {
  platform: PublishPlatformId
  /** 发布后回填的平台链接 */
  url?: string
  publishedAt?: string
  /** 平台回传数据 */
  stats?: {
    views: number
    likes: number
    comments: number
    gmv: number
    checkedAt: string
  }
  /** 发布状态回执 */
  state?: 'pending' | 'reviewing' | 'live' | 'blocked'
  /** 链接是人工粘贴还是从登录态抓回来的 */
  backfill?: 'manual' | 'session'
}

export interface AutomationProduct {
  sku: string
  title: string
  price: number
  image: string
  url: string
  shop: string
  /** 选品来源：AI 匹配 / 人工点选 / 联盟接口 */
  source: 'ai' | 'manual' | 'union'
}

export interface AutomationRun {
  id: string
  /** 飞书多维表格记录 id */
  recordId?: string
  trendKeyword: string
  trendPlatform: string
  trendHeat: number
  product: AutomationProduct
  hook: string
  sellingPoints: string[]
  painPoints: string[]
  script: string
  videoUrl?: string
  coverUrl: string
  /** 人物形象：来自素材库的人物图片，一个视频一个形象 */
  avatarId?: string
  avatarName?: string
  avatarImage?: string
  /** 形象来源：库内选择 / 表格附件上传 / 私聊发图 */
  avatarSource?: 'library' | 'attachment' | 'message'
  targets: AutomationTarget[]
  status: AutomationStatus
  progress: number
  /** 状态版本，卡片按钮回调靠它做幂等 */
  version: number
  attempts: number
  /** 生成参数快照：时长（秒）与画幅，任务开工时定下来，重新生成沿用 */
  videoDuration?: number
  videoRatio?: string
  /** 生成耗时（毫秒），出片时算出 */
  generateElapsedMs?: number
  errorMessage?: string
  cardMessageId?: string
  /** 审批卡推送失败的原文：卡片没发出去时人看不到，只能在审批中心点「再次发送」 */
  cardError?: string
  createdAt: string
  updatedAt: string
}

export interface FeishuBotConfig {
  enabled: boolean
  appId: string
  appSecret: string
  /** 多维表格链接，机器人建表后自动写入 */
  bitableUrl: string
  /** 当前在用的表名：固定为「YYYY-MM-DD 带货台账」，由机器人按天生成 */
  tableName: string
  /** 建在哪个文件夹下，留空则在应用根目录 */
  tableFolderToken: string
  /** 建表时间，用于判断是否需要按天轮换新表 */
  tableCreatedAt: string
  /** 发布后自动回填链接 */
  autoBackfill: boolean
  bitableAppToken: string
  bitableTableId: string
  /** 审批卡片接收群 / 接收人 */
  chatId: string
  openId: string
  /** 长连接接收回调，无需公网地址 */
  useWebSocket: boolean
  /** 表格里触发流水线的状态字段值 */
  triggerStatus: string
  autoGenerate: boolean
  requireApproval: boolean
  /** 审批卡等待人工处理的时长（分钟），两条流程共用 */
  reviewTtlMinutes?: number
  /** 审批超时处理：hold 挂起不发布 / publish 自动发布 */
  approvalTimeoutAction?: 'hold' | 'publish'
  /** 视频时长（秒）：15 / 30 / 60，决定分镜模板；全自动流程只认平台配置 */
  videoDuration?: number
  /** 视频画幅：9:16 / 3:4 / 16:9 */
  videoRatio?: string
  /** 转化风格 key：留空跟随平台默认 */
  style?: string
  /** 本机器人使用的语言模型 / 视频模型：留空跟随平台默认，设了就固定用这一个 */
  llmModelId?: string
  videoModelId?: string
  /** 音色克隆模型：选 Kokoro / 上传音色时把样音上传到它换取 voice_id */
  cloneModelId?: string
  /** 发布模式：manual 人工确认后回填 */
  publishMode: 'manual' | 'api'
  monitorIntervalMin: number
}

export interface FeishuLog {
  id: string
  runId?: string
  at: string
  kind: 'state' | 'card' | 'adapter' | 'human' | 'system'
  message: string
}

