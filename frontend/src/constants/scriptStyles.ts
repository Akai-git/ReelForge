export interface ScriptStyleOption {
  key: string
  label: string
}

export const SCRIPT_STYLE_OPTIONS: ScriptStyleOption[] = [
  { key: 'urgent', label: '憋单急促' },
  { key: 'gentle', label: '温和种草' },
  { key: 'professional', label: '专业测评' },
  { key: 'story', label: '故事叙述' },
  { key: 'knowledge', label: '知识科普' },
  { key: 'comparison', label: '对比测评' },
  { key: 'trend', label: '爆款跟风' },
  { key: 'emotional', label: '情感共鸣' },
  { key: 'humor', label: '幽默搞笑' },
]
