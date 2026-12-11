<script setup lang="ts">
import { ref, onErrorCaptured } from 'vue'
import { WarningFilled } from '@element-plus/icons-vue'

const error = ref<Error | null>(null)
const retryKey = ref(0)

onErrorCaptured((err, instance, info) => {
  // 保留首个错误：卸载/二次渲染时抛出的连带错误不应覆盖真正的原因
  if (!error.value) {
    error.value = err instanceof Error ? err : new Error(String(err))
  }
  console.error('[ErrorBoundary]', info, (instance as any)?.$options?.name || (instance as any)?.type?.name || '', err)
  return false // 阻止错误继续向上冒泡
})

function retry() {
  error.value = null
  retryKey.value++
}
</script>

<template>
  <div v-if="error" class="error-boundary">
    <div class="error-card">
      <div class="error-icon"><el-icon><WarningFilled /></el-icon></div>
      <h3>页面渲染出错</h3>
      <p class="error-msg">{{ error.message }}</p>
      <div class="error-actions">
        <el-button @click="retry">重试</el-button>
        <el-button @click="$router.push('/dashboard')">返回工作台</el-button>
      </div>
    </div>
  </div>
  <div v-else :key="retryKey">
    <slot />
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.error-boundary {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 60vh;
  padding: $spacing-xl;
}

.error-card {
  max-width: 480px;
  text-align: center;
  padding: $spacing-xl;
  border-radius: $radius-lg;
  border: 1px solid var(--app-border);
  background: var(--app-card);
}

.error-icon {
  font-size: 48px;
  color: var(--app-warning);
  margin-bottom: $spacing-md;
}

h3 {
  margin: 0 0 $spacing-sm;
  color: var(--app-text-primary);
  font-size: $font-size-lg;
}

.error-msg {
  color: var(--app-text-secondary);
  font-size: $font-size-sm;
  line-height: 1.6;
  margin: 0 0 $spacing-lg;
  word-break: break-word;
}

.error-actions {
  display: flex;
  gap: $spacing-sm;
  justify-content: center;
}
</style>
