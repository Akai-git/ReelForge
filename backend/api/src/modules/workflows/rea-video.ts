
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { rm, readFile, readdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { ApiError } from '../../response.js'
import { newId } from '../../ids.js'
import { config } from '../../config.js'
import { safeFetch } from '../../security.js'
import { storeBuffer, publicUrl, requireStoredPath } from '../../storage.js'
import { enqueue, type TaskRecord } from '../jobs/index.js'
import { generateScript } from './pipeline.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
// rea-video.ts 位于 backend/api/src/services/，源码位于 backend/services/rea-video/
const REA_DIR = path.resolve(process.env.REA_VIDEO_DIR || path.join(HERE, '../../../../services/rea-video'))
const REA_VENV_BIN = path.join(REA_DIR, '.venv', 'bin', 'rea-video')

const INSTALL_HINT = 'bash backend/services/rea-video/install.sh'

/**
 * 模型缓存目录：默认放项目内 `.models/`，而不是 ~/.cache。
 * 原因有两个：install.sh 会把模型预取到这里（走国内代理），两边必须是同一个路径才命中；
 * 另外重建 .venv 或换用户跑服务时，模型不会丢、也不用重下几百 MB。
 */
const REA_MODELS_DIR = process.env.REA_VIDEO_MODELS || path.join(REA_DIR, '.models')

/** 单次拆解的超时上限；长视频 + 开视觉模型会很慢，给足余量 */
const DECOMPOSE_TIMEOUT_MS = Number(process.env.REA_VIDEO_TIMEOUT_MS || 40 * 60 * 1000)

/** 远端素材下载上限：超过就拒绝，避免一条超大链接把进程内存打满 */
const REMOTE_VIDEO_MAX_BYTES = 500 * 1024 * 1024
const REMOTE_VIDEO_TIMEOUT_MS = 120_000

/**
 * 下载远端素材。
 *
 * videoUrl 直接来自请求体（普通租户就能填），绝对不能裸 fetch：
 * 否则服务端会被引导去请求 127.0.0.1 / 10.x / 169.254.169.254，把内网响应写进产物。
 * 这里走 safeFetch（字面量 IP 黑名单 + DNS 二次校验 + 逐跳重定向校验），
 * 体积按流累计——content-length 可以缺失或被伪造，不能只信头部。
 */
async function downloadRemoteVideo(url: string, signal: AbortSignal): Promise<Buffer> {
  const res = await safeFetch(url, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(REMOTE_VIDEO_TIMEOUT_MS)]),
  })
  if (!res.ok) throw new ApiError(502, `下载视频失败：HTTP ${res.status}`)
  const declared = Number(res.headers.get('content-length') || 0)
  if (declared > REMOTE_VIDEO_MAX_BYTES) throw new ApiError(413, '视频超过 500MB，请压缩后上传或改用本地上传')
  if (!res.body) throw new ApiError(502, '下载视频失败：内容为空')
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of Readable.fromWeb(res.body as any)) {
    const buf = Buffer.from(chunk as Buffer)
    total += buf.length
    if (total > REMOTE_VIDEO_MAX_BYTES) throw new ApiError(413, '视频超过 500MB，请压缩后上传或改用本地上传')
    chunks.push(buf)
  }
  if (!total) throw new ApiError(502, '下载视频失败：内容为空')
  return Buffer.concat(chunks, total)
}

function reaBin(): string {
  return process.env.REA_VIDEO_BIN || REA_VENV_BIN
}

export interface ReaVideoAvailability {
  available: boolean
  /** 给用户看的结论 */
  message: string
  /** 怎么修 */
  hint: string
  vlm: boolean
}

/** 视觉模型是否配齐：和 README 里的变量名保持一致，三项齐全才开 --vlm */
export function reaVlmConfigured(): boolean {
  return Boolean(process.env.REA_VLM_BASE_URL && process.env.REA_VLM_API_KEY && process.env.REA_VLM_MODEL)
    || Boolean(process.env.GEMINI_API_KEY)
}

let availabilityCache: { at: number; value: ReaVideoAvailability } | null = null
const AVAILABILITY_TTL_MS = 30_000

/**
 * 入口脚本的 shebang 是否还能用。
 *
 * venv 里 `bin/rea-video` 第一行写死了创建时的绝对路径（如
 * `#!/root/ai-video-platform/.../.venv/bin/python3.13`）。项目目录被移动、或整个
 * 目录从另一台机器同步过来时，文件还在但那个解释器已经不存在，执行直接
 * "bad interpreter"。只看 existsSync 会误报「就绪」，故障要等用户点拆解才暴露。
 * 这里读出 shebang 检查解释器是否存在，开销只有一次小文件读取。
 */
function brokenInterpreter(bin: string): string | null {
  try {
    const head = readFileSync(bin, 'utf8').slice(0, 256)
    if (!head.startsWith('#!')) return null // 原生二进制，没有 shebang，跳过
    const line = head.split('\n')[0].replace(/^#!\s*/, '').trim()
    const interpreter = line.split(/\s+/)[0]
    if (!interpreter || !interpreter.startsWith('/')) return null
    return existsSync(interpreter) ? null : interpreter
  } catch {
    return null
  }
}

/**
 * 可用性探测：检查可执行文件与 ffmpeg。
 * 结果缓存 30 秒——依赖不会秒变，但每次请求都 spawnSync 会白等好几秒。
 */
export function detectReaVideoAvailability(): ReaVideoAvailability {
  const now = Date.now()
  if (availabilityCache && now - availabilityCache.at < AVAILABILITY_TTL_MS) return availabilityCache.value

  const vlm = reaVlmConfigured()
  let value: ReaVideoAvailability
  const bin = reaBin()
  const missingInterpreter = brokenInterpreter(bin)

  if (!existsSync(bin)) {
    value = {
      available: false,
      message: `未安装 rea-video（找不到 ${bin}）`,
      hint: `在部署机器执行 ${INSTALL_HINT}，或用 REA_VIDEO_BIN 指定可执行文件路径`,
      vlm,
    }
  } else if (missingInterpreter) {
    // 文件在、但解释器没了：目录搬家或从别的机器同步过来的典型症状
    value = {
      available: false,
      message: `rea-video 无法执行：venv 指向的 Python 已不存在（${missingInterpreter}）`,
      hint: `通常是项目目录被移动或从其他机器同步过来，${INSTALL_HINT} 会自动重建 .venv`,
      vlm,
    }
  } else {
    // ffmpeg 是 rea-video 的硬依赖，缺了会跑到一半才失败，这里提前拦
    const ff = spawnSync('ffmpeg', ['-version'], { timeout: 8000 })
    if (ff.error || ff.status !== 0) {
      value = {
        available: false,
        message: '未安装 ffmpeg，rea-video 无法抽帧与切镜',
        hint: '在部署机器执行 apt install -y ffmpeg（CentOS 用 yum install ffmpeg）',
        vlm,
      }
    } else {
      value = {
        available: true,
        message: vlm ? '就绪（已配视觉模型）' : '就绪（未配视觉模型，画面描述会缺失）',
        hint: vlm ? '' : '在 backend/api/.env 配置 REA_VLM_BASE_URL / REA_VLM_API_KEY / REA_VLM_MODEL 可获得逐镜画面描述',
        vlm,
      }
    }
  }

  availabilityCache = { at: now, value }
  return value
}

/** 单个镜头归一后的形状：字段名做兜底，避免上游版本改名就整条链路报废 */
export interface DecomposeShot {
  index: number
  start: number
  end: number
  /** live_action / ai_video / code_render / avatar / cg_3d / screen_capture / still_motion ... */
  method: string
  description: string
  confidence: number | null
  keyframe: string
  keyframeUrl: string
}

export interface DecomposeResult {
  shotCount: number
  duration: number
  methods: Record<string, number>
  shots: DecomposeShot[]
  reportUrl: string
  breakdownUrl: string
  storyboardUrl: string
  summaryText: string
}

const num = (value: unknown, fallback = 0): number => {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function rawShots(ir: any): any[] {
  for (const key of ['shots', 'shot_list', 'segments', 'clips']) {
    const value = ir?.[key]
    if (Array.isArray(value)) return value
  }
  return []
}

function pickFirst(source: any, keys: string[]): any {
  for (const key of keys) {
    const value = source?.[key]
    if (value !== undefined && value !== null && value !== '') return value
  }
  return undefined
}

/**
 * breakdown.json → 统一镜头数组。
 * rea-video 的 IR 字段名在不同版本间会变（method/label/kind 并存），
 * 这里全部做兜底读取，宁可拿不全也不因为一个改名整条链路报错。
 */
export function normalizeBreakdown(ir: any): { shots: DecomposeShot[]; duration: number; methods: Record<string, number> } {
  const list = rawShots(ir)
  const methods: Record<string, number> = {}
  const shots: DecomposeShot[] = list.map((shot: any, i: number) => {
    const method = String(pickFirst(shot, ['method', 'label', 'kind', 'type', 'production', 'production_method']) || 'unknown')
    const start = num(pickFirst(shot, ['start', 'start_time', 'startTime', 't0', 'in']), 0)
    const end = num(pickFirst(shot, ['end', 'end_time', 'endTime', 't1', 'out']), start)
    const description = String(pickFirst(shot, ['description', 'desc', 'summary', 'content', 'vlm_description', 'caption']) || '')
    const confidenceRaw = pickFirst(shot, ['confidence', 'prob', 'probability', 'score'])
    const keyframe = String(pickFirst(shot, ['first_frame', 'keyframe', 'key_frame', 'thumb', 'thumbnail', 'contact_sheet', 'frame']) || '')
    methods[method] = (methods[method] || 0) + 1
    return {
      index: i + 1,
      start,
      end,
      method,
      description,
      confidence: confidenceRaw === undefined ? null : num(confidenceRaw, 0),
      keyframe,
      keyframeUrl: '',
    }
  })
  const duration = num(pickFirst(ir, ['duration', 'duration_sec', 'total_duration'])) || (shots.length ? shots[shots.length - 1].end : 0)
  return { shots, duration, methods }
}

/** 把镜头表压成一段可读文本：这是喂给脚本生成模型的原料 */
export function breakdownToText(shots: DecomposeShot[], duration: number): string {
  if (!shots.length) return '拆解完成，但没有识别出镜头。'
  const head = `视频总时长 ${duration.toFixed(1)}s，共 ${shots.length} 个镜头。`
  const body = shots.map((s) => {
    const span = `${s.start.toFixed(1)}-${s.end.toFixed(1)}s（${Math.max(0.1, s.end - s.start).toFixed(1)}s）`
    return `镜头${s.index} ${span} 制作方式=${s.method}${s.description ? `；画面：${s.description}` : ''}`
  })
  return [head, ...body].join('\n')
}

/** 拆解结果 → generateScript 的分析入参（结构对齐 analyzeContent 的输出约定） */
export function breakdownToAnalysis(shots: DecomposeShot[], duration: number): Record<string, any> {
  const scenes = shots.map((s) => ({
    id: `shot_${s.index}`,
    startTime: s.start,
    endTime: s.end,
    description: s.description,
    visualPrompt: s.description,
    narration: '',
    duration: Math.max(0.5, s.end - s.start),
  }))
  return {
    source: 'rea-video',
    duration,
    shotCount: shots.length,
    scenes,
    rhythm: {
      beatCount: shots.length,
      pacing: shots.length && duration ? (shots.length / duration > 0.4 ? '快节奏' : shots.length / duration > 0.2 ? '中节奏' : '慢节奏') : '未知',
      hookPosition: scenes.length ? `${scenes[0].startTime}-${scenes[0].endTime}s` : '',
    },
    proofScenes: shots.filter((s) => /特写|细节|演示|对比|close|detail/i.test(s.description)).map((s) => `${s.start}-${s.end}s`),
  }
}

/** 递归找 breakdown.json：`-o` 是父目录，实际产物在视频名子目录下 */
async function findBreakdown(dir: string, depth = 0): Promise<string | null> {
  if (depth > 3) return null
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (entry.isFile() && entry.name === 'breakdown.json') return path.join(dir, entry.name)
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'vlm_cache' || entry.name === 'clips') continue
    const found = await findBreakdown(path.join(dir, entry.name), depth + 1)
    if (found) return found
  }
  return null
}

const FRAME_RE = /\.(jpe?g|png|webp)$/i

/** 收集关键帧候选：优先 shots/ 下的图，其次文件名带 frame/first/thumb 的 */
async function listFrames(root: string, base = root, acc: string[] = []): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    const full = path.join(root, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'vlm_cache' || entry.name === 'clips') continue
      await listFrames(full, base, acc)
    } else if (FRAME_RE.test(entry.name)) {
      acc.push(path.relative(base, full).split(path.sep).join('/'))
    }
  }
  return acc
}

/** 把产物读进存储：工作目录临时存在，只留报告、IR、分镜总览和少量关键帧 */
async function persistLocalFile(filePath: string, storeName: string): Promise<string> {
  const buffer = await readFile(filePath)
  const stored = storeBuffer('uploads', buffer, storeName)
  return publicUrl(stored.rel)
}

/** 跑一次 rea-video；stdout/stderr 只留末尾，用于失败排查 */
function runReaVideo(
  inputPath: string,
  outDir: string,
  opts: { lang: string; vlm: boolean; signal?: AbortSignal },
): Promise<{ log: string }> {
  return new Promise((resolve, reject) => {
    const args = ['decompose', inputPath, '-o', outDir, '--lang', opts.lang, opts.vlm ? '--vlm' : '--no-vlm']

    const child = spawn(reaBin(), args, {
      cwd: outDir,
      env: { ...process.env, PYTHONUNBUFFERED: '1', REA_VIDEO_MODELS: REA_MODELS_DIR },
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const lines: string[] = []
    const absorb = (buf: Buffer) => {
      for (const line of String(buf).split('\n')) {
        const text = line.trim()
        if (!text) continue
        lines.push(text)
        if (lines.length > 200) lines.shift()
      }
    }
    child.stdout.on('data', absorb)
    child.stderr.on('data', absorb)

    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new ApiError(504, `视频拆解超时（${Math.round(DECOMPOSE_TIMEOUT_MS / 60000)} 分钟），可用 REA_VIDEO_TIMEOUT_MS 调整`))
    }, DECOMPOSE_TIMEOUT_MS)

    const onAbort = () => child.kill('SIGKILL')
    opts.signal?.addEventListener('abort', onAbort, { once: true })

    const cleanup = () => {
      clearTimeout(timer)
      opts.signal?.removeEventListener('abort', onAbort)
    }

    child.on('error', (error: NodeJS.ErrnoException) => {
      cleanup()
      if (error.code === 'ENOENT') reject(new ApiError(500, `找不到 rea-video 可执行文件：${reaBin()}。请执行 ${INSTALL_HINT}`))
      else reject(new ApiError(500, `启动 rea-video 失败：${error.message}`))
    })

    child.on('close', (code) => {
      cleanup()
      if (opts.signal?.aborted) return reject(new ApiError(499, '任务已取消'))
      const log = lines.slice(-20).join('\n')
      if (code === 0) return resolve({ log })
      return reject(new ApiError(502, `rea-video 退出码 ${code}${log ? `：${log}` : ''}`))
    })
  })
}

export interface StartDecomposeInput {
  /** 上游可访问的视频地址；给了地址就不需要先上传 */
  videoUrl?: string
  /** 本服务已存的相对路径，如 uploads/abc.mp4 */
  relPath?: string
  taskId?: string
  lang?: string
  vlm?: boolean
  /** 拆完直接生成带货脚本 */
  autoScript?: boolean
  category?: string
  style?: string
  durationSec?: number
  modelId?: string
  productId?: string
}

/**
 * 启动拆解任务：spawn rea-video → 解析 breakdown.json → 转存产物 → 可选生脚本。
 *
 * rea-video 不输出进度，进度条用阶段文案 + 缓慢爬升表示，避免看起来卡死。
 */
export function startDecompose(input: StartDecomposeInput): TaskRecord {
  const availability = detectReaVideoAvailability()
  if (!availability.available) {
    throw new ApiError(503, `${availability.message}。${availability.hint}`)
  }
  if (!input.videoUrl && !input.relPath) throw new ApiError(400, '需要提供视频地址或已上传的视频')

  const taskId = input.taskId || newId('task')
  const lang = input.lang || 'zh'
  // 未显式指定时按是否配好模型决定，避免开 --vlm 却没有 key 导致直接退出
  const vlm = input.vlm === undefined ? reaVlmConfigured() : input.vlm

  return enqueue({
    id: taskId,
    kind: 'decompose',
    data: {
      status: 'pending',
      progress: 0,
      sourceUrl: input.videoUrl || input.relPath || '',
      title: '',
      stage: '准备素材',
      errorMessage: '',
      vlm,
      ...(input.productId ? { productId: input.productId } : {}),
    },
    execute: async ({ progress, signal }) => {
      const workRoot = path.join(config.dataDir, 'work', 'rea-video', taskId)
      const outDir = path.join(workRoot, 'out')
      mkdirSync(outDir, { recursive: true })

      try {
        // 1) 素材落地：远端地址先下载，本地文件直接给绝对路径
        let inputPath: string
        if (input.videoUrl) {
          progress(6, { stage: '下载视频' })
          const buf = await downloadRemoteVideo(String(input.videoUrl), signal)
          inputPath = path.join(workRoot, 'input.mp4')
          await writeFile(inputPath, buf)
        } else {
          inputPath = requireStoredPath(String(input.relPath))
        }

        // 2) 拆解：时长不可预知，用定时器把进度缓慢推到 90，到顶后停在 90 等结果
        progress(10, { stage: vlm ? '拆解中（已开视觉模型，长视频需几分钟）' : '拆解中（未配视觉模型，画面描述会缺失）' })
        let shown = 10
        const ticker = setInterval(() => {
          if (shown >= 90) return
          shown = Math.min(90, shown + 2)
          progress(shown, {})
        }, 5000)

        let log = ''
        try {
          const result = await runReaVideo(inputPath, outDir, { lang, vlm, signal })
          log = result.log
        } finally {
          clearInterval(ticker)
        }

        // 3) 解析产物
        progress(92, { stage: '解析拆解结果' })
        const breakdownPath = await findBreakdown(outDir)
        if (!breakdownPath) {
          throw new ApiError(502, `rea-video 执行完成但没有产出 breakdown.json${log ? `；日志：${log}` : ''}`)
        }
        const root = path.dirname(breakdownPath)
        let ir: any = {}
        try { ir = JSON.parse(await readFile(breakdownPath, 'utf8')) } catch {
          throw new ApiError(502, 'breakdown.json 不是合法 JSON')
        }

        const { shots, duration, methods } = normalizeBreakdown(ir)

        // 4) 关键帧转存：工作目录会被清掉，只留前 12 张够前端展示
        const frames = await listFrames(root)
        const frameBudget = Math.min(shots.length || 0, 12)
        for (let i = 0; i < frameBudget; i += 1) {
          const rel = shots[i].keyframe || frames[i]
          if (!rel) continue
          const abs = path.resolve(root, rel)
          if (!abs.startsWith(root + path.sep)) continue
          try {
            shots[i].keyframeUrl = await persistLocalFile(abs, `decompose_${i + 1}.jpg`)
          } catch {
            // 单张帧读不到不影响整体，前端显示占位
          }
        }

        const breakdownUrl = await persistLocalFile(breakdownPath, 'breakdown.json')
        const reportUrl = existsSync(path.join(root, 'report.html'))
          ? await persistLocalFile(path.join(root, 'report.html'), 'report.html').catch(() => '')
          : ''
        const storyboardUrl = existsSync(path.join(root, 'storyboard.jpg'))
          ? await persistLocalFile(path.join(root, 'storyboard.jpg'), 'storyboard.jpg').catch(() => '')
          : ''

        const result: DecomposeResult = {
          shotCount: shots.length,
          duration,
          methods,
          shots,
          breakdownUrl,
          reportUrl,
          storyboardUrl,
          summaryText: breakdownToText(shots, duration),
        }

        progress(95, {
          ...result,
          stage: '拆解完成',
          title: `视频拆解 · ${shots.length} 镜 / ${duration.toFixed(1)}s`,
        })

        // 5) 可选：直接生成脚本
        if (input.autoScript) {
          progress(97, { stage: '生成带货脚本' })
          const script = await generateScript({
            type: 'video',
            analysisResult: breakdownToAnalysis(shots, duration),
            modelId: input.modelId,
            category: input.category,
            style: input.style,
            duration: input.durationSec,
          })
          progress(99, { script, stage: '脚本已生成' })
        }

        return { shots: shots.length, duration }
      } finally {
        // 工作目录含原视频和全部帧，留着会很快吃满磁盘
        await rm(workRoot, { recursive: true, force: true }).catch(() => {})
      }
    },
  })
}

/** 拆解结果汇总（任务详情页用）：任务没跑完时返回 null，不抛错 */
export function decomposeSummaryOf(task: TaskRecord): DecomposeResult | null {
  const data = task.data || {}
  if (!Array.isArray(data.shots) || !data.shots.length) return null
  return {
    shotCount: Number(data.shotCount) || data.shots.length,
    duration: Number(data.duration) || 0,
    methods: (data.methods && typeof data.methods === 'object') ? data.methods : {},
    shots: data.shots,
    breakdownUrl: String(data.breakdownUrl || ''),
    reportUrl: String(data.reportUrl || ''),
    storyboardUrl: String(data.storyboardUrl || ''),
    summaryText: String(data.summaryText || ''),
  }
}
