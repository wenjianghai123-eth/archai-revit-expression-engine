import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Anchor, BookmarkPlus, Box, Camera, CheckCircle2, Compass, Heart, Image as ImageIcon, Layers3, Lock, Play, RefreshCw, RotateCcw, Sparkles, Trash2, Upload, X } from 'lucide-react';
import {
  ARCHITECTURAL_MOOD_PRESETS,
  buildArchitecturalMoodPatch,
  type ArchitecturalMoodPresetId,
} from '../constants/architecturalMoodPresets';
import { AssetModel, GenerationConfig, GenerationResultOption, GenerationRunStateOverride, GenerationStep, Model3DStudioHandoff, ModelCameraPreset, ModelSnapshotMetadata, ModelViewBookmark, ResultSendTargetStep, SecondaryEditAction, StepState, UploadedImage } from '../types';
import { getModelAsset, listModelAssets, ModelAssetRecord, optimizeModelAsset, uploadImageAsset, uploadModelAsset } from '../lib/api';
import type { ModelViewerHandle } from './ModelViewer';
import { LazyModelViewer } from './LazyModelViewer';
import {
  formatModelCount,
  formatOptimizationReduction,
  mapModelAssetRecordToAssetModel,
  mapModelToOriginalSource,
} from './modelAssetUtils';
import { PromptVoiceAssistant } from './PromptVoiceAssistant';
import { SmartPromptAssistant } from './workspace/SmartPromptAssistant';
import { IMAGE_UPLOAD_ACCEPT } from '../utils/imageValidation';
import { validateImageFile } from '../utils/file';
import { resolveAssetUrl, warnImageLoadFailure } from '../utils/assetUrl';
import { ModelProcessingStatus } from './common/ModelProcessingStatus';
import { NormalizedGenerationProgress } from './common/GenerationProgress';
import { GenerationResultActions } from './common/GenerationResultActions';
import { GenerationImageViewer, type ViewMode as ImageViewerMode } from './common/GenerationImageViewer';
import { normalizeStepGenerationResult } from '../utils/normalizeGenerationResult';
import { getOriginalResultAssetId, getOriginalResultImageUrl } from '../utils/resultImage';
import { ResultSendActions, SecondaryEditActions } from './workspace/SecondaryEditActions';
import { useClipboardImagePaste } from '../hooks/useClipboardImagePaste';

interface ModelSnapshotRenderPanelProps {
  state: StepState;
  previewImage?: string | null;
  originalImageUrl?: string | null;
  resultOptions?: GenerationResultOption[];
  selectedResultId?: string | null;
  canGenerate?: boolean;
  disabledReason?: string | null;
  projectName?: string | null;
  onUpdateConfig: (config: Partial<GenerationConfig>) => void;
  onUpdateInputImage: (image: UploadedImage | null) => void;
  onGenerate: (stateOverride?: GenerationRunStateOverride) => void | Promise<unknown>;
  onCancelGeneration?: () => void;
  onSelectGenerationResult?: (resultId: string) => void;
  onToggleGenerationFavorite?: (resultId: string) => void;
  onSecondaryEditResult?: (resultId: string, action: SecondaryEditAction) => void;
  onSendResultToStep?: (resultId: string, targetStep: ResultSendTargetStep) => void;
  onReset?: () => void;
  onSwitchToPanorama?: (handoff: Model3DStudioHandoff) => void;
}

const modelAccept = '.glb,.gltf,.obj,.dae,.stl,.zip,model/gltf-binary,model/gltf+json,model/vnd.collada+xml,model/stl,application/zip,application/x-zip-compressed';
const MAX_MODEL_SIZE_MB = 600;
const MAX_MODEL_SIZE_BYTES = MAX_MODEL_SIZE_MB * 1024 * 1024;
const MODEL_OPTIMIZATION_THRESHOLD_BYTES = 30 * 1024 * 1024;
const cameraPresets: Array<{ value: ModelCameraPreset; label: string }> = [
  { value: 'interior', label: '室内' },
  { value: 'exterior-front', label: '外立面' },
  { value: 'exterior-side', label: '侧立面' },
  { value: 'bird-eye', label: '鸟瞰' },
  { value: 'top', label: '顶视' },
];

export function ModelSnapshotRenderPanel({
  state,
  previewImage,
  originalImageUrl,
  resultOptions = state.generationResults,
  selectedResultId = state.selectedGenerationResultId,
  canGenerate,
  disabledReason = null,
  projectName = null,
  onUpdateConfig,
  onUpdateInputImage,
  onGenerate,
  onCancelGeneration,
  onSelectGenerationResult,
  onToggleGenerationFavorite,
  onSecondaryEditResult,
  onSendResultToStep,
  onReset,
  onSwitchToPanorama,
}: ModelSnapshotRenderPanelProps) {
  const viewerRef = useRef<ModelViewerHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const snapshotInputRef = useRef<HTMLInputElement>(null);
  const [models, setModels] = useState<AssetModel[]>([]);
  const [selectedModel, setSelectedModel] = useState<AssetModel | null>(null);
  const [inputMode, setInputMode] = useState<'model-capture' | 'uploaded-snapshot'>('model-capture');
  const [stageView, setStageView] = useState<'stage' | 'result'>('stage');
  const [resultViewerMode, setResultViewerMode] = useState<ImageViewerMode>('overlay');
  const [isLoadingModels, setIsLoadingModels] = useState(false);
  const [isUploadingModel, setIsUploadingModel] = useState(false);
  const [isCapturing, setIsCapturing] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [originalLoadApprovals, setOriginalLoadApprovals] = useState<Record<string, boolean>>({});
  const [activeCameraPreset, setActiveCameraPreset] = useState<ModelCameraPreset>('exterior-front');
  const [selectedBookmarkIds, setSelectedBookmarkIds] = useState<string[]>([]);
  const [isAutoCapturingPresets, setIsAutoCapturingPresets] = useState(false);
  const [activeMoodPresetId, setActiveMoodPresetId] = useState<ArchitecturalMoodPresetId | null>(null);
  const [autoAnchorFromFirstView, setAutoAnchorFromFirstView] = useState(true);
  const [isLockingAnchor, setIsLockingAnchor] = useState(false);
  const [isBatchGenerating, setIsBatchGenerating] = useState(false);
  const [batchProgress, setBatchProgress] = useState({ current: 0, total: 0 });
  const lastPreviewRef = useRef<string | null>(null);

  useEffect(() => {
    setIsLoadingModels(true);
    void listModelAssets()
      .then(records => {
        const nextModels = records.map(record => mapModelAssetRecord(record));
        setModels(nextModels);
        setSelectedModel(current => {
          if (current) return current;
          if (state.config.sourceModelAssetId) {
            const matched = nextModels.find(model => model.id === state.config.sourceModelAssetId);
            if (matched) return matched;
          }
          return nextModels.find(model => model.previewable) || nextModels[0] || null;
        });
      })
      .catch(error => setMessage(error instanceof Error ? error.message : '模型资产加载失败。'))
      .finally(() => setIsLoadingModels(false));
  }, []);

  useEffect(() => {
    if (!state.config.sourceModelAssetId || models.length === 0) return;
    const matched = models.find(model => model.id === state.config.sourceModelAssetId);
    if (matched && selectedModel?.id !== matched.id) {
      setSelectedModel(matched);
    }
  }, [models, selectedModel?.id, state.config.sourceModelAssetId]);

  useEffect(() => {
    if (!selectedModel || (!isOptimizationInProgress(selectedModel.optimizationStatus) && selectedModel.conversionStatus !== 'converting')) return;

    const interval = window.setInterval(() => {
      void refreshModelAsset(selectedModel.id);
    }, 2500);

    return () => window.clearInterval(interval);
  }, [selectedModel?.conversionStatus, selectedModel?.id, selectedModel?.optimizationStatus]);

  const rawSnapshotUrl = state.inputImage?.dataUrl || state.inputImage?.url || null;
  const snapshotUrl = resolveAssetUrl(rawSnapshotUrl);
  const resolvedPreviewImage = previewImage ?? state.outputImage ?? null;
  const resolvedOriginalUrl = originalImageUrl ?? rawSnapshotUrl;
  const activeResult = useMemo(
    () => resultOptions.find(item => item.id === selectedResultId)
      || resultOptions.find(item => item.isSelected)
      || resultOptions[0]
      || null,
    [resultOptions, selectedResultId],
  );
  const activeResultId = activeResult?.id || state.generationResultId || 'model-snapshot-result';
  const normalizedResult = useMemo(
    () => normalizeStepGenerationResult(state, {
      originalImageUrl: resolvedOriginalUrl,
      resultImageUrl: resolvedPreviewImage,
    }),
    [resolvedOriginalUrl, resolvedPreviewImage, state],
  );
  const isRenderAllowed = canGenerate ?? (Boolean(snapshotUrl) && !state.isGenerating);
  const isSelectedModelBlocked = selectedModel ? isModelPreviewBlocked(selectedModel) && !originalLoadApprovals[selectedModel.id] : false;
  const canCapture = Boolean(selectedModel && selectedModel.previewable && (selectedModel.convertedUrl || selectedModel.modelUrl) && !isSelectedModelBlocked);
  const bookmarks = state.config.modelViewBookmarks || [];
  const selectedBookmarks = bookmarks.filter(bookmark => selectedBookmarkIds.includes(bookmark.id));

  useEffect(() => {
    if (resolvedPreviewImage && resolvedPreviewImage !== lastPreviewRef.current && !state.isGenerating) {
      setStageView('result');
    } else if (!resolvedPreviewImage && stageView === 'result') {
      setStageView('stage');
    }
    lastPreviewRef.current = resolvedPreviewImage;
  }, [resolvedPreviewImage, stageView, state.isGenerating]);

  async function refreshModelAsset(modelId: string) {
    const record = await getModelAsset(modelId);
    const updated = mapModelAssetRecord(record, originalLoadApprovals[record.id]);
    setModels(previous => previous.map(item => item.id === updated.id ? updated : item));
    setSelectedModel(current => current?.id === updated.id ? updated : current);
  }

  const handleModelUpload = async (fileList: FileList | null) => {
    const file = fileList?.[0];
    if (!file) return;

    if (file.size > MAX_MODEL_SIZE_BYTES) {
      setMessage(`模型文件过大，最大支持 ${MAX_MODEL_SIZE_MB}MB。建议压缩模型或导出为 GLB 后重新上传。`);
      return;
    }

    setIsUploadingModel(true);
    setMessage(null);
    try {
      const asset = await uploadModelAsset(file);
      const model = mapModelAssetRecord(asset);
      setModels(previous => [model, ...previous.filter(item => item.id !== model.id)]);
      setSelectedModel(model);
      onUpdateInputImage(null);
      onUpdateConfig({ modelViewBookmarks: [], modelViewBookmarkId: undefined, modelViewBatchId: undefined });
      setSelectedBookmarkIds([]);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '模型上传失败，请重试。');
    } finally {
      setIsUploadingModel(false);
    }
  };

  const handleSnapshotUpload = async (fileList: FileList | File[] | null) => {
    const file = fileList?.[0];
    if (!file) return;

    const validationError = validateImageFile(file, 'model-snapshot:image');
    if (validationError) {
      setMessage(validationError);
      return;
    }

    setIsUploadingModel(true);
    setMessage(null);
    try {
      const asset = await uploadImageAsset(file, file.name);
      const dataUrl = await fileToDataUrl(file);
      const dimensions = await readImageDimensions(dataUrl).catch(() => null);
      const metadata: ModelSnapshotMetadata = {
        sourceType: 'model-snapshot',
        inputSource: 'uploaded-snapshot',
        snapshotAssetId: asset.id,
        ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
        createdAt: new Date().toISOString(),
      };
      onUpdateInputImage({
        id: `uploaded-model-snapshot-${Date.now()}`,
        name: file.name,
        type: file.type,
        size: file.size,
        dataUrl,
        url: asset.url,
        assetId: asset.id,
        width: dimensions?.width,
        height: dimensions?.height,
      });
      onUpdateConfig({
        sourceModelAssetId: undefined,
        sourceImageAssetId: asset.id,
        snapshotAssetId: asset.id,
        inputSource: 'uploaded-snapshot',
        modelSnapshotMetadata: metadata,
        customPrompt: state.config.customPrompt,
      });
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '截图上传失败，请重试。');
    } finally {
      setIsUploadingModel(false);
    }
  };

  useClipboardImagePaste({
    enabled: !isUploadingModel && !state.isGenerating,
    onPasteImage: file => {
      setInputMode('uploaded-snapshot');
      setStageView('stage');
      void handleSnapshotUpload([file]);
    },
  });

  const handleCapture = async () => {
    if (!selectedModel) {
      setMessage('请先选择一个 3D 模型');
      return;
    }
    if (!viewerRef.current) {
      setMessage('当前模型预览无法截图，请检查模型资源是否允许 canvas 导出。');
      return;
    }

    setIsCapturing(true);
    setMessage(null);
    try {
      const capture = await viewerRef.current.captureSnapshot();
      const bookmarkId = createClientId('model-view');
      const bookmarkName = `${readCameraPresetLabel(activeCameraPreset)} ${bookmarks.length + 1}`;
      const file = dataUrlToFile(capture.dataUrl, `model-snapshot-${bookmarkId}.png`);
      const asset = await uploadImageAsset(file, file.name);
      const bookmark: ModelViewBookmark = {
        id: bookmarkId,
        name: bookmarkName,
        preset: activeCameraPreset,
        snapshotAssetId: asset.id,
        snapshotUrl: asset.url,
        width: capture.width,
        height: capture.height,
        camera: capture.camera,
        viewMode: capture.viewMode,
        clippingEnabled: capture.clippingEnabled,
        clippingHeight: capture.clippingHeight,
        xrayEnabled: capture.xrayEnabled,
        edgesEnabled: capture.edgesEnabled,
        createdAt: new Date().toISOString(),
      };
      const metadata = buildBookmarkMetadata(bookmark, selectedModel);
      const image = bookmarkToUploadedImage(bookmark, capture.dataUrl, file.size);
      const nextBookmarks = [...bookmarks, bookmark];

      onUpdateInputImage(image);
      onUpdateConfig({
        sourceModelAssetId: selectedModel.id,
        sourceImageAssetId: asset.id,
        snapshotAssetId: asset.id,
        inputSource: 'model-capture',
        modelSnapshotMetadata: metadata,
        modelViewBookmarks: nextBookmarks,
        modelViewBookmarkId: bookmark.id,
        modelViewBookmarkName: bookmark.name,
        modelCameraPreset: bookmark.preset,
        customPrompt: state.config.customPrompt,
      });
      setSelectedBookmarkIds(previous => [...new Set([...previous, bookmark.id])]);
      setMessage(`已保存视角书签“${bookmark.name}”。`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '截图上传失败，请重试。');
    } finally {
      setIsCapturing(false);
    }
  };

  const handleApplyCameraPreset = (preset: ModelCameraPreset) => {
    setActiveCameraPreset(preset);
    const applied = viewerRef.current?.applyCameraPreset(preset);
    if (!applied) setMessage('模型仍在加载，视角预设暂不可用。');
    else setMessage(null);
  };

  const handleCaptureReportPresets = async () => {
    if (!selectedModel || !viewerRef.current || isAutoCapturingPresets || isCapturing) {
      setMessage('请先等待 3D 模型加载完成。');
      return;
    }

    const reportPresets: ModelCameraPreset[] = ['exterior-front', 'exterior-side', 'bird-eye', 'interior'];
    setIsAutoCapturingPresets(true);
    setMessage('正在自动切换并采集外立面、侧立面、鸟瞰与室内 4 个汇报视角…');

    try {
      const createdBookmarks: ModelViewBookmark[] = [];
      let lastImage: UploadedImage | null = null;
      let lastBookmark: ModelViewBookmark | null = null;

      for (const preset of reportPresets) {
        const applied = viewerRef.current.applyCameraPreset(preset);
        if (!applied) continue;
        setActiveCameraPreset(preset);
        await waitAnimationFrames(2);
        const capture = await viewerRef.current.captureSnapshot();
        const bookmarkId = createClientId('model-view');
        const bookmarkName = `${readCameraPresetLabel(preset)} ${bookmarks.length + createdBookmarks.length + 1}`;
        const file = dataUrlToFile(capture.dataUrl, `model-snapshot-${bookmarkId}.png`);
        const asset = await uploadImageAsset(file, file.name);
        const bookmark: ModelViewBookmark = {
          id: bookmarkId,
          name: bookmarkName,
          preset,
          snapshotAssetId: asset.id,
          snapshotUrl: asset.url,
          width: capture.width,
          height: capture.height,
          camera: capture.camera,
          viewMode: capture.viewMode,
          clippingEnabled: capture.clippingEnabled,
          clippingHeight: capture.clippingHeight,
          xrayEnabled: capture.xrayEnabled,
          edgesEnabled: capture.edgesEnabled,
          createdAt: new Date().toISOString(),
        };
        createdBookmarks.push(bookmark);
        lastBookmark = bookmark;
        lastImage = bookmarkToUploadedImage(bookmark, capture.dataUrl, file.size);
      }

      if (createdBookmarks.length === 0 || !lastBookmark || !lastImage) {
        setMessage('未能采集汇报视角，请确认模型已正常渲染。');
        return;
      }

      const nextBookmarks = [...bookmarks, ...createdBookmarks];
      onUpdateInputImage(lastImage);
      onUpdateConfig({
        sourceModelAssetId: selectedModel.id,
        sourceImageAssetId: lastBookmark.snapshotAssetId,
        snapshotAssetId: lastBookmark.snapshotAssetId,
        inputSource: 'model-capture',
        modelSnapshotMetadata: buildBookmarkMetadata(lastBookmark, selectedModel),
        modelViewBookmarks: nextBookmarks,
        modelViewBookmarkId: lastBookmark.id,
        modelViewBookmarkName: lastBookmark.name,
        modelCameraPreset: lastBookmark.preset,
        customPrompt: state.config.customPrompt,
      });
      setSelectedBookmarkIds(previous => [...new Set([...previous, ...createdBookmarks.map(item => item.id)])]);
      setMessage(`已自动采集 ${createdBookmarks.length} 个汇报视角并全部勾选，可直接点击“批量快渲”。`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '自动采集汇报视角失败，请重试。');
    } finally {
      setIsAutoCapturingPresets(false);
    }
  };

  const handleApplyMoodPreset = (presetId: ArchitecturalMoodPresetId) => {
    setActiveMoodPresetId(presetId);
    onUpdateConfig(buildArchitecturalMoodPatch(presetId, state.config));
  };

  const handleSelectBookmark = (bookmark: ModelViewBookmark) => {
    viewerRef.current?.applyCameraView(bookmark);
    setActiveCameraPreset(bookmark.preset);
    onUpdateInputImage(bookmarkToUploadedImage(bookmark));
    if (selectedModel) {
      onUpdateConfig({
        sourceModelAssetId: selectedModel.id,
        sourceImageAssetId: bookmark.snapshotAssetId,
        snapshotAssetId: bookmark.snapshotAssetId,
        inputSource: 'model-capture',
        modelSnapshotMetadata: buildBookmarkMetadata(bookmark, selectedModel),
        modelViewBookmarkId: bookmark.id,
        modelViewBookmarkName: bookmark.name,
        modelCameraPreset: bookmark.preset,
      });
    }
  };

  const handleDeleteBookmark = (bookmarkId: string) => {
    const nextBookmarks = bookmarks.filter(bookmark => bookmark.id !== bookmarkId);
    onUpdateConfig({ modelViewBookmarks: nextBookmarks });
    setSelectedBookmarkIds(previous => previous.filter(id => id !== bookmarkId));
  };

  const handleLockResultAsAnchor = async (result: GenerationResultOption | null) => {
    const imageUrl = getOriginalResultImageUrl(result, resolvedPreviewImage);
    if (!imageUrl || isLockingAnchor) return;
    setIsLockingAnchor(true);
    setMessage(null);
    try {
      let anchorAssetId = getOriginalResultAssetId(result);
      if (!anchorAssetId) {
        const response = await fetch(resolveAssetUrl(imageUrl));
        if (!response.ok) throw new Error('无法读取渲染结果以设为视觉锚点。');
        const blob = await response.blob();
        const uploaded = await uploadImageAsset(blob, `style-anchor-${Date.now()}.png`);
        anchorAssetId = uploaded.id;
      }
      const label = result?.variantLabel || state.config.modelViewBookmarkName || '主视角定调图';
      onUpdateConfig({
        modelStyleAnchorAssetId: anchorAssetId,
        modelStyleAnchorUrl: imageUrl,
        modelStyleAnchorLabel: label,
        modelConsistencyLock: true,
      });
      setMessage(`已将「${label}」锁定为套图主视觉锚点，后续渲染其余视角将自动统一材质与光影。`);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '锁定主视觉锚点失败，请重试。');
    } finally {
      setIsLockingAnchor(false);
    }
  };

  const handleClearStyleAnchor = () => {
    onUpdateConfig({
      modelStyleAnchorAssetId: undefined,
      modelStyleAnchorUrl: undefined,
      modelStyleAnchorLabel: undefined,
      modelConsistencyLock: false,
    });
    setMessage('已取消套图主视觉锚点锁定。');
  };

  const handleBatchGenerate = async () => {
    if (!selectedModel || selectedBookmarks.length === 0 || isBatchGenerating) {
      setMessage('请至少勾选一个已保存视角。');
      return;
    }
    const batchId = createClientId('model-view-batch');
    setIsBatchGenerating(true);
    setBatchProgress({ current: 0, total: selectedBookmarks.length });
    let activeAnchorAssetId = state.config.modelConsistencyLock !== false ? state.config.modelStyleAnchorAssetId : undefined;
    let activeAnchorLabel = state.config.modelStyleAnchorLabel;
    let activeAnchorUrl = state.config.modelStyleAnchorUrl;
    setMessage(
      activeAnchorAssetId
        ? `已锁定主视觉锚点「${activeAnchorLabel || '主视角'}」，正在批量渲染 ${selectedBookmarks.length} 个一致视角…`
        : autoAnchorFromFirstView && selectedBookmarks.length > 1
          ? `正在先渲染主视角「${selectedBookmarks[0].name}」建立视觉锚点，其余 ${selectedBookmarks.length - 1} 个视角将自动锁定材质与光影一致…`
          : `正在提交 ${selectedBookmarks.length} 个视角的批量快渲任务…`,
    );
    try {
      for (let index = 0; index < selectedBookmarks.length; index += 1) {
        const bookmark = selectedBookmarks[index];
        const metadata = buildBookmarkMetadata(bookmark, selectedModel, {
          batchGroupId: batchId,
          batchIndex: index,
          batchCount: selectedBookmarks.length,
        });
        setBatchProgress({ current: index + 1, total: selectedBookmarks.length });
        const generated = await Promise.resolve(onGenerate({
          inputImage: bookmarkToUploadedImage(bookmark),
          config: {
            ...state.config,
            modelViewBookmarks: undefined,
            sourceModelAssetId: selectedModel.id,
            sourceImageAssetId: bookmark.snapshotAssetId,
            snapshotAssetId: bookmark.snapshotAssetId,
            inputSource: 'model-capture',
            modelSnapshotMetadata: metadata,
            modelViewBookmarkId: bookmark.id,
            modelViewBookmarkName: bookmark.name,
            modelCameraPreset: bookmark.preset,
            modelViewBatchId: batchId,
            modelViewBatchIndex: index,
            modelViewBatchCount: selectedBookmarks.length,
            modelStyleAnchorAssetId: activeAnchorAssetId,
            modelStyleAnchorLabel: activeAnchorLabel,
            modelStyleAnchorUrl: activeAnchorUrl,
            modelConsistencyLock: Boolean(activeAnchorAssetId),
            batchCount: 1,
          },
        })) as GenerationResultOption | null | undefined;

        if (index === 0 && autoAnchorFromFirstView && !activeAnchorAssetId && selectedBookmarks.length > 1 && generated) {
          let firstAnchorAssetId = getOriginalResultAssetId(generated);
          const firstAnchorUrl = getOriginalResultImageUrl(generated, generated.imageUrl);
          if (!firstAnchorAssetId && firstAnchorUrl) {
            try {
              const response = await fetch(resolveAssetUrl(firstAnchorUrl));
              if (response.ok) {
                const blob = await response.blob();
                const uploaded = await uploadImageAsset(blob, `anchor-${bookmark.id}.png`);
                firstAnchorAssetId = uploaded.id;
              }
            } catch {
              // Keep going without anchor if upload fails
            }
          }
          if (firstAnchorAssetId) {
            activeAnchorAssetId = firstAnchorAssetId;
            activeAnchorLabel = `${bookmark.name}（自动主锚点）`;
            activeAnchorUrl = firstAnchorUrl || undefined;
            onUpdateConfig({
              modelStyleAnchorAssetId: activeAnchorAssetId,
              modelStyleAnchorLabel: activeAnchorLabel,
              modelStyleAnchorUrl: activeAnchorUrl,
              modelConsistencyLock: true,
            });
            setMessage(`主视角「${bookmark.name}」已完成并自动锁定为主视觉锚点，正在一致渲染剩余 ${selectedBookmarks.length - 1} 个视角…`);
          }
        }
      }
      setMessage(
        activeAnchorAssetId
          ? `已完成 ${selectedBookmarks.length} 个视角的一致性套图渲染（已锁定主视觉锚点）。`
          : `已完成 ${selectedBookmarks.length} 个视角的批量快渲提交。`,
      );
    } catch (error) {
      setMessage(error instanceof Error ? error.message : '多视角批量快渲提交失败。');
    } finally {
      setIsBatchGenerating(false);
    }
  };

  const selectedModelDetails = useMemo(() => {
    if (!selectedModel) return '尚未选择模型';
    return `${selectedModel.fileName} / ${selectedModel.size}`;
  }, [selectedModel]);

  return (
    <>
      <input
        ref={fileInputRef}
        type="file"
        accept={modelAccept}
        className="hidden"
        onChange={event => {
          void handleModelUpload(event.currentTarget.files);
          event.currentTarget.value = '';
        }}
      />
      <input
        ref={snapshotInputRef}
        type="file"
        accept={IMAGE_UPLOAD_ACCEPT}
        className="hidden"
        onChange={event => {
          void handleSnapshotUpload(event.currentTarget.files);
          event.currentTarget.value = '';
        }}
      />

      <section className="workspace-surface min-w-0 flex-1 overflow-y-auto p-3 md:p-4 custom-scrollbar">
        <div className="grid min-h-full gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
          <div className="min-w-0 space-y-3">
            <div className="rounded-xl border border-slate-200 bg-white p-1.5 shadow-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                {onSwitchToPanorama ? (
                  <div data-testid="studio-3d-mode-switcher" className="inline-flex rounded-lg bg-slate-100 p-0.5 text-xs font-black">
                    <span className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-3 py-1.5 text-white shadow-sm">
                      <Box className="h-3.5 w-3.5" />
                      透视机位（白模四视角）
                    </span>
                    <button
                      type="button"
                      onClick={() => onSwitchToPanorama({
                        sourceModelAssetId: selectedModel?.id || state.config.sourceModelAssetId,
                        modelStyleAnchorAssetId: state.config.modelStyleAnchorAssetId,
                        modelStyleAnchorUrl: state.config.modelStyleAnchorUrl,
                        modelStyleAnchorLabel: state.config.modelStyleAnchorLabel,
                        modelConsistencyLock: state.config.modelStyleAnchorAssetId ? (state.config.modelConsistencyLock !== false) : undefined,
                        renderStyle: state.config.renderStyle,
                        atmosphere: state.config.atmosphere,
                        lighting: state.config.lighting,
                        customPrompt: state.config.customPrompt,
                      })}
                      className="inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-slate-600 transition hover:bg-white hover:text-indigo-700"
                    >
                      <Compass className="h-3.5 w-3.5" />
                      360° 漫游全景
                      {(selectedModel || state.config.modelStyleAnchorAssetId) ? (
                        <span className="rounded-full bg-indigo-100 px-1.5 py-0.5 text-[10px] font-bold text-indigo-700">
                          {state.config.modelStyleAnchorAssetId ? '带锚点切换' : '共享模型'}
                        </span>
                      ) : null}
                    </button>
                  </div>
                ) : null}
                <div className={`grid flex-1 gap-1.5 ${resolvedPreviewImage ? 'grid-cols-3' : 'grid-cols-2'}`}>
                <button
                  type="button"
                  onClick={() => {
                    setInputMode('model-capture');
                    setStageView('stage');
                  }}
                  className={`rounded-lg px-3 py-2 text-xs font-bold transition md:text-sm ${stageView === 'stage' && inputMode === 'model-capture' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}
                >
                  真实模型取景
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setInputMode('uploaded-snapshot');
                    setStageView('stage');
                  }}
                  className={`rounded-lg px-3 py-2 text-xs font-bold transition md:text-sm ${stageView === 'stage' && inputMode === 'uploaded-snapshot' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}
                >
                  模型截图输入
                </button>
                {resolvedPreviewImage ? (
                  <button
                    type="button"
                    onClick={() => setStageView('result')}
                    className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-2 text-xs font-bold transition md:text-sm ${stageView === 'result' ? 'bg-emerald-600 text-white shadow-sm' : 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100'}`}
                  >
                    <ImageIcon className="h-3.5 w-3.5" />
                    渲染结果对比
                  </button>
                ) : null}
                </div>
              </div>
            </div>
            {message ? (
              <div className="flex items-start gap-2 rounded-xl border border-amber-100 bg-amber-50 px-4 py-2.5 text-xs leading-5 text-amber-700">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{message}</span>
              </div>
            ) : null}

            {stageView === 'result' && resolvedPreviewImage ? (
              <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-4 py-3">
                  <div>
                    <p className="text-sm font-bold text-slate-900">白模快渲成果对比</p>
                    <p className="mt-0.5 text-xs text-slate-500">拖动对比条检查建筑体块与材质光影还原度，可随时切回 3D 视口调整机位。</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setStageView('stage')}
                    className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50"
                  >
                    返回 3D 取景
                  </button>
                </div>
                <div className="p-4">
                  <GenerationImageViewer
                    sourceImageUrl={resolvedOriginalUrl}
                    sourceImageAssetId={state.inputImage?.assetId}
                    resultImageUrl={getOriginalResultImageUrl(activeResult, resolvedPreviewImage)}
                    resultImageAssetId={getOriginalResultAssetId(activeResult)}
                    viewMode={resultViewerMode}
                    onViewModeChange={setResultViewerMode}
                    defaultViewMode={resolvedOriginalUrl ? 'overlay' : 'result'}
                    isGenerating={state.isGenerating}
                  />
                </div>
              </div>
            ) : inputMode === 'uploaded-snapshot' ? (
              <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
                <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
                  <div>
                    <p className="text-sm font-bold text-slate-900">上传模型截图</p>
                    <p className="mt-1 text-xs text-slate-500">上传 SU / Rhino / Blender / 白模截图</p>
                  </div>
                </div>
                <div className="flex h-[calc(100vh-148px)] min-h-[440px] flex-col items-center justify-center bg-slate-50 p-6 xl:min-h-[580px]">
                  {snapshotUrl ? (
                    <img src={snapshotUrl} alt="上传的模型截图" className="max-h-full w-full max-w-full object-contain" onError={() => warnImageLoadFailure(rawSnapshotUrl, snapshotUrl)} />
                  ) : (
                    <div className="max-w-sm text-center">
                      <Camera className="mx-auto h-10 w-10 text-slate-300" />
                      <p className="mt-3 text-sm font-bold text-slate-800">上传 SU / Rhino / Blender / 白模截图</p>
                      <p className="mt-2 text-xs leading-5 text-slate-500">该截图将直接作为结构参考图，无需上传 3D 模型；也支持直接按 <kbd className="rounded bg-white px-1.5 py-0.5 font-mono text-[11px] font-bold text-slate-700 shadow-sm">Ctrl+V</kbd> 粘贴截图。</p>
                    </div>
                  )}
                  <button
                    type="button"
                    onClick={() => snapshotInputRef.current?.click()}
                    disabled={isUploadingModel}
                    className="mt-5 inline-flex items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-bold text-white disabled:opacity-50"
                  >
                    <Upload className="h-4 w-4" />
                    {snapshotUrl ? '重新上传截图' : '上传截图'}
                  </button>
                </div>
              </div>
            ) : (
            <div className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
              <div className="flex items-center justify-between border-b border-slate-100 px-4 py-2.5">
                <div>
                  <p className="text-sm font-bold text-slate-900">真实模型视角</p>
                  <p className="mt-0.5 text-xs text-slate-500">{selectedModelDetails}</p>
                </div>
                <div className="hidden text-xs font-semibold text-slate-400 sm:block">旋转、缩放、漫游并截取当前视角</div>
              </div>
              <div className="h-[calc(100vh-148px)] min-h-[440px] xl:min-h-[580px]">
                {selectedModel && isSelectedModelBlocked ? (
                  <ModelOptimizationGate
                    model={selectedModel}
                    onRefresh={() => void refreshModelAsset(selectedModel.id)}
                    onRetry={() => {
                      void optimizeModelAsset(selectedModel.id).then(record => {
                        const updated = mapModelAssetRecord(record, originalLoadApprovals[record.id]);
                        setModels(previous => previous.map(item => item.id === updated.id ? updated : item));
                        setSelectedModel(updated);
                      });
                    }}
                    onLoadOriginal={() => {
                      setOriginalLoadApprovals(previous => ({ ...previous, [selectedModel.id]: true }));
                      setSelectedModel(mapModelFromApprovedOriginal(selectedModel));
                    }}
                  />
                ) : selectedModel ? (
                  <LazyModelViewer ref={viewerRef} asset={selectedModel} minHeight={560} defaultEdgesEnabled />
                ) : (
                  <div className="flex h-full items-center justify-center text-sm font-bold text-slate-400">请先选择一个 3D 模型</div>
                )}
              </div>
            </div>
            )}
          </div>

          <aside className="max-h-none space-y-4 overflow-y-visible rounded-xl border border-slate-200 bg-white p-4 shadow-sm lg:max-h-[calc(100vh-92px)] lg:overflow-y-auto custom-scrollbar">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-slate-950 text-white">
                  <Box className="h-5 w-5" />
                </div>
                <div>
                  <p className="text-base font-bold text-slate-950">白模快渲</p>
                  <p className="mt-0.5 text-xs text-slate-500">单栏一体化取景、渲染与成果流转</p>
                </div>
              </div>
              {onReset ? (
                <button
                  type="button"
                  onClick={onReset}
                  disabled={state.isGenerating}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-[11px] font-bold text-slate-500 hover:bg-slate-50 disabled:opacity-40"
                  title="重置当前步骤"
                >
                  <RotateCcw className="h-3 w-3" />
                  重置
                </button>
              ) : null}
            </div>

            {state.isGenerating || state.generationError || resolvedPreviewImage ? (
              <div className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/90 p-3">
                <NormalizedGenerationProgress result={normalizedResult} compact />
                {state.isGenerating && state.generationJobId && onCancelGeneration ? (
                  <button
                    type="button"
                    onClick={onCancelGeneration}
                    className="w-full rounded-lg bg-rose-50 px-3 py-2 text-xs font-bold text-rose-600 hover:bg-rose-100"
                  >
                    取消当前任务
                  </button>
                ) : null}
                {state.generationError ? (
                  <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs leading-5 text-rose-700 whitespace-pre-line">
                    {state.generationError}
                  </div>
                ) : null}
                {resolvedPreviewImage ? (
                  <div className="space-y-2.5">
                    {resultOptions.length > 1 && onSelectGenerationResult ? (
                      <div className="grid grid-cols-3 gap-1.5">
                        {resultOptions.map((option, index) => {
                          const isSelected = option.id === activeResult?.id;
                          return (
                            <div
                              key={option.id}
                              className={`relative overflow-hidden rounded-lg border ${isSelected ? 'border-blue-500 ring-2 ring-blue-100' : 'border-slate-200 bg-white'}`}
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  onSelectGenerationResult(option.id);
                                  setStageView('result');
                                }}
                                className="block w-full text-left"
                              >
                                <img src={resolveAssetUrl(option.imageUrl)} alt={option.variantLabel || `结果 ${index + 1}`} className="h-14 w-full object-cover" />
                              </button>
                              {onToggleGenerationFavorite ? (
                                <button
                                  type="button"
                                  onClick={() => onToggleGenerationFavorite(option.id)}
                                  className={`absolute right-1 top-1 rounded-full p-1 ${option.isFavorite ? 'bg-rose-500 text-white' : 'bg-slate-900/60 text-white'}`}
                                  aria-label="收藏结果"
                                >
                                  <Heart className="h-2.5 w-2.5" />
                                </button>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    ) : null}
                    <GenerationResultActions
                      result={normalizedResult}
                      featureName="白模快渲"
                      projectName={projectName}
                      compact
                    />
                    <button
                      type="button"
                      onClick={() => void handleLockResultAsAnchor(activeResult)}
                      disabled={state.isGenerating || isLockingAnchor}
                      className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs font-black text-indigo-800 transition hover:bg-indigo-100 disabled:opacity-50"
                    >
                      <Anchor className="h-3.5 w-3.5" />
                      {state.config.modelStyleAnchorAssetId && state.config.modelStyleAnchorAssetId === getOriginalResultAssetId(activeResult)
                        ? '已锁定为套图主视觉锚点'
                        : isLockingAnchor
                          ? '正在锁定主视觉锚点…'
                          : '设为套图主视觉锚点（跨视角统一材质光影）'}
                    </button>
                    {onSecondaryEditResult ? (
                      <SecondaryEditActions
                        resultId={activeResultId}
                        disabled={state.isGenerating}
                        compact
                        onAction={onSecondaryEditResult}
                      />
                    ) : null}
                    {onSendResultToStep ? (
                      <ResultSendActions
                        resultId={activeResultId}
                        currentStep={GenerationStep.ModelSnapshotRender}
                        disabled={state.isGenerating}
                        compact
                        onSend={onSendResultToStep}
                        onSecondaryAction={onSecondaryEditResult}
                      />
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}

            <div className="rounded-xl border border-slate-100 bg-slate-50 p-3">
              <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">模型文件信息</p>
              <p className="mt-2 truncate text-sm font-bold text-slate-800">{selectedModel?.fileName || '尚未选择模型'}</p>
              <p className="mt-1 text-xs text-slate-500">{selectedModel ? `${selectedModel.fileType.toUpperCase()} / ${selectedModel.size}` : '请上传或选择模型资产'}</p>
              {selectedModel?.optimizationStatus === 'failed' && isModelServiceUnavailable(selectedModel.optimizationError) ? (
                <p className="mt-2 rounded-lg border border-amber-100 bg-amber-50 px-2 py-1.5 text-[11px] leading-5 text-amber-700">
                  当前服务器未启用模型轻量化/转换服务，已继续使用原始模型。
                </p>
              ) : null}
              {selectedModel ? (
                <ModelOptimizationSummary
                  model={selectedModel}
                  onOptimize={() => {
                    void optimizeModelAsset(selectedModel.id).then(record => {
                      const updated = mapModelAssetRecord(record, originalLoadApprovals[record.id]);
                      setModels(previous => previous.map(item => item.id === updated.id ? updated : item));
                      setSelectedModel(updated);
                    }).catch(error => {
                      setMessage(error instanceof Error ? error.message : '触发模型轻量化失败。');
                    });
                  }}
                />
              ) : null}
            </div>

            {inputMode === 'model-capture' ? (
              <div className="space-y-3 rounded-xl border border-slate-100 bg-slate-50 p-3">
                <div>
                  <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">相机预设</p>
                  <p className="mt-1 text-xs leading-5 text-slate-500">先切换室内、外立面或鸟瞰视角，再保存为书签。</p>
                </div>
                <div className="grid grid-cols-3 gap-1.5">
                  {cameraPresets.map(preset => (
                    <button
                      key={preset.value}
                      type="button"
                      onClick={() => handleApplyCameraPreset(preset.value)}
                      disabled={!canCapture || isAutoCapturingPresets}
                      className={`rounded-lg px-2 py-2 text-[11px] font-bold transition disabled:opacity-40 ${activeCameraPreset === preset.value ? 'bg-slate-900 text-white' : 'border border-slate-200 bg-white text-slate-600 hover:border-blue-200'}`}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => void handleCaptureReportPresets()}
                  disabled={!canCapture || isAutoCapturingPresets || isCapturing}
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-[11px] font-bold text-blue-700 transition hover:bg-blue-100 disabled:opacity-45"
                >
                  {isAutoCapturingPresets ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                  {isAutoCapturingPresets ? '正在自动采集汇报四视角…' : '一键采集汇报四视角（外立面/侧立面/鸟瞰/室内）'}
                </button>
              </div>
            ) : null}

            {inputMode === 'model-capture' ? (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">多视角列表</p>
                    <p className="mt-1 text-[11px] text-slate-500">勾选多个书签后批量快渲，每个视角创建独立任务。</p>
                  </div>
                  <span className="rounded-full bg-slate-100 px-2 py-1 text-[10px] font-bold text-slate-600">{bookmarks.length} 个</span>
                </div>
                {bookmarks.length > 0 ? (
                  <div className="max-h-64 space-y-2 overflow-y-auto pr-1 custom-scrollbar">
                    {bookmarks.map(bookmark => (
                      <div key={bookmark.id} className={`flex gap-2 rounded-xl border p-2 ${state.config.modelViewBookmarkId === bookmark.id ? 'border-blue-400 bg-blue-50' : 'border-slate-200 bg-white'}`}>
                        <input
                          type="checkbox"
                          checked={selectedBookmarkIds.includes(bookmark.id)}
                          onChange={event => setSelectedBookmarkIds(previous => event.currentTarget.checked ? [...new Set([...previous, bookmark.id])] : previous.filter(id => id !== bookmark.id))}
                          className="mt-1 h-4 w-4 rounded border-slate-300 text-blue-600"
                          aria-label={`选择 ${bookmark.name}`}
                        />
                        <button type="button" onClick={() => handleSelectBookmark(bookmark)} className="min-w-0 flex-1 text-left">
                          <img src={resolveAssetUrl(bookmark.snapshotUrl)} alt={bookmark.name} className="h-16 w-full rounded-lg bg-slate-100 object-cover" />
                          <span className="mt-1 block truncate text-xs font-bold text-slate-800">{bookmark.name}</span>
                          <span className="text-[10px] text-slate-500">{readCameraPresetLabel(bookmark.preset)} · {bookmark.edgesEnabled ? '含结构线' : '无结构线'}</span>
                        </button>
                        <button type="button" onClick={() => handleDeleteBookmark(bookmark.id)} className="self-start rounded-lg p-1.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600" aria-label={`删除 ${bookmark.name}`}>
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="rounded-xl border border-dashed border-slate-200 bg-white px-3 py-4 text-center text-xs text-slate-500">
                    暂无视角书签。调整模型相机后点击“保存当前视角”。
                  </div>
                )}
                <div
                  data-testid="model-style-anchor-card"
                  className={`rounded-xl border p-2.5 text-xs ${
                    state.config.modelStyleAnchorAssetId
                      ? 'border-indigo-200 bg-indigo-50/80 text-indigo-950'
                      : 'border-slate-200 bg-slate-50 text-slate-600'
                  }`}
                >
                  {state.config.modelStyleAnchorAssetId ? (
                    <div className="flex items-center gap-2.5">
                      {state.config.modelStyleAnchorUrl ? (
                        <img
                          src={resolveAssetUrl(state.config.modelStyleAnchorUrl)}
                          alt="套图主视觉锚点"
                          className="h-11 w-14 shrink-0 rounded-lg border border-indigo-200 object-cover"
                        />
                      ) : (
                        <div className="flex h-11 w-14 shrink-0 items-center justify-center rounded-lg bg-indigo-100 text-indigo-700">
                          <Lock className="h-4 w-4" />
                        </div>
                      )}
                      <div className="min-w-0 flex-1">
                        <p className="flex items-center gap-1 text-[11px] font-black text-indigo-800">
                          <Lock className="h-3 w-3 shrink-0" />
                          套图视觉锚点已锁定
                        </p>
                        <p className="mt-0.5 truncate text-[11px] text-indigo-700">
                          {state.config.modelStyleAnchorLabel || '主视角定调图'}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={handleClearStyleAnchor}
                        className="rounded-lg p-1 text-indigo-500 hover:bg-white hover:text-rose-600"
                        title="取消锚点锁定"
                        aria-label="取消锚点锁定"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ) : (
                    <label className="flex cursor-pointer items-start gap-2">
                      <input
                        type="checkbox"
                        checked={autoAnchorFromFirstView}
                        onChange={event => setAutoAnchorFromFirstView(event.currentTarget.checked)}
                        className="mt-0.5 h-3.5 w-3.5 rounded border-slate-300 text-indigo-600"
                      />
                      <span className="leading-4">
                        <span className="block text-[11px] font-black text-slate-800">首视角主视觉锚点一致性（推荐）</span>
                        <span className="mt-0.5 block text-[10px] text-slate-500">批量渲染时自动以第 1 张出图锁定地板、墙面与光影色温，统一整套汇报图风格。</span>
                      </span>
                    </label>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => void handleBatchGenerate()}
                  disabled={selectedBookmarks.length === 0 || isBatchGenerating || state.isGenerating}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-indigo-600 px-4 py-2.5 text-xs font-bold text-white disabled:opacity-45"
                >
                  {isBatchGenerating ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Layers3 className="h-4 w-4" />}
                  {isBatchGenerating ? `正在处理 ${batchProgress.current}/${batchProgress.total}` : `批量快渲 ${selectedBookmarks.length} 个视角`}
                </button>
              </div>
            ) : null}

            <div className="space-y-2">
              <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">当前视角截图</p>
              <div className="overflow-hidden rounded-xl border border-slate-200 bg-slate-50">
                {snapshotUrl ? (
                  <>
                    <img src={snapshotUrl} alt="模型视角截图预览" className="h-40 w-full object-cover" onError={() => warnImageLoadFailure(rawSnapshotUrl, snapshotUrl)} />
                    <div className="flex items-center gap-2 px-3 py-2 text-xs font-bold text-emerald-700">
                      <CheckCircle2 className="h-4 w-4" />
                      已截取当前视角
                    </div>
                  </>
                ) : (
                  <div className="flex h-36 flex-col items-center justify-center px-4 text-center text-xs leading-5 text-slate-500">
                    <Camera className="mb-3 h-8 w-8 text-slate-300" />
                    尚未截取视角
                  </div>
                )}
              </div>
            </div>

            <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-1">
              <button
                type="button"
                onClick={inputMode === 'uploaded-snapshot' ? () => snapshotInputRef.current?.click() : handleCapture}
                disabled={inputMode === 'model-capture' ? (!canCapture || isCapturing) : isUploadingModel}
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-slate-900 px-4 py-2.5 text-xs font-bold text-white disabled:opacity-50"
              >
                {inputMode === 'uploaded-snapshot' ? <Camera className="h-4 w-4" /> : <BookmarkPlus className="h-4 w-4" />}
                {inputMode === 'uploaded-snapshot' ? (snapshotUrl ? '重新上传截图' : '上传截图') : '保存当前视角'}
              </button>
              <button
                type="button"
                onClick={() => void onGenerate()}
                disabled={!isRenderAllowed}
                className="inline-flex items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-xs font-bold text-white disabled:opacity-50"
              >
                {state.isGenerating ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                {state.isGenerating ? 'AI 渲染中…' : inputMode === 'uploaded-snapshot' ? '使用该截图生成' : '当前视角快渲'}
              </button>
              {!isRenderAllowed && disabledReason ? (
                <p className="text-center text-[11px] font-semibold text-amber-700">{disabledReason}</p>
              ) : null}
            </div>

            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              disabled={isUploadingModel}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-blue-50 px-4 py-2.5 text-sm font-bold text-blue-700 disabled:opacity-50"
            >
              <Upload className="h-4 w-4" />
              {isUploadingModel ? '上传中...' : '上传模型'}
            </button>
            <div className="rounded-xl border border-slate-100 bg-slate-50 p-3 text-xs leading-5 text-slate-600">
              <p className="font-bold text-slate-800">支持 GLB、GLTF、OBJ、DAE、STL、ZIP，单个模型最大 {MAX_MODEL_SIZE_MB}MB。DAE/OBJ 如包含贴图，请上传 ZIP 资源包。</p>
              <p>超过 30MB 的模型会优先等待后端轻量化预览，避免浏览器直接加载大模型。</p>
              <p className="font-semibold text-amber-700">暂不支持 FBX 和 SKP 原生文件。</p>
            </div>

            <div className="space-y-2">
              <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">模型资产</p>
              {isLoadingModels ? (
                <div className="rounded-xl bg-slate-50 p-3 text-xs text-slate-500">正在加载模型资产...</div>
              ) : models.length > 0 ? (
                <div className="max-h-60 space-y-2 overflow-y-auto pr-1 custom-scrollbar">
                  {models.map(model => (
                    <button
                      key={model.id}
                      type="button"
                      onClick={() => {
                        setSelectedModel(model);
                        onUpdateInputImage(null);
                        onUpdateConfig({ modelViewBookmarks: [], modelViewBookmarkId: undefined, modelViewBatchId: undefined });
                        setSelectedBookmarkIds([]);
                        setMessage(null);
                      }}
                      className={`w-full rounded-xl border p-3 text-left transition-colors ${selectedModel?.id === model.id ? 'border-blue-500 bg-blue-50' : 'border-slate-200 bg-white hover:bg-slate-50'}`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-sm font-bold text-slate-800">{model.name}</span>
                        <span className="rounded bg-slate-100 px-2 py-1 text-[10px] font-bold text-slate-500">{model.fileType.toUpperCase()}</span>
                      </div>
                      <p className="mt-1 truncate text-xs text-slate-500">{model.fileName}</p>
                      {model.convertedUrl ? <p className="mt-1 text-[11px] font-semibold text-emerald-600">已转换为 GLB，预览优先使用转换文件</p> : null}
                      <p className="mt-1 text-[11px] font-semibold text-slate-500">{readOptimizationStatusLabel(model.optimizationStatus)}</p>
                      {!model.previewable ? <p className="mt-2 text-[11px] font-semibold text-amber-700">该格式暂不支持截图预览</p> : null}
                    </button>
                  ))}
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-slate-200 bg-slate-50 p-4 text-xs leading-5 text-slate-500">
                  还没有模型资产，请先上传 GLB、GLTF、OBJ、DAE 或 STL 模型。推荐使用 GLB。
                </div>
              )}
            </div>

            <div className="space-y-3 border-t border-slate-100 pt-4">
              <div className="space-y-2 rounded-xl border border-slate-100 bg-slate-50 p-3">
                <div className="flex items-center justify-between gap-2">
                  <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">建筑渲染氛围一键预设</p>
                  <span className="text-[10px] font-semibold text-blue-600">同步灯光与摄影提示词</span>
                </div>
                <div className="grid grid-cols-1 gap-1.5">
                  {ARCHITECTURAL_MOOD_PRESETS.map(preset => (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => handleApplyMoodPreset(preset.id)}
                      className={`rounded-lg border px-2.5 py-2 text-left transition ${
                        activeMoodPresetId === preset.id
                          ? 'border-blue-500 bg-blue-50 text-blue-900'
                          : 'border-slate-200 bg-white text-slate-700 hover:border-blue-200'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold">{preset.label}</span>
                        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-semibold text-slate-500">{preset.tag}</span>
                      </div>
                      <p className="mt-1 text-[10px] leading-4 text-slate-500">{preset.desc}</p>
                    </button>
                  ))}
                </div>
              </div>
              <SmartPromptAssistant mode="model-render" config={state.config} compact onUpdateConfig={onUpdateConfig} />
              <label className="block">
                <span className="text-[10px] font-bold uppercase tracking-widest text-slate-400">额外补充要求</span>
                <div className="mt-2">
                  <PromptVoiceAssistant
                    generationStep={GenerationStep.ModelSnapshotRender}
                    currentPrompt={state.config.customPrompt || state.config.prompt || ''}
                    context={state.config as unknown as Record<string, unknown>}
                    onApplyPrompt={prompt => onUpdateConfig({ customPrompt: prompt })}
                  />
                </div>
                <textarea
                  value={state.config.customPrompt || state.config.prompt}
                  onChange={event => onUpdateConfig({ customPrompt: event.target.value })}
                  placeholder="可选：补充材质、光线、场景或设计意图；不填写也会根据上方参数生成。"
                  className="mt-2 h-24 w-full resize-none rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-sm outline-none focus:border-blue-300"
                />
              </label>
            </div>
          </aside>
        </div>
      </section>
    </>
  );
}

function ModelOptimizationGate({ model, onRefresh, onRetry, onLoadOriginal }: { model: AssetModel; onRefresh: () => void; onRetry: () => void; onLoadOriginal: () => void }) {
  const status = model.optimizationStatus;
  const isFailed = status === 'failed';

  return (
    <div className="flex h-full items-center justify-center bg-slate-50 p-6">
      <div className="max-w-md rounded-2xl border border-slate-200 bg-white p-5 text-center shadow-sm">
        <RefreshCw className={`mx-auto h-8 w-8 text-blue-500 ${isOptimizationInProgress(status) ? 'animate-spin' : ''}`} />
        <p className="mt-4 text-sm font-bold text-slate-900">
          {isFailed ? '模型轻量化失败' : '模型正在轻量化处理，请稍候...'}
        </p>
        <p className="mt-2 text-xs leading-5 text-slate-500">
          {isFailed
            ? `模型轻量化失败：${model.optimizationError || 'Model optimization requires Blender on the server.'}`
            : '大体积 STL / OBJ / DAE / GLB 会优先生成 Web 预览 GLB，避免浏览器直接加载原始大模型。'}
        </p>
        {isFailed ? (
          <p className="mt-2 text-xs leading-5 text-amber-700">模型较大，建议转换为 GLB 后上传，或在服务器安装 Blender 以启用自动轻量化。</p>
        ) : null}
        <div className="mt-4 grid gap-2 sm:grid-cols-2">
          <button type="button" onClick={onRefresh} className="rounded-xl bg-slate-100 px-4 py-2 text-xs font-bold text-slate-700">
            刷新状态
          </button>
          {isFailed ? (
            <button type="button" onClick={onRetry} className="rounded-xl bg-blue-50 px-4 py-2 text-xs font-bold text-blue-700">
              重新轻量化
            </button>
          ) : null}
          {isFailed || model.optimizationStatus === 'skipped' ? (
            <button type="button" onClick={onLoadOriginal} className="rounded-xl bg-amber-50 px-4 py-2 text-xs font-bold text-amber-700 sm:col-span-2">
              尝试加载原始模型
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function ModelOptimizationSummary({ model, onOptimize }: { model: AssetModel; onOptimize?: () => void }) {
  const reductionLabel = formatOptimizationReduction(model.originalFileSize, model.optimizedFileSize);
  const canOptimize = model.id.startsWith('model_') && !isOptimizationInProgress(model.optimizationStatus);
  return (
    <div className="mt-3 space-y-2">
      <ModelProcessingStatus model={model} compact />
      <div className="space-y-1 rounded-lg bg-white px-3 py-2 text-[11px] leading-5 text-slate-500">
        <p><span className="font-bold text-slate-700">当前加载：</span>{model.usesOptimizedPreview ? '轻量化预览' : model.convertedUrl ? '转换后 GLB' : '原始模型'}</p>
        <p><span className="font-bold text-slate-700">原始大小：</span>{formatFileSize(model.originalFileSize || 0)}</p>
        {model.optimizedFileSize ? (
          <p>
            <span className="font-bold text-slate-700">预览大小：</span>
            {formatFileSize(model.optimizedFileSize)}
            {reductionLabel ? `（${reductionLabel}）` : ''}
          </p>
        ) : null}
        {typeof model.metadata?.optimizedFaceCount === 'number' ? (
          <p>
            <span className="font-bold text-slate-700">几何面数：</span>
            {typeof model.metadata.faceCount === 'number' ? `${formatModelCount(model.metadata.faceCount)} → ` : ''}
            {formatModelCount(model.metadata.optimizedFaceCount)}
          </p>
        ) : null}
        {canOptimize && onOptimize ? (
          <button
            type="button"
            onClick={onOptimize}
            className="mt-1 inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1 text-[11px] font-bold text-blue-700 hover:bg-blue-100"
          >
            <RefreshCw className="h-3 w-3" />
            {model.optimizationStatus === 'succeeded' ? '重新轻量化' : '立即轻量化'}
          </button>
        ) : null}
      </div>
    </div>
  );
}

function mapModelAssetRecord(asset: ModelAssetRecord, forceOriginal = false): AssetModel {
  return mapModelAssetRecordToAssetModel(asset, { forceOriginal, category: '未分类' });
}

function mapModelFromApprovedOriginal(model: AssetModel): AssetModel {
  return mapModelToOriginalSource(model);
}

function isOptimizationInProgress(status: AssetModel['optimizationStatus']) {
  return status === 'pending' || status === 'processing';
}

function isModelPreviewBlocked(model: AssetModel): boolean {
  if (model.usesOptimizedPreview) return false;
  if (model.conversionStatus === 'failed' || model.convertedUrl) return false;
  if (model.optimizationStatus === 'failed' && isModelServiceUnavailable(model.optimizationError)) return false;
  const originalSize = model.originalFileSize || 0;
  if (isOptimizationInProgress(model.optimizationStatus)) return originalSize >= MODEL_OPTIMIZATION_THRESHOLD_BYTES;
  if (model.optimizationStatus === 'failed') return originalSize >= MODEL_OPTIMIZATION_THRESHOLD_BYTES;
  return originalSize >= MODEL_OPTIMIZATION_THRESHOLD_BYTES && !model.previewUrl && !model.optimizedUrl;
}

function isModelServiceUnavailable(message?: string | null): boolean {
  return Boolean(message && /Blender|未启用模型轻量化\/转换服务|requires Blender/i.test(message));
}

function readOptimizationStatusLabel(status: AssetModel['optimizationStatus']) {
  if (status === 'pending' || status === 'processing') return '正在轻量化';
  if (status === 'succeeded') return '轻量化完成';
  if (status === 'failed') return '轻量化失败';
  if (status === 'skipped') return '未处理';
  return '未处理';
}

function formatFileSize(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return '未知';
  if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(size / 1024))} KB`;
}

function buildBookmarkMetadata(
  bookmark: ModelViewBookmark,
  model: AssetModel,
  batch?: { batchGroupId: string; batchIndex: number; batchCount: number },
): ModelSnapshotMetadata {
  return {
    sourceType: 'model-snapshot',
    inputSource: 'model-capture',
    sourceModelAssetId: model.id,
    snapshotAssetId: bookmark.snapshotAssetId,
    modelPreviewUrl: model.convertedUrl || (model.usesOptimizedPreview ? model.modelUrl : model.previewUrl || model.optimizedUrl),
    usedOptimizedModel: Boolean(model.usesOptimizedPreview),
    optimizationStatus: model.optimizationStatus,
    width: bookmark.width,
    height: bookmark.height,
    camera: bookmark.camera,
    viewMode: bookmark.viewMode,
    clippingEnabled: bookmark.clippingEnabled,
    clippingHeight: bookmark.clippingHeight,
    xrayEnabled: bookmark.xrayEnabled,
    edgesEnabled: bookmark.edgesEnabled,
    bookmarkId: bookmark.id,
    bookmarkName: bookmark.name,
    cameraPreset: bookmark.preset,
    batchGroupId: batch?.batchGroupId,
    batchIndex: batch?.batchIndex,
    batchCount: batch?.batchCount,
    createdAt: bookmark.createdAt,
  };
}

function bookmarkToUploadedImage(bookmark: ModelViewBookmark, localDataUrl?: string, size = 0): UploadedImage {
  return {
    id: bookmark.id,
    name: `${bookmark.name}.png`,
    type: 'image/png',
    size,
    dataUrl: localDataUrl || bookmark.snapshotUrl,
    url: bookmark.snapshotUrl,
    assetId: bookmark.snapshotAssetId,
    width: bookmark.width,
    height: bookmark.height,
    uploadStatus: 'uploaded',
  };
}

function readCameraPresetLabel(preset: ModelCameraPreset): string {
  return cameraPresets.find(option => option.value === preset)?.label || '自定义';
}

function waitAnimationFrames(count = 2): Promise<void> {
  return new Promise(resolve => {
    let remaining = Math.max(1, count);
    const step = () => {
      remaining -= 1;
      if (remaining <= 0) resolve();
      else window.requestAnimationFrame(step);
    };
    window.requestAnimationFrame(step);
  });
}

function createClientId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return `${prefix}-${crypto.randomUUID()}`;
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function dataUrlToFile(dataUrl: string, filename: string): File {
  const [header, encoded] = dataUrl.split(',');
  const mimeType = /^data:([^;,]+)/u.exec(header || '')?.[1] || 'image/png';
  const binary = window.atob(encoded || '');
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new File([bytes], filename, { type: mimeType });
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(reader.error || new Error('截图读取失败'));
    reader.readAsDataURL(file);
  });
}

function readImageDimensions(dataUrl: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      const width = image.naturalWidth || image.width;
      const height = image.naturalHeight || image.height;
      if (width > 0 && height > 0) {
        resolve({ width, height });
      } else {
        reject(new Error('Unable to read snapshot dimensions.'));
      }
    };
    image.onerror = () => reject(new Error('Unable to read snapshot dimensions.'));
    image.src = dataUrl;
  });
}
