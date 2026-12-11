import { isDepthVariant, poseDepthOrigin } from './pose-depth';
import type { Kind, Lang, Reference, Variant } from './types';

export interface ImageConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  size: string;
  quality: 'auto' | 'low' | 'medium' | 'high';
  rememberKey: boolean;
}
interface ReferenceDetails {
  title: Reference['title'];
  keywords: Reference['keywords'];
  variant: Variant;
}
export interface GalleryImageReference extends ReferenceDetails { kind: Kind }
export interface UploadedImageReference extends ReferenceDetails {
  kind: 'character' | 'costume';
  file: File;
}
export type ImageReference = GalleryImageReference | UploadedImageReference;
export interface GenerationJob {
  model: string;
  references: ImageReference[];
  prompt: string;
  status: 'loading' | 'error' | 'success' | 'cancelled';
  result?: string;
  error?: string;
  size?: string;
  quality?: ImageConfig['quality'];
  restored?: boolean;
}

export const defaultImageConfig: ImageConfig = {
  baseUrl: '',
  apiKey: '',
  model: '',
  size: '1024x1536',
  quality: 'auto',
  rememberKey: true,
};
export const imageSizes = ['1024x1024', '1024x1536', '1536x1024', '2048x2048', 'auto'];

/** 模型与密钥都在平台「设置 → 模型配置」里，浏览器侧只需要一个出图尺寸。 */
export function normalizeImageConfig(config: ImageConfig): ImageConfig { return config; }
export function imageConfigReady(_config?: ImageConfig): boolean { return true; }

export function loadImageConfig(): ImageConfig { return { ...defaultImageConfig }; }

/**
 * 按实际传入顺序生成「图1 / 图2 / 图3…」动态指代。
 *
 * 融合两版提示词的长处：
 * - 保留本项目逐角色的精确边界（手势、陈列、人偶线条、禁止多面板）；
 * - 吸收新版按图号指代、肤色跨图统一、写真皮肤分支与画风注入。
 * 图号严格对应 buildComposeForm 里 file0/file1/file2 的上传顺序。
 */
export interface ReferencePromptOptions {
  style?: string;
  extra?: string;
  stylePrompt?: string;
  photoStyle?: boolean;
}

export function referencePrompt(
  references: ImageReference[],
  lang: Lang,
  options: ReferencePromptOptions = {},
): string {
  const hasCharacter = references.some((ref) => ref.kind === 'character');
  const photo = Boolean(options.photoStyle);
  const clauses = references.map((ref, index) => {
    const n = index + 1;
    if (ref.kind === 'character') {
      const skin = lang === 'zh'
        ? '所有裸露皮肤（含服装镂空处）必须与这张人物图的脸部肤色一致，不因其他参考改变肤色。'
        : 'All visible skin, including through cut-outs, must match the face skin tone in this reference and stay unchanged by other references.';
      const body = lang === 'zh'
        ? '保留其五官、脸型、发型发色、肤色、体型比例与画风；不复制这张图的动作、服饰或头像裁切，不额外生成头像或其他视角。'
        : "Preserve its facial features, face shape, hairstyle, hair color, skin tone, body proportions and visual style. Do not copy this reference's pose, clothing or portrait crop, or add separate portraits or other views.";
      return lang === 'zh'
        ? `图${n}（人物）：${body}${skin}`
        : `Image ${n} (character): ${body}${skin}`;
    }
    if (ref.kind === 'costume') {
      return lang === 'zh'
        ? `图${n}（服装）：只让人物穿上这张图展示的整套服饰、鞋履与配饰，每件单品的款式、颜色和材质都以图${n}为准，名称仅作辅助说明；不复制陈列布局、空白间距、服装模特的脸与站姿或隐形人台外观。`
        : `Image ${n} (costume): dress the person only in the complete outfit, shoes and accessories shown here. Match every item's design, colors and materials to image ${n}; names are hints only. Do not copy the product arrangement, empty spacing, the model's face or stance, or a ghost mannequin.`;
    }
    const wear = hasCharacter
      ? lang === 'zh' ? '，穿着人物图本身或指定服装图的服装' : ', wearing the outfit from the designated costume or character image'
      : '';
    const body = photo
      ? lang === 'zh' ? '最终人物是真人，皮肤真实自然' : 'the final person is a real human with natural skin'
      : lang === 'zh' ? '人物肤色与质感按画风呈现' : 'skin tone and texture follow the chosen style';
    const pose = lang === 'zh'
      ? `图${n}（姿势）：只采用这张图当前展示的动作与单一观察角度，保持头部朝向、肩胯方向、肘腕位置、手势、腿部弯曲及遮挡关系，不擅自把双手移到身后，不迁移人偶线条和关节；图${n}只是动作示意，最终人物${body}${wear}。取景范围跟随此图。`
      : `Image ${n} (pose): use only the action and single viewpoint shown here. Preserve head direction, shoulder and hip orientation, elbows, wrists, gestures, bent legs and occlusion. Do not move hands behind the back or copy mannequin lines and joints. Image ${n} is only a motion guide; the final person has ${body}${wear}. Match this framing.`;
    return isDepthVariant(ref.variant)
      ? `${pose} ${lang === 'zh'
        ? '这张是深度图，越亮越靠近镜头：只参考动作、透视与遮挡，不复制灰度、深色背景或人偶外观。'
        : 'This is a depth map, brighter means closer: use only pose, perspective and occlusion; do not copy grayscale, dark background or mannequin looks.'}`
      : pose;
  });
  const output = lang === 'zh'
    ? '最终输出只有一张连续画面、一个人物、一个选定视角。禁止多面板、分栏、分镜、角色设定页、局部特写插图、其他角度附图或重复人物。所有参考信息融合到这一个人物中，画面中没有任何文字、标志或水印。'
    : 'Final output: one continuous scene, one person, one selected viewpoint only. No panels, columns, storyboards, character sheets, inset close-ups, extra-angle images or repeated people. Combine everything into that one person, with no text, logos or watermarks.';
  const subject = lang === 'zh'
    ? `请根据提供的 ${references.length} 张参考图，生成一张完整的${hasCharacter ? '人物图' : '角色插画'}：`
    : `Create one complete ${hasCharacter ? 'character image' : 'character illustration'} from the ${references.length} reference images provided:`;
  const lines = [subject, ...clauses];
  if (options.stylePrompt?.trim()) {
    lines.push(lang === 'zh'
      ? `画风：${options.stylePrompt.trim()}人物比例协调，手部与五官自然，光影统一。`
      : `Style: ${options.stylePrompt.trim()} Keep anatomy coherent, hands and facial features natural, lighting consistent.`);
  }
  if (options.extra?.trim()) {
    lines.push(lang === 'zh' ? `补充要求：${options.extra.trim()}` : `Additional instructions: ${options.extra.trim()}`);
  }
  lines.push(output);
  return lines.join('\n');
}

export class ImageGenerationError extends Error {
  constructor(public code: string, message = '') { super(message); }
}

/**
 * 按文件头识别图片 MIME。/files 静态响应偶尔不带 Content-Type，
 * 但 validateReferenceFile 要求 File.type 与文件头一致，直接用 blob.type 会把
 * JPG 误标成 image/png，导致「已设为参考」其实没设上。
 */
export async function detectImageMime(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.slice(0, 12).arrayBuffer());
  const signature = String.fromCharCode(...bytes);
  if (signature.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (signature.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (signature.startsWith('RIFF') && signature.slice(8, 12) === 'WEBP') return 'image/webp';
  return '';
}

export async function validateReferenceFile(
  file: File,
  kind: 'character' | 'costume',
): Promise<void> {
  if (file.size > 25 * 1024 * 1024) throw new ImageGenerationError(`${kind}TooLarge`);
  const bytes = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  const signature = String.fromCharCode(...bytes);
  const mime = signature.startsWith('\x89PNG\r\n\x1a\n') ? 'image/png'
    : signature.startsWith('\xff\xd8\xff') ? 'image/jpeg'
      : signature.startsWith('RIFF') && signature.slice(8, 12) === 'WEBP' ? 'image/webp' : '';
  if (!mime || mime !== file.type) throw new ImageGenerationError(`${kind}Invalid`);
}

/**
 * 组装 /api/reference/* 的表单：参考图逐张取字节，按序号对应 kinds。
 * 同步接口与后台任务接口共用同一份口径，避免两边字段漂移。
 */
async function buildComposeForm(
  config: ImageConfig,
  references: ImageReference[],
  prompt: string,
  signal: AbortSignal,
): Promise<FormData> {
  {
    const form = new FormData();
    const kinds: string[] = [];
    for (const [index, reference] of references.entries()) {
      signal.throwIfAborted();
      let blob: Blob;
      if ('file' in reference) {
        await validateReferenceFile(reference.file, reference.kind);
        blob = reference.file;
      } else {
        const response = await fetch(reference.variant.original, {
          signal,
          credentials: 'include',
          referrerPolicy: 'no-referrer',
        }).catch(() => { throw new ImageGenerationError('referenceFailed'); });
        if (!response.ok) throw new ImageGenerationError('referenceFailed', `HTTP ${response.status}`);
        blob = await response.blob();
      }
      if (!blob.size || blob.size > 25 * 1024 * 1024) throw new ImageGenerationError('referenceFailed');
      const ext = blob.type === 'image/png' ? 'png' : blob.type === 'image/webp' ? 'webp' : 'jpg';
      form.set(`file${index}`, blob, `reference-${index}.${ext}`);
      kinds.push(reference.kind);
    }
    form.set('kinds', JSON.stringify(kinds));
    form.set('extraPrompt', prompt.trim());
    form.set('size', config.size && config.size !== 'auto' ? config.size : '1024x1536');
    // 画质只在用户明确选择时下发；auto 交给模型默认，避免不支持的厂商报 400
    if (config.quality && config.quality !== 'auto') form.set('quality', config.quality);
    const modelId = localStorage.getItem('opc-model-id') || '';
    if (modelId) form.set('modelId', modelId);
    return form;
  }
}


export interface ReferenceJobState {
  id: string;
  status: 'running' | 'success' | 'error' | 'cancelled';
  url?: string;
  materialId?: string;
  error?: string;
}

/**
 * 提交后台生成任务：接口只等「受理」，出图在服务端继续。
 * 这样用户点完生成可以切到别的页面，iframe 卸载也不会打断出图。
 */
export async function startReferenceJob(
  config: ImageConfig,
  references: ImageReference[],
  prompt: string,
  signal: AbortSignal,
): Promise<string> {
  if (!references.length || !prompt.trim()) throw new ImageGenerationError('missingReference');
  try {
    const form = await buildComposeForm(config, references, prompt, signal);
    const response = await fetch('/api/reference/jobs', {
      method: 'POST',
      signal,
      credentials: 'include',
      body: form,
    });
    const payload: any = await response.json().catch(() => null);
    if (response.status === 401) {
      window.location.assign('/login?redirect=/pose-costume/');
      throw new ImageGenerationError('providerFailed', '登录已失效');
    }
    if (!response.ok || payload?.code !== 200) {
      throw new ImageGenerationError('providerFailed', String(payload?.message || `HTTP ${response.status}`).slice(0, 350));
    }
    const jobId = String(payload?.data?.id || '');
    if (!jobId) throw new ImageGenerationError('providerFailed', '生成任务创建失败');
    return jobId;
  } catch (error) {
    if (signal.aborted) throw new ImageGenerationError('cancelled');
    if (error instanceof ImageGenerationError) throw error;
    throw new ImageGenerationError('networkFailed', error instanceof Error ? error.message : '');
  }
}

async function readReferenceJob(jobId: string, signal?: AbortSignal): Promise<ReferenceJobState> {
  const response = await fetch(`/api/reference/jobs/${encodeURIComponent(jobId)}`, {
    credentials: 'include',
    signal,
  });
  const payload: any = await response.json().catch(() => null);
  if (response.status === 404) throw new ImageGenerationError('providerFailed', '生成任务已过期，请重新生成');
  if (!response.ok || payload?.code !== 200) {
    throw new ImageGenerationError('providerFailed', String(payload?.message || `HTTP ${response.status}`).slice(0, 200));
  }
  return payload.data as ReferenceJobState;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 轮询到出结果。任务在服务端跑，这里即使被打断也不影响生成；
 * 网络抖动（偶发 502/断网）最多容忍 5 次连续失败，避免一次抖动就把整个任务判死。
 */
export async function waitReferenceJob(
  jobId: string,
  signal: AbortSignal,
  onTick?: (elapsedMs: number) => void,
): Promise<{ url: string; materialId: string }> {
  const started = Date.now();
  const deadline = started + 12 * 60_000;
  let softFailures = 0;
  while (Date.now() < deadline) {
    try {
      const state = await readReferenceJob(jobId, signal);
      softFailures = 0;
      if (state.status === 'success' && state.url) {
        return {
          url: new URL(String(state.url), window.location.origin).href,
          materialId: String(state.materialId || ''),
        };
      }
      if (state.status === 'error') {
        throw new ImageGenerationError('providerFailed', String(state.error || '').slice(0, 350));
      }
      if (state.status === 'cancelled') throw new ImageGenerationError('cancelled');
      onTick?.(Date.now() - started);
    } catch (error) {
      if (signal.aborted) throw new ImageGenerationError('cancelled');
      if (error instanceof ImageGenerationError && error.code !== 'networkFailed') throw error;
      softFailures += 1;
      if (softFailures >= 5) {
        throw new ImageGenerationError('networkFailed', error instanceof Error ? error.message : '');
      }
    }
    await sleep(1500);
    if (signal.aborted) throw new ImageGenerationError('cancelled');
  }
  throw new ImageGenerationError('timedOut');
}


/**
 * 参考图快照（可序列化）。
 *
 * 切到主应用其他页面时 iframe 会被卸载，回来只能靠 localStorage 里的任务 id 接续；
 * File 对象存不进去，但图库素材本身就是一串 URL —— 把它们一起存下来，
 * 接续回来的结果才能继续用「双列 / 叠加」和参考图对比，而不是只剩一张孤零零的结果。
 */
export interface PendingReferenceSnapshot {
  kind: Kind;
  title: Reference['title'];
  keywords: Reference['keywords'];
  variant: Variant;
}

/** 正在后台跑的生成任务：写 localStorage，切页面回来还能接着等 */
export interface PendingReferenceJob {
  id: string;
  model: string;
  prompt: string;
  size?: string;
  quality?: string;
  startedAt: number;
  /** 图库类参考（非上传）的快照；上传图带 File，序列化不了，见 PendingReferenceSnapshot 注释 */
  references?: PendingReferenceSnapshot[];
}

const PENDING_JOB_KEY = 'opc-pending-job';

/** 只认图库参考的形状，上传图（带 File）不进快照 */
export function snapshotReferences(references: ImageReference[]): PendingReferenceSnapshot[] {
  return references
    .filter((reference) => !('file' in reference))
    .map((reference) => ({
      kind: reference.kind,
      title: reference.title,
      keywords: reference.keywords,
      variant: reference.variant,
    }));
}

function parseSnapshots(value: unknown): PendingReferenceSnapshot[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((row: any) => row && typeof row.kind === 'string' && row.variant?.original)
    .map((row: any) => ({
      kind: row.kind as Kind,
      title: row.title || { zh: '', en: '' },
      keywords: row.keywords || { zh: '', en: '' },
      variant: {
        id: String(row.variant.id || ''),
        angle: String(row.variant.angle || 'front'),
        label: row.variant.label || { zh: '', en: '' },
        thumbnail: String(row.variant.thumbnail || row.variant.image || ''),
        image: String(row.variant.image || ''),
        original: String(row.variant.original || ''),
        ...(row.variant.depth ? { depth: row.variant.depth } : {}),
        ...(row.variant.depthMap ? { depthMap: Boolean(row.variant.depthMap) } : {}),
      },
    }));
}

export function readPendingReferenceJob(): PendingReferenceJob | null {
  try {
    const raw = JSON.parse(localStorage.getItem(PENDING_JOB_KEY) || 'null');
    if (!raw || typeof raw.id !== 'string' || !raw.id) return null;
    // 超过 20 分钟：服务端内存任务早已清掉，别让页面一直转圈
    if (Date.now() - Number(raw.startedAt || 0) > 20 * 60_000) {
      localStorage.removeItem(PENDING_JOB_KEY);
      return null;
    }
    return {
      id: raw.id,
      model: String(raw.model || ''),
      prompt: String(raw.prompt || ''),
      size: raw.size ? String(raw.size) : undefined,
      quality: raw.quality ? String(raw.quality) : undefined,
      startedAt: Number(raw.startedAt || 0),
      references: parseSnapshots(raw.references),
    };
  } catch {
    return null;
  }
}

export function writePendingReferenceJob(job: PendingReferenceJob | null): void {
  try {
    if (job) localStorage.setItem(PENDING_JOB_KEY, JSON.stringify(job));
    else localStorage.removeItem(PENDING_JOB_KEY);
  } catch {
    /* 隐私模式下写不了也不影响当前页面继续等 */
  }
}

// 保留原导出名，供深度图提示词判断使用（catalog 里的深度地址已本地化）。
export { poseDepthOrigin };
