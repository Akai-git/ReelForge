
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, writeFile } from 'node:fs/promises'
import { extname, dirname, join } from 'node:path'
import { ApiError } from '../../response.js'

const execFileP = promisify(execFile)

const VIDEO_EXT = new Set(['.mp4', '.mov', '.m4v', '.webm', '.mkv', '.avi', '.flv'])

export interface SubtitleCue {
  text: string
  start: number
  end: number
}

/** 跑一次 ffmpeg；失败时把 stderr 最后几行带出来，ENOENT 单独给安装提示 */
export async function runFfmpeg(
  args: string[],
  opts: { timeout?: number; signal?: AbortSignal } = {},
): Promise<void> {
  try {
    await execFileP('ffmpeg', ['-hide_banner', '-loglevel', 'error', ...args], {
      timeout: opts.timeout ?? 600000,
      signal: opts.signal,
      maxBuffer: 16 * 1024 * 1024,
    })
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: string }
    if (opts.signal?.aborted) throw new ApiError(499, '任务已取消')
    if (err.code === 'ENOENT') {
      throw new ApiError(500, '服务端未安装 ffmpeg，无法合成视频：请在部署机器安装 ffmpeg 并确保在 PATH 中')
    }
    const stderr = String(err.stderr || '').trim().split('\n').filter(Boolean).slice(-3).join(' | ')
    throw new ApiError(500, `视频合成失败：${stderr || err.message}`)
  }
}

/** ffmpeg filter 参数里的路径转义（`:`、`'`、`,`、`\` 都是分隔符） */
function filterPath(p: string): string {
  return p.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'").replace(/,/g, '\\,')
}

/** SRT 时间戳：必须有小时位，否则 ffmpeg/libass 直接判为非法字幕 */
export function formatSrtTime(seconds: number): string {
  const total = Math.max(0, seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = Math.floor(total % 60)
  // 四舍五入可能到 1000（如 1.9996s），SRT 毫秒必须是 000-999，否则 libass 判非法字幕
  const ms = Math.min(999, Math.round((total % 1) * 1000))
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`
}

export function buildSrt(cues: SubtitleCue[]): string {
  return cues
    .filter((c) => c.text.trim() && c.end > c.start)
    .map((c, i) => `${i + 1}\n${formatSrtTime(c.start)} --> ${formatSrtTime(c.end)}\n${c.text.trim()}\n`)
    .join('\n')
}

export interface ComposeOptions {
  /** 画面：图片或视频，按顺序拼接 */
  visuals: { path: string; duration?: number }[]
  /** 配音：按顺序播放的音频文件 */
  audio?: string[]
  ratio: string
  duration: number
  /** 目标像素宽高：按分辨率档位算好后传进来，缺省按画幅的 1080 基准 */
  width?: number
  height?: number
  subtitles?: SubtitleCue[]
  output: string
  fps?: number
  signal?: AbortSignal
}

/**
 * 图片/视频 + 配音 + 字幕 → 成片。
 * 一次 ffmpeg 调用完成：逐段缩放裁切 → concat → 可选字幕烧录 → 音频 concat + apad。
 * 字幕烧录依赖 libass，失败时自动降级为无字幕版本（避免整条任务因字幕挂掉）。
 */
export async function composeSlideshow(opts: ComposeOptions): Promise<void> {
  const visuals = opts.visuals.filter((v) => v?.path)
  if (!visuals.length) throw new ApiError(400, '没有可用的画面素材，无法合成视频')

  const portrait = String(opts.ratio || '9:16').startsWith('9:16')
  // 分辨率档位优先：用户选了 720p 就不该出 1080p 的成片
  const even = (n: number) => Math.max(2, Math.round(n / 2) * 2)
  const W = even(Number(opts.width) || (portrait ? 1080 : 1920))
  const H = even(Number(opts.height) || (portrait ? 1920 : 1080))
  const fps = opts.fps || 24
  const total = Math.max(1, Number(opts.duration) || visuals.length * 5)

  await mkdir(dirname(opts.output), { recursive: true })
  const dir = dirname(opts.output)

  const inputArgs: string[] = []
  const videoParts: string[] = []

  visuals.forEach((v, i) => {
    const d = Math.min(Math.max(Number(v.duration) || total / visuals.length, 0.6), total)
    if (VIDEO_EXT.has(extname(v.path).toLowerCase())) {
      inputArgs.push('-t', String(d), '-i', v.path)
    } else {
      inputArgs.push('-loop', '1', '-framerate', String(fps), '-t', String(d), '-i', v.path)
    }
    videoParts.push(
      `[${i}:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1,` +
      `fps=${fps},trim=duration=${d},setpts=PTS-STARTPTS,` +
      `tpad=stop_mode=clone:stop_duration=${d},format=yuv420p[v${i}]`,
    )
  })
  videoParts.push(`${visuals.map((_, i) => `[v${i}]`).join('')}concat=n=${visuals.length}:v=1:a=0[vcat]`)

  let subtitleFilter = ''
  if (opts.subtitles?.length) {
    const srtPath = join(dir, 'subtitles.srt')
    await writeFile(srtPath, buildSrt(opts.subtitles), 'utf8')
    subtitleFilter = `[vcat]subtitles=${filterPath(srtPath)}[vsub]`
  }

  const audio = (opts.audio || []).filter(Boolean)
  const audioParts: string[] = []
  let hasAudio = false
  if (audio.length) {
    const base = visuals.length
    audio.forEach((p, i) => {
      inputArgs.push('-i', p)
      audioParts.push(`[${base + i}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`)
    })
    audioParts.push(`${audio.map((_, i) => `[a${i}]`).join('')}concat=n=${audio.length}:v=0:a=1[acat]`)
    audioParts.push(`[acat]apad,atrim=duration=${total},asetpts=N/SR/TB[aout]`)
    hasAudio = true
  }

  const buildArgs = (burn: boolean): string[] => {
    const graph = [videoParts.join(';'), burn ? subtitleFilter : '', audioParts.join(';')]
      .filter(Boolean)
      .join(';')
    const out = [...inputArgs, '-filter_complex', graph, '-map', burn ? '[vsub]' : '[vcat]']
    if (hasAudio) out.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '128k')
    else out.push('-an')
    out.push(
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
      '-t', String(total), '-movflags', '+faststart', '-y', opts.output,
    )
    return out
  }

  try {
    await runFfmpeg(buildArgs(!!subtitleFilter), { signal: opts.signal })
  } catch (error) {
    // 字幕滤镜依赖 libass，缺了不该让整条任务失败：去掉字幕重试一次
    if (!subtitleFilter || !(error instanceof ApiError)) throw error
    await runFfmpeg(buildArgs(false), { signal: opts.signal })
  }
}

/**
 * 给「视频模型出的成片」换成 TTS 配音 + 烧录对齐字幕（创作/复刻全模型链路用）。
 *
 * 视频模型只负责画面：它自带的语音一律 `-an` 丢掉（模型出的音不可控、字幕又画在画面里），
 * 配音改用 TTS 模型逐句合成的真实音频，字幕时间轴按这些音频的真实时长对齐。
 * 这样三页的配音与字幕口径一致：文字来自脚本、语音来自 TTS 模型、时间来自真实音频。
 */
export async function composeVoiceover(opts: {
  /** 视频模型出的成片（只取画面，自带音轨一律丢弃） */
  videoPath: string
  /** 逐句 TTS 配音文件，按播放顺序 */
  audio: string[]
  /** 成片总时长（秒）：一般取配音真实时长之和；配音/画面都精确裁到这个长度 */
  totalDuration: number
  subtitles?: SubtitleCue[]
  output: string
  width?: number
  height?: number
  signal?: AbortSignal
}): Promise<void> {
  const audio = (opts.audio || []).filter(Boolean)
  await mkdir(dirname(opts.output), { recursive: true })
  const dir = dirname(opts.output)
  const total = Math.max(1, Number(opts.totalDuration) || 1)

  const inputArgs = ['-i', opts.videoPath]
  const graph: string[] = []
  // 画面：裁到 total，短了就冻结末帧补齐；视频模型出片一定比这长时 trim 生效。
  // 两个分支都会把画面落到 [vf]，所以不需要一个「未处理时的 label」变量。
  if (opts.width && opts.height) {
    graph.push(`[0:v]scale=${even(opts.width)}:${even(opts.height)}:force_original_aspect_ratio=increase,crop=${even(opts.width)}:${even(opts.height)},setsar=1,trim=duration=${total},tpad=stop_mode=clone:stop_duration=${total},setpts=PTS-STARTPTS[vf]`)
  } else {
    graph.push(`[0:v]trim=duration=${total},tpad=stop_mode=clone:stop_duration=${total},setpts=PTS-STARTPTS[vf]`)
  }

  // 字幕：烧在画面上。单独记下 filter 串，降级时只拼画面 filter、不拼字幕
  let subtitleFilter = ''
  if (opts.subtitles?.length) {
    const srtPath = join(dir, 'voiceover-subtitles.srt')
    await writeFile(srtPath, buildSrt(opts.subtitles), 'utf8')
    subtitleFilter = `[vf]subtitles=${filterPath(srtPath)}[vsub]`
  }

  // 音频：逐句 concat → 补齐/裁到 total
  let hasAudio = false
  const audioGraph: string[] = []
  if (audio.length) {
    const base = 1
    audio.forEach((p, i) => {
      inputArgs.push('-i', p)
      audioGraph.push(`[${base + i}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`)
    })
    audioGraph.push(`${audio.map((_, i) => `[a${i}]`).join('')}concat=n=${audio.length}:v=0:a=1[acat]`)
    audioGraph.push(`[acat]apad,atrim=duration=${total},asetpts=N/SR/TB[aout]`)
    hasAudio = true
  }

  const buildArgs = (burn: boolean): string[] => {
    // graph[0] 是画面 filter（产出 [vf]），字幕接在它后面产出 [vsub]
    const videoGraph = burn && subtitleFilter ? [...graph, subtitleFilter] : graph
    const outLabel = burn && subtitleFilter ? 'vsub' : 'vf'
    const args = [...inputArgs, '-filter_complex', [...videoGraph, ...audioGraph].join(';')]
    // 原片音轨没有被 map（只 map filter 后的 [vf]/[vsub]），天然丢弃；
    // 这里不能再加 -an，否则会把下面 [aout] 的 TTS 配音一起禁掉
    args.push('-map', `[${outLabel}]`)
    if (hasAudio) args.push('-map', '[aout]', '-c:a', 'aac', '-b:a', '128k')
    else args.push('-an')
    args.push(
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
      '-t', String(total), '-movflags', '+faststart', '-y', opts.output,
    )
    return args
  }

  try {
    await runFfmpeg(buildArgs(true), { signal: opts.signal })
  } catch (error) {
    if (!subtitleFilter || !(error instanceof ApiError)) throw error
    await runFfmpeg(buildArgs(false), { signal: opts.signal })
  }
}

/** even: 分辨率取偶数，编码要求 */
function even(n: number): number {
  return Math.max(2, Math.round(Number(n) || 0) / 2 * 2)
}
