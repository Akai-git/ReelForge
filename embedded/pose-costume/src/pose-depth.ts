import type { Reference, Variant } from './types';

// 内嵌版素材已落地本站：深度图与彩色图同构，只是目录名不同。
// 保留原站地址判断以兼容旧数据（例如用户从原站复制的索引）。
const poseOrigin = 'https://ai-pose-gallery.pages.dev';
export const poseDepthOrigin = 'https://ai-pose-depth-gallery.pages.dev';
const LOCAL_POSE = '/pose-costume/media/pose/';
const LOCAL_DEPTH = '/pose-costume/media/pose-depth/';

const isPoseSource = (value: string): boolean => {
  if (value.startsWith(LOCAL_POSE) || value.startsWith(LOCAL_DEPTH)) return true;
  try {
    const origin = new URL(value).origin;
    return origin === poseOrigin || origin === poseDepthOrigin;
  } catch {
    return false;
  }
};

const toDepth = (value: string): string => {
  if (value.startsWith(LOCAL_POSE)) return `${LOCAL_DEPTH}${value.slice(LOCAL_POSE.length)}`;
  try {
    const url = new URL(value);
    return url.origin === poseOrigin ? `${poseDepthOrigin}${url.pathname}` : value;
  } catch {
    return value;
  }
};

export function hasPoseDepth(item: Reference): boolean {
  return (
    item.kind === 'pose' &&
    item.variants.length > 0 &&
    item.variants.every((variant) => isPoseSource(variant.original))
  );
}

export function isDepthVariant(variant: Variant): boolean {
  if (variant.depthMap) return true;
  if (variant.original.startsWith(LOCAL_DEPTH)) return true;
  try {
    return new URL(variant.original).origin === poseDepthOrigin;
  } catch {
    return false;
  }
}

export function withPoseDepth(item: Reference): Reference {
  if (!hasPoseDepth(item)) return item;
  return {
    ...item,
    source: poseDepthOrigin + '/',
    variants: item.variants.map((variant) => ({
      ...variant,
      thumbnail: toDepth(variant.thumbnail),
      image: toDepth(variant.image),
      original: toDepth(variant.original),
      depthMap: true,
    })),
  };
}
