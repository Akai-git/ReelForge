/**
 * 把 open-pose-costume 的非自建素材落地为本地文件，并改写入口 catalog。
 *
 * - 只处理 source !== 'custom' / collection !== 'custom' 的非自建条目；自建 189 条一律剔除。
 * - 动漫服饰整类剔除（不下载、不进索引），避免离线后出现大片点不开的图。
 * - 已归档在源项目 pose/、costume/ 的文件用硬链接复用，不重复占用磁盘。
 * - 其余（写实服饰、人物、姿势深度图）从原站单张下载到 media/，构建后由本站静态提供。
 * - 输出的 catalog 里所有图片地址都是 /pose-costume/media/... 本站路径，页面不再依赖外网。
 */
import { createHash } from 'node:crypto';
import { link, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(HERE, '..');
const SOURCE_PROJECT = '/Users/kai/非常有用/code/open-pose-costume';
const SOURCE_CATALOG = path.join(SOURCE_PROJECT, 'public/data/catalog.json');
const MEDIA_ROOT = path.join(APP, 'media');
const OUT_CATALOG = path.join(APP, 'public/data/catalog.json');
const CONCURRENCY = Number(process.env.OPC_CONCURRENCY || 12);
const PUBLIC_PREFIX = '/pose-costume/media';

const ORIGINS = {
  pose: 'https://ai-pose-gallery.pages.dev',
  poseDepth: 'https://ai-pose-depth-gallery.pages.dev',
  costume: 'https://ai-costume-gallery.pages.dev',
  anime: 'https://ai-costume-anime-gallery.pages.dev',
  portrait: 'https://ai-portrait-gallery.pages.dev',
};

function mapping(raw) {
  let url;
  try { url = new URL(raw); } catch { throw Error(`非法图片地址：${raw}`); }
  const file = path.posix.basename(url.pathname);
  if (!/^[A-Za-z0-9_.-]+$/.test(file)) throw Error(`非法文件名：${file}`);
  const p = url.pathname;
  if (url.origin === ORIGINS.pose) {
    if (p.startsWith('/thumbs/')) return { group: 'pose', role: 'covers', file };
    if (p.startsWith('/img/')) return { group: 'pose', role: 'originals', file };
  }
  if (url.origin === ORIGINS.poseDepth) {
    if (p.startsWith('/thumbs/')) return { group: 'pose-depth', role: 'covers', file };
    if (p.startsWith('/img/')) return { group: 'pose-depth', role: 'originals', file };
  }
  if (url.origin === ORIGINS.costume) {
    if (p.startsWith('/thumbs/')) return { group: 'costume', role: 'covers', file };
    if (p.startsWith('/img/') || p.startsWith('/png/')) return { group: 'costume', role: 'originals', file };
  }
  if (url.origin === ORIGINS.anime) {
    if (p.startsWith('/thumbs/')) return { group: 'anime', role: 'covers', file };
    if (p.startsWith('/img/') || p.startsWith('/png/')) return { group: 'anime', role: 'originals', file };
  }
  if (url.origin === ORIGINS.portrait) {
    if (p.startsWith('/img/thumb/')) return { group: 'portrait', role: 'covers', file };
    if (p.startsWith('/img/full/')) return { group: 'portrait', role: 'originals', file };
  }
  throw Error(`未登记的图片来源：${url.href}`);
}

const localOf = (raw) => {
  const m = mapping(raw);
  return { ...m, local: `${PUBLIC_PREFIX}/${m.group}/${m.role}/${m.file}` };
};

const sourceOf = (m) => {
  if (m.group !== 'pose' && m.group !== 'costume') return '';
  return path.join(SOURCE_PROJECT, m.group, m.role, m.file);
};

async function existsAndValid(target) {
  try {
    const st = await stat(target);
    return st.size > 64;
  } catch { return false; }
}

async function place(job) {
  const target = path.join(MEDIA_ROOT, job.group, job.role, job.file);
  if (await existsAndValid(target)) return 'reused';
  await mkdir(path.dirname(target), { recursive: true });
  const archived = sourceOf(job);
  if (archived && await existsAndValid(archived)) {
    try {
      await link(archived, target);
      return 'linked';
    } catch {
      const bytes = await readFile(archived);
      await writeFile(target, bytes);
      return 'copied';
    }
  }
  let lastError;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const response = await fetch(job.url, {
        signal: AbortSignal.timeout(60_000),
        redirect: 'error',
        headers: { 'User-Agent': 'NovaCast/1.0 (local reference media)' },
      });
      if (!response.ok) throw Error(`HTTP ${response.status}`);
      if (!(response.headers.get('content-type') || '').startsWith('image/')) throw Error('非图片响应');
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length < 64) throw Error('图片过小');
      const png = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
      const jpg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
      const webp = bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP';
      if (!(png || jpg || webp)) throw Error('图片签名不合法');
      await writeFile(`${target}.part`, bytes);
      const { rename } = await import('node:fs/promises');
      await rename(`${target}.part`, target);
      return 'downloaded';
    } catch (error) {
      lastError = error;
      if (attempt < 4) await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)));
    }
  }
  throw lastError;
}

const catalog = JSON.parse(await readFile(SOURCE_CATALOG, 'utf8'));
const jobs = new Map();
function collect(raw) {
  const info = localOf(raw);
  if (info.group === 'anime') throw Error('动漫服饰已整类剔除，不应进入素材索引');
  if (!jobs.has(info.local)) jobs.set(info.local, { ...info, url: raw });
  return info.local;
}

const items = [];
let dropped = 0;
let animeDropped = 0;
const isAnimeCostume = (item) => item.kind === 'costume' && String(item.source || '').includes('anime');
for (const item of catalog.items) {
  if (item.source === 'custom' || item.collection === 'custom') { dropped++; continue; }
  if (isAnimeCostume(item)) { animeDropped++; continue; }
  const variants = item.variants.map((variant) => {
    const thumbnail = collect(variant.thumbnail);
    const image = collect(variant.image);
    const original = collect(variant.original);
    let depth;
    if (item.kind === 'pose') {
      const swap = (value) => {
        const u = new URL(value);
        if (u.origin !== ORIGINS.pose) return collect(value);
        return collect(`${ORIGINS.poseDepth}${u.pathname}`);
      };
      depth = {
        thumbnail: swap(variant.thumbnail),
        image: swap(variant.image),
        original: swap(variant.original),
      };
    }
    return {
      ...variant,
      thumbnail,
      image,
      original,
      ...(variant.depth ? { depth: {
        thumbnail: collect(variant.depth.thumbnail),
        image: collect(variant.depth.image),
        original: collect(variant.depth.original),
      } } : {}),
      ...(depth ? { depth: variant.depth ? {
        thumbnail: collect(variant.depth.thumbnail),
        image: collect(variant.depth.image),
        original: collect(variant.depth.original),
      } : depth } : {}),
    };
  });
  items.push({ ...item, variants });
}

const counts = [...jobs.values()].reduce((acc, job) => {
  const key = `${job.group}/${job.role}`;
  acc[key] = (acc[key] || 0) + 1;
  return acc;
}, {});
console.log(`保留 ${items.length} 条，剔除自建 ${dropped} 条、动漫服饰 ${animeDropped} 条；待落地 ${jobs.size} 张图片`, counts);

const stats = { linked: 0, copied: 0, reused: 0, downloaded: 0, failed: [] };
let cursor = 0;
const queue = [...jobs.values()];
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  while (cursor < queue.length) {
    const job = queue[cursor++];
    try {
      stats[await place(job)]++;
    } catch (error) {
      stats.failed.push({ url: job.url, error: error.message });
      console.error(`失败 ${job.url}：${error.message}`);
    }
    if ((stats.linked + stats.copied + stats.reused + stats.downloaded) % 500 === 0)
      console.log('进度', stats.linked + stats.copied + stats.reused + stats.downloaded, '/', queue.length);
  }
}));

const byKind = (kind) => items.filter((item) => item.kind === kind);
const variantCount = (list) => list.reduce((sum, item) => sum + item.variants.length, 0);
const statsOut = {
  poseGroups: byKind('pose').length,
  poseImages: variantCount(byKind('pose')),
  costumes: byKind('costume').length,
  characters: byKind('character').length,
  references: items.length,
  images: variantCount(items),
};

const out = {
  items,
  stats: statsOut,
  meta: {
    source: 'NovaCast 本地角色参考索引（素材来自已获授权的公开参考资料）',
    filteredAt: new Date().toISOString(),
    removedCustom: dropped,
    removedAnimeCostume: animeDropped,
    mediaCounts: counts,
    failures: stats.failed,
    sha256: createHash('sha256').update(JSON.stringify(items)).digest('hex'),
  },
};
await mkdir(path.dirname(OUT_CATALOG), { recursive: true });
await writeFile(OUT_CATALOG, JSON.stringify(out));
console.log('结果', { linked: stats.linked, copied: stats.copied, reused: stats.reused, downloaded: stats.downloaded, failed: stats.failed.length });
console.log('catalog 已写入', OUT_CATALOG);
if (stats.failed.length) process.exitCode = 1;
