import { ImageGenerationError, validateReferenceFile } from './generation';
import { ACCESSORIES_KEY } from './platform-settings';
import type { ImageConfig } from './generation';

/**
 * 服装拆解走平台后端 /api/reference/decompose：
 * 后端根据「保留配饰 / 仅服装本体」切换提示词，并用平台已配置的图片模型出图。
 */
export async function extractCostume(
  _config: ImageConfig,
  file: File,
  signal: AbortSignal,
  fetcher: typeof fetch = fetch,
): Promise<File> {
  await validateReferenceFile(file, 'costume');
  signal.throwIfAborted();

  const form = new FormData();
  form.set('file', file, file.name || 'costume.png');
  form.set('modelId', localStorage.getItem('opc-model-id') || '');
  form.set('accessories', localStorage.getItem(ACCESSORIES_KEY) === 'remove' ? 'remove' : 'keep');

  const response = await fetcher('/api/reference/decompose', {
    method: 'POST',
    signal,
    credentials: 'include',
    body: form,
  });
  const payload: any = await response.json().catch(() => null);
  if (response.status === 401) {
    window.location.assign('/login?redirect=/pose-costume/');
    throw new ImageGenerationError('providerFailed', '登录已失效');
  }
  if (!response.ok || payload?.code !== 200) {
    const message = String(payload?.message || `HTTP ${response.status}`);
    throw new ImageGenerationError('providerFailed', message.slice(0, 350));
  }
  const source = String(payload?.data?.url || '');
  if (!source) throw new ImageGenerationError('invalidResult');

  signal.throwIfAborted();
  const imageResponse = await fetcher(new URL(source, window.location.origin).href, {
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
  });
  if (!imageResponse.ok) throw new ImageGenerationError('invalidResult');
  const blob = await imageResponse.blob();
  const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[blob.type];
  if (!extension) throw new ImageGenerationError('invalidResult');
  const extracted = new File([blob], `costume-extracted.${extension}`, { type: blob.type });
  await validateReferenceFile(extracted, 'costume');
  signal.throwIfAborted();
  return extracted;
}
