/** 内嵌版设置：图片模型直接选本平台的 image 模型，不再让用户输入第三方 Key。 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Settings, X } from 'lucide-react';
import { Modal } from './ui';
import { generationCopy } from './generation-copy';
import type { Lang } from './types';

export const MODEL_KEY = 'opc-model-id';
export const ACCESSORIES_KEY = 'opc-accessories';

export interface ImageModel {
  id: string;
  name: string;
  provider: string;
  modelName: string;
  apiUrl: string;
  /** 后端判定该模型能否吃参考图；未返回时按「能」处理，兼容旧接口 */
  supportsReference?: boolean;
  /** 后端判定是否在严格三图白名单内；未返回时按「能」处理，兼容旧接口 */
  strictImageModel?: boolean;
}

/** 模型列表的唯一入口：设置弹窗与页头选择器共用，避免两处口径不一致 */
export async function fetchImageModels(): Promise<ImageModel[]> {
  const response = await fetch('/api/settings/models', { credentials: 'include' });
  const payload: any = await response.json().catch(() => null);
  if (response.status === 401) {
    window.location.assign('/login?redirect=/pose-costume/');
    throw Error('登录已失效');
  }
  if (!response.ok || payload?.code !== 200) throw Error(payload?.message || '模型列表获取失败');
  const images: ImageModel[] = (payload.data || []).filter(
    (model: any) => model?.type === 'image' && model?.isEnabled !== false && String(model?.apiUrl || '').trim(),
  );
  // 本页固定三张参考图（姿势 / 服饰 / 人物）且依赖数组顺序，只列严格白名单内的模型；
  // 其他模型即使能出图，也无法稳定按图1/图2/图3绑定，选了必然出错。
  const usable = images.filter((model) => model.strictImageModel !== false && model.supportsReference !== false);
  if (images.length && !usable.length) {
    throw Error(
      '已配置的图片模型都不在严格白名单内。请到「设置 → 模型配置」改用：'
        + '阿里云百炼 / 千问 AI 平台的 qwen-image-3.0 / qwen-image-2.1 / wan2.7-image，'
        + '或火山方舟的 doubao-seedream-5.5 / 5.0 / 4.0。',
    );
  }
  return usable;
}

const modelCopy = {
  zh: {
    label: '图片模型',
    choose: '选择模型',
    empty: '配置图片模型',
    loading: '读取模型…',
    count: '个模型',
    openSettings: '打开平台设置',
  },
  en: {
    label: 'Image model',
    choose: 'Choose model',
    empty: 'Set up model',
    loading: 'Loading…',
    count: 'models',
    openSettings: 'Open platform settings',
  },
};

export function PlatformSettingsButton({
  lang,
  ready,
  onClick,
}: {
  lang: Lang;
  ready: boolean;
  onClick: () => void;
}) {
  return (
    <button
      className={`image-settings-button icon-button ${ready ? 'configured' : ''}`}
      aria-label={generationCopy[lang].settings}
      title={generationCopy[lang].settings}
      onClick={onClick}
    >
      <Settings size={18} />
      {ready && <span className="settings-ready-dot" />}
    </button>
  );
}

/**
 * 页头直接选模型：配了多个模型时不用再开弹窗，切一下就能换。
 * 选择写进 localStorage（MODEL_KEY），拆解与生图都读同一个值。
 */
export function StudioModelPicker({
  lang,
  onOpenSettings,
  onChange,
}: {
  lang: Lang;
  onOpenSettings: () => void;
  onChange?: (id: string, name: string) => void;
}) {
  const c = modelCopy[lang];
  const [models, setModels] = useState<ImageModel[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState(() => localStorage.getItem(MODEL_KEY) || '');
  // 父级传进来的回调每次渲染都是新函数，用 ref 固定住，避免 load 依赖变化导致无限刷新
  const onChangeRef = useRef(onChange);
  useEffect(() => { onChangeRef.current = onChange; });

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const list = await fetchImageModels();
      setModels(list);
      const stored = localStorage.getItem(MODEL_KEY) || '';
      // 只有一个模型时自动选中；多个时保留用户上次选择，没有就让用户自己挑
      const valid = list.some((model) => model.id === stored)
        ? stored
        : list.length === 1
          ? list[0].id
          : '';
      if (valid) localStorage.setItem(MODEL_KEY, valid);
      else localStorage.removeItem(MODEL_KEY);
      setSelected(valid);
      const current = list.find((model) => model.id === valid);
      onChangeRef.current?.(valid, current ? current.name || current.modelName : '');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : c.loading);
      onChangeRef.current?.('', '');
    } finally {
      setLoading(false);
    }
  }, [c.loading]);

  useEffect(() => {
    void load();
    // 在设置弹窗里保存后，页头选择器要立刻反映新的模型列表
    const refresh = () => void load();
    window.addEventListener('opc-models-changed', refresh);
    return () => window.removeEventListener('opc-models-changed', refresh);
  }, [load]);

  function choose(id: string) {
    setSelected(id);
    if (id) localStorage.setItem(MODEL_KEY, id);
    else localStorage.removeItem(MODEL_KEY);
    const current = models.find((model) => model.id === id);
    onChangeRef.current?.(id, current ? current.name || current.modelName : '');
  }

  if (loading) {
    return <span className="studio-model-loading">{c.loading}</span>;
  }

  if (!models.length) {
    return (
      <span className="studio-model-missing">
        <button className="secondary-button studio-config" onClick={onOpenSettings} title={error || c.empty}>
          <Settings size={15} />
          {c.empty}
        </button>
        {/* 一个都用不了时要说明原因：多半是只配了文生图模型，让用户知道该加哪种 */}
        {error && <span className="studio-inline-error" role="alert">{error}</span>}
      </span>
    );
  }

  return (
    <label className={`studio-model${selected ? '' : ' unset'}`} title={c.label}>
      <Settings size={15} />
      <select
        aria-label={c.label}
        value={selected}
        onChange={(event) => choose(event.target.value)}
      >
        {models.length > 1 && <option value="">{c.choose}</option>}
        {models.map((model) => (
          <option key={model.id} value={model.id}>
            {model.name || model.modelName || model.id}
          </option>
        ))}
      </select>
    </label>
  );
}

export function PlatformSettingsDialog({
  lang,
  onClose,
  onSaved,
}: {
  lang: Lang;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const t = generationCopy[lang];
  const c = modelCopy[lang];
  const [models, setModels] = useState<ImageModel[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [modelId, setModelId] = useState(() => localStorage.getItem(MODEL_KEY) || '');

  useEffect(() => {
    let alive = true;
    fetchImageModels()
      .then((list) => {
        if (!alive) return;
        setModels(list);
        if (list.length && !list.some((model) => model.id === modelId)) {
          setModelId(list.length === 1 ? list[0].id : '');
        }
      })
      .catch((failure) => alive && setError(failure instanceof Error ? failure.message : '模型列表获取失败'))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  function save() {
    if (!models.length) {
      onClose();
      return;
    }
    if (!modelId) {
      setError(lang === 'zh' ? '有多个图片模型，请选一个再保存' : 'Please choose an image model');
      return;
    }
    localStorage.setItem(MODEL_KEY, modelId);
    window.dispatchEvent(new Event('opc-models-changed'));
    onClose();
    onSaved?.();
  }

  return (
    <Modal onClose={onClose} label={t.settings} className="image-settings-modal">
      <div className="panel-heading">
        <div>
          <h2>{lang === 'zh' ? '生图设置' : 'Image settings'}</h2>
        </div>
        <button className="icon-button" aria-label={t.close} onClick={onClose}>
          <X size={21} />
        </button>
      </div>
      <p className="panel-description">
        {lang === 'zh'
          ? '图片模型在平台「设置 → 模型配置」里添加并启用；这里只决定这次创作用哪一个。'
          : 'Image models are added in platform Settings. Choose which one to use here.'}
      </p>

      <div className="model-section-head">
        <h3>{c.label}</h3>
        {models.length > 0 && <span>{models.length} {c.count}</span>}
      </div>
      {loading ? (
        <p>{lang === 'zh' ? '正在读取模型…' : 'Loading models…'}</p>
      ) : models.length ? (
        <div className="platform-model-list" role="radiogroup">
          {models.map((model) => (
            <label key={model.id} className={modelId === model.id ? 'selected' : ''}>
              <input
                type="radio"
                name="platform-image-model"
                checked={modelId === model.id}
                onChange={() => { setModelId(model.id); setError(''); }}
              />
              <span>
                <strong>{model.name || model.modelName || model.id}</strong>
                <small>{[model.provider, model.modelName].filter(Boolean).join(' · ')}</small>
              </span>
              {modelId === model.id && <Check size={16} />}
            </label>
          ))}
        </div>
      ) : (
        <div className="model-empty" role="alert">
          <p>
            {lang === 'zh'
              ? '还没有可用的图片模型。到平台「设置 → 模型配置」添加一个并启用，回到这里就能选。'
              : 'No image model yet. Add and enable one in platform Settings.'}
          </p>
          <a className="text-action" href="/settings" target="_blank" rel="noopener noreferrer">
            {c.openSettings}
          </a>
        </div>
      )}

      {error && <p className="studio-inline-error" role="alert">{error}</p>}
      <div className="costume-extraction-footer" style={{ marginTop: 20 }}>
        <button type="button" className="secondary-button" onClick={onClose}>{t.close}</button>
        <button type="button" className="primary-button" onClick={save} disabled={!models.length}>
          <Check size={16} />
          {lang === 'zh' ? '保存' : 'Save'}
        </button>
      </div>
    </Modal>
  );
}
