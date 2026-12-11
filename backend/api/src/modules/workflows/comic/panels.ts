import { callLlm } from '../../ai/index.js'
import { resolveModel } from '../../ai/index.js'
import type { ComicJobInput, Episode, Scene, CharacterInfo } from './script.js'

/**
 * 漫画面板生成系统提示词
 * 参照 ArcReel 的分镜→画面生成链路
 */
const PANEL_SYSTEM = `你是漫画分镜画师。根据画面描述生成漫画面板的提示词。
只输出 JSON：
{
  "panels": [
    {
      "sceneId": "S01",
      "panelType": "wide" | "medium" | "closeup" | "expression",
      "visualPrompt": "漫画面板的画面描述（中文，具体场景/人物/表情/动作）",
      "cameraAngle": "俯视" | "仰视" | "平视" | "特写"
    }
  ]
}

规则：
1) wide=全景，medium=中景，closeup=近景，expression=表情特写
2) 画面描述用中文，包含人物数量、表情、动作、背景
3) 每个面板独立生成，互不影响`

export interface PanelInfo {
  sceneId: string
  panelType: 'wide' | 'medium' | 'closeup' | 'expression'
  visualPrompt: string
  cameraAngle: string
}

/**
 * Step 3: 分镜细化 → 漫画面板提示词
 * 参照 ArcReel 的分镜→画面生成链路
 *
 * characters 必须传进来：角色一致性是漫剧的核心卖点，上一版把 `generateCharacters`
 * 的结果算出来就丢了（花了 LLM 额度却没用），面板提示词里没有角色外观描述，
 * 于是同一角色在相邻镜头里长相不一致。这里把每个分镜的出场角色外观注入 prompt。
 */
export async function generatePanels(
  input: ComicJobInput,
  episodes: Episode[],
  characters: CharacterInfo[] = [],
): Promise<PanelInfo[]> {
  // 收集所有分镜
  const allScenes: { scene: Scene; episodeIdx: number }[] = []
  episodes.forEach((ep, epIdx) => {
    ep.scenes.forEach((scene) => {
      allScenes.push({ scene, episodeIdx: epIdx })
    })
  })

  /** 角色名 → 稳定外观描述（visualPrompt 优先，没写就退回 appearance） */
  const lookOf = (name: string): string => {
    const hit = characters.find((c) => c.name === name)
    return String(hit?.visualPrompt || hit?.appearance || '').trim()
  }
  const castOf = (scene: Scene): string => scene.characters
    .map((name) => (lookOf(name) ? `${name}（${lookOf(name)}）` : name))
    .join('、')

  // 提前校验模型可用（callLlm 内部也会 resolve，这里是为了在拼 prompt 前就失败）
  resolveModel('llm', input.modelId)
  const ratioHint = String(input.ratio || '').startsWith('9:16')
    ? '竖屏 9:16：主体居中偏下，上方留标题、下方留字幕安全区'
    : String(input.ratio || '').startsWith('16:9')
      ? '横屏 16:9：主体居左或居中，右侧留信息区'
      : String(input.ratio || '').startsWith('3:4')
        ? '竖屏 3:4：主体居中，四周留安全边'
        : ''
  const text = await callLlm({
    type: 'llm',
    modelId: input.modelId,
    system: PANEL_SYSTEM,
    prompt: `为以下分镜生成漫画面板提示词：\n${allScenes.map((s) => {
      const body = s.scene.visualPrompt || s.scene.dialogue || s.scene.narration || ''
      const cast = castOf(s.scene)
      return `分镜 ${s.episodeIdx + 1}-${s.scene.order}：${body}${cast ? `\n  出场角色：${cast}` : ''}`
    }).join('\n')}\n\n要求：\n- 每个分镜生成对应的漫画面板提示词\n- 画面描述用中文\n- 标注镜头类型（wide/medium/closeup/expression）${ratioHint ? `\n- 画面比例与构图：${ratioHint}` : ''}${characters.length ? '\n- 出场角色的外观必须与给定的角色视觉提示词保持一致，不要自行改变发型/服饰/年龄' : ''}`,
    json: true,
  })

  try {
    return JSON.parse(text).panels || []
  } catch {
    // 如果 LLM 失败，用启发式规则生成面板提示词
    return allScenes.map((s) => {
      const scene = s.scene
      let panelType: PanelInfo['panelType'] = 'medium'
      if (scene.type === 'action') panelType = 'wide'
      else if (!scene.dialogue && !scene.narration) panelType = 'expression'
      else if (scene.characters.length > 2) panelType = 'wide'

      const base = scene.visualPrompt || scene.dialogue || scene.narration || `角色${scene.characters[0] || '未知'}的场景`
      // 兜底路径同样要带上角色外观，否则「LLM 挂了」的那一批片角色全不一致
      const cast = castOf(scene)
      return {
        sceneId: scene.sceneId,
        panelType,
        visualPrompt: cast ? `${base}。出场角色：${cast}` : base,
        cameraAngle: '平视',
      }
    })
  }
}
