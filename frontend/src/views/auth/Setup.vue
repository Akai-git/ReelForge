<script setup lang="ts">
import { reactive, ref, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { authApi } from '@/utils/api'
import { useAuthStore } from '@/stores'
import AuthShell from './AuthShell.vue'

const router = useRouter()
const auth = useAuthStore()
const loading = ref(false)
const checking = ref(true)
const formRef = ref()

const form = reactive({
  displayName: '',
  password: '',
  confirmPassword: '',
})

onMounted(async () => {
  try {
    const res = await authApi.setupStatus()
    if (res.initialized) {
      void router.replace('/login')
      return
    }
  } catch {
    // API 拦截器已弹错误提示
  } finally {
    checking.value = false
  }
})

function validateConfirm(_rule: any, value: string, callback: any) {
  if (value !== form.password) callback(new Error('两次输入的密码不一致'))
  else callback()
}

const rules = {
  displayName: [{ required: true, message: '请输入名称', trigger: 'blur' }],
  password: [
    { required: true, message: '请输入密码', trigger: 'blur' },
    { min: 8, message: '密码至少 8 位', trigger: 'blur' },
  ],
  confirmPassword: [
    { required: true, message: '请再次输入密码', trigger: 'blur' },
    { validator: validateConfirm, trigger: 'blur' },
  ],
}

async function submit() {
  const valid = await formRef.value?.validate().catch(() => false)
  if (!valid) return
  loading.value = true
  try {
    await auth.setup(form.displayName, form.password)
    ElMessage.success('管理员账号创建成功，已进入系统')
    void router.replace(import.meta.env.VITE_APP_MODE === 'admin' ? '/admin/users' : '/dashboard')
  } catch (error: any) {
    // API 拦截器已弹错误提示
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <AuthShell
    title="初始化管理员账号"
    subtitle="首次启动，创建管理员账号。"
  >
    <div v-if="checking" class="checking">正在检查初始化状态…</div>
    <el-form v-else ref="formRef" :model="form" :rules="rules" label-position="top" autocomplete="off" @submit.prevent="submit">
      <el-form-item label="名称（登录时使用）" prop="displayName">
        <el-input v-model="form.displayName" name="new-admin-name" autocomplete="off" data-lpignore="true" data-1p-ignore placeholder="请输入登录名称" />
      </el-form-item>
      <el-form-item label="密码" prop="password">
        <el-input v-model="form.password" type="password" show-password placeholder="至少 8 位" autocomplete="new-password" />
      </el-form-item>
      <el-form-item label="确认密码" prop="confirmPassword">
        <el-input v-model="form.confirmPassword" type="password" show-password placeholder="再输入一次密码" autocomplete="new-password" />
      </el-form-item>
      <el-progress
        v-if="loading"
        class="submit-progress"
        :percentage="100"
        :indeterminate="true"
        :show-text="false"
      />
      <el-button type="primary" class="submit-btn" :loading="loading" @click="submit">
        创建管理员并进入系统
      </el-button>
      <div class="hint">密码加密保存，不存储明文。</div>
    </el-form>
  </AuthShell>
</template>

<style scoped lang="scss">
.submit-btn { width: 100%; height: 42px; font-weight: 600; }
.submit-progress { margin-bottom: 12px; }
.checking { color: var(--app-text-secondary); font-size: 13px; text-align: center; padding: 30px 0; }
.hint { margin-top: 14px; color: var(--app-text-disabled); font-size: 11px; line-height: 1.6; text-align: center; }
</style>
