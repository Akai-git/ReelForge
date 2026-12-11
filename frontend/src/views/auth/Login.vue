<script setup lang="ts">
import { reactive, ref, onMounted } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import { authApi } from '@/utils/api'
import { useAuthStore } from '@/stores/auth'
import AuthShell from './AuthShell.vue'

const router = useRouter()
const route = useRoute()
const auth = useAuthStore()
const loading = ref(false)
const formRef = ref()

const form = reactive({ displayName: '', password: '' })
const rules = {
  displayName: [{ required: true, message: '请输入名称', trigger: 'blur' }],
  password: [{ required: true, message: '请输入密码', trigger: 'blur' }],
}

onMounted(async () => {
  try {
    const res = await authApi.setupStatus()
    if (!res.initialized) void router.replace('/setup')
  } catch {
    // 连不上后端时仍允许尝试登录，由提交时给出明确错误
  }
})

async function submit() {
  const valid = await formRef.value?.validate().catch(() => false)
  if (!valid) return
  loading.value = true
  try {
    await auth.login(form.displayName, form.password)
    // 开放重定向防护：只接受站内单斜杠开头的路径，管理端回管理后台
    const fallback = import.meta.env.VITE_APP_MODE === 'admin' ? '/admin' : '/dashboard'
    const raw = route.query.redirect
    const redirect = typeof raw === 'string' && /^\/(?![/\\])/.test(raw) ? raw : fallback
    void router.replace(redirect)
  } catch (error: any) {
    // 登录失败清空密码，避免敏感内容留在输入框里
    form.password = ''
    // API 拦截器已弹错误提示
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <AuthShell title="登录" subtitle="账号到期后数据保留，续费即可继续使用。">
    <el-form ref="formRef" :model="form" :rules="rules" label-position="top" @submit.prevent="submit">
      <el-form-item label="名称" prop="displayName">
        <el-input v-model="form.displayName" placeholder="请输入名称" autocomplete="username" />
      </el-form-item>
      <el-form-item label="密码" prop="password">
        <el-input v-model="form.password" type="password" show-password placeholder="请输入密码" autocomplete="current-password" @keyup.enter="submit" />
      </el-form-item>
      <el-button type="primary" class="submit-btn" :loading="loading" @click="submit">登录</el-button>
      <div class="hint">忘记密码或续费请联系管理员。</div>
    </el-form>
  </AuthShell>
</template>

<style scoped lang="scss">
.submit-btn { width: 100%; height: 42px; font-weight: 600; }
.hint { margin-top: 14px; color: var(--app-text-disabled); font-size: 11px; line-height: 1.6; text-align: center; }
</style>
