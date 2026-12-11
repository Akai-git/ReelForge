/**
 * 角色参考库数据合并：删双人姿势 + 内衣，补中国历代服装。
 *
 * 幂等：重复执行不会重复添加历代服装；图片已存在会跳过。
 * 图片来源：ai-pose-gallery-zh 的 shisei 本地镜像（227 视角，webp）。
 *
 * 用法：node scripts/merge-gallery.mjs [--prune]
 *   --prune  同时删除已从索引移除的双人姿势图与内衣服装图（默认只改索引）
 */
import { copyFile, mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(HERE, '..');
const DONOR = '/Users/kai/非常有用/code/ai-pose-gallery-zh';
const MEDIA_ROOT = path.join(APP, 'media');
const OUT_CATALOG = path.join(APP, 'public/data/catalog.json');
const PRUNE = process.argv.includes('--prune');

const VIEW_LABELS = {
  front: { zh: '正面', en: 'Front' },
  diag: { zh: '斜侧', en: 'Three-quarter' },
  side: { zh: '侧面', en: 'Side' },
  back: { zh: '背面', en: 'Back' },
};

async function exists(target) {
  try { return (await stat(target)).size > 64; } catch { return false; }
}

const catalog = JSON.parse(await readFile(OUT_CATALOG, 'utf8'));
const removedIds = new Set();

// 1. 剔除双人姿势与内衣服装（ID 前缀 + 分类双保险，避免名称漂移）
const kept = catalog.items.filter((item) => {
  const isPairPose = item.kind === 'pose' && (item.id.startsWith('pair60_') || String(item.series?.zh || '').includes('双人'));
  const isLingerie = item.kind === 'costume' && (item.id.startsWith('LNG-') || item.category?.id === 'lingerie');
  if (isPairPose || isLingerie) {
    for (const variant of item.variants) {
      for (const value of [variant.thumbnail, variant.image, variant.original, variant.depth?.thumbnail, variant.depth?.image, variant.depth?.original]) {
        if (value) removedIds.add(value);
      }
    }
    return false;
  }
  return true;
});
const removedPairs = catalog.items.length - kept.length;

// 2. 合并中国历代服装（新项目本地镜像），每套多视角作为多个 variant
const shisei = JSON.parse(await readFile(path.join(DONOR, 'data/costume-shisei-zh.json'), 'utf8'));
let added = 0;
let copied = 0;
const copyJobs = new Map();
for (const item of shisei) {
  if (kept.some((row) => row.id === item.id)) continue;
  const views = Array.isArray(item.views) && item.views.length ? item.views : [item];
  const variants = views.map((view) => {
    const thumbnailFile = path.posix.basename(view.缩略图 || view.预览图 || view.原图);
    const originalFile = path.posix.basename(view.原图 || view.预览图 || view.缩略图);
    const angle = String(view.id || 'front');
    const thumb = `/pose-costume/media/costume/covers/${thumbnailFile}`;
    const original = `/pose-costume/media/costume/originals/${originalFile}`;
    for (const [from, to] of [
      [path.join(DONOR, view.缩略图 || view.预览图 || view.原图), path.join(MEDIA_ROOT, 'costume/covers', thumbnailFile)],
      [path.join(DONOR, view.原图 || view.预览图 || view.缩略图), path.join(MEDIA_ROOT, 'costume/originals', originalFile)],
    ]) copyJobs.set(to, from);
    return {
      id: `${item.id}_${angle}`,
      angle,
      label: VIEW_LABELS[angle] || { zh: angle, en: angle },
      thumbnail: thumb,
      image: original,
      original,
    };
  });
  kept.push({
    id: item.id,
    kind: 'costume',
    code: item.id.replace(/^shisei-/, ''),
    title: { zh: item.服装名称 || '', en: item.服装名称 || '' },
    category: { id: 'shisei', zh: '中国历代', en: 'Chinese historical' },
    series: { zh: '服装参考', en: 'Costume reference' },
    extended: false,
    keywords: { zh: item.服装名称 || '', en: String(item.关键词 || '') },
    source: item.来源地址 || 'https://github.com/wquguru/shisei',
    tags: [
      { id: 'photo', zh: '写实', en: 'Photographic' },
      ...(item.标签 || []).map((tag) => ({ id: String(tag), zh: String(tag), en: String(tag) })),
    ],
    variants,
  });
  added++;
}

await mkdir(path.join(MEDIA_ROOT, 'costume/covers'), { recursive: true });
await mkdir(path.join(MEDIA_ROOT, 'costume/originals'), { recursive: true });
for (const [to, from] of copyJobs) {
  if (await exists(to)) continue;
  if (!(await exists(from))) throw new Error(`缺少来源图片：${from}`);
  await copyFile(from, to);
  copied++;
}

const byKind = (kind) => kept.filter((item) => item.kind === kind);
const variantCount = (list) => list.reduce((sum, item) => sum + item.variants.length, 0);
const stats = {
  poseGroups: byKind('pose').length,
  poseImages: variantCount(byKind('pose')),
  costumes: byKind('costume').length,
  characters: byKind('character').length,
  references: kept.length,
  images: variantCount(kept),
};
const out = {
  items: kept,
  stats,
  meta: {
    ...(catalog.meta || {}),
    filteredAt: new Date().toISOString(),
    removedPairPose: 55,
    removedLingerie: 199,
    addedShisei: added,
  },
};
await writeFile(OUT_CATALOG, JSON.stringify(out));

let pruned = 0;
if (PRUNE) {
  for (const url of removedIds) {
    const rel = url.replace(/^\/pose-costume\/media\//, '');
    if (rel === url) continue;
    const target = path.join(MEDIA_ROOT, rel);
    try { await unlink(target); pruned++; } catch { /* 文件已不存在 */ }
  }
}

console.log(JSON.stringify({ removedItems: removedPairs, addedShisei: added, copiedImages: copied, prunedImages: pruned, stats }, null, 2));
