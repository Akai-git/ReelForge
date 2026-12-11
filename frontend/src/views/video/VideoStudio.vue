<script setup lang="ts">
/**
 * 视频工坊：复刻 / 创作 / 漫剧三条链路共用同一个页面壳。
 *
 * 模式选择放在侧栏「视频工坊」的下拉子菜单里（和角色参考库一致），
 * 页面本身只根据 ?mode= 渲染对应链路，不再放第二套下拉，避免两个入口打架。
 */
import { computed } from 'vue'
import { useRoute } from 'vue-router'
import VideoClone from './VideoClone.vue'
import VideoCreate from './VideoCreate.vue'
import ComicStudio from '../comic/ComicStudio.vue'

type StudioMode = 'clone' | 'create' | 'comic'

const MODE_COMPONENTS: Record<StudioMode, any> = {
  clone: VideoClone,
  create: VideoCreate,
  comic: ComicStudio,
}

const route = useRoute()

const mode = computed<StudioMode>(() => {
  const value = String(route.query.mode || 'clone')
  return value === 'create' || value === 'comic' ? value : 'clone'
})
</script>

<template>
  <component :is="MODE_COMPONENTS[mode]" :key="mode" />
</template>
