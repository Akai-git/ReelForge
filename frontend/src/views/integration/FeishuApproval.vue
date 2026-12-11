<script setup lang="ts">
import { computed, ref } from 'vue'
import type { AutomationRun, Material, PublishPlatformId } from '@/types'
import RunBoard from './components/RunBoard.vue'
import FeishuCardPreview from './components/FeishuCardPreview.vue'
import AvatarPicker from './components/AvatarPicker.vue'

const props = defineProps<{
  runs: AutomationRun[]
  previewRun: AutomationRun | null
  backfillingId: string
  avatars: Material[]
}>()

const emit = defineEmits<{
  (e: 'approve', run: AutomationRun): void
  (e: 'reject', run: AutomationRun): void
  (e: 'regenerate', run: AutomationRun): void
  (e: 'reopen-approval', run: AutomationRun): void
  (e: 'publish', run: AutomationRun, platform: PublishPlatformId): void
  (e: 'auto-backfill', run: AutomationRun): void
  (e: 'cancel', runId: string): void
  (e: 'remove', run: AutomationRun): void
  (e: 'set-avatar', runId: string, materialId: string): void
  (e: 'set-avatar-batch', runIds: string[], materialId: string): void
  (e: 'begin-generate', runId: string): void
  (e: 'toggle-target', runId: string, platform: PublishPlatformId): void
}>()

/* ---------- 运行看板分页：首屏 10 条，底部加载更多 ---------- */

const PAGE_SIZE = 10
const visibleRuns = ref(PAGE_SIZE)

const pagedRuns = computed(() => props.runs.slice(0, visibleRuns.value))
const hasMoreRuns = computed(() => props.runs.length > visibleRuns.value)

function loadMoreRuns() {
  visibleRuns.value += PAGE_SIZE
}

/* ---------- 人物形象选择 ---------- */

const avatarDialog = ref(false)
const avatarTarget = ref('')
const avatarBatchMode = ref(false)
const avatarSelected = ref('')

/** 可选任务范围：仅待生成 / 待确认，这两类还没进生成流程，失败任务不在此列 */
const avatarTargets = computed(() =>
  props.runs.filter((r) => ['queued', 'review'].includes(r.status)),
)

function openAvatarPicker(runId: string) {
  avatarTarget.value = runId
  avatarBatchMode.value = false
  avatarSelected.value = props.runs.find((r) => r.id === runId)?.avatarId || ''
  avatarDialog.value = true
}

function openAvatarBatch() {
  avatarBatchMode.value = true
  avatarSelected.value = ''
  avatarDialog.value = true
}

function applyAvatar(materialId: string) {
  if (avatarBatchMode.value) {
    emit(
      'set-avatar-batch',
      avatarTargets.value.map((r) => r.id),
      materialId,
    )
  } else {
    emit('set-avatar', avatarTarget.value, materialId)
  }
}
</script>

<template>
  <div class="main-grid">
    <div class="grid-main">
      <RunBoard
        :runs="runs"
        :paged-runs="pagedRuns"
        :has-more-runs="hasMoreRuns"
        :remaining="runs.length - visibleRuns"
        :backfilling-id="backfillingId"
        @approve="(run) => emit('approve', run)"
        @reject="(run) => emit('reject', run)"
        @regenerate="(run) => emit('regenerate', run)"
        @reopen-approval="(run) => emit('reopen-approval', run)"
        @publish="(run, platform) => emit('publish', run, platform)"
        @auto-backfill="(run) => emit('auto-backfill', run)"
        @cancel="(runId) => emit('cancel', runId)"
        @remove="(run) => emit('remove', run)"
        @load-more="loadMoreRuns"
        @open-avatar-batch="openAvatarBatch"
      />
    </div>

    <aside class="grid-side">
      <FeishuCardPreview
        :preview-run="previewRun"
        @approve="(run) => emit('approve', run)"
        @reject="(run) => emit('reject', run)"
        @begin-generate="(runId) => emit('begin-generate', runId)"
        @toggle-target="(runId, platform) => emit('toggle-target', runId, platform)"
        @open-avatar-picker="openAvatarPicker"
      />
    </aside>
  </div>

  <AvatarPicker
    v-model="avatarDialog"
    :batch-mode="avatarBatchMode"
    :avatars="avatars"
    :target-count="avatarTargets.length"
    :selected-id="avatarSelected"
    @apply="applyAvatar"
  />
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

/* ---------- 主栅格 ---------- */
.main-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.55fr) minmax(340px, 1fr);
  gap: $spacing-lg;
  align-items: start;
}

.grid-main,
.grid-side {
  display: flex;
  flex-direction: column;
  gap: $spacing-lg;
  min-width: 0;
}

@media (max-width: 1200px) {
  .main-grid {
    grid-template-columns: 1fr;
  }
}
</style>
