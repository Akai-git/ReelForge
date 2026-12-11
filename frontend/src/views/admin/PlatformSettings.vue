<script setup lang="ts">
/** 管理端平台配置：只管全平台运行参数；用户自己的配置仍在客户端设置页 */
import { computed, onMounted, reactive, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { adminApi, type PlatformConfigField } from '@/utils/api'
import PageHeader from '@/components/common/PageHeader.vue'

const loading = ref(false)
const saving = ref(false)
const fields = ref<PlatformConfigField[]>([])
const form = reactive<Record<string, any>>({})
const changed = reactive<Record<string, boolean>>({})
let snapshot = ''

const groups = computed(() => {
  const out: Array<{ name: string; items: PlatformConfigField[] }> = []
  for (const field of fields.value) {
    let group = out.find((g) => g.name === field.group)
    if (!group) {
      group = { name: field.group, items: [] }
      out.push(group)
    }
    group.items.push(field)
  }
  return out
})

// 显式记录用户改过的字段：避免某些组件（数字/开关/带点号的 key）只靠 JSON 快照比较漏判，
// 导致「填了值但保存按钮是灰的」。
const dirty = computed(() => snapshot !== '' && (JSON.stringify(form) !== snapshot || Object.keys(changed).length > 0))

function markChanged(key: string) {
  changed[key] = true
}

function toFormValue(field: PlatformConfigField, value: unknown): any {
  if (field.type === 'list') return Array.isArray(value) ? value.join(',') : ''
  return value ?? ''
}

function fromFormValue(field: PlatformConfigField): unknown {
  if (field.type === 'list') return String(form[field.key] || '').split(',').map((s) => s.trim()).filter(Boolean)
  return form[field.key]
}

function effectLabel(effect: PlatformConfigField['effect']): string {
  return {
    immediate: '立即生效',
    restart: '保存后需重启后端',
    rebuild: '保存后需重新打包前端',
    'next-task': '下次任务生效',
  }[effect]
}

function sourceLabel(source: string): string {
  return {
    db: '数据库',
    env: '后端 .env',
    'frontend-env': '前端 .env',
    'conf-py': 'conf.py',
    'config-toml': 'config.toml',
  }[source] || source
}

async function load() {
  loading.value = true
  try {
    const data = await adminApi.getPlatformConfig()
    fields.value = data.fields
    for (const key of Object.keys(form)) delete form[key]
    for (const field of data.fields) {
      form[field.key] = toFormValue(field, data.values[field.key])
    }
    for (const key of Object.keys(changed)) delete changed[key]
    snapshot = JSON.stringify(form)
  } finally {
    loading.value = false
  }
}

onMounted(load)

async function save() {
  if (!snapshot) {
    ElMessage.warning('配置尚未加载完成，请稍后重试')
    return
  }
  if (!dirty.value) {
    ElMessage.info('没有检测到修改；若刚填完请点击输入框外再保存')
    return
  }
  const before = JSON.parse(snapshot) as Record<string, unknown>
  const edited = fields.value.filter((f) => JSON.stringify(form[f.key]) !== JSON.stringify(before[f.key]))
  if (edited.length === 0) {
    ElMessage.info('没有检测到修改；若刚填完请点击输入框外再保存')
    return
  }
  const needsFileAction = edited.some((f) => f.effect !== 'immediate')
  try {
    await ElMessageBox.confirm(
      needsFileAction
        ? '本次修改包含需要重启或重新打包的配置。保存会写入服务器配置文件，请确认已了解生效方式。'
        : '确认保存平台配置？',
      '保存平台配置',
      { type: 'warning', confirmButtonText: '确认保存' },
    )
  } catch {
    return
  }

  saving.value = true
  try {
    const values: Record<string, unknown> = {}
    for (const field of edited) {
      values[field.key] = field.secret && form[field.key] === '********' ? '__KEEP__' : fromFormValue(field)
    }
    const effect = await adminApi.updatePlatformConfig(values)
    const notes: string[] = ['平台配置已保存']
    if (effect.restart) notes.push('后端配置已写入文件，需重启后端服务')
    if (effect.rebuild) notes.push('前端配置已写入文件，需重新打包前端才会生效')
    if (effect.nextTask) notes.push('发布/采集配置将在下次任务生效')
    ElMessage.success(notes.join('；'))
    await load()
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <div class="platform-settings">
    <PageHeader title="平台配置" subtitle="这里配置全平台运行参数；模型密钥、默认形象与登录态在客户端「设置」页。">
      <template #actions>
        <el-button :loading="loading" @click="load">重新加载</el-button>
        <el-button type="primary" :loading="saving" @click="save">保存配置</el-button>
      </template>
    </PageHeader>

    <el-alert
      class="path-tip"
      type="info"
      :closable="false"
      show-icon
      title="路径类配置请填服务器上的真实路径"
      description="路径留空会自动探测；启动日志会打印可用路径。"
    />

    <div v-loading="loading" class="groups">
      <el-card v-for="group in groups" :key="group.name" class="group-card" shadow="never">
        <template #header>
          <div class="group-header">
            <span class="group-title">{{ group.name }}</span>
            <span class="group-count">{{ group.items.length }} 项</span>
          </div>
        </template>

        <div class="field-grid">
          <div v-for="field in group.items" :key="field.key" class="field-item">
            <div class="field-label">
              <span class="field-name">
                {{ field.label }}
                <span class="source">{{ sourceLabel(field.source) }}</span>
              </span>
              <span class="effect" :class="field.effect">{{ effectLabel(field.effect) }}</span>
            </div>

            <el-switch
              v-if="field.type === 'boolean'"
              v-model="form[field.key]"
              :disabled="field.readOnly"
              @change="markChanged(field.key)"
            />
            <el-select
              v-else-if="field.type === 'select'"
              v-model="form[field.key]"
              :disabled="field.readOnly"
              placeholder="请选择"
              @change="markChanged(field.key)"
            >
              <el-option v-for="opt in field.options" :key="opt.value" :label="opt.label" :value="opt.value" />
            </el-select>
            <el-input-number
              v-else-if="field.type === 'number'"
              v-model="form[field.key]"
              :min="field.min"
              :max="field.max"
              :controls="false"
              :disabled="field.readOnly"
              @change="markChanged(field.key)"
            />
            <el-input
              v-else
              v-model="form[field.key]"
              :type="field.type === 'password' ? 'password' : 'text'"
              :disabled="field.readOnly"
              :placeholder="field.secret && form[field.key] === '********' ? '已配置，保持不变则不修改' : ''"
              :show-password="field.type === 'password'"
              @change="markChanged(field.key)"
            />
            <div v-if="field.hint" class="field-hint">{{ field.hint }}</div>
          </div>
        </div>
      </el-card>
    </div>
  </div>
</template>

<style scoped lang="scss">
.platform-settings {
  padding: 24px;
}
.groups {
  display: flex;
  flex-direction: column;
  gap: 18px;
}
.path-tip {
  margin-bottom: 18px;
  border-radius: 12px;
}
.path-tip :deep(.el-alert__description) {
  font-size: 12px;
  line-height: 1.6;
}
.group-card {
  border-radius: 12px;
}
.group-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
}
.group-title {
  font-size: 15px;
  font-weight: 600;
  color: var(--app-text-primary);
}
.group-count {
  font-size: 12px;
  color: var(--app-text-secondary);
}
.field-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
  gap: 18px 24px;
}
.field-item {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.field-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 13px;
  color: var(--app-text-primary);
}
.field-name {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.source {
  flex: none;
  font-size: 10px;
  line-height: 1;
  padding: 3px 6px;
  border-radius: 8px;
  background: rgba(140, 140, 160, 0.16);
  color: var(--app-text-secondary);
}
.effect {
  font-size: 11px;
  padding: 2px 8px;
  border-radius: 10px;
  background: rgba(var(--app-primary-rgb), 0.12);
  color: var(--app-text-secondary);
  &.immediate { background: rgba(46, 160, 90, 0.16); }
  &.restart { background: rgba(230, 120, 60, 0.16); }
  &.rebuild { background: rgba(200, 80, 120, 0.16); }
}
.field-hint {
  font-size: 11px;
  line-height: 1.5;
  color: var(--app-text-secondary);
}
</style>
