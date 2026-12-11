/**
 * 视频创作页内合成人物上身图：商品图 → 服饰拆解 → 选人物 → 选动作 → 生成 → 直接选用。
 * 不要求用户先跳角色参考库，避免「生成完再回来重选」的断点。
 * 只对人物向分类展示（父组件控制），商品向分类仍走商品图直出。
 */
<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { MagicStick, User, Position } from '@element-plus/icons-vue'
import ModelSelect from '@/components/common/ModelSelect.vue'
import AvatarPickerDialog from '@/components/common/AvatarPickerDialog.vue'
import PosePickerDialog from '@/components/common/PosePickerDialog.vue'
import { useAppStore } from '@/stores'
import { modelsOfType } from '@/utils/modelSelect'
import { referenceApi } from '@/utils/api'
import { mediaUrl } from '@/utils/localMedia'

interface ProductImage {
  url: string
  reachable?: boolean
  suitable?: boolean
}

interface PickedAvatar {
  id: string
  name: string
  thumb: string
  url: string
  source: 'mine' | 'generated' | 'reference'
}

interface PickedPose {
  id: string
  code: string
  name: string
  categoryLabel: string
  thumb: string
  url: string
}

const props = withDefaults(defineProps<{
  productName?: string
  productCategory?: string
  productImages?: ProductImage[]
  /** 视频画幅对应的生成尺寸；不传按 2:3 竖图 */
  size?: string
}>(), {
  productName: '',
  productCategory: '',
  productImages: () => [],
  size: '1024x1536',
})

const emit = defineEmits<{
  generated: [payload: { materialId: string; url: string; name: string }]
}>()

const appStore = useAppStore()
const imageModelOptions = computed(() => modelsOfType(appStore.settings.models, 'image'))

const usableImages = computed(() => (props.productImages || []).filter(
  (img) => img && img.url && img.reachable !== false && img.suitable !== false,
))

const selectedImage = ref('')
const costumeUrl = ref('')
const character = ref<PickedAvatar | null>(null)
const pose = ref<PickedPose | null>(null)
const imageModelId = ref('')
const decomposing = ref(false)
const generating = ref(false)
const generatedUrl = ref('')
const generatedMaterialId = ref('')
const characterPickerVisible = ref(false)
const posePickerVisible = ref(false)

watch(usableImages, (list) => {
  if (!selectedImage.value || !list.some((img) => img.url === selectedImage.value)) {
    selectedImage.value = list[0]?.url || ''
  }
}, { immediate: true, deep: true })

const canGenerate = computed(() => !!costumeUrl.value && !!character.value && !!pose.value
  && imageModelOptions.value.length > 0
  && (imageModelOptions.value.length <= 1 || !!imageModelId.value)
  && !generating.value)

async function decompose() {
  if (!selectedImage.value) return ElMessage.warning('先选一张商品图')
  decomposing.value = true
  costumeUrl.value = ''
  try {
    const result: any = await referenceApi.decomposeByUrl({
      imageUrl: selectedImage.value,
      modelId: imageModelId.value || undefined,
      name: `${props.productName || '商品'} 服饰拆解`,
    })
    costumeUrl.value = String(result?.url || '')
    if (!costumeUrl.value) throw new Error('拆解结果没有图片地址')
    ElMessage.success('服饰已拆解，可以继续选人物和动作')
  } catch (error) {
    console.error(error)
    // API 拦截器已弹错误提示
  } finally {
    decomposing.value = false
  }
}

function pickCharacter(option: PickedAvatar) {
  character.value = option
}

function pickPose(item: PickedPose) {
  pose.value = item
}

async function generate() {
  if (!canGenerate.value) return
  generating.value = true
  generatedUrl.value = ''
  generatedMaterialId.value = ''
  try {
    const result: any = await referenceApi.compose({
      // 固定顺序：姿势 → 服饰 → 人物；后端会在提示词里再标一次图号
      references: [
        { kind: 'pose', url: pose.value!.url },
        { kind: 'costume', url: costumeUrl.value },
        { kind: 'character', url: character.value!.url },
      ],
      modelId: imageModelId.value || undefined,
      size: props.size,
    })
    generatedUrl.value = String(result?.url || '')
    generatedMaterialId.value = String(result?.materialId || '')
    if (!generatedUrl.value) throw new Error('生成结果没有图片地址')
    if (generatedMaterialId.value) {
      emit('generated', {
        materialId: generatedMaterialId.value,
        url: generatedUrl.value,
        name: `人物上身图 ${new Date().toLocaleString('zh-CN', { hour12: false })}`,
      })
    }
    ElMessage.success('人物上身图已生成，已设为本次人物图')
  } catch (error) {
    console.error(error)
    // API 拦截器已弹错误提示
  } finally {
    generating.value = false
  }
}
</script>

<template>
  <div class="compose-panel">
    <div class="compose-head">
      <span class="compose-badge">建议</span>
      <strong>先生成人物上身图</strong>
      <span class="compose-note">{{ productCategory || '当前分类' }} · 用商品图 + 动作 + 人物合成，再出片</span>
    </div>

    <div class="compose-steps">
      <div class="compose-step">
        <span class="step-no">1</span>
        <div class="step-body">
          <div class="step-title">选商品图</div>
          <div v-if="usableImages.length" class="product-thumbs">
            <button
              v-for="img in usableImages.slice(0, 4)"
              :key="img.url"
              type="button"
              class="product-thumb"
              :class="{ active: selectedImage === img.url }"
              @click="selectedImage = img.url"
            >
              <img :src="mediaUrl(img.url)" alt="商品图" />
            </button>
          </div>
          <p v-else class="step-empty">分析商品后才有可用商品图</p>
        </div>
      </div>

      <div class="compose-step">
        <span class="step-no">2</span>
        <div class="step-body">
          <div class="step-title">拆解服饰</div>
          <div class="step-row">
            <el-button size="small" :loading="decomposing" :disabled="!selectedImage" @click="decompose">
              <el-icon><MagicStick /></el-icon>{{ costumeUrl ? '重新拆解' : '拆解成白底服饰图' }}
            </el-button>
            <img v-if="costumeUrl" :src="mediaUrl(costumeUrl)" class="costume-thumb" alt="服饰拆解结果" />
            <span v-else class="step-empty">拆解后保留版型、颜色和面料</span>
          </div>
        </div>
      </div>

      <div class="compose-step">
        <span class="step-no">3</span>
        <div class="step-body">
          <div class="step-title">选人物</div>
          <div class="step-row">
            <el-button size="small" @click="characterPickerVisible = true">
              <el-icon><User /></el-icon>{{ character ? '更换人物' : '从角色参考库选择' }}
            </el-button>
            <template v-if="character">
              <img :src="mediaUrl(character.thumb || character.url)" class="picked-thumb" alt="人物参考" />
              <span class="picked-name">{{ character.name }}</span>
            </template>
            <span v-else class="step-empty">只取五官与发型，不复制参考图动作</span>
          </div>
        </div>
      </div>

      <div class="compose-step">
        <span class="step-no">4</span>
        <div class="step-body">
          <div class="step-title">选动作</div>
          <div class="step-row">
            <el-button size="small" @click="posePickerVisible = true">
              <el-icon><Position /></el-icon>{{ pose ? '更换动作' : '选择姿势参考' }}
            </el-button>
            <template v-if="pose">
              <img :src="mediaUrl(pose.thumb || pose.url)" class="picked-thumb" alt="动作参考" />
              <span class="picked-name">{{ pose.name }}</span>
            </template>
            <span v-else class="step-empty">只取动作与视角，不复制人偶线条</span>
          </div>
        </div>
      </div>
    </div>

    <div class="compose-foot">
      <div class="compose-model">
        <span class="foot-label">图片模型</span>
        <ModelSelect v-model="imageModelId" type="image" size="small" />
      </div>
      <el-button type="primary" :loading="generating" :disabled="!canGenerate" @click="generate">
        {{ generating ? '生成中…' : '生成人物上身图' }}
      </el-button>
    </div>

    <div v-if="generatedUrl" class="compose-result">
      <img :src="mediaUrl(generatedUrl)" alt="人物上身图" />
      <div class="result-copy">
        <strong>已设为本次人物图</strong>
        <span>下一步预览生成时，视频会以这张图为人物首帧。</span>
      </div>
    </div>

    <AvatarPickerDialog
      v-model="characterPickerVisible"
      tab="reference"
      @pick="pickCharacter"
    />
    <PosePickerDialog
      v-model="posePickerVisible"
      @pick="pickPose"
    />
  </div>
</template>

<style scoped lang="scss">
@use '@/styles/variables' as *;

.compose-panel {
  margin-top: $spacing-md;
  border: 1px solid rgba($primary-color, 0.22);
  border-radius: 10px;
  padding: $spacing-md;
  background: linear-gradient(180deg, rgba($primary-color, 0.045), transparent 80%);
}
.compose-head { display: flex; align-items: baseline; flex-wrap: wrap; gap: 7px; margin-bottom: $spacing-sm;
  strong { font-size: $font-size-sm; color: $text-primary; } }
.compose-badge { font-size: 10px; color: $primary-color; border: 1px solid rgba($primary-color, 0.35); border-radius: 999px; padding: 1px 6px; }
.compose-note { font-size: 10px; color: $text-disabled; line-height: 1.5; }
.compose-steps { display: flex; flex-direction: column; gap: 2px; }
.compose-step { display: flex; gap: $spacing-sm; padding: 8px 0; border-top: 1px solid rgba($border-color, 0.7); }
.step-no { flex-shrink: 0; width: 18px; height: 18px; border-radius: 50%; display: grid; place-items: center;
  font-size: 10px; color: $primary-color; background: rgba($primary-color, 0.1); }
.step-body { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 6px; }
.step-title { font-size: 11px; color: $text-secondary; }
.step-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
.step-empty { font-size: 10px; color: $text-disabled; line-height: 1.5; }
.product-thumbs { display: flex; gap: 6px; flex-wrap: wrap; }
.product-thumb { width: 46px; height: 46px; padding: 0; border: 1px solid $border-color; border-radius: 6px; overflow: hidden; background: #fff; cursor: pointer;
  img { width: 100%; height: 100%; object-fit: cover; display: block; }
  &.active { border-color: $primary-color; box-shadow: 0 0 0 1px $primary-color; } }
.costume-thumb, .picked-thumb { width: 38px; height: 50px; object-fit: contain; border: 1px solid $border-color; border-radius: 5px; background: #fff; }
.picked-name { font-size: 10px; color: $text-secondary; max-width: 160px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.compose-foot { display: flex; align-items: flex-end; justify-content: space-between; gap: $spacing-sm; flex-wrap: wrap; margin-top: $spacing-sm; padding-top: $spacing-sm; border-top: 1px solid rgba($border-color, 0.7); }
.compose-model { min-width: 220px; flex: 1; display: flex; flex-direction: column; gap: 4px; }
.foot-label { font-size: 10px; color: $text-disabled; }
.compose-result { display: flex; gap: $spacing-sm; align-items: center; margin-top: $spacing-sm; padding-top: $spacing-sm; border-top: 1px solid rgba($border-color, 0.7);
  img { width: 64px; height: 86px; object-fit: cover; border-radius: 6px; border: 1px solid $border-color; }
  .result-copy { display: flex; flex-direction: column; gap: 2px; strong { font-size: 11px; color: $text-primary; } span { font-size: 10px; color: $text-disabled; } } }
</style>
