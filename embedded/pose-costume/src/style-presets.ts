import type { Lang } from './types';

export const styleKeys = [
  'none',
  'realistic',
  'fashion',
  'film',
  'semi_real',
  'anime',
  'cel_anime',
  'manga',
  'render3d',
  'chibi_box',
  'cyberpunk',
  'concept_sheet',
] as const;

export type StyleKey = (typeof styleKeys)[number];

interface StylePreset {
  label: Record<Lang, string>;
  prompt: Record<Lang, string>;
  /** 写真类风格强调真人皮肤质感，提示词会据此切换到「真人」措辞 */
  photo?: boolean;
}

export const STYLE_PRESETS: Record<StyleKey, StylePreset> = {
  none: {
    label: { zh: '跟随参考', en: 'Follow references' },
    prompt: { zh: '', en: '' },
  },
  realistic: {
    label: { zh: '写实人像写真', en: 'Realistic portrait' },
    prompt: {
      zh: '写实商业摄影级质感，85mm 人像镜头，自然柔和光影，真实肌肤纹理与织物细节，8k 高清画质。',
      en: 'Photorealistic commercial portrait, 85mm lens, soft natural lighting, lifelike skin texture and fabric detail, 8k.',
    },
    photo: true,
  },
  fashion: {
    label: { zh: '日韩杂志画报', en: 'Magazine editorial' },
    prompt: {
      zh: '日韩时尚穿搭杂志画报风格，干净极简摄影棚背景，高级色调，突出人物颜值与服装剪裁。',
      en: 'Korean and Japanese fashion magazine editorial, clean minimal studio backdrop, refined color grading, flattering the face and garment tailoring.',
    },
    photo: true,
  },
  film: {
    label: { zh: '复古胶片写真', en: 'Vintage film' },
    prompt: {
      zh: '35mm 富士胶片摄影质感，轻微胶片颗粒，柔和复古暖调，自然街拍光影与电影呼吸感。',
      en: '35mm Fuji film look, subtle grain, warm vintage tone, natural street lighting and cinematic breathing.',
    },
    photo: true,
  },
  semi_real: {
    label: { zh: '2.5D 游戏原画', en: '2.5D game art' },
    prompt: {
      zh: '2.5D 半写实高精度游戏角色原画，唯美厚涂光影，精致五官与华丽布料金属质感。',
      en: 'High-detail 2.5D semi-realistic game character art, painterly lighting, refined features, ornate fabric and metal textures.',
    },
  },
  anime: {
    label: { zh: '日系二次元插画', en: 'Anime illustration' },
    prompt: {
      zh: '日系精致二次元插画风格，细腻赛璐璐与厚涂光影过渡，动漫角色立绘质感，色彩通透干净。',
      en: 'Refined Japanese anime illustration, cel shading blended with painterly light, clean translucent colors, character key visual quality.',
    },
  },
  cel_anime: {
    label: { zh: '动画电影质感', en: 'Anime film' },
    prompt: {
      zh: '动画电影级画面质感，清澈高饱和光影，细腻体积光与发丝高光，干净唯美的动漫色彩。',
      en: 'Anime feature film quality, clear saturated lighting, delicate volumetric light and hair highlights, clean beautiful palette.',
    },
  },
  manga: {
    label: { zh: '黑白漫画网点', en: 'Manga screentone' },
    prompt: {
      zh: '日本黑白漫画原稿风格，利落精准的 G 笔线稿，细腻漫画网点纸阴影与层次对比。',
      en: 'Japanese black and white manga manuscript style, precise G-pen linework, fine screentone shading and strong tonal contrast.',
    },
  },
  render3d: {
    label: { zh: '3D 次世代渲染', en: '3D next-gen render' },
    prompt: {
      zh: 'Unreal Engine 5 / Octane Render 次世代 3D 角色渲染，细腻次表面散射肌肤材质，电影级布光。',
      en: 'Next-gen 3D character render in Unreal Engine 5 / Octane, subtle subsurface scattering skin, cinematic lighting.',
    },
  },
  chibi_box: {
    label: { zh: '3D 潮玩手办', en: 'Designer toy' },
    prompt: {
      zh: '高品质 PVC 涂装完成品手办质感，柔和摄影棚柔光箱布光，精致材质高光与微距景深。',
      en: 'High-quality painted PVC figure look, soft studio softbox lighting, refined material highlights and macro depth of field.',
    },
  },
  cyberpunk: {
    label: { zh: '赛博朋克霓虹', en: 'Cyberpunk neon' },
    prompt: {
      zh: '赛博朋克科幻视觉风格，雨夜霓虹冷暖双色轮廓光，未来感材质反光与电影级氛围。',
      en: 'Cyberpunk sci-fi look, rainy neon dual-tone rim light, futuristic reflective materials and cinematic atmosphere.',
    },
  },
  concept_sheet: {
    label: { zh: '角色设定立绘', en: 'Character sheet' },
    prompt: {
      zh: '标准角色设定集全身立绘，纯白干净无杂物背景，均匀漫反射布光，清晰展示全身服装结构与配饰细节。',
      en: 'Standard character reference full-body illustration, plain white clean background, even diffuse lighting, clear full outfit and accessory detail.',
    },
  },
};

export function stylePrompt(key: string, lang: Lang): string {
  const preset = STYLE_PRESETS[key as StyleKey];
  return preset ? preset.prompt[lang] : '';
}

export function isPhotoStyle(key: string): boolean {
  return Boolean((STYLE_PRESETS[key as StyleKey] as StylePreset | undefined)?.photo);
}
