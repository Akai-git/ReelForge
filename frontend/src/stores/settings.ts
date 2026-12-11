import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { ElMessage } from 'element-plus'
import type { ModelConfig, AppSettings } from '@/types'
import { settingsApi } from '@/utils/api'
import { warnSync } from './helpers'

/**
 * 设置域：应用设置（AppSettings）与模型配置（ModelConfig）。
 * 模型 apiKey 属于敏感凭证：只写服务端租户库，绝不在浏览器持久化。
 */
export const useSettingsStore = defineStore('settings', () => {
  // 设置
  const settings = ref<AppSettings>({
    models: [],
    videoOutputPath: '',
    materialStoragePath: '',
    maxConcurrentTasks: 3,
    autoSave: true,
    trendRetentionDays: 7,
    videoRetentionDays: 30,
    fileUrlTtlHours: 24,
    notifyChannel: 'webhook',
    notifyFeishuWebhook: '',
    notifyFeishuSecret: '',
    notifyBotId: '',
    notifyReceiveId: '',
    notifyReceiveType: 'open_id',
    notifyOnTaskFailed: true,
    notifyOnTaskCompleted: false,
  })

  // 当前选中的模型配置（默认且启用），仅供前端展示；模型选择由请求体/后端默认模型决定
  const currentModelConfigs = computed(() => {
    const configs: Record<string, ModelConfig> = {}
    settings.value.models.forEach((model) => {
      if (model.isEnabled && model.isDefault) {
        configs[model.type] = model
      }
    })
    return configs
  })

  /** 保存应用设置：后端写成功才更新本地，返回 boolean 供页面决定提示 */
  async function updateSettings(newSettings: Partial<AppSettings>): Promise<boolean> {
    try {
      await settingsApi.updateAppSettings(newSettings)
      settings.value = { ...settings.value, ...newSettings }
      return true
    } catch (error) {
      warnSync('应用设置', error)
      return false
    }
  }

  // 模型 CRUD：后端写成功才改本地，避免失败留下幽灵配置
  async function addModel(model: ModelConfig): Promise<boolean> {
    try {
      const saved: any = await settingsApi.saveModel(model)
      settings.value.models.push(saved?.id ? { ...model, ...saved, id: saved.id } : model)
      return true
    } catch (e) {
      warnSync('模型新增', e)
      ElMessage.error('新增模型失败，请重试')
      return false
    }
  }

  async function updateModel(id: string, updates: Partial<ModelConfig>): Promise<boolean> {
    const index = settings.value.models.findIndex((m) => m.id === id)
    if (index === -1) return false
    try {
      await settingsApi.updateModel(id, updates)
      const model = settings.value.models[index]
      settings.value.models[index] = { ...model, ...updates }
      if (updates.isDefault) {
        settings.value.models.forEach((m) => {
          if (m.id !== id && m.type === model.type) m.isDefault = false
        })
      }
      return true
    } catch (e) {
      warnSync('模型更新', e)
      ElMessage.error('更新模型失败，请重试')
      return false
    }
  }

  async function deleteModel(id: string): Promise<boolean> {
    try {
      await settingsApi.deleteModel(id)
      settings.value.models = settings.value.models.filter((m) => m.id !== id)
      return true
    } catch (e) {
      warnSync('模型删除', e)
      ElMessage.error('删除模型失败，请重试')
      return false
    }
  }

  async function setDefaultModel(type: ModelConfig['type'], id: string): Promise<boolean> {
    try {
      await settingsApi.updateModel(id, { isDefault: true })
      settings.value.models.forEach((m) => {
        if (m.type === type) m.isDefault = m.id === id
      })
      return true
    } catch (e) {
      warnSync('设置默认模型', e)
      ElMessage.error('设置默认模型失败，请重试')
      return false
    }
  }

  function getDefaultModel(type: ModelConfig['type']): ModelConfig | undefined {
    return settings.value.models.find((m) => m.type === type && m.isDefault && m.isEnabled)
  }

  return {
    settings,
    currentModelConfigs,
    updateSettings,
    addModel,
    updateModel,
    deleteModel,
    setDefaultModel,
    getDefaultModel,
  }
})
