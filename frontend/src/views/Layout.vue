<script setup lang="ts">
import { computed, onMounted, onUnmounted } from 'vue'
import { useAppStore } from '@/stores'
import Sidebar from '@/components/layout/Sidebar.vue'
import Header from '@/components/layout/Header.vue'
import ErrorBoundary from '@/components/common/ErrorBoundary.vue'

const appStore = useAppStore()

const isCollapsed = computed(() => appStore.sidebarCollapsed)
const isMobile = computed(() => appStore.isMobile)

function syncViewport() {
  appStore.setMobile(window.innerWidth <= 900)
}

onMounted(() => {
  syncViewport()
  window.addEventListener('resize', syncViewport)
})

onUnmounted(() => {
  window.removeEventListener('resize', syncViewport)
})
</script>

<template>
  <div class="layout">
    <Sidebar />
    <div
      v-if="isMobile && !isCollapsed"
      class="mobile-mask"
      @click="appStore.setSidebarCollapsed(true)"
    />
    <Header :mobile="isMobile" />
    <main class="main" :class="{ mobile: isMobile }">
      <router-view v-slot="{ Component }">
        <transition name="fade" mode="out-in">
          <ErrorBoundary :key="$route.fullPath">
            <component :is="Component" />
          </ErrorBoundary>
        </transition>
      </router-view>
    </main>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.layout {
  min-height: 100vh;
  position: relative;
}

.mobile-mask {
  position: fixed;
  inset: 0;
  background: rgba(2, 4, 9, 0.66);
  backdrop-filter: blur(2px);
  z-index: 1250;
}

.main {
  margin-left: $sidebar-width;
  padding: $spacing-lg;
  padding-top: calc(#{$header-height} + #{$spacing-lg});
  min-height: 100vh;
  position: relative;
  z-index: 1;
  transition: margin-left $transition-normal;
}

.main.mobile {
  margin-left: 0;
  padding: $spacing-md;
  padding-top: calc(#{$header-height} + #{$spacing-md});
}
</style>
