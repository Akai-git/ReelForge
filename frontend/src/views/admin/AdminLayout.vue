<script setup lang="ts">
/** 管理后台独立外壳：不加载客户端侧边栏和顶栏 */
import { onMounted, ref } from 'vue'
import { useRouter } from 'vue-router'
import { useAuthStore, useTaskStore } from '@/stores'
import { adminApi } from '@/utils/api'
import ErrorBoundary from '@/components/common/ErrorBoundary.vue'

const router = useRouter()
const auth = useAuthStore()
const taskStore = useTaskStore()
const upstreamUpdates = ref(0)

// 导航红点：只做一次轻量查询，不触发 GitHub 请求
onMounted(() => {
  adminApi.getUpstream().then((data) => {
    upstreamUpdates.value = data.summary.updates
  }).catch(() => { /* 查询失败不影响后台其他页面 */ })
})

// 静态托管下按当前主机推导客户端地址（7788 端口），避免写死 127.0.0.1
const clientUrl = import.meta.env.VITE_CLIENT_URL || `${location.protocol}//${location.hostname}:7788`

function backToClient() {
  window.location.href = clientUrl
}

function logout() {
  void auth.logout()
  taskStore.disconnectWebSocket()
  void router.replace('/login')
}
</script>

<template>
  <div class="admin-shell">
    <div class="admin-bg" />
    <header class="admin-header">
      <div class="admin-brand">
        <div class="brand-mark"><img src="/brand/mark.png" alt="ReelForge" /></div>
        <div class="brand-text">
          <div class="brand-name">ReelForge 管理后台</div>
          <div class="brand-sub">用户与授权管理 · 独立访问入口</div>
        </div>
      </div>
      <nav class="admin-nav">
        <router-link to="/admin/users" class="nav-link" active-class="active">用户管理</router-link>
        <router-link to="/admin/settings" class="nav-link" active-class="active">平台配置</router-link>
        <router-link to="/admin/upstream" class="nav-link" active-class="active">
          开源项目更新
          <span v-if="upstreamUpdates > 0" class="nav-badge">{{ upstreamUpdates }}</span>
        </router-link>
      </nav>
      <div class="admin-actions">
        <button class="ghost-btn" @click="backToClient">返回客户端</button>
        <button class="ghost-btn" @click="logout">退出登录</button>
      </div>
    </header>
    <main class="admin-main">
      <router-view v-slot="{ Component }">
        <ErrorBoundary :key="$route.fullPath">
          <component :is="Component" />
        </ErrorBoundary>
      </router-view>
    </main>
  </div>
</template>

<style scoped lang="scss">
.admin-shell {
  min-height: 100vh;
  position: relative;
  overflow: hidden;
}
.admin-bg {
  position: absolute;
  inset: 0;
  background: var(--app-bg);
}
.admin-header {
  position: relative;
  z-index: 1;
  height: 64px;
  padding: 0 28px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  border-bottom: 1px solid var(--app-border);
  background: var(--app-header-bg);
}
.admin-brand {
  display: flex;
  align-items: center;
  gap: 12px;
}
.brand-mark {
  width: 34px;
  height: 34px;
  flex-shrink: 0;
  border-radius: 10px;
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
  font-size: 15px;
  font-weight: 600;
}
.brand-sub {
  color: var(--app-text-secondary);
  font-size: 11px;
  margin-top: 2px;
}
.admin-nav {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
  margin-right: 18px;
}
.nav-link {
  padding: 7px 14px;
  border-radius: 8px;
  color: var(--app-text-secondary);
  font-size: 12px;
  text-decoration: none;
  transition: all 0.2s;
  &:hover {
    color: var(--app-text-primary);
    background: rgba(79, 140, 255, 0.1);
  }
  &.active {
    color: var(--app-text-inverse);
    background: rgba(var(--app-primary-rgb), 0.28);
  }
}
.nav-badge {
  display: inline-block;
  margin-left: 6px;
  min-width: 16px;
  padding: 0 4px;
  border-radius: 8px;
  font-size: 10px;
  line-height: 16px;
  text-align: center;
  color: #fff;
  background: #e08b1b;
}
.admin-actions {
  display: flex;
  gap: 10px;
}
.ghost-btn {
  padding: 7px 14px;
  border-radius: 8px;
  border: 1px solid var(--app-border);
  background: rgba(255, 255, 255, 0.03);
  color: var(--app-text-secondary);
  font-size: 12px;
  cursor: pointer;
  transition: all 0.2s;
  &:hover {
    color: var(--app-text-primary);
    border-color: var(--app-border);
    background: rgba(79, 140, 255, 0.1);
  }
}
.admin-main {
  position: relative;
  z-index: 1;
  max-width: 1240px;
  margin: 0 auto;
  padding: 28px 24px 60px;
}
</style>
