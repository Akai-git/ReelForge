<script setup lang="ts">
/**
 * 连接自检结果（步骤明细）。
 *
 * 用在两处：配置卡片里就地内联（改完能马上再测）+ 「检测结果」弹窗（结果更醒目）。
 * 弹窗必须加 append-to-body：配置页本身已经在弹窗/面板里，再多一层不带 append 的弹窗
 * 会被遮罩盖住而本体不可见，表现成整页点不动。
 */
type Step = { key: string; label: string; status: 'ok' | 'fail' | 'skip'; detail: string }

const props = defineProps<{
  running: boolean
  /** 还没点过检测时为 null：整块不渲染，不占位置 */
  result: { ok: boolean; summary: string; steps: Step[] } | null
  /** 检测进行中的补充说明（会话会真发消息、表格会临时建表），让用户知道副作用 */
  hint?: string
}>()
</script>

<template>
  <div v-if="props.running || props.result" class="st-block" :class="{ bad: !props.running && props.result && !props.result.ok }">
    <div class="st-summary">
      <span v-if="props.running" class="st-loading">正在检测…{{ props.hint ? `（${props.hint}）` : '（会真的调一次飞书接口）' }}</span>
      <span v-else>{{ props.result?.summary }}</span>
    </div>
    <div v-if="props.result?.steps?.length" class="st-list">
      <div v-for="st in props.result.steps" :key="st.key" class="st-row" :class="st.status">
        <span class="st-icon" :class="st.status" />
        <div class="st-main">
          <div class="st-label">{{ st.label }}</div>
          <div class="st-detail">{{ st.detail }}</div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.st-block {
  padding: 9px 11px;
  border-radius: $radius-md;
  background: rgba(255, 255, 255, 0.02);
  border: 1px solid $border-color;

  &.bad {
    border-color: rgba(var(--app-danger-rgb), 0.45);
  }
}

.st-summary {
  font-size: 11px;
  line-height: 1.6;
  color: $success-color;

  .st-block.bad & { color: $danger-color; }
}

.st-loading {
  color: $text-secondary;
}

.st-list {
  display: flex;
  flex-direction: column;
  margin-top: 4px;
}

.st-row {
  display: flex;
  gap: 8px;
  padding: 7px 0;
  border-bottom: 1px dashed $border-color;

  &:last-child { border-bottom: none; }

  .st-icon {
    flex: 0 0 14px;
    height: 6px;
    margin-top: 7px;
    border-radius: 50%;
    background: $text-disabled;
  }

  &.ok .st-icon { background: $success-color; }
  &.fail .st-icon { background: $danger-color; }
  &.skip .st-icon { background: $text-disabled; }

  &.fail .st-label { color: $danger-color; }
}

.st-label {
  font-size: 12px;
  color: $text-primary;
}

.st-detail {
  margin-top: 2px;
  font-size: 11px;
  line-height: 1.6;
  color: $text-secondary;
  word-break: break-word;
  /* 后端会在原文后追加「→ 怎么修」，换行显示才好读 */
  white-space: pre-line;
}
</style>
