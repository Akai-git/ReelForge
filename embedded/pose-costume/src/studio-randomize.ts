import type { ImageReference } from './generation';
import type { Reference } from './types';

type SubjectGender = 'female' | 'male';

function subjectGender(item?: Reference): SubjectGender | undefined {
  const id = item?.tags?.find((tag) => tag.id === 'female' || tag.id === 'male')?.id;
  return id === 'female' || id === 'male' ? id : undefined;
}

function referenceItem(reference: ImageReference, items: Reference[]): Reference | undefined {
  return items.find(
    (item) =>
      item.kind === reference.kind &&
      item.variants.some(
        (variant) =>
          variant.id === reference.variant.id || variant.original === reference.variant.original,
      ),
  );
}

function referenceGender(
  items: Reference[],
  references: ImageReference[],
  currentPose?: Reference,
): SubjectGender | undefined {
  for (const kind of ['character', 'costume', 'pose'] as const) {
    const reference = references.find((candidate) => candidate.kind === kind);
    const gender = reference && subjectGender(referenceItem(reference, items));
    if (gender) return gender;
  }
  return subjectGender(currentPose);
}

export function compatiblePoseAlternatives(
  items: Reference[],
  references: ImageReference[],
  currentPose?: Reference,
): Reference[] {
  const gender = referenceGender(items, references, currentPose);
  return items.filter(
    (item) =>
      item.kind === 'pose' &&
      item.id !== currentPose?.id &&
      (!gender || subjectGender(item) === gender),
  );
}

export type RandomScope = 'similar' | 'all';

/**
 * 两级随机范围：similar 只在同一体系/分类/性别里换，保持整体观感；
 * all 在整个素材库里换。当前项优先排除，池子为空时才回退到包含当前项。
 */
export function randomCandidates(
  items: Reference[],
  kind: Reference['kind'],
  current: ImageReference | undefined,
  scope: RandomScope,
): Reference[] {
  const all = items.filter((item) => item.kind === kind);
  const currentItem = current
    ? items.find(
        (item) =>
          item.kind === current.kind &&
          item.variants.some(
            (variant) =>
              variant.id === current.variant.id || variant.original === current.variant.original,
          ),
      )
    : undefined;
  const pool = all.filter((item) => !currentItem || item.id !== currentItem.id);
  if (scope === 'all' || !currentItem) return pool.length ? pool : all;

  const sameCategory = pool.filter(
    (item) =>
      item.category?.id === currentItem.category?.id &&
      subjectGender(item) === subjectGender(currentItem),
  );
  if (sameCategory.length) return sameCategory;
  const sameSeries = pool.filter((item) => item.series?.zh === currentItem.series?.zh);
  return sameSeries.length ? sameSeries : pool;
}
