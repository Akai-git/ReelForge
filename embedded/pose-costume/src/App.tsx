import { downloadFilename } from './download-filename';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowRight,
  ArrowUpRight,
  Bookmark,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  Globe2,
  Grid2X2,
  Images,
  Info,
  Layers2,
  LayoutPanelLeft,
  LoaderCircle,
  PersonStanding,
  Plus,
  RotateCcw,
  Search,
  Shirt,
  Sparkles,
  UserRound,
  X,
} from 'lucide-react';
import { copy } from './i18n';
import { hasPoseDepth, isDepthVariant, withPoseDepth } from './pose-depth';
import { Modal, RemoteImage } from './ui';
import { PlatformSettingsButton, PlatformSettingsDialog } from './platform-settings';
import { GenerationStudio } from './generation-studio';
import { studioCopy } from './studio-copy';
import { extractCostume } from './costume-extraction';
import { CostumeExtractionDialog } from './costume-extraction-ui';
import { CostumeStudio } from './costume-studio';
import { CostumeMaterials } from './costume-materials';
import { CharacterMaterialsPanel, GeneratedImagesPanel } from './my-library';
import { generationCopy } from './generation-copy';
import {
  imageConfigReady,
  ImageGenerationError,
  loadImageConfig,
  normalizeImageConfig,
  readPendingReferenceJob,
  snapshotReferences,
  startReferenceJob,
  validateReferenceFile,
  waitReferenceJob,
  writePendingReferenceJob,
} from './generation';
import type {
  UploadedImageReference,
  GenerationJob,
  ImageConfig,
  ImageReference,
  PendingReferenceJob,
} from './generation';
import {
  angles,
  copyText,
  filterReferences,
  readTagFilters,
  referenceTagLabel,
  sortItems,
  storageGet,
  storageSet,
} from './library';
import { resolveCustomAssets } from './custom-assets';
import { ReferenceFilters, ReferenceBadges, CategoryFilter } from './reference-filters';
import { FilterSelect } from './filter-select';
import type { Sort, View } from './library';
import type { Catalog, Lang, Reference, Variant } from './types';

type Board = { pose?: string; costume?: string; character?: string };
const initialParams = new URLSearchParams(window.location.search);
const isLanguage = (v: unknown): v is Lang => v === 'zh' || v === 'en';
const isIds = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((id) => typeof id === 'string');
const isBoard = (v: unknown): v is Board =>
  !!v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  ['pose', 'costume', 'character'].every(
    (k) => !(k in v) || typeof (v as Record<string, unknown>)[k] === 'string',
  );
const viewParam = initialParams.get('view');

export default function App() {
  const [lang, setLang] = useState<Lang>(() => {
    const value = initialParams.get('lang');
    return isLanguage(value)
      ? value
      : storageGet('opc-language', navigator.language.startsWith('zh') ? 'zh' : 'en', isLanguage);
  });
  const t = copy[lang];

  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [failed, setFailed] = useState(false);
  const [reload, setReload] = useState(0);
  // 嵌入平台后由平台侧栏下发视图；默认落在「姿势参考」，不再有「全部参考」
  const embed = useRef(
    initialParams.get('embed') === '1' || window.self !== window.top,
  ).current;
  const [view, setView] = useState<View>(
    ['pose', 'costume', 'character', 'saved', 'studio', 'generated'].includes(viewParam || '')
      ? (viewParam as View)
      : 'pose',
  );
  const [query, setQuery] = useState(initialParams.get('q') || '');
  const [category, setCategory] = useState(initialParams.get('category') || 'all');
  const [hair, setHair] = useState(initialParams.get('hair') || 'all');
  const [tag, setTag] = useState(readTagFilters(initialParams).tag);
  const [style, setStyle] = useState(readTagFilters(initialParams).style);
  const [country, setCountry] = useState(initialParams.get('country') || 'all');
  const [kind, setKind] = useState(
    viewParam === 'saved' &&
      ['pose', 'costume', 'character'].includes(initialParams.get('kind') || '')
      ? initialParams.get('kind')!
      : 'all',
  );
  // 服装参考页分两个分类：参考素材 / 我的拆解（商品图与上传图拆完的产物）
  const [costumeTab, setCostumeTab] = useState<'library' | 'mine'>('library');
  const [characterTab, setCharacterTab] = useState<'library' | 'mine'>('library');
  const [materialsRefresh, setMaterialsRefresh] = useState(0);
  const [poseDepth, setPoseDepth] = useState(initialParams.get('depth') === '1');
  const angle = angles.includes(initialParams.get('angle') as (typeof angles)[number])
    ? initialParams.get('angle')!
    : 'front';
  const [cardAngles, setCardAngles] = useState<Record<string, string>>({});
  const [sort, setSort] = useState<Sort>(
    ['name', 'code'].includes(initialParams.get('sort') || '')
      ? (initialParams.get('sort') as Sort)
      : 'curated',
  );
  const [limit, setLimit] = useState(24);
  const [saved, setSaved] = useState(() => storageGet('opc-saved', [], isIds));
  const [board, setBoard] = useState<Board>(() => storageGet('opc-board', {}, isBoard));
  const [characterReference, setCharacterReference] = useState<UploadedImageReference | null>(null);
  const [costumeReference, setCostumeReference] = useState<UploadedImageReference | null>(null);
  const [costumeLoading, setCostumeLoading] = useState(false);
  const [pendingCostume, setPendingCostume] = useState<File | null>(null);
  const [costumeDialogOpen, setCostumeDialogOpen] = useState(false);
  const [extractedCostume, setExtractedCostume] = useState<File | null>(null);
  const [extractionError, setExtractionError] = useState('');
  const costumeController = useRef<AbortController | null>(null);
  const [characterLoading, setCharacterLoading] = useState(false);
  const [characterError, setCharacterError] = useState('');
  const [studioAngle, setStudioAngle] = useState('front');
  const characterTask = useRef(0);
  const costumeTask = useRef(0);
  const [panel, setPanel] = useState<'project' | 'settings' | 'usage' | 'guide' | null>(null);
  const [imageConfig] = useState(loadImageConfig);
  const [generationJob, setGenerationJob] = useState<GenerationJob | null>(null);
  const [pendingJob, setPendingJob] = useState<PendingReferenceJob | null>(readPendingReferenceJob);
  const generationController = useRef<AbortController | null>(null);
  const imageReady = imageConfigReady(imageConfig);
  const [selectedId, setSelectedId] = useState<string | null>(initialParams.get('item'));
  const [detailAngle, setDetailAngle] = useState(initialParams.get('detailAngle') || angle);
  const [toast, setToast] = useState('');
  const [downloadBusy, setDownloadBusy] = useState(false);
  const downloadController = useRef<AbortController | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const loadMoreRef = useRef<HTMLDivElement>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    const base = import.meta.env.BASE_URL;
    setFailed(false);

    const loadJson = (path: string) =>
      fetch(`${base}${path}`, { signal: controller.signal }).then((res) => {
        if (!res.ok) throw Error(`HTTP ${res.status}`);
        return res.json() as Promise<Catalog>;
      });

    const loadFull = () =>
      loadJson('data/catalog.json')
        .then((data) => {
          if (!data.items?.length || !data.stats) throw Error('Invalid reference catalog');
          setCatalog(resolveCustomAssets(data));
        })
        .catch((error) => {
          if (error.name !== 'AbortError') setFailed(true);
        });

    const canUsePreview =
      !initialParams.get('item') &&
      !initialParams.get('q') &&
      !initialParams.get('category') &&
      !initialParams.get('hair') &&
      !initialParams.get('collection') &&
      !initialParams.get('tag') &&
      !initialParams.get('style') &&
      !initialParams.get('country') &&
      (!initialParams.get('sort') || initialParams.get('sort') === 'curated') &&
      (!viewParam || ['all', 'pose', 'costume', 'character'].includes(viewParam));

    if (canUsePreview) {
      loadJson('data/catalog-preview.json')
        .then((data) => {
          if (data.items?.length && data.stats) {
            setCatalog(resolveCustomAssets(data));
          }
        })
        .catch(() => {
          /* Full catalog request handles errors and recovery. */
        })
        .finally(() => {
          if (!controller.signal.aborted) void loadFull();
        });
    } else {
      void loadFull();
    }

    return () => controller.abort();
  }, [reload]);
  useEffect(() => {
    document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    document.title =
      lang === 'zh'
        ? '角色参考库 · ReelForge'
        : 'Character Reference · ReelForge';
    storageSet('opc-language', lang);
  }, [lang]);
  useEffect(() => {
    storageSet('opc-saved', saved);
  }, [saved]);
  useEffect(() => {
    storageSet('opc-board', board);
  }, [board]);
  useEffect(() => {
    setLimit(24);
  }, [query, view, category, hair, tag, style, country, kind, sort]);
  useEffect(() => () => clearTimeout(toastTimer.current), []);
  useEffect(() => () => generationController.current?.abort(), []);
  useEffect(() => () => downloadController.current?.abort(), []);
  useEffect(
    () => () => {
      characterTask.current++;
      costumeTask.current++;
      costumeController.current?.abort();
    },
    [],
  );
  useEffect(() => {
    const preview = characterReference?.variant.image;
    return () => {
      if (preview?.startsWith('blob:')) URL.revokeObjectURL(preview);
    };
  }, [characterReference]);
  useEffect(() => {
    const preview = costumeReference?.variant.image;
    return () => {
      if (preview?.startsWith('blob:')) URL.revokeObjectURL(preview);
    };
  }, [costumeReference]);
  useEffect(() => {
    const url = new URL(window.location.href);
    url.search = '';
    const params: Record<string, string> = {
      lang,
      view,
      ...(query ? { q: query } : {}),
      ...(category !== 'all' ? { category } : {}),
      ...(poseDepth ? { depth: '1' } : {}),
      ...(hair !== 'all' ? { hair } : {}),
      ...(tag !== 'all' ? { tag } : {}),
      ...(style !== 'all' ? { style } : {}),
      ...(country !== 'all' ? { country } : {}),
      ...(kind !== 'all' ? { kind } : {}),
      ...(sort !== 'curated' ? { sort } : {}),
      ...(angle !== 'front' ? { angle } : {}),
      ...(selectedId ? { item: selectedId, detailAngle } : {}),
    };
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    window.history.replaceState(null, '', url);
  }, [
    lang,
    view,
    query,
    category,
    hair,
    tag,
    style,
    country,
    kind,
    sort,
    poseDepth,
    angle,
    selectedId,
    detailAngle,
  ]);

  const notify = useCallback((message: string) => {
    setToast(message);
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(''), 2600);
  }, []);
  const items = useMemo(
    () => (catalog?.items || []).map((item) => (poseDepth ? withPoseDepth(item) : item)),
    [catalog, poseDepth],
  );
  // 扩展分类开关已移除：所有可用素材直接进入列表，不再有 583 条被静默隐藏。
  const eligible = items;
  const byView = useMemo(
    () =>
      eligible.filter(
        (item) =>
          view === 'all' || (view === 'saved' ? saved.includes(item.id) : item.kind === view),
      ),
    [eligible, view, saved],
  );
  const filters = { category, hair, tag, style, country, kind, query };
  const visible = useMemo(
    () =>
      sortItems(
        filterReferences(byView, { category, hair, tag, style, country, kind, query }),
        sort,
        lang,
      ),
    [byView, category, hair, tag, style, country, kind, query, sort, lang],
  );
  useEffect(() => {
    const sentinel = loadMoreRef.current;
    if (
      !sentinel ||
      view === 'studio' ||
      selectedId ||
      panel ||
      limit >= visible.length ||
      !('IntersectionObserver' in window)
    )
      return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        observer.disconnect();
        setLimit((current) => Math.min(current + 24, visible.length));
      },
      { rootMargin: '0px 0px 320px 0px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [visible, limit, view, selectedId, panel]);
  const resultKinds = new Set(visible.map((item) => item.kind));
  const characterCategory = byView.some(
    (item) => item.category.id === category && item.kind === 'character',
  );
  function changeCategory(value: string) {
    setCategory(value);
    if (
      view !== 'character' &&
      kind !== 'character' &&
      !byView.some((item) => item.category.id === value && item.kind === 'character')
    )
      setHair('all');
  }
  const activeFilters = [
    ...(query ? [{ key: 'q', label: `“${query}”`, clear: () => setQuery('') }] : []),
    ...(kind !== 'all'
      ? [
          {
            key: 'kind',
            label: t[kind as 'pose' | 'costume' | 'character'],
            clear: () => {
              setKind('all');
              setCategory('all');
              setHair('all');
            },
          },
        ]
      : []),
    ...(category !== 'all'
      ? [
          {
            key: 'category',
            label: byView.find((item) => item.category.id === category)?.category[lang] || category,
            clear: () => changeCategory('all'),
          },
        ]
      : []),
    ...(tag !== 'all'
      ? [{ key: 'tag', label: referenceTagLabel(tag, lang), clear: () => setTag('all') }]
      : []),
    ...(style !== 'all'
      ? [{ key: 'style', label: referenceTagLabel(style, lang), clear: () => setStyle('all') }]
      : []),
    ...(country !== 'all'
      ? [
          {
            key: 'country',
            label: items.find((item) => item.country?.id === country)?.country?.[lang] || country,
            clear: () => setCountry('all'),
          },
        ]
      : []),
    ...(hair !== 'all'
      ? [
          {
            key: 'hair',
            label: t.hairLengths[hair as keyof typeof t.hairLengths] || hair,
            clear: () => setHair('all'),
          },
        ]
      : []),
  ];
  const hasFilters = activeFilters.length > 0;
  const selected = items.find((item) => item.id === selectedId);
  const selectedIndex = selected ? visible.findIndex((item) => item.id === selected.id) : -1;
  const variant = selected?.variants.find((v) => v.angle === detailAngle) || selected?.variants[0];
  const boardPose = items.find((item) => item.id === board.pose && item.kind === 'pose');
  const boardCostume = items.find((item) => item.id === board.costume && item.kind === 'costume');
  const boardCharacter = items.find(
    (item) => item.id === board.character && item.kind === 'character',
  );
  const activeCharacter: ImageReference | null =
    characterReference ||
    (boardCharacter
      ? {
          kind: 'character',
          title: boardCharacter.title,
          keywords: boardCharacter.keywords,
          variant: boardCharacter.variants[0],
        }
      : null);
  const boardCount =
    Number(!!boardPose) + Number(!!(costumeReference || boardCostume)) + Number(!!activeCharacter);
  const onBoard = (item: Reference) =>
    item.kind === 'character'
      ? !characterReference && board.character === item.id
      : item.kind === 'costume'
        ? !costumeReference && board.costume === item.id
        : board[item.kind] === item.id;
  const studioReferences: ImageReference[] = [];
  for (const item of [boardPose, costumeReference ? undefined : boardCostume]) {
    if (!item) continue;
    const variant =
      item.variants.find(
        (value) => value.angle === (item.kind === 'pose' ? studioAngle : 'front'),
      ) || item.variants[0];
    studioReferences.push({ kind: item.kind, title: item.title, keywords: item.keywords, variant });
  }
  if (costumeReference) studioReferences.push(costumeReference);
  if (activeCharacter) studioReferences.push(activeCharacter);
  const navItems: Array<{
    key: View;
    label: string;
    icon: typeof Grid2X2;
    count: number | string;
  }> = [
    {
      key: 'pose',
      label: t.pose,
      icon: PersonStanding,
      count: eligible.filter((item) => item.kind === 'pose').length,
    },
    {
      key: 'costume',
      label: t.costume,
      icon: Shirt,
      count: eligible.filter((item) => item.kind === 'costume').length,
    },
    {
      key: 'character',
      label: t.character,
      icon: UserRound,
      count: eligible.filter((item) => item.kind === 'character').length,
    },
    {
      key: 'generated',
      label: t.generated,
      icon: Images,
      count: '',
    },
    {
      key: 'saved',
      label: t.saved,
      icon: Bookmark,
      count: eligible.filter((item) => saved.includes(item.id)).length,
    },
    {
      key: 'studio',
      label: studioCopy[lang].title,
      icon: LayoutPanelLeft,
      count: boardCount ? `${boardCount}/3` : '',
    },
  ];
  const pageTitle =
    view === 'studio'
      ? studioCopy[lang].title
      : navItems.find((item) => item.key === view)?.label || t.pose;
  const projectOpen = panel === 'project';
  const mobileLibraryActive = !projectOpen && view !== 'studio' && view !== 'saved';

  // 嵌入平台：平台侧栏点哪一项，这里就切到对应视图（不整页刷新）
  useEffect(() => {
    if (!embed) return;
    const handle = (event: MessageEvent) => {
      const data = event.data || {};
      if (data.type !== 'pose-costume:set-view') return;
      const next = String(data.view || '');
      if (!['pose', 'costume', 'character', 'saved', 'studio', 'generated'].includes(next)) return;
      if (next === 'studio') openStudio();
      else changeView(next as View);
      window.scrollTo({ top: 0 });
    };
    window.addEventListener('message', handle);
    // 告诉父页面监听器已就绪，父页面收到后再下发一次 view，避免 load 早于 React 挂载
    window.parent.postMessage({ type: 'pose-costume:ready' }, '*');
    return () => window.removeEventListener('message', handle);
  }, [embed]);

  // 子应用内部切换（例如空状态跳一键生图）时，回传父页面更新侧栏高亮；
  // 首次挂载不回传，否则 iframe 的默认视图会把父页面已选好的分类覆盖掉
  const firstViewRef = useRef(true);
  useEffect(() => {
    if (!embed) return;
    if (firstViewRef.current) {
      firstViewRef.current = false;
      return;
    }
    window.parent.postMessage({ type: 'pose-costume:view', view }, '*');
  }, [embed, view]);

  function changeView(next: View) {
    setSelectedId(null);
    setPanel(null);
    setCostumeTab('library');
    setCharacterTab('library');
    setView(next);
    setCategory('all');
    setHair('all');
    setTag('all');
    setStyle('all');
    setCountry('all');
    setKind('all');
    setQuery('');
  }
  function resetFilters() {
    setCategory('all');
    setHair('all');
    setTag('all');
    setStyle('all');
    setCountry('all');
    setKind('all');
    setQuery('');
  }
  function save(item: Reference) {
    const exists = saved.includes(item.id);
    setSaved((old) => (exists ? old.filter((id) => id !== item.id) : [...old, item.id]));
    notify(exists ? t.removedToast : t.savedToast);
  }
  function addToBoard(item: Reference) {
    if (item.kind === 'costume') {
      cancelCostumeExtraction();
      setCostumeLoading(false);
      setCostumeReference(null);
      setCharacterError('');
    }
    if (item.kind === 'character') {
      characterTask.current++;
      setCharacterLoading(false);
      setCharacterReference(null);
      setCharacterError('');
    }
    setBoard((old) => ({ ...old, [item.kind]: onBoard(item) ? undefined : item.id }));
    notify(t.boardToast);
  }
  function openDetail(item: Reference) {
    setDetailAngle(cardAngles[item.id] || angle);
    setSelectedId(item.id);
  }
  function setCardAngle(id: string, value: string) {
    setCardAngles((current) => (current[id] === value ? current : { ...current, [id]: value }));
  }
  const step = useCallback(
    (direction: number) => {
      const next = visible[selectedIndex + direction];
      if (selectedIndex >= 0 && next) setSelectedId(next.id);
    },
    [visible, selectedIndex],
  );
  const closeDetail = useCallback(() => setSelectedId(null), []);
  async function clipboard(value: string) {
    try {
      await copyText(value);
      notify(t.copied);
    } catch {
      notify(t.copyFailed);
    }
  }
  async function downloadOriginal(item: Reference, chosenVariant: Variant) {
    if (downloadController.current) return;
    const controller = new AbortController();
    downloadController.current = controller;
    setDownloadBusy(true);
    try {
      const response = await fetch(chosenVariant.original, {
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)]),
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
      });
      if (!response.ok) throw Error('Download failed');
      const blob = await response.blob();
      const extensions: Record<string, string> = {
        'image/png': 'png',
        'image/jpeg': 'jpg',
        'image/webp': 'webp',
      };
      const extension = extensions[blob.type];
      if (!extension || !blob.size) throw Error('Invalid image');
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = downloadFilename(`${item.id}-${chosenVariant.angle}`, extension);
      (document.querySelector('dialog[open]') || document.body).appendChild(link);
      link.click();
      link.remove();
      // Give the browser time to start reading the file before releasing it.
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      notify(t.downloadStarted);
    } catch {
      if (!controller.signal.aborted) notify(t.downloadFailed);
    } finally {
      if (downloadController.current === controller) {
        downloadController.current = null;
        setDownloadBusy(false);
      }
    }
  }
  function cancelGeneration() {
    generationController.current?.abort();
    generationController.current = null;
    // 取消只是「不再等待」：服务端任务会继续跑完，结果照样进「我的生成」
    writePendingReferenceJob(null);
    setPendingJob(null);
    setGenerationJob((old) => (old ? { ...old, status: 'cancelled' } : null));
  }

  /**
   * 一键生图改成服务端后台任务：
   * 提交后只在本地轮询状态，用户切到别的页面（iframe 卸载）也不会打断出图，
   * 回来后用 localStorage 里的任务 id 继续等同一个结果。
   */
  async function runGeneration(
    references: ImageReference[],
    prompt: string,
    options: Pick<ImageConfig, 'size' | 'quality'>,
  ) {
    generationController.current?.abort();
    const controller = new AbortController();
    generationController.current = controller;
    const requestConfig = { ...imageConfig, ...options };
    const model = requestConfig.model.trim();
    const details = { model, references, prompt, ...options };
    setGenerationJob({ ...details, status: 'loading' });
    try {
      const jobId = await startReferenceJob(requestConfig, references, prompt, controller.signal);
      const pending: PendingReferenceJob = {
        id: jobId,
        model,
        prompt,
        size: options.size,
        quality: options.quality,
        startedAt: Date.now(),
        // 存一份可序列化的参考图快照：切页面回来接续时，双列/叠加才有参考可比
        references: snapshotReferences(references),
      };
      writePendingReferenceJob(pending);
      setPendingJob(pending);
      const { url } = await waitReferenceJob(jobId, controller.signal);
      writePendingReferenceJob(null);
      setPendingJob(null);
      if (generationController.current !== controller) return;
      setGenerationJob({ ...details, status: 'success', result: url });
      setMaterialsRefresh((value) => value + 1);
    } catch (failure) {
      writePendingReferenceJob(null);
      setPendingJob(null);
      if (generationController.current !== controller || controller.signal.aborted) return;
      const t = generationCopy[lang];
      const code = failure instanceof ImageGenerationError ? failure.code : 'networkFailed';
      const summary = t[code as keyof typeof t] || t.networkFailed;
      const detail = failure instanceof ImageGenerationError ? failure.message : '';
      setGenerationJob({
        ...details,
        status: 'error',
        error: `${summary}${detail ? `\n${detail}` : ''}`,
      });
    }
  }

  /** 回到页面时接上后台任务：原来在跑的那次继续等，不用重新点生成 */
  useEffect(() => {
    if (!pendingJob) return;
    const controller = new AbortController();
    generationController.current = controller;
    const details = {
      model: pendingJob.model,
      // 接续时用快照里的图库参考兜底，没快照才退化成空（上传图本来也存不下来）
      references: (pendingJob.references || []) as ImageReference[],
      prompt: pendingJob.prompt,
      size: pendingJob.size as ImageConfig['size'],
      quality: pendingJob.quality as ImageConfig['quality'],
    };
    setGenerationJob({ ...details, status: 'loading' });
    void (async () => {
      try {
        const { url } = await waitReferenceJob(pendingJob.id, controller.signal);
        if (controller.signal.aborted) return;
        writePendingReferenceJob(null);
        setPendingJob(null);
        setGenerationJob({ ...details, status: 'success', result: url });
        setMaterialsRefresh((value) => value + 1);
      } catch (failure) {
        if (controller.signal.aborted) return;
        writePendingReferenceJob(null);
        setPendingJob(null);
        const t = generationCopy[lang];
        const code = failure instanceof ImageGenerationError ? failure.code : 'networkFailed';
        const summary = t[code as keyof typeof t] || t.networkFailed;
        const detail = failure instanceof ImageGenerationError ? failure.message : '';
        setGenerationJob({ ...details, status: 'error', error: `${summary}${detail ? `\n${detail}` : ''}` });
      }
    })();
    return () => controller.abort();
    // 只在首次挂载时接续一次；后续任务由 runGeneration 自己管
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  function cancelCostumeExtraction() {
    costumeTask.current++;
    costumeController.current?.abort();
    costumeController.current = null;
    setCostumeLoading(false);
    setPendingCostume(null);
    setCostumeDialogOpen(false);
    setExtractedCostume(null);
    setExtractionError('');
  }
  async function selectReferenceFile(file: File, kind: 'character' | 'costume') {
    if (kind === 'character') return applyReferenceFile(file, kind);
    cancelCostumeExtraction();
    setCostumeDialogOpen(true);
    const task = costumeTask.current;
    try {
      await validateReferenceFile(file, 'costume');
      if (task !== costumeTask.current) return false;
      setPendingCostume(file);
      setCharacterError('');
      return true;
    } catch (error) {
      if (task === costumeTask.current) {
        const code = error instanceof ImageGenerationError ? error.code : 'costumeInvalid';
        setExtractionError(
          generationCopy[lang][code as keyof typeof generationCopy.zh] ||
            generationCopy[lang].costumeInvalid,
        );
      }
      return false;
    }
  }
  async function runCostumeExtraction() {
    if (!pendingCostume || costumeController.current) return;
    try {
      normalizeImageConfig(imageConfig);
    } catch {
      setExtractionError(generationCopy[lang].missingConfig);
      setPanel('settings');
      return;
    }
    const task = ++costumeTask.current;
    const controller = new AbortController();
    costumeController.current = controller;
    setCostumeLoading(true);
    setExtractedCostume(null);
    setExtractionError('');
    let preview = '';
    try {
      const file = await extractCostume(imageConfig, pendingCostume, controller.signal);
      preview = URL.createObjectURL(file);
      const image = new Image();
      image.src = preview;
      await image.decode();
      if (task === costumeTask.current) setExtractedCostume(file);
    } catch (error) {
      if (task === costumeTask.current) {
        const code = error instanceof ImageGenerationError ? error.code : 'networkFailed';
        const detail = error instanceof ImageGenerationError ? error.message : '';
        setExtractionError(
          `${studioCopy[lang].costumeExtractionFailed} ${generationCopy[lang][code as keyof typeof generationCopy.zh] || generationCopy[lang].networkFailed}${detail ? `\n${detail}` : ''}`,
        );
      }
    } finally {
      if (preview) URL.revokeObjectURL(preview);
      if (task === costumeTask.current) {
        costumeController.current = null;
        setCostumeLoading(false);
      }
    }
  }
  async function applyReferenceFile(file: File, kind: 'character' | 'costume', name?: string) {
    const taskRef = kind === 'character' ? characterTask : costumeTask;
    const setLoading = kind === 'character' ? setCharacterLoading : setCostumeLoading;
    const setReference = kind === 'character' ? setCharacterReference : setCostumeReference;
    const task = ++taskRef.current;
    setLoading(true);
    setCharacterError('');
    let preview = '';
    try {
      await validateReferenceFile(file, kind);
      if (task !== taskRef.current) return false;
      preview = URL.createObjectURL(file);
      const image = new Image();
      image.src = preview;
      await image.decode();
      if (task !== taskRef.current) return false;
      setBoard((old) => ({ ...old, [kind]: undefined }));
      setReference({
        kind,
        file,
        title:
          kind === 'character'
            ? { zh: name?.trim() || '人物参考', en: name?.trim() || 'Character reference' }
            : { zh: name?.trim() || '服饰参考', en: name?.trim() || 'Outfit reference' },
        keywords: {
          zh:
            kind === 'character'
              ? '保留所附人物的五官、脸型、发型发色、肤色、体型比例与画风'
              : '采用所附服饰图片中的穿搭、配色、版型和材质，不采用服装模特的身份和姿势',
          en:
            kind === 'character'
              ? 'Preserve the attached character’s face, hairstyle, hair color, skin tone, proportions and visual style'
              : 'Use the outfit, colors, garment shape and materials from the uploaded costume; do not copy the clothing model’s identity or pose',
        },
        variant: {
          id: `${kind}-upload`,
          angle: 'front',
          label:
            kind === 'character' ? { zh: '人物', en: 'Character' } : { zh: '服饰', en: 'Costume' },
          thumbnail: preview,
          image: preview,
          original: preview,
        },
      });
      preview = ''; // Ownership passes to the reference cleanup effect.
      if (kind === 'costume') {
        cancelCostumeExtraction();
        notify(studioCopy[lang].costumeExtracted);
      }
      return true;
    } catch (error) {
      if (task === taskRef.current) {
        const code = error instanceof ImageGenerationError ? error.code : `${kind}Invalid`;
        if (kind === 'costume') setExtractionError(generationCopy[lang].costumeInvalid);
        else setCharacterError(code);
      }
      return false;
    } finally {
      if (preview?.startsWith('blob:')) URL.revokeObjectURL(preview);
      if (task === taskRef.current) {
        setLoading(false);
      }
    }
  }

  function openStudio() {
    setSelectedId(null);
    setPanel(null);
    setView('studio');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  function chooseStudioReference(item: Reference, angle = 'front') {
    if (item.kind === 'costume') {
      cancelCostumeExtraction();
      setCostumeLoading(false);
      setCostumeReference(null);
      setCharacterError('');
    }
    if (item.kind === 'character') {
      characterTask.current++;
      setCharacterLoading(false);
      setCharacterReference(null);
      setCharacterError('');
    }
    if (item.kind === 'pose')
      setStudioAngle(
        item.variants.some((variant) => variant.angle === angle) ? angle : item.variants[0].angle,
      );
    setBoard((old) => ({ ...old, [item.kind]: item.id }));
  }
  function removeStudioReference(kind: Reference['kind']) {
    if (kind === 'costume') {
      cancelCostumeExtraction();
      setCostumeLoading(false);
      setCostumeReference(null);
      setCharacterError('');
    }
    if (kind === 'character') {
      characterTask.current++;
      setCharacterLoading(false);
      setCharacterReference(null);
      setCharacterError('');
    }
    setBoard((old) => ({ ...old, [kind]: undefined }));
  }
  function beginGeneration(item?: Reference) {
    if (item) {
      chooseStudioReference(item);
      if (item.kind === 'pose') setStudioAngle(detailAngle);
    }
    openStudio();
  }
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      const isEditing =
        event.target instanceof HTMLElement &&
        (['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName) ||
          event.target.isContentEditable);
      if (isEditing || view === 'studio') return;
      if (selectedId) {
        if (event.key === 'ArrowLeft') {
          event.preventDefault();
          step(-1);
        }
        if (event.key === 'ArrowRight') {
          event.preventDefault();
          step(1);
        }
      } else if (!panel && event.key === '/') {
        event.preventDefault();
        searchRef.current?.focus();
      }
    };
    document.addEventListener('keydown', handle);
    return () => document.removeEventListener('keydown', handle);
  }, [selectedId, panel, step, view]);

  return (
    <div className={`app-shell${embed ? ' embed' : ''}`}>
      <aside className="sidebar">
        <div className="brand">
          <strong>
            ReelForge<span className="brand-dot">.</span>
          </strong>
          <span className="brand-sub">角色参考库</span>
        </div>
        <nav className="main-nav" aria-label={t.library}>
          {navItems.map(({ key, label, icon: Icon, count }) => (
            <button
              key={key}
              className={view === key ? 'nav-item active' : 'nav-item'}
              aria-current={view === key ? 'page' : undefined}
              onClick={() => (key === 'studio' ? openStudio() : changeView(key))}
            >
              <Icon size={18} />
              <span>{label}</span>
              {count !== '' && <small>{typeof count === 'number' ? count.toLocaleString(lang) : count}</small>}
            </button>
          ))}
        </nav>
      </aside>

      <nav className="mobile-bottom-nav" aria-label={t.mobileNavigation}>
        <button
          className={mobileLibraryActive ? 'active' : ''}
          aria-current={mobileLibraryActive ? 'page' : undefined}
          onClick={() => {
            changeView('pose');
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }}
        >
          <Grid2X2 size={21} strokeWidth={mobileLibraryActive ? 2.4 : 1.9} />
          <span>{t.mobileLibrary}</span>
        </button>
        <button
          className={!projectOpen && view === 'studio' ? 'active' : ''}
          aria-current={!projectOpen && view === 'studio' ? 'page' : undefined}
          onClick={() => {
            openStudio();
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }}
        >
          <Sparkles size={21} strokeWidth={!projectOpen && view === 'studio' ? 2.4 : 1.9} />
          <span>{studioCopy[lang].title}</span>
        </button>
        <button
          className={!projectOpen && view === 'saved' ? 'active' : ''}
          aria-current={!projectOpen && view === 'saved' ? 'page' : undefined}
          onClick={() => {
            changeView('saved');
            window.scrollTo({ top: 0, behavior: 'smooth' });
          }}
        >
          <span className="mobile-nav-icon">
            <Bookmark
              size={21}
              strokeWidth={!projectOpen && view === 'saved' ? 2.4 : 1.9}
              fill={!projectOpen && view === 'saved' ? 'currentColor' : 'none'}
            />
            {saved.length > 0 && <small>{saved.length > 99 ? '99+' : saved.length}</small>}
          </span>
          <span>{t.mobileSaved}</span>
        </button>
        <button
          className={projectOpen ? 'active' : ''}
          aria-current={projectOpen ? 'page' : undefined}
          onClick={() => setPanel('project')}
        >
          <Info size={21} strokeWidth={panel === 'project' ? 2.4 : 1.9} />
          <span>{t.projectAboutShort}</span>
        </button>
      </nav>

      <div className="workspace">
        <header className="topbar">
          <div className="topbar-title">
            <strong>{pageTitle}</strong>
            {view !== 'studio' && view !== 'generated' && !(view === 'character' && characterTab === 'mine') && (
              <small>{visible.length.toLocaleString(lang)} 项</small>
            )}
          </div>
          <div className="header-actions">
            {pendingJob && view !== 'studio' && (
              <button className="header-job-chip" onClick={openStudio} title={t.generatingInBackground}>
                <LoaderCircle size={13} className="spinner" />
                {t.generatingInBackground}
              </button>
            )}
            <PlatformSettingsButton
              lang={lang}
              ready={Boolean(localStorage.getItem('opc-model-id'))}
              onClick={() => setPanel('settings')}
            />
            <button className="header-board" onClick={openStudio} aria-label={t.boardOpen}>
              <LayoutPanelLeft size={17} />
              {boardCount > 0 && <small>{boardCount}</small>}
            </button>
            <button
              className="language-button"
              onClick={() => setLang(lang === 'zh' ? 'en' : 'zh')}
              aria-label={t.language}
            >
              <Globe2 size={16} />
              <span className={lang === 'zh' ? 'current-language' : ''}>中</span>
              <span className="language-slash">/</span>
              <span className={lang === 'en' ? 'current-language' : ''}>EN</span>
            </button>
          </div>
        </header>

        <main
          className={`library-main library-main-${view}${view === 'costume' && costumeTab === 'mine' ? ' costume-mine' : ''}${view === 'character' && characterTab === 'mine' ? ' character-mine' : ''}`}
          hidden={view === 'studio'}
        >
          {view === 'costume' && (
            <CostumeStudio
              lang={lang}
              onApply={(file) => applyReferenceFile(file, 'costume')}
              onOpenSettings={() => setPanel('settings')}
              onGenerated={() => setMaterialsRefresh((value) => value + 1)}
              notify={notify}
            />
          )}
          {view === 'costume' && (
            <>
              <div className="costume-tabs" role="tablist" aria-label={t.costume}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={costumeTab === 'library'}
                  className={costumeTab === 'library' ? 'active' : ''}
                  onClick={() => setCostumeTab('library')}
                >
                  参考素材
                  <small>{(eligible.filter((item) => item.kind === 'costume').length).toLocaleString(lang)}</small>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={costumeTab === 'mine'}
                  className={costumeTab === 'mine' ? 'active' : ''}
                  onClick={() => setCostumeTab('mine')}
                >
                  我的拆解
                </button>
              </div>
              {costumeTab === 'mine' && (
                <CostumeMaterials
                  lang={lang}
                  refreshKey={materialsRefresh}
                  onApply={(file) => applyReferenceFile(file, 'costume')}
                  notify={notify}
                />
              )}
            </>
          )}
          {view === 'character' && (
            <>
              <div className="costume-tabs" role="tablist" aria-label={t.character}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={characterTab === 'library'}
                  className={characterTab === 'library' ? 'active' : ''}
                  onClick={() => setCharacterTab('library')}
                >
                  {t.libraryTab}
                  <small>
                    {eligible
                      .filter((item) => item.kind === 'character')
                      .length.toLocaleString(lang)}
                  </small>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={characterTab === 'mine'}
                  className={characterTab === 'mine' ? 'active' : ''}
                  onClick={() => setCharacterTab('mine')}
                >
                  {t.characterMine}
                </button>
              </div>
              {characterTab === 'mine' && (
                <CharacterMaterialsPanel
                  lang={lang}
                  refreshKey={materialsRefresh}
                  notify={notify}
                  onApply={(file, material) => applyReferenceFile(file, 'character', material.name)}
                />
              )}
            </>
          )}
          {view === 'generated' && (
            <GeneratedImagesPanel
              lang={lang}
              refreshKey={materialsRefresh}
              notify={notify}
              onApply={(file, material) => applyReferenceFile(file, 'character', material.name)}
            />
          )}

          <div className="collection-summary">
            <span>
              <strong>{catalog?.stats.references.toLocaleString(lang) || '—'}</strong>{' '}
              {t.referenceCount}
            </span>
            <i />
            <span>
              <strong>{catalog?.stats.images.toLocaleString(lang) || '—'}</strong> {t.viewCount}
            </span>
            <span className="summary-right">
              <Layers2 size={14} />
              {lang === 'zh' ? '姿势 · 服装 · 人物' : 'POSE · COSTUME · CHARACTER'}
            </span>
          </div>

          <section className="collection" id="collection" aria-labelledby="collection-heading">
            <div className="collection-header">
              <div>
                <h2 id="collection-heading">
                  {pageTitle}
                  <span>{visible.length.toLocaleString(lang)}</span>
                </h2>
              </div>
            </div>
            <div className="library-filter-panel">
              <div className="search-row">
                <div className="search-box">
                  <Search size={19} />
                  <input
                    ref={searchRef}
                    type="search"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder={t.search}
                    aria-label={t.search}
                  />
                  {query ? (
                    <button
                      className="icon-button"
                      aria-label={t.clear}
                      onClick={() => setQuery('')}
                    >
                      <X size={16} />
                    </button>
                  ) : (
                    <kbd>/</kbd>
                  )}
                </div>
              </div>
              <ReferenceFilters
                items={byView}
                lang={lang}
                filters={filters}
                onTag={setTag}
                onStyle={setStyle}
                onCountry={setCountry}
              >
                {view === 'saved' && (
                  <div className="reference-filter-field">
                    <span>{t.kindFilter}</span>
                    <FilterSelect
                      label={t.kindFilter}
                      lang={lang}
                      value={kind}
                      onChange={(value) => {
                        setKind(value);
                        setCategory('all');
                        setHair('all');
                      }}
                      options={[
                        { value: 'all', label: t.allKinds },
                        ...(['pose', 'costume', 'character'] as const).map((value) => {
                          const count = filterReferences(byView, {
                            ...filters,
                            kind: value,
                            category: 'all',
                            hair: 'all',
                          }).length;
                          return {
                            value,
                            label: t[value],
                            count,
                            disabled: !count && kind !== value,
                          };
                        }),
                      ]}
                    />
                  </div>
                )}
                <CategoryFilter
                  items={byView}
                  filters={filters}
                  lang={lang}
                  onChange={changeCategory}
                />
                {(view === 'character' || kind === 'character' || characterCategory) && (
                  <div className="reference-filter-field">
                    <span>{t.hairLength}</span>
                    <FilterSelect
                      label={t.hairLength}
                      lang={lang}
                      value={hair}
                      onChange={setHair}
                      options={[
                        { value: 'all', label: t.allHair },
                        ...(['short', 'medium', 'medium-long', 'long'] as const).map((key) => {
                          const count = filterReferences(byView, { ...filters, hair: key }).length;
                          return {
                            value: key,
                            label: t.hairLengths[key],
                            count,
                            disabled: !count && hair !== key,
                          };
                        }),
                      ]}
                    />
                  </div>
                )}
              </ReferenceFilters>
              {hasFilters && (
                <div className="active-filter-row" role="group" aria-label={t.activeFilters}>
                  <span>{t.activeFilters}</span>
                  {activeFilters.map((filter) => (
                    <button
                      key={filter.key}
                      aria-label={`${t.removeFilter}: ${filter.label}`}
                      onClick={filter.clear}
                    >
                      {filter.label}
                      <X size={12} />
                    </button>
                  ))}
                  <button className="filter-reset" onClick={resetFilters}>
                    {t.clear}
                  </button>
                </div>
              )}
            </div>
            <div className="result-toolbar library-result-toolbar">
              <span aria-live="polite">
                {visible.length.toLocaleString(lang)} {t.results}
              </span>
              <div className="library-display-options" role="group" aria-label={t.displayOptions}>
                {resultKinds.has('pose') && (
                  <label className="pose-depth-switch" title={t.depthHint}>
                    <span>{t.depth}</span>
                    <input
                      type="checkbox"
                      role="switch"
                      checked={poseDepth}
                      disabled={!poseDepth && !visible.some(hasPoseDepth)}
                      onChange={(event) => setPoseDepth(event.target.checked)}
                    />
                    <span className="switch-track" aria-hidden="true" />
                  </label>
                )}
                <label className="sort-control">
                  <span>{t.sort}</span>
                  <select
                    aria-label={t.sort}
                    value={sort}
                    onChange={(e) => setSort(e.target.value as Sort)}
                  >
                    <option value="curated">
                      {resultKinds.size > 1 ? t.curated : t.defaultOrder}
                    </option>
                    <option value="name">{t.name}</option>
                    <option value="code">{t.code}</option>
                  </select>
                </label>
              </div>
            </div>

            {(poseDepth || !visible.some(hasPoseDepth)) &&
              visible.some((item) => item.kind === 'pose' && !hasPoseDepth(item)) && (
                <p className="depth-availability-note" role="status">
                  {visible.some(hasPoseDepth) ? t.depthPartial : t.noDepth}
                </p>
              )}
            {!catalog ? (
              <div className="status-state" role="status">
                {failed ? (
                  <>
                    <Info size={28} />
                    <h3>{t.loadError}</h3>
                    <button className="primary-button" onClick={() => setReload((v) => v + 1)}>
                      <RotateCcw size={15} />
                      {t.retry}
                    </button>
                  </>
                ) : (
                  <>
                    <LoaderCircle className="spinner" size={28} />
                    <p>{t.loading}</p>
                  </>
                )}
              </div>
            ) : visible.length === 0 ? (
              <div className="status-state">
                <div className="empty-symbol">
                  {view === 'saved' && !hasFilters ? <Bookmark size={30} /> : <Search size={30} />}
                </div>
                <h3>{view === 'saved' && !hasFilters ? t.noSaved : t.noResults}</h3>
                <p>{view === 'saved' && !hasFilters ? t.noSavedHint : t.noResultsHint}</p>
                <button
                  className="secondary-button"
                  onClick={() => {
                    resetFilters();
                    if (view === 'saved') changeView('pose');
                  }}
                >
                  {view === 'saved' ? t.introLink : t.clear}
                  <ArrowRight size={15} />
                </button>
              </div>
            ) : (
              <>
                <div className="reference-grid">
                  {visible.slice(0, limit).map((item, index) => {
                    const cardAngle = cardAngles[item.id] || angle;
                    const preview =
                      item.variants.find((v) => v.angle === cardAngle) || item.variants[0];
                    const isSaved = saved.includes(item.id);
                    return (
                      <article className={`reference-card ${item.kind}-card`} key={item.id}>
                        <div className="card-image-wrap">
                          <button
                            className="card-open"
                            onClick={() => openDetail(item)}
                            aria-label={`${t.detail}: ${item.title[lang]}`}
                          >
                            <RemoteImage
                              src={preview.thumbnail}
                              alt={item.title[lang]}
                              lang={lang}
                              eager={index < 4}
                            />
                            <span className="inspect-affordance">
                              <ArrowUpRight size={20} />
                            </span>
                          </button>
                          {item.kind === 'pose' && (
                            <div className="pose-angle-strip" aria-label={t.angles}>
                              {item.variants.map((variant) => (
                                <button
                                  key={variant.id}
                                  type="button"
                                  className={`pose-angle-thumb ${
                                    variant.id === preview.id ? 'active' : ''
                                  }`}
                                  aria-label={variant.label[lang]}
                                  aria-pressed={variant.id === preview.id}
                                  onMouseEnter={() => setCardAngle(item.id, variant.angle)}
                                  onFocus={() => setCardAngle(item.id, variant.angle)}
                                  onClick={() => setCardAngle(item.id, variant.angle)}
                                >
                                  <span className="pose-angle-thumb-image">
                                    <RemoteImage
                                      src={variant.thumbnail}
                                      alt=""
                                      lang={lang}
                                      eager={index < 4}
                                    />
                                  </span>
                                  <span className="pose-angle-thumb-label">
                                    {variant.label[lang]}
                                  </span>
                                </button>
                              ))}
                            </div>
                          )}
                          {/* 只在左上角留类型图标：页面本身已按姿势/服装/人物分组，图上的文字是重复信息 */}
                          <span
                            className="card-type"
                            title={
                              item.kind === 'pose'
                                ? lang === 'zh' ? '姿势' : 'Pose'
                                : item.kind === 'costume'
                                  ? lang === 'zh' ? '服装' : 'Costume'
                                  : lang === 'zh' ? '人物' : 'Character'
                            }
                          >
                            {item.kind === 'pose' ? (
                              <PersonStanding size={13} />
                            ) : item.kind === 'costume' ? (
                              <Shirt size={13} />
                            ) : (
                              <UserRound size={13} />
                            )}
                          </span>
                          <button
                            className={`save-button ${isSaved ? 'is-saved' : ''}`}
                            aria-label={isSaved ? t.unsave : t.save}
                            aria-pressed={isSaved}
                            onClick={() => save(item)}
                          >
                            <Bookmark size={17} fill={isSaved ? 'currentColor' : 'none'} />
                          </button>
                          {item.kind === 'pose' && (
                            <span className="view-count">
                              <Layers2 size={12} />
                              {item.variants.length} {t.views}
                            </span>
                          )}
                        </div>
                        <div className="card-meta">
                          <div className="card-category">
                            <span>{item.category[lang]}</span>
                            <code>{item.code}</code>
                          </div>
                          <button className="card-title" onClick={() => openDetail(item)}>
                            {item.title[lang]}
                          </button>
                          <ReferenceBadges item={item} lang={lang} />
                          {poseDepth && item.kind === 'pose' && !hasPoseDepth(item) && (
                            <small className="depth-availability-note">{t.noDepth}</small>
                          )}
                          <div className="card-bottom">
                            <span>
                              {item.kind === 'character'
                                ? item.series[lang]
                                : item.kind === 'pose'
                                  ? preview.label[lang]
                                  : item.keywords[lang].split(' ').slice(0, 3).join(' · ')}
                            </span>
                            <button
                              className={onBoard(item) ? 'add-pair selected' : 'add-pair'}
                              aria-label={onBoard(item) ? t.removeBoard : t.addBoard}
                              onClick={() => addToBoard(item)}
                            >
                              {onBoard(item) ? <Check size={15} /> : <Plus size={15} />}
                            </button>
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
                <div ref={loadMoreRef} className="load-more">
                  <p>
                    {t.shown} {Math.min(limit, visible.length)} {t.of}{' '}
                    {visible.length.toLocaleString(lang)}
                  </p>
                  {limit < visible.length ? (
                    <button
                      className="secondary-button"
                      onClick={() => setLimit((v) => Math.min(v + 24, visible.length))}
                    >
                      {t.more}
                      <ArrowDown size={15} />
                    </button>
                  ) : (
                    <span>{t.end}</span>
                  )}
                </div>
              </>
            )}
          </section>
        </main>
        <main className="studio-main" hidden={view !== 'studio'}>
          <GenerationStudio
            lang={lang}
            references={studioReferences}
            items={eligible}
            poseItem={boardPose}
            job={generationJob}
            config={imageConfig}
            characterLoading={characterLoading || costumeLoading}
            characterError={characterError}
            poseDepth={poseDepth}
            onDepth={setPoseDepth}
            onChoose={chooseStudioReference}
            onRemove={removeStudioReference}
            onAngle={setStudioAngle}
            onUpload={(file, kind) => void selectReferenceFile(file, kind)}
            onUseCostume={(file, name) => void applyReferenceFile(file, 'costume', name)}
            onUseCharacter={(file, name) => void applyReferenceFile(file, 'character', name)}
            onOpenCostumeUpload={() => {
              cancelCostumeExtraction();
              setCostumeDialogOpen(true);
            }}
            onSettings={() => setPanel('settings')}
            onRun={(references, prompt, options) => void runGeneration(references, prompt, options)}
            onCancel={cancelGeneration}
            notify={notify}
            onRestore={(record, references, source) => {
              if (generationJob?.status === 'loading') return;
              characterTask.current++;
              cancelCostumeExtraction();
              setCostumeLoading(false);
              setCharacterLoading(false);
              setCharacterError('');
              const costume = references.find((ref) => ref.kind === 'costume');
              setCostumeReference(costume && 'file' in costume ? costume : null);
              const character = references.find((ref) => ref.kind === 'character');
              setCharacterReference(character && 'file' in character ? character : null);
              const nextBoard: Board = {};
              for (const reference of references) {
                if ('file' in reference) continue;
                const item = items.find(
                  (item) =>
                    item.kind === reference.kind &&
                    item.variants.some((variant) => variant.id === reference.variant.id),
                );
                if (item) nextBoard[reference.kind] = item.id;
              }
              setBoard(nextBoard);
              const pose = references.find((ref) => ref.kind === 'pose');
              setStudioAngle(pose?.variant.angle || 'front');
              setPoseDepth(!!pose && isDepthVariant(pose.variant));
              setGenerationJob({
                model: record.model,
                prompt: record.prompt,
                references,
                result: source,
                status: 'success',
                size: record.size,
                quality: record.quality,
                restored: true,
              });
            }}
          />
        </main>
      </div>

      {selected && variant && (
        <Modal onClose={closeDetail} label={selected.title[lang]} className="detail-modal">
          <div className="detail-stage">
            <div className="detail-stage-top">
              <span>
                {selected.kind === 'pose'
                  ? (lang === 'zh' ? '姿势参考' : 'POSE STUDY')
                  : selected.kind === 'costume'
                    ? (lang === 'zh' ? '服装参考' : 'COSTUME STUDY')
                    : (lang === 'zh' ? '人物参考' : 'CHARACTER STUDY')}{' '}
                <code>/ {selected.code}</code>
              </span>
              <button
                className="icon-button detail-mobile-close"
                aria-label={t.close}
                onClick={closeDetail}
              >
                <X size={21} />
              </button>
            </div>
            <RemoteImage
              src={variant.image}
              alt={selected.title[lang]}
              lang={lang}
              className="detail-image"
              eager
              retryable
            />
            <div className="detail-pagination">
              <button
                className="icon-button"
                disabled={selectedIndex <= 0}
                aria-label={t.prev}
                onClick={() => step(-1)}
              >
                <ChevronLeft size={22} />
              </button>
              <span>
                {selectedIndex >= 0 ? `${selectedIndex + 1} / ${visible.length}` : selected.code}
              </span>
              <button
                className="icon-button"
                disabled={selectedIndex < 0 || selectedIndex >= visible.length - 1}
                aria-label={t.next}
                onClick={() => step(1)}
              >
                <ChevronRight size={22} />
              </button>
            </div>
          </div>
          <div className="detail-info">
            <div className="detail-info-top">
              <span className="detail-category">{selected.category[lang]}</span>
              <button className="icon-button" aria-label={t.close} onClick={closeDetail}>
                <X size={21} />
              </button>
            </div>
            <code className="detail-code">{selected.id}</code>
            <h2>{selected.title[lang]}</h2>
            <p className="detail-series">{selected.series[lang]}</p>
            <ReferenceBadges item={selected} lang={lang} />
            {selected.kind === 'pose' && (
              <div className="detail-angle-section">
                <h3>{t.angles}</h3>
                <div className="angle-buttons">
                  {selected.variants.map((v) => (
                    <button
                      key={v.id}
                      className={v.id === variant.id ? 'active' : ''}
                      aria-label={v.label[lang]}
                      aria-pressed={v.id === variant.id}
                      onClick={() => setDetailAngle(v.angle)}
                    >
                      <span className="angle-thumbnail">
                        <RemoteImage src={v.thumbnail} alt="" lang={lang} eager />
                        {v.id === variant.id && (
                          <span className="angle-selected">
                            <Check size={10} />
                          </span>
                        )}
                      </span>
                      <span className="angle-label">{v.label[lang]}</span>
                    </button>
                  ))}
                </div>
                {variant.angle !== detailAngle && <p className="angle-missing">{t.missing}</p>}
              </div>
            )}
            <div className="description-section">
              <h3>{t.keywords}</h3>
              <p>{selected.keywords[lang]}</p>
              <div className="reference-description-actions">
                <button className="text-action" onClick={() => clipboard(selected.keywords[lang])}>
                  <Copy size={14} />
                  {t.copyPrompt}
                </button>
                <button
                  className="text-action reference-generate"
                  disabled={!imageReady || characterLoading || costumeLoading}
                  onClick={() => beginGeneration(selected)}
                >
                  <Sparkles size={14} />
                  {generationCopy[lang].generate}
                </button>
                {!imageReady && (
                  <span className="reference-generate-hint">
                    {generationCopy[lang].configureFirst}
                  </span>
                )}
              </div>
            </div>
            <div className="detail-actions">
              <button className="primary-button" onClick={() => addToBoard(selected)}>
                {onBoard(selected) ? <Check size={17} /> : <Plus size={17} />}{' '}
                {onBoard(selected) ? t.removeBoard : t.addBoard}
              </button>
              <div className="detail-action-row">
                <button className="secondary-button" onClick={() => save(selected)}>
                  <Bookmark
                    size={16}
                    fill={saved.includes(selected.id) ? 'currentColor' : 'none'}
                  />
                  {saved.includes(selected.id) ? t.unsave : t.save}
                </button>
                <button
                  className="secondary-button"
                  onClick={() => downloadOriginal(selected, variant)}
                  disabled={downloadBusy}
                  aria-busy={downloadBusy}
                  aria-label={downloadBusy ? t.downloading : t.downloadOriginal}
                  title={downloadBusy ? t.downloading : t.downloadOriginal}
                >
                  {downloadBusy ? (
                    <LoaderCircle size={16} className="spinner" />
                  ) : (
                    <Download size={16} />
                  )}
                </button>
                <button
                  className="secondary-button"
                  onClick={() => clipboard(window.location.href)}
                  aria-label={t.copyLink}
                  title={t.copyLink}
                >
                  <Copy size={16} />
                </button>
              </div>
              <a
                className="original-link"
                href={variant.original}
                target="_blank"
                rel="noopener noreferrer"
              >
                {t.original}
                <ExternalLink size={15} />
              </a>
              <p className="original-note">{t.originalNote}</p>
            </div>
            <p className="key-hint">{t.keys}</p>
          </div>
        </Modal>
      )}

      {costumeDialogOpen && (
        <CostumeExtractionDialog
          lang={lang}
          file={pendingCostume}
          result={extractedCostume}
          loading={costumeLoading}
          error={extractionError}
          onUpload={(file) => void selectReferenceFile(file, 'costume')}
          onExtract={() => void runCostumeExtraction()}
          onUseOriginal={() => {
            if (pendingCostume && !costumeLoading)
              void applyReferenceFile(pendingCostume, 'costume');
          }}
          onConfirm={() => {
            if (extractedCostume && !costumeLoading)
              void applyReferenceFile(extractedCostume, 'costume');
          }}
          onClose={cancelCostumeExtraction}
        />
      )}
      {panel === 'settings' && (
        <PlatformSettingsDialog
          lang={lang}
          onClose={() => setPanel(null)}
          onSaved={() => notify(generationCopy[lang].saved)}
        />
      )}
      {panel === 'guide' && (
        <Modal onClose={() => setPanel(null)} label={t.operationGuide} className="operation-guide-modal">
          <div className="panel-heading">
            <h2>{t.operationGuide}</h2>
            <a
              className="icon-button"
              href={`${import.meta.env.BASE_URL}guide/index.html`}
              target="_blank"
              rel="noopener noreferrer"
              aria-label={lang === 'zh' ? '在新标签页打开操作说明' : 'Open guide in a new tab'}
              title={lang === 'zh' ? '在新标签页打开操作说明' : 'Open guide in a new tab'}
            >
              <ExternalLink size={18} />
            </a>
            <button className="icon-button" aria-label={t.close} onClick={() => setPanel(null)}>
              <X size={22} />
            </button>
          </div>
          <iframe
            src={`${import.meta.env.BASE_URL}guide/index.html?embed=1`}
            title={t.operationGuide}
            onLoad={({ currentTarget }) => {
              currentTarget.contentDocument?.addEventListener('keydown', (event) => {
                if (event.key === 'Escape') setPanel(null);
              });
            }}
          />
        </Modal>
      )}
      {panel === 'usage' && (
        <Modal onClose={() => setPanel(null)} label={t.usage} className="about-modal">
          <div className="panel-heading">
            <div>
              <span className="section-kicker">HOW TO USE</span>
              <h2>{t.aboutTitle}</h2>
            </div>
            <button className="icon-button" aria-label={t.close} onClick={() => setPanel(null)}>
              <X size={22} />
            </button>
          </div>
          <p>{t.aboutIntro}</p>
          <p>
            <a href={`${import.meta.env.BASE_URL}guide/index.html`}>
              {lang === 'zh' ? '查看完整使用指引' : 'Read the full guide (Chinese)'}
            </a>
          </p>
          <h3>{t.aboutHowToTitle}</h3>
          <ul className="usage-steps">
            {t.aboutSteps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ul>
          <h3>{t.aboutUseTitle}</h3>
          <p>
            {t.aboutUse}
            <strong className="usage-restriction">{t.aboutRestriction}</strong>
          </p>
          <p>{t.aboutRights}</p>
          <p>{t.aboutCaveat}</p>
        </Modal>
      )}
      {panel === 'project' && (
        <Modal onClose={() => setPanel(null)} label={t.projectAbout} className="project-modal">
          <div className="panel-heading project-heading">
            <div>
              <span className="section-kicker">REELFORGE · 资产</span>
              <h2>{t.projectAboutTitle}</h2>
            </div>
            <button className="icon-button" aria-label={t.close} onClick={() => setPanel(null)}>
              <X size={22} />
            </button>
          </div>
          <p className="project-intro">{t.projectAboutIntro}</p>
          <div className="project-stats" aria-label={t.projectScale}>
            <div>
              <strong>{catalog?.stats.references.toLocaleString(lang) || '—'}</strong>
              <span>{t.projectReferences}</span>
            </div>
            <div>
              <strong>{catalog?.stats.images.toLocaleString(lang) || '—'}</strong>
              <span>{t.projectImages}</span>
            </div>
            <div>
              <strong>{catalog?.stats.poseGroups.toLocaleString(lang) || '—'}</strong>
              <span>{t.projectPoses}</span>
            </div>
            <div>
              <strong>{catalog?.stats.costumes.toLocaleString(lang) || '—'}</strong>
              <span>{t.projectCostumes}</span>
            </div>
            <div>
              <strong>{catalog?.stats.characters.toLocaleString(lang) || '—'}</strong>
              <span>{t.projectCharacters}</span>
            </div>
          </div>
          <section className="project-section">
            <h3>{lang === 'zh' ? '使用范围' : 'Usage'}</h3>
            <p className="project-intro">
              {lang === 'zh'
                ? '参考图已保存在平台本地，供站内浏览、搭配与生图使用。生成前请在右上角选择图片模型。'
                : 'References are stored locally in the platform for browsing, pairing and image generation. Choose an image model before generating.'}
            </p>
          </section>
        </Modal>
      )}
      {toast && (
        <div className="toast" role="status">
          <Check size={16} />
          {toast}
        </div>
      )}
    </div>
  );
}
