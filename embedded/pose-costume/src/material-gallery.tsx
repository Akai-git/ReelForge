/**
 * 角色参考库里的「我的素材」通用面板。
 *
 * 三处共用：
 *  - 人物参考 ▸ 我的人物（materials type=avatar，手动上传的人物图 + 其他页面传上来的人像）
 *  - 我的生成（materials type=avatar，一键生图结果 / 手动上传）
 *  - 服装参考 ▸ 我的拆解（沿用原来的 CostumeMaterials，不在这里改）
 *
 * 素材统一落在后端 materials 表，因此视频创作、视频复刻的人物图选择器
 * 仍然能读到这些图（它们按 type=avatar 过滤）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, LoaderCircle, Maximize2, Sparkles, Trash2, Upload } from 'lucide-react';
import type { Lang } from './types';
import { detectImageMime } from './generation';
import { ImageLightbox } from './generation-ui';

export interface GalleryMaterial {
  id: string;
  name: string;
  url: string;
  preview: string;
  tags: string[];
  createdAt: string;
}

export interface GalleryTab {
  key: string;
  label: string;
  /** 命中该标签才显示；不填表示「全部」 */
  tag?: string;
}

const copy = {
  zh: {
    loading: '正在读取素材…',
    failed: '读取素材失败',
    retry: '重试',
    uploading: '上传中…',
    uploaded: '已上传 {n} 张',
    uploadFailed: '上传失败',
    notImage: '不是支持的图片格式',
    tooLarge: '超过 25MB',
    delete: '删除',
    confirm: '确认删除',
    deleting: '删除中…',
    deleted: '已删除',
    deleteFailed: '删除失败',
    preview: '查看大图',
    applied: '已设为参考',
    applyFailed: '设置参考失败，请重试',
    manual: '手动上传',
    generated: '一键生图',
    openFailed: '打开素材失败',
  },
  en: {
    loading: 'Loading images…',
    failed: 'Failed to load images',
    retry: 'Retry',
    uploading: 'Uploading…',
    uploaded: 'Uploaded {n} image(s)',
    uploadFailed: 'Upload failed',
    notImage: 'Unsupported image format',
    tooLarge: 'larger than 25MB',
    delete: 'Delete',
    confirm: 'Confirm',
    deleting: 'Deleting…',
    deleted: 'Deleted',
    deleteFailed: 'Delete failed',
    preview: 'Open image',
    applied: 'Used as reference',
    applyFailed: 'Could not set reference, please retry',
    manual: 'Uploaded',
    generated: 'Generated',
    openFailed: 'Could not open image',
  },
};

export function MaterialGallery({
  lang,
  type,
  includeTags,
  excludeTags,
  uploadTags,
  uploadLabel,
  emptyText,
  countUnit,
  applyLabel,
  /** 成品图不是人物照片，设为 true 时不显示「用作人物参考」 */
  hideApply = false,
  onApply,
  notify,
  refreshKey = 0,
  tabs,
}: {
  lang: Lang;
  type: 'avatar' | 'costume';
  includeTags?: string[];
  excludeTags?: string[];
  uploadTags: string[];
  uploadLabel: string;
  emptyText: string;
  countUnit: string;
  applyLabel: string;
  hideApply?: boolean;
  /** 返回 false 表示应用失败；只有成功才把按钮改成「已设为参考」 */
  onApply: (file: File, material: GalleryMaterial) => void | boolean | Promise<void | boolean>;
  notify: (message: string) => void;
  refreshKey?: number;
  tabs?: GalleryTab[];
}) {
  const t = copy[lang];
  const [items, setItems] = useState<GalleryMaterial[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tab, setTab] = useState(tabs?.[0]?.key || '');
  const [appliedId, setAppliedId] = useState('');
  const [pendingDelete, setPendingDelete] = useState('');
  const [deleting, setDeleting] = useState('');
  const [uploading, setUploading] = useState(false);
  const [preview, setPreview] = useState<GalleryMaterial | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  // 并发保护：上传后会再拉一次，若首次加载的响应后到会把新标签覆盖回去
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setError('');
    try {
      const response = await fetch(`/api/materials?type=${type}&pageSize=100`, {
        credentials: 'include',
      });
      const payload: any = await response.json().catch(() => null);
      if (response.status === 401) {
        window.location.assign('/login?redirect=/character-reference');
        return;
      }
      if (!response.ok || payload?.code !== 200)
        throw Error(payload?.message || `HTTP ${response.status}`);
      const rows: GalleryMaterial[] = (payload?.data?.list || []).map((row: any) => ({
        id: String(row?.id || ''),
        name: String(row?.name || ''),
        url: String(row?.url || row?.preview || ''),
        preview: String(row?.preview || row?.url || ''),
        tags: Array.isArray(row?.tags) ? row.tags.map(String) : [],
        createdAt: String(row?.createdAt || ''),
      }));
      if (alive.current && seq === loadSeq.current) setItems(rows.filter((row) => row.id && row.url));
    } catch (failure) {
      if (alive.current && seq === loadSeq.current)
        setError(failure instanceof Error ? failure.message : t.failed);
    } finally {
      if (alive.current && seq === loadSeq.current) setLoading(false);
    }
  }, [type, t.failed]);

  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
    };
  }, [load, refreshKey]);

  const visible = useMemo(() => {
    const active = tabs?.find((option) => option.key === tab);
    return items.filter((item) => {
      if (excludeTags?.some((tag) => item.tags.includes(tag))) return false;
      if (includeTags && !includeTags.some((tag) => item.tags.includes(tag))) return false;
      if (active?.tag && !item.tags.includes(active.tag)) return false;
      return true;
    });
  }, [items, includeTags, excludeTags, tabs, tab]);

  async function upload(files: File[]) {
    if (!files.length || uploading) return;
    setUploading(true);
    let done = 0;
    try {
      for (const file of files) {
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
          notify(`${file.name}：${t.notImage}`);
          continue;
        }
        if (file.size > 25 * 1024 * 1024) {
          notify(`${file.name}：${t.tooLarge}`);
          continue;
        }
        const form = new FormData();
        form.set('file', file, file.name || 'image.png');
        form.set('type', type);
        form.set('name', file.name.replace(/\.[^.]+$/, '') || uploadLabel);
        form.set('tags', JSON.stringify(uploadTags));
        const response = await fetch('/api/materials', {
          method: 'POST',
          credentials: 'include',
          body: form,
        });
        const payload: any = await response.json().catch(() => null);
        if (response.status === 401) {
          window.location.assign('/login?redirect=/character-reference');
          return;
        }
        if (!response.ok || payload?.code !== 200) {
          throw Error(`${file.name}：${payload?.message || `HTTP ${response.status}`}`);
        }
        done += 1;
      }
      if (done) {
        notify(t.uploaded.replace('{n}', String(done)));
        await load();
      }
    } catch (failure) {
      notify(`${t.uploadFailed}：${failure instanceof Error ? failure.message : ''}`);
    } finally {
      setUploading(false);
    }
  }

  async function use(material: GalleryMaterial) {
    try {
      const response = await fetch(material.url, { credentials: 'include' });
      if (!response.ok) throw Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      // 文件头优先：blob.type 缺省或与真实格式不符时，原来的 File.type 会让校验失败，
      // 界面却已经显示「已设为参考」，实际一键生图的槽位还是空的。
      const mime = (await detectImageMime(blob)) || blob.type || 'image/png';
      const extension = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png';
      const applied = await onApply(
        new File([blob], `${material.name || material.id}.${extension}`, { type: mime }),
        material,
      );
      if (applied === false) {
        notify(t.applyFailed);
        return;
      }
      setAppliedId(material.id);
      setPreview(null);
      notify(t.applied);
    } catch (failure) {
      notify(failure instanceof Error ? failure.message : t.openFailed);
    }
  }

  async function remove(material: GalleryMaterial) {
    if (pendingDelete !== material.id) {
      setPendingDelete(material.id);
      return;
    }
    setDeleting(material.id);
    try {
      const response = await fetch(`/api/materials/${encodeURIComponent(material.id)}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      const payload: any = await response.json().catch(() => null);
      if (!response.ok || (payload && payload.code !== 200)) {
        throw Error(payload?.message || `HTTP ${response.status}`);
      }
      setItems((old) => old.filter((row) => row.id !== material.id));
      if (appliedId === material.id) setAppliedId('');
      if (preview?.id === material.id) setPreview(null);
      notify(t.deleted);
    } catch (failure) {
      notify(`${t.deleteFailed}：${failure instanceof Error ? failure.message : ''}`);
    } finally {
      setDeleting('');
      setPendingDelete('');
    }
  }

  if (loading) {
    return (
      <p className="costume-materials-state">
        <LoaderCircle size={14} className="spinner" /> {t.loading}
      </p>
    );
  }

  if (error) {
    return (
      <p className="costume-materials-state error">
        {error}
        <button type="button" className="text-action" onClick={() => void load()}>
          {t.retry}
        </button>
      </p>
    );
  }

  return (
    <>
      {tabs && tabs.length > 1 && (
        <div className="costume-tabs material-gallery-tabs" role="tablist">
          {tabs.map((option) => {
            const count = items.filter(
              (item) =>
                !excludeTags?.some((tag) => item.tags.includes(tag)) &&
                (!includeTags || includeTags.some((tag) => item.tags.includes(tag))) &&
                (!option.tag || item.tags.includes(option.tag)),
            ).length;
            return (
              <button
                key={option.key}
                type="button"
                role="tab"
                aria-selected={tab === option.key}
                className={tab === option.key ? 'active' : ''}
                onClick={() => setTab(option.key)}
              >
                {option.label}
                <small>{count}</small>
              </button>
            );
          })}
        </div>
      )}
      <div className="costume-materials-head">
        <p className="costume-materials-count">
          {visible.length ? `${visible.length} ${countUnit}` : emptyText}
        </p>
        <button
          type="button"
          className="secondary-button"
          disabled={uploading}
          onClick={() => input.current?.click()}
        >
          {uploading ? <LoaderCircle size={14} className="spinner" /> : <Upload size={14} />}
          {uploading ? t.uploading : uploadLabel}
        </button>
        <input
          ref={input}
          hidden
          type="file"
          multiple
          accept="image/png,image/jpeg,image/webp"
          onChange={(event) => {
            const files = [...(event.target.files || [])];
            event.target.value = '';
            void upload(files);
          }}
        />
      </div>
      {visible.length > 0 && (
        <div className="costume-materials">
          {visible.map((material) => (
            <article key={material.id} className="costume-material">
              <button
                type="button"
                className="costume-material-image"
                aria-label={`${t.preview}：${material.name}`}
                onClick={() => setPreview(material)}
              >
                <img src={material.preview || material.url} alt={material.name} loading="lazy" />
                <span className="costume-material-zoom">
                  <Maximize2 size={14} />
                </span>
              </button>
              <div className="costume-material-body">
                <strong title={material.name}>{material.name}</strong>
                <small>
                  {[
                    material.tags.includes('手动上传') ? t.manual : '',
                    material.tags.includes('一键生图') ? t.generated : '',
                    material.tags.includes('仅服装')
                      ? lang === 'zh'
                        ? '仅服装'
                        : 'clothing only'
                      : material.tags.includes('含配饰')
                        ? lang === 'zh'
                          ? '含配饰'
                          : 'with accessories'
                        : '',
                  ]
                    .filter(Boolean)
                    .join(' · ')}
                </small>
                <div className="costume-material-actions">
                  {!hideApply && (
                    <button type="button" className="text-action" onClick={() => void use(material)}>
                      {appliedId === material.id ? <Check size={13} /> : <Sparkles size={13} />}
                      {appliedId === material.id ? t.applied : applyLabel}
                    </button>
                  )}
                  <button
                    type="button"
                    className={`text-action danger ${pendingDelete === material.id ? 'confirm' : ''}`}
                    disabled={deleting === material.id}
                    onBlur={() => setPendingDelete('')}
                    onClick={() => void remove(material)}
                  >
                    {deleting === material.id ? (
                      <LoaderCircle size={13} className="spinner" />
                    ) : (
                      <Trash2 size={13} />
                    )}
                    {deleting === material.id
                      ? t.deleting
                      : pendingDelete === material.id
                        ? t.confirm
                        : t.delete}
                  </button>
                </div>
              </div>
            </article>
          ))}
        </div>
      )}
      {preview && (
        <ImageLightbox
          source={preview.url}
          downloadSource={preview.url}
          filename={preview.name || 'image'}
          alt={preview.name}
          lang={lang}
          onClose={() => setPreview(null)}
        />
      )}
    </>
  );
}
