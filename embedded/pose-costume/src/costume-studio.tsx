/**
 * 服装参考页顶部的「服装拆解」工作台。
 *
 * 三种输入：
 * - 商品库选图 / 手动上传：走 /api/reference/decompose，由模型拆成白底服装图；
 * - 已有拆解图：直接取 materials(type=costume) 里已经拆好的图，不再调模型；
 *   手动上传也可以勾「这已经是拆解图」跳过拆解。
 * 拆解结果由后端直接写入图片素材库，生成完通知父级刷新「我的拆解」。
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Check,
  ImagePlus,
  Images,
  LoaderCircle,
  Package,
  RefreshCw,
  Search,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import { ACCESSORIES_KEY, MODEL_KEY } from './platform-settings';
import type { Lang } from './types';

interface ProductRow {
  id: string;
  name: string;
  images: string[];
}

interface MaterialRow {
  id: string;
  name: string;
  url: string;
  preview: string;
}

type Source = 'product' | 'upload' | 'decomposed';
type Accessories = 'keep' | 'remove';

const copy = {
  zh: {
    title: '服装拆解',
    intro: '从商品库选商品图、上传服装图，或直接用已经拆好的图；结果会自动存入图片素材。',
    sourceLabel: '图片来源',
    fromProduct: '商品库选图',
    fromUpload: '手动上传',
    fromDecomposed: '已有拆解图',
    searchProduct: '搜索商品标题…',
    loadingProducts: '正在读取商品库…',
    loadingMaterials: '正在读取拆解素材…',
    emptyProductsTitle: '还没有可拆解的商品图',
    emptyProducts: '先到「商品库」添加带图商品，或直接上传一张服装图。',
    emptyMaterialsTitle: '还没有拆解好的图片',
    emptyMaterials: '先用商品图或上传图生成一张，结果会自动存到这里。',
    emptyResultHint: '选好左侧图片后点「生成拆解图」',
    noMatch: '没有匹配的商品标题',
    retry: '重新加载',
    chooseProduct: '点击商品卡片选中它的主图',
    chooseMaterial: '点击拆解图直接使用',
    chooseFile: '点击上传、拖拽或粘贴图片',
    replaceFile: '更换图片',
    fileHint: '支持 PNG / JPG / WebP，单张不超过 25MB',
    alreadyFlat: '这已经是拆解图，直接使用',
    alreadyFlatHint: '勾选后不再调用模型，直接把这张图加入搭配板。',
    accessories: '生成内容',
    keep: '服装 + 配饰',
    remove: '仅服装',
    accessoriesHint: '配饰＝帽子、围巾、腰带、包袋、首饰、手表、眼镜；纽扣、拉链、印花属于服装本体，始终保留。',
    run: '生成拆解图',
    running: '正在拆解…',
    again: '再拆一次',
    selectedProduct: '已选商品',
    selectedFile: '已选图片',
    selectedMaterial: '已选拆解图',
    nothingSelected: '未选择',
    result: '拆解结果',
    emptyResult: '拆解结果会显示在这里',
    directHint: '这张图已经是拆解结果，不需要再次拆解，可直接加入搭配板。',
    directUse: '直接加入搭配板',
    reprocess: '重新拆解',
    use: '加入搭配板',
    used: '已加入搭配板',
    savedToLibrary: '已自动存入图片素材',
    viewLibrary: '查看图片素材',
    needSource: '先选一张商品图、上传图片，或选一张已有拆解图',
    needModel: '还没有可用的图片模型，先到设置里添加',
    failed: '拆解失败',
    ok: '拆解完成，已存入图片素材',
  },
  en: {
    title: 'Costume breakdown',
    intro: 'Pick a product image, upload a photo, or reuse an image that is already broken down. Results are saved to image assets automatically.',
    sourceLabel: 'Image source',
    fromProduct: 'From products',
    fromUpload: 'Upload',
    fromDecomposed: 'Broken down',
    searchProduct: 'Search product titles…',
    loadingProducts: 'Loading products…',
    loadingMaterials: 'Loading breakdowns…',
    emptyProductsTitle: 'No product images yet',
    emptyProducts: 'Add a product with an image in Products, or upload a costume photo.',
    emptyMaterialsTitle: 'No breakdowns yet',
    emptyMaterials: 'Generate one from a product or upload first; it will be saved here.',
    emptyResultHint: 'Pick an image on the left, then run the breakdown.',
    noMatch: 'No matching product title',
    retry: 'Reload',
    chooseProduct: 'Click a product to use its main image',
    chooseMaterial: 'Click a breakdown to use it directly',
    chooseFile: 'Click, drop or paste an image',
    replaceFile: 'Replace image',
    fileHint: 'PNG / JPG / WebP, up to 25MB',
    alreadyFlat: 'This is already a breakdown',
    alreadyFlatHint: 'Skip the model and add this image to the board directly.',
    accessories: 'Output',
    keep: 'Clothing + accessories',
    remove: 'Clothing only',
    accessoriesHint: 'Accessories: hats, scarves, belts, bags, jewelry, watches, glasses. Buttons, zippers and prints stay.',
    run: 'Break down costume',
    running: 'Working…',
    again: 'Run again',
    selectedProduct: 'Selected product',
    selectedFile: 'Selected image',
    selectedMaterial: 'Selected breakdown',
    nothingSelected: 'None',
    result: 'Result',
    emptyResult: 'The result will appear here',
    directHint: 'This image is already broken down. Add it to the board directly.',
    directUse: 'Add to board',
    reprocess: 'Break down again',
    use: 'Add to board',
    used: 'Added to board',
    savedToLibrary: 'Saved to image assets',
    viewLibrary: 'View assets',
    needSource: 'Pick a product, upload an image, or choose an existing breakdown',
    needModel: 'No image model yet. Add one in settings.',
    failed: 'Breakdown failed',
    ok: 'Done. Saved to image assets.',
  },
};

export function CostumeStudio({
  lang,
  onApply,
  onOpenSettings,
  onGenerated,
  notify,
}: {
  lang: Lang;
  onApply: (file: File) => void;
  onOpenSettings: () => void;
  onGenerated?: () => void;
  notify: (message: string) => void;
}) {
  const t = copy[lang];
  const [source, setSource] = useState<Source>('product');
  const [products, setProducts] = useState<ProductRow[]>([]);
  const [productsLoading, setProductsLoading] = useState(false);
  const [productsError, setProductsError] = useState('');
  const [productQuery, setProductQuery] = useState('');
  const [productId, setProductId] = useState('');
  const [materials, setMaterials] = useState<MaterialRow[]>([]);
  const [materialsLoading, setMaterialsLoading] = useState(false);
  const [materialsError, setMaterialsError] = useState('');
  const [materialId, setMaterialId] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [filePreview, setFilePreview] = useState('');
  const [alreadyFlat, setAlreadyFlat] = useState(false);
  const [accessories, setAccessories] = useState<Accessories>(
    () => (localStorage.getItem(ACCESSORIES_KEY) === 'remove' ? 'remove' : 'keep'),
  );
  const [busy, setBusy] = useState(false);
  const [resultUrl, setResultUrl] = useState('');
  const [savedMaterialId, setSavedMaterialId] = useState('');
  const [error, setError] = useState('');
  const [applied, setApplied] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const task = useRef(0);

  async function loadProducts() {
    setProductsLoading(true);
    setProductsError('');
    try {
      const response = await fetch('/api/products?pageSize=100', { credentials: 'include' });
      const payload: any = await response.json().catch(() => null);
      if (response.status === 401) {
        window.location.assign('/login?redirect=/character-reference');
        return;
      }
      if (!response.ok || payload?.code !== 200) throw Error(payload?.message || `HTTP ${response.status}`);
      const rows: ProductRow[] = (payload?.data?.list || [])
        .map((row: any) => ({
          id: String(row?.id || ''),
          name: String(row?.name || '未命名商品'),
          images: Array.isArray(row?.images) ? row.images.filter((url: unknown) => typeof url === 'string' && url) : [],
        }))
        .filter((row: ProductRow) => row.id && row.images.length);
      setProducts(rows);
    } catch (failure) {
      setProductsError(failure instanceof Error ? failure.message : t.failed);
    } finally {
      setProductsLoading(false);
    }
  }

  async function loadMaterials() {
    setMaterialsLoading(true);
    setMaterialsError('');
    try {
      const response = await fetch('/api/materials?type=costume&pageSize=100', { credentials: 'include' });
      const payload: any = await response.json().catch(() => null);
      if (response.status === 401) {
        window.location.assign('/login?redirect=/character-reference');
        return;
      }
      if (!response.ok || payload?.code !== 200) throw Error(payload?.message || `HTTP ${response.status}`);
      const rows: MaterialRow[] = (payload?.data?.list || []).map((row: any) => ({
        id: String(row?.id || ''),
        name: String(row?.name || '服装拆解'),
        url: String(row?.url || row?.preview || ''),
        preview: String(row?.preview || row?.url || ''),
      })).filter((row: MaterialRow) => row.id && row.url);
      setMaterials(rows);
      // 进来就选第一张：省一次点击，也让右侧预览立刻有内容
      setMaterialId((current) => (current && rows.some((row) => row.id === current) ? current : rows[0]?.id || ''));
    } catch (failure) {
      setMaterialsError(failure instanceof Error ? failure.message : t.failed);
    } finally {
      setMaterialsLoading(false);
    }
  }

  useEffect(() => {
    if (source === 'product' && !products.length && !productsLoading && !productsError) {
      void loadProducts();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source]);

  useEffect(() => {
    const url = file ? URL.createObjectURL(file) : '';
    setFilePreview(url);
    return () => {
      if (url) URL.revokeObjectURL(url);
    };
  }, [file]);

  useEffect(() => {
    localStorage.setItem(ACCESSORIES_KEY, accessories);
  }, [accessories]);

  const filteredProducts = useMemo(() => {
    const keyword = productQuery.trim().toLowerCase();
    if (!keyword) return products;
    return products.filter((row) => row.name.toLowerCase().includes(keyword));
  }, [products, productQuery]);

  const selectedProduct = products.find((row) => row.id === productId);
  const selectedMaterial = materials.find((row) => row.id === materialId);
  /** 已经是拆解结果的图：不再过模型，点了直接进搭配板 */
  const direct = source === 'decomposed' || (source === 'upload' && alreadyFlat);
  const selectedImage = source === 'product'
    ? selectedProduct?.images[0] || ''
    : source === 'decomposed'
      ? selectedMaterial?.preview || selectedMaterial?.url || ''
      : filePreview;
  const selectedLabel = source === 'product'
    ? selectedProduct?.name || t.nothingSelected
    : source === 'decomposed'
      ? selectedMaterial?.name || t.nothingSelected
      : file?.name || t.nothingSelected;
  const canRun = Boolean(
    source === 'product' ? productId : source === 'decomposed' ? materialId : file,
  ) && !busy;

  function resetResult() {
    task.current += 1;
    setResultUrl('');
    setSavedMaterialId('');
    setError('');
    setApplied(false);
  }

  function pickSource(next: Source) {
    if (next === source) return;
    resetResult();
    setSource(next);
    // 每次进「已有拆解图」都重新拉一次：刚在「我的拆解」里上传或删除的图要立刻可见
    if (next === 'decomposed') void loadMaterials();
  }

  async function run() {
    if (!canRun) {
      setError(t.needSource);
      return;
    }
    if (direct) {
      await applyImage(selectedImage, selectedMaterial?.name);
      return;
    }
    if (!localStorage.getItem(MODEL_KEY)) {
      setError(t.needModel);
      onOpenSettings();
      return;
    }
    resetResult();
    const current = ++task.current;
    setBusy(true);
    try {
      const form = new FormData();
      form.set('accessories', accessories);
      form.set('modelId', localStorage.getItem(MODEL_KEY) || '');
      if (source === 'product') {
        form.set('productId', productId);
        if (selectedProduct) form.set('name', `${selectedProduct.name} 拆解`);
      } else if (file) {
        form.set('file', file, file.name || 'costume.png');
        form.set('name', file.name.replace(/\.[^.]+$/, '') || '服装拆解');
      }
      const response = await fetch('/api/reference/decompose', {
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
        throw Error(String(payload?.message || `HTTP ${response.status}`).slice(0, 300));
      }
      if (current !== task.current) return;
      setResultUrl(String(payload?.data?.url || ''));
      setSavedMaterialId(String(payload?.data?.materialId || ''));
      notify(t.ok);
      onGenerated?.();
    } catch (failure) {
      if (current === task.current) {
        setError(`${t.failed}：${failure instanceof Error ? failure.message : ''}`);
      }
    } finally {
      if (current === task.current) setBusy(false);
    }
  }

  /** 把一张已经是拆解结果的图直接交给搭配板（本地文件直接传，素材库地址先取回 Blob） */
  async function applyImage(url: string, name?: string) {
    if (!url) {
      setError(t.needSource);
      return;
    }
    try {
      if (source === 'upload' && file && alreadyFlat) {
        onApply(file);
        setApplied(true);
        notify(t.used);
        return;
      }
      const response = await fetch(url, { credentials: 'include' });
      if (!response.ok) throw Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      const extension = blob.type === 'image/jpeg' ? 'jpg' : blob.type === 'image/webp' ? 'webp' : 'png';
      const filename = (name || 'costume-decomposed').replace(/[\\/:*?"<>|]/g, '-').slice(0, 40);
      onApply(new File([blob], `${filename}.${extension}`, { type: blob.type || 'image/png' }));
      setApplied(true);
      notify(t.used);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t.failed);
    }
  }

  /** 把已有拆解图取回本地并切到上传页签，方便重新拆一次（比如只想去掉配饰） */
  async function reprocess() {
    if (!selectedMaterial) return;
    try {
      const response = await fetch(selectedMaterial.url, { credentials: 'include' });
      if (!response.ok) throw Error(`HTTP ${response.status}`);
      const blob = await response.blob();
      const extension = blob.type === 'image/jpeg' ? 'jpg' : blob.type === 'image/webp' ? 'webp' : 'png';
      const next = new File([blob], `${selectedMaterial.name || 'costume'}.${extension}`, {
        type: blob.type || 'image/png',
      });
      resetResult();
      setFile(next);
      setAlreadyFlat(false);
      setSource('upload');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : t.failed);
    }
  }

  return (
    <section className="costume-studio" aria-label={t.title}>
      <div className="costume-studio-head">
        <div>
          <h3>{t.title}</h3>
          <p>{t.intro}</p>
        </div>
        <div className="costume-studio-switch" role="tablist" aria-label={t.title}>
          <button
            type="button"
            role="tab"
            aria-selected={source === 'product'}
            className={source === 'product' ? 'active' : ''}
            onClick={() => pickSource('product')}
          >
            <Package size={14} />
            {t.fromProduct}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={source === 'upload'}
            className={source === 'upload' ? 'active' : ''}
            onClick={() => pickSource('upload')}
          >
            <Upload size={14} />
            {t.fromUpload}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={source === 'decomposed'}
            className={source === 'decomposed' ? 'active' : ''}
            onClick={() => pickSource('decomposed')}
          >
            <Images size={14} />
            {t.fromDecomposed}
          </button>
        </div>
      </div>

      <div className="costume-studio-grid">
        <div className="costume-studio-source-frame">
          <div className="costume-source-caption">
            <span>{t.sourceLabel}</span>
            <small>{source === 'product' ? t.fromProduct : source === 'upload' ? t.fromUpload : t.fromDecomposed}</small>
          </div>
          <div className="costume-studio-source">
          {source === 'product' ? (
            productsLoading ? (
              <p className="costume-studio-hint">
                <LoaderCircle size={14} className="spinner" /> {t.loadingProducts}
              </p>
            ) : productsError ? (
              <p className="costume-studio-hint error">
                {productsError}
                <button type="button" className="text-action" onClick={() => void loadProducts()}>
                  {t.retry}
                </button>
              </p>
            ) : products.length ? (
              <>
                <div className="product-search">
                  <Search size={14} />
                  <input
                    type="search"
                    value={productQuery}
                    placeholder={t.searchProduct}
                    onChange={(event) => setProductQuery(event.target.value)}
                  />
                  {productQuery && (
                    <button type="button" className="icon-button" aria-label="清除" onClick={() => setProductQuery('')}>
                      <X size={13} />
                    </button>
                  )}
                </div>
                {filteredProducts.length ? (
                  <div className="costume-source-body">
                    <div className="product-strip">
                      {filteredProducts.map((row) => (
                        <button
                          key={row.id}
                          type="button"
                          className={`product-chip ${row.id === productId ? 'active' : ''}`}
                          title={row.name}
                          onClick={() => {
                            resetResult();
                            setProductId(row.id);
                          }}
                        >
                          <img src={row.images[0]} alt="" loading="lazy" />
                          <span>{row.name}</span>
                          {row.id === productId && <Check size={13} className="product-chip-check" />}
                        </button>
                      ))}
                    </div>
                    <p className="costume-studio-hint">{selectedProduct ? selectedProduct.name : t.chooseProduct}</p>
                  </div>
                ) : (
                  <p className="costume-studio-hint">{t.noMatch}</p>
                )}
              </>
            ) : (
              <div className="costume-empty">
                <span className="costume-empty-icon"><Package size={22} strokeWidth={1.6} /></span>
                <strong>{t.emptyProductsTitle}</strong>
                <p>{t.emptyProducts}</p>
                <button type="button" className="secondary-button" onClick={() => pickSource('upload')}>
                  <Upload size={14} />
                  {t.fromUpload}
                </button>
              </div>
            )
          ) : source === 'decomposed' ? (
            materialsLoading ? (
              <p className="costume-studio-hint">
                <LoaderCircle size={14} className="spinner" /> {t.loadingMaterials}
              </p>
            ) : materialsError ? (
              <p className="costume-studio-hint error">
                {materialsError}
                <button type="button" className="text-action" onClick={() => void loadMaterials()}>
                  {t.retry}
                </button>
              </p>
            ) : materials.length ? (
              <div className="costume-source-body">
                <div className="product-strip">
                  {materials.map((row) => (
                    <button
                      key={row.id}
                      type="button"
                      className={`product-chip ${row.id === materialId ? 'active' : ''}`}
                      title={row.name}
                      onClick={() => {
                        resetResult();
                        setMaterialId(row.id);
                      }}
                    >
                      <img src={row.preview || row.url} alt="" loading="lazy" />
                      <span>{row.name}</span>
                      {row.id === materialId && <Check size={13} className="product-chip-check" />}
                    </button>
                  ))}
                </div>
                <p className="costume-studio-hint">{selectedMaterial ? selectedMaterial.name : t.chooseMaterial}</p>
              </div>
            ) : (
              <div className="costume-empty">
                <span className="costume-empty-icon"><Images size={22} strokeWidth={1.6} /></span>
                <strong>{t.emptyMaterialsTitle}</strong>
                <p>{t.emptyMaterials}</p>
                <button type="button" className="secondary-button" onClick={() => pickSource('product')}>
                  <Package size={14} />
                  {t.fromProduct}
                </button>
              </div>
            )
          ) : (
            <>
              <button
                type="button"
                className="costume-upload"
                disabled={busy}
                onClick={() => input.current?.click()}
                onDragOver={(event) => {
                  if (!busy) event.preventDefault();
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  const next = event.dataTransfer.files[0];
                  if (!busy && next) {
                    resetResult();
                    setFile(next);
                  }
                }}
                onPaste={(event) => {
                  const next = event.clipboardData.files[0];
                  if (!busy && next) {
                    event.preventDefault();
                    resetResult();
                    setFile(next);
                  }
                }}
              >
                {filePreview ? <img src={filePreview} alt="" /> : <ImagePlus size={26} strokeWidth={1.4} />}
                <span>{file ? t.replaceFile : t.chooseFile}</span>
              </button>
              <input
                ref={input}
                hidden
                type="file"
                accept="image/png,image/jpeg,image/webp"
                onChange={(event) => {
                  const next = event.target.files?.[0];
                  event.target.value = '';
                  if (next) {
                    resetResult();
                    setFile(next);
                  }
                }}
              />
              <label className="costume-flat-toggle">
                <input
                  type="checkbox"
                  checked={alreadyFlat}
                  disabled={!file || busy}
                  onChange={(event) => {
                    resetResult();
                    setAlreadyFlat(event.target.checked);
                  }}
                />
                <span>{t.alreadyFlat}</span>
              </label>
              <p className="costume-studio-hint">{alreadyFlat ? t.alreadyFlatHint : t.fileHint}</p>
            </>
          )}
        </div>
        </div>

        <div className={`costume-studio-previews${direct ? ' single' : ''}`}>
          {direct ? (
            <figure className="costume-preview single">
              <figcaption>
                <span>{source === 'decomposed' ? t.selectedMaterial : t.selectedFile}</span>
                <small title={selectedLabel}>{selectedLabel}</small>
              </figcaption>
              <div className="costume-preview-box">
                {selectedImage ? <img src={selectedImage} alt="" /> : (
                  <div className="costume-preview-empty">
                    <ImagePlus size={20} strokeWidth={1.5} />
                    <span>{t.nothingSelected}</span>
                  </div>
                )}
              </div>
            </figure>
          ) : (
            <>
              <figure className="costume-preview">
                <figcaption>
                  <span>{source === 'product' ? t.selectedProduct : t.selectedFile}</span>
                  <small title={selectedLabel}>{selectedLabel}</small>
                </figcaption>
                <div className="costume-preview-box">
                  {selectedImage ? <img src={selectedImage} alt="" /> : (
                    <div className="costume-preview-empty">
                      <ImagePlus size={20} strokeWidth={1.5} />
                      <span>{t.nothingSelected}</span>
                    </div>
                  )}
                </div>
              </figure>
              <figure className="costume-preview">
                <figcaption>
                  <span>{t.result}</span>
                  {savedMaterialId && <small>{t.savedToLibrary}</small>}
                </figcaption>
                <div className="costume-preview-box">
                  {resultUrl ? <img src={resultUrl} alt={t.result} /> : (
                    <div className="costume-preview-empty">
                      <Images size={20} strokeWidth={1.5} />
                      <span>{t.emptyResult}</span>
                      <small>{t.emptyResultHint}</small>
                    </div>
                  )}
                  {busy && (
                    <div className="costume-studio-busy">
                      <LoaderCircle size={20} className="spinner" />
                      {t.running}
                    </div>
                  )}
                </div>
              </figure>
            </>
          )}
        </div>

        <div className="costume-studio-controls">
          {direct ? (
            <>
              <p className="costume-studio-hint">{t.directHint}</p>
              <button
                type="button"
                className="primary-button"
                disabled={!canRun || applied}
                onClick={() => void applyImage(selectedImage, selectedMaterial?.name)}
              >
                {applied ? <Check size={15} /> : <Sparkles size={15} />}
                {applied ? t.used : t.directUse}
              </button>
              {source === 'decomposed' && (
                <button
                  type="button"
                  className="secondary-button"
                  disabled={!selectedMaterial || busy}
                  onClick={() => void reprocess()}
                >
                  <RefreshCw size={14} />
                  {t.reprocess}
                </button>
              )}
              {error && <p className="costume-studio-hint error">{error}</p>}
            </>
          ) : (
            <>
              <span className="costume-studio-label">{t.accessories}</span>
              <div className="costume-studio-switch stacked">
                <button
                  type="button"
                  className={accessories === 'keep' ? 'active' : ''}
                  onClick={() => setAccessories('keep')}
                >
                  {t.keep}
                </button>
                <button
                  type="button"
                  className={accessories === 'remove' ? 'active' : ''}
                  onClick={() => setAccessories('remove')}
                >
                  {t.remove}
                </button>
              </div>
              <p className="costume-studio-hint">{t.accessoriesHint}</p>
              <button type="button" className="primary-button" disabled={!canRun} onClick={() => void run()}>
                {busy ? <LoaderCircle size={15} className="spinner" /> : <Sparkles size={15} />}
                {busy ? t.running : resultUrl ? t.again : t.run}
                {!busy && <ArrowRight size={14} />}
              </button>
              {error && <p className="costume-studio-hint error">{error}</p>}
              {resultUrl && (
                <div className="costume-studio-result-actions">
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={applied}
                    onClick={() => void applyImage(resultUrl, 'costume-decomposed')}
                  >
                    {applied ? <Check size={14} /> : <Sparkles size={14} />}
                    {applied ? t.used : t.use}
                  </button>
                  <a className="text-action" href="/material-library" target="_blank" rel="noopener noreferrer">
                    {t.viewLibrary}
                  </a>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
