<script setup lang="ts">
withDefaults(
  defineProps<{
    title: string
    subtitle?: string
    /** 标题右侧的小标签，例如「已接入」 */
    badge?: string
    badgeTone?: 'primary' | 'ok' | 'warn' | 'muted'
  }>(),
  { badgeTone: 'primary' },
)
</script>

<template>
  <div class="page-header">
    <div class="ph-main">
      <div class="ph-title-row">
        <h1 class="ph-title">{{ title }}</h1>
        <span v-if="badge" :class="['chip', badgeTone]">{{ badge }}</span>
      </div>
      <p v-if="subtitle" class="ph-sub">{{ subtitle }}</p>
      <div v-if="$slots.meta" class="ph-meta">
        <slot name="meta" />
      </div>
    </div>
    <div v-if="$slots.actions" class="ph-actions">
      <slot name="actions" />
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.page-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: $spacing-lg;
  margin-bottom: $spacing-lg;
  flex-wrap: wrap;
}

.ph-main {
  min-width: 0;
}

.ph-title-row {
  display: flex;
  align-items: center;
  gap: 10px;
}

.ph-title {
  font-size: 22px;
  font-weight: 600;
  letter-spacing: -0.02em;
  color: $text-primary;
  line-height: 1.25;
  margin: 0;
}

.ph-sub {
  margin: 6px 0 0;
  font-size: $font-size-sm;
  color: $text-secondary;
  line-height: 1.5;
}

.ph-meta {
  display: flex;
  align-items: center;
  gap: $spacing-md;
  margin-top: 10px;
  flex-wrap: wrap;
}

.ph-actions {
  display: flex;
  align-items: center;
  gap: $spacing-sm;
  flex-shrink: 0;
}
</style>
