
export type PresetModelType = 'video' | 'image' | 'llm' | 'tts' | 'asr' | 'voice-clone'

/** 鉴权方式：与后端 services/modelAuth.ts 的 AuthMode 保持一致 */
export type PresetAuthMode = 'bearer' | 'tc3' | 'kling' | 'baidu' | 'xfyun'

export interface PresetAuth {
  mode: PresetAuthMode
  /** API Key 输入框的标签，例如「SecretId:SecretKey」 */
  label: string
  /** 输入框占位提示：告诉用户按什么顺序拼 */
  placeholder: string
  /** 该鉴权方式下是否支持「一键获取模型列表」（签名类接口基本都没有） */
  supportsDiscovery?: boolean
}

/** 视频时长能力：min/max 为该模型单次生成允许的秒数区间，options 为离散档位 */
export interface DurationCapability {
  min: number
  max: number
  /** 只允许离散档位（如仅 5/10 秒）时给出列表；连续区间留空 */
  options?: number[]
}

/**
 * 图片模型的参考图协议：决定后端 generateImageWithReferences 怎么把多张图交给上游。
 * - json：火山 Seedream / 自建网关，POST /images/generations + JSON image 数组（data URI）；
 * - multipart：OpenAI 官方 /images/edits，multipart 的 image[] 文件字段；
 * - dashscope：阿里百炼原生多模态出图，参考图作为 content[].image（data URI）。
 * 不填表示该厂商不支持参考图编辑（纯文生图）。
 */
export interface ImageProtocolPreset {
  editMode: 'json' | 'multipart' | 'dashscope'
  editPath: string
  /** JSON 协议里承载参考图的字段名，默认 image */
  imageField?: string
}

export interface ModelPreset {
  key: string
  /** 厂商显示名 */
  vendor: string
  /** 写进 provider 字段的值 */
  provider: string
  /** 适用的模型类型 */
  types: PresetModelType[]
  apiUrl: string
  /** 该端点常用的默认模型名，仅作预填，用户可改 */
  modelNames: string[]
  /** 鉴权方式与凭证格式：选预设即写入 authMode，并驱动表单提示 */
  auth?: PresetAuth
  /** 视频模型专用：单次生成时长能力 */
  duration?: DurationCapability
  /** 图片模型专用：参考图编辑协议 */
  imageProtocol?: ImageProtocolPreset
  /** 随预设写入 params 的协议参数，见后端 adapters.ts */
  params?: Record<string, unknown>
  /** 官方 API 参考文档（设置页展示） */
  docs?: string
  /** 文档说明 / 备注 */
  note?: string
}

const BEARER: PresetAuth = {
  mode: 'bearer',
  label: 'API Key',
  placeholder: 'sk-... / 控制台创建的 API Key',
  supportsDiscovery: true,
}

export const MODEL_PRESETS: ModelPreset[] = [
  // ---------- 阿里云百炼 ----------
  {
    key: 'aliyun-bailian-video',
    vendor: '阿里云百炼 · 万相（原生异步）',
    provider: 'aliyun',
    types: ['video'],
    // 视频是 DashScope 原生接口，不是 compatible-mode；后端会把 /compatible-mode/v1 纠正成 /api/v1
    apiUrl: 'https://dashscope.aliyuncs.com/api/v1',
    modelNames: ['wan2.7-t2v', 'wan2.7-i2v', 'wan2.6-i2v', 'wan2.6-t2v'],
    auth: BEARER,
    duration: { min: 2, max: 15 },
    params: { videoProtocol: 'dashscope' },
    docs: 'https://docs.bailian.console.aliyun.com/zh/model-studio/text-to-video-api-reference',
    note: 'POST /services/aigc/video-generation/video-synthesis（必带 X-DashScope-Async），查询 /tasks/{id}；'
      + 'wan2.7 用 resolution(720P/1080P)+ratio，早期模型用 size',
  },
  {
    key: 'aliyun-bailian-wan3',
    vendor: '阿里云百炼 · 万相3.0',
    provider: 'aliyun',
    types: ['video'],
    apiUrl: 'https://dashscope.aliyuncs.com/api/v1',
    modelNames: ['wan3.0-t2v', 'wan3.0-i2v'],
    auth: BEARER,
    duration: { min: 2, max: 30 },
    params: { videoProtocol: 'dashscope' },
    docs: 'https://docs.bailian.console.aliyun.com/zh/model-studio/text-to-video-api-reference',
    note: '万相 3.0：单次 2-30 秒整数，480P/720P/1080P，原生带音频；模型名以控制台「模型列表」为准',
  },
  {
    key: 'aliyun-bailian-llm',
    vendor: '阿里云百炼 · 通义千问',
    provider: 'aliyun',
    types: ['llm'],
    apiUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    modelNames: ['qwen-plus', 'qwen-max', 'qwen-turbo', 'qwen3-235b-a22b'],
    auth: BEARER,
    docs: 'https://docs.bailian.console.aliyun.com/zh/model-studio/compatibility-of-openai-with-dashscope',
    note: '文本类走 OpenAI 兼容 /chat/completions，Base URL 为 /compatible-mode/v1',
  },
  {
    key: 'aliyun-image',
    vendor: '阿里云百炼 · 图像生成（万相 / 千问）',
    provider: 'aliyun',
    types: ['image'],
    // 兼容地址没有 /images/generations，出图走原生多模态同步接口
    apiUrl: 'https://dashscope.aliyuncs.com/api/v1',
    modelNames: ['qwen-image-3.0-pro', 'qwen-image-2.1-pro', 'wan2.7-image-pro', 'z-image-turbo'],
    auth: BEARER,
    imageProtocol: {
      editMode: 'dashscope',
      editPath: 'services/aigc/multimodal-generation/generation',
      imageField: 'image',
    },
    docs: 'https://docs.bailian.console.aliyun.com/zh/model-studio/base-url',
    note: 'POST /services/aigc/multimodal-generation/generation：文字与参考图（data URI）一起进 messages，'
      + '尺寸写 1024*1536；兼容模式（/compatible-mode/v1）没有出图路由',
  },
  {
    key: 'aliyun-bailian-tts',
    vendor: '阿里云百炼 · Qwen-TTS',
    provider: 'aliyun',
    types: ['tts'],
    apiUrl: 'https://dashscope.aliyuncs.com/api/v1',
    modelNames: ['qwen3-tts-flash'],
    auth: BEARER,
    params: {
      speechProtocol: 'dashscope',
      speechPath: 'services/aigc/multimodal-generation/generation',
      voice: 'Cherry',
      languageType: 'Chinese',
    },
    docs: 'https://docs.bailian.console.aliyun.com/zh/model-studio/base-url',
    note: '合成走 /services/aigc/multimodal-generation/generation（input.text + input.voice），返回 output.audio.url',
  },
  {
    key: 'aliyun-bailian-cosyvoice',
    vendor: '阿里云百炼 · CosyVoice',
    provider: 'aliyun',
    types: ['tts'],
    apiUrl: 'https://dashscope.aliyuncs.com/api/v1',
    modelNames: ['cosyvoice-v3-flash', 'cosyvoice-v3-plus'],
    auth: BEARER,
    params: {
      speechProtocol: 'dashscope',
      speechPath: 'services/audio/tts/SpeechSynthesizer',
      voice: 'longanyang',
      responseFormat: 'mp3',
      sampleRate: 24000,
    },
    docs: 'https://docs.bailian.console.aliyun.com/zh/model-studio/base-url',
    note: 'CosyVoice 用 /services/audio/tts/SpeechSynthesizer，input 需带 format/sample_rate',
  },
  {
    key: 'aliyun-bailian-asr',
    vendor: '阿里云百炼 · 语音识别（Qwen-ASR）',
    provider: 'aliyun',
    types: ['asr'],
    apiUrl: 'https://dashscope.aliyuncs.com/api/v1',
    modelNames: ['qwen-audio-3.0-asr-flash', 'qwen3-asr-flash', 'fun-asr-flash-2026-06-15'],
    auth: BEARER,
    params: {
      asrProtocol: 'dashscope',
      transcribePath: 'services/aigc/multimodal-generation/generation',
    },
    docs: 'https://docs.bailian.console.aliyun.com/zh/model-studio/base-url',
    note: '音频以 data URI 放进 messages[].content[].input_audio，同步返回文本；单次 ≤5 分钟 / 10MB',
  },

  // ---------- 火山引擎 · 方舟 ----------
  {
    key: 'volcengine-seedance',
    vendor: '火山方舟 · 豆包 Seedance',
    provider: 'volcengine',
    types: ['video'],
    apiUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    modelNames: ['doubao-seedance-2-5-260628', 'doubao-seedance-2-0-260128', 'doubao-seedance-1-0-pro-250528'],
    auth: BEARER,
    duration: { min: 4, max: 30 },
    params: { videoProtocol: 'ark' },
    docs: 'https://ark.volcengine.com/region:cn-beijing/docs/create-video-generation-task-api.md',
    note: 'POST /contents/generations/tasks（content 数组 + image_url，首帧 role=first_frame），'
      + '查询 /contents/generations/tasks/{id}，视频在 content.video_url；resolution 用 480p/720p/1080p',
  },
  {
    key: 'volcengine-jimeng',
    vendor: '火山方舟 · 即梦',
    provider: 'volcengine',
    types: ['video'],
    apiUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    modelNames: ['即梦视频3.0pro', 'jimeng-video-3.0-pro'],
    auth: BEARER,
    duration: { min: 5, max: 10, options: [5, 10] },
    params: { videoProtocol: 'ark' },
    docs: 'https://ark.volcengine.com/region:cn-beijing/docs/create-video-generation-task-api.md',
    note: '即梦 3.0 Pro 单次仅 5 秒或 10 秒；仍走方舟内容生成任务',
  },
  {
    key: 'volcengine-llm',
    vendor: '火山方舟 · 豆包大模型',
    provider: 'volcengine',
    types: ['llm'],
    apiUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    modelNames: ['doubao-seed-1-6', 'doubao-pro-32k', 'doubao-lite-32k'],
    auth: BEARER,
    docs: 'https://ark.volcengine.com/region:cn-beijing/docs/chat-api',
    note: 'OpenAI 兼容 /chat/completions；也可填控制台的 Endpoint ID（ep-xxx）',
  },
  {
    key: 'volcengine-image',
    vendor: '火山方舟 · 豆包 Seedream（多图编辑）',
    provider: 'volcengine',
    types: ['image'],
    apiUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    modelNames: ['doubao-seedream-5-5-261028', 'doubao-seedream-5-0-pro-260628', 'doubao-seedream-4-0-260415'],
    auth: BEARER,
    imageProtocol: { editMode: 'json', editPath: 'images/generations', imageField: 'image' },
    params: { extraBody: { watermark: false } },
    docs: 'https://ark.volcengine.com/region:cn-beijing/docs/image-generation-api.md',
    note: 'POST /images/generations，参考图放 JSON image 数组（URL 或 data URI）；5.x 最多 10 张，4.0 最多 14 张',
  },

  // ---------- 腾讯云混元 ----------
  {
    key: 'tencent-hunyuan-llm',
    vendor: '腾讯混元 · OpenAI 兼容',
    provider: 'tencent',
    types: ['llm'],
    apiUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
    modelNames: ['hunyuan-turbos-latest', 'hunyuan-t1-latest', 'hunyuan-vision'],
    auth: BEARER,
    docs: 'https://cloud.tencent.com/document/product/1729/111007',
    note: '混元 API Key（Bearer）走 OpenAI 兼容 /chat/completions；Key 在混元控制台「API Key」页创建，不是腾讯云 SecretId',
  },
  {
    key: 'tencent-hunyuan-tc3',
    vendor: '腾讯混元 · 腾讯云 API 3.0（签名）',
    provider: 'tencent',
    types: ['llm'],
    apiUrl: 'https://hunyuan.tencentcloudapi.com',
    modelNames: ['hunyuan-turbos-latest', 'hunyuan-t1-latest'],
    auth: {
      mode: 'tc3',
      label: '签名凭证',
      placeholder: 'SecretId:SecretKey（可选第 3 段填临时 Token）',
      supportsDiscovery: false,
    },
    params: { authMode: 'tc3', region: 'ap-guangzhou' },
    docs: 'https://cloud.tencent.com/document/api/1729/105701',
    note: 'TC3-HMAC-SHA256 签名调用 ChatCompletions（X-TC-Version 2023-09-01）；'
      + '凭证按「SecretId:SecretKey」填写，只支持文本对话，不支持图片识别',
  },

  // ---------- 百度智能云 · 千帆 / 语音 ----------
  {
    key: 'baidu-qianfan-llm',
    vendor: '百度千帆 · 大模型推理 v2',
    provider: 'baidu',
    types: ['llm'],
    apiUrl: 'https://qianfan.baidubce.com/v2',
    modelNames: ['ernie-4.5-turbo-128k', 'ernie-x1-turbo-32k', 'deepseek-v3'],
    auth: {
      mode: 'bearer',
      label: 'API Key',
      placeholder: 'bce-v3/ALTAK-...（千帆控制台 API Key）',
      supportsDiscovery: true,
    },
    docs: 'https://cloud.baidu.com/doc/qianfan-api/s/4lqoklcrk',
    note: '千帆 v2 是 OpenAI 兼容接口（/v2/chat/completions），用 API Key 直连；不要填 access_token',
  },
  {
    key: 'baidu-asr',
    vendor: '百度智能云 · 短语音识别',
    provider: 'baidu',
    types: ['asr'],
    apiUrl: 'https://vop.baidu.com/server_api',
    modelNames: ['baidu-asr'],
    auth: {
      mode: 'baidu',
      label: '签名凭证',
      placeholder: 'APIKey:SecretKey（语音应用）',
      supportsDiscovery: false,
    },
    params: { asrProtocol: 'baidu', authMode: 'baidu', devPid: 1537 },
    docs: 'https://ai.baidu.com/ai-doc/SPEECH/Jlbxdezuf',
    note: '音频转 16k 单声道后整体 base64（len 为原始字节数）；dev_pid 1537 普通话、15372 英语；单次 ≤60 秒',
  },
  {
    key: 'baidu-tts',
    vendor: '百度智能云 · 短文本语音合成',
    provider: 'baidu',
    types: ['tts'],
    apiUrl: 'https://tsn.baidu.com/text2audio',
    modelNames: ['baidu-tts'],
    auth: {
      mode: 'baidu',
      label: '签名凭证',
      placeholder: 'APIKey:SecretKey（语音应用）',
      supportsDiscovery: false,
    },
    params: { speechProtocol: 'baidu', authMode: 'baidu', voice: '5003' },
    docs: 'https://ai.baidu.com/ai-doc/SPEECH/mlbxh7xie',
    note: '表单提交，aue=3 返回 mp3；per 为发音人（5003 度逍遥精品、0 度小美、1 度小宇），单次 ≤1024 GBK 字节（超长自动分段拼接）',
  },

  // ---------- 科大讯飞 ----------
  {
    key: 'xfyun-asr',
    vendor: '科大讯飞 · 语音听写（iat）',
    provider: 'xfyun',
    types: ['asr'],
    apiUrl: 'https://iat-api.xfyun.cn/v2/iat',
    modelNames: ['xfyun-iat'],
    auth: {
      mode: 'xfyun',
      label: '签名凭证',
      placeholder: 'APPID:APIKey:APISecret',
      supportsDiscovery: false,
    },
    params: { asrProtocol: 'xfyun', authMode: 'xfyun', language: 'zh_cn', domain: 'iat', accent: 'mandarin' },
    docs: 'https://www.xfyun.cn/doc/asr/voicedictation/API.html',
    note: 'WebSocket + HMAC-SHA256 签名；音频需 16k/单声道（后端自动用 ffmpeg 转换）；单会话上限 60 秒，超出请分片',
  },
  {
    key: 'xfyun-tts',
    vendor: '科大讯飞 · 在线语音合成',
    provider: 'xfyun',
    types: ['tts'],
    apiUrl: 'https://tts-api.xfyun.cn/v2/tts',
    modelNames: ['xfyun-tts'],
    auth: {
      mode: 'xfyun',
      label: '签名凭证',
      placeholder: 'APPID:APIKey:APISecret',
      supportsDiscovery: false,
    },
    params: { speechProtocol: 'xfyun', authMode: 'xfyun', voice: 'x4_xiaoyan' },
    docs: 'https://www.xfyun.cn/doc/tts/online_tts/API.html',
    note: 'WebSocket + HMAC-SHA256 签名；business.aue=lame 流式返回 mp3；发音人（vcn）需先在控制台添加',
  },

  // ---------- 智谱 AI ----------
  {
    key: 'zhipu-llm',
    vendor: '智谱 AI · GLM',
    provider: 'zhipu',
    types: ['llm'],
    apiUrl: 'https://open.bigmodel.cn/api/paas/v4',
    modelNames: ['glm-4.6', 'glm-4-plus', 'glm-4-flash'],
    auth: BEARER,
    docs: 'https://docs.bigmodel.cn/cn/api/introduction',
    note: 'OpenAI 兼容 /chat/completions（Bearer API Key）',
  },
  {
    key: 'zhipu-image',
    vendor: '智谱 AI · 图像生成（GLM-Image / CogView）',
    provider: 'zhipu',
    types: ['image'],
    apiUrl: 'https://open.bigmodel.cn/api/paas/v4',
    modelNames: ['glm-image', 'cogview-4', 'cogview-4-250304'],
    auth: BEARER,
    docs: 'https://docs.bigmodel.cn/api-reference/%E6%A8%A1%E5%9E%8B-api/%E5%9B%BE%E5%83%8F%E7%94%9F%E6%88%90',
    note: 'POST /images/generations（同步），返回 data[0].url（有效期 30 天）；'
      + 'size 用 1024x1024 / 768x1344 / 720x1440 等；该接口不支持参考图输入',
  },
  {
    key: 'zhipu-video',
    vendor: '智谱 · 清影',
    provider: 'zhipu',
    types: ['video'],
    apiUrl: 'https://open.bigmodel.cn/api/paas/v4',
    modelNames: ['cogvideox-3'],
    auth: BEARER,
    duration: { min: 2, max: 10 },
    params: { submitPath: 'videos/generations', queryPath: 'async-result/{id}', imageField: 'image_url', imageFieldArray: true },
    docs: 'https://docs.bigmodel.cn/api-reference',
    note: '提交 /videos/generations（参考图字段 image_url），查询 /async-result/{id}；清影单次约 2-10 秒',
  },
  {
    key: 'zhipu-tts',
    vendor: '智谱 AI · GLM-TTS 语音合成',
    provider: 'zhipu',
    types: ['tts'],
    apiUrl: 'https://open.bigmodel.cn/api/paas/v4',
    modelNames: ['glm-tts'],
    auth: BEARER,
    params: { voice: 'female', responseFormat: 'wav' },
    docs: 'https://docs.bigmodel.cn/cn/guide/models/sound-and-video/glm-tts',
    note: 'OpenAI 兼容 POST /audio/speech（Bearer），body {model, input, voice, response_format}，返回音频；音色 female/male/tongtong 等',
  },
  {
    key: 'zhipu-asr',
    vendor: '智谱 AI · GLM-ASR 语音识别',
    provider: 'zhipu',
    types: ['asr'],
    apiUrl: 'https://open.bigmodel.cn/api/paas/v4',
    modelNames: ['glm-asr-2512'],
    auth: BEARER,
    docs: 'https://docs.bigmodel.cn/cn/guide/models/sound-and-video/glm-asr-2512',
    note: 'OpenAI 兼容 POST /audio/transcriptions（multipart：file + model），返回转写文本',
  },

  // ---------- 可灵 AI ----------
  {
    key: 'kling-video',
    vendor: '可灵 AI（快手）',
    provider: 'kling',
    types: ['video'],
    // 国内域名；国际站为 https://api-singapore.klingai.com
    apiUrl: 'https://api-beijing.klingai.com',
    modelNames: ['kling-v2-6', 'kling-v2-5-turbo', 'kling-v1-6'],
    auth: {
      mode: 'kling',
      label: '签名凭证',
      placeholder: 'AccessKey:SecretKey（可灵 AK:SK）',
      supportsDiscovery: false,
    },
    duration: { min: 5, max: 10, options: [5, 10] },
    params: { videoProtocol: 'kling', authMode: 'kling', mode: 'standard' },
    docs: 'https://klingai.com/document-api/apiReference/',
    note: 'AK/SK 签 JWT（HS256，25 分钟有效）；有参考图走 /v1/videos/image2video，否则 /v1/videos/text2video；'
      + '查询 /v1/videos/{kind}/{id}，成品在 task_result.videos[0].url（30 天后清理）',
  },

  // ---------- DeepSeek ----------
  {
    key: 'deepseek-llm',
    vendor: 'DeepSeek 深度求索',
    provider: 'deepseek',
    types: ['llm'],
    apiUrl: 'https://api.deepseek.com/v1',
    modelNames: ['deepseek-chat', 'deepseek-reasoner'],
    auth: BEARER,
    docs: 'https://api-docs.deepseek.com/zh-cn/api/deepseek-api/',
    note: 'OpenAI 兼容，Base URL 可用 https://api.deepseek.com 或 /v1；仅提供文本/推理模型，无图片、视频、语音能力',
  },

  // ---------- 硅基流动 SiliconFlow ----------
  {
    key: 'siliconflow-llm',
    vendor: '硅基流动 · 文本对话',
    provider: 'siliconflow',
    types: ['llm'],
    apiUrl: 'https://api.siliconflow.cn/v1',
    modelNames: ['Qwen/Qwen2.5-72B-Instruct', 'deepseek-ai/DeepSeek-V3', 'THUDM/glm-4-9b-chat'],
    auth: BEARER,
    docs: 'https://docs.siliconflow.cn/docs/api/chat-completions',
    note: 'OpenAI 兼容 /chat/completions；模型名带「组织/模型」前缀，以平台模型列表为准',
  },
  {
    key: 'siliconflow-image',
    vendor: '硅基流动 · 图像生成',
    provider: 'siliconflow',
    types: ['image'],
    apiUrl: 'https://api.siliconflow.cn/v1',
    modelNames: ['Kwai-Kolors/Kolors', 'Qwen/Qwen-Image', 'black-forest-labs/FLUX.1-schnell'],
    auth: BEARER,
    imageProtocol: { editMode: 'json', editPath: 'images/generations' },
    params: { sizeField: 'image_size', omitN: true, omitResponseFormat: true },
    docs: 'https://docs.siliconflow.cn/docs/api/images-generations-post',
    note: 'POST /images/generations，尺寸字段 image_size（1024x1024 等）；响应在 images[0].url，链接有效期 1 小时',
  },
  {
    key: 'siliconflow-video',
    vendor: '硅基流动 · 视频生成（异步）',
    provider: 'siliconflow',
    types: ['video'],
    apiUrl: 'https://api.siliconflow.cn/v1',
    modelNames: ['MiniMaxAI/MiniMax-H3', 'Wan-AI/Wan2.1-1.3B-T2V-720P'],
    auth: BEARER,
    duration: { min: 5, max: 15 },
    params: {
      submitPath: 'video/submit',
      videoQueryMethod: 'POST',
      queryPath: 'video/status',
      videoQueryIdField: 'requestId',
      imagesField: 'images',
      extraBody: { resolution: '768p' },
    },
    docs: 'https://docs.siliconflow.cn/docs/api/video-submit-post',
    note: '提交 /v1/video/submit 返回 requestId；查询 POST /v1/video/status（body 带 requestId），'
      + '成品在 results.videos[0].url；参考图走 images 数组（首帧 role=first_frame）',
  },
  {
    key: 'siliconflow-tts',
    vendor: '硅基流动 · 语音合成',
    provider: 'siliconflow',
    types: ['tts'],
    apiUrl: 'https://api.siliconflow.cn/v1',
    modelNames: ['FunAudioLLM/CosyVoice2-0.5B'],
    auth: BEARER,
    docs: 'https://docs.siliconflow.cn/docs/api/audio-speech-post',
    note: 'OpenAI 兼容 POST /audio/speech，直接返回音频二进制；音色/发音人按模型参数填写',
  },
  {
    key: 'siliconflow-asr',
    vendor: '硅基流动 · 语音识别',
    provider: 'siliconflow',
    types: ['asr'],
    apiUrl: 'https://api.siliconflow.cn/v1',
    modelNames: ['FunAudioLLM/SenseVoiceSmall'],
    auth: BEARER,
    docs: 'https://docs.siliconflow.cn/docs/api/audio-transcriptions-post',
    note: 'OpenAI 兼容 POST /audio/transcriptions（multipart），返回转写文本',
  },

  // ---------- MiniMax ----------
  {
    key: 'minimax-video',
    vendor: 'MiniMax · 海螺',
    provider: 'minimax',
    types: ['video'],
    apiUrl: 'https://api.minimaxi.com',
    modelNames: ['MiniMax-Hailuo-02', 'MiniMax-Hailuo-2.3'],
    auth: BEARER,
    duration: { min: 4, max: 15 },
    params: { submitPath: 'v1/video_generation', queryPath: 'v1/query/video_generation?task_id={id}' },
    docs: 'https://platform.minimaxi.com/document/video_generation',
    note: '提交 /v1/video_generation，查询 /v1/query/video_generation?task_id=；'
      + '官方返回 file_id，需再调 /v1/files/retrieve 取下载链接',
  },
  {
    key: 'minimax-llm',
    vendor: 'MiniMax',
    provider: 'minimax',
    types: ['llm'],
    apiUrl: 'https://api.minimaxi.com/v1',
    modelNames: ['MiniMax-M2', 'MiniMax-Text-01'],
    auth: BEARER,
    docs: 'https://platform.minimaxi.com/document/guides/chat-completion',
    note: 'OpenAI 兼容 /chat/completions',
  },
  {
    key: 'minimax-tts',
    vendor: 'MiniMax · 语音合成',
    provider: 'minimax',
    types: ['tts'],
    apiUrl: 'https://api.minimaxi.com/v1',
    modelNames: ['speech-02-hd', 'speech-02-turbo'],
    auth: BEARER,
    params: { speechProtocol: 'minimax', responseFormat: 'mp3' },
    docs: 'https://platform.minimaxi.com/document/T2A%20V2',
    note: 'TTS 是 /v1/t2a_v2（text + voice_setting.voice_id，返回 hex 音频），不是 OpenAI /audio/speech',
  },

  // ---------- OpenAI ----------
  {
    key: 'minimax-voice-clone',
    vendor: 'MiniMax · 音色克隆（上传样音 / 拉取音色）',
    provider: 'minimax',
    types: ['voice-clone'],
    apiUrl: 'https://api.minimaxi.com',
    modelNames: ['speech-2.8-hd', 'speech-02-hd'],
    auth: BEARER,
    params: {
      voiceCloneProtocol: 'minimax',
      voiceListPath: 'v1/get_voice',
      voiceUploadPath: 'v1/files/upload',
      voiceClonePath: 'v1/voice_clone',
    },
    docs: 'https://platform.minimaxi.com/docs/api-reference/voice-management-get',
    note: '填 API Key 后点「获取音色」可列出该 Key 下全部音色（含控制台手动上传的）。'
      + '选 Kokoro / 音色库样音时会自动上传克隆，合成时用返回的 voice_id；声音克隆需先完成实名认证。',
  },

  // ---------- 阿里云百炼 · 声音复刻 ----------
  {
    key: 'aliyun-bailian-voice-clone',
    vendor: '阿里云百炼 · 声音复刻（CosyVoice / Qwen-Audio）',
    provider: 'aliyun',
    types: ['voice-clone'],
    apiUrl: 'https://dashscope.aliyuncs.com/api/v1',
    modelNames: ['cosyvoice-v3-flash', 'cosyvoice-v3-plus', 'qwen-audio-3.1-tts-flash', 'qwen-audio-3.1-tts-plus'],
    auth: BEARER,
    params: {
      voiceCloneProtocol: 'dashscope',
      voiceClonePath: 'api/v1/services/audio/tts/customization',
    },
    docs: 'https://help.aliyun.com/zh/model-studio/voice-clone-design-http-api',
    note: '样音转 Base64 直接提交（不需要公网地址）；「模型名称」填目标 TTS 模型，复刻音色只能用它合成。'
      + '点「获取音色」列出已复刻的音色（审核中的会过滤）。'
      + '也可把 API 地址换成业务空间专属域名 https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api/v1。',
  },

  // ---------- 千问 AI 聚合站（maas.qianwenaiapi.com，DashScope 兼容协议） ----------
  {
    key: 'qianwenai-llm',
    vendor: '千问 AI · 文本对话（聚合站）',
    provider: 'aliyun',
    types: ['llm'],
    apiUrl: 'https://maas.qianwenaiapi.com/compatible-mode/v1',
    modelNames: ['qwen4-max', 'qwen3.7-plus', 'qwen3.8-flash'],
    auth: BEARER,
    docs: 'https://platform.qianwenai.com/docs/api-reference/toolkitframework/openai-compatible/overview',
    note: 'OpenAI 兼容 /chat/completions；平台还聚合 DeepSeek/Kimi/GLM/MiniMax 等三方模型，模型名以「获取模型」列表为准',
  },
  {
    key: 'qianwenai-image',
    vendor: '千问 AI · 图像生成（聚合站）',
    provider: 'aliyun',
    types: ['image'],
    apiUrl: 'https://maas.qianwenaiapi.com/api/v1',
    modelNames: [
      'qwen-image-3.0',
      'qwen-image-3.0-pro',
      'qwen-image-2.1-pro',
      'qwen-image-2.1-turbo',
      'wan2.7-image-pro',
    ],
    auth: BEARER,
    imageProtocol: {
      editMode: 'dashscope',
      editPath: 'services/aigc/multimodal-generation/generation',
      imageField: 'image',
    },
    docs: 'https://platform.qianwenai.com/docs/developer-guides/getting-started/introduction',
    note: '走 DashScope 原生多模态同步接口（messages 带参考图 data URI），兼容模式下没有出图路由',
  },
  {
    key: 'qianwenai-video',
    vendor: '千问 AI · 视频生成（聚合站）',
    provider: 'aliyun',
    types: ['video'],
    apiUrl: 'https://maas.qianwenaiapi.com/api/v1',
    modelNames: ['wan2.7-t2v', 'wan2.7-i2v', 'wan3.0-t2v'],
    auth: BEARER,
    duration: { min: 2, max: 15 },
    params: { videoProtocol: 'dashscope' },
    docs: 'https://platform.qianwenai.com/docs/developer-guides/getting-started/introduction',
    note: 'DashScope 原生异步：POST /services/aigc/video-generation/video-synthesis（带 X-DashScope-Async），查询 /tasks/{id}',
  },
  {
    key: 'qianwenai-tts',
    vendor: '千问 AI · 语音合成（聚合站）',
    provider: 'aliyun',
    types: ['tts'],
    apiUrl: 'https://maas.qianwenaiapi.com/api/v1',
    modelNames: ['qwen3-tts-flash', 'cosyvoice-v3-flash'],
    auth: BEARER,
    params: {
      speechProtocol: 'dashscope',
      speechPath: 'services/aigc/multimodal-generation/generation',
      voice: 'Cherry',
      languageType: 'Chinese',
    },
    docs: 'https://platform.qianwenai.com/docs/developer-guides/getting-started/introduction',
    note: 'DashScope 语音合成（input.text + input.voice）；CosyVoice 类模型走 SpeechSynthesizer 端点',
  },
  {
    key: 'qianwenai-asr',
    vendor: '千问 AI · 语音识别（聚合站）',
    provider: 'aliyun',
    types: ['asr'],
    apiUrl: 'https://maas.qianwenaiapi.com/api/v1',
    modelNames: ['qwen3-asr-flash', 'fun-asr-flash'],
    auth: BEARER,
    params: {
      asrProtocol: 'dashscope',
      transcribePath: 'services/aigc/multimodal-generation/generation',
    },
    docs: 'https://platform.qianwenai.com/docs/developer-guides/getting-started/introduction',
    note: '音频以 data URI 放进 messages[].content[].input_audio，同步返回文本',
  },
  {
    key: 'qianwenai-voice-clone',
    vendor: '千问 AI · 声音复刻（聚合站）',
    provider: 'aliyun',
    types: ['voice-clone'],
    apiUrl: 'https://maas.qianwenaiapi.com/api/v1',
    modelNames: ['qwen-audio-3.1-tts-flash', 'cosyvoice-v3-flash'],
    auth: BEARER,
    params: {
      voiceCloneProtocol: 'dashscope',
      voiceClonePath: 'api/v1/services/audio/tts/customization',
    },
    docs: 'https://platform.qianwenai.com/docs/developer-guides/getting-started/introduction',
    note: '样音转 Base64 注册复刻音色；复刻音色只能用对应 TTS 模型合成',
  },

  // ---------- 火山引擎 · 豆包声音复刻 ----------
  {
    key: 'volcengine-voice-clone',
    vendor: '火山引擎 · 豆包声音复刻（V3）',
    provider: 'volcengine',
    types: ['voice-clone'],
    apiUrl: 'https://voice.cn-beijing.volces.com',
    modelNames: ['seed-tts-3-0'],
    auth: BEARER,
    params: {
      voiceCloneProtocol: 'volcengine',
      voiceClonePath: 'api/v3/tts/voice_clone',
      voiceListPath: 'api/v3/tts/get_voice',
      voiceCloneLanguage: 0,
    },
    docs: 'https://www.volcengine.com/docs/doubao-voice/seed-tts-3-0-voice-cloning-register',
    note: '鉴权用 X-Api-Key（不是 Bearer）；样音转 Base64 注册，10–60 秒，注册后音色即出现在本地缓存。'
      + '官方 get_voice 只能按音色 ID 查询、不支持列出全部，因此「获取音色」只显示本平台克隆过的音色。',
  },

  {
    key: 'openai-video',
    vendor: 'OpenAI · Sora',
    provider: 'openai',
    types: ['video'],
    apiUrl: 'https://api.openai.com/v1',
    modelNames: ['sora-2', 'sora-2-pro'],
    auth: BEARER,
    duration: { min: 4, max: 20, options: [4, 8, 12, 20] },
    params: { submitPath: 'videos', queryPath: 'videos/{id}' },
    docs: 'https://platform.openai.com/docs/api-reference/videos',
    note: '提交 POST /videos，查询 GET /videos/{id}，成品要再取 /videos/{id}/content',
  },
  {
    key: 'openai-llm',
    vendor: 'OpenAI',
    provider: 'openai',
    types: ['llm'],
    apiUrl: 'https://api.openai.com/v1',
    modelNames: ['gpt-4o', 'gpt-4.1', 'gpt-5'],
    auth: BEARER,
    docs: 'https://platform.openai.com/docs/api-reference/chat',
    note: 'OpenAI 兼容 /chat/completions；本地 Ollama / vLLM 也选这项，'
      + '地址填 http://127.0.0.1:11434/v1（需后端开启 MODEL_ALLOW_LOCAL_ENDPOINT=1 才允许保存）',
  },
  {
    key: 'openai-tts',
    vendor: 'OpenAI · TTS',
    provider: 'openai',
    types: ['tts'],
    apiUrl: 'https://api.openai.com/v1',
    modelNames: ['gpt-4o-mini-tts', 'tts-1-hd'],
    auth: BEARER,
    docs: 'https://platform.openai.com/docs/api-reference/audio/createSpeech',
    note: 'POST /audio/speech，直接返回二进制音频',
  },
  {
    key: 'openai-asr',
    vendor: 'OpenAI · Whisper',
    provider: 'openai',
    types: ['asr'],
    apiUrl: 'https://api.openai.com/v1',
    modelNames: ['whisper-1', 'gpt-4o-mini-transcribe'],
    auth: BEARER,
    docs: 'https://platform.openai.com/docs/api-reference/audio/createTranscription',
    note: 'POST /audio/transcriptions（multipart）',
  },

  // ---------- 本地 / 自建 ----------
  {
    key: 'openai-image-edits',
    vendor: 'OpenAI / 自建 · /images/edits',
    provider: 'openai',
    types: ['image'],
    apiUrl: 'https://api.openai.com/v1',
    modelNames: ['gpt-image-1'],
    auth: BEARER,
    imageProtocol: { editMode: 'multipart', editPath: 'images/edits' },
    docs: 'https://platform.openai.com/docs/api-reference/images/createEdit',
    note: '使用官方 multipart image[] 文件字段；不走 JSON image 数组',
  },

  // ---------- 天翼AI开放平台（中国电信 · 星辰 MaaS） ----------
  // 文档：https://www.teleai.com.cn/doc/P228HLAPPUqAsxDu3qAj/1doREe7cQMNS1dtwBWFP
  // 注意域名是 api-maas.teleai.com.cn（api-maas 与 teleai 之间是点，不是连字符），
  // 且各能力路径都挂在站点根下（/aipaas/...、/v1/...），不是统一的一个 /v1 根。
  {
    key: 'teleai-llm',
    vendor: '天翼AI · 星辰文本（Xing4.x）',
    provider: 'teleai',
    types: ['llm'],
    apiUrl: 'https://api-maas.teleai.com.cn/v1',
    modelNames: ['Xing4.1-Preview', 'Xing4.0-29B-A4B', 'Xing4.0-29B-Intent'],
    auth: BEARER,
    docs: 'https://www.teleai.com.cn/doc/1MBaE2xId9JYYxLXUz2R/3jUbsGzfAj0Qe4A38Y0s',
    note: 'OpenAI 兼容：POST /v1/chat/completions（Authorization: Bearer）。模型名按控制台「文本模型」的服务名称填写',
  },
  {
    key: 'teleai-vl',
    vendor: '天翼AI · Xing-VL2.0 多模态理解',
    provider: 'teleai',
    types: ['llm'],
    apiUrl: 'https://api-maas.teleai.com.cn/aipaas/mllm/v1/telemm30b',
    modelNames: ['TeleAI/TeleMM'],
    auth: BEARER,
    // 这台的对话路径是 .../telemm30b/completions，没有 chat/ 前缀
    params: { chatPath: 'completions' },
    docs: 'https://www.teleai.com.cn/doc/V8kLnfmnH1DhV1X4lhpK/vo495VKWgXyTR4WoeD5q',
    note: '请求体与 OpenAI 一致（messages/stream），但路径是 /aipaas/mllm/v1/telemm30b/completions；model 若填必须是 TeleAI/TeleMM',
  },
  {
    key: 'teleai-image',
    vendor: '天翼AI · Xing-Image2.0（异步）',
    provider: 'teleai',
    types: ['image'],
    apiUrl: 'https://api-maas.teleai.com.cn',
    modelNames: ['Xing-Image2.0'],
    auth: BEARER,
    params: { imageProtocol: 'teleai', ratio: '9:16', quality: 'normal' },
    docs: 'https://www.teleai.com.cn/doc/P228HLAPPUqAsxDu3qAj/1doREe7cQMNS1dtwBWFP',
    note: '提交 /aipaas/mllm/v1/aiGeneratedImage/multimodal（task_id=10001、return_mode=1 拉模式），'
      + '按 seq_id 回查 /aipaas/lm/v1/asyncResult/query；一次 1~4 张、7 种比例，暂不支持参考图（图生图）',
  },
  {
    key: 'teleai-video',
    vendor: '天翼AI · Xing-Video2.0（异步）',
    provider: 'teleai',
    types: ['video'],
    apiUrl: 'https://api-maas.teleai.com.cn',
    modelNames: ['Xing-Video2.0'],
    auth: BEARER,
    duration: { min: 4, max: 15 },
    params: { videoProtocol: 'teleai', resolution: '720P' },
    docs: 'https://www.teleai.com.cn/product/Video-Generation',
    note: '提交 /aipaas/mllm/v1/xingchenVideoGen/video-synthesis（上游 model 实际为 Xing-Video2.1），'
      + '查询 /v1/tasks/{task_id}；4~15 秒、480P/720P，有首帧图时比例由图片自适应',
  },
  {
    key: 'teleai-asr',
    vendor: '天翼AI · 短语音识别（同步）',
    provider: 'teleai',
    types: ['asr'],
    apiUrl: 'https://api-maas.teleai.com.cn',
    modelNames: ['短语音识别'],
    auth: BEARER,
    params: { asrProtocol: 'teleai', sampleRate: 16000 },
    docs: 'https://www.teleai.com.cn/doc/xFIa2WTL9VuvKe3DGMzm/27AutoMMY5b1gvzLcGZd',
    note: 'POST /aipaas/voice/v1/asr/short（音频 base64，≤4MB 且 ≤1 分钟）；'
      + '更长的录音要在「非实时语音识别 / 音频文件转写」里用对应的长音频接口',
  },
]

/** 按模型类型取可用的预设 */
export function presetsForType(type: string): ModelPreset[] {
  return MODEL_PRESETS.filter((p) => (p.types as string[]).includes(type))
}

/** 根据 provider/modelName 反查时长能力（用于前端时长输入联动） */
export function durationCapabilityOf(
  provider: string,
  modelName: string,
  type = 'video',
): DurationCapability | undefined {
  const p = MODEL_PRESETS.find(
    (item) => item.types.includes(type as PresetModelType)
      && item.duration
      && item.provider === provider
      && item.modelNames.some((n) => n.toLowerCase() === modelName.toLowerCase()),
  )
  return p?.duration
}

/**
 * 从模型记录里读时长能力：优先取 params.durationMin/durationMax（用户可手改），
 * 再回退到预设表按 provider+modelName 匹配。
 */
export function durationCapabilityFromModel(model: {
  provider?: string
  modelName?: string
  params?: Record<string, any>
  type?: string
}): DurationCapability | undefined {
  const params = model.params || {}
  if (typeof params.durationMin === 'number' && typeof params.durationMax === 'number') {
    return {
      min: params.durationMin,
      max: params.durationMax,
      options: Array.isArray(params.durationOptions) && params.durationOptions.length
        ? params.durationOptions.map(Number)
        : undefined,
    }
  }
  return durationCapabilityOf(String(model.provider || ''), String(model.modelName || ''), model.type || 'video')
}

/** 把时长能力转成展示文案 */
export function durationCapabilityText(cap?: DurationCapability): string {
  if (!cap) return ''
  if (cap.options?.length) return `支持 ${cap.options.join(' / ')} 秒`
  if (cap.min === cap.max) return `仅支持 ${cap.min} 秒`
  return `单次支持 ${cap.min}-${cap.max} 秒`
}

/**
 * 总时长 → 需要切几段。
 *
 * 出片链路是「逐段生成再拼接」，所以总时长本身不受模型单段上限约束，
 * 但段数直接决定模型调用次数与等待时间。以前 UI 只写「总时长 60 秒」，
 * 用户不知道模型一次只出 5 秒、这 60 秒要跑 12 次模型。
 */
export function durationSegmentsFor(
  model: { provider?: string; modelName?: string; params?: Record<string, any>; type?: string } | null | undefined,
  totalSeconds: number,
): { perSegment: number; segments: number } {
  const cap = model ? durationCapabilityFromModel(model) : undefined
  const perSegment = cap
    ? (cap.options?.length ? Math.max(...cap.options) : cap.max)
    : 5
  const total = Number(totalSeconds) || 0
  const segments = perSegment > 0 ? Math.max(1, Math.ceil(total / perSegment)) : 1
  return { perSegment, segments }
}

/** 时长输入旁的一行说明：模型单段能力 + 本次要跑几段 */
export function durationSplitHint(
  model: { provider?: string; modelName?: string; params?: Record<string, any>; type?: string } | null | undefined,
  totalSeconds: number,
): string {
  if (!model) return '选好视频模型后，按它的单段时长自动切分'
  const cap = durationCapabilityFromModel(model)
  const { perSegment, segments } = durationSegmentsFor(model, totalSeconds)
  const base = cap
    ? `单次 ${cap.options?.length ? cap.options.join(' / ') : `${cap.min}-${cap.max}`} 秒`
    : `单次约 ${perSegment} 秒`
  return segments <= 1 ? `${base}，本次一次出完` : `${base}，本次分 ${segments} 段生成后拼接`
}
