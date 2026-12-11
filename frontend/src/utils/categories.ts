export type ProductVideoMode = 'character' | 'product' | 'optional'

export interface ProductCategory {
  value: string
  label: string
  /** 该分类默认的视频创作方式 */
  videoMode: ProductVideoMode
  /** 创作页展示给用户的一句话建议 */
  hint: string
}

export const PRODUCT_CATEGORIES: ProductCategory[] = [
  { value: 'apparel', label: '服饰', videoMode: 'character', hint: '建议生成人物上身图，展示版型、面料和穿搭效果' },
  { value: 'shoes_bags', label: '鞋包', videoMode: 'character', hint: '建议生成人物上身图，展示上脚/上身效果' },
  { value: 'beauty', label: '美妆', videoMode: 'character', hint: '建议生成人物上身图，展示上脸/上手效果' },
  { value: 'accessories', label: '饰品', videoMode: 'character', hint: '建议生成人物上身图，展示佩戴效果' },
  { value: 'digital', label: '数码', videoMode: 'product', hint: '建议商品图直出，保参数、接口和屏幕细节' },
  { value: 'appliance', label: '家电', videoMode: 'product', hint: '建议商品图直出，保型号、面板和尺寸细节' },
  { value: 'home', label: '家居', videoMode: 'product', hint: '建议商品图直出，保材质、尺寸和使用场景' },
  { value: 'food', label: '食品', videoMode: 'product', hint: '建议商品图直出，保配料表、包装和产地信息' },
  { value: 'daily', label: '日用品', videoMode: 'product', hint: '建议商品图直出，保包装、规格和使用方式' },
  { value: 'other', label: '其他', videoMode: 'optional', hint: '人物图和商品图都可以，按商品特点选择' },
]

const OTHER_CATEGORY = PRODUCT_CATEGORIES[PRODUCT_CATEGORIES.length - 1]

/** 支持传 value（apparel）或 label（服饰）；未知值回落到「其他」 */
export function categoryProfileOf(value?: string | null): ProductCategory {
  const key = String(value || '').trim().toLowerCase()
  if (!key) return OTHER_CATEGORY
  return PRODUCT_CATEGORIES.find((item) => item.value.toLowerCase() === key || item.label.toLowerCase() === key) || OTHER_CATEGORY
}
