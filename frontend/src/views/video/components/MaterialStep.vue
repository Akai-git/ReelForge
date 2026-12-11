<script setup lang="ts">
import { computed } from 'vue'
import { Connection } from '@element-plus/icons-vue'
import MediaPicker from '@/components/common/MediaPicker.vue'
import CharacterComposePanel from './CharacterComposePanel.vue'
import { categoryProfileOf, type ProductVideoMode } from '@/utils/categories'
import { mediaUrl } from '@/utils/localMedia'
import { isSafeHttpUrl } from '@/utils/helpers'
import type { VideoCreateInput } from '@/types'

const props = defineProps<{
  linkForm: { productUrl: string; platform: NonNullable<VideoCreateInput['platform']> }
  productName?: string
  productCategory?: string
  productImageUrl?: string
  /** 一级分类对应的创作方式：人物向 / 商品向 / 其他 */
  videoMode?: ProductVideoMode
  productImages?: Array<{ url: string; reachable?: boolean; suitable?: boolean }>
}>()

const avatarFile = defineModel<File | null>('avatarFile', { default: null })
const avatarMaterialId = defineModel<string>('avatarMaterialId', { default: '' })
const voiceFile = defineModel<File | null>('voiceFile', { default: null })
const voiceId = defineModel<string>('voiceId', { default: '' })
const ttsText = defineModel<string>('ttsText', { default: '' })
const addSubtitle = defineModel<boolean>('addSubtitle', { default: true })
/** 音色克隆模型：在这里选中 Kokoro / 上传音色时也自动上传样音，和规格卡保持同一套行为 */
const cloneModelId = defineModel<string>('cloneModelId', { default: '' })

const emit = defineEmits<{
  prev: []
  next: []
  'character-generated': [payload: { materialId: string; url: string; name: string }]
}>()

/** 出片条件：人物图与音色必须二选一已有，素材库有货不算 */
const hasAvatar = computed(() => !!(avatarFile.value || avatarMaterialId.value))
const hasVoice = computed(() => !!(voiceFile.value || voiceId.value))
const flow = computed(() => categoryProfileOf(props.productCategory))
const isProductMode = computed(() => props.videoMode === 'product')
const hasProductFrame = computed(() => !!props.productImageUrl)
const avatarRequired = computed(() => props.videoMode === 'character')
const productRequired = computed(() => props.videoMode === 'product')
</script>

<template>
  <div class="material-split">
    <el-card shadow="never" class="panel picker-card">
      <template #header>
        <div class="panel-head">
          <span class="panel-index">02.1</span><h3>形象与音色</h3>
          <span class="panel-head-note">按分类选画面来源，可在此合成人物图</span>
        </div>
      </template>

      <div class="flow-banner" :class="{ product: isProductMode }">
        <span class="flow-cat">{{ productCategory || '未选一级分类' }}</span>
        <span class="flow-hint">{{ flow.hint }}</span>
      </div>

      <div v-if="isProductMode" class="product-frame-card">
        <div class="frame-copy">
          <strong>商品图直出</strong>
          <span>用核验通过的商品图做首帧，人物图可不选。</span>
        </div>
        <img v-if="productImageUrl" :src="mediaUrl(productImageUrl)" class="frame-thumb" alt="商品首帧" />
        <span v-else class="frame-empty">还没有可用商品图，回第一步核验商品</span>
      </div>

      <MediaPicker
        v-model:avatar-file="avatarFile"
        v-model:avatar-material-id="avatarMaterialId"
        v-model:voice-file="voiceFile"
        v-model:voice-id="voiceId"
        v-model:clone-model-id="cloneModelId"
        v-model:tts-text="ttsText"
        v-model:add-subtitle="addSubtitle"
      />

      <!-- 人物向/其他分类：服装拆解 + 人物 + 动作 都在本页完成，不用跳角色参考库 -->
      <CharacterComposePanel
        v-if="!isProductMode"
        :product-name="productName"
        :product-category="productCategory"
        :product-images="productImages"
        @generated="emit('character-generated', $event)"
      />
    </el-card>

    <!-- 右栏：本步还差什么，一眼能看出能不能进下一步 -->
    <aside class="material-side">
      <el-card shadow="never" class="panel">
        <template #header>
          <div class="panel-head"><span class="panel-index">02.2</span><h3>出片条件</h3></div>
        </template>
        <ul class="ready-list">
          <li v-if="!isProductMode" :class="{ done: hasAvatar }">
            <span class="status-dot" :class="hasAvatar ? 'ok' : (avatarRequired ? 'warn' : '')" />
            <span class="ready-label">人物图片</span>
            <span class="ready-value">{{ hasAvatar ? '已选' : (avatarRequired ? '必选' : '可选') }}</span>
          </li>
          <li v-if="isProductMode || videoMode === 'optional'" :class="{ done: hasProductFrame }">
            <span class="status-dot" :class="hasProductFrame ? 'ok' : (productRequired ? 'warn' : '')" />
            <span class="ready-label">商品首帧图</span>
            <span class="ready-value">{{ hasProductFrame ? '已选' : (productRequired ? '必选' : '可选') }}</span>
          </li>
          <li :class="{ done: hasVoice }">
            <span class="status-dot" :class="hasVoice ? 'ok' : 'warn'" />
            <span class="ready-label">音色</span>
            <span class="ready-value">{{ hasVoice ? '已选' : '必选' }}</span>
          </li>
          <li :class="{ done: addSubtitle }">
            <span class="status-dot" :class="addSubtitle ? 'ok' : ''" />
            <span class="ready-label">字幕生成</span>
            <span class="ready-value">{{ addSubtitle ? '开' : '关' }}</span>
          </li>
          <!-- 配音与画面来源写清楚：这两项由所选模型决定，不需要在这页再选一个模型 -->
          <li class="done">
            <span class="status-dot ok" />
            <span class="ready-label">配音来源</span>
            <span class="ready-value">视频模型自带 + 所选音色</span>
          </li>
          <li class="done">
            <span class="status-dot ok" />
            <span class="ready-label">画面来源</span>
            <span class="ready-value">{{ isProductMode ? '商品图直出（首帧）' : '人物图 / 人物上身图' }}</span>
          </li>
        </ul>
        <p class="ready-note">模型在第一步选；人物向分类可先合成人物图。</p>
        <div class="material-meta">
          <span class="mat-label">商品素材</span>
          <el-link v-if="linkForm.productUrl && isSafeHttpUrl(linkForm.productUrl)" :href="linkForm.productUrl" target="_blank" rel="noopener noreferrer" type="primary">{{ linkForm.productUrl }}</el-link>
          <span v-else class="material-empty">还没有商品链接，回第一步粘贴后重新核验</span>
        </div>
        <p class="material-tip">{{ isProductMode ? '首帧用商品图，分镜与封面用勾选过的商品图。' : '人物图作首帧，分镜与封面用勾选过的商品图。' }}</p>
      </el-card>
    </aside>

    <div class="step-footer">
      <el-button @click="emit('prev')"><el-icon><Connection /></el-icon>上一步</el-button>
      <el-button type="primary" @click="emit('next')">下一步：预览生成<el-icon><Connection /></el-icon></el-button>
    </div>
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

/* 工作区（选素材）+ 右栏（还差什么）：两列，底部操作条横跨 */
.material-split {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 264px;
  gap: $spacing-md;
  align-items: start;
}
.material-side { position: sticky; top: $spacing-md; }
.picker-card { min-width: 0; }

/* 分类提示条：让用户清楚这条片子为什么走人物图或商品图直出 */
.flow-banner {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  margin-bottom: $spacing-sm; padding: 8px 10px;
  border: 1px solid rgba($primary-color, 0.25); border-radius: 8px;
  background: rgba($primary-color, 0.05);
  &.product { border-color: rgba($warning-color, 0.3); background: rgba($warning-color, 0.06); }
}
.flow-cat {
  flex-shrink: 0; font-size: 11px; color: $primary-color;
  border-radius: 999px; padding: 1px 8px; background: #fff; border: 1px solid currentColor;
}
.flow-hint { font-size: 11px; color: $text-secondary; line-height: 1.5; }
.product-frame-card {
  display: flex; align-items: center; gap: $spacing-sm;
  margin-bottom: $spacing-sm; padding: 9px 10px;
  border: 1px dashed $border-color; border-radius: 8px;
  .frame-copy { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px;
    strong { font-size: 11px; color: $text-primary; } span { font-size: 10px; color: $text-disabled; line-height: 1.5; } }
  .frame-thumb { width: 44px; height: 56px; object-fit: cover; border-radius: 5px; border: 1px solid $border-color; }
  .frame-empty { flex-shrink: 0; font-size: 10px; color: $warning-color; }
}

.ready-list { list-style: none; margin: 0 0 $spacing-md; padding: 0;
  display: flex; flex-direction: column;
  li { display: flex; align-items: center; gap: $spacing-sm; padding: 7px 0;
    border-bottom: 1px solid $border-color;
    &:last-child { border-bottom: none; } }
}
.ready-label { font-size: $font-size-sm; color: $text-secondary; }
.ready-note { margin: $spacing-sm 0 0; font-size: $font-size-xs; color: $text-disabled; line-height: 1.6; }
.ready-value { margin-left: auto; font-size: $font-size-xs; color: $text-disabled; font-variant-numeric: tabular-nums; }
li.done .ready-label { color: $text-primary; }
li.done .ready-note { margin: $spacing-sm 0 0; font-size: $font-size-xs; color: $text-disabled; line-height: 1.6; }
.ready-value { color: $text-secondary; }

.material-meta { display: flex; flex-direction: column; gap: 4px;
  font-size: $font-size-xs; color: $text-secondary; padding-top: $spacing-sm; border-top: 1px solid $border-color;
  .el-link { font-size: $font-size-xs; word-break: break-all; } }
.mat-label { color: $text-disabled; }
.material-empty { color: $text-disabled; line-height: 1.5; }
.material-tip { margin: $spacing-sm 0 0; font-size: 10px; line-height: 1.6; color: $text-disabled; }

.step-footer { grid-column: 1 / -1; display: flex; align-items: center; justify-content: space-between; gap: $spacing-sm;
  margin-top: $spacing-sm; padding-top: $spacing-md; border-top: 1px solid $border-color; }
.step-footer .el-button { flex-shrink: 0; }

@media (max-width: 1180px) {
  .material-split { grid-template-columns: 1fr; }
  .material-side { position: static; }
}
</style>
