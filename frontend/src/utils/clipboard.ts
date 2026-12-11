import { h } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'

/**
 * 复制文本的统一实现。
 *
 * 背景：管理端/客户端常被用 `http://服务器IP:端口` 打开，这不是浏览器的「安全上下文」，
 * 此时 `navigator.clipboard` 可能压根不存在或直接抛错，所以必须有一条降级路径。
 *
 * 顺序：
 *   1. 安全上下文（https / localhost）→ navigator.clipboard
 *   2. 其余情况同步走 document.execCommand('copy')（老接口在 http 页面可用）
 *
 * 注意：不安全上下文下不能先 await 再降级——await 之后浏览器认为「用户手势」已过期，
 * execCommand 会返回 false，所以这里直接同步调用 legacyCopy。
 */
export async function copyText(text: string): Promise<boolean> {
  if (!window.isSecureContext || !navigator.clipboard?.writeText) return legacyCopy(text)
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    return legacyCopy(text)
  }
}

/** 老接口兜底：造一个屏幕外的 textarea，选中后 execCommand('copy') */
export function legacyCopy(text: string): boolean {
  try {
    const area = document.createElement('textarea')
    area.value = text
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.top = '-1000px'
    area.style.opacity = '0'
    document.body.appendChild(area)
    area.select()
    area.setSelectionRange(0, text.length)
    const ok = document.execCommand('copy')
    document.body.removeChild(area)
    return ok
  } catch {
    return false
  }
}

/** 两条路都失败时：弹窗里给只读 textarea 并自动全选，用户按 Ctrl/⌘+C 即可 */
export function showCopyFallback(text: string, title = '复制失败，请手动复制'): void {
  void ElMessageBox.alert(
    h('div', {}, [
      h('p', { style: 'margin: 0 0 8px; font-size: 12px; color: var(--el-text-color-secondary)' },
        '浏览器不允许本页直接写剪贴板（http 页面限制）。下面内容已自动全选，按 Ctrl+C（macOS 为 ⌘+C）复制即可。'),
      h('textarea', {
        value: text,
        readonly: true,
        rows: Math.min(14, Math.max(6, text.split('\n').length + 1)),
        spellcheck: false,
        style: 'width: 100%; box-sizing: border-box; font-family: ui-monospace, Menlo, Consolas, monospace; font-size: 12px; line-height: 1.6; padding: 8px; border-radius: 6px; border: 1px solid var(--el-border-color); background: var(--el-fill-color-light); color: var(--el-text-color-primary); resize: vertical',
        onVnodeMounted: (vnode: any) => {
          const el = vnode.el as HTMLTextAreaElement | null
          if (!el) return
          el.focus()
          el.select()
        },
      }),
    ]),
    title,
    { confirmButtonText: '关闭' },
  )
}

/**
 * 复制并给反馈：成功 toast，失败弹可选中文本，避免「点了复制却什么都没发生」。
 * @returns 是否真的写进了剪贴板
 */
export async function copyWithFeedback(text: string, tip = '已复制', title?: string): Promise<boolean> {
  if (!text) {
    ElMessage.warning('没有可复制的内容')
    return false
  }
  if (await copyText(text)) {
    ElMessage.success(tip)
    return true
  }
  showCopyFallback(text, title)
  return false
}
