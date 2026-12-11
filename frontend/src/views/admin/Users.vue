<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue'
import { useRouter } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Plus, Refresh, UserFilled, Search } from '@element-plus/icons-vue'
import { adminApi, type AdminUser } from '@/utils/api'
import PageHeader from '@/components/common/PageHeader.vue'

const router = useRouter()

const users = ref<AdminUser[]>([])
const overview = ref({ total: 0, active: 0, expired: 0, disabled: 0 })
const loading = ref(false)

/* ============ 搜索 + 分页（数据一次拉全量，前端过滤分页） ============ */
const keyword = ref('')
const currentPage = ref(1)
const pageSize = ref(10)

const filteredUsers = computed(() => {
  const q = keyword.value.trim().toLowerCase()
  if (!q) return users.value
  return users.value.filter((u) => `${u.displayName} ${u.id}`.toLowerCase().includes(q))
})

const pagedUsers = computed(() => {
  const start = (currentPage.value - 1) * pageSize.value
  return filteredUsers.value.slice(start, start + pageSize.value)
})

// 关键词变化时回到第一页，避免停在超出范围的页码
watch(keyword, () => { currentPage.value = 1 })

function fmtTime(ts: number): string {
  if (!ts) return '永不过期'
  const d = new Date(ts)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function daysLeft(ts: number): string {
  if (!ts) return '—'
  const days = Math.ceil((ts - Date.now()) / 86400_000)
  return days < 0 ? `已过期 ${-days} 天` : `剩余 ${days} 天`
}

type RowUser = AdminUser | Record<string, any>

function statusType(u: RowUser): 'info' | 'danger' | 'success' {
  if (u.status === 'disabled') return 'info'
  if (u.expired) return 'danger'
  return 'success'
}

function statusText(u: RowUser): string {
  if (u.status === 'disabled') return '已停用'
  if (u.expired) return '已到期'
  return '正常'
}

async function load() {
  loading.value = true
  try {
    const [list, ov] = await Promise.all([adminApi.listUsers(), adminApi.overview()])
    users.value = list
    overview.value = ov
  } catch (error: any) {
    // API 拦截器已弹错误提示
  } finally {
    loading.value = false
  }
}

onMounted(load)

/* ============ 续费（下拉选择时长） ============ */
const durationOptions = [
  { label: '7 天', value: 7 },
  { label: '30 天', value: 30 },
  { label: '180 天', value: 180 },
  { label: '360 天', value: 360 },
  { label: '永久', value: 0 },
]
const renewVisible = ref(false)
const renewLoading = ref(false)
const renewTarget = ref<RowUser | null>(null)
const renewPlan = ref<number>(30)

function openRenew(u: RowUser) {
  renewTarget.value = u
  renewPlan.value = 30
  renewVisible.value = true
}

async function submitRenew() {
  const target = renewTarget.value
  if (!target) return
  renewLoading.value = true
  try {
    if (renewPlan.value === 0) {
      await adminApi.updateUser(target.id, { expiresAt: 0 })
      ElMessage.success('已改为永久有效')
    } else {
      await adminApi.renew(target.id, renewPlan.value)
      ElMessage.success(`已续费 ${renewPlan.value} 天`)
    }
    renewVisible.value = false
    await load()
  } catch (error: any) {
    // API 拦截器已弹错误提示
  } finally {
    renewLoading.value = false
  }
}

/* ============ 改到期时间（下拉选择时长） ============ */
const expiryVisible = ref(false)
const expiryLoading = ref(false)
const expiryTarget = ref<RowUser | null>(null)
const expiryPlan = ref<number>(30)

function openEditExpiry(u: RowUser) {
  expiryTarget.value = u
  expiryPlan.value = 30
  expiryVisible.value = true
}

async function submitExpiry() {
  const target = expiryTarget.value
  if (!target) return
  expiryLoading.value = true
  try {
    const expiresAt = expiryPlan.value === 0 ? 0 : Date.now() + expiryPlan.value * 86400_000
    await adminApi.updateUser(target.id, { expiresAt })
    ElMessage.success(expiryPlan.value === 0 ? '已改为永久有效' : `到期时间已更新为 ${expiryPlan.value} 天后`)
    expiryVisible.value = false
    await load()
  } catch (error: any) {
    // API 拦截器已弹错误提示
  } finally {
    expiryLoading.value = false
  }
}

/* ============ 用户详情 ============ */
const detailVisible = ref(false)
const detail = ref<RowUser | null>(null)
const detailLoading = ref(false)

async function openDetail(u: RowUser) {
  detail.value = u
  detailVisible.value = true
  detailLoading.value = true
  try {
    // 列表已含全部字段，这里再拉一次详情确认数据为服务端最新状态
    detail.value = await adminApi.getUser(u.id)
  } catch (error: any) {
    // API 拦截器已弹错误提示
  } finally {
    detailLoading.value = false
  }
}

/* ============ 停用 / 启用 ============ */
async function toggleStatus(u: RowUser) {
  const next = u.status === 'active' ? 'disabled' : 'active'
  try {
    await ElMessageBox.confirm(
      `确认${next === 'disabled' ? '停用' : '启用'}「${u.displayName}」？${next === 'disabled' ? '停用后该用户所有会话立即失效，数据保留。' : ''}`,
      next === 'disabled' ? '停用账号' : '启用账号',
      { type: 'warning', confirmButtonText: next === 'disabled' ? '停用' : '启用', cancelButtonText: '取消' },
    )
    await adminApi.updateUser(u.id, { status: next })
    ElMessage.success(next === 'disabled' ? '已停用' : '已启用')
    await load()
  } catch (error: any) {
    // API 拦截器已弹错误提示；用户取消时静默处理
  }
}

/* ============ 重置密码 ============ */
async function resetPassword(u: RowUser) {
  try {
    const { value } = await ElMessageBox.prompt(
      `为「${u.displayName}」设置新密码（至少 8 位）：`,
      '重置密码',
      { inputType: 'password', inputPattern: /^.{8,}$/, inputErrorMessage: '密码至少 8 位', confirmButtonText: '重置', cancelButtonText: '取消' },
    )
    await adminApi.resetPassword(u.id, value)
    ElMessage.success('密码已重置，该用户需重新登录')
    await load()
  } catch (error: any) {
    // API 拦截器已弹错误提示；用户取消时静默处理
  }
}

/* ============ 删除用户 ============ */
async function removeUser(u: RowUser) {
  try {
    await ElMessageBox.confirm(
      `确认删除「${u.displayName}」？其独立数据库、模型配置和全部文件将被永久删除，不可恢复。\n\n如果只是账号到期，请使用「续费」而不是删除。`,
      '删除用户',
      { type: 'error', confirmButtonText: '永久删除', cancelButtonText: '取消', confirmButtonClass: 'el-button--danger' },
    )
    await adminApi.deleteUser(u.id)
    ElMessage.success('用户及数据已删除')
    await load()
  } catch (error: any) {
    // API 拦截器已弹错误提示；用户取消时静默处理
  }
}
</script>

<template>
  <div class="users-page">
    <PageHeader title="用户管理" subtitle="创建账号、设置到期时间与状态；每个用户数据独立。">
      <template #actions>
        <el-button :icon="Refresh" @click="load">刷新</el-button>
        <el-button type="primary" :icon="Plus" @click="router.push('/admin/users/create')">创建用户</el-button>
      </template>
    </PageHeader>

    <div class="stats">
      <div class="stat-card"><div class="stat-label">总用户</div><div class="stat-value">{{ overview.total }}</div></div>
      <div class="stat-card"><div class="stat-label">正常</div><div class="stat-value ok">{{ overview.active }}</div></div>
      <div class="stat-card"><div class="stat-label">已到期</div><div class="stat-value danger">{{ overview.expired }}</div></div>
      <div class="stat-card"><div class="stat-label">已停用</div><div class="stat-value muted">{{ overview.disabled }}</div></div>
    </div>

    <el-alert
      type="info"
      :closable="false"
      title="账号到期后不会删除任何数据：用户登录会被拒绝、已登录会话立即失效，续费后即可恢复使用。删除用户才会永久清除其独立数据库与文件。"
      class="tip"
    />

    <div class="table-wrap">
      <div class="table-toolbar">
        <el-input
          v-model="keyword"
          placeholder="搜索名称或用户 ID"
          clearable
          style="width: 260px"
          :prefix-icon="Search"
        />
        <span class="table-count">共 {{ filteredUsers.length }} 个用户</span>
      </div>
      <el-table :data="pagedUsers" v-loading="loading" style="width: 100%">
        <el-table-column label="用户" min-width="150">
          <template #default="{ row }">
            <div class="user-cell">
              <el-icon class="user-icon"><UserFilled /></el-icon>
              <div>
                <div class="user-name">{{ row.displayName }}</div>
              </div>
            </div>
          </template>
        </el-table-column>
        <el-table-column label="角色" width="90">
          <template #default="{ row }">
            <el-tag size="small" :type="row.role === 'user' ? 'info' : 'warning'">
              {{ row.role === 'user' ? '普通用户' : row.role === 'admin' ? '管理员' : '所有者' }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="状态" width="90">
          <template #default="{ row }">
            <el-tag size="small" :type="statusType(row)">{{ statusText(row) }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="到期时间" min-width="150" sortable :sort-method="(a, b) => a.expiresAt - b.expiresAt">
          <template #default="{ row }">
            <div>{{ fmtTime(row.expiresAt) }}</div>
            <div class="days" :class="{ danger: row.expired }">{{ daysLeft(row.expiresAt) }}</div>
          </template>
        </el-table-column>
        <el-table-column label="创建时间" width="130" sortable :sort-method="(a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()">
          <template #default="{ row }">{{ row.createdAt?.slice(0, 10) }}</template>
        </el-table-column>
        <el-table-column label="操作" width="380" fixed="right">
          <template #default="{ row }">
            <el-button link type="primary" @click="openDetail(row)">详情</el-button>
            <el-button link type="primary" @click="openRenew(row)">续费</el-button>
            <el-button link type="primary" @click="openEditExpiry(row)">改到期</el-button>
            <el-button link type="primary" @click="resetPassword(row)">重置密码</el-button>
            <el-button link type="warning" :disabled="row.role === 'owner'" @click="toggleStatus(row)">
              {{ row.status === 'active' ? '停用' : '启用' }}
            </el-button>
            <el-button link type="danger" :disabled="row.role === 'owner'" @click="removeUser(row)">删除</el-button>
          </template>
        </el-table-column>
      </el-table>
      <div v-if="!loading && filteredUsers.length === 0" class="empty">
        {{ keyword ? '没有匹配的用户' : '还没有用户，点击右上角「创建用户」开始。' }}
      </div>
      <div v-else class="table-pager">
        <el-pagination
          v-model:current-page="currentPage"
          v-model:page-size="pageSize"
          :total="filteredUsers.length"
          :page-sizes="[10, 20, 50]"
          layout="total, sizes, prev, pager, next"
          background
          small
        />
      </div>
    </div>

    <!-- 续费弹窗 -->
    <el-dialog append-to-body v-model="renewVisible" title="账号续费" width="420px" destroy-on-close>
      <div class="renew-target">为「{{ renewTarget?.displayName }}」选择延长时长</div>
      <el-select v-model="renewPlan" style="width: 100%">
        <el-option v-for="opt in durationOptions" :key="opt.value" :label="opt.label" :value="opt.value" />
      </el-select>
      <div class="dialog-hint">在现有到期时间上顺延；选择「永久」即永不过期。</div>
      <template #footer>
        <el-button @click="renewVisible = false">取消</el-button>
        <el-button type="primary" :loading="renewLoading" @click="submitRenew">确认续费</el-button>
      </template>
    </el-dialog>

    <!-- 改到期弹窗 -->
    <el-dialog append-to-body v-model="expiryVisible" title="修改到期时间" width="420px" destroy-on-close>
      <div class="renew-target">修改「{{ expiryTarget?.displayName }}」的到期时间</div>
      <el-select v-model="expiryPlan" style="width: 100%">
        <el-option v-for="opt in durationOptions" :key="opt.value" :label="opt.label" :value="opt.value" />
      </el-select>
      <div class="dialog-hint">从当前时间重新计算；选择「永久」即永不过期。</div>
      <template #footer>
        <el-button @click="expiryVisible = false">取消</el-button>
        <el-button type="primary" :loading="expiryLoading" @click="submitExpiry">确认修改</el-button>
      </template>
    </el-dialog>

    <!-- 用户详情 -->
    <el-drawer v-model="detailVisible" title="用户详情" size="420px" v-loading="detailLoading">
      <template v-if="detail">
        <div class="detail-row"><span>名称</span><strong>{{ detail.displayName }}</strong></div>
        <div class="detail-row"><span>角色</span><strong>{{ detail.role === 'owner' ? '超级管理员' : detail.role === 'admin' ? '管理员' : '普通用户' }}</strong></div>
        <div class="detail-row"><span>状态</span><strong>{{ statusText(detail) }}</strong></div>
        <div class="detail-row"><span>到期时间</span><strong>{{ fmtTime(detail.expiresAt) }}</strong></div>
        <div class="detail-row"><span>剩余时长</span><strong>{{ daysLeft(detail.expiresAt) }}</strong></div>
        <div class="detail-row"><span>创建时间</span><strong>{{ detail.createdAt }}</strong></div>
        <div class="detail-row"><span>用户 ID</span><code>{{ detail.id }}</code></div>
      </template>
      <div class="detail-note">用户数据独立存放；到期不删除，续费后恢复。</div>
    </el-drawer>
  </div>
</template>

<style scoped lang="scss">
.users-page { display: flex; flex-direction: column; gap: 18px; }
.stats { display: grid; grid-template-columns: repeat(4, 1fr); gap: 14px; }
.stat-card {
  padding: 16px 18px;
  border-radius: 12px;
  border: 1px solid $border-color;
  background: rgba(255, 255, 255, 0.02);
}
.stat-label { color: $text-secondary; font-size: 12px; }
.stat-value { color: $text-primary; font-size: 26px; font-weight: 600; margin-top: 6px; }
.stat-value.ok { color: $success-color; }
.stat-value.danger { color: $danger-color; }
.stat-value.muted { color: $text-disabled; }
.tip { border-radius: 10px; }
.table-wrap {
  padding: 6px;
  border-radius: 12px;
  border: 1px solid $border-color;
  background: rgba(255, 255, 255, 0.02);
}
.table-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $spacing-md;
  padding: 10px 10px 0;
}
.table-count { font-size: 12px; color: $text-secondary; }
.table-pager {
  display: flex;
  justify-content: flex-end;
  padding: 10px 10px;
}
.user-cell { display: flex; align-items: center; gap: 10px; }
.user-icon { font-size: 22px; color: $primary-color; }
.user-name { color: $text-primary; font-size: 13px; font-weight: 600; }
.user-account { color: $text-disabled; font-size: 11px; }
.days { color: $text-disabled; font-size: 11px; margin-top: 2px; }
.days.danger { color: $danger-color; }
.empty { padding: 40px; text-align: center; color: $text-disabled; font-size: 13px; }
.dialog-hint { color: $text-secondary; font-size: 12px; line-height: 1.6; margin-top: 10px; }
.renew-target { color: $text-primary; font-size: 13px; margin-bottom: 12px; }
.detail-row {
  display: flex; justify-content: space-between; align-items: center; gap: 12px;
  padding: 11px 0; border-bottom: 1px solid $border-color; font-size: 13px;
  span { color: $text-secondary; }
  strong { color: $text-primary; font-weight: 600; text-align: right; }
  code { color: $text-disabled; font-size: 11px; word-break: break-all; }
}
.detail-note { margin-top: 18px; padding: 12px; border-radius: 8px; background: rgba(var(--app-primary-rgb), 0.06); color: $text-secondary; font-size: 12px; line-height: 1.6; }
@media (max-width: 900px) { .stats { grid-template-columns: repeat(2, 1fr); } }
</style>
