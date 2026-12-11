<script setup lang="ts">
/** 创建账号独立页面：不属于客户端导航 */
import { ref, reactive } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage } from 'element-plus'
import { ArrowLeft } from '@element-plus/icons-vue'
import { adminApi } from '@/utils/api'

const router = useRouter()
const loading = ref(false)
const formRef = ref()

const form = reactive({
  displayName: '',
  password: '',
  role: 'user',
  duration: 30 as number,
})

const rules = {
  displayName: [{ required: true, message: '请输入名称', trigger: 'blur' }],
  password: [
    { required: true, message: '请输入初始密码', trigger: 'blur' },
    { min: 8, message: '至少 8 位', trigger: 'blur' },
  ],
  duration: [{ required: true, message: '请选择到期时间', trigger: 'change' }],
}

const durationOptions = [
  { label: '7 天', value: 7 },
  { label: '30 天', value: 30 },
  { label: '180 天', value: 180 },
  { label: '360 天', value: 360 },
  { label: '永久', value: 0 },
]

async function submit() {
  const valid = await formRef.value?.validate().catch(() => false)
  if (!valid) return
  loading.value = true
  try {
    const expiresAt = form.duration === 0 ? 0 : Date.now() + form.duration * 86400_000
    await adminApi.createUser({
      password: form.password,
      displayName: form.displayName,
      role: form.role,
      expiresAt,
    })
    ElMessage.success('用户创建成功')
    // 延迟跳转，让成功提示先展示片刻
    setTimeout(() => router.push('/admin/users'), 600)
  } catch (error: any) {
    console.error(error)
    // API 拦截器已弹错误提示
  } finally {
    loading.value = false
  }
}
</script>

<template>
  <div class="create-page">
    <button class="back-btn" @click="router.push('/admin/users')">
      <el-icon><ArrowLeft /></el-icon> 返回用户列表
    </button>

    <div class="create-card">
      <div class="card-head">
        <h1>创建用户</h1>
        <p>账号创建后拥有独立数据库，与其他用户完全隔离。到期后数据保留，续费即可恢复。</p>
      </div>

      <el-form ref="formRef" :model="form" :rules="rules" label-position="top" class="create-form">
        <el-form-item label="名称（登录时使用）" prop="displayName">
          <el-input v-model="form.displayName" placeholder="例如 张三" />
        </el-form-item>
        <el-form-item label="初始密码" prop="password">
          <el-input v-model="form.password" type="password" show-password placeholder="至少 8 位" />
        </el-form-item>
        <el-form-item label="到期时间" prop="duration">
          <el-select v-model="form.duration" style="width: 100%" placeholder="选择到期时间">
            <el-option v-for="opt in durationOptions" :key="opt.value" :label="opt.label" :value="opt.value" />
          </el-select>
        </el-form-item>
        <el-form-item label="角色">
          <el-select v-model="form.role" disabled style="width: 100%">
            <el-option label="普通用户" value="user" />
          </el-select>
          <div class="field-hint">后台创建的账号均为普通用户。</div>
        </el-form-item>

        <div class="form-footer">
          <el-button @click="router.push('/admin/users')">取消</el-button>
          <el-button type="primary" :loading="loading" @click="submit">创建用户</el-button>
        </div>
      </el-form>
    </div>
  </div>
</template>

<style scoped lang="scss">
.create-page { max-width: 560px; margin: 0 auto; }
.back-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 0;
  margin-bottom: 18px;
  border: 0;
  background: transparent;
  color: var(--app-text-secondary);
  font-size: 13px;
  cursor: pointer;
  &:hover { color: var(--app-text-primary); }
}
.create-card {
  padding: 30px 32px;
  border-radius: 14px;
  border: 1px solid var(--app-border);
  background: var(--app-surface);
  box-shadow: var(--app-shadow-lg);
}
.card-head {
  margin-bottom: 26px;
  h1 { margin: 0 0 8px; color: var(--app-text-primary); font-size: 22px; font-weight: 600; }
  p { margin: 0; color: var(--app-text-secondary); font-size: 13px; line-height: 1.6; }
}
.create-form :deep(.el-form-item__label) { color: var(--app-text-secondary) !important; }
.create-form :deep(.el-input__wrapper),
.create-form :deep(.el-select__wrapper) {
  background: rgba(255, 255, 255, 0.04) !important;
  box-shadow: 0 0 0 1px var(--app-border) inset !important;
}
.create-form :deep(.el-input__inner) { color: var(--app-text-primary) !important; }
.field-hint { color: var(--app-text-disabled); font-size: 11px; line-height: 1.5; margin-top: 4px; }
.form-footer {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 10px;
}
</style>
