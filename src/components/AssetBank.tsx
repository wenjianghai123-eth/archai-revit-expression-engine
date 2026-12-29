import React, { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'motion/react';
import {
  AlertCircle,
  ArrowLeft,
  Box,
  Clock,
  Download,
  Eye,
  FileBox,
  HardDrive,
  Image,
  Info,
  Loader2,
  Plus,
  Search,
  Tag,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { AssetModel, PromptTemplate } from '../types';
import { downloadUrl } from '../utils/download';
import { convertModelAsset, deleteModelAsset, listModelAssets, ModelAssetRecord, optimizeModelAsset, uploadModelAsset } from '../lib/api';
import { AspectRatioImage } from './common/AspectRatioImage';
import { ModelProcessingStatus } from './common/ModelProcessingStatus';
import { EnterpriseKnowledgeLibrary } from './knowledge/EnterpriseKnowledgeLibrary';
import {
  formatModelCount,
  formatOptimizationReduction,
  isOptimizationInProgress,
  readOptimizationStatusLabel,
} from './modelAssetUtils';

const ModelPreview = lazy(() => import('./AssetModelPreview').then(module => ({ default: module.AssetModelPreview })));

type ModelCategory = NonNullable<AssetModel['category']>;
type StatusFilter = '全部' | '可用' | '待优化' | '失败';

const STORAGE_KEY = 'archai-model-assets-v1';
const MAX_MODEL_SIZE_MB = 600;
const MAX_MODEL_SIZE_BYTES = MAX_MODEL_SIZE_MB * 1024 * 1024;
const PREVIEWABLE_TYPES = new Set<AssetModel['fileType']>(['glb', 'gltf']);
const ALLOWED_TYPES = new Set<AssetModel['fileType']>(['glb', 'gltf', 'obj', 'dae', 'stl', 'zip']);
const CATEGORIES: Array<'全部' | ModelCategory> = ['全部', '家具', '建筑构件', '景观构件', '灯具', '植物', '装饰品', '未分类'];
const STATUS_FILTERS: StatusFilter[] = ['全部', '可用', '待优化', '失败'];

const SAMPLE_ASSETS: AssetModel[] = [
  {
    id: 'sample-1',
    name: '参考图生成-现代休闲椅',
    fileName: 'modern-lounge-chair.glb',
    fileType: 'glb',
    thumbnail: 'https://images.unsplash.com/photo-1567538096630-e0c55bd6374c?auto=format&fit=crop&q=80&w=360',
    size: '18.4 MB',
    date: '2026-04-20',
    source: 'sample',
    sourceImageName: 'chair-reference.png',
    prompt: '根据参考图生成一张适合室内软装方案的现代休闲椅三维模型。',
    provider: '示例数据',
    status: 'ready',
    qualityStatus: 'usable',
    vertices: '待分析',
    triangles: '待分析',
    materials: '3',
    textures: '待分析',
    tags: ['参考图生成', '软装', '可复用'],
    category: '家具',
    previewable: false,
  },
  {
    id: 'sample-2',
    name: '参考图生成-立面格栅构件',
    fileName: 'facade-louver.gltf',
    fileType: 'gltf',
    thumbnail: 'https://images.unsplash.com/photo-1511818966892-d7d671e672a2?auto=format&fit=crop&q=80&w=360',
    size: '9.7 MB',
    date: '2026-04-18',
    source: 'sample',
    sourceImageName: 'facade-louver-ref.jpg',
    prompt: '保留参考图片中的竖向节奏，生成可用于方案推敲的建筑格栅构件。',
    provider: '示例数据',
    status: 'optimizing',
    qualityStatus: 'warning',
    vertices: '待分析',
    triangles: '待分析',
    materials: '2',
    textures: '待分析',
    tags: ['建筑外立面', '待优化'],
    category: '建筑构件',
    previewable: false,
  },
  {
    id: 'sample-3',
    name: '参考图生成-庭院植物组团',
    fileName: 'garden-plant-cluster.obj',
    fileType: 'obj',
    thumbnail: 'https://images.unsplash.com/photo-1416879595882-3373a0480b5b?auto=format&fit=crop&q=80&w=360',
    size: '12.1 MB',
    date: '2026-04-15',
    source: 'sample',
    sourceImageName: 'plant-cluster-reference.jpg',
    provider: '示例数据',
    status: 'ready',
    qualityStatus: 'unknown',
    vertices: '未知',
    triangles: '未知',
    materials: '未知',
    textures: '未知',
    tags: ['景观', 'OBJ 元数据'],
    category: '植物',
    previewable: false,
  },
];

function getFileExtension(fileName: string): AssetModel['fileType'] {
  const extension = fileName.split('.').pop()?.toLowerCase();
  if (extension === 'glb' || extension === 'gltf' || extension === 'obj' || extension === 'dae' || extension === 'stl' || extension === 'zip') {
    return extension;
  }
  return 'unknown';
}

function validateModelFile(file: File): string | null {
  const fileType = getFileExtension(file.name);

  if (!ALLOWED_TYPES.has(fileType)) {
    return '仅支持上传 .glb、.gltf、.obj、.dae、.stl 文件；暂不支持 FBX 和 SKP 原生文件。';
  }

  if (file.size > MAX_MODEL_SIZE_BYTES) {
    return `模型文件过大，最大支持 ${MAX_MODEL_SIZE_MB}MB。建议压缩模型或导出为 GLB 后重新上传。`;
  }

  return null;
}

function formatFileSize(size: number): string {
  if (size >= 1024 * 1024) {
    return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.max(1, Math.round(size / 1024))} KB`;
}

function createModelThumbnail(fileType: AssetModel['fileType']): string {
  const label = fileType.toUpperCase();
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="360" height="240" viewBox="0 0 360 240">
      <rect width="360" height="240" fill="#f8fafc"/>
      <rect x="42" y="32" width="276" height="176" rx="18" fill="#e2e8f0"/>
      <path d="M180 58 250 98v82l-70 40-70-40V98z" fill="#2563eb" opacity=".9"/>
      <path d="m180 58 70 40-70 40-70-40z" fill="#60a5fa"/>
      <path d="M180 138v82M110 98v82M250 98v82" stroke="#dbeafe" stroke-width="5" opacity=".8"/>
      <text x="180" y="196" text-anchor="middle" font-family="Arial, sans-serif" font-size="22" font-weight="700" fill="#0f172a">${label}</text>
    </svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function mapModelAssetRecord(asset: ModelAssetRecord): AssetModel {
  const convertedUrl = asset.convertedUrl || asset.metadata?.convertedUrl;
  const optimizedUrl = asset.optimizedUrl || asset.metadata?.optimizedUrl;
  const previewUrl = asset.previewUrl || asset.metadata?.previewUrl;
  const conversionStatus = asset.conversionStatus || asset.metadata?.conversionStatus || (asset.fileType === 'obj' || asset.fileType === 'dae' || asset.fileType === 'zip' ? 'idle' : undefined);
  const optimizationStatus = asset.metadata?.optimizationStatus || 'skipped';
  const hasOptimizedPreview = Boolean(optimizedUrl || previewUrl);
  const previewable = Boolean(hasOptimizedPreview || convertedUrl) || PREVIEWABLE_TYPES.has(asset.fileType);
  const faces = asset.metadata?.optimizedFaceCount ?? asset.metadata?.faceCount;
  const vertices = asset.metadata?.optimizedVertexCount ?? asset.metadata?.vertexCount;
  const materials = asset.metadata?.materialCount;
  const textures = asset.metadata?.textureCount;

  return {
    id: asset.id,
    name: asset.originalFilename.replace(/\.[^.]+$/, ''),
    fileName: asset.originalFilename,
    fileType: asset.fileType,
    format: asset.format || asset.fileType,
    modelUrl: optimizedUrl || previewUrl || convertedUrl || asset.url,
    originalUrl: asset.originalUrl || asset.metadata?.originalUrl || asset.url,
    convertedUrl,
    convertedFormat: asset.convertedFormat || asset.metadata?.convertedFormat,
    conversionStatus,
    conversionError: asset.conversionError ?? asset.metadata?.conversionError,
    convertedAt: asset.convertedAt || asset.metadata?.convertedAt,
    previewUrl,
    optimizedUrl,
    thumbnailUrl: asset.thumbnailUrl || asset.metadata?.thumbnailUrl,
    metadata: asset.metadata,
    optimizationStatus,
    optimizationError: asset.metadata?.optimizationError,
    originalFileSize: asset.metadata?.originalFileSize || asset.size,
    optimizedFileSize: asset.metadata?.optimizedFileSize,
    usesOptimizedPreview: hasOptimizedPreview,
    thumbnail: createModelThumbnail(asset.fileType),
    size: formatFileSize(asset.size),
    date: asset.createdAt.slice(0, 10),
    source: 'uploaded',
    provider: '本地后端',
    status: isOptimizationInProgress(optimizationStatus) ? 'optimizing' : optimizationStatus === 'failed' ? 'failed' : 'ready',
    qualityStatus: hasOptimizedPreview || convertedUrl
      ? 'usable'
      : asset.fileType === 'obj' || asset.fileType === 'zip' || asset.fileType === 'stl'
        ? 'unknown'
        : 'usable',
    vertices: formatModelCount(vertices),
    triangles: formatModelCount(faces),
    materials: typeof materials === 'number' ? String(materials) : '待分析',
    textures: typeof textures === 'number' ? String(textures) : '待分析',
    tags: hasOptimizedPreview
      ? ['后端上传', '已轻量化', '可预览']
      : previewable
        ? ['后端上传', '可预览']
        : ['后端上传', asset.fileType === 'obj' ? 'OBJ 元数据' : '待转换'],
    category: '未分类',
    previewable,
    storageWarning: undefined,
  };
}

function readStoredAssets(): AssetModel[] {
  if (typeof window === 'undefined') {
    return SAMPLE_ASSETS;
  }

  const raw = window.localStorage.getItem(STORAGE_KEY);
  if (!raw) {
    return SAMPLE_ASSETS;
  }

  try {
    const parsed = JSON.parse(raw) as AssetModel[];
    return parsed.length > 0 ? parsed : [];
  } catch {
    return SAMPLE_ASSETS;
  }
}

function toPersistableAsset(asset: AssetModel): AssetModel {
  const modelUrl = asset.modelUrl?.startsWith('blob:') ? undefined : asset.modelUrl;
  return {
    ...asset,
    modelUrl,
    previewable: Boolean(asset.convertedUrl || (modelUrl && PREVIEWABLE_TYPES.has(asset.fileType))),
    storageWarning:
      asset.source === 'uploaded'
        ? '模型文件未写入 localStorage。刷新页面后会保留元数据，但预览和下载需要重新上传文件。'
        : asset.storageWarning,
  };
}

function qualityLabel(status: AssetModel['qualityStatus']): string {
  if (status === 'usable') return '可用';
  if (status === 'warning') return '待优化';
  if (status === 'error') return '失败';
  return '未知';
}

function statusLabel(status: AssetModel['status']): string {
  if (status === 'ready') return '可用';
  if (status === 'optimizing') return '待优化';
  if (status === 'failed') return '失败';
  if (status === 'generating') return '生成中';
  return '未知';
}

function sourceLabel(source: AssetModel['source']): string {
  if (source === 'generated') return '生成';
  if (source === 'uploaded') return '上传';
  return '示例';
}

function canConvertAsset(asset: AssetModel): boolean {
  return asset.source === 'uploaded' && (asset.fileType === 'obj' || asset.fileType === 'dae' || asset.fileType === 'zip');
}

function conversionStatusLabel(asset: AssetModel): string {
  if (asset.convertedUrl || asset.conversionStatus === 'succeeded') return '已转换为 GLB';
  if (asset.conversionStatus === 'converting') return '转换中';
  if (asset.conversionStatus === 'failed') return '转换失败';
  return '未转换';
}

function matchesStatusFilter(asset: AssetModel, filter: StatusFilter): boolean {
  if (filter === '全部') return true;
  if (filter === '可用') return asset.status === 'ready' || asset.qualityStatus === 'usable';
  if (filter === '待优化') return asset.status === 'optimizing' || asset.qualityStatus === 'warning';
  return asset.status === 'failed' || asset.qualityStatus === 'error';
}

function AssetBadge({ children, tone = 'slate' }: { children: React.ReactNode; tone?: 'slate' | 'blue' | 'green' | 'amber' | 'red' }) {
  const toneClass = {
    slate: 'bg-slate-100 text-slate-600',
    blue: 'bg-blue-50 text-blue-700',
    green: 'bg-emerald-50 text-emerald-700',
    amber: 'bg-amber-50 text-amber-700',
    red: 'bg-red-50 text-red-600',
  }[tone];

  return <span className={`rounded-full px-2.5 py-1 text-[10px] font-bold ${toneClass}`}>{children}</span>;
}

function DetailRow({ label, value }: { label: string; value?: string }) {
  return (
    <div className="space-y-1">
      <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">{label}</p>
      <p className="text-sm font-semibold text-slate-800">{value || '未知'}</p>
    </div>
  );
}

function AssetModelPreviewLoading() {
  return (
    <div className="flex h-full min-h-[320px] w-full flex-col items-center justify-center gap-4 bg-slate-50">
      <div className="h-11 w-11 animate-spin rounded-full border-4 border-blue-100 border-t-blue-500" />
      <p className="text-xs font-bold text-slate-500">正在按需加载三维预览…</p>
    </div>
  );
}

interface AssetBankProps {
  templates?: PromptTemplate[];
  currentProjectId?: string | null;
  currentUserId?: string;
  isAdmin?: boolean;
  onApplyTemplate?: (template: PromptTemplate) => void;
}

export function AssetBank({
  templates = [],
  currentProjectId,
  currentUserId,
  isAdmin = false,
  onApplyTemplate,
}: AssetBankProps) {
  const [view, setView] = useState<'knowledge' | 'models'>('knowledge');
  if (view === 'knowledge') {
    return (
      <EnterpriseKnowledgeLibrary
        templates={templates}
        currentProjectId={currentProjectId}
        currentUserId={currentUserId}
        isAdmin={isAdmin}
        onApplyTemplate={onApplyTemplate}
        onOpenModelLibrary={() => setView('models')}
      />
    );
  }
  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <div className="shrink-0 border-b border-slate-200 bg-white px-3 py-2">
        <button type="button" onClick={() => setView('knowledge')} className="inline-flex items-center gap-2 rounded-xl border border-slate-200 px-3 py-2 text-xs font-black text-slate-700 hover:border-blue-300 hover:text-blue-700">
          <ArrowLeft className="h-4 w-4" />
          返回企业素材知识库
        </button>
      </div>
      <div className="min-h-0 flex-1">
        <ModelAssetBank />
      </div>
    </div>
  );
}

function ModelAssetBank() {
  const objectUrlsRef = useRef<Set<string>>(new Set());
  const [models, setModels] = useState<AssetModel[]>(readStoredAssets);
  const [selectedAsset, setSelectedAsset] = useState<AssetModel | null>(() => readStoredAssets()[0] || null);
  const [detailAsset, setDetailAsset] = useState<AssetModel | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<'全部' | ModelCategory>('全部');
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('全部');
  const [tagInput, setTagInput] = useState('');
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [isLoadingAssets, setIsLoadingAssets] = useState(true);
  const [isUploadingModel, setIsUploadingModel] = useState(false);

  const refreshBackendAssets = async () => {
    setIsLoadingAssets(true);
    try {
      const backendAssets = (await listModelAssets()).map(mapModelAssetRecord);
      setModels(backendAssets);
      setSelectedAsset(current => {
        if (current && backendAssets.some(asset => asset.id === current.id)) return current;
        return backendAssets[0] || null;
      });
      setDetailAsset(current => {
        if (current && backendAssets.some(asset => asset.id === current.id)) return current;
        return null;
      });
      setUploadError(null);
    } catch (error) {
      setUploadError(error instanceof Error ? `后端资产库暂不可用，已使用本地缓存：${error.message}` : '后端资产库暂不可用，已使用本地缓存。');
      setModels(readStoredAssets());
      setSelectedAsset(readStoredAssets()[0] || null);
    } finally {
      setIsLoadingAssets(false);
    }
  };

  useEffect(() => {
    void refreshBackendAssets();
  }, []);

  useEffect(() => {
    const hasProcessingModel = models.some(model => model.conversionStatus === 'converting'
      || model.optimizationStatus === 'pending'
      || model.optimizationStatus === 'processing');
    if (!hasProcessingModel) return;
    const interval = window.setInterval(() => {
      void listModelAssets().then(records => {
        const nextModels = records.map(mapModelAssetRecord);
        setModels(nextModels);
        setSelectedAsset(current => nextModels.find(model => model.id === current?.id) || current);
        setDetailAsset(current => nextModels.find(model => model.id === current?.id) || current);
      }).catch(error => console.error('[model-assets] processing status refresh failed', {
        error: error instanceof Error ? error.message : String(error),
      }));
    }, 2500);
    return () => window.clearInterval(interval);
  }, [models]);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return;
    }

    const metadataOnly = models.map(toPersistableAsset);
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(metadataOnly));
  }, [models]);

  useEffect(() => {
    return () => {
      objectUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
      objectUrlsRef.current.clear();
    };
  }, []);

  const updateAsset = (updatedAsset: AssetModel) => {
    setModels((previous) => previous.map((model) => (model.id === updatedAsset.id ? updatedAsset : model)));
    setSelectedAsset((current) => (current?.id === updatedAsset.id ? updatedAsset : current));
    setDetailAsset((current) => (current?.id === updatedAsset.id ? updatedAsset : current));
  };

  const handleAddTag = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== 'Enter' || !tagInput.trim() || !detailAsset) {
      return;
    }

    const newTag = tagInput.trim();
    const updatedAsset = {
      ...detailAsset,
      tags: Array.from(new Set([...(detailAsset.tags || []), newTag])),
    };
    updateAsset(updatedAsset);
    setTagInput('');
  };

  const handleRemoveTag = (asset: AssetModel, tagToRemove: string) => {
    updateAsset({
      ...asset,
      tags: (asset.tags || []).filter((tagValue) => tagValue !== tagToRemove),
    });
  };

  const handleConvertAsset = async (asset: AssetModel) => {
    if (!canConvertAsset(asset) || asset.conversionStatus === 'converting') return;

    updateAsset({
      ...asset,
      conversionStatus: 'converting',
      conversionError: null,
    });

    try {
      const converted = mapModelAssetRecord(await convertModelAsset(asset.id));
      updateAsset(converted);
    } catch (error) {
      updateAsset({
        ...asset,
        conversionStatus: 'failed',
        conversionError: error instanceof Error ? error.message : '模型转换失败。',
      });
    }
  };

  const handleOptimizeAsset = async (asset: AssetModel) => {
    if (!asset.id.startsWith('model_') || isOptimizationInProgress(asset.optimizationStatus)) return;

    updateAsset({
      ...asset,
      optimizationStatus: 'processing',
      optimizationError: undefined,
      status: 'optimizing',
    });

    try {
      const updated = mapModelAssetRecord(await optimizeModelAsset(asset.id));
      updateAsset(updated);
    } catch (error) {
      updateAsset({
        ...asset,
        optimizationStatus: 'failed',
        optimizationError: error instanceof Error ? error.message : '模型轻量化失败。',
        status: 'failed',
      });
    }
  };

  const handleFileUpload = () => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.glb,.gltf,.obj,.dae,.stl,.zip,model/gltf-binary,model/gltf+json,model/vnd.collada+xml,model/stl,application/zip,application/x-zip-compressed';
    input.onchange = (event: Event) => {
      const target = event.target as HTMLInputElement;
      const file = target.files?.[0];
      target.value = '';

      if (!file) {
        return;
      }

      const error = validateModelFile(file);
      if (error) {
        setUploadError(error);
        return;
      }

      setIsUploadingModel(true);
      void uploadModelAsset(file)
        .then(async (asset) => {
          const newModel = mapModelAssetRecord(asset);
          setUploadError(null);
          await refreshBackendAssets();
          setSelectedAsset(newModel);
          setDetailAsset(newModel);
        })
        .catch((uploadFailure) => {
          const fileType = getFileExtension(file.name);
          const previewable = PREVIEWABLE_TYPES.has(fileType);
          const modelUrl = previewable ? URL.createObjectURL(file) : undefined;

          if (modelUrl) {
            objectUrlsRef.current.add(modelUrl);
          }

          const newModel: AssetModel = {
            id: `uploaded-${Date.now()}`,
            name: file.name.replace(/\.[^.]+$/, ''),
            fileName: file.name,
            fileType,
            modelUrl,
            thumbnail: createModelThumbnail(fileType),
            size: formatFileSize(file.size),
            date: new Date().toISOString().slice(0, 10),
            source: 'uploaded',
            status: 'ready',
            qualityStatus: 'unknown',
            vertices: '待分析',
            triangles: '待分析',
            materials: '待分析',
            textures: '待分析',
            tags: previewable ? ['本地上传', '可预览'] : ['本地上传', 'OBJ 元数据'],
            category: '未分类',
            previewable,
            storageWarning: '后端上传失败，已临时保留在当前浏览器会话。刷新后可能只保留元数据。',
          };

          setUploadError(uploadFailure instanceof Error ? `后端上传失败，已使用本地 fallback：${uploadFailure.message}` : '后端上传失败，已使用本地 fallback。');
          setModels((previous) => [newModel, ...previous]);
          setSelectedAsset(newModel);
          setDetailAsset(newModel);
        })
        .finally(() => setIsUploadingModel(false));
    };
    input.click();
  };

  const handleDeleteAsset = (assetId: string) => {
    if (assetId.startsWith('model_')) {
      void deleteModelAsset(assetId)
        .then(() => refreshBackendAssets())
        .catch((error) => {
          setUploadError(error instanceof Error ? error.message : '后端模型删除失败。');
        });
      return;
    }

    setModels((previous) => {
      const targetAsset = previous.find((asset) => asset.id === assetId);
      if (targetAsset?.modelUrl?.startsWith('blob:')) {
        URL.revokeObjectURL(targetAsset.modelUrl);
        objectUrlsRef.current.delete(targetAsset.modelUrl);
      }

      const nextModels = previous.filter((asset) => asset.id !== assetId);
      setSelectedAsset((current) => (current?.id === assetId ? nextModels[0] || null : current));
      setDetailAsset((current) => (current?.id === assetId ? null : current));
      return nextModels;
    });
  };

  const handleDownloadAsset = (asset: AssetModel) => {
    if (!asset.modelUrl || !asset.fileName) {
      setUploadError('模型文件无法从 localStorage 恢复。请重新上传文件后再预览或下载。');
      return;
    }
    void downloadUrl(asset.modelUrl, asset.fileName).catch((error) => {
      setUploadError(error instanceof Error ? error.message : '模型文件下载失败。');
    });
  };

  const filteredAssets = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();

    return models.filter((item) => {
      const searchableText = [item.name, item.sourceImageName, item.fileName, ...(item.tags || [])].filter(Boolean).join(' ').toLowerCase();
      const matchesSearch = !query || searchableText.includes(query);
      const matchesCategory = categoryFilter === '全部' || item.category === categoryFilter;
      return matchesSearch && matchesCategory && matchesStatusFilter(item, statusFilter);
    });
  }, [models, searchQuery, categoryFilter, statusFilter]);

  const previewAsset = selectedAsset || filteredAssets[0] || null;
  const hasAnyAsset = models.length > 0;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[#f5f7fb] animate-in fade-in duration-500">
      <div className="flex h-full min-h-0 flex-col">
        <header className="shrink-0 border-b border-slate-200 bg-white px-3 py-2.5">
          <div className="mx-auto max-w-7xl space-y-2">
            <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-slate-950 text-white shadow-lg shadow-slate-200">
                  <Box className="h-5 w-5" />
                </div>
                <div>
                  <h2 className="text-xl font-bold tracking-tight text-slate-950">三维模型资产库</h2>
                  <p className="mt-1 text-sm text-slate-500">支持 GLB、GLTF、OBJ、DAE、STL、ZIP，单个模型最大 600MB。推荐使用 GLB 格式。</p>
                </div>
              </div>
              <button
                onClick={handleFileUpload}
                disabled={isUploadingModel}
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-blue-600 px-3.5 py-2 text-sm font-bold text-white shadow-lg shadow-blue-100 transition-colors hover:bg-blue-700"
              >
                <Upload className="h-4 w-4" />
                {isUploadingModel ? '上传中...' : '上传模型'}
              </button>
            </div>

            <div className="rounded-lg border border-blue-100 bg-blue-50 px-3 py-1.5 text-xs leading-5 text-blue-700">
              DAE/OBJ 如包含贴图，请上传 ZIP 资源包，包含模型文件、MTL 和贴图目录。
            </div>

            {uploadError && (
              <div className="flex items-start gap-2 rounded-xl border border-amber-100 bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-700">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{uploadError}</span>
              </div>
            )}

            {isLoadingAssets && (
              <div className="rounded-xl border border-blue-100 bg-blue-50 px-3 py-2 text-xs font-bold text-blue-700">
                正在从后端资产库加载模型列表...
              </div>
            )}

            <div className="grid gap-2 xl:grid-cols-[minmax(260px,380px)_1fr]">
              <div className="relative">
                <Search className="absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  placeholder="搜索模型名称、来源图或标签..."
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  className="w-full rounded-xl border border-slate-200 bg-slate-50 py-2 pl-10 pr-3 text-sm outline-none transition-all placeholder:text-slate-400 focus:border-blue-300 focus:bg-white"
                />
              </div>
              <div className="flex flex-wrap gap-1.5">
                {CATEGORIES.map((category) => (
                  <button
                    key={category}
                    onClick={() => setCategoryFilter(category)}
                    className={`shrink-0 rounded-full border px-2.5 py-1 text-xs font-bold transition-all ${
                      categoryFilter === category
                        ? 'border-slate-950 bg-slate-950 text-white'
                        : 'border-slate-200 bg-white text-slate-500 hover:border-slate-300'
                    }`}
                  >
                    {category}
                  </button>
                ))}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[10px] font-bold uppercase tracking-widest text-slate-400">质量筛选</span>
              {STATUS_FILTERS.map((status) => (
                <button
                  key={status}
                  onClick={() => setStatusFilter(status)}
                  className={`rounded-full border px-2.5 py-1 text-[10px] font-bold transition-all ${
                    statusFilter === status
                      ? 'border-blue-600 bg-blue-600 text-white'
                      : 'border-slate-200 bg-white text-slate-500 hover:border-slate-300'
                  }`}
                >
                  {status}
                </button>
              ))}
            </div>
          </div>
        </header>

        <main className="relative min-h-0 flex-1 overflow-y-auto p-2.5 custom-scrollbar">
          <div className="mx-auto max-w-7xl">
            {filteredAssets.length > 0 ? (
              <div className="grid items-stretch gap-3 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
                {filteredAssets.map((item) => {
                  const isSelected = previewAsset?.id === item.id;
                  const qualityTone = item.qualityStatus === 'usable' ? 'green' : item.qualityStatus === 'error' ? 'red' : item.qualityStatus === 'warning' ? 'amber' : 'slate';

                  return (
                    <motion.article
                      key={item.id}
                      whileHover={{ y: -4 }}
                      className={`flex h-auto min-h-fit flex-col rounded-2xl border bg-white p-2 shadow-sm transition-all hover:border-blue-200 hover:shadow-xl hover:shadow-slate-200/70 ${
                        isSelected ? 'border-blue-400 ring-2 ring-blue-100' : 'border-slate-200'
                      }`}
                    >
                      <button
                        onClick={() => {
                          setSelectedAsset(item);
                          setDetailAsset(item);
                        }}
                        className="relative block h-28 w-full overflow-hidden rounded-xl bg-slate-100 text-left"
                        title="预览模型"
                      >
                        <img src={item.thumbnail} className="h-full w-full object-cover transition-transform duration-500 hover:scale-105" alt={item.name} referrerPolicy="no-referrer" />
                        <div className="absolute left-2 top-2 flex flex-wrap gap-1.5">
                          <AssetBadge tone="blue">{item.fileType.toUpperCase()}</AssetBadge>
                          <AssetBadge tone={qualityTone}>{qualityLabel(item.qualityStatus)}</AssetBadge>
                        </div>
                        <div className="absolute bottom-2 left-2 right-2 rounded-xl bg-white/90 p-2 backdrop-blur">
                          <h3 className="line-clamp-2 break-words text-sm font-bold leading-5 text-slate-950">{item.name}</h3>
                          <p className="mt-1 line-clamp-1 break-all text-[11px] font-medium text-slate-500">{item.fileName}</p>
                        </div>
                      </button>

                      <div className="flex flex-1 flex-col gap-2 p-2">
                        <div className="flex flex-wrap gap-1.5">
                          <AssetBadge>{item.category || '未分类'}</AssetBadge>
                          <AssetBadge>{sourceLabel(item.source)}</AssetBadge>
                          <AssetBadge>{statusLabel(item.status)}</AssetBadge>
                        </div>

                        <div className="grid grid-cols-2 gap-1.5 rounded-xl bg-slate-50 p-2 text-[11px] text-slate-500">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <HardDrive className="h-3.5 w-3.5" />
                            <span className="truncate">{item.size}</span>
                          </span>
                          <span className="flex min-w-0 items-center gap-1.5">
                            <Clock className="h-3.5 w-3.5" />
                            <span className="truncate">{item.date}</span>
                          </span>
                          <span className="col-span-2 break-words">
                            来源图：{item.sourceImageName || '暂无'}
                          </span>
                        </div>

                        <div className="flex flex-wrap gap-1.5">
                          {(item.tags || []).slice(0, 4).map((tagValue) => (
                            <span key={tagValue} className="rounded-full bg-slate-100 px-2.5 py-1 text-[10px] font-semibold text-slate-500">
                              #{tagValue}
                            </span>
                          ))}
                        </div>

                        {canConvertAsset(item) ? (
                          <div className="rounded-xl border border-slate-100 bg-slate-50 px-2 py-1.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="min-w-0 break-words text-[11px] font-bold text-slate-600">{conversionStatusLabel(item)}</span>
                              <button
                                type="button"
                                onClick={() => void handleConvertAsset(item)}
                                disabled={item.conversionStatus === 'converting'}
                                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1.5 text-[10px] font-bold text-white disabled:cursor-wait disabled:opacity-60"
                              >
                                {item.conversionStatus === 'converting' ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
                                转换为 GLB
                              </button>
                            </div>
                            {item.fileType === 'obj' || item.fileType === 'zip' ? (
                              <p className="mt-1 whitespace-normal break-words text-[10px] leading-4 text-slate-400">DAE/OBJ 如需保留材质，请上传包含模型、MTL 和贴图目录的 ZIP；当前版本优先保证几何转换。</p>
                            ) : null}
                            {item.conversionStatus === 'failed' && item.conversionError ? (
                              <p className="mt-1 whitespace-normal break-words text-[10px] leading-4 text-red-500">{item.conversionError}</p>
                            ) : null}
                            {item.metadata?.conversionWarning ? (
                              <p className="mt-1 whitespace-normal break-words text-[10px] leading-4 text-amber-600">{item.metadata.conversionWarning}</p>
                            ) : null}
                          </div>
                        ) : null}

                        <div className="mt-auto flex flex-wrap gap-2 border-t border-slate-100 pt-2">
                          <button
                            onClick={() => {
                              setSelectedAsset(item);
                              setDetailAsset(item);
                            }}
                            className="flex min-w-[64px] flex-1 items-center justify-center gap-1 rounded-lg bg-slate-50 px-2 py-1.5 text-[11px] font-bold text-slate-600 hover:bg-slate-100"
                          >
                            <Eye className="h-3.5 w-3.5" />
                            预览
                          </button>
                          <button onClick={() => setDetailAsset(item)} className="flex min-w-[64px] flex-1 items-center justify-center gap-1 rounded-lg bg-blue-50 px-2 py-1.5 text-[11px] font-bold text-blue-700 hover:bg-blue-100">
                            <Info className="h-3.5 w-3.5" />
                            详情
                          </button>
                          <button onClick={() => handleDownloadAsset(item)} className="flex min-w-[64px] flex-1 items-center justify-center gap-1 rounded-lg bg-slate-50 px-2 py-1.5 text-[11px] font-bold text-slate-600 hover:bg-slate-100">
                            <Download className="h-3.5 w-3.5" />
                            下载
                          </button>
                          <button onClick={() => handleDeleteAsset(item.id)} className="flex min-w-[64px] flex-1 items-center justify-center gap-1 rounded-lg bg-red-50 px-2 py-1.5 text-[11px] font-bold text-red-600 hover:bg-red-100">
                            <Trash2 className="h-3.5 w-3.5" />
                            删除
                          </button>
                        </div>
                      </div>
                    </motion.article>
                  );
                })}
              </div>
            ) : (
              <div className="flex min-h-[220px] flex-col items-center justify-center rounded-2xl border border-dashed border-slate-200 bg-white p-5 text-center shadow-sm">
                <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-blue-50">
                  <FileBox className="h-6 w-6 text-blue-500" />
                </div>
                <h3 className="text-lg font-bold text-slate-950">
                  {hasAnyAsset ? '没有符合筛选条件的三维模型资产' : '还没有三维模型资产'}
                </h3>
                <p className="mt-2 max-w-xl text-sm leading-5 text-slate-500">
                  {hasAnyAsset
                    ? '请尝试更换关键词、分类或质量筛选条件。'
                    : '还没有三维模型资产。上传 GLB、GLTF、OBJ、DAE 或 STL 模型，推荐使用 GLB；SketchUp 用户建议导出为 GLB、DAE、OBJ 或 STL 后上传。'}
                </p>
                <button onClick={handleFileUpload} className="mt-4 inline-flex items-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-bold text-white shadow-lg shadow-blue-100 hover:bg-blue-700">
                  <Upload className="h-4 w-4" />
                  上传模型
                </button>
              </div>
            )}
          </div>

          {detailAsset && (
            <div className="fixed inset-y-0 right-0 z-40 flex w-full max-w-xl flex-col border-l border-slate-200 bg-white shadow-2xl">
              <div className="flex items-center justify-between border-b border-slate-100 p-3">
                <div>
                  <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">模型详情</p>
                  <h3 className="mt-1 text-lg font-bold text-slate-900">{detailAsset.name}</h3>
                </div>
                <button onClick={() => setDetailAsset(null)} className="rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700" title="关闭详情">
                  <X className="h-5 w-5" />
                </button>
              </div>

              <div className="min-h-0 flex-1 overflow-y-auto p-3 custom-scrollbar">
                <div className="h-[420px] min-h-[320px] w-full overflow-hidden rounded-xl border border-slate-100 bg-slate-100">
                  <Suspense fallback={<AssetModelPreviewLoading />}>
                    <ModelPreview asset={detailAsset} />
                  </Suspense>
                </div>
                <div className="mt-3">
                  <ModelProcessingStatus model={detailAsset} />
                </div>

                {detailAsset.sourceImageDataUrl ? (
                  <AspectRatioImage src={detailAsset.sourceImageDataUrl} alt={detailAsset.sourceImageName || '来源参考图'} className="mt-4" />
                ) : (
                  <div className="mt-4 flex items-center gap-3 rounded-xl border border-dashed border-slate-200 bg-slate-50 p-3">
                    <Image className="h-5 w-5 text-slate-300" />
                    <div>
                      <p className="text-xs font-bold text-slate-700">{detailAsset.sourceImageName || '暂无来源参考图预览'}</p>
                      <p className="mt-1 text-[11px] text-slate-500">未来接入参考图生成模型后，可在这里查看来源图片。</p>
                    </div>
                  </div>
                )}

                {detailAsset.prompt && (
                  <div className="mt-4 rounded-xl bg-slate-50 p-3">
                    <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">生成提示词</p>
                    <p className="mt-2 text-sm leading-6 text-slate-700">{detailAsset.prompt}</p>
                  </div>
                )}

                {detailAsset.id.startsWith('model_') ? (
                  <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-3">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">Web 预览轻量化</p>
                        <p className="mt-2 text-sm font-bold text-slate-800">{readOptimizationStatusLabel(detailAsset.optimizationStatus)}</p>
                        <p className="mt-1 text-xs leading-5 text-slate-500">
                          {detailAsset.optimizedFileSize
                            ? `原始 ${detailAsset.size} → 轻量化 ${formatFileSize(detailAsset.optimizedFileSize)}${formatOptimizationReduction(detailAsset.originalFileSize, detailAsset.optimizedFileSize) ? `（${formatOptimizationReduction(detailAsset.originalFileSize, detailAsset.optimizedFileSize)}）` : ''}`
                            : '执行建筑结构保护减面、网格合并、贴图缩放 WebP 压缩与 Draco 几何压缩。'}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleOptimizeAsset(detailAsset)}
                        disabled={isOptimizationInProgress(detailAsset.optimizationStatus)}
                        className="inline-flex shrink-0 items-center gap-2 rounded-xl bg-blue-600 px-3 py-2 text-xs font-bold text-white hover:bg-blue-700 disabled:cursor-wait disabled:opacity-60"
                      >
                        {isOptimizationInProgress(detailAsset.optimizationStatus) ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                        {detailAsset.optimizationStatus === 'succeeded' ? '重新轻量化' : '立即轻量化'}
                      </button>
                    </div>
                  </div>
                ) : null}

                {canConvertAsset(detailAsset) ? (
                  <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-3">
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">格式转换</p>
                        <p className="mt-2 text-sm font-bold text-slate-800">{conversionStatusLabel(detailAsset)}</p>
                        {detailAsset.fileType === 'obj' || detailAsset.fileType === 'zip' ? (
                          <p className="mt-2 text-xs leading-5 text-slate-500">DAE/OBJ 如需保留材质，请上传包含模型、MTL 和贴图目录的 ZIP；当前版本优先保证几何转换。</p>
                        ) : null}
                        {detailAsset.conversionStatus === 'failed' && detailAsset.conversionError ? (
                          <p className="mt-2 text-xs leading-5 text-red-600">{detailAsset.conversionError}</p>
                        ) : null}
                        {detailAsset.metadata?.conversionWarning ? (
                          <p className="mt-2 text-xs leading-5 text-amber-600">{detailAsset.metadata.conversionWarning}</p>
                        ) : null}
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleConvertAsset(detailAsset)}
                        disabled={detailAsset.conversionStatus === 'converting'}
                        className="inline-flex shrink-0 items-center gap-2 rounded-xl bg-slate-900 px-3 py-2 text-xs font-bold text-white disabled:cursor-wait disabled:opacity-60"
                      >
                        {detailAsset.conversionStatus === 'converting' ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                        转换为 GLB
                      </button>
                    </div>
                  </div>
                ) : null}

                <div className="mt-4 grid grid-cols-2 gap-3">
                  <DetailRow label="模型来源" value={detailAsset.provider || '未知'} />
                  <DetailRow label="来源" value={sourceLabel(detailAsset.source)} />
                  <DetailRow label="文件格式" value={detailAsset.fileType.toUpperCase()} />
                  <DetailRow label="转换状态" value={conversionStatusLabel(detailAsset)} />
                  <DetailRow label="文件大小" value={detailAsset.optimizedFileSize ? `${detailAsset.size} / 轻量 ${formatFileSize(detailAsset.optimizedFileSize)}` : detailAsset.size} />
                  <DetailRow label="顶点数" value={detailAsset.vertices || '待分析'} />
                  <DetailRow label="面数" value={detailAsset.triangles || '待分析'} />
                  <DetailRow label="网格节点" value={typeof detailAsset.metadata?.optimizedMeshCount === 'number' ? `${formatModelCount(detailAsset.metadata.meshCount)} → ${formatModelCount(detailAsset.metadata.optimizedMeshCount)}` : '待分析'} />
                  <DetailRow label="材质数量" value={detailAsset.materials || '待分析'} />
                  <DetailRow label="贴图数量" value={detailAsset.textures || '待分析'} />
                  <DetailRow label="质量状态" value={qualityLabel(detailAsset.qualityStatus)} />
                  <DetailRow label="分类" value={detailAsset.category || '未分类'} />
                </div>

                <div className="mt-4">
                  <p className="mb-2 text-[10px] font-bold uppercase tracking-widest text-slate-400">标签</p>
                  <div className="flex flex-wrap gap-1.5">
                    {(detailAsset.tags || []).map((tagValue) => (
                      <span key={tagValue} className="flex items-center gap-1 rounded bg-slate-100 px-2 py-1 text-[11px] text-slate-600">
                        <Tag className="h-3 w-3" />
                        {tagValue}
                        <button onClick={() => handleRemoveTag(detailAsset, tagValue)} className="text-slate-400 hover:text-red-500" title="移除标签">
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    ))}
                  </div>
                  <input
                    type="text"
                    placeholder="输入标签并按回车..."
                    value={tagInput}
                    onChange={(event) => setTagInput(event.target.value)}
                    onKeyDown={handleAddTag}
                    className="mt-3 w-full rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs outline-none focus:border-blue-300"
                  />
                </div>

                {detailAsset.storageWarning && (
                  <div className="mt-4 flex gap-2 rounded-xl border border-amber-100 bg-amber-50 px-3 py-2 text-[11px] leading-5 text-amber-700">
                    <HardDrive className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>{detailAsset.storageWarning}</span>
                  </div>
                )}
              </div>

              <div className="grid shrink-0 grid-cols-2 gap-2 border-t border-slate-100 p-3">
                <button onClick={() => handleDownloadAsset(detailAsset)} className="flex items-center justify-center gap-2 rounded-xl bg-blue-600 py-2.5 text-sm font-bold text-white hover:bg-blue-700">
                  <Download className="h-4 w-4" />
                  下载
                </button>
                <button onClick={() => handleDeleteAsset(detailAsset.id)} className="flex items-center justify-center gap-2 rounded-xl bg-red-50 py-2.5 text-sm font-bold text-red-600 hover:bg-red-100">
                  <Trash2 className="h-4 w-4" />
                  删除
                </button>
              </div>
            </div>
          )}
        </main>
      </div>
    </div>
  );
}
