/**
 * 角色参考库里的两个「我的」页面：
 *  - 人物参考 ▸ 我的人物：手动上传的人物图（可在一键生图里当人物参考）
 *  - 我的生成：一键生图结果 / 手动上传，可当人物参考
 *
 * 数据都在 materials 表，视频创作等页面按 type=avatar 读同一批图，所以两边自动同步。
 */
import { MaterialGallery, type GalleryMaterial } from './material-gallery';
import type { Lang } from './types';

const copy = {
  zh: {
    characterIntro:
      '上传的人物图会出现在「一键生图 → 人物」里当参考，也能在视频创作、视频复刻的人物图选择器中直接选到。',
    characterUpload: '上传人物图',
    characterEmpty: '还没有人物素材，先上传一张人物照片。',
    characterUnit: '张人物图',
    characterApply: '用作人物参考',
    generatedIntro:
      '一键生图的结果会自动存到这里，可下载或删除；成品图含姿势与穿搭，不能当人物参考，人物参考请用「人物参考 ▸ 我的人物」里上传的照片。',
    generatedUpload: '上传图片',
    generatedEmpty: '还没有生成结果。去「一键生图」出一张，或直接上传图片。',
    generatedUnit: '张图片',
    generatedApply: '用作人物参考',
    allTab: '全部',
    generatedTab: '一键生图',
    manualTab: '手动上传',
  },
  en: {
    characterIntro:
      'Uploaded portraits show up as character references in Generate, and in the avatar pickers of Video Create and Video Clone.',
    characterUpload: 'Upload portrait',
    characterEmpty: 'No portraits yet — upload one to get started.',
    characterUnit: 'portraits',
    characterApply: 'Use as character',
    generatedIntro:
      'Generate results are saved here automatically. Uploads and deletes are supported.',
    generatedUpload: 'Upload image',
    generatedEmpty: 'Nothing generated yet — run Generate, or upload an image.',
    generatedUnit: 'images',
    generatedApply: 'Use as character',
    allTab: 'All',
    generatedTab: 'Generated',
    manualTab: 'Uploaded',
  },
};

export function CharacterMaterialsPanel({
  lang,
  refreshKey,
  notify,
  onApply,
}: {
  lang: Lang;
  refreshKey: number;
  notify: (message: string) => void;
  onApply: (file: File, material: GalleryMaterial) => void | boolean | Promise<void | boolean>;
}) {
  const t = copy[lang];
  return (
    <>
      <p className="material-gallery-intro">{t.characterIntro}</p>
      <MaterialGallery
        lang={lang}
        type="avatar"
        excludeTags={['一键生图', '我的生成']}
        uploadTags={['人物上传', '手动上传']}
        uploadLabel={t.characterUpload}
        emptyText={t.characterEmpty}
        countUnit={t.characterUnit}
        applyLabel={t.characterApply}
        onApply={onApply}
        notify={notify}
        refreshKey={refreshKey}
      />
    </>
  );
}

export function GeneratedImagesPanel({
  lang,
  refreshKey,
  notify,
  onApply,
}: {
  lang: Lang;
  refreshKey: number;
  notify: (message: string) => void;
  onApply: (file: File, material: GalleryMaterial) => void | boolean | Promise<void | boolean>;
}) {
  const t = copy[lang];
  return (
    <>
      <div className="library-generated-head">
        <div>
          <h2>{lang === 'zh' ? '我的生成' : 'My generations'}</h2>
          <p>{t.generatedIntro}</p>
        </div>
      </div>
      <MaterialGallery
        lang={lang}
        type="avatar"
        includeTags={['一键生图', '我的生成']}
        uploadTags={['我的生成', '手动上传']}
        uploadLabel={t.generatedUpload}
        emptyText={t.generatedEmpty}
        countUnit={t.generatedUnit}
        applyLabel={t.generatedApply}
        hideApply
        onApply={onApply}
        notify={notify}
        refreshKey={refreshKey}
        tabs={[
          { key: 'all', label: t.allTab },
          { key: 'generated', label: t.generatedTab, tag: '一键生图' },
          { key: 'manual', label: t.manualTab, tag: '手动上传' },
        ]}
      />
    </>
  );
}
