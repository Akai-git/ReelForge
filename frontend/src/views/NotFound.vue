<script setup lang="ts">
import { useRouter } from 'vue-router'

const router = useRouter()
</script>

<template>
  <div class="not-found">
    <div class="code">404</div>
    <h2>页面走丢了</h2>
    <p>你访问的地址不存在，或已被移动。</p>
    <el-button type="primary" @click="router.push('/dashboard')">返回首页</el-button>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.not-found { min-height: 100vh; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: $spacing-md; }
.code { font-size: 120px; font-weight: $font-weight-bold; line-height: 1; color: $primary-color; opacity: 0.85; }
h2 { font-size: $font-size-2xl; margin: 0; }
p { font-size: $font-size-base; color: $text-secondary; margin: 0 0 $spacing-md; }
</style>
