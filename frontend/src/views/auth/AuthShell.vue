<script setup lang="ts">
/** 登录 / 向导共用的深色科技风外壳 */
defineProps<{
  title: string
  subtitle: string
}>()
</script>

<template>
  <div class="auth-shell">
    <div class="auth-bg" />
    <div class="auth-card">
      <div class="brand">
        <div class="brand-mark"><img src="/brand/mark.png" alt="ReelForge" /></div>
        <div class="brand-text">
          <div class="brand-name">ReelForge</div>
          <div class="brand-sub">AI 短视频带货平台</div>
        </div>
      </div>
      <h1 class="auth-title">{{ title }}</h1>
      <p class="auth-subtitle">{{ subtitle }}</p>
      <div class="auth-body">
        <slot />
      </div>
      <div class="auth-footer">ReelForge · 多租户隔离 · 数据安全存储</div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.auth-shell {
  min-height: 100vh;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  position: relative;
  overflow: hidden;
}
.auth-bg {
  position: absolute;
  inset: 0;
  background: var(--app-bg);
}
.auth-card {
  position: relative;
  z-index: 1;
  width: min(440px, 100%);
  padding: 40px 38px 28px;
  border-radius: 14px;
  border: 1px solid var(--app-border);
  background: var(--app-surface);
  box-shadow: var(--app-shadow-lg);
}
.brand {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 30px;
}
.brand-mark {
  width: 42px;
  height: 42px;
  flex-shrink: 0;
  border-radius: 12px;
  overflow: hidden;
  img {
    width: 100%;
    height: 100%;
    object-fit: cover;
    display: block;
  }
}
.brand-name {
  color: var(--app-text-primary);
  font-size: 16px;
  font-weight: 600;
  letter-spacing: 0.3px;
}
.brand-sub {
  color: var(--app-text-secondary);
  font-size: 11px;
  margin-top: 2px;
}
.auth-title {
  color: var(--app-text-primary);
  font-size: 24px;
  font-weight: 600;
  margin: 0 0 8px;
}
.auth-subtitle {
  color: var(--app-text-secondary);
  font-size: 13px;
  line-height: 1.6;
  margin: 0 0 26px;
}
.auth-body :deep(.el-form-item__label) {
  color: var(--app-text-secondary) !important;
}
.auth-body :deep(.el-input__wrapper) {
  background: rgba(255, 255, 255, 0.04) !important;
  box-shadow: 0 0 0 1px var(--app-border) inset !important;
}
.auth-body :deep(.el-input__inner) {
  color: var(--app-text-primary) !important;
}
.auth-body :deep(.el-button--primary) {
  background: var(--app-primary) !important;
  border: none !important;
}
.auth-footer {
  margin-top: 24px;
  text-align: center;
  color: var(--app-text-disabled);
  font-size: 11px;
}
</style>
