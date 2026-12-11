import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Check,
  Clock3,
  Download,
  History,
  ImagePlus,
  Layers2,
  LoaderCircle,
  Maximize2,
  PersonStanding,
  Plus,
  RotateCcw,
  Search,
  Settings2,
  Shuffle,
  Shirt,
  Sparkles,
  Trash2,
  UserRound,
  X,
} from 'lucide-react';
import { ComparisonWipe, ImageDownloadButton, ImageLightbox } from './generation-ui';
import { copyText } from './library';
// 诊断信息要贴给别人看：先把 Bearer / sk- / 签名查询串 / data URI 抹掉再复制
import { redactDiagnostic } from './image-diagnostics';
import { generationCopy } from './generation-copy';
import { studioCopy } from './studio-copy';
import { STYLE_PRESETS, styleKeys, stylePrompt, isPhotoStyle, type StyleKey } from './style-presets';
import { buildRecipeSheet, downloadSheet } from './recipe-sheet';
import { detectImageMime, imageSizes, referencePrompt } from './generation';
import type { GenerationJob, ImageConfig, ImageReference } from './generation';
import {
  deleteGenerationRecord,
  listGenerationHistory,
  readResultBlob,
  saveGenerationRecord,
} from './generation-history';
import type { GenerationRecord } from './generation-history';
import { randomId } from './random-id';
import { filterReferences } from './library';

import { ReferenceFilters, ReferenceBadges, CategoryFilter } from './reference-filters';
import { copy } from './i18n';
import { StudioModelPicker } from './platform-settings';
import { hasPoseDepth } from './pose-depth';
import { compatiblePoseAlternatives, randomCandidates, type RandomScope } from './studio-randomize';
import { Modal, RemoteImage } from './ui';
import type { Kind, Lang, Reference } from './types';

export interface CostumeMaterialOption {
  id: string;
  name: string;
  url: string;
  preview: string;
  tags: string[];
}

const kinds: Kind[] = ['pose', 'costume', 'character'];
const referenceIcons = { pose: PersonStanding, costume: Shirt, character: UserRound };
type Style = StyleKey;
const referenceFingerprint = (references: ImageReference[]) =>
  references.map((ref) => `${ref.kind}:${ref.variant.original}`).join('|');

function ReferencePicker({
  kind,
  items,
  lang,
  poseDepth,
  onDepth,
  depthDisabled,
  onChoose,
  materials,
  materialsLoading,
  materialsError,
  onChooseMaterial,
  onRetryMaterials,
  onClose,
}: {
  kind: Kind;
  items: Reference[];
  lang: Lang;
  poseDepth: boolean;
  onDepth: (value: boolean) => void;
  depthDisabled: boolean;
  onChoose: (item: Reference, angle?: string) => void;
  /** 服装：已经拆好的图（商品库生成 / 手动上传 / 上传商品图生成），可直接选 */
  materials?: CostumeMaterialOption[];
  materialsLoading?: boolean;
  materialsError?: string;
  onChooseMaterial?: (material: CostumeMaterialOption) => void;
  onRetryMaterials?: () => void;
  onClose: () => void;
}) {
  const t = studioCopy[lang];
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('all');
  const [tag, setTag] = useState('all');
  const [style, setStyle] = useState('all');
  const [country, setCountry] = useState('all');
  const [limit, setLimit] = useState(24);
  const [cardAngles, setCardAngles] = useState<Record<string, string>>({});
  const [tab, setTab] = useState<'library' | 'mine'>('library');
  const scrollRef = useRef<HTMLDivElement>(null);
  const loadMoreRef = useRef<HTMLDivElement>(null);
  const Icon = referenceIcons[kind];
  const available = useMemo(() => items.filter((item) => item.kind === kind), [items, kind]);
  const filters = { category, tag, style, country, query };
  const filtered = filterReferences(available, filters);
  const hasMore = filtered.length > limit;
  useEffect(() => {
    const sentinel = loadMoreRef.current;
    if (!sentinel || !hasMore || !('IntersectionObserver' in window)) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        setLimit((current) => Math.min(current + 24, filtered.length));
      },
      { root: scrollRef.current, rootMargin: '0px 0px 160px 0px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, limit, filtered.length, query, category, tag, style, country]);
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
    setLimit(24);
  }, [query, category, tag, style, country]);
  return (
    <Modal
      onClose={onClose}
      label={`${t.choose} ${generationCopy[lang][kind]}`}
      className="studio-picker-modal"
    >
      <header className={`studio-picker-header${kind !== 'pose' && tab === 'mine' ? ' mine' : ''}`}>
        <div className="panel-heading">
          <div className="studio-picker-title">
            <span className="studio-picker-icon">
              <Icon size={21} />
            </span>
            <div>
              <h2>
                {t.choose} {generationCopy[lang][kind]}
              </h2>
              <p>{kind === 'pose' ? t.posePickerHint : t.pickerHint}</p>
            </div>
          </div>
          <button className="icon-button" aria-label={generationCopy[lang].close} onClick={onClose}>
            <X size={20} />
          </button>
        </div>
        {kind !== 'pose' && (
          <div className="studio-picker-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'library'}
              className={tab === 'library' ? 'active' : ''}
              onClick={() => setTab('library')}
            >
              {studioCopy[lang].libraryTab}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'mine'}
              className={tab === 'mine' ? 'active' : ''}
              onClick={() => setTab('mine')}
            >
              {kind === 'costume' ? t.mineTab : t.mineCharacterTab}
              {materials?.length ? <small>{materials.length}</small> : null}
            </button>
          </div>
        )}
        <div className="studio-picker-filters">
          <label className="studio-picker-search">
            <Search size={16} />
            <input
              autoFocus
              value={query}
              placeholder={t.search}
              aria-label={t.search}
              onChange={(e) => {
                setQuery(e.target.value);
                setLimit(24);
              }}
            />
          </label>
          {kind === 'pose' && (
            <label className="pose-depth-switch studio-picker-depth" title={t.depthHint}>
              <span>{t.depthMap}</span>
              <input
                type="checkbox"
                checked={poseDepth}
                disabled={depthDisabled || (!poseDepth && !filtered.some(hasPoseDepth))}
                onChange={(e) => onDepth(e.target.checked)}
              />
              <span className="switch-track" aria-hidden="true" />
            </label>
          )}
        </div>
        {kind === 'pose' && filtered.some((item) => !hasPoseDepth(item)) && (
          <p className="depth-availability-note">{copy[lang].depthPartial}</p>
        )}
        <ReferenceFilters
          items={available}
          lang={lang}
          filters={filters}
          onTag={setTag}
          onStyle={setStyle}
          onCountry={setCountry}
        >
          <CategoryFilter items={available} filters={filters} lang={lang} onChange={setCategory} />
        </ReferenceFilters>
        <p className="studio-picker-count" role="status">
          {filtered.length.toLocaleString(lang === 'zh' ? 'zh-CN' : 'en')} {t.referenceCount}
        </p>
      </header>
      <div className="studio-picker-scroll" ref={scrollRef}>
        {kind !== 'pose' && tab === 'mine' ? (
          materialsLoading ? (
            <p className="studio-picker-empty">
              <LoaderCircle size={15} className="spinner" />{' '}
              {kind === 'costume' ? t.materialsLoading : t.characterMaterialsLoading}
            </p>
          ) : materialsError ? (
            <p className="studio-picker-empty">
              {materialsError}
              <button type="button" className="text-action" onClick={onRetryMaterials}>
                {studioCopy[lang].retry}
              </button>
            </p>
          ) : materials?.length ? (
            <div className="studio-picker-grid">
              {materials.map((material) => (
                <article key={material.id} className="studio-picker-card studio-picker-card-costume">
                  <button
                    className="studio-picker-select"
                    title={material.name}
                    aria-label={`${studioCopy[lang].choose} ${material.name}`}
                    onClick={() => onChooseMaterial?.(material)}
                  >
                    <img
                      className="studio-picker-preview"
                      src={material.preview || material.url}
                      alt={material.name}
                    />
                    <span className="studio-picker-card-title">{material.name}</span>
                  </button>
                </article>
              ))}
            </div>
          ) : (
            <p className="studio-picker-empty">
              {kind === 'costume' ? t.materialsEmpty : t.characterMaterialsEmpty}
            </p>
          )
        ) : (
        <>
        <div className="studio-picker-grid">
          {filtered.slice(0, limit).map((item) => {
            const variant =
              item.variants.find((value) => value.angle === cardAngles[item.id]) ||
              item.variants.find((value) => value.angle === 'front') ||
              item.variants[0];
            return (
              <article key={item.id} className={`studio-picker-card studio-picker-card-${kind}`}>
                <button
                  className="studio-picker-select"
                  title={item.title[lang]}
                  aria-label={`${t.choose} ${item.title[lang]}${kind === 'pose' ? ` · ${variant.label[lang]}` : ''}`}
                  onClick={() => onChoose(item, variant.angle)}
                >
                  <RemoteImage
                    className="studio-picker-preview"
                    src={variant.thumbnail}
                    alt={`${item.title[lang]} · ${variant.label[lang]}`}
                    lang={lang}
                  />
                  <span className="studio-picker-card-title">{item.title[lang]}</span>
                </button>
                {kind === 'pose' && item.variants.length > 1 && (
                  <div
                    className="studio-picker-angles"
                    role="group"
                    aria-label={`${item.title[lang]} · ${t.angle}`}
                  >
                    {item.variants.map((view) => (
                      <button
                        key={view.id}
                        type="button"
                        aria-label={view.label[lang]}
                        aria-pressed={view.angle === variant.angle}
                        title={view.label[lang]}
                        onClick={() =>
                          setCardAngles((current) => ({ ...current, [item.id]: view.angle }))
                        }
                      >
                        <RemoteImage src={view.thumbnail} alt="" lang={lang} />
                        <span>{view.label[lang]}</span>
                      </button>
                    ))}
                  </div>
                )}
                <ReferenceBadges item={item} lang={lang} />
              </article>
            );
          })}
        </div>
        {!filtered.length && <p className="studio-picker-empty">{t.noMatches}</p>}
        {hasMore && (
          <div ref={loadMoreRef} className="studio-picker-more">
            <button
              className="secondary-button"
              onClick={() => setLimit((current) => Math.min(current + 24, filtered.length))}
            >
              {t.more}
            </button>
          </div>
        )}
        </>
        )}
      </div>
    </Modal>
  );
}

function HistoryThumbnail({
  record,
  onRestore,
  onDelete,
  lang,
}: {
  record: GenerationRecord;
  onRestore: () => void;
  onDelete: () => void;
  lang: Lang;
}) {
  const [source, setSource] = useState('');
  const [downloading, setDownloading] = useState(false);
  const [downloadFailed, setDownloadFailed] = useState(false);
  const downloadingRef = useRef(false);
  const t = studioCopy[lang];
  useEffect(() => {
    const url = URL.createObjectURL(record.image);
    setSource(url);
    return () => URL.revokeObjectURL(url);
  }, [record.image]);
  return (
    <article className="studio-history-item">
      <button onClick={onRestore} aria-label={studioCopy[lang].restore}>
        {source && <img src={source} alt={generationCopy[lang].generated} />}
        <span>
          {new Date(record.createdAt).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en', {
            month: 'short',
            day: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          })}
          <small>
            {record.model} · {record.size}
          </small>
          <small>
            {studioCopy[lang].restore} <ArrowRight size={12} />
          </small>
        </span>
      </button>
      <div className="studio-history-actions">
        <button
          className="studio-history-download secondary-button"
          title={t.downloadReferencesHint}
          disabled={downloading || !record.references.length}
          aria-busy={downloading}
          onClick={async () => {
            if (downloadingRef.current) return;
            downloadingRef.current = true;
            setDownloading(true);
            setDownloadFailed(false);
            try {
              const { downloadReferences } = await import('./reference-download');
              await downloadReferences(record.references, record.createdAt);
            } catch {
              setDownloadFailed(true);
            } finally {
              downloadingRef.current = false;
              setDownloading(false);
            }
          }}
        >
          {downloading ? <LoaderCircle size={14} className="spinner" /> : <Download size={14} />}
          {downloading
            ? t.downloadingReferences
            : downloadFailed
              ? t.retryDownload
              : t.downloadReferences}
        </button>
        <button className="icon-button" aria-label={t.delete} onClick={onDelete}>
          <Trash2 size={15} />
        </button>
        {downloadFailed && (
          <p className="studio-inline-error" role="alert">
            {t.referenceDownloadFailed}
          </p>
        )}
      </div>
    </article>
  );
}

export function GenerationStudio({
  lang,
  references,
  items,
  poseItem,
  job,
  config,
  characterLoading,
  characterError,
  poseDepth,
  onDepth,
  onChoose,
  onRemove,
  onAngle,
  onUpload,
  onUseCostume,
  onUseCharacter,
  onOpenCostumeUpload,
  onSettings,
  onRun,
  onCancel,
  onRestore,
  notify,
}: {
  lang: Lang;
  references: ImageReference[];
  items: Reference[];
  poseItem?: Reference;
  job: GenerationJob | null;
  config: ImageConfig;
  characterLoading: boolean;
  characterError: string;
  poseDepth: boolean;
  onDepth: (value: boolean) => void;
  onChoose: (item: Reference, angle?: string) => void;
  onRemove: (kind: Kind) => void;
  onAngle: (angle: string) => void;
  onUpload: (file: File, kind: 'character' | 'costume') => void;
  /** 直接用已经拆好的图作为服饰参考（不再走提取） */
  onUseCostume: (file: File, name?: string) => void;
  /** 直接用人物素材（我的上传 / 一键生图结果）作为人物参考 */
  onUseCharacter: (file: File, name?: string) => void;
  onOpenCostumeUpload: () => void;
  onSettings: () => void;
  onRun: (
    references: ImageReference[],
    prompt: string,
    options: Pick<ImageConfig, 'size' | 'quality'>,
  ) => void;
  onCancel: () => void;
  onRestore: (record: GenerationRecord, references: ImageReference[], source: string) => void;
  notify: (message: string) => void;
}) {
  const t = studioCopy[lang],
    g = generationCopy[lang];
  const [picker, setPicker] = useState<Kind | null>(null);
  const [pickerMaterials, setPickerMaterials] = useState<CostumeMaterialOption[]>([]);
  const [pickerMaterialsLoading, setPickerMaterialsLoading] = useState(false);
  const [pickerMaterialsError, setPickerMaterialsError] = useState('');
  const [style, setStyle] = useState<Style>('none');
  const [extra, setExtra] = useState('');
  const [customPrompt, setCustomPrompt] = useState<{ text: string; references: string } | null>(
    null,
  );
  const [size, setSize] = useState(config.size);
  const [quality, setQuality] = useState(config.quality);
  const [mode, setMode] = useState<'result' | 'split' | 'overlay'>('result');
  const [compareKind, setCompareKind] = useState<Kind>('pose');
  const [lightbox, setLightbox] = useState<{
    source: string;
    downloadSource: string;
    filename: string;
    alt: string;
  } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<GenerationRecord[]>([]);
  const [historyError, setHistoryError] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [imageFailed, setImageFailed] = useState(false);
  // 复制诊断信息：http 局域网下 navigator.clipboard 不可用，退回应用内弹窗，不再用浏览器原生 prompt
  const [diagnostics, setDiagnostics] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [sheetBusy, setSheetBusy] = useState(false);
  const [randomScope, setRandomScope] = useState<RandomScope>('similar');
  const fileInputs = useRef<Partial<Record<'character' | 'costume', HTMLInputElement | null>>>({});
  const savedResult = useRef<GenerationJob | null>(null);
  const restoredUrls = useRef<string[]>([]);
  const pendingPoseGeneration = useRef<string | null>(null);
  /**
   * 选择器里的「我的」页签：
   *  - 服装 → materials(type=costume)，商品图 / 上传图拆好的结果
   *  - 人物 → materials(type=avatar) 里**手动上传的人像**；
   *    一键生图结果虽然也存成 avatar，但那是带姿势/穿搭的成品图，不能当人物参考，
   *    否则生图会把整套成品照抄进去。成品图只在「我的生成」页里浏览/下载。
   */
  async function loadPickerMaterials(kind: 'character' | 'costume') {
    const type = kind === 'costume' ? 'costume' : 'avatar';
    setPickerMaterialsLoading(true);
    setPickerMaterialsError('');
    try {
      const response = await fetch(`/api/materials?type=${type}&pageSize=100`, { credentials: 'include' });
      const payload: any = await response.json().catch(() => null);
      if (response.status === 401) {
        window.location.assign('/login?redirect=/character-reference');
        return;
      }
      if (!response.ok || payload?.code !== 200) throw Error(payload?.message || `HTTP ${response.status}`);
      setPickerMaterials(
        (payload?.data?.list || [])
          .map((row: any) => ({
            id: String(row?.id || ''),
            name: String(row?.name || (kind === 'costume' ? '服装拆解' : '人物素材')),
            url: String(row?.url || row?.preview || ''),
            preview: String(row?.preview || row?.url || ''),
            tags: Array.isArray(row?.tags) ? row.tags.map(String) : [],
          }))
          .filter((row: CostumeMaterialOption) => {
            if (!row.id || !row.url) return false;
            if (kind !== 'character') return true;
            // 与「人物参考 ▸ 我的人物」同口径：排除一键生图 / 我的生成产物
            return !['一键生图', '我的生成'].some((tag) => row.tags.includes(tag));
          }),
      );
    } catch (failure) {
      setPickerMaterialsError(failure instanceof Error ? failure.message : t.materialApplied);
    } finally {
      setPickerMaterialsLoading(false);
    }
  }

  function openPicker(kind: Kind) {
    setPicker(kind);
    if (kind !== 'pose') void loadPickerMaterials(kind);
  }

  async function chooseMaterial(material: CostumeMaterialOption) {
    try {
      const response = await fetch(material.url, { credentials: 'include' });
      if (!response.ok) throw Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      // /files 响应可能不带 Content-Type，按文件头推断，避免校验时 type 与内容不一致
      const mime = (await detectImageMime(blob)) || blob.type || 'image/png';
      const extension = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png';
      const filename = (material.name || 'material').replace(/[\\/:*?"<>|]/g, '-').slice(0, 40);
      const file = new File([blob], `${filename}.${extension}`, { type: mime });
      if (picker === 'costume') {
        onUseCostume(file, material.name);
        notify(t.materialApplied);
      } else {
        onUseCharacter(file, material.name);
        notify(t.characterMaterialApplied);
      }
      setPicker(null);
    } catch (failure) {
      notify(failure instanceof Error ? failure.message : t.materialApplied);
    }
  }

  async function exportSheet() {
    setSheetBusy(true);
    try {
      const dataUrl = await buildRecipeSheet(references, lang);
      downloadSheet(dataUrl, `角色参考搭配-${new Date().toISOString().slice(0, 10)}.png`);
    } catch (failure) {
      notify(failure instanceof Error ? failure.message : t.sheetFailed);
    } finally {
      setSheetBusy(false);
    }
  }

  const loading = job?.status === 'loading';
  // 页头选模型：没选（或一个都没配）时禁用生成，避免用错模型或走后端默认
  const [modelReady, setModelReady] = useState(() => Boolean(localStorage.getItem('opc-model-id')));
  const [modelName, setModelName] = useState('');
  const ready = modelReady;
  const supportedSizes = imageSizes;
  const missing = kinds.filter(
    (kind) => kind !== 'character' && !references.some((ref) => ref.kind === kind),
  );
  const autoPrompt = references.length
    ? referencePrompt(references, lang, {
        stylePrompt: stylePrompt(style, lang),
        photoStyle: isPhotoStyle(style),
        extra: extra.trim(),
      })
    : '';
  const fingerprint = referenceFingerprint(references);
  const customActive = customPrompt?.references === fingerprint;
  const prompt = customActive ? customPrompt.text : autoPrompt;
  const poseAlternatives = useMemo(
    () => compatiblePoseAlternatives(items, references, poseItem),
    [items, references, poseItem],
  );
  const [comparisonReferences, setComparisonReferences] = useState<ImageReference[]>([]);
  useEffect(() => {
    const owned: string[] = [];
    setComparisonReferences(
      (job?.references || []).map((reference) => {
        if (!('file' in reference)) return reference;
        const source = URL.createObjectURL(reference.file);
        owned.push(source);
        return {
          ...reference,
          variant: { ...reference.variant, thumbnail: source, image: source, original: source },
        };
      }),
    );
    return () => owned.forEach(URL.revokeObjectURL);
  }, [job?.references]);
  /**
   * 「后台接续」的任务（切页/刷新后接着等同一个结果）里，参考图序列化不进 localStorage，
   * job.references 是空数组 —— 这时双列/叠加两个按钮点了画面不变，看起来像功能缺失。
   * 用左侧当前仍选中的参考图兜底；真的一个参考都没有时才算「无法对比」。
   */
  const compareOptions = comparisonReferences.length
    ? comparisonReferences
    : job?.result
      ? references
      : [];
  const compared = compareOptions.find((ref) => ref.kind === compareKind) || compareOptions[0];
  /** 只有「有结果 + 能找到参考图」时，双列/叠加才有东西可比 */
  const canCompare = Boolean(job?.result && compared);
  useEffect(() => {
    setSize(config.size);
    setQuality(config.quality);
  }, [config.size, config.quality]);
  useEffect(() => {
    void listGenerationHistory()
      .then(setHistory)
      .catch(() => setHistoryError(true));
    return () => restoredUrls.current.forEach(URL.revokeObjectURL);
  }, []);
  useEffect(() => {
    setImageFailed(false);
  }, [job?.result]);
  useEffect(() => {
    if (!loading) return;
    setElapsed(0);
    const started = Date.now();
    const timer = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [job, loading]);
  useEffect(() => {
    if (!pendingPoseGeneration.current || poseItem?.id !== pendingPoseGeneration.current) return;
    pendingPoseGeneration.current = null;
    if (missing.length || !ready || !autoPrompt.trim() || loading || characterLoading) return;
    onRun(references, autoPrompt, { size, quality });
  }, [
    poseItem?.id,
    references,
    autoPrompt,
    missing.length,
    ready,
    loading,
    characterLoading,
    onRun,
    size,
    quality,
  ]);
  useEffect(() => {
    if (!job?.result || job.status !== 'success' || savedResult.current === job || job.restored)
      return;
    savedResult.current = job;
    const completed = job;
    void (async () => {
      try {
        const image = await readResultBlob(completed.result!);
        await saveGenerationRecord({
          id: randomId(),
          createdAt: Date.now(),
          model: completed.model,
          size: completed.size || config.size,
          quality: completed.quality || config.quality,
          prompt: completed.prompt,
          references: completed.references,
          image,
        });
        setHistory(await listGenerationHistory());
        setHistoryError(false);
      } catch {
        setHistoryError(true);
        notify(t.historySaveFailed);
      }
    })();
  }, [job, config.size, config.quality, notify, t.historySaveFailed]);

  function openImage(source: string, alt: string, filename: string) {
    setLightbox({ source, downloadSource: source, filename, alt });
  }
  async function restore(record: GenerationRecord) {
    const restoredRefs = record.references.map((ref) => {
      if (!('file' in ref)) return ref;
      const source = URL.createObjectURL(ref.file);
      restoredUrls.current.push(source);
      return {
        ...ref,
        variant: { ...ref.variant, image: source, original: source, thumbnail: source },
      };
    });
    const source = URL.createObjectURL(record.image);
    restoredUrls.current.push(source);
    setCustomPrompt({ text: record.prompt, references: referenceFingerprint(restoredRefs) });
    setStyle('none');
    setExtra('');
    setSize(record.size);
    setQuality(record.quality);
    onRestore(record, restoredRefs, source);
    setHistoryOpen(false);
  }
  function run() {
    if (missing.length || !ready || !prompt.trim() || loading || characterLoading) return;
    onRun(references, prompt, { size, quality });
  }
  function changePose() {
    if (
      !poseAlternatives.length ||
      missing.length ||
      !ready ||
      loading ||
      characterLoading
    )
      return;
    const nextPose = poseAlternatives[Math.floor(Math.random() * poseAlternatives.length)];
    pendingPoseGeneration.current = nextPose.id;
    setCustomPrompt(null);
    onChoose(nextPose);
  }
  return (
    <section className="image-studio" aria-label={t.title}>
      <div className="studio-heading">
        <div>
          <h1>{t.title}</h1>
          <p>{t.intro}</p>
        </div>
        <div className="studio-heading-actions">
          <button
            className="secondary-button"
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen(!historyOpen)}
          >
            <History size={16} />
            {t.history}
            {history.length > 0 && <small>{history.length}</small>}
          </button>
          <StudioModelPicker
            lang={lang}
            onOpenSettings={onSettings}
            onChange={(id, name) => {
              setModelReady(Boolean(id));
              setModelName(name);
            }}
          />
        </div>
      </div>
      <div className="studio-layout">
        <section className="studio-controls" aria-label={t.references}>
          <div className="studio-section-heading">
            <h2>{t.references}</h2>
            <div className="studio-randomize-group">
              <select
                className="studio-randomize-scope"
                aria-label={t.randomScope}
                disabled={loading || characterLoading}
                value={randomScope}
                onChange={(event) => setRandomScope(event.target.value as RandomScope)}
              >
                <option value="similar">{t.randomSimilar}</option>
                <option value="all">{t.randomAll}</option>
              </select>
              <button
                type="button"
                className="studio-randomize"
                disabled={loading || characterLoading}
                onClick={() => {
                  for (const kind of kinds) {
                    const current = references.find((reference) => reference.kind === kind);
                    const pool = randomCandidates(items, kind, current, randomScope);
                    if (pool.length) onChoose(pool[Math.floor(Math.random() * pool.length)]);
                  }
                  setCustomPrompt(null);
                }}
              >
                <Shuffle size={13} />
                {t.randomize}
              </button>
            </div>
          </div>
          <div className="studio-reference-slots">
            {kinds.map((kind) => {
              const ref = references.find((value) => value.kind === kind),
                Icon = referenceIcons[kind];
              return (
                <div
                  className="studio-reference-slot"
                  key={kind}
                  onDragOver={(event) => {
                    if (kind !== 'pose' && !loading) event.preventDefault();
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    if (kind !== 'pose' && !loading && event.dataTransfer.files[0]) {
                      onUpload(event.dataTransfer.files[0], kind);
                      setCustomPrompt(null);
                    }
                  }}
                  onPaste={(event) => {
                    const file = event.clipboardData.files[0];
                    if (kind !== 'pose' && !loading && file) {
                      event.preventDefault();
                      onUpload(file, kind);
                      setCustomPrompt(null);
                    }
                  }}
                >
                  <button
                    className={`studio-slot-image ${ref ? 'filled' : ''}`}
                    aria-label={`${t.choose} ${g[kind]}`}
                    disabled={loading}
                    onClick={() => openPicker(kind)}
                  >
                    {ref ? (
                      <RemoteImage
                        src={ref.variant.thumbnail}
                        alt={ref.title[lang]}
                        lang={lang}
                        eager
                      />
                    ) : (
                      <span>
                        <Icon size={27} strokeWidth={1.3} />
                        <Plus size={13} />
                      </span>
                    )}
                    <span className="studio-slot-replace">
                      <Plus size={12} />
                    </span>
                  </button>
                  <div className="studio-slot-label">
                    <strong>{g[kind]}</strong>
                    <small>{kind === 'character' ? t.optional : t.required}</small>
                  </div>
                  <div className="studio-slot-caption">
                    <span>{ref ? ref.title[lang] : t.choose}</span>
                    {ref && (
                      <button
                        className="icon-button"
                        aria-label={`${t.remove}: ${g[kind]}`}
                        disabled={loading}
                        onClick={() => {
                          onRemove(kind);
                          setCustomPrompt(null);
                        }}
                      >
                        <X size={12} />
                      </button>
                    )}
                  </div>
                  {kind !== 'pose' && (
                    <>
                      {kind === 'character' && (
                        <input
                          ref={(input) => {
                            fileInputs.current[kind] = input;
                          }}
                          type="file"
                          accept="image/png,image/jpeg,image/webp"
                          hidden
                          disabled={loading || characterLoading}
                          onChange={(event) => {
                            const file = event.target.files?.[0];
                            event.target.value = '';
                            if (file) {
                              onUpload(file, kind);
                              setCustomPrompt(null);
                            }
                          }}
                        />
                      )}
                      <button
                        className="studio-upload-button"
                        disabled={loading || characterLoading}
                        onClick={() => {
                          if (kind === 'costume') onOpenCostumeUpload();
                          else fileInputs.current[kind]?.click();
                        }}
                      >
                        <ImagePlus size={12} />
                        {kind === 'costume' ? t.uploadCostume : t.upload}
                      </button>
                    </>
                  )}
                </div>
              );
            })}
          </div>
          <p className="studio-upload-note">{t.uploadHint}</p>
          <p className="studio-upload-note">{t.costumeExtractionHint}</p>
          {characterError && (
            <p className="studio-inline-error" role="alert">
              {g[characterError as keyof typeof g] || characterError}
            </p>
          )}
          <div className="studio-pose-options">
            <label className="studio-depth" title={copy[lang].depthHint}>
              <input
                type="checkbox"
                checked={poseDepth}
                disabled={loading || (!poseDepth && (!poseItem || !hasPoseDepth(poseItem)))}
                onChange={(e) => {
                  onDepth(e.target.checked);
                  setCustomPrompt(null);
                }}
              />
              <span>{t.depth}</span>
            </label>
            {poseItem && !hasPoseDepth(poseItem) && (
              <small className="depth-availability-note">{copy[lang].noDepth}</small>
            )}
            {poseItem && poseItem.variants.length > 1 && (
              <label className="studio-angle">
                {t.angle}
                <select
                  aria-label={t.angle}
                  disabled={loading}
                  value={references.find((ref) => ref.kind === 'pose')?.variant.angle || 'front'}
                  onChange={(e) => {
                    onAngle(e.target.value);
                    setCustomPrompt(null);
                  }}
                >
                  {poseItem.variants.map((variant) => (
                    <option key={variant.id} value={variant.angle}>
                      {variant.label[lang]}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>
          <div className="studio-controls-divider" />
          <div className="studio-section-heading">
            <h2>{t.style}</h2>
            <span>{t.optional}</span>
          </div>
          <div className="studio-styles">
            {styleKeys.map((key) => (
              <button
                key={key}
                aria-pressed={style === key}
                disabled={loading}
                onClick={() => {
                  setStyle(key);
                  setCustomPrompt(null);
                }}
              >
                {STYLE_PRESETS[key].label[lang]}
              </button>
            ))}
          </div>
          <label className="studio-field-label" htmlFor="studio-extra">
            {t.extra}
            <small>{t.optional}</small>
          </label>
          <textarea
            id="studio-extra"
            value={extra}
            disabled={loading}
            onChange={(e) => {
              setExtra(e.target.value);
              setCustomPrompt(null);
            }}
            placeholder={t.extraHint}
            rows={3}
          />
          <details className="studio-advanced">
            <summary>
              {t.advanced}
              {customActive && <small>{t.customPrompt}</small>}
            </summary>
            <label className="studio-field-label" htmlFor="studio-size">
              {t.size}
            </label>
            <select
              id="studio-size"
              className="studio-select"
              disabled={loading}
              value={size}
              onChange={(e) => setSize(e.target.value)}
            >
              {supportedSizes.map((value) => (
                <option key={value} value={value}>
                  {value === 'auto' ? g.auto : value.replace('x', ' × ')}
                </option>
              ))}
            </select>
            <label className="studio-field-label" htmlFor="studio-quality">
              {g.quality}
            </label>
            <select
              id="studio-quality"
              className="studio-select"
              disabled={loading}
              value={quality}
              onChange={(e) => setQuality(e.target.value as ImageConfig['quality'])}
            >
              {(['auto', 'low', 'medium', 'high'] as const).map((key) => (
                <option key={key} value={key}>
                  {g[key]}
                </option>
              ))}
            </select>
            <p className="studio-field-note">{g.qualityNote}</p>
            <label className="studio-field-label" htmlFor="studio-prompt">
              {g.prompt}
            </label>
            <textarea
              id="studio-prompt"
              value={prompt}
              rows={7}
              disabled={loading}
              onChange={(e) => setCustomPrompt({ text: e.target.value, references: fingerprint })}
            />
            <button
              className="text-action"
              disabled={loading}
              onClick={() => setCustomPrompt(null)}
            >
              <RotateCcw size={13} />
              {t.resetPrompt}
            </button>
          </details>
          <div className="studio-generate-area">
            <div className="studio-readiness" role="status">
              <span>
                {missing.length
                  ? `${t.missing}${missing.map((kind) => g[kind]).join('、')}`
                  : `${references.length} ${t.ready}`}
              </span>
              <code>
                {modelName || (lang === 'zh' ? '未选择图片模型' : 'No image model selected')}
              </code>
            </div>
            {!ready && (
              <button className="studio-api-hint" onClick={onSettings}>
                <Settings2 size={13} />
                {t.config}
                <ArrowRight size={13} />
              </button>
            )}
            <button
              className="primary-button studio-generate-button"
              disabled={
                loading || !ready || missing.length > 0 || !prompt.trim() || characterLoading
              }
              onClick={run}
            >
              {loading ? <LoaderCircle size={17} className="spinner" /> : <Sparkles size={17} />}
              {loading ? g.generating : t.generate}
              <ArrowRight size={15} />
            </button>
            <p className="studio-settings-note">{ready ? t.keepWorking : t.settingsHint}</p>
          </div>
        </section>
        <section className="studio-result" aria-label={g.generated}>
          <div className="studio-result-toolbar">
            <div className="generation-preview-switch" role="group" aria-label={g.previewMode}>
              {(['result', 'split', 'overlay'] as const).map((key) => {
                const disabled = key === 'result' ? !job?.result || loading : loading || !canCompare;
                return (
                  <button
                    key={key}
                    disabled={disabled}
                    aria-pressed={mode === key}
                    title={
                      key === 'result'
                        ? undefined
                        : loading
                          ? g.generating
                          : !job?.result
                            ? g.compareNeedResult
                            : !compared
                              ? g.compareNoReference
                              : undefined
                    }
                    onClick={() => setMode(key)}
                  >
                    {key === 'result' ? t.resultOnly : key === 'split' ? g.sideBySide : g.overlay}
                  </button>
                );
              })}
            </div>
            {job?.result && (
              <button
                className="icon-button"
                aria-label={g.openImage}
                onClick={() => openImage(job.result!, g.generated, 'generated-character')}
              >
                <Maximize2 size={17} />
              </button>
            )}
          </div>
          {job?.result && mode !== 'result' && canCompare && (
            <label className="studio-compare-label">
              {t.compare}
              <select
                value={compared?.kind}
                onChange={(e) => setCompareKind(e.target.value as Kind)}
              >
                {compareOptions.map((ref) => (
                  <option key={ref.kind} value={ref.kind}>
                    {g[ref.kind]}
                  </option>
                ))}
              </select>
              {mode === 'overlay' && <span>{g.overlayHint}</span>}
            </label>
          )}
          {job?.result && mode !== 'result' && !compared && (
            <p className="studio-compare-note">{g.compareNoReference}</p>
          )}
          <div className={`studio-canvas ${mode === 'split' && compared ? 'studio-split' : ''}`}>
            {loading ? (
              <div className="studio-placeholder" role="status">
                <LoaderCircle size={31} className="spinner" />
                <h2>{g.waiting}</h2>
                <p>{t.loadingHint}</p>
                <span className="studio-elapsed">
                  <Clock3 size={13} />
                  {t.elapsed} {elapsed} {t.seconds}
                </span>
                <button className="secondary-button" onClick={onCancel}>
                  {t.cancel}
                </button>
              </div>
            ) : job?.status === 'error' || job?.status === 'cancelled' ? (
              <div className="studio-placeholder studio-failed" role="alert">
                <RotateCcw size={28} />
                <h2>{job.status === 'cancelled' ? g.cancelled : g.failed}</h2>
                <p style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{job.status === 'cancelled' ? t.keepWorking : job.error}</p>
                {job.status === 'error' && (
                  <button
                    className="secondary-button"
                    onClick={async (event) => {
                      const button = event.currentTarget;
                      const origin = button.textContent;
                      const text = redactDiagnostic(job.error || '');
                      try {
                        await copyText(text);
                        button.textContent = lang === 'zh' ? '已复制' : 'Copied';
                        setTimeout(() => { button.textContent = origin; }, 1600);
                      } catch {
                        // 复制被浏览器拦截时给一个可手动选择的应用内弹窗
                        setDiagnostics(text);
                      }
                    }}
                  >
                    {lang === 'zh' ? '复制诊断信息' : 'Copy diagnostics'}
                  </button>
                )}
                {job.references.length > 0 ? (
                  <button
                    className="primary-button"
                    disabled={!ready}
                    onClick={() =>
                      onRun(job.references, job.prompt, {
                        size: job.size || size,
                        quality: job.quality || quality,
                      })
                    }
                  >
                    <RotateCcw size={15} />
                    {g.retry}
                  </button>
                ) : (
                  // 接续后台任务时参考图没随任务保留：提示回左侧重选，而不是给一个点了会报错的按钮
                  <p className="studio-resume-note">
                    {lang === 'zh'
                      ? '这次是刚从后台接续的任务，参考图未保留；需要重生成请回左侧重新选择。'
                      : 'Resumed from a background job, so references were not kept. Re-select them on the left to regenerate.'}
                  </p>
                )}
              </div>
            ) : job?.result ? (
              imageFailed ? (
                <div className="studio-placeholder">
                  <p>{g.imageFailed}</p>
                  <button
                    className="secondary-button"
                    onClick={() => {
                      setImageFailed(false);
                      setAttempt(attempt + 1);
                    }}
                  >
                    {g.retryImage}
                  </button>
                </div>
              ) : mode === 'overlay' && compared ? (
                <ComparisonWipe
                  key={`${job.result}-${compared.variant.id}-${attempt}`}
                  reference={compared}
                  generated={job.result}
                  lang={lang}
                  onImageError={() => setImageFailed(true)}
                  onOpenReference={() =>
                    openImage(compared.variant.original, compared.title[lang], compared.variant.id)
                  }
                  onOpenGenerated={() => openImage(job.result!, g.generated, 'generated-character')}
                />
              ) : (
                <>
                  {mode === 'split' && compared && (
                    <div className="studio-result-image">
                      <span className="studio-image-tag">{g[compared.kind]}</span>
                      <button
                        aria-label={`${g.openImage}: ${g[compared.kind]}`}
                        onClick={() =>
                          openImage(
                            compared.variant.original,
                            compared.title[lang],
                            compared.variant.id,
                          )
                        }
                      >
                        <RemoteImage
                          src={compared.variant.image}
                          alt={compared.title[lang]}
                          lang={lang}
                          eager
                          retryable
                        />
                      </button>
                      <ImageDownloadButton
                        source={compared.variant.original}
                        filename={compared.variant.id}
                        lang={lang}
                      />
                    </div>
                  )}
                  <div className="studio-result-image">
                    <span className="studio-image-tag">{g.generated}</span>
                    <button
                      aria-label={`${g.openImage}: ${g.generated}`}
                      onClick={() => openImage(job.result!, g.generated, 'generated-character')}
                    >
                      <img
                        key={`${job.result}-${attempt}`}
                        src={job.result}
                        alt={g.generated}
                        referrerPolicy="no-referrer"
                        onError={() => setImageFailed(true)}
                      />
                    </button>
                  </div>
                </>
              )
            ) : (
              <div className="studio-placeholder studio-empty">
                <div className="studio-empty-composition">
                  {kinds.map((kind, index) => {
                    const ref = references.find((value) => value.kind === kind),
                      Icon = referenceIcons[kind];
                    return (
                      <div key={kind}>
                        {index > 0 && <Plus size={14} />}
                        <button
                          onClick={() => openPicker(kind)}
                          aria-label={`${t.choose} ${g[kind]}`}
                        >
                          {ref ? (
                            <RemoteImage
                              src={ref.variant.thumbnail}
                              alt={ref.title[lang]}
                              lang={lang}
                            />
                          ) : (
                            <Icon size={29} strokeWidth={1.2} />
                          )}
                        </button>
                      </div>
                    );
                  })}
                </div>
                <h2>{t.emptyTitle}</h2>
                <p>{t.emptyHint}</p>
                {!ready && (
                  <button className="secondary-button" onClick={onSettings}>
                    <Settings2 size={15} />
                    {t.noConfig}
                  </button>
                )}
              </div>
            )}
          </div>
          {job && (
            <div className="studio-result-meta">
              <span>
                {loading ? (
                  g.generating
                ) : job.status === 'success' ? (
                  <>
                    <Check size={12} />
                    {g.success}
                  </>
                ) : job.status === 'cancelled' ? (
                  g.cancelled
                ) : (
                  g.failed
                )}
              </span>
              <code>
                {job.model} · {job.size || size}
              </code>
            </div>
          )}
          {job?.result && job.status === 'success' && (
            <>
              <div className="studio-result-actions">
                <ImageDownloadButton
                  source={job.result}
                  filename="generated-character"
                  lang={lang}
                  showLabel
                />
                <button
                  className="secondary-button studio-reuse"
                  disabled={loading || sheetBusy || references.length === 0}
                  onClick={() => void exportSheet()}
                  title={t.sheetHint}
                >
                  <Layers2 size={15} />
                  {sheetBusy ? t.sheetBusy : t.sheet}
                </button>
                <button
                  className="secondary-button studio-reuse"
                  disabled={
                    loading ||
                    !ready ||
                    missing.length > 0 ||
                    !prompt.trim() ||
                    characterLoading ||
                    poseAlternatives.length === 0
                  }
                  onClick={changePose}
                >
                  <Shuffle size={15} />
                  {t.reuse}
                  <ArrowRight size={14} />
                </button>
              </div>
              <p className="studio-result-note">{t.resultHint}</p>
              <p className="studio-result-note">{t.savedToLibrary}</p>
            </>
          )}
        </section>
      </div>
      {historyOpen && (
        <Modal
          onClose={() => setHistoryOpen(false)}
          label={t.history}
          className="studio-history-drawer"
        >
          <section className="studio-history">
            <div className="studio-section-heading">
              <h2>{t.history}</h2>
              <button
                className="icon-button"
                onClick={() => setHistoryOpen(false)}
                aria-label={g.close}
              >
                <X size={17} />
              </button>
            </div>
            <p>{t.historyHint}</p>
            {historyError && (
              <p className="studio-inline-error" role="alert">
                {t.historyFailed}
              </p>
            )}
            <div className="studio-history-grid">
              {history.map((record) => (
                <HistoryThumbnail
                  key={record.id}
                  record={record}
                  lang={lang}
                  onRestore={() => {
                    if (!loading) void restore(record);
                  }}
                  onDelete={() => {
                    void deleteGenerationRecord(record.id)
                      .then(() => {
                        setHistory((rows) => rows.filter((row) => row.id !== record.id));
                        notify(t.historyDeleted);
                      })
                      .catch(() => setHistoryError(true));
                  }}
                />
              ))}
            </div>
            {!history.length && <p>{t.historyEmpty}</p>}
          </section>
        </Modal>
      )}
      {picker && (
        <ReferencePicker
          kind={picker}
          items={items}
          lang={lang}
          poseDepth={poseDepth}
          depthDisabled={loading}
          onDepth={(value) => {
            onDepth(value);
            setCustomPrompt(null);
          }}
          onClose={() => setPicker(null)}
          materials={pickerMaterials}
          materialsLoading={pickerMaterialsLoading}
          materialsError={pickerMaterialsError}
          onChooseMaterial={(material) => void chooseMaterial(material)}
          onRetryMaterials={() => void (picker && picker !== 'pose' && loadPickerMaterials(picker))}
          onChoose={(item, angle) => {
            onChoose(item, angle);
            setPicker(null);
          }}
        />
      )}
      {lightbox && <ImageLightbox {...lightbox} lang={lang} onClose={() => setLightbox(null)} />}
      {diagnostics && (
        <Modal
          label={lang === 'zh' ? '诊断信息' : 'Diagnostics'}
          className="diagnostics-modal"
          onClose={() => setDiagnostics('')}
        >
          <div className="diagnostics-head">
            <h3>{lang === 'zh' ? '诊断信息' : 'Diagnostics'}</h3>
            <button className="icon-button" aria-label={lang === 'zh' ? '关闭' : 'Close'} onClick={() => setDiagnostics('')}>
              <X size={18} />
            </button>
          </div>
          <p className="diagnostics-note">
            {lang === 'zh'
              ? '浏览器拦截了自动复制，下面内容已全选，按 Ctrl/⌘ + C 复制即可。'
              : 'Automatic copy was blocked. The text below is selected — press Ctrl/⌘ + C.'}
          </p>
          <textarea
            className="diagnostics-body"
            readOnly
            autoFocus
            value={diagnostics}
            onFocus={(event) => event.currentTarget.select()}
          />
          <div className="diagnostics-actions">
            <button className="primary-button" onClick={() => setDiagnostics('')}>
              {lang === 'zh' ? '关闭' : 'Close'}
            </button>
          </div>
        </Modal>
      )}
    </section>
  );
}
