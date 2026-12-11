/**
 * 服装参考页的「我的拆解」分类。
 *
 * 商品库选图与手动上传拆出来的结果都落在 materials（type=costume），
 * 这里单独归纳展示：可以继续上传已经拆好的图、加入搭配板、删除（同时删文件）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, LoaderCircle, Maximize2, Sparkles, Trash2, Upload } from 'lucide-react';
import { ImageLightbox } from './generation-ui';
import type { Lang } from './types';

interface CostumeMaterial {
  id: string;
  name: string;
  url: string;
  preview: string;
  tags: string[];
  createdAt: string;
}

const copy = {
  zh: {
    loading: '正在读取拆解素材…',
    empty: '还没有拆解素材。用上方的拆解台生成一张，或直接上传已经拆好的图。',
    failed: '读取拆解素材失败',
    retry: '重试',
    upload: '上传拆解图',
    uploading: '上传中…',
    uploaded: '已上传 {n} 张拆解图',
    uploadFailed: '上传失败',
    notImage: '不是支持的图片格式',
    tooLarge: '超过 25MB',
    use: '加入搭配板',
    used: '已加入',
    delete: '删除',
    confirm: '确认删除',
    deleting: '删除中…',
    deleted: '已删除',
    deleteFailed: '删除失败',
    count: '张拆解图',
    keep: '含配饰',
    remove: '仅服装',
    manual: '手动上传',
  },
  en: {
    loading: 'Loading breakdowns…',
    empty: 'No breakdowns yet. Generate one above, or upload an image that is already broken down.',
    failed: 'Failed to load breakdowns',
    retry: 'Retry',
    upload: 'Upload breakdown',
    uploading: 'Uploading…',
    uploaded: 'Uploaded {n} image(s)',
    uploadFailed: 'Upload failed',
    notImage: 'Unsupported image format',
    tooLarge: 'larger than 25MB',
    use: 'Add to board',
    used: 'Added',
    delete: 'Delete',
    confirm: 'Confirm',
    deleting: 'Deleting…',
    deleted: 'Deleted',
    deleteFailed: 'Delete failed',
    count: 'breakdowns',
    keep: 'with accessories',
    remove: 'clothing only',
    manual: 'Uploaded',
  },
};

export function CostumeMaterials({
  lang,
  refreshKey,
  onApply,
  notify,
}: {
  lang: Lang;
  refreshKey: number;
  onApply: (file: File) => void;
  notify: (message: string) => void;
}) {
  const t = copy[lang];
  const [items, setItems] = useState<CostumeMaterial[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [appliedId, setAppliedId] = useState('');
  const [pendingDelete, setPendingDelete] = useState('');
  const [deleting, setDeleting] = useState('');
  const [uploading, setUploading] = useState(false);
  const [preview, setPreview] = useState<CostumeMaterial | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const alive = useRef(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const response = await fetch('/api/materials?type=costume&pageSize=100', { credentials: 'include' });
      const payload: any = await response.json().catch(() => null);
      if (response.status === 401) {
        window.location.assign('/login?redirect=/character-reference');
        return;
      }
      if (!response.ok || payload?.code !== 200) throw Error(payload?.message || `HTTP ${response.status}`);
      const rows = (payload?.data?.list || []).map((row: any) => ({
        id: String(row?.id || ''),
        name: String(row?.name || '服装拆解'),
        url: String(row?.url || row?.preview || ''),
        preview: String(row?.preview || row?.url || ''),
        tags: Array.isArray(row?.tags) ? row.tags.map(String) : [],
        createdAt: String(row?.createdAt || ''),
      }));
      if (alive.current) setItems(rows);
    } catch (failure) {
      if (alive.current) setError(failure instanceof Error ? failure.message : t.failed);
    } finally {
      if (alive.current) setLoading(false);
    }
  }, [t.failed]);

  useEffect(() => {
    alive.current = true;
    void load();
    return () => { alive.current = false; };
  }, [load, refreshKey]);

  /** 直接把已经拆好的图放进「我的拆解」：写 materials(type=costume)，和模型产物同一分类 */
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
        form.set('file', file, file.name || 'costume.png');
        form.set('type', 'costume');
        form.set('name', file.name.replace(/\.[^.]+$/, '') || '服装拆解');
        form.set('tags', JSON.stringify(['服装拆解', '手动上传']));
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

  async function use(material: CostumeMaterial) {
    if (appliedId === material.id) return;
    try {
      const response = await fetch(material.url, { credentials: 'include' });
      if (!response.ok) throw Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      const extension = blob.type === 'image/jpeg' ? 'jpg' : blob.type === 'image/webp' ? 'webp' : 'png';
      onApply(new File([blob], `costume-${material.id}.${extension}`, { type: blob.type || 'image/png' }));
      setAppliedId(material.id);
    } catch (failure) {
      notify(failure instanceof Error ? failure.message : t.failed);
    }
  }

  async function remove(material: CostumeMaterial) {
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
        <button type="button" className="text-action" onClick={() => void load()}>{t.retry}</button>
      </p>
    );
  }

  return (
    <>
      <div className="costume-materials-head">
        <p className="costume-materials-count">
          {items.length ? `${items.length} ${t.count}` : t.empty}
        </p>
        <button
          type="button"
          className="secondary-button"
          disabled={uploading}
          onClick={() => input.current?.click()}
        >
          {uploading ? <LoaderCircle size={14} className="spinner" /> : <Upload size={14} />}
          {uploading ? t.uploading : t.upload}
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
      {items.length > 0 && (
        <div className="costume-materials">
          {items.map((material) => (
            <article key={material.id} className="costume-material">
              <button
                type="button"
                className="costume-material-image"
                aria-label={`${lang === 'zh' ? '点击放大' : 'Open image'}：${material.name}`}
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
                    material.tags.includes('仅服装') ? t.remove : material.tags.includes('含配饰') ? t.keep : '',
                  ].filter(Boolean).join(' · ')}
                  {material.createdAt ? ` · ${new Date(material.createdAt).toLocaleDateString('zh-CN')}` : ''}
                </small>
                <div className="costume-material-actions">
                  <button type="button" className="text-action" onClick={() => void use(material)}>
                    {appliedId === material.id ? <Check size={13} /> : <Sparkles size={13} />}
                    {appliedId === material.id ? t.used : t.use}
                  </button>
                  <button
                    type="button"
                    className={`text-action danger ${pendingDelete === material.id ? 'confirm' : ''}`}
                    disabled={deleting === material.id}
                    onBlur={() => setPendingDelete('')}
                    onClick={() => void remove(material)}
                  >
                    {deleting === material.id
                      ? <LoaderCircle size={13} className="spinner" />
                      : <Trash2 size={13} />}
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
          filename={preview.name || 'costume'}
          alt={preview.name}
          lang={lang}
          onClose={() => setPreview(null)}
        />
      )}
    </>
  );
}
