<script setup lang="ts">
import { computed } from 'vue'

const props = withDefaults(
  defineProps<{
    label: string
    value: number | string
    unit?: string
    /** 环比变化百分比，正数上升 */
    delta?: number
    deltaLabel?: string
    /** 保留字段只为兼容调用方：指标卡是数字，不再用图标占位 */
    icon?: any
    tone?: 'blue' | 'violet' | 'cyan' | 'green' | 'amber'
    hint?: string
  }>(),
  { tone: 'blue' },
)

const displayValue = computed(() =>
  typeof props.value === 'number' ? props.value.toLocaleString('zh-CN') : props.value,
)
</script>

<template>
  <div :class="['metric-card', `tone-${tone}`]">
    <div class="mc-top">
      <span class="mc-label">{{ label }}</span>
    </div>
    <div class="mc-value">
      <span class="num">{{ displayValue }}</span>
      <span v-if="unit" class="mc-unit">{{ unit }}</span>
    </div>
    <div class="mc-foot">
      <span v-if="delta !== undefined" :class="['mc-delta', delta >= 0 ? 'up' : 'down']">
        {{ delta >= 0 ? '+' : '' }}{{ delta }}%
        <span class="mc-delta-label">{{ deltaLabel || '较上周' }}</span>
      </span>
      <span v-else-if="hint" class="mc-hint">{{ hint }}</span>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

/* 指标卡 = 标签 + 数字 + 环比。没有图标块、没有色斑、没有玻璃模糊 */
.metric-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 16px;
  border-radius: $radius-xl;
  border: 1px solid $border-color;
  background: $bg-card;
  transition: border-color $transition-fast;

  &:hover {
    border-color: $border-strong;
  }
}

.mc-label {
  font-size: $font-size-xs;
  color: $text-secondary;
  font-weight: 400;
}

.mc-value {
  display: flex;
  align-items: baseline;
  gap: 4px;
  font-family: $font-mono;
  font-size: 28px;
  font-weight: 500;
  line-height: 1.15;
  letter-spacing: 0;
  color: $text-primary;
}

.mc-unit {
  font-size: $font-size-xs;
  font-weight: 400;
  color: $text-secondary;
  font-family: inherit;
}

.mc-foot {
  min-height: 16px;
}

.mc-delta {
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;

  &.up { color: $success-color; }
  &.down { color: $danger-color; }
}

.mc-delta-label {
  font-weight: 400;
  color: $text-secondary;
  margin-left: 3px;
}

.mc-hint {
  font-size: 11px;
  color: $text-secondary;
}
</style>
