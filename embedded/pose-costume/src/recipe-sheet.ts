import type { ImageReference } from './generation';
import type { Lang } from './types';

const ANGLE_LABELS: Record<string, Record<Lang, string>> = {
  front: { zh: '正面', en: 'Front' },
  diag: { zh: '斜侧', en: 'Three-quarter' },
  side: { zh: '侧面', en: 'Side' },
  back: { zh: '背面', en: 'Back' },
  high: { zh: '俯视', en: 'High angle' },
  low: { zh: '仰视', en: 'Low angle' },
};

const ROLE_LABELS: Record<string, Record<Lang, string>> = {
  pose: { zh: '姿势', en: 'Pose' },
  costume: { zh: '服装', en: 'Costume' },
  character: { zh: '人物', en: 'Character' },
};

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`图片加载失败：${src.slice(0, 120)}`));
    img.src = src;
  });
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => resolve(String(reader.result));
    reader.readAsDataURL(file);
  });
}

/** 按 references 顺序拼图，图号与提示词里的「图N」一一对应 */
export async function buildRecipeSheet(references: ImageReference[], lang: Lang): Promise<string> {
  if (!references.length) throw new Error(lang === 'zh' ? '请先选择参考图' : 'Select at least one reference');
  const panels = await Promise.all(
    references.map(async (ref, index) => {
      const source = 'file' in ref
        ? await fileToDataUrl(ref.file)
        : ref.variant.depthMap && ref.variant.depth
          ? ref.variant.depth.original
          : ref.variant.original;
      const img = await loadImage(source);
      return { img, index, ref };
    }),
  );

  const cols = Math.min(panels.length, 3);
  const rows = Math.ceil(panels.length / cols);
  const cellW = 560;
  const cellH = 720;
  const headerH = 96;
  const footerH = 56;
  const gap = 24;
  const pad = 32;
  const width = pad * 2 + cols * cellW + (cols - 1) * gap;
  const height = headerH + rows * cellH + (rows - 1) * gap + footerH;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error(lang === 'zh' ? '浏览器不支持画布' : 'Canvas is not available');

  ctx.fillStyle = '#f4f6f9';
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = '#172033';
  ctx.font = '500 34px system-ui, sans-serif';
  ctx.fillText(lang === 'zh' ? '角色参考搭配' : 'Character reference sheet', pad, 62);

  panels.forEach(({ img, index, ref }, slot) => {
    const col = slot % cols;
    const row = Math.floor(slot / cols);
    const x = pad + col * (cellW + gap);
    const y = headerH + row * (cellH + gap);

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(x, y, cellW, cellH);
    const innerPad = 18;
    const labelH = 96;
    const maxW = cellW - innerPad * 2;
    const maxH = cellH - labelH - innerPad;
    const scale = Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight);
    const drawW = img.naturalWidth * scale;
    const drawH = img.naturalHeight * scale;
    ctx.drawImage(img, x + (cellW - drawW) / 2, y + innerPad + (maxH - drawH) / 2, drawW, drawH);

    ctx.fillStyle = '#172033';
    ctx.font = '500 24px system-ui, sans-serif';
    const role = ROLE_LABELS[ref.kind]?.[lang] || ref.kind;
    const angle = ANGLE_LABELS[ref.variant.angle]?.[lang] || ref.variant.label?.[lang] || ref.variant.angle;
    ctx.fillText(`图${index + 1} · ${role} · ${angle}`, x + innerPad, y + cellH - 54);
    ctx.fillStyle = '#5b667a';
    ctx.font = '400 19px system-ui, sans-serif';
    const title = String(ref.title?.[lang] || '').slice(0, 32);
    ctx.fillText(title, x + innerPad, y + cellH - 22);
  });

  ctx.fillStyle = '#5b667a';
  ctx.font = '400 20px system-ui, sans-serif';
  ctx.fillText(
    lang === 'zh' ? '图片顺序与提示词中的「图1 / 图2 / 图3」对应' : 'Image order matches Image 1 / 2 / 3 in the prompt',
    pad,
    height - 20,
  );

  return canvas.toDataURL('image/png');
}

/** 触发浏览器下载；不依赖 navigator.clipboard 或服务端接口 */
export function downloadSheet(dataUrl: string, filename = 'character-reference-sheet.png'): void {
  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
}
