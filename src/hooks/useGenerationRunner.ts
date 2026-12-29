import { useCallback, type Dispatch, type SetStateAction } from 'react';
import { generateFloorplanTo3D, generateInpainting, generateStyleRender } from '../api/generation';
import { buildSmartPrompt, readSmartPromptUserSupplement, type SmartPromptMode } from '../promptTemplates/intelligentPromptTemplates';
import { resolvePlanColorizeStyles } from '../constants/planColorizeStyles';
import { resolveFloorplanBatchCount, resolveFloorplanVariantPlans } from '../constants/floorplanVariants';
import { saveGenerationRecord } from '../storage/history';
import {
  createGenerationJob,
  createProjectGeneration,
  getGenerationJob,
  getImageAsset,
  getProject,
  listProjectGenerations,
  normalizeCreditBalanceNumber,
  uploadImageAsset,
  type CreditBalance,
} from '../lib/api';
import { DesignVariantBatchCount, DesignVariantVariableKey, DesignVariantVariableValues, FreeReferenceReference, GenerationBatchItem, GenerationConfig, GenerationHistoryItem, GenerationJobStep, GenerationMode, GenerationProvider, GenerationResultOption, GenerationRunStateOverride, GenerationStep, ObjectFidelity, ObjectInsertCandidateStrategy, ObjectInsertDebugMode, ObjectInsertHarmonyPriority, ObjectInsertItemConfig, ObjectInsertPlacementMode, ObjectInsertPositionConstraintStrength, ObjectInsertSurface, StepState, UploadedImage, VariantStyleKey, type MaskWorkflowMode, type MaterialReplacementMode, type MaterialReplacementTargetScope, type SelectionMode } from '../types';
import { getGenerationCreditCost } from '../utils/generationCredits';
import { isGenerationJobRunningStatus, normalizeGenerationJobResult } from '../utils/generationJobResult';
import { buildFreeReferenceControlPrompt as compileFreeReferenceControlPrompt, buildFreeReferenceTargetSize } from '../utils/freeReferenceWorkflow';
import { designVariantVariableKeys, readDesignVariantDiversity, resolveDesignVariantMatrix } from '../utils/designVariantMatrix';
import {
  assignDesignVariantStylePresets,
  designVariantQualityPreset,
  isDesignVariantStylePresetId,
  normalizeLegacyStyleId,
  readDesignVariantCount,
  readDesignVariantStylePresetName,
} from '../constants/designVariantStylePresets';
import {
  isImagePolishMaterializationMode,
  normalizeImagePolishAspectRatio,
  resolveImagePolishControls,
  resolveImagePolishMode,
  resolveImagePolishOptions,
  resolveImagePolishTargetDimensions,
} from '../constants/imagePolishPrompt';
import { resolveMaterialReplacementMode, validateMaterialReplacePreviewInput } from '../utils/materialReplaceReadiness';
import {
  resolveReplacementStrategy,
  resolveReplacementTargetFromConfig,
  type MaterialReplacementEditingScope,
} from '../utils/materialReplacementTarget';

interface UseGenerationRunnerOptions {
  currentStep: GenerationStep;
  ensureActiveProject: () => Promise<EnsureActiveProjectResult>;
  stepStates: Record<GenerationStep, StepState>;
  setStepStates: Dispatch<SetStateAction<Record<GenerationStep, StepState>>>;
  creditBalance: CreditBalance | null;
  refreshCreditBalance: () => Promise<void>;
  setHistoryItems: Dispatch<SetStateAction<GenerationHistoryItem[]>>;
  onGenerationCompleted?: (jobId: string) => void | Promise<void>;
}

interface EnsureActiveProjectResult {
  projectId: string;
  projectName?: string;
  wasCreated: boolean;
}

export function useGenerationRunner({
  currentStep,
  ensureActiveProject,
  stepStates,
  setStepStates,
  creditBalance,
  refreshCreditBalance,
  setHistoryItems,
  onGenerationCompleted,
}: UseGenerationRunnerOptions) {
  const estimatedCreditCost = getGenerationCreditCost(getGenerationRecordMode(currentStep), stepStates[currentStep].config);
  const currentCreditBalance = normalizeCreditBalanceNumber(creditBalance);
  const hasCreditBalance = creditBalance !== null;
  const isCreditsInsufficient = hasCreditBalance && currentCreditBalance < estimatedCreditCost;

  const handleGenerate = useCallback(async (stateOverride?: GenerationRunStateOverride) => {
    const baseState = stepStates[currentStep];
    let stateAtStart: StepState = stateOverride
      ? {
          ...baseState,
          ...stateOverride,
          config: {
            ...baseState.config,
            ...(stateOverride.config || {}),
          },
      }
      : baseState;
    const requiredCredits = getGenerationCreditCost(getGenerationRecordMode(currentStep), stateAtStart.config);
    const disabledReason = stateAtStart.isGenerating
        ? '正在生成中。'
        : !stateAtStart.inputImage
          ? '请先上传图片。'
          : hasCreditBalance && currentCreditBalance < requiredCredits
            ? `剩余额度不足，本次需要 ${requiredCredits} credits。`
            : null;
    if (import.meta.env.DEV) {
      console.debug({
        action: 'generate_clicked',
        currentFeature: currentStep,
        hasSourceImage: Boolean(stateAtStart.inputImage),
        promptLength: (stateAtStart.config.prompt || '').trim().length,
        disabledReason,
      });
    }
    if (hasCreditBalance && currentCreditBalance < requiredCredits) {
      setStepStates(prev => ({
        ...prev,
        [currentStep]: {
          ...prev[currentStep],
          generationStatus: 'error',
          generationError: `剩余额度不足，本次需要 ${requiredCredits} credits。升级套餐入口将在商业化版本开放。`,
        }
      }));
      return;
    }

    if (currentStep === GenerationStep.MaterialReplace && !stateAtStart.inputImage) {
      setStepStates(prev => ({
        ...prev,
        [currentStep]: {
          ...prev[currentStep],
          generationStatus: 'error',
          generationError: '请先上传或选择一张图片。',
        }
      }));
      return;
    }

    if (!stateAtStart.inputImage) {
      setStepStates(prev => ({
        ...prev,
        [currentStep]: {
          ...prev[currentStep],
          generationStatus: 'error',
          generationError: currentStep === GenerationStep.ModelSnapshotRender ? '请先截取或上传一张模型截图。' : '请先上传图片后再生成预览。',
        }
      }));
      return;
    }

    if (currentStep === GenerationStep.ObjectInsert) {
      const debugMode = readObjectInsertDebugMode(stateAtStart.config);
      const objectItems = readObjectInsertItems(stateAtStart.config);
      const hasPlanarEdgeBandMask = objectItems.some(item => item.insertElementKind === 'planar-graphic' && item.aiEditableRegion === 'edge-band-only')
        && Boolean(readObjectInsertMaskAssetId(stateAtStart.config));
      const needsObject = objectInsertIncludesObject(debugMode);
      const needsPreview = objectInsertIncludesPreview(debugMode);
      const needsMask = hasPlanarEdgeBandMask || objectInsertIncludesMask(debugMode);
      const needsPlacement = needsPreview || needsMask;
      const objectReferenceAssetId = readObjectReferenceAssetId(stateAtStart);
      const placementPreviewAssetId = readObjectInsertPreviewAssetId(stateAtStart.config);
      const placementMaskAssetId = readObjectInsertMaskAssetId(stateAtStart.config);
      const objectPlacement = readObjectInsertPlacement(stateAtStart.config);
      const hasObjectItems = objectItems.length > 0;
      const objectItemsHaveReference = objectItems.some(item => item.referenceAssetIds.length > 0);
      const hasPlacement = Boolean(objectPlacement?.width && objectPlacement.height);
      const missingMessage = needsObject && !stateAtStart.materialImage && !objectItemsHaveReference
          ? '请先上传物体参考图。'
        : needsObject && !objectReferenceAssetId && !objectItemsHaveReference
          ? '物体参考图尚未上传为素材，请重新上传物体图。'
        : needsPreview && !placementPreviewAssetId && !hasObjectItems
          ? 'placement guide 尚未上传，请先点击生成融合效果图重新准备任务。'
        : needsMask && !placementMaskAssetId && !hasObjectItems
          ? 'placement mask 尚未上传，请先点击生成融合效果图重新准备任务。'
        : needsPlacement && !hasPlacement && !hasObjectItems
          ? '请先在画布中摆放物体位置。'
        : '';

      if (missingMessage) {
        setStepStates(prev => ({
          ...prev,
          [currentStep]: {
            ...prev[currentStep],
            generationStatus: 'error',
            generationError: missingMessage,
            generationLogs: [...prev[currentStep].generationLogs, `error: ${missingMessage}`].slice(-8),
          },
        }));
        return;
      }
    }

    const configuredMaterialSelectionMode = stateAtStart.config.selectionMode === 'semantic-auto' || stateAtStart.config.selectionMode === 'smart-select'
      ? stateAtStart.config.selectionMode
      : null;
    let materialSelectionModeAtStart: SelectionMode = configuredMaterialSelectionMode
      || (stateAtStart.config.editMode !== 'mask'
        ? 'semantic-auto'
        : 'smart-select');
    const materialReplacementTargetAtStart = currentStep === GenerationStep.MaterialReplace
      ? resolveReplacementTargetFromConfig(stateAtStart.config)
      : null;
    const materialReplaceTargetModeAtStart = currentStep === GenerationStep.MaterialReplace
      ? readMaterialReplaceTargetMode(stateAtStart.config, materialSelectionModeAtStart)
      : 'object-category';
    const materialReplacementScopeAtStart = currentStep === GenerationStep.MaterialReplace
      ? readMaterialReplacementTargetScope(stateAtStart.config, materialReplaceTargetModeAtStart, materialSelectionModeAtStart)
      : 'current-object';
    if (currentStep === GenerationStep.MaterialReplace) {
      materialSelectionModeAtStart = materialReplaceTargetModeAtStart === 'smart-select' || materialReplacementScopeAtStart === 'selected-region'
        ? 'smart-select'
        : 'semantic-auto';
    }
    const materialReplacementUsesObjectTarget = currentStep === GenerationStep.MaterialReplace
      && materialReplaceTargetModeAtStart === 'object-category';
    const materialReplacementEffectiveEditTarget = currentStep === GenerationStep.MaterialReplace
      && (stateAtStart.config.editTarget || 'general') === 'general'
      && (materialReplacementTargetAtStart || stateAtStart.config.materialReplacementMode || stateAtStart.config.materialReplaceMode)
        ? 'material'
        : stateAtStart.config.editTarget;
    const materialReplaceReference = stateAtStart.materialTextures[0] || stateAtStart.materialImage;
    const materialReplaceReferenceUrl = materialReplaceReference
      ? materialReplaceReference.previewUrl
        || materialReplaceReference.publicUrl
        || materialReplaceReference.url
        || materialReplaceReference.thumbnailUrl
        || materialReplaceReference.dataUrl
      : null;
    const materialReplaceHasMaskSelection = Boolean(stateAtStart.maskImage?.dataUrl || stateAtStart.useFullImageMask);
    const configuredMaterialMaskWorkflowMode: MaskWorkflowMode = materialSelectionModeAtStart === 'semantic-auto'
      ? 'none'
      : 'smart';
    const materialMaskWorkflowModeAtStart: MaskWorkflowMode = currentStep === GenerationStep.MaterialReplace
      ? materialSelectionModeAtStart === 'semantic-auto'
        ? 'none'
        : materialReplaceHasMaskSelection
          ? 'smart'
          : configuredMaterialMaskWorkflowMode
      : 'none';
    const materialReplaceMaskWorkflowActive = materialMaskWorkflowModeAtStart !== 'none';
    const materialSelectionMaskConfirmedAtStart = materialSelectionModeAtStart !== 'smart-select'
      || stateAtStart.config.confirmedSelectionMask === true
      || stateAtStart.config.smartSelectionConfirmed === true
      || stateAtStart.config.smartMaskConfirmed === true;
    const materialReplaceValidation = validateMaterialReplacePreviewInput({
      mode: resolveMaterialReplacementMode(materialReplacementEffectiveEditTarget),
      hasSourceImage: Boolean(
        stateAtStart.inputImage.previewUrl
        || stateAtStart.inputImage.publicUrl
        || stateAtStart.inputImage.url
        || stateAtStart.inputImage.thumbnailUrl
        || stateAtStart.inputImage.dataUrl,
      ),
      hasReference: Boolean(materialReplaceReferenceUrl),
      hasMask: materialReplaceHasMaskSelection,
      hasValidMaskPixels: materialReplaceHasMaskSelection
        && (stateAtStart.maskHasVisiblePixels ?? true),
      hasTargetObject: Boolean(materialReplacementTargetAtStart),
      materialReplacementMode: materialReplaceTargetModeAtStart,
      materialReplaceMode: materialReplaceTargetModeAtStart,
      materialCategory: stateAtStart.config.materialCategory,
      replacementScope: materialReplacementScopeAtStart,
      replacementTarget: materialReplacementTargetAtStart,
      selectionMode: materialSelectionModeAtStart,
      maskWorkflowMode: materialMaskWorkflowModeAtStart,
      maskWorkflowActive: materialReplaceMaskWorkflowActive,
      smartSelectionStatus: stateAtStart.config.smartSelectionStatus,
      maskConfirmed: materialSelectionMaskConfirmedAtStart,
      replacementPrompt: stateAtStart.config.customMaterialPrompt || stateAtStart.config.prompt || '',
      useDefaultPreset: Boolean(stateAtStart.config.targetMaterial),
      isSegmenting: stateAtStart.config.smartSelectionStatus === 'predicting' || stateAtStart.config.smartMaskIsRefining === true,
    });

    if (currentStep === GenerationStep.MaterialReplace && !materialReplaceValidation.valid) {
      setStepStates(prev => ({
        ...prev,
        [currentStep]: {
          ...prev[currentStep],
          generationStatus: 'error',
          generationError: `请先补充：${materialReplaceValidation.missingItems.join('、')}`,
        }
      }));
      return;
    }

    setStepStates(prev => ({
      ...prev,
      [currentStep]: {
        ...prev[currentStep],
        isGenerating: true,
        generationStatus: 'uploading',
        generationError: null,
        generationWarnings: [],
        generationProvider: null,
        generationResultId: null,
        generationCreatedAt: new Date().toISOString(),
        generationJobId: null,
        generationJobStatus: null,
        generationJobDiagnostics: null,
        generationProgress: 0,
        generationLogs: [],
      }
    }));

    await new Promise(resolve => setTimeout(resolve, 120));

    setStepStates(prev => ({
      ...prev,
      [currentStep]: {
        ...prev[currentStep],
        generationStatus: 'generating',
        generationLogs: [...prev[currentStep].generationLogs, 'generating: 准备生成任务。'],
      }
    }));

    let activeProject: EnsureActiveProjectResult;
    try {
      activeProject = await ensureActiveProject();
    } catch (error) {
      const message = error instanceof Error ? error.message : '自动创建项目失败，请稍后重试或手动创建项目。';
      setStepStates(prev => ({
        ...prev,
        [currentStep]: {
          ...prev[currentStep],
          isGenerating: false,
          generationStatus: 'error',
          generationError: message,
          generationJobStatus: 'failed',
          generationProgress: 99,
          generationLogs: [...prev[currentStep].generationLogs, `error: ${message}`].slice(-8),
        },
      }));
      return;
    }

    const activeProjectId = activeProject.projectId;
    const autoProjectNotice = activeProject.wasCreated && activeProject.projectName
      ? `已自动创建项目 ${activeProject.projectName}`
      : null;
    let activeProjectName = activeProject.projectName || null;
    if (!activeProjectName && activeProjectId) {
      try {
        activeProjectName = (await getProject(activeProjectId)).name;
      } catch {
        activeProjectName = null;
      }
    }
    if (autoProjectNotice) {
      setStepStates(prev => ({
        ...prev,
        [currentStep]: {
          ...prev[currentStep],
          generationWarnings: [...prev[currentStep].generationWarnings, autoProjectNotice],
          generationLogs: [...prev[currentStep].generationLogs, `project: ${autoProjectNotice}`].slice(-8),
        },
      }));
    }

    if (!stateAtStart.inputImage.assetId) {
      try {
        const uploadedInputImage = await ensureUploadedInputImageAsset(stateAtStart.inputImage, `archai-continuation-${Date.now()}`);
        stateAtStart = {
          ...stateAtStart,
          inputImage: uploadedInputImage,
          config: {
            ...stateAtStart.config,
            sourceImageAssetId: uploadedInputImage.assetId,
          },
        };
        setStepStates(prev => ({
          ...prev,
          [currentStep]: {
            ...prev[currentStep],
            inputImage: uploadedInputImage,
            config: {
              ...prev[currentStep].config,
              sourceImageAssetId: uploadedInputImage.assetId,
            },
            generationLogs: [...prev[currentStep].generationLogs, 'upload: 已将来源结果图上传为素材。'].slice(-8),
          },
        }));
      } catch (error) {
        const message = error instanceof Error ? error.message : '来源结果图上传失败，请重新上传图片后再生成。';
        setStepStates(prev => ({
          ...prev,
          [currentStep]: {
            ...prev[currentStep],
            isGenerating: false,
            generationStatus: 'error',
            generationError: message,
            generationLogs: [...prev[currentStep].generationLogs, `error: ${message}`].slice(-8),
          },
        }));
        return;
      }
    }

    const canUseAsyncJob = Boolean(
      activeProjectId &&
      stateAtStart.inputImage.assetId,
    );
    if (import.meta.env.DEV && currentStep === GenerationStep.PanoramaQuickRender) {
      console.debug('[PanoramaQuickRender] generation runner preflight', {
        selectedProjectId: activeProjectId,
        inputImageAssetId: stateAtStart.inputImage.assetId,
        inputImageId: stateAtStart.inputImage.id,
        configPanoramaAssetId: stateAtStart.config.panoramaAssetId,
        canUseAsyncJob,
        willCreateGenerationJob: canUseAsyncJob,
      });
    }

    if (canUseAsyncJob && activeProjectId && stateAtStart.inputImage.assetId) {
      try {
        const generationMode = getGenerationRecordMode(currentStep);
        const generationStep = getGenerationJobStep(currentStep);
        const promptForRequest = buildPromptForGeneration(currentStep, stateAtStart.config.prompt, stateAtStart);
        const userSupplementPrompt = readSupplementalPromptForGeneration(currentStep, stateAtStart.config);
        const configForRequest = buildConfigForGeneration(currentStep, stateAtStart.config);
        const targetSizeConfig = buildTargetSizeConfig(stateAtStart.inputImage, currentStep, stateAtStart.config);
        const isPanoramaQuickRender = currentStep === GenerationStep.PanoramaQuickRender;
        const isObjectInsert = currentStep === GenerationStep.ObjectInsert;
        const isObjectInsertPreviewFusion = isObjectInsert;
        const isFreeReferenceImage = currentStep === GenerationStep.FreeReferenceImage;
        const isImagePolish = currentStep === GenerationStep.ImagePolish;
        const imagePolishMode = resolveImagePolishMode(stateAtStart.config.imagePolishMode, stateAtStart.config.enhanceMaterials === true);
        const imagePolishControls = resolveImagePolishControls(stateAtStart.config.imagePolishControls, imagePolishMode);
        const imagePolishOptions = resolveImagePolishOptions(stateAtStart.config);
        const imagePolishAspectRatio = normalizeImagePolishAspectRatio(stateAtStart.config.aspectRatio);
        const imagePolishEnhanceMaterials = isImagePolish && isImagePolishMaterializationMode(imagePolishMode);
        const imagePolishPromptMode = imagePolishEnhanceMaterials ? 'materialization' : imagePolishMode === 'standard' ? 'standard_polish' : 'conservative_polish';
        const isPlanColorize = currentStep === GenerationStep.PlanColorize;
        const isFloorplanMultiPlan = currentStep === GenerationStep.FloorplanTo3D
          && stateAtStart.config.floorplanOutputMode === 'multi';
        const freeReferenceTargetSizeConfig = isFreeReferenceImage
          ? buildFreeReferenceTargetSizeConfig(stateAtStart.config, stateAtStart.inputImage)
          : {};
        const freeReferenceAssetIds = isFreeReferenceImage
          ? readConfigStringArray(stateAtStart.config.referenceImageAssetIds).slice(0, 6)
          : [];
        const freeReferenceReferences = isFreeReferenceImage
          ? readFreeReferenceReferences(stateAtStart.config, freeReferenceAssetIds)
          : [];
        const planColorizeStyles = isPlanColorize
          ? resolvePlanColorizeStyles(
              stateAtStart.config.planColorizeBatchEnabled
                ? stateAtStart.config.planColorizeStyleIds
                : stateAtStart.config.selectedStyleId || stateAtStart.config.planColorizeStyleIds?.[0],
              stateAtStart.config.selectedStyleId,
            )
          : [];
        const planColorizeBatchGroupId = isPlanColorize
          ? stateAtStart.config.batchGroupId || createBatchGroupId('plan-colorize')
          : undefined;
        const floorplanBatchCount = isFloorplanMultiPlan ? resolveFloorplanBatchCount(stateAtStart.config.batchCount) : 1;
        const floorplanBatchGroupId = isFloorplanMultiPlan
          ? stateAtStart.config.batchGroupId || createBatchGroupId('floorplan-multi')
          : undefined;
        const floorplanVariantPlans = isFloorplanMultiPlan
          ? resolveFloorplanVariantPlans({ ...stateAtStart.config, batchCount: floorplanBatchCount }, floorplanBatchCount)
          : [];
        const designVariantRetryIndex = currentStep === GenerationStep.DesignVariants
          ? readDesignVariantRetryIndex(stateAtStart.config)
          : undefined;
        const isDesignVariantSingleRetry = typeof designVariantRetryIndex === 'number';
        const designVariantBatchGroupId = currentStep === GenerationStep.DesignVariants
          ? stateAtStart.config.batchGroupId || (isDesignVariantSingleRetry ? createBatchGroupId('design-variants') : undefined)
          : undefined;
        const designVariantMatrixBatchCount = currentStep === GenerationStep.DesignVariants
          ? readDesignVariantMatrixBatchCount(stateAtStart.config)
          : 4;
        const resolvedDesignVariantMatrix = currentStep === GenerationStep.DesignVariants
          ? resolveDesignVariantMatrix(stateAtStart.config, designVariantMatrixBatchCount)
          : [];
        const designVariantMatrix = currentStep === GenerationStep.DesignVariants && isDesignVariantSingleRetry
          ? resolvedDesignVariantMatrix.filter(item => item.variantIndex === designVariantRetryIndex)
          : resolvedDesignVariantMatrix.slice(0, designVariantMatrixBatchCount);
        if (currentStep === GenerationStep.DesignVariants) {
          const selectedPresets = assignDesignVariantStylePresets(
            isDesignVariantSingleRetry ? 1 : readDesignVariantCount(stateAtStart.config.batchCount),
            resolveVariantStyles(stateAtStart.config),
          );
          console.debug('[Variant style assignment]', {
            variantCount: selectedPresets.length,
            selectedStyles: selectedPresets.map(style => ({
              id: style.id,
              name: style.name,
              cluster: style.cluster,
            })),
          });
        }
        const objectInsertDebugMode = isObjectInsert ? readObjectInsertDebugMode(stateAtStart.config) : 'full';
        const objectInsertItems = isObjectInsert ? readObjectInsertItems(stateAtStart.config) : [];
        const objectInsertHasPlanarGraphic = isObjectInsertPreviewFusion
          && objectInsertItems.some(item => item.insertElementKind === 'planar-graphic' || item.elementType === 'planar-graphic');
        const objectInsertPreviewFusionReferenceAssetIds = objectInsertHasPlanarGraphic
          ? Array.from(new Set(objectInsertItems.flatMap(item => item.referenceAssetIds))).filter((assetId): assetId is string => Boolean(assetId))
          : [];
        const objectInsertHasPlanarEdgeBandMask = isObjectInsertPreviewFusion
          && objectInsertItems.some(item => item.insertElementKind === 'planar-graphic' && item.aiEditableRegion === 'edge-band-only')
          && Boolean(readObjectInsertMaskAssetId(stateAtStart.config));
        const objectInsertNeedsObject = isObjectInsertPreviewFusion ? objectInsertHasPlanarGraphic : objectInsertIncludesObject(objectInsertDebugMode);
        const objectInsertNeedsPreview = isObjectInsertPreviewFusion ? true : objectInsertIncludesPreview(objectInsertDebugMode);
        const objectInsertNeedsMask = isObjectInsertPreviewFusion ? objectInsertHasPlanarEdgeBandMask : objectInsertIncludesMask(objectInsertDebugMode);
        const objectInsertPositionConstraintStrength = isObjectInsert ? readObjectInsertPositionConstraintStrength(stateAtStart.config) : 'high';
        const objectInsertPlacementMode = isObjectInsert ? readObjectInsertPlacementMode(stateAtStart.config) : 'natural';
        const objectInsertPlacementIntent = isObjectInsert ? readObjectInsertPlacementIntent(stateAtStart.config) : '';
        const objectInsertHarmonyPriority = isObjectInsert ? readObjectInsertHarmonyPriority(stateAtStart.config) : 'layout';
        const objectInsertFusionPreference = isObjectInsert ? readObjectInsertFusionPreference(stateAtStart.config) : 'balanced';
        const objectInsertCandidateCount = isObjectInsert ? readObjectInsertCandidateCount(stateAtStart.config) : 1;
        const objectInsertCandidateStrategies = isObjectInsert ? resolveObjectInsertCandidateStrategies(stateAtStart.config, objectInsertCandidateCount) : [];
        const objectInsertCandidatePromptHints = isObjectInsert ? buildObjectInsertCandidatePromptHints(objectInsertCandidateStrategies) : [];
        const objectInsertAllowAutoAdjustPosition = isObjectInsert ? readObjectInsertAutoAdjust(stateAtStart.config, 'allowAutoAdjustPosition') : true;
        const objectInsertAllowAutoAdjustRotation = isObjectInsert ? readObjectInsertAutoAdjust(stateAtStart.config, 'allowAutoAdjustRotation') : true;
        const objectInsertAllowAutoAdjustScale = isObjectInsert ? readObjectInsertAutoAdjust(stateAtStart.config, 'allowAutoAdjustScale') : true;
        const objectInsertObjectType = isObjectInsert ? readObjectInsertType(stateAtStart.config) : 'custom';
        const objectInsertSurface = isObjectInsert ? readObjectInsertSurface(stateAtStart.config) : 'auto';
        const objectInsertFidelity = isObjectInsert ? readObjectFidelity(stateAtStart.config) : 'balanced';
        const objectInsertEnforceContactShadow = isObjectInsert ? readObjectInsertBooleanConstraint(stateAtStart.config, 'enforceContactShadow') : true;
        const objectInsertEnforceOcclusion = isObjectInsert ? readObjectInsertBooleanConstraint(stateAtStart.config, 'enforceOcclusion') : true;
        const objectInsertEnforcePerspectiveScale = isObjectInsert ? readObjectInsertBooleanConstraint(stateAtStart.config, 'enforcePerspectiveScale') : true;
        const panoramaReferenceAssetIds = isPanoramaQuickRender
          ? readConfigStringArray(stateAtStart.config.panoramaReferenceAssetIds).slice(0, 6)
          : [];
        const objectReferenceAssetId = isObjectInsert
          ? readObjectReferenceAssetId(stateAtStart)
          : undefined;
        const placementPreviewAssetId = isObjectInsert ? readObjectInsertPreviewAssetId(stateAtStart.config) : undefined;
        const placementMaskAssetId = isObjectInsert ? readObjectInsertMaskAssetId(stateAtStart.config) : undefined;
        const objectPlacement = isObjectInsert ? readObjectInsertPlacement(stateAtStart.config) : undefined;
        const objectInsertInputOrder = isObjectInsert && (!isObjectInsertPreviewFusion || objectInsertNeedsObject)
          ? buildObjectInsertInputOrder(objectInsertItems, objectInsertNeedsObject, objectInsertNeedsPreview, objectInsertNeedsMask)
          : undefined;
        const objectInsertConfig = isObjectInsert && (objectPlacement || objectInsertItems.length > 0)
          ? {
              mode: isObjectInsertPreviewFusion ? 'object_insert_preview_fusion' : 'legacy_object_insert',
              sourceImageAssetId: stateAtStart.inputImage.assetId,
              objectItems: objectInsertItems.length > 0 ? objectInsertItems : undefined,
              globalExtraPrompt: stateAtStart.config.objectInsertExtraPrompt || stateAtStart.config.customPrompt || '',
              objectReferenceAssetId: objectInsertNeedsObject ? objectReferenceAssetId : undefined,
              objectReferenceAssetIds: objectInsertNeedsObject ? objectInsertPreviewFusionReferenceAssetIds : undefined,
              guideAssetId: objectInsertNeedsPreview ? placementPreviewAssetId : undefined,
              previewAssetId: objectInsertNeedsPreview ? placementPreviewAssetId : undefined,
              maskAssetId: objectInsertNeedsMask ? placementMaskAssetId : undefined,
              placement: objectPlacement || objectInsertItems[0]?.placement || { x: 0, y: 0, width: 0, height: 0, rotation: 0 },
              extraPrompt: stateAtStart.config.objectInsertExtraPrompt || stateAtStart.config.customPrompt || '',
              debugMode: objectInsertDebugMode,
              positionConstraintStrength: objectInsertPositionConstraintStrength,
              placementMode: objectInsertPlacementMode,
              placementIntent: objectInsertPlacementIntent,
              harmonyPriority: objectInsertHarmonyPriority,
              fusionPreference: objectInsertFusionPreference,
              objectType: objectInsertObjectType,
              objectInsertSurface,
              objectFidelity: objectInsertFidelity,
              enforceContactShadow: objectInsertEnforceContactShadow,
              enforceOcclusion: objectInsertEnforceOcclusion,
              enforcePerspectiveScale: objectInsertEnforcePerspectiveScale,
              allowAutoAdjustPosition: objectInsertAllowAutoAdjustPosition,
              allowAutoAdjustRotation: objectInsertAllowAutoAdjustRotation,
              allowAutoAdjustScale: objectInsertAllowAutoAdjustScale,
              objectInsertCandidateStrategy: objectInsertCandidateStrategies[0] || 'natural-fit',
              objectInsertCandidateStrategies,
              objectInsertCandidatePromptHints,
              workflowMode: stateAtStart.config.objectInsertWorkflowMode || 'placement',
              sceneEnrichment: stateAtStart.config.objectInsertSceneEnrichment,
            }
          : undefined;
        const furnitureReferenceAssetIds = stateAtStart.furnitureReferences
          .map(reference => reference.assetId)
          .filter((assetId): assetId is string => Boolean(assetId));
        let inputAssetIds = Array.from(new Set([
          stateAtStart.inputImage.assetId,
          ...(stateAtStart.materialImage?.assetId ? [stateAtStart.materialImage.assetId] : []),
          ...stateAtStart.materialTextures
            .map(texture => texture.assetId)
            .filter((assetId): assetId is string => Boolean(assetId)),
          ...furnitureReferenceAssetIds,
        ]));
        let maskAssetId: string | undefined;
        let protectionMaskAssetId: string | undefined;
        const hasPaintedMask = Boolean(stateAtStart.maskImage?.dataUrl);
        const isMaskedEditStep = currentStep === GenerationStep.LocalInpainting
          || (currentStep === GenerationStep.MaterialReplace && materialMaskWorkflowModeAtStart !== 'none');
        const maskMode = isObjectInsert
          ? objectInsertNeedsMask ? 'asset-mask' : undefined
          : isMaskedEditStep
          ? stateAtStart.useFullImageMask
            ? 'full-image'
            : hasPaintedMask
              ? 'asset-mask'
              : undefined
          : undefined;
        const materialReplacementTarget = materialSelectionModeAtStart === 'semantic-auto' && materialReplacementUsesObjectTarget
          ? materialReplacementTargetAtStart
          : null;
        const materialReplacementEditingScope: MaterialReplacementEditingScope | undefined = currentStep === GenerationStep.MaterialReplace
          ? maskMode ? 'masked' : 'semantic-auto'
          : undefined;
        const materialReplacementStrategy = materialReplacementEditingScope
          ? resolveReplacementStrategy(materialReplacementEditingScope)
          : undefined;
        const configForSubmit = currentStep === GenerationStep.MaterialReplace
          ? buildMaterialReplaceRequestConfig(configForRequest, {
              selectionMode: materialSelectionModeAtStart,
              editingScope: materialReplacementEditingScope,
              replacementStrategy: materialReplacementStrategy,
              replacementTarget: materialReplacementTarget,
              materialReplacementMode: materialReplaceTargetModeAtStart,
              replacementScope: materialReplacementScopeAtStart,
              confirmedSelectionMask: materialSelectionModeAtStart === 'smart-select' ? materialSelectionMaskConfirmedAtStart : undefined,
              includeObjectTarget: materialReplacementUsesObjectTarget,
            })
          : configForRequest;
        if (isObjectInsert) {
          maskAssetId = objectInsertNeedsMask ? placementMaskAssetId : undefined;
        }
        if (isMaskedEditStep && maskMode === 'asset-mask' && stateAtStart.maskImage?.dataUrl) {
          const maskFile = dataUrlToFile(stateAtStart.maskImage.dataUrl, `archai-mask-${Date.now()}`);
          const maskAsset = await uploadImageAsset(maskFile, maskFile.name);
          maskAssetId = maskAsset.id;
          inputAssetIds = Array.from(new Set([...inputAssetIds, maskAsset.id]));
        }
        if (isMaskedEditStep && stateAtStart.protectionMaskImage?.dataUrl) {
          const protectionMaskFile = dataUrlToFile(stateAtStart.protectionMaskImage.dataUrl, `archai-protection-mask-${Date.now()}`);
          const protectionMaskAsset = await uploadImageAsset(protectionMaskFile, protectionMaskFile.name);
          protectionMaskAssetId = protectionMaskAsset.id;
          inputAssetIds = Array.from(new Set([...inputAssetIds, protectionMaskAsset.id]));
        }
        const panoramaAnchorAssetId = isPanoramaQuickRender && stateAtStart.config.modelConsistencyLock !== false
          ? stateAtStart.config.modelStyleAnchorAssetId?.trim()
          : undefined;
        const effectivePanoramaReferenceAssetIds = isPanoramaQuickRender
          ? Array.from(new Set([
              ...(panoramaAnchorAssetId && panoramaAnchorAssetId !== stateAtStart.inputImage?.assetId ? [panoramaAnchorAssetId] : []),
              ...panoramaReferenceAssetIds.filter(assetId => assetId !== stateAtStart.inputImage?.assetId),
            ])).slice(0, 6)
          : panoramaReferenceAssetIds;
        if (isPanoramaQuickRender) {
          inputAssetIds = [
            stateAtStart.inputImage.assetId,
            ...effectivePanoramaReferenceAssetIds,
          ];
        }
        if (isObjectInsert) {
          inputAssetIds = isObjectInsertPreviewFusion
            ? [
                stateAtStart.inputImage.assetId,
                ...(objectInsertNeedsObject ? objectInsertPreviewFusionReferenceAssetIds : []),
                placementPreviewAssetId,
                objectInsertNeedsMask ? placementMaskAssetId : undefined,
              ].filter((assetId): assetId is string => Boolean(assetId))
            : [
                stateAtStart.inputImage.assetId,
                ...(buildObjectInsertInputAssetIds(
                  objectInsertItems,
                  objectInsertNeedsObject,
                  objectInsertNeedsPreview,
                  objectInsertNeedsMask,
                ).length > 0
                  ? buildObjectInsertInputAssetIds(
                      objectInsertItems,
                      objectInsertNeedsObject,
                      objectInsertNeedsPreview,
                      objectInsertNeedsMask,
                    )
                  : [
                      objectInsertNeedsObject ? objectReferenceAssetId : undefined,
                      objectInsertNeedsPreview ? placementPreviewAssetId : undefined,
                      objectInsertNeedsMask ? placementMaskAssetId : undefined,
                    ].filter((assetId): assetId is string => Boolean(assetId))),
              ];
        }
        if (currentStep === GenerationStep.ModelSnapshotRender) {
          const anchorAssetId = stateAtStart.config.modelConsistencyLock !== false
            ? stateAtStart.config.modelStyleAnchorAssetId?.trim()
            : undefined;
          inputAssetIds = [
            stateAtStart.inputImage.assetId,
            ...(anchorAssetId && anchorAssetId !== stateAtStart.inputImage.assetId ? [anchorAssetId] : []),
          ];
        }
        if (isFreeReferenceImage) {
          inputAssetIds = [
            stateAtStart.inputImage.assetId,
            ...(freeReferenceAssetIds.length > 0
              ? freeReferenceAssetIds
              : [stateAtStart.materialImage?.assetId || stateAtStart.config.referenceImageAssetId]),
          ].filter((assetId): assetId is string => Boolean(assetId));
        }
        if (isImagePolish) {
          inputAssetIds = [stateAtStart.inputImage.assetId];
        }
        if (isFloorplanMultiPlan) {
          await runFloorplanMultiPlanJobs({
            activeProjectId,
            activeProjectName,
            inputAssetIds: [stateAtStart.inputImage.assetId],
            stateAtStart,
            currentStep,
            generationMode,
            generationStep,
            userSupplementPrompt,
            configForRequest,
            targetSizeConfig,
            floorplanBatchGroupId,
            floorplanVariantPlans,
            retryVariantIndex: stateAtStart.config.floorplanRetryVariantIndex,
            setStepStates,
            setHistoryItems,
            refreshCreditBalance,
          });
          return;
        }
        if (import.meta.env.DEV) {
          if (isImagePolish) {
            console.debug('[Quality enhancement submit]', {
              addPeople: imagePolishOptions.addPeople,
              peopleLevel: imagePolishOptions.peopleLevel,
              addPlants: imagePolishOptions.addPlants,
              plantLevel: imagePolishOptions.plantLevel,
              preserveStrictness: imagePolishOptions.preserveStrictness,
            });
            console.debug({
              event: 'image_polish_submit',
              sourceImageAssetId: stateAtStart.inputImage.assetId,
              enhanceMaterials: imagePolishEnhanceMaterials,
              imagePolishMode,
              imagePolishControls,
              imagePolishOptions,
              promptMode: imagePolishPromptMode,
              mode: generationMode,
              step: generationStep,
              generationStep,
              hasSourceImage: Boolean(stateAtStart.inputImage.assetId),
              promptRequired: false,
            });
          }
          console.debug('[GenerationRunner] POST /api/generation-jobs', {
            mode: generationMode,
            step: generationStep,
            currentStep,
            projectId: activeProjectId,
            inputAssetIds,
            panoramaAssetId: isPanoramaQuickRender ? stateAtStart.inputImage.assetId : undefined,
            panoramaReferenceAssetIds: isPanoramaQuickRender ? panoramaReferenceAssetIds : undefined,
            taskType: isPanoramaQuickRender ? 'panorama-generation' : undefined,
            objectInsert: isObjectInsert ? {
              debugMode: objectInsertDebugMode,
              objectReferenceAssetId,
              objectReferenceAssetIds: objectInsertNeedsObject ? objectInsertPreviewFusionReferenceAssetIds : undefined,
              placementPreviewAssetId,
              placementMaskAssetId,
              placement: objectPlacement,
              objectItems: objectInsertItems,
              elementType: objectInsertHasPlanarGraphic ? 'planar-graphic' : undefined,
              hasReferenceImage: objectInsertNeedsObject ? objectInsertPreviewFusionReferenceAssetIds.length > 0 || Boolean(objectReferenceAssetId) : undefined,
              positionConstraintStrength: objectInsertPositionConstraintStrength,
              placementMode: objectInsertPlacementMode,
              placementIntent: objectInsertPlacementIntent,
              harmonyPriority: objectInsertHarmonyPriority,
              fusionPreference: objectInsertFusionPreference,
              objectType: objectInsertObjectType,
              objectInsertSurface,
              objectFidelity: objectInsertFidelity,
              enforceContactShadow: objectInsertEnforceContactShadow,
              enforceOcclusion: objectInsertEnforceOcclusion,
              enforcePerspectiveScale: objectInsertEnforcePerspectiveScale,
              allowAutoAdjustPosition: objectInsertAllowAutoAdjustPosition,
              allowAutoAdjustRotation: objectInsertAllowAutoAdjustRotation,
              allowAutoAdjustScale: objectInsertAllowAutoAdjustScale,
            } : undefined,
            freeReferenceImage: isFreeReferenceImage ? {
              sourceImageAssetId: stateAtStart.inputImage.assetId,
              referenceImageAssetIds: freeReferenceAssetIds,
              freeReferenceReferences,
              prompt: userSupplementPrompt,
              resolution: stateAtStart.config.freeReferenceResolution || 1024,
              aspectRatio: stateAtStart.config.freeReferenceAspectRatio || 'source',
              candidateCount: stateAtStart.config.freeReferenceCandidateCount || 1,
              willCallCreateGenerationJob: true,
            } : undefined,
            imagePolish: isImagePolish ? {
              sourceImageAssetId: stateAtStart.inputImage.assetId,
              enhanceMaterials: imagePolishEnhanceMaterials,
              imagePolishMode,
              imagePolishControls,
              imagePolishOptions,
              promptMode: imagePolishPromptMode,
              inputAssetCount: inputAssetIds.length,
              promptRequired: false,
              willCallCreateGenerationJob: true,
            } : undefined,
            willCreateGenerationJob: true,
          });
        }
        if (import.meta.env.DEV) {
          console.debug({
            event: 'generate_submit',
            feature: generationStep,
            aspectRatio: targetSizeConfig.targetAspectRatio || configForRequest.targetAspectRatio,
            imageSize: stateAtStart.config.apiyiImageSize,
            inputAssetCount: inputAssetIds.length,
            materialReplacement: currentStep === GenerationStep.MaterialReplace ? {
              materialReplacementMode: materialReplaceTargetModeAtStart,
              materialCategory: materialReplaceTargetModeAtStart === 'material-category' ? stateAtStart.config.materialCategory : undefined,
              replacementScope: materialReplacementScopeAtStart,
              replacementTarget: materialReplacementTarget,
              targetObjectCategory: materialReplacementUsesObjectTarget ? stateAtStart.config.targetObjectCategory || stateAtStart.config.targetObjectType : undefined,
              confirmedSelectionMask: materialSelectionModeAtStart === 'smart-select' ? materialSelectionMaskConfirmedAtStart : undefined,
              editingScope: materialReplacementEditingScope,
              replacementStrategy: materialReplacementStrategy,
              maskWorkflowMode: materialMaskWorkflowModeAtStart,
              hasConfirmedMask: Boolean(maskMode),
              materialReference: Boolean(stateAtStart.materialTextures.length || stateAtStart.materialImage),
            preserveUnmaskedArea: true,
          } : undefined,
        });
      }
        const job = await createGenerationJob({
          projectId: activeProjectId,
          mode: generationMode,
          step: generationStep,
          generationStep,
          featureName: isImagePolish ? '质感提升' : undefined,
          prompt: promptForRequest,
            config: {
              ...configForSubmit,
              ...targetSizeConfig,
              ...freeReferenceTargetSizeConfig,
              mode: generationMode,
              step: generationStep,
              generationStep,
              featureKey: isImagePolish ? 'image_polish' : undefined,
              featureName: isImagePolish ? '质感提升' : undefined,
              enhanceMaterials: isImagePolish ? imagePolishEnhanceMaterials : undefined,
              imagePolishMode: isImagePolish ? imagePolishMode : undefined,
              imagePolishControls: isImagePolish ? imagePolishControls : undefined,
              addPeople: isImagePolish ? imagePolishOptions.addPeople : undefined,
              peopleLevel: isImagePolish ? imagePolishOptions.peopleLevel : undefined,
              addPlants: isImagePolish ? imagePolishOptions.addPlants : undefined,
              plantLevel: isImagePolish ? imagePolishOptions.plantLevel : undefined,
              preserveStrictness: isImagePolish ? imagePolishOptions.preserveStrictness : undefined,
              promptMode: isImagePolish ? imagePolishPromptMode : undefined,
            qualityMode: currentStep === GenerationStep.DesignVariants ? 'high' : stateAtStart.config.qualityMode || 'balanced',
            qualityPreset: currentStep === GenerationStep.DesignVariants ? designVariantQualityPreset : undefined,
            apiyiImageSize: currentStep === GenerationStep.DesignVariants ? '4K' : isPanoramaQuickRender ? stateAtStart.config.panoramaQuality === 'standard' ? '2K' : '4K' : stateAtStart.config.apiyiImageSize,
            batchCount: isDesignVariantSingleRetry
              ? 1
              : currentStep === GenerationStep.DesignVariants
              ? readDesignVariantCount(stateAtStart.config.batchCount)
              : isPlanColorize
                ? Math.min(Math.max(planColorizeStyles.length || 1, 1), 6) as GenerationConfig['batchCount']
                : isFloorplanMultiPlan
                  ? floorplanBatchCount
                  : isObjectInsert
                    ? objectInsertCandidateCount
                    : isFreeReferenceImage
                      ? readFreeReferenceCandidateCount(stateAtStart.config)
                    : currentStep === GenerationStep.MaterialReplace
                      ? readMaterialCandidateCount(stateAtStart.config)
                    : 1,
            variantStrategy: currentStep === GenerationStep.DesignVariants ? stateAtStart.config.variantStrategy || 'style-matrix' : undefined,
            stylePackId: currentStep === GenerationStep.DesignVariants ? stateAtStart.config.stylePackId || 'interior-common' : undefined,
            variantStyles: currentStep === GenerationStep.DesignVariants ? resolveVariantStyles(stateAtStart.config) : undefined,
            selectedStyleIds: currentStep === GenerationStep.DesignVariants ? resolveVariantStyles(stateAtStart.config) : undefined,
            variantNames: currentStep === GenerationStep.DesignVariants
              ? resolveVariantNames(stateAtStart.config)
              : isFloorplanMultiPlan
                ? floorplanVariantPlans.map(plan => plan.variantName)
                : undefined,
            variantChangeScope: currentStep === GenerationStep.DesignVariants ? stateAtStart.config.variantChangeScope || 'full-design' : undefined,
            variantLocks: currentStep === GenerationStep.DesignVariants ? resolveVariantLocks(stateAtStart.config) : undefined,
            variantStrategyNotes: currentStep === GenerationStep.DesignVariants ? resolveVariantStrategyNotes(stateAtStart.config) : undefined,
            variantDiversity: currentStep === GenerationStep.DesignVariants ? readDesignVariantDiversity(stateAtStart.config.variantDiversity) : undefined,
            variantMatrixVariables: currentStep === GenerationStep.DesignVariants ? stateAtStart.config.variantMatrixVariables : undefined,
            variantVariableLocks: currentStep === GenerationStep.DesignVariants ? stateAtStart.config.variantVariableLocks : undefined,
            variantMatrix: currentStep === GenerationStep.DesignVariants ? designVariantMatrix : undefined,
            retryVariantIndex: isDesignVariantSingleRetry ? designVariantRetryIndex : undefined,
            targetVariantIndex: isDesignVariantSingleRetry ? designVariantRetryIndex : undefined,
            customStyleLabel: currentStep === GenerationStep.DesignVariants ? stateAtStart.config.customStyleLabel : undefined,
            planColorizeBatchEnabled: isPlanColorize ? planColorizeStyles.length > 1 || stateAtStart.config.planColorizeBatchEnabled === true : undefined,
            planColorizeStyleIds: isPlanColorize ? planColorizeStyles.map(style => style.id) : undefined,
            planColorizeStyleNames: isPlanColorize ? planColorizeStyles.map(style => style.name) : undefined,
            planColorizeStylePromptHints: isPlanColorize ? planColorizeStyles.map(style => style.promptHint) : undefined,
            selectedStyleId: isPlanColorize ? planColorizeStyles[0]?.id : undefined,
            selectedStyleName: isPlanColorize ? planColorizeStyles[0]?.name : undefined,
            selectedStylePromptHint: isPlanColorize ? planColorizeStyles[0]?.promptHint : undefined,
            batchGroupId: isPlanColorize ? planColorizeBatchGroupId : isFloorplanMultiPlan ? floorplanBatchGroupId : designVariantBatchGroupId,
            floorplanOutputMode: currentStep === GenerationStep.FloorplanTo3D ? stateAtStart.config.floorplanOutputMode || 'single' : undefined,
            floorplanVariantType: isFloorplanMultiPlan ? stateAtStart.config.floorplanVariantType || 'material_style' : undefined,
            floorplanVariantFocus: isFloorplanMultiPlan ? stateAtStart.config.floorplanVariantFocus || 'material_style' : undefined,
            floorplanRenderMode: currentStep === GenerationStep.FloorplanTo3D ? stateAtStart.config.floorplanRenderMode || 'semi-3d' : undefined,
            lineworkPreservation: currentStep === GenerationStep.FloorplanTo3D ? stateAtStart.config.lineworkPreservation || 'high' : undefined,
            enableLegend: currentStep === GenerationStep.FloorplanTo3D ? stateAtStart.config.enableLegend === true : undefined,
            enableAreaText: currentStep === GenerationStep.FloorplanTo3D ? stateAtStart.config.enableAreaText === true : undefined,
            enableMaterialLegend: currentStep === GenerationStep.FloorplanTo3D ? stateAtStart.config.enableMaterialLegend === true : undefined,
            floorplanTemplateId: currentStep === GenerationStep.FloorplanTo3D ? stateAtStart.config.floorplanTemplateId || 'residential-warm-wood' : undefined,
            floorplanRoomLabels: currentStep === GenerationStep.FloorplanTo3D ? stateAtStart.config.floorplanRoomLabels || [] : undefined,
            floorplanStyleTemplateIds: isFloorplanMultiPlan ? floorplanVariantPlans.map(plan => plan.selectedStyleId).filter((id): id is string => Boolean(id)) : undefined,
            floorplanStyleTemplateNames: isFloorplanMultiPlan ? floorplanVariantPlans.map(plan => plan.selectedStyleName).filter((name): name is string => Boolean(name)) : undefined,
            floorplanLayoutVariantIds: isFloorplanMultiPlan ? floorplanVariantPlans.map(plan => plan.layoutVariantId).filter((id): id is string => Boolean(id)) : undefined,
            floorplanLayoutVariantNames: isFloorplanMultiPlan ? floorplanVariantPlans.map(plan => plan.layoutVariantName).filter((name): name is string => Boolean(name)) : undefined,
            userPrompt: userSupplementPrompt,
            objectInsertMode: isObjectInsert ? 'object_insert_preview_fusion' : undefined,
            editTarget: currentStep === GenerationStep.MaterialReplace
              ? materialReplacementEffectiveEditTarget || 'general'
              : currentStep === GenerationStep.ObjectInsert
                ? 'furniture'
              : currentStep === GenerationStep.LocalInpainting ? stateAtStart.config.editTarget || 'general' : stateAtStart.config.editTarget,
            strength: currentStep === GenerationStep.DesignVariants
              ? stateAtStart.config.strength || 'balanced'
              : currentStep === GenerationStep.MaterialReplace
                ? stateAtStart.config.strength || 'balanced'
              : stateAtStart.config.strength || stateAtStart.config.inpaintingStrength || 'medium',
            preserveStructure: Boolean(stateAtStart.config.preserveStructure ?? stateAtStart.config.keepOriginalMaterial),
            preserveCamera: currentStep === GenerationStep.DesignVariants ? stateAtStart.config.preserveCamera ?? true : undefined,
            feather: stateAtStart.config.feather ?? 0,
            selectionMode: currentStep === GenerationStep.MaterialReplace ? materialSelectionModeAtStart : undefined,
            maskMode,
            maskAssetId,
            protectionMaskAssetId,
            sourceModelAssetId: stateAtStart.config.sourceModelAssetId,
            sourceImageAssetId: stateAtStart.inputImage.assetId,
            snapshotAssetId: currentStep === GenerationStep.ModelSnapshotRender ? stateAtStart.inputImage.assetId : undefined,
            modelViewBookmarkId: currentStep === GenerationStep.ModelSnapshotRender ? stateAtStart.config.modelViewBookmarkId : undefined,
            modelViewBookmarkName: currentStep === GenerationStep.ModelSnapshotRender ? stateAtStart.config.modelViewBookmarkName : undefined,
            modelCameraPreset: currentStep === GenerationStep.ModelSnapshotRender ? stateAtStart.config.modelCameraPreset : undefined,
            modelViewBatchId: currentStep === GenerationStep.ModelSnapshotRender ? stateAtStart.config.modelViewBatchId : undefined,
            modelViewBatchIndex: currentStep === GenerationStep.ModelSnapshotRender ? stateAtStart.config.modelViewBatchIndex : undefined,
            modelViewBatchCount: currentStep === GenerationStep.ModelSnapshotRender ? stateAtStart.config.modelViewBatchCount : undefined,
            modelStyleAnchorAssetId: (currentStep === GenerationStep.ModelSnapshotRender || isPanoramaQuickRender) && stateAtStart.config.modelConsistencyLock !== false
              ? stateAtStart.config.modelStyleAnchorAssetId
              : undefined,
            modelStyleAnchorLabel: (currentStep === GenerationStep.ModelSnapshotRender || isPanoramaQuickRender) && stateAtStart.config.modelConsistencyLock !== false
              ? stateAtStart.config.modelStyleAnchorLabel
              : undefined,
            modelConsistencyLock: (currentStep === GenerationStep.ModelSnapshotRender || isPanoramaQuickRender) && Boolean(stateAtStart.config.modelStyleAnchorAssetId) && stateAtStart.config.modelConsistencyLock !== false
              ? true
              : undefined,
            panoramaAssetId: currentStep === GenerationStep.PanoramaQuickRender ? stateAtStart.inputImage.assetId : undefined,
            panoramaSourceAssetId: isPanoramaQuickRender ? stateAtStart.inputImage.assetId : undefined,
            panoramaReferenceAssetIds: isPanoramaQuickRender ? effectivePanoramaReferenceAssetIds : undefined,
            panoramaReferenceTypes: isPanoramaQuickRender ? stateAtStart.config.panoramaReferenceTypes : undefined,
            panoramaReferenceMode: isPanoramaQuickRender && effectivePanoramaReferenceAssetIds.length > 0 ? 'reference_guided' : undefined,
            panoramaReferenceStrength: isPanoramaQuickRender ? stateAtStart.config.panoramaReferenceStrength || 'medium' : undefined,
            taskType: isPanoramaQuickRender ? 'panorama-generation' : undefined,
            panoramaTaskType: isPanoramaQuickRender ? 'panorama-generation' : undefined,
            objectReferenceAssetId: isObjectInsert && objectInsertNeedsObject ? objectReferenceAssetId : undefined,
            placementGuideAssetId: isObjectInsert && objectInsertNeedsPreview ? placementPreviewAssetId : undefined,
            placementPreviewAssetId: isObjectInsert && objectInsertNeedsPreview ? placementPreviewAssetId : undefined,
            placementMaskAssetId: isObjectInsert && objectInsertNeedsMask ? placementMaskAssetId : undefined,
            objectPlacement: isObjectInsert ? objectPlacement : undefined,
            objectInsert: objectInsertConfig,
            objectInsertInputOrder,
            objectInsertDebugMode: isObjectInsert ? objectInsertDebugMode : undefined,
            positionConstraintStrength: isObjectInsert ? objectInsertPositionConstraintStrength : undefined,
            placementMode: isObjectInsert ? objectInsertPlacementMode : undefined,
            placementIntent: isObjectInsert ? objectInsertPlacementIntent : undefined,
            harmonyPriority: isObjectInsert ? objectInsertHarmonyPriority : undefined,
            objectInsertFusionPreference: isObjectInsert ? objectInsertFusionPreference : undefined,
            objectType: isObjectInsert ? objectInsertObjectType : undefined,
            objectInsertSurface: isObjectInsert ? objectInsertSurface : undefined,
            objectFidelity: isObjectInsert ? objectInsertFidelity : undefined,
            enforceContactShadow: isObjectInsert ? objectInsertEnforceContactShadow : undefined,
            enforceOcclusion: isObjectInsert ? objectInsertEnforceOcclusion : undefined,
            enforcePerspectiveScale: isObjectInsert ? objectInsertEnforcePerspectiveScale : undefined,
            allowAutoAdjustPosition: isObjectInsert ? objectInsertAllowAutoAdjustPosition : undefined,
            allowAutoAdjustRotation: isObjectInsert ? objectInsertAllowAutoAdjustRotation : undefined,
            allowAutoAdjustScale: isObjectInsert ? objectInsertAllowAutoAdjustScale : undefined,
            objectInsertCandidateStrategy: isObjectInsert ? objectInsertCandidateStrategies[0] || 'natural-fit' : undefined,
            objectInsertCandidateStrategies: isObjectInsert ? objectInsertCandidateStrategies : undefined,
            objectInsertCandidatePromptHints: isObjectInsert ? objectInsertCandidatePromptHints : undefined,
            objectInsertWorkflowMode: isObjectInsert ? stateAtStart.config.objectInsertWorkflowMode || 'placement' : undefined,
            objectInsertSceneEnrichment: isObjectInsert ? stateAtStart.config.objectInsertSceneEnrichment : undefined,
            objectInsertExtraPrompt: isObjectInsert ? stateAtStart.config.objectInsertExtraPrompt || stateAtStart.config.customPrompt : undefined,
            referenceImageAssetId: isFreeReferenceImage ? freeReferenceAssetIds[0] || stateAtStart.materialImage?.assetId || stateAtStart.config.referenceImageAssetId : undefined,
            referenceImageAssetIds: isFreeReferenceImage ? freeReferenceAssetIds : undefined,
            freeReferenceReferences: isFreeReferenceImage ? freeReferenceReferences : undefined,
            freeReferenceResolution: isFreeReferenceImage ? stateAtStart.config.freeReferenceResolution || 1024 : undefined,
            freeReferenceAspectRatio: isFreeReferenceImage ? stateAtStart.config.freeReferenceAspectRatio || 'source' : undefined,
            freeReferenceStructureControl: isFreeReferenceImage ? stateAtStart.config.freeReferenceStructureControl || 'balanced' : undefined,
            freeReferenceCandidateCount: isFreeReferenceImage ? readFreeReferenceCandidateCount(stateAtStart.config) : undefined,
            freeReferenceWorkflowMode: isFreeReferenceImage ? stateAtStart.config.freeReferenceWorkflowMode || 'custom' : undefined,
            freeReferenceStylePresetId: isFreeReferenceImage ? stateAtStart.config.freeReferenceStylePresetId : undefined,
            freeReferenceStylePromptHint: isFreeReferenceImage ? stateAtStart.config.freeReferenceStylePromptHint : undefined,
            renovationSourceType: isFreeReferenceImage && stateAtStart.config.freeReferenceWorkflowMode === 'renovation' ? stateAtStart.config.renovationSourceType : undefined,
            renovationSpaceType: isFreeReferenceImage && stateAtStart.config.freeReferenceWorkflowMode === 'renovation' ? stateAtStart.config.renovationSpaceType : undefined,
            renovationStyleId: isFreeReferenceImage && stateAtStart.config.freeReferenceWorkflowMode === 'renovation' ? stateAtStart.config.renovationStyleId : undefined,
            aspectRatio: isFreeReferenceImage ? freeReferenceTargetSizeConfig.targetAspectRatio : isImagePolish ? imagePolishAspectRatio : isPanoramaQuickRender ? '2:1' : currentStep === GenerationStep.ModelSnapshotRender ? targetSizeConfig.targetAspectRatio : '16:9',
            apiyiAspectRatio: isFreeReferenceImage ? freeReferenceTargetSizeConfig.targetAspectRatio : isImagePolish ? undefined : isPanoramaQuickRender ? '2:1' : currentStep === GenerationStep.ModelSnapshotRender ? undefined : '16:9',
            inputSource: currentStep === GenerationStep.ModelSnapshotRender ? stateAtStart.config.inputSource : currentStep === GenerationStep.PanoramaQuickRender ? stateAtStart.config.inputSource || 'panorama-capture' : undefined,
            modelSnapshotMetadata: stateAtStart.config.modelSnapshotMetadata,
            panoramaCapture: currentStep === GenerationStep.PanoramaQuickRender ? stateAtStart.config.panoramaCapture : undefined,
            buildingType: stateAtStart.config.buildingType,
            spaceType: stateAtStart.config.spaceType,
            renderStyle: stateAtStart.config.renderStyle,
            atmosphere: stateAtStart.config.atmosphere,
            smartMaterial: stateAtStart.config.smartMaterial,
            changeStrength: isImagePolish ? imagePolishEnhanceMaterials ? 'medium' : 'weak' : stateAtStart.config.changeStrength,
            styleStrength: isImagePolish ? imagePolishEnhanceMaterials ? 'medium' : 'low' : undefined,
            negativePrompt: isImagePolish ? '' : stateAtStart.config.negativePrompt,
            preserveColor: isImagePolish ? imagePolishControls.colorPreservation !== 'off' : stateAtStart.config.preserveColor,
            preserveMaterialAppearance: isImagePolish ? imagePolishMode === 'conservative' : stateAtStart.config.preserveMaterialAppearance,
            keepOriginalAspectRatio: isImagePolish ? imagePolishAspectRatio === 'source' : stateAtStart.config.keepOriginalAspectRatio,
            targetCount: isImagePolish ? 1 : stateAtStart.config.targetCount,
            panoramaChangeStrength: stateAtStart.config.panoramaChangeStrength,
            panoramaQuality: stateAtStart.config.panoramaQuality,
            customPrompt: isImagePolish ? '' : stateAtStart.config.customPrompt,
            targetObjectType: currentStep === GenerationStep.MaterialReplace && materialSelectionModeAtStart === 'semantic-auto' && materialReplacementUsesObjectTarget
              ? stateAtStart.config.targetObjectCategory || stateAtStart.config.targetObjectType
              : undefined,
            targetObjectCategory: currentStep === GenerationStep.MaterialReplace && materialSelectionModeAtStart === 'semantic-auto' && materialReplacementUsesObjectTarget
              ? stateAtStart.config.targetObjectCategory || stateAtStart.config.targetObjectType
              : undefined,
            replacementTarget: currentStep === GenerationStep.MaterialReplace && materialReplacementUsesObjectTarget ? materialReplacementTarget || undefined : undefined,
            materialReplacementMode: currentStep === GenerationStep.MaterialReplace ? materialReplaceTargetModeAtStart : undefined,
            materialReplaceMode: currentStep === GenerationStep.MaterialReplace ? materialReplaceTargetModeAtStart : undefined,
            materialCategory: currentStep === GenerationStep.MaterialReplace && materialReplaceTargetModeAtStart === 'material-category' ? stateAtStart.config.materialCategory : undefined,
            replacementScope: currentStep === GenerationStep.MaterialReplace ? materialReplacementScopeAtStart : undefined,
            confirmedSelectionMask: currentStep === GenerationStep.MaterialReplace && materialSelectionModeAtStart === 'smart-select'
              ? materialSelectionMaskConfirmedAtStart
              : undefined,
            editingScope: currentStep === GenerationStep.MaterialReplace ? materialReplacementEditingScope : undefined,
            replacementStrategy: currentStep === GenerationStep.MaterialReplace ? materialReplacementStrategy : undefined,
            maskWorkflowActive: currentStep === GenerationStep.MaterialReplace ? materialReplaceMaskWorkflowActive : undefined,
            preserveUnmaskedArea: currentStep === GenerationStep.MaterialReplace ? true : undefined,
            targetMaterial: currentStep === GenerationStep.MaterialReplace ? stateAtStart.config.targetMaterial : undefined,
            materialPatternScale: currentStep === GenerationStep.MaterialReplace ? stateAtStart.config.materialPatternScale || 'medium' : undefined,
            materialDirection: currentStep === GenerationStep.MaterialReplace ? stateAtStart.config.materialDirection || 'auto' : undefined,
            materialFinish: currentStep === GenerationStep.MaterialReplace ? stateAtStart.config.materialFinish || 'matte' : undefined,
            materialReplaceScope: currentStep === GenerationStep.MaterialReplace ? stateAtStart.config.materialReplaceScope || 'material-only' : undefined,
            semanticObjectSelections: currentStep === GenerationStep.MaterialReplace ? stateAtStart.config.semanticObjectSelections || [] : undefined,
            semanticAssistFromSelection: currentStep === GenerationStep.MaterialReplace && materialSelectionModeAtStart === 'smart-select'
              ? stateAtStart.config.semanticAssistFromSelection !== false
              : undefined,
            enablePhysicalMaterialLayout: currentStep === GenerationStep.MaterialReplace
              ? materialReplacementEffectiveEditTarget === 'material' && stateAtStart.config.enablePhysicalMaterialLayout === true
              : undefined,
            materialRealSizeMm: currentStep === GenerationStep.MaterialReplace
              && materialReplacementEffectiveEditTarget === 'material'
              && stateAtStart.config.enablePhysicalMaterialLayout === true
              ? stateAtStart.config.materialRealSizeMm
              : undefined,
            materialJointWidthMm: currentStep === GenerationStep.MaterialReplace
              && materialReplacementEffectiveEditTarget === 'material'
              && stateAtStart.config.enablePhysicalMaterialLayout === true
              ? stateAtStart.config.materialJointWidthMm
              : undefined,
            materialTextureAlignment: currentStep === GenerationStep.MaterialReplace ? stateAtStart.config.materialTextureAlignment || 'auto' : undefined,
            materialTextureOrigin: currentStep === GenerationStep.MaterialReplace ? stateAtStart.config.materialTextureOrigin || { x: 0.5, y: 0.5 } : undefined,
            materialCandidateCount: currentStep === GenerationStep.MaterialReplace ? readMaterialCandidateCount(stateAtStart.config) : undefined,
            maskExpansion: isMaskedEditStep ? stateAtStart.config.maskExpansion || 0 : undefined,
            customMaterialPrompt: currentStep === GenerationStep.MaterialReplace ? stateAtStart.config.customMaterialPrompt : undefined,
            preserveLighting: currentStep === GenerationStep.MaterialReplace ? stateAtStart.config.preserveLighting ?? true : undefined,
            preserveGeometry: stateAtStart.config.preserveGeometry ?? true,
            materialTextureAssetIds: isImagePolish ? [] : stateAtStart.materialTextures
              .map(texture => texture.assetId)
              .filter((assetId): assetId is string => Boolean(assetId)),
            materialReferenceAssetIds: isImagePolish ? [] : stateAtStart.materialTextures
              .map(texture => texture.assetId)
              .filter((assetId): assetId is string => Boolean(assetId)),
            materialTextureSources: isImagePolish ? [] : stateAtStart.materialTextures.map(texture => ({
              id: texture.id,
              name: texture.name,
              url: texture.url,
              source: texture.source,
              targetObjectType: currentStep === GenerationStep.MaterialReplace && materialReplacementUsesObjectTarget ? stateAtStart.config.targetObjectCategory || stateAtStart.config.targetObjectType : undefined,
              targetObjectCategory: currentStep === GenerationStep.MaterialReplace && materialReplacementUsesObjectTarget ? stateAtStart.config.targetObjectCategory || stateAtStart.config.targetObjectType : undefined,
              replacementTarget: currentStep === GenerationStep.MaterialReplace && materialReplacementUsesObjectTarget ? materialReplacementTarget || undefined : undefined,
              materialReplacementMode: currentStep === GenerationStep.MaterialReplace ? materialReplaceTargetModeAtStart : undefined,
              materialReplaceMode: currentStep === GenerationStep.MaterialReplace ? materialReplaceTargetModeAtStart : undefined,
              materialCategory: currentStep === GenerationStep.MaterialReplace && materialReplaceTargetModeAtStart === 'material-category' ? stateAtStart.config.materialCategory : undefined,
              replacementScope: currentStep === GenerationStep.MaterialReplace ? materialReplacementScopeAtStart : undefined,
            })),
            furnitureReferenceAssetIds: isImagePolish ? [] : furnitureReferenceAssetIds,
            furnitureReferenceSources: isImagePolish ? [] : stateAtStart.furnitureReferences.map(reference => ({
              id: reference.id,
              name: reference.name,
              url: reference.url,
              source: reference.source,
            })),
          },
          inputAssetIds,
        });
        if (import.meta.env.DEV) {
          console.debug('[GenerationRunner] POST /api/generation-jobs created', {
            jobId: job.id,
            status: job.status,
            provider: job.provider,
          });
        }
        void refreshCreditBalance();

        setStepStates(prev => ({
          ...prev,
          [currentStep]: {
            ...prev[currentStep],
            generationStatus: 'generating',
            generationJobId: job.id,
            generationJobStatus: job.status,
            generationJobDiagnostics: job.diagnostics || null,
            generationProgress: job.progress,
            generationProvider: parseGenerationProvider(job.provider),
            generationLogs: [...prev[currentStep].generationLogs, `queued: 任务 ${job.id} 已创建。`],
          },
        }));

        let latestJob = job;
        let normalizedJob = normalizeGenerationJobResult(latestJob);
        logGenerationJobPollDebug(job.id, latestJob, normalizedJob, !isGenerationJobRunningStatus(normalizedJob.status));
        const pollStartedAt = Date.now();
        const pollTimeoutMs = 10 * 60 * 1000;
        while (isGenerationJobRunningStatus(normalizedJob.status)) {
          const elapsedMs = Date.now() - pollStartedAt;
          if (elapsedMs >= pollTimeoutMs) {
            latestJob = await getGenerationJob(job.id);
            normalizedJob = normalizeGenerationJobResult(latestJob);
            logGenerationJobPollDebug(job.id, latestJob, normalizedJob, !isGenerationJobRunningStatus(normalizedJob.status));
            if (!isGenerationJobRunningStatus(normalizedJob.status)) break;

            setStepStates(prev => ({
              ...prev,
              [currentStep]: {
                ...prev[currentStep],
                isGenerating: false,
                generationStatus: 'error',
                generationError: '生成时间较长，可稍后在项目记录中查看',
                generationJobStatus: toAsyncGenerationStatus(normalizedJob.status) || prev[currentStep].generationJobStatus,
                generationJobDiagnostics: latestJob.diagnostics || null,
                generationProgress: latestJob.progress,
                generationLogs: [...prev[currentStep].generationLogs, 'timeout: 生成时间较长，可稍后在项目记录中查看'].slice(-8),
              },
            }));
            void refreshCreditBalance();
            return;
          }

          await delay(getGenerationJobPollDelayMs(elapsedMs));
          latestJob = await getGenerationJob(job.id);
          normalizedJob = normalizeGenerationJobResult(latestJob);
          logGenerationJobPollDebug(job.id, latestJob, normalizedJob, !isGenerationJobRunningStatus(normalizedJob.status));
          setStepStates(prev => ({
            ...prev,
            [currentStep]: {
              ...prev[currentStep],
              generationStatus: normalizedJob.status === 'queued'
                ? 'uploading'
                : normalizedJob.status === 'running'
                  ? 'generating'
                  : prev[currentStep].generationStatus,
              generationJobStatus: toAsyncGenerationStatus(normalizedJob.status) || prev[currentStep].generationJobStatus,
              generationJobDiagnostics: latestJob.diagnostics || null,
              generationProgress: normalizedJob.status === 'succeeded' ? 100 : latestJob.progress,
              generationLogs: [
                ...prev[currentStep].generationLogs,
                `${readJobPhaseLabel(latestJob.diagnostics?.phase, normalizedJob.status)}: 任务进度 ${normalizedJob.status === 'succeeded' ? 100 : latestJob.progress}%`,
              ].slice(-8),
            },
          }));
        }

        if (normalizedJob.status === 'succeeded') {
          void refreshCreditBalance();
          const providerName = parseGenerationProvider(latestJob.provider);
          const materializedResultImages = await materializeNormalizedResultImages(normalizedJob, latestJob);
          const nextGenerationResults = materializedResultImages.map((result, index) => {
            const effectiveVariantIndex = currentStep === GenerationStep.DesignVariants && isDesignVariantSingleRetry
              ? designVariantRetryIndex ?? index
              : index;
            return ({
                id: result.id,
                imageUrl: result.imageUrl,
                assetId: result.assetId || normalizedJob.outputAssetIds[index],
                jobId: latestJob.id,
                isSelected: result.isSelected,
                isFavorite: result.isFavorite,
                createdAt: result.createdAt,
                metadata: result.metadata,
                variantIndex: currentStep === GenerationStep.DesignVariants
                  ? readMetadataNumber(result.metadata, 'variantIndex') ?? effectiveVariantIndex
                  : currentStep === GenerationStep.FloorplanTo3D
                    ? readMetadataNumber(result.metadata, 'variantIndex') ?? index
                  : currentStep === GenerationStep.PlanColorize
                    ? readMetadataNumber(result.metadata, 'planColorizeStyleIndex') ?? index
                    : undefined,
                variantCode: currentStep === GenerationStep.DesignVariants
                  ? readMetadataString(result.metadata, 'variantCode') || readVariantCode(effectiveVariantIndex)
                  : currentStep === GenerationStep.FloorplanTo3D
                    ? readMetadataString(result.metadata, 'variantCode') || readVariantCode(index)
                  : currentStep === GenerationStep.PlanColorize
                    ? readMetadataString(result.metadata, 'selectedStyleId')
                    : undefined,
                variantName: currentStep === GenerationStep.DesignVariants
                  ? readMetadataString(result.metadata, 'variantName') || resolveVariantNames(stateAtStart.config)[index]
                  : currentStep === GenerationStep.FloorplanTo3D
                    ? readMetadataString(result.metadata, 'variantName') || readMetadataString(result.metadata, 'selectedStyleName') || readMetadataString(result.metadata, 'layoutVariantName')
                  : currentStep === GenerationStep.PlanColorize
                    ? readMetadataString(result.metadata, 'selectedStyleName') || readMetadataString(result.metadata, 'variantName')
                    : undefined,
                variantLabel: currentStep === GenerationStep.DesignVariants
                  ? readMetadataString(result.metadata, 'variantName') || readVariantLabel(effectiveVariantIndex)
                  : currentStep === GenerationStep.FloorplanTo3D
                    ? readMetadataString(result.metadata, 'variantName') || `三维彩平方案 ${index + 1}`
                  : currentStep === GenerationStep.PlanColorize
                    ? readMetadataString(result.metadata, 'selectedStyleName') || `彩平 ${index + 1}`
                  : currentStep === GenerationStep.ModelSnapshotRender
                    ? readMetadataString(result.metadata, 'modelViewBookmarkName') || stateAtStart.config.modelViewBookmarkName || `视角渲染 ${index + 1}`
                    : undefined,
                variantStyle: currentStep === GenerationStep.DesignVariants ? readVariantStyle(readMetadataString(result.metadata, 'variantStyle') || resolveVariantStyles(stateAtStart.config)[index]) : undefined,
                variantStyleLabel: currentStep === GenerationStep.DesignVariants
                  ? readVariantStyleLabel(readMetadataString(result.metadata, 'variantStyle') || resolveVariantStyles(stateAtStart.config)[index])
                  : currentStep === GenerationStep.FloorplanTo3D
                    ? [
                        readMetadataString(result.metadata, 'selectedStyleName'),
                        readMetadataString(result.metadata, 'layoutVariantName'),
                      ].filter(Boolean).join(' / ') || undefined
                  : currentStep === GenerationStep.PlanColorize
                    ? readMetadataString(result.metadata, 'selectedStyleName')
                    : undefined,
                stylePackId: currentStep === GenerationStep.DesignVariants
                  ? readMetadataString(result.metadata, 'stylePackId') || stateAtStart.config.stylePackId || 'interior-common'
                  : currentStep === GenerationStep.FloorplanTo3D
                    ? readMetadataString(result.metadata, 'batchGroupId')
                  : currentStep === GenerationStep.PlanColorize
                    ? readMetadataString(result.metadata, 'batchGroupId')
                    : undefined,
                designDirection: currentStep === GenerationStep.DesignVariants ? readMetadataString(result.metadata, 'designDirection') : undefined,
                changeScopeLabel: currentStep === GenerationStep.DesignVariants ? readMetadataString(result.metadata, 'changeScopeLabel') : undefined,
                lockedItemsLabel: currentStep === GenerationStep.DesignVariants ? readMetadataString(result.metadata, 'lockedItemsLabel') : undefined,
                strategyNote: currentStep === GenerationStep.DesignVariants ? readMetadataString(result.metadata, 'strategyNote') : undefined,
                designDescription: currentStep === GenerationStep.DesignVariants ? readMetadataString(result.metadata, 'designDescription') : undefined,
                changedVariables: currentStep === GenerationStep.DesignVariants ? readMetadataVariableKeys(result.metadata, 'changedVariables') : undefined,
                lockedVariables: currentStep === GenerationStep.DesignVariants ? readMetadataVariableKeys(result.metadata, 'lockedVariables') : undefined,
                variantVariableValues: currentStep === GenerationStep.DesignVariants ? readMetadataVariableValues(result.metadata, 'variantVariableValues') : undefined,
                differenceSummary: currentStep === GenerationStep.DesignVariants ? readMetadataString(result.metadata, 'differenceSummary') : undefined,
                reportNarrative: currentStep === GenerationStep.DesignVariants ? readMetadataString(result.metadata, 'reportNarrative') : undefined,
                parentResultId: currentStep === GenerationStep.DesignVariants ? readMetadataString(result.metadata, 'parentResultId') : undefined,
              });
          });
          const generationResults = currentStep === GenerationStep.DesignVariants && isDesignVariantSingleRetry
            ? mergeRetriedDesignVariantResults(stateAtStart.generationResults, nextGenerationResults, designVariantRetryIndex)
            : nextGenerationResults;
          const selectedResult = generationResults.find(result => result.isSelected) || generationResults[0];
          const providerWarnings: string[] = [];
          const record = selectedResult ? saveGenerationRecord({
            id: latestJob.id,
            projectId: activeProjectId,
            projectName: activeProjectName,
            step: currentStep,
            prompt: userSupplementPrompt,
            style: currentStep === GenerationStep.PanoramaQuickRender
              ? stateAtStart.config.renderStyle || stateAtStart.config.style || '漫游全景快渲'
              : readHistoryStyle(currentStep, stateAtStart.config),
            createdAt: new Date(latestJob.finishedAt || latestJob.updatedAt).toLocaleString('zh-CN', { hour12: false }),
            provider: providerName || 'mock',
            outputImage: selectedResult.imageUrl,
            inputImageUrl: stateAtStart.inputImage.url,
            inputImageDataPreview: stateAtStart.inputImage.url ? undefined : stateAtStart.inputImage.dataUrl,
            inputImageAssetId: stateAtStart.inputImage.assetId,
            config: currentStep === GenerationStep.MaterialReplace
              ? { ...stateAtStart.config, prompt: '', customMaterialPrompt: stateAtStart.config.customMaterialPrompt || '' }
              : stateAtStart.config,
            editTarget: stateAtStart.config.editTarget,
            furnitureReferences: stateAtStart.furnitureReferences,
            generationResults,
            inputImageName: stateAtStart.inputImage.name,
            materialImageName: stateAtStart.materialImage?.name,
            maskImageName: stateAtStart.maskImage?.name,
            sourceModelAssetId: stateAtStart.config.sourceModelAssetId,
            snapshotAssetId: stateAtStart.inputImage.assetId,
            modelSnapshotMetadata: stateAtStart.config.modelSnapshotMetadata,
          }) : null;
          if (record) {
            setHistoryItems(items => [record, ...items.filter(item => item.id !== record.id)]);
          }
          await refreshProjectGenerationRecords(activeProjectId);

          const activeModelBatchId = currentStep === GenerationStep.ModelSnapshotRender
            ? stateAtStart.config.modelViewBatchId
            : undefined;
          setStepStates(prev => {
            const currentPrev = prev[currentStep];
            const mergedModelBatchResults = activeModelBatchId
              ? [
                  ...currentPrev.generationResults
                    .filter(item => readMetadataString(item.metadata, 'modelViewBatchId') === activeModelBatchId)
                    .map(item => ({ ...item, isSelected: false })),
                  ...generationResults,
                ]
              : generationResults;
            return {
              ...prev,
              [currentStep]: {
                ...currentPrev,
                outputImage: selectedResult?.imageUrl || currentPrev.outputImage,
                generationResults: mergedModelBatchResults,
                selectedGenerationResultId: selectedResult?.id || currentPrev.selectedGenerationResultId,
                isGenerating: false,
                generationStatus: 'success',
                generationError: null,
                generationWarnings: [
                  ...(autoProjectNotice ? [autoProjectNotice] : []),
                  ...providerWarnings,
                  ...(record?.storageWarning ? [record.storageWarning] : []),
                  ...(selectedResult ? [] : ['生成已完成，但暂未获取到结果图，请稍后在项目记录中查看。']),
                ],
                generationProvider: providerName,
                generationResultId: latestJob.id,
                generationCreatedAt: latestJob.finishedAt || latestJob.updatedAt,
                generationJobStatus: 'succeeded',
                generationJobDiagnostics: latestJob.diagnostics || null,
                generationProgress: 100,
                generationLogs: [...currentPrev.generationLogs, 'succeeded: 生成结果已保存到项目记录。'].slice(-8),
                viewMode: currentStep === GenerationStep.MaterialReplace ? 'overlay' : 'after',
              },
            };
          });
          await onGenerationCompleted?.(latestJob.id);
          return selectedResult || null;
        }

        const readableJobError = normalizedJob.errorMessage || formatGenerationJobError(latestJob);
        setStepStates(prev => ({
          ...prev,
          [currentStep]: {
            ...prev[currentStep],
            isGenerating: false,
            generationStatus: 'error',
            generationError: readableJobError,
            generationJobStatus: toAsyncGenerationStatus(normalizedJob.status) || prev[currentStep].generationJobStatus,
            generationJobDiagnostics: latestJob.diagnostics || null,
            generationProgress: Math.min(latestJob.progress, 99),
            generationLogs: [...prev[currentStep].generationLogs, `${normalizedJob.status}: ${readableJobError}`].slice(-8),
          },
        }));
        void refreshCreditBalance();
        return;
      } catch (jobError) {
        const jobErrorMessage = jobError instanceof Error ? jobError.message : '未知错误';
        if (jobErrorMessage.includes('Credits are insufficient') || jobErrorMessage.includes('额度不足')) {
          setStepStates(prev => ({
            ...prev,
            [currentStep]: {
              ...prev[currentStep],
              isGenerating: false,
              generationStatus: 'error',
              generationError: `剩余额度不足。本次需要 ${requiredCredits} credits，升级套餐入口将在商业化版本开放。`,
              generationLogs: [...prev[currentStep].generationLogs, 'credits: 额度不足，任务未创建。'].slice(-8),
            },
          }));
          void refreshCreditBalance();
          return;
        }

        if (!isLegacyGenerationFallbackEnabled()) {
          const jobCreationErrorMessage = currentStep === GenerationStep.ImagePolish
            ? jobErrorMessage
            : `异步生成任务不可用：${jobErrorMessage}`;
          setStepStates(prev => ({
            ...prev,
            [currentStep]: {
              ...prev[currentStep],
              isGenerating: false,
              generationStatus: 'error',
              generationError: jobCreationErrorMessage,
              generationLogs: [...prev[currentStep].generationLogs, 'error: 旧生成接口 fallback 已禁用。'].slice(-8),
            },
          }));
          void refreshCreditBalance();
          return;
        }

        setStepStates(prev => ({
          ...prev,
          [currentStep]: {
            ...prev[currentStep],
            generationWarnings: [
              ...prev[currentStep].generationWarnings,
              `异步任务不可用，已回退到旧生成接口：${jobErrorMessage}`,
            ],
            generationLogs: [...prev[currentStep].generationLogs, 'fallback: 使用旧 /api/generate 接口。'].slice(-8),
          },
        }));
      }
    }

    if (!isLegacyGenerationFallbackEnabled()) {
      setStepStates(prev => ({
        ...prev,
        [currentStep]: {
          ...prev[currentStep],
          isGenerating: false,
          generationStatus: 'error',
          generationError: '当前环境已禁用旧生成接口。请确认输入图已成功上传为素材，以便通过任务系统生成。',
          generationLogs: [...prev[currentStep].generationLogs, 'error: 旧生成接口 fallback 已禁用。'].slice(-8),
        },
      }));
      return;
    }

    try {
      let response;

      switch (currentStep) {
        case GenerationStep.FloorplanTo3D:
          response = await generateFloorplanTo3D({
            inputImageDataUrl: stateAtStart.inputImage.dataUrl,
            materialImageDataUrl: stateAtStart.materialImage?.dataUrl,
            prompt: buildPromptForGeneration(currentStep, stateAtStart.config.prompt, stateAtStart),
            config: forceSingleOutputConfig(buildConfigForGeneration(currentStep, stateAtStart.config)),
          });
          break;

        case GenerationStep.StyleRender:
          response = await generateStyleRender({
            inputImageDataUrl: stateAtStart.inputImage.dataUrl,
            prompt: buildPromptForGeneration(currentStep, stateAtStart.config.prompt, stateAtStart),
            config: forceSingleOutputConfig(stateAtStart.config),
          });
          break;

        case GenerationStep.LocalInpainting:
        case GenerationStep.MaterialReplace:
          response = await generateInpainting({
            inputImageDataUrl: stateAtStart.inputImage.dataUrl,
            maskImageDataUrl: stateAtStart.maskImage?.dataUrl,
            prompt: buildPromptForGeneration(currentStep, stateAtStart.config.prompt, stateAtStart),
            config: forceSingleOutputConfig(stateAtStart.config),
          });
          break;

        case GenerationStep.ModelSnapshotRender:
        case GenerationStep.PanoramaQuickRender:
        case GenerationStep.DesignVariants:
        case GenerationStep.ObjectInsert:
        case GenerationStep.FreeReferenceImage:
        case GenerationStep.ImagePolish:
          throw new Error('该功能需要通过项目任务系统生成，请确认输入图已成功上传为素材。');
      }

      let projectSaveWarning: string | null = null;
      const backendOutputImageUrl = response.outputImageUrl || response.imageUrl || null;
      const displayOutputImage = backendOutputImageUrl || response.imageDataUrl;
      if (activeProjectId) {
        let outputImageUrl: string | null = backendOutputImageUrl;

        if (!outputImageUrl) {
          try {
          const outputFile = dataUrlToFile(response.imageDataUrl, `archai-result-${response.id}`);
          const outputAsset = await uploadImageAsset(outputFile, outputFile.name);
          outputImageUrl = outputAsset.url;
          } catch (uploadError) {
            const message = uploadError instanceof Error ? uploadError.message : '生成结果上传失败。';
            projectSaveWarning = `生成结果暂未保存为文件，将使用预览数据记录：${message}`;
          }
        }

        try {
          await createProjectGeneration(activeProjectId, {
            mode: getGenerationRecordMode(currentStep),
            step: getGenerationJobStep(currentStep),
            prompt: readSupplementalPromptForGeneration(currentStep, stateAtStart.config),
            inputImageUrl: stateAtStart.inputImage.url,
            inputImageDataPreview: stateAtStart.inputImage.url ? null : stateAtStart.inputImage.dataUrl,
            outputImageUrl,
            outputImageDataPreview: outputImageUrl ? null : response.imageDataUrl,
            provider: response.provider,
            status: 'succeeded',
          });
        } catch (saveError) {
          const message = saveError instanceof Error ? saveError.message : '项目生成记录保存失败。';
          projectSaveWarning = projectSaveWarning
            ? `${projectSaveWarning}；项目记录保存失败：${message}`
            : `生成已完成，但未能写入项目记录：${message}`;
        }
      }

      setStepStates(prev => {
      const currentState = prev[currentStep];
      const record = saveGenerationRecord({
          id: response.id,
          projectId: activeProjectId,
          projectName: activeProjectName,
          step: currentStep,
          prompt: readSupplementalPromptForGeneration(currentStep, currentState.config),
          style: readHistoryStyle(currentStep, currentState.config),
          createdAt: new Date(response.createdAt).toLocaleString('zh-CN', { hour12: false }),
          provider: response.provider,
          outputImage: displayOutputImage,
          inputImageUrl: currentState.inputImage?.url,
          inputImageDataPreview: currentState.inputImage?.url ? undefined : currentState.inputImage?.dataUrl,
          inputImageAssetId: currentState.inputImage?.assetId,
          config: currentStep === GenerationStep.MaterialReplace
            ? { ...currentState.config, prompt: '', customMaterialPrompt: currentState.config.customMaterialPrompt || '' }
            : currentState.config,
          editTarget: currentState.config.editTarget,
          furnitureReferences: currentState.furnitureReferences,
          inputImageName: currentState.inputImage?.name,
          materialImageName: currentState.materialImage?.name,
          maskImageName: currentState.maskImage?.name,
          sourceModelAssetId: currentState.config.sourceModelAssetId,
          snapshotAssetId: currentState.inputImage?.assetId,
          modelSnapshotMetadata: currentState.config.modelSnapshotMetadata,
        });
      setHistoryItems(items => [record, ...items.filter(item => item.id !== record.id)]);
      const warnings = [
        ...(autoProjectNotice ? [autoProjectNotice] : []),
        ...response.warnings,
        ...(record.storageWarning ? [record.storageWarning] : []),
        ...(projectSaveWarning ? [projectSaveWarning] : []),
      ];

      return {
        ...prev,
        [currentStep]: {
          ...currentState,
          outputImage: displayOutputImage,
          generationResults: [{
            id: response.id,
            imageUrl: displayOutputImage,
            isSelected: true,
            isFavorite: false,
            createdAt: response.createdAt,
          }],
          selectedGenerationResultId: response.id,
          isGenerating: false,
          generationStatus: 'success',
          generationError: null,
          generationWarnings: warnings,
          generationProvider: response.provider,
          generationResultId: response.id,
          generationCreatedAt: response.createdAt,
          generationProgress: 100,
          generationLogs: [...currentState.generationLogs, 'success: 旧生成接口返回成功。'].slice(-8),
          viewMode: currentStep === GenerationStep.MaterialReplace ? 'overlay' : 'after'
        }
      };
      });
    } catch (error) {
      setStepStates(prev => ({
        ...prev,
        [currentStep]: {
          ...prev[currentStep],
          isGenerating: false,
          generationStatus: 'error',
          generationError: error instanceof Error ? error.message : '生成失败，请稍后重试.',
          generationJobStatus: 'failed',
          generationJobDiagnostics: null,
          generationProgress: 99,
          generationLogs: [...prev[currentStep].generationLogs, `error: ${error instanceof Error ? error.message : '生成失败。'}`].slice(-8),
        }
      }));
    }
  }, [
    creditBalance,
    currentStep,
    ensureActiveProject,
    refreshCreditBalance,
    setHistoryItems,
    onGenerationCompleted,
    setStepStates,
    stepStates,
  ]);

  return {
    estimatedCreditCost,
    isCreditsInsufficient,
    handleGenerate,
  };
}

interface RunFloorplanMultiPlanJobsOptions {
  activeProjectId: string;
  activeProjectName: string | null;
  inputAssetIds: string[];
  stateAtStart: StepState;
  currentStep: GenerationStep;
  generationMode: GenerationMode;
  generationStep: GenerationJobStep;
  userSupplementPrompt: string;
  configForRequest: GenerationConfig;
  targetSizeConfig: Partial<GenerationConfig>;
  floorplanBatchGroupId?: string;
  floorplanVariantPlans: ReturnType<typeof resolveFloorplanVariantPlans>;
  retryVariantIndex?: number;
  setStepStates: Dispatch<SetStateAction<Record<GenerationStep, StepState>>>;
  setHistoryItems: Dispatch<SetStateAction<GenerationHistoryItem[]>>;
  refreshCreditBalance: () => Promise<void>;
}

async function runFloorplanMultiPlanJobs({
  activeProjectId,
  activeProjectName,
  inputAssetIds,
  stateAtStart,
  currentStep,
  generationMode,
  generationStep,
  userSupplementPrompt,
  configForRequest,
  targetSizeConfig,
  floorplanBatchGroupId,
  floorplanVariantPlans,
  retryVariantIndex,
  setStepStates,
  setHistoryItems,
  refreshCreditBalance,
}: RunFloorplanMultiPlanJobsOptions): Promise<void> {
  const sourceImageAssetId = stateAtStart.inputImage?.assetId || inputAssetIds[0];
  const batchGroupId = floorplanBatchGroupId || stateAtStart.config.batchGroupId || createBatchGroupId('floorplan-multi');
  const totalVariants = floorplanVariantPlans.length;
  const retryMode = typeof retryVariantIndex === 'number';
  const plansToRun = retryMode
    ? floorplanVariantPlans.filter(plan => plan.variantIndex === retryVariantIndex)
    : floorplanVariantPlans;
  const initialBatchItems: GenerationBatchItem[] = floorplanVariantPlans.map(plan => {
    const existing = stateAtStart.generationBatchItems?.find(item => item.variantIndex === plan.variantIndex);
    if (retryMode && plan.variantIndex !== retryVariantIndex && existing) return existing;
    return {
      variantIndex: plan.variantIndex,
      variantName: plan.variantName,
      selectedStyleId: plan.selectedStyleId,
      selectedStyleName: plan.selectedStyleName,
      layoutVariantId: plan.layoutVariantId,
      layoutVariantName: plan.layoutVariantName,
      batchGroupId,
      status: 'queued',
      imageUrl: retryMode ? existing?.imageUrl : undefined,
      assetId: retryMode ? existing?.assetId : undefined,
      errorMessage: undefined,
      metadata: existing?.metadata,
      jobId: retryMode && plan.variantIndex !== retryVariantIndex ? existing?.jobId : undefined,
    };
  });

  setStepStates(prev => ({
    ...prev,
    [currentStep]: {
      ...prev[currentStep],
      isGenerating: true,
      generationStatus: 'generating',
      generationError: null,
      generationWarnings: [],
      generationBatchItems: initialBatchItems,
      generationProgress: retryMode ? prev[currentStep].generationProgress : 0,
      generationLogs: [...prev[currentStep].generationLogs, `batch: ${retryMode ? `重试第 ${(retryVariantIndex ?? 0) + 1}` : `准备 ${totalVariants}`} 个三维彩平方案。`].slice(-8),
    },
  }));

  if (import.meta.env.DEV) {
    console.debug('[FloorplanMultiPlan] batch start', { batchGroupId, totalVariants, retryVariantIndex, sourceImageAssetId });
  }

  if (!activeProjectId || !sourceImageAssetId || inputAssetIds.length === 0) {
    const message = !activeProjectId ? 'projectId 缺失。' : 'sourceImageAssetId 缺失。';
    setStepStates(prev => ({
      ...prev,
      [currentStep]: {
        ...prev[currentStep],
        isGenerating: false,
        generationStatus: 'error',
        generationError: message,
        generationBatchItems: initialBatchItems.map(item => plansToRun.some(plan => plan.variantIndex === item.variantIndex) ? { ...item, status: 'failed', errorMessage: message } : item),
      },
    }));
    return;
  }

  let lastProvider: GenerationProvider | null = null;

  for (const plan of plansToRun) {
    const variantFocus = readFloorplanPayloadVariantFocus(stateAtStart.config.floorplanVariantType, stateAtStart.config.floorplanVariantFocus);
    const prompt = buildFloorplanVariantRequestPrompt(userSupplementPrompt, plan);
    const missingMessage = !activeProjectId
      ? 'projectId 缺失。'
      : !sourceImageAssetId
        ? 'sourceImageAssetId 缺失。'
        : !prompt.trim()
          ? 'prompt 为空。'
          : generationStep !== 'floorplan_to_3d'
            ? 'generationStep 非平面彩平。'
            : inputAssetIds.length === 0
              ? 'inputAssetIds 缺少原图素材。'
              : !batchGroupId
                ? 'batchGroupId 缺失。'
                : '';

    if (missingMessage) {
      updateFloorplanBatchItem(setStepStates, currentStep, plan.variantIndex, { status: 'failed', errorMessage: missingMessage });
      continue;
    }

    const config = {
      ...configForRequest,
      ...targetSizeConfig,
      mode: generationMode,
      step: generationStep,
      qualityMode: stateAtStart.config.qualityMode || 'balanced',
      batchCount: 1,
      sourceImageAssetId,
      floorplanOutputMode: 'multi',
      floorplanVariantType: stateAtStart.config.floorplanVariantType || 'material_style',
      floorplanVariantFocus: stateAtStart.config.floorplanVariantFocus || 'material_style',
      floorplanRenderMode: stateAtStart.config.floorplanRenderMode || 'semi-3d',
      lineworkPreservation: stateAtStart.config.lineworkPreservation || 'high',
      enableLegend: stateAtStart.config.enableLegend === true,
      enableAreaText: stateAtStart.config.enableAreaText === true,
      enableMaterialLegend: stateAtStart.config.enableMaterialLegend === true,
      floorplanTemplateId: stateAtStart.config.floorplanTemplateId || 'residential-warm-wood',
      floorplanRoomLabels: stateAtStart.config.floorplanRoomLabels || [],
      batchGroupId,
      variantIndex: plan.variantIndex,
      schemeName: plan.variantName,
      selectedStyleId: plan.selectedStyleId,
      selectedStyleName: plan.selectedStyleName,
      layoutVariantId: plan.layoutVariantId,
      layoutVariantName: plan.layoutVariantName,
      variantFocus,
      floorplanStyleTemplateIds: plan.selectedStyleId ? [plan.selectedStyleId] : [],
      floorplanStyleTemplateNames: plan.selectedStyleName ? [plan.selectedStyleName] : [],
      floorplanLayoutVariantIds: plan.layoutVariantId ? [plan.layoutVariantId] : [],
      floorplanLayoutVariantNames: plan.layoutVariantName ? [plan.layoutVariantName] : [],
      variantNames: [plan.variantName],
      userPrompt: userSupplementPrompt,
      preserveStructure: true,
    } as GenerationConfig;

    const payload = {
      projectId: activeProjectId,
      mode: generationMode,
      step: generationStep,
      prompt,
      config: config as unknown as Record<string, unknown>,
      inputAssetIds: [sourceImageAssetId],
    };

    if (import.meta.env.DEV) {
      console.debug('[FloorplanMultiPlan] variant payload', { batchGroupId, totalVariants, variantIndex: plan.variantIndex, payload });
    }

    try {
      updateFloorplanBatchItem(setStepStates, currentStep, plan.variantIndex, { status: 'queued', errorMessage: undefined });
      const job = await createGenerationJob(payload);
      void refreshCreditBalance();
      lastProvider = parseGenerationProvider(job.provider);
      updateFloorplanBatchItem(setStepStates, currentStep, plan.variantIndex, { status: 'running', jobId: job.id });
      setStepStates(prev => ({
        ...prev,
        [currentStep]: {
          ...prev[currentStep],
          generationJobId: job.id,
          generationJobStatus: job.status,
          generationProvider: lastProvider,
          generationLogs: [...prev[currentStep].generationLogs, `queued: 方案 ${plan.variantIndex + 1} 任务 ${job.id} 已创建。`].slice(-8),
        },
      }));

      if (import.meta.env.DEV) {
        console.debug('[FloorplanMultiPlan] job created', { variantIndex: plan.variantIndex, jobId: job.id, status: job.status });
      }

      const latestJob = await pollGenerationJobUntilTerminal(job, currentStep, setStepStates);
      const normalizedJob = normalizeGenerationJobResult(latestJob);
      lastProvider = parseGenerationProvider(latestJob.provider);

      if (normalizedJob.status !== 'succeeded') {
        const message = formatGenerationJobError(latestJob);
        updateFloorplanBatchItem(setStepStates, currentStep, plan.variantIndex, { status: 'failed', errorMessage: message });
        if (import.meta.env.DEV) {
          console.debug('[FloorplanMultiPlan] job failed', { variantIndex: plan.variantIndex, jobId: latestJob.id, status: latestJob.status, errorMessage: message });
        }
        continue;
      }

      const materializedResultImages = await materializeNormalizedResultImages(normalizedJob, latestJob);
      const firstImage = materializedResultImages[0];
      if (!firstImage) throw new Error('生成任务成功但未返回结果图。');
      const metadata = {
        ...(firstImage.metadata || {}),
        variantIndex: plan.variantIndex,
        variantCode: readVariantCode(plan.variantIndex),
        variantName: plan.variantName,
        variantLabel: readVariantLabel(plan.variantIndex),
        selectedStyleId: plan.selectedStyleId,
        selectedStyleName: plan.selectedStyleName,
        layoutVariantId: plan.layoutVariantId,
        layoutVariantName: plan.layoutVariantName,
        batchGroupId,
        batchCount: totalVariants,
      };
      const resultOption: GenerationResultOption = {
        id: firstImage.id,
        imageUrl: firstImage.imageUrl,
        assetId: firstImage.assetId || normalizedJob.outputAssetIds[0],
        isSelected: false,
        isFavorite: firstImage.isFavorite,
        createdAt: firstImage.createdAt,
        metadata,
        variantIndex: plan.variantIndex,
        variantCode: readVariantCode(plan.variantIndex),
        variantName: plan.variantName,
        variantLabel: plan.variantName,
        variantStyleLabel: [plan.selectedStyleName, plan.layoutVariantName].filter(Boolean).join(' / ') || undefined,
        stylePackId: batchGroupId,
      };

      updateFloorplanBatchItem(setStepStates, currentStep, plan.variantIndex, {
        status: 'succeeded',
        imageUrl: resultOption.imageUrl,
        assetId: resultOption.assetId,
        metadata,
        errorMessage: undefined,
      });
      setStepStates(prev => {
        const existing = prev[currentStep].generationResults.filter(result => result.variantIndex !== plan.variantIndex);
        const nextResults = [...existing, resultOption]
          .sort((a, b) => (a.variantIndex ?? 0) - (b.variantIndex ?? 0))
          .map((result, index) => ({ ...result, isSelected: index === 0 }));
        const selected = nextResults[0];
        const completed = (prev[currentStep].generationBatchItems || []).filter(item => item.status === 'succeeded' || item.status === 'failed').length;
        return {
          ...prev,
          [currentStep]: {
            ...prev[currentStep],
            outputImage: selected?.imageUrl || prev[currentStep].outputImage,
            selectedGenerationResultId: selected?.id || prev[currentStep].selectedGenerationResultId,
            generationResults: nextResults,
            generationResultId: selected?.id || prev[currentStep].generationResultId,
            generationProvider: lastProvider,
            generationProgress: Math.round((completed / Math.max(1, totalVariants)) * 100),
            generationLogs: [...prev[currentStep].generationLogs, `success: 方案 ${plan.variantIndex + 1} 已生成。`].slice(-8),
          },
        };
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : '方案生成失败。';
      updateFloorplanBatchItem(setStepStates, currentStep, plan.variantIndex, { status: 'failed', errorMessage: message });
      if (import.meta.env.DEV) {
        console.debug('[FloorplanMultiPlan] variant failed', { variantIndex: plan.variantIndex, errorMessage: message });
      }
    }
  }

  void refreshCreditBalance();
  let finalResults: GenerationResultOption[] = [];
  let finalItems: GenerationBatchItem[] = [];
  setStepStates(prev => {
    const current = prev[currentStep];
    finalResults = current.generationResults;
    finalItems = current.generationBatchItems || [];
    const totalCompleted = finalItems.filter(item => item.status === 'succeeded' || item.status === 'failed').length;
    const totalSuccess = finalItems.filter(item => item.status === 'succeeded').length;
    const totalFailed = finalItems.filter(item => item.status === 'failed').length;
    const selected = finalResults.find(result => result.isSelected) || finalResults[0];
    if (import.meta.env.DEV) {
      console.debug('[FloorplanMultiPlan] batch summary', { batchGroupId, success: totalSuccess, failed: totalFailed, completed: totalCompleted });
    }
    return {
      ...prev,
      [currentStep]: {
        ...current,
        isGenerating: false,
        generationStatus: totalSuccess > 0 ? 'success' : 'error',
        generationError: totalSuccess > 0 ? null : '所有方案生成失败，请查看每个方案卡片的失败原因。',
        generationProgress: 100,
        outputImage: selected?.imageUrl || current.outputImage,
        selectedGenerationResultId: selected?.id || current.selectedGenerationResultId,
        generationProvider: lastProvider || current.generationProvider,
        generationLogs: [...current.generationLogs, `batch: completed=${totalCompleted}, success=${totalSuccess}, failed=${totalFailed}`].slice(-8),
      },
    };
  });

  if (finalResults.length > 0) {
    const selected = finalResults.find(result => result.isSelected) || finalResults[0];
    const record = saveGenerationRecord({
      id: batchGroupId,
      projectId: activeProjectId,
      projectName: activeProjectName,
      step: currentStep,
      prompt: userSupplementPrompt,
      style: '三维彩平多方案',
      createdAt: new Date().toLocaleString('zh-CN', { hour12: false }),
      provider: lastProvider || 'mock',
      outputImage: selected.imageUrl,
      inputImageUrl: stateAtStart.inputImage?.url,
      inputImageDataPreview: stateAtStart.inputImage?.url ? undefined : stateAtStart.inputImage?.dataUrl,
      inputImageAssetId: sourceImageAssetId,
      config: { ...stateAtStart.config, batchGroupId, batchCount: totalVariants as GenerationConfig['batchCount'] },
      generationResults: finalResults,
      inputImageName: stateAtStart.inputImage?.name,
    });
    setHistoryItems(items => [record, ...items.filter(item => item.id !== record.id)]);
  }
}

function updateFloorplanBatchItem(
  setStepStates: Dispatch<SetStateAction<Record<GenerationStep, StepState>>>,
  currentStep: GenerationStep,
  variantIndex: number,
  patch: Partial<GenerationBatchItem>,
): void {
  setStepStates(prev => ({
    ...prev,
    [currentStep]: {
      ...prev[currentStep],
      generationBatchItems: (prev[currentStep].generationBatchItems || []).map(item => (
        item.variantIndex === variantIndex ? { ...item, ...patch } : item
      )),
    },
  }));
}

async function pollGenerationJobUntilTerminal(
  job: Awaited<ReturnType<typeof createGenerationJob>>,
  currentStep: GenerationStep,
  setStepStates: Dispatch<SetStateAction<Record<GenerationStep, StepState>>>,
): Promise<Awaited<ReturnType<typeof getGenerationJob>>> {
  let latestJob = job;
  let normalizedJob = normalizeGenerationJobResult(latestJob);
  const pollStartedAt = Date.now();
  const pollTimeoutMs = 10 * 60 * 1000;
  logGenerationJobPollDebug(job.id, latestJob, normalizedJob, !isGenerationJobRunningStatus(normalizedJob.status));
  while (isGenerationJobRunningStatus(normalizedJob.status)) {
    const elapsedMs = Date.now() - pollStartedAt;
    if (elapsedMs >= pollTimeoutMs) {
      latestJob = await getGenerationJob(job.id);
      normalizedJob = normalizeGenerationJobResult(latestJob);
      if (!isGenerationJobRunningStatus(normalizedJob.status)) break;
      return {
        ...latestJob,
        status: 'timeout',
        errorMessage: latestJob.errorMessage || '生成时间较长，可稍后在项目记录中查看',
      };
    }
    await delay(getGenerationJobPollDelayMs(elapsedMs));
    latestJob = await getGenerationJob(job.id);
    normalizedJob = normalizeGenerationJobResult(latestJob);
    logGenerationJobPollDebug(job.id, latestJob, normalizedJob, !isGenerationJobRunningStatus(normalizedJob.status));
    setStepStates(prev => ({
      ...prev,
      [currentStep]: {
        ...prev[currentStep],
        generationJobStatus: toAsyncGenerationStatus(normalizedJob.status) || prev[currentStep].generationJobStatus,
        generationJobDiagnostics: latestJob.diagnostics || null,
        generationLogs: [
          ...prev[currentStep].generationLogs,
          `${readJobPhaseLabel(latestJob.diagnostics?.phase, normalizedJob.status)}: ${job.id} ${normalizedJob.status}`,
        ].slice(-8),
      },
    }));
  }
  return latestJob;
}

function buildFloorplanVariantRequestPrompt(userPrompt: string, plan: ReturnType<typeof resolveFloorplanVariantPlans>[number]): string {
  return [
    '平面彩平多方案。',
    `方案名称：${plan.variantName}`,
    plan.selectedStyleName ? `材质/风格方向：${plan.selectedStyleName}` : '',
    plan.stylePromptHint || '',
    plan.layoutVariantName ? `家具摆放方向：${plan.layoutVariantName}` : '',
    plan.layoutPromptHint || '',
    '保持原始平面图空间结构、墙体、门窗、功能分区和主要比例关系不变。',
    userPrompt ? `用户补充：${userPrompt}` : '',
  ].filter(Boolean).join('\n');
}

function readFloorplanPayloadVariantFocus(type: unknown, focus: unknown): 'material' | 'layout' | 'mixed' {
  if (type === 'mixed' || focus === 'both') return 'mixed';
  if (type === 'furniture_layout' || focus === 'furniture_layout') return 'layout';
  return 'material';
}

function getGenerationRecordMode(step: GenerationStep): GenerationMode {
  if (step === GenerationStep.FloorplanTo3D) return 'floorplan';
  if (step === GenerationStep.StyleRender) return 'style-render';
  if (step === GenerationStep.FreeReferenceImage) return 'style-render';
  if (step === GenerationStep.ModelSnapshotRender) return 'model-render';
  if (step === GenerationStep.PanoramaQuickRender) return 'panorama-roam-render';
  if (step === GenerationStep.DesignVariants) return 'design-variants';
  if (step === GenerationStep.PlanColorize) return 'plan-colorize';
  if (step === GenerationStep.MaterialReplace) return 'material-replace';
  if (step === GenerationStep.ObjectInsert) return 'inpaint';
  if (step === GenerationStep.ImagePolish) return 'inpaint';
  return 'inpaint';
}

function getGenerationJobStep(step: GenerationStep): GenerationJobStep {
  if (step === GenerationStep.FloorplanTo3D) return 'floorplan_to_3d';
  if (step === GenerationStep.StyleRender) return 'style_render';
  if (step === GenerationStep.ModelSnapshotRender) return 'model_snapshot_render';
  if (step === GenerationStep.PanoramaQuickRender) return 'panorama_quick_render';
  if (step === GenerationStep.DesignVariants) return 'design_variants';
  if (step === GenerationStep.PlanColorize) return 'plan_colorize';
  if (step === GenerationStep.MaterialReplace) return 'material_replace';
  if (step === GenerationStep.ObjectInsert) return 'object_insert';
  if (step === GenerationStep.FreeReferenceImage) return 'free_reference_image';
  if (step === GenerationStep.ImagePolish) return 'image_polish';
  return 'local_inpainting';
}

function formatGenerationJobError(job: Awaited<ReturnType<typeof getGenerationJob>>): string {
  if (job.status === 'cancelled') return '生成任务已取消。';
  const provider = job.diagnostics?.provider;
  const details = [
    provider?.name ? `provider=${provider.name}` : job.provider ? `provider=${job.provider}` : undefined,
    typeof (provider?.statusCode ?? provider?.httpStatus) === 'number' ? `statusCode=${provider?.statusCode ?? provider?.httpStatus}` : undefined,
    provider?.providerStatus ? `providerStatus=${provider.providerStatus}` : undefined,
    provider?.providerError ? `providerError=${provider.providerError}` : undefined,
    provider?.rawSnippet ? `raw=${provider.rawSnippet}` : undefined,
  ].filter((item): item is string => Boolean(item));
  const message = provider?.userMessage || job.errorMessage || job.failureReason || '生成任务失败。';
  const refundMessage = job.creditRefunded ? '已退还算力点。' : '';
  if (import.meta.env.DEV) {
    const errorCode = provider?.providerError
      || job.lastErrorCode
      || (typeof (provider?.statusCode ?? provider?.httpStatus) === 'number'
        ? `HTTP_${provider?.statusCode ?? provider?.httpStatus}`
        : 'GENERATION_FAILED');
    const shortMessage = message.split(/\r?\n/u).map(part => part.trim()).filter(Boolean)[0] || '生成任务失败。';
    return [
      `请求失败：${errorCode} - ${shortMessage}`,
      refundMessage,
      details.length > 0 ? details.join('\n') : '',
    ].filter(part => part.trim().length > 0).join('\n');
  }
  const shouldShowDiagnostics = !provider?.userMessage;
  return [message, refundMessage, details.length > 0 ? details.join('\n') : '']
    .filter((part, index) => index !== 2 || shouldShowDiagnostics)
    .filter(part => part.trim().length > 0)
    .join('\n');
}

function buildPromptForGeneration(step: GenerationStep, prompt: string, state?: StepState): string {
  if (step === GenerationStep.ImagePolish) {
    return '';
  }
  if (step === GenerationStep.FreeReferenceImage) {
    const userPrompt = state ? readSupplementalPromptForGeneration(step, state.config, prompt) : prompt;
    const referenceControlPrompt = state ? buildFreeReferenceControlPrompt(state.config) : '';
    return [
      '通用自由参考生图。',
      '第一张图是原图，必须作为主要基础。',
      '如果提供了后续图片，它们均为参考图，用于综合参考风格、材质、色彩、氛围、家具语言、细节和构图意图。',
      referenceControlPrompt,
      '根据用户提示词生成新的自然、协调、完整的效果图。',
      '不要机械拼贴参考图，不要生成拼图、分屏或对比图。',
      '保持画面完整，不要添加文字、水印、边框或 UI。',
      `用户提示词：${userPrompt}`,
    ].join('\n');
  }
  const mode = getSmartPromptMode(step);
  return buildSmartPrompt({
    mode,
    config: state?.config || { prompt },
    userPrompt: state ? readSupplementalPromptForGeneration(step, state.config, prompt) : prompt,
    hasMaterialReferences: Boolean(state?.materialImage?.dataUrl || (state?.materialTextures.length || 0) > 0),
    materialNames: state?.materialTextures.map(texture => texture.name || '').filter(Boolean),
    hasMask: Boolean(state?.maskImage?.dataUrl),
    useFullImageMask: Boolean(state?.useFullImageMask),
    hasFurnitureReference: Boolean(state && state.furnitureReferences.length > 0),
    qualityMode: state?.config.qualityMode,
  });
}

function readSupplementalPromptForGeneration(step: GenerationStep, config: GenerationConfig, fallback = ''): string {
  if (step === GenerationStep.ImagePolish) return '';
  if (step === GenerationStep.FreeReferenceImage) return (config.prompt || config.customPrompt || fallback || '').trim();
  return readSmartPromptUserSupplement(getSmartPromptMode(step), config, fallback);
}

function getSmartPromptMode(step: GenerationStep): SmartPromptMode {
  if (step === GenerationStep.ObjectInsert) return 'object-insert';
  return getGenerationRecordMode(step) as SmartPromptMode;
}

function readObjectReferenceAssetId(state: StepState): string | undefined {
  return state.config.objectInsert?.objectReferenceAssetId
    || state.config.objectReferenceAssetId
    || state.materialImage?.assetId;
}

function readObjectInsertItems(config: GenerationConfig): ObjectInsertItemConfig[] {
  const items = config.objectInsert?.objectItems;
  if (Array.isArray(items) && items.length > 0) {
    return items
      .map((item, index) => ({
        id: item.id || `object-item-${index + 1}`,
        objectType: item.objectType || 'custom',
        objectLabel: item.objectLabel,
        insertElementKind: item.insertElementKind,
        elementType: item.elementType,
        referenceAssetIds: Array.isArray(item.referenceAssetIds)
          ? item.referenceAssetIds.filter((assetId): assetId is string => typeof assetId === 'string' && assetId.trim().length > 0)
          : [],
        placement: item.placement,
        placementPreviewAssetId: item.placementPreviewAssetId,
        placementMaskAssetId: item.placementMaskAssetId,
        objectInsertSurface: item.objectInsertSurface || readObjectInsertSurface(config),
        objectFidelity: item.objectFidelity || readObjectFidelity(config),
        enforceContactShadow: item.enforceContactShadow ?? readObjectInsertBooleanConstraint(config, 'enforceContactShadow'),
        enforceOcclusion: item.enforceOcclusion ?? readObjectInsertBooleanConstraint(config, 'enforceOcclusion'),
        enforcePerspectiveScale: item.enforcePerspectiveScale ?? readObjectInsertBooleanConstraint(config, 'enforcePerspectiveScale'),
        placementMode: item.placementMode,
        placementIntent: item.placementIntent,
        placementConstraintMode: item.placementConstraintMode,
        placementAnchorStrength: item.placementAnchorStrength,
        maxCenterOffsetRatio: item.maxCenterOffsetRatio,
        maxScaleAdjustmentRatio: item.maxScaleAdjustmentRatio,
        maxRotationAdjustmentDeg: item.maxRotationAdjustmentDeg,
        planarSizeLocked: item.planarSizeLocked,
        attachmentMode: item.attachmentMode,
        fusionStrategy: item.fusionStrategy,
        lockPosition: item.lockPosition,
        lockSize: item.lockSize,
        lockAspectRatio: item.lockAspectRatio,
        preserveGraphicContent: item.preserveGraphicContent,
        preserveBackground: item.preserveBackground,
        aiEditableRegion: item.aiEditableRegion,
        coreMaskMode: item.coreMaskMode,
        edgeBandPx: item.edgeBandPx,
        maxMaskExpansionPx: item.maxMaskExpansionPx,
        extraPrompt: item.extraPrompt,
      }))
      .filter(item => item.referenceAssetIds.length > 0 || item.placementPreviewAssetId || item.placementMaskAssetId);
  }

  const referenceAssetIds = [
    ...(config.objectInsert?.objectReferenceAssetIds || []),
    config.objectInsert?.objectReferenceAssetId,
    config.objectReferenceAssetId,
  ].filter((assetId): assetId is string => typeof assetId === 'string' && assetId.trim().length > 0);
  if (referenceAssetIds.length === 0) return [];
  return [{
    id: 'legacy-object-1',
    objectType: readObjectInsertType(config),
    objectLabel: '对象 1',
    insertElementKind: config.objectInsert?.insertElementKind || config.insertElementKind,
    elementType: config.objectInsert?.insertElementKind || config.insertElementKind,
    referenceAssetIds,
    placement: config.objectInsert?.placement || config.objectPlacement,
    placementPreviewAssetId: config.objectInsert?.previewAssetId || config.objectInsert?.guideAssetId || config.placementPreviewAssetId || config.placementGuideAssetId,
    placementMaskAssetId: config.objectInsert?.maskAssetId || config.placementMaskAssetId || config.maskAssetId,
    objectInsertSurface: readObjectInsertSurface(config),
    objectFidelity: readObjectFidelity(config),
    enforceContactShadow: readObjectInsertBooleanConstraint(config, 'enforceContactShadow'),
    enforceOcclusion: readObjectInsertBooleanConstraint(config, 'enforceOcclusion'),
    enforcePerspectiveScale: readObjectInsertBooleanConstraint(config, 'enforcePerspectiveScale'),
    placementMode: config.objectInsert?.placementMode || config.placementMode,
    placementIntent: config.objectInsert?.placementIntent || config.placementIntent,
    placementConstraintMode: config.objectInsert?.placementConstraintMode || config.placementConstraintMode,
    placementAnchorStrength: config.objectInsert?.placementAnchorStrength || config.placementAnchorStrength,
    maxCenterOffsetRatio: config.objectInsert?.maxCenterOffsetRatio || config.maxCenterOffsetRatio,
    maxScaleAdjustmentRatio: config.objectInsert?.maxScaleAdjustmentRatio || config.maxScaleAdjustmentRatio,
    maxRotationAdjustmentDeg: config.objectInsert?.maxRotationAdjustmentDeg || config.maxRotationAdjustmentDeg,
    attachmentMode: config.objectInsert?.attachmentMode,
    fusionStrategy: config.objectInsert?.fusionStrategy,
    lockPosition: config.objectInsert?.lockPosition,
    lockSize: config.objectInsert?.lockSize,
    lockAspectRatio: config.objectInsert?.lockAspectRatio,
    preserveGraphicContent: config.objectInsert?.preserveGraphicContent,
    preserveBackground: config.objectInsert?.preserveBackground,
    aiEditableRegion: config.objectInsert?.aiEditableRegion,
    coreMaskMode: config.objectInsert?.coreMaskMode,
    edgeBandPx: config.objectInsert?.edgeBandPx,
    maxMaskExpansionPx: config.objectInsert?.maxMaskExpansionPx,
    extraPrompt: config.objectInsert?.extraPrompt || config.objectInsertExtraPrompt || config.customPrompt,
  }];
}

function readObjectInsertPreviewAssetId(config: GenerationConfig): string | undefined {
  return config.objectInsert?.guideAssetId || config.objectInsert?.previewAssetId || config.placementGuideAssetId || config.placementPreviewAssetId;
}

function readObjectInsertMaskAssetId(config: GenerationConfig): string | undefined {
  return config.objectInsert?.maskAssetId || config.placementMaskAssetId || config.maskAssetId;
}

function readObjectInsertPlacement(config: GenerationConfig) {
  return config.objectInsert?.placement || config.objectPlacement;
}

function readObjectInsertDebugMode(config: GenerationConfig): ObjectInsertDebugMode {
  const mode = config.objectInsert?.debugMode || config.objectInsertDebugMode;
  return mode === 'source_prompt'
    || mode === 'source_object'
    || mode === 'source_object_mask'
    || mode === 'source_object_preview'
    || mode === 'source_placement_preview'
    ? mode
    : 'full';
}

function readObjectInsertPositionConstraintStrength(config: GenerationConfig): ObjectInsertPositionConstraintStrength {
  const value = config.objectInsert?.positionConstraintStrength || config.positionConstraintStrength;
  return value === 'low' || value === 'medium' || value === 'high' ? value : 'high';
}

function readObjectInsertPlacementMode(config: GenerationConfig): ObjectInsertPlacementMode {
  const value = config.objectInsert?.placementMode || config.placementMode;
  return value === 'strict' || value === 'natural' ? value : 'natural';
}

function readObjectInsertPlacementIntent(config: GenerationConfig): string {
  return (config.objectInsert?.placementIntent || config.placementIntent || '').trim();
}

function readObjectInsertHarmonyPriority(config: GenerationConfig): ObjectInsertHarmonyPriority {
  const value = config.objectInsert?.harmonyPriority || config.harmonyPriority;
  return value === 'style' || value === 'balance' || value === 'layout' ? value : 'layout';
}

function readObjectInsertFusionPreference(config: GenerationConfig): 'conservative' | 'balanced' | 'design' {
  const value = config.objectInsert?.fusionPreference || config.objectInsertFusionPreference;
  return value === 'conservative' || value === 'design' || value === 'balanced' ? value : 'balanced';
}

function readObjectInsertCandidateCount(config: GenerationConfig): 1 | 2 | 3 {
  return config.batchCount === 2 || config.batchCount === 3 ? config.batchCount : 1;
}

const objectInsertCandidateStrategyPrompts: Record<ObjectInsertCandidateStrategy, string> = {
  'strict-placement': 'Candidate strategy: strict-placement. Follow the user placement guide closely; minimize position, scale, and rotation deviation.',
  'natural-fit': 'Candidate strategy: natural-fit. Slightly adjust position, scale, and perspective for a natural scene fit while respecting the guide.',
  'object-fidelity': 'Candidate strategy: object-fidelity. Prioritize preserving the reference object shape, material, color, and identity.',
  'scene-harmony': 'Candidate strategy: scene-harmony. Prioritize lighting, shadow, perspective, occlusion, and atmospheric harmony with the scene.',
};

function readObjectInsertCandidateStrategy(config: GenerationConfig): ObjectInsertCandidateStrategy {
  const value = config.objectInsert?.objectInsertCandidateStrategy || config.objectInsertCandidateStrategy;
  return value === 'strict-placement' || value === 'object-fidelity' || value === 'scene-harmony' || value === 'natural-fit'
    ? value
    : 'natural-fit';
}

function resolveObjectInsertCandidateStrategies(config: GenerationConfig, count: 1 | 2 | 3): ObjectInsertCandidateStrategy[] {
  const preferred = readObjectInsertCandidateStrategy(config);
  const configured = [
    ...(Array.isArray(config.objectInsertCandidateStrategies) ? config.objectInsertCandidateStrategies : []),
    ...(Array.isArray(config.objectInsert?.objectInsertCandidateStrategies) ? config.objectInsert.objectInsertCandidateStrategies : []),
  ].filter((value): value is ObjectInsertCandidateStrategy => (
    value === 'strict-placement' || value === 'natural-fit' || value === 'object-fidelity' || value === 'scene-harmony'
  ));
  const merged = Array.from(new Set<ObjectInsertCandidateStrategy>([
    ...configured,
    preferred,
    'natural-fit',
    'strict-placement',
    'object-fidelity',
    'scene-harmony',
  ]));
  return merged.slice(0, count);
}

function buildObjectInsertCandidatePromptHints(strategies: ObjectInsertCandidateStrategy[]): string[] {
  return strategies.map(strategy => objectInsertCandidateStrategyPrompts[strategy]);
}

function readObjectInsertAutoAdjust(
  config: GenerationConfig,
  key: 'allowAutoAdjustPosition' | 'allowAutoAdjustRotation' | 'allowAutoAdjustScale',
): boolean {
  const value = config.objectInsert?.[key] ?? config[key];
  return value === undefined ? true : value !== false;
}

function readObjectInsertType(config: GenerationConfig): string {
  const value = config.objectInsert?.objectType || config.objectType;
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : 'custom';
}

function readObjectInsertSurface(config: GenerationConfig): ObjectInsertSurface {
  const value = config.objectInsert?.objectInsertSurface || config.objectInsertSurface;
  return value === 'floor'
    || value === 'wall'
    || value === 'ceiling'
    || value === 'tabletop'
    || value === 'outdoor-ground'
    || value === 'auto'
    ? value
    : 'auto';
}

function readObjectFidelity(config: GenerationConfig): ObjectFidelity {
  const value = config.objectInsert?.objectFidelity || config.objectFidelity;
  return value === 'strict' || value === 'balanced' || value === 'loose' ? value : 'balanced';
}

function readObjectInsertBooleanConstraint(
  config: GenerationConfig,
  key: 'enforceContactShadow' | 'enforceOcclusion' | 'enforcePerspectiveScale',
): boolean {
  const value = config.objectInsert?.[key] ?? config[key];
  return value === undefined ? true : value !== false;
}

function objectInsertIncludesObject(mode: ObjectInsertDebugMode): boolean {
  if (mode === 'source_placement_preview') return false;
  return mode !== 'source_prompt';
}

function objectInsertIncludesPreview(mode: ObjectInsertDebugMode): boolean {
  if (mode === 'source_placement_preview') return true;
  return mode === 'full' || mode === 'source_object_preview';
}

function objectInsertIncludesMask(mode: ObjectInsertDebugMode): boolean {
  return mode === 'full' || mode === 'source_object_mask';
}

function buildObjectInsertInputAssetIds(
  items: ObjectInsertItemConfig[],
  needsObject: boolean,
  needsPreview: boolean,
  needsMask: boolean,
): string[] {
  const references = needsObject
    ? items.flatMap(item => item.referenceAssetIds)
    : [];
  const placementControls = items.flatMap(item => [
    needsPreview ? item.placementPreviewAssetId : undefined,
    needsMask ? item.placementMaskAssetId : undefined,
  ]);
  return [
    ...references,
    ...Array.from(new Set(placementControls.filter((assetId): assetId is string => Boolean(assetId)))),
  ];
}

function buildObjectInsertInputOrder(
  items: ObjectInsertItemConfig[],
  needsObject: boolean,
  needsPreview: boolean,
  needsMask: boolean,
): Array<Record<string, unknown>> {
  let imageIndex = 2;
  const orders = items.map((item, itemIndex) => ({
    itemIndex,
    id: item.id,
    objectType: item.objectType,
    objectLabel: item.objectLabel,
    insertElementKind: item.insertElementKind,
    elementType: item.elementType || item.insertElementKind,
    referenceImageIndexes: needsObject ? item.referenceAssetIds.map(() => imageIndex++) : [],
    placementMode: item.placementMode,
    placement: item.placement,
    planarSizeLocked: item.planarSizeLocked,
    attachmentMode: item.attachmentMode,
    fusionStrategy: item.fusionStrategy,
    lockPosition: item.lockPosition,
    lockSize: item.lockSize,
    lockAspectRatio: item.lockAspectRatio,
    preserveGraphicContent: item.preserveGraphicContent,
    preserveBackground: item.preserveBackground,
    aiEditableRegion: item.aiEditableRegion,
    coreMaskMode: item.coreMaskMode,
    edgeBandPx: item.edgeBandPx,
    maxMaskExpansionPx: item.maxMaskExpansionPx,
    placementIntent: item.placementIntent,
    extraPrompt: item.extraPrompt,
  }));
  const controlIndexes = new Map<string, number>();
  const readControlIndex = (assetId: string | undefined): number | undefined => {
    if (!assetId) return undefined;
    const existing = controlIndexes.get(assetId);
    if (existing) return existing;
    const next = imageIndex++;
    controlIndexes.set(assetId, next);
    return next;
  };
  return orders.map((order, itemIndex) => {
    const item = items[itemIndex];
    return {
      ...order,
      placementGuideImageIndex: needsPreview ? readControlIndex(item.placementPreviewAssetId) : undefined,
      placementMaskImageIndex: needsMask ? readControlIndex(item.placementMaskAssetId) : undefined,
    };
  });
}

function buildTargetSizeConfig(
  image: UploadedImage,
  step: GenerationStep,
  config: GenerationConfig,
): Pick<GenerationConfig, 'sourceImageWidth' | 'sourceImageHeight' | 'targetWidth' | 'targetHeight' | 'targetAspectRatio'> {
  if (!image.width || !image.height) {
    if (step === GenerationStep.ImagePolish) {
      const requestedAspectRatio = normalizeImagePolishAspectRatio(config.aspectRatio);
      return requestedAspectRatio === 'source' ? {} : { targetAspectRatio: requestedAspectRatio };
    }
    return isStandardImageOutputStep(step)
      ? { targetWidth: 2048, targetHeight: 1152, targetAspectRatio: '16:9' }
      : {};
  }

  if (step === GenerationStep.ImagePolish) {
    const target = resolveImagePolishTargetDimensions(image.width, image.height, config.aspectRatio);
    return {
      sourceImageWidth: image.width,
      sourceImageHeight: image.height,
      targetWidth: target.targetWidth,
      targetHeight: target.targetHeight,
      targetAspectRatio: target.targetAspectRatio,
    };
  }

  if (isStandardImageOutputStep(step)) {
    return {
      sourceImageWidth: image.width,
      sourceImageHeight: image.height,
      targetWidth: 2048,
      targetHeight: 1152,
      targetAspectRatio: '16:9',
    };
  }
  return {
    sourceImageWidth: image.width,
    sourceImageHeight: image.height,
    targetWidth: image.width,
    targetHeight: image.height,
    targetAspectRatio: getAspectRatioString(image.width, image.height),
  };
}

function buildFreeReferenceTargetSizeConfig(config: GenerationConfig, sourceImage?: UploadedImage | null): Pick<GenerationConfig, 'targetWidth' | 'targetHeight' | 'targetAspectRatio'> {
  const resolution = config.freeReferenceResolution === 1536 || config.freeReferenceResolution === 2048
    ? config.freeReferenceResolution
    : 1024;
  const target = buildFreeReferenceTargetSize(resolution, config.freeReferenceAspectRatio || 'source', sourceImage);
  return {
    targetWidth: target.width,
    targetHeight: target.height,
    targetAspectRatio: target.aspectRatio,
  };
}

function isStandardImageOutputStep(step: GenerationStep): boolean {
  return step === GenerationStep.FloorplanTo3D
    || step === GenerationStep.StyleRender
    || step === GenerationStep.LocalInpainting
    || step === GenerationStep.DesignVariants
    || step === GenerationStep.PlanColorize
    || step === GenerationStep.MaterialReplace
    || step === GenerationStep.ObjectInsert
    || step === GenerationStep.FreeReferenceImage;
}

function getAspectRatioString(width: number, height: number): string {
  const ratio = width / height;
  if (Math.abs(ratio - 2) <= 0.08) return '2:1';
  const candidates = [
    { value: '1:1', ratio: 1 },
    { value: '4:3', ratio: 4 / 3 },
    { value: '3:4', ratio: 3 / 4 },
    { value: '16:9', ratio: 16 / 9 },
    { value: '9:16', ratio: 9 / 16 },
  ];
  const best = candidates.reduce((currentBest, candidate) => (
    Math.abs(candidate.ratio - ratio) < Math.abs(currentBest.ratio - ratio) ? candidate : currentBest
  ));
  return Math.abs(best.ratio - ratio) <= 0.08 ? best.value : 'auto';
}

function buildConfigForGeneration(step: GenerationStep, config: GenerationConfig): GenerationConfig {
  if (step === GenerationStep.ImagePolish) {
    const imagePolishMode = resolveImagePolishMode(config.imagePolishMode, config.enhanceMaterials === true);
    const imagePolishControls = resolveImagePolishControls(config.imagePolishControls, imagePolishMode);
    const imagePolishOptions = resolveImagePolishOptions(config);
    const imagePolishAspectRatio = normalizeImagePolishAspectRatio(config.aspectRatio);
    const enhanceMaterials = isImagePolishMaterializationMode(imagePolishMode);
    return {
      ...config,
      prompt: '',
      negativePrompt: '',
      generationStep: 'image_polish',
      featureKey: 'image_polish',
      featureName: '质感提升',
      enhanceMaterials,
      imagePolishMode,
      imagePolishControls,
      addPeople: imagePolishOptions.addPeople,
      peopleLevel: imagePolishOptions.peopleLevel,
      addPlants: imagePolishOptions.addPlants,
      plantLevel: imagePolishOptions.plantLevel,
      preserveStrictness: imagePolishOptions.preserveStrictness,
      promptMode: enhanceMaterials ? 'materialization' : imagePolishMode === 'standard' ? 'standard_polish' : 'conservative_polish',
      qualityMode: config.qualityMode || 'balanced',
      batchCount: 1,
      targetCount: 1,
      strength: enhanceMaterials ? 'balanced' : 'weak',
      changeStrength: enhanceMaterials ? 'medium' : 'weak',
      styleStrength: enhanceMaterials ? 'medium' : 'low',
      preserveStructure: true,
      preserveCamera: true,
      preserveColor: imagePolishControls.colorPreservation !== 'off',
      preserveMaterialAppearance: imagePolishMode === 'conservative',
      preserveGeometry: true,
      aspectRatio: imagePolishAspectRatio,
      keepOriginalAspectRatio: imagePolishAspectRatio === 'source',
      materialTextureAssetIds: [],
      materialReferenceAssetIds: [],
      furnitureReferenceAssetIds: [],
      customPrompt: '',
    };
  }
  if (step !== GenerationStep.FloorplanTo3D) {
    if (step === GenerationStep.FreeReferenceImage) {
      return {
        ...config,
        targetAspectRatio: config.targetAspectRatio,
        apiyiAspectRatio: config.freeReferenceAspectRatio === 'source' ? undefined : config.freeReferenceAspectRatio,
        batchCount: readFreeReferenceCandidateCount(config),
      };
    }
    if (step === GenerationStep.PanoramaQuickRender) {
      const panoramaSize = config.panoramaQuality === 'standard'
        ? { width: 2048, height: 1024 }
        : { width: 4096, height: 2048 };
      return {
        ...config,
        qualityMode: 'high',
        panoramaQuality: config.panoramaQuality || 'high',
        targetWidth: config.targetWidth || panoramaSize.width,
        targetHeight: config.targetHeight || panoramaSize.height,
        targetAspectRatio: config.targetAspectRatio || '2:1',
        aspectRatio: '2:1',
        apiyiAspectRatio: '2:1',
        taskType: 'panorama-generation',
        panoramaTaskType: 'panorama-generation',
      };
    }
    return isStandardImageOutputStep(step)
      ? {
          ...config,
          targetAspectRatio: '16:9',
          apiyiAspectRatio: '16:9',
        }
      : config;
  }

  const { style: _style, ...floorplanConfig } = config;
  return {
    ...floorplanConfig,
    targetAspectRatio: '16:9',
    apiyiAspectRatio: '16:9',
  };
}

function buildMaterialReplaceRequestConfig(
  config: GenerationConfig,
  input: {
    selectionMode: SelectionMode;
    editingScope: MaterialReplacementEditingScope | undefined;
    replacementStrategy: GenerationConfig['replacementStrategy'];
    replacementTarget: GenerationConfig['replacementTarget'] | null;
    materialReplacementMode: MaterialReplacementMode;
    replacementScope: MaterialReplacementTargetScope;
    confirmedSelectionMask: boolean | undefined;
    includeObjectTarget: boolean;
  },
): GenerationConfig {
  const {
    editMode: _editMode,
    maskSelectionMode: _maskSelectionMode,
    maskWorkflowMode: _maskWorkflowMode,
    maskWorkflowActive: _maskWorkflowActive,
    smartSelectionStatus: _smartSelectionStatus,
    smartSelectionConfirmed: _smartSelectionConfirmed,
    smartMaskConfirmed: _smartMaskConfirmed,
    smartMaskIsRefining: _smartMaskIsRefining,
    smartMaskStage: _smartMaskStage,
    smartMaskDetectedObject: _smartMaskDetectedObject,
    smartMaskConfidence: _smartMaskConfidence,
    smartMaskRefinementMethod: _smartMaskRefinementMethod,
    confirmedSmartMaskAssetId: _confirmedSmartMaskAssetId,
    ...cleanConfig
  } = config;

  return {
    ...cleanConfig,
    selectionMode: input.selectionMode,
    editingScope: input.editingScope,
    replacementStrategy: input.replacementStrategy,
    materialReplacementMode: input.materialReplacementMode,
    materialReplaceMode: input.materialReplacementMode,
    replacementScope: input.replacementScope,
    replacementTarget: input.selectionMode === 'semantic-auto' && input.includeObjectTarget ? input.replacementTarget || config.replacementTarget : undefined,
    targetObjectCategory: input.selectionMode === 'semantic-auto' && input.includeObjectTarget ? config.targetObjectCategory || config.targetObjectType : undefined,
    targetObjectType: input.selectionMode === 'semantic-auto' && input.includeObjectTarget ? config.targetObjectCategory || config.targetObjectType : undefined,
    confirmedSelectionMask: input.selectionMode === 'smart-select' ? input.confirmedSelectionMask === true : undefined,
    preserveUnmaskedArea: true,
  };
}

function readMaterialReplaceTargetMode(
  config: GenerationConfig,
  selectionMode: SelectionMode,
): MaterialReplacementMode {
  const rawConfig = config as unknown as Record<string, unknown>;
  const mode = rawConfig.materialReplacementMode || rawConfig.materialReplaceMode;
  if (mode === 'object-category' || mode === 'material-category' || mode === 'smart-select') return mode;
  if (mode === 'object-target') return 'object-category';
  if (mode === 'smart-selection') return 'smart-select';
  return selectionMode === 'smart-select' ? 'smart-select' : 'object-category';
}

function readMaterialReplacementTargetScope(
  config: GenerationConfig,
  mode: MaterialReplacementMode,
  selectionMode: SelectionMode,
): MaterialReplacementTargetScope {
  const rawConfig = config as unknown as Record<string, unknown>;
  const scope = rawConfig.replacementScope;
  if (scope === 'all-scene' || scope === 'selected-region' || scope === 'current-object') return scope;
  if (scope === 'all_scene') return 'all-scene';
  if (scope === 'selected_region') return 'selected-region';
  if (scope === 'current_object') return 'current-object';
  if (mode === 'material-category') return selectionMode === 'smart-select' ? 'selected-region' : 'all-scene';
  if (mode === 'object-category') return rawConfig.materialReplacementMode === 'object-category' || rawConfig.materialReplaceMode === 'object-category' ? 'current-object' : 'all-scene';
  return 'selected-region';
}

function forceSingleOutputConfig(config: GenerationConfig): GenerationConfig {
  return { ...config, batchCount: 1 };
}

function resolveVariantStyles(config: GenerationConfig) {
  const batchCount = readDesignVariantCount(config.batchCount);
  return assignDesignVariantStylePresets(batchCount, config.variantStyles).map(preset => preset.id);
}

function resolveVariantNames(config: GenerationConfig) {
  const batchCount = readDesignVariantCount(config.batchCount);
  const names = Array.isArray(config.variantNames) ? [...config.variantNames] : [];
  return Array.from({ length: batchCount }, (_, index) => names[index] || readVariantLabel(index));
}

function resolveVariantLocks(config: GenerationConfig) {
  const allowed = ['structure', 'space-layout', 'fixed-hard-decoration', 'camera', 'walls-openings', 'fixed-furniture', 'floor-material', 'ceiling', 'main-color'];
  const locks = Array.isArray(config.variantLocks) ? config.variantLocks : ['structure', 'space-layout', 'fixed-hard-decoration', 'camera'];
  return locks.filter((lock): lock is NonNullable<GenerationConfig['variantLocks']>[number] => allowed.includes(lock));
}

function resolveVariantStrategyNotes(config: GenerationConfig) {
  const batchCount = readDesignVariantCount(config.batchCount);
  const notes = Array.isArray(config.variantStrategyNotes) ? config.variantStrategyNotes : [];
  return Array.from({ length: batchCount }, (_, index) => notes[index] || '');
}

function readDesignVariantRetryIndex(config: GenerationConfig): number | undefined {
  const raw = typeof config.targetVariantIndex === 'number'
    ? config.targetVariantIndex
    : typeof config.retryVariantIndex === 'number'
      ? config.retryVariantIndex
      : undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  const index = Math.floor(raw);
  return index >= 0 && index <= 7 ? index : undefined;
}

function mergeRetriedDesignVariantResults(
  previousResults: GenerationResultOption[],
  retryResults: GenerationResultOption[],
  retryVariantIndex: number | undefined,
): GenerationResultOption[] {
  if (typeof retryVariantIndex !== 'number' || retryResults.length === 0) return retryResults;
  const normalizedRetryResults = retryResults.map((result, index) => ({
    ...result,
    isSelected: index === 0,
    variantIndex: retryVariantIndex,
    variantCode: result.variantCode || readVariantCode(retryVariantIndex),
    variantLabel: result.variantLabel || readVariantLabel(retryVariantIndex),
  }));
  const merged = previousResults
    .filter(result => result.variantIndex !== retryVariantIndex)
    .map(result => ({ ...result, isSelected: false }));
  merged.push(...normalizedRetryResults);
  return merged.sort((a, b) => (a.variantIndex ?? 999) - (b.variantIndex ?? 999));
}

function readFreeReferenceReferences(config: GenerationConfig, assetIds: string[]): FreeReferenceReference[] {
  const allowedRoles = ['style', 'material', 'furniture', 'lighting', 'composition', 'color', 'detail'] as const;
  const allowedStrengths = ['low', 'medium', 'high'] as const;
  const configured = Array.isArray(config.freeReferenceReferences) ? config.freeReferenceReferences : [];
  return assetIds.map(assetId => {
    const matched = configured.find(item => item.assetId === assetId);
    return {
      assetId,
      role: allowedRoles.find(role => role === matched?.role) || 'style',
      strength: allowedStrengths.find(strength => strength === matched?.strength) || 'medium',
      weight: typeof matched?.weight === 'number' ? Math.max(0, Math.min(100, matched.weight)) : undefined,
      crop: readNormalizedFreeReferenceCrop(matched?.crop),
      focusArea: matched?.focusArea,
      focusDescription: typeof matched?.focusDescription === 'string' ? matched.focusDescription.slice(0, 160) : undefined,
    };
  });
}

function buildFreeReferenceControlPrompt(config: GenerationConfig): string {
  const references = Array.isArray(config.freeReferenceReferences) ? config.freeReferenceReferences : [];
  return compileFreeReferenceControlPrompt(
    references,
    config.freeReferenceStructureControl || 'balanced',
    config.freeReferenceStylePromptHint,
  );
}

function readFreeReferenceCandidateCount(config: GenerationConfig): 1 | 2 | 4 {
  const value = config.freeReferenceCandidateCount ?? config.batchCount;
  return value === 2 || value === 4 ? value : 1;
}

function readMaterialCandidateCount(config: GenerationConfig): 1 | 2 | 3 | 4 {
  const value = config.materialCandidateCount ?? config.batchCount;
  return value === 2 || value === 3 || value === 4 ? value : 1;
}

function readNormalizedFreeReferenceCrop(value: unknown): FreeReferenceReference['crop'] {
  if (!value || typeof value !== 'object') return undefined;
  const crop = value as Record<string, unknown>;
  const x = typeof crop.x === 'number' ? crop.x : 0;
  const y = typeof crop.y === 'number' ? crop.y : 0;
  const width = typeof crop.width === 'number' ? crop.width : 1;
  const height = typeof crop.height === 'number' ? crop.height : 1;
  return { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)), width: Math.max(0.05, Math.min(1 - x, width)), height: Math.max(0.05, Math.min(1 - y, height)) };
}

function readVariantLabel(index: number): string {
  return `方案 ${String.fromCharCode(65 + index)}`;
}

function readVariantCode(index: number): string {
  return String.fromCharCode(65 + index);
}

function createBatchGroupId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function readVariantStyle(style: string | undefined): VariantStyleKey | undefined {
  if (!style) return undefined;
  return isDesignVariantStylePresetId(style) ? style : normalizeLegacyStyleId(style);
}

function readMetadataString(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function readMetadataVariableKeys(metadata: Record<string, unknown> | undefined, key: string): DesignVariantVariableKey[] {
  const value = metadata?.[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is DesignVariantVariableKey => typeof item === 'string' && designVariantVariableKeys.has(item as DesignVariantVariableKey));
}

function readMetadataVariableValues(metadata: Record<string, unknown> | undefined, key: string): DesignVariantVariableValues | undefined {
  const value = metadata?.[key];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const output: DesignVariantVariableValues = {};
  for (const [candidateKey, candidateValue] of Object.entries(value)) {
    if (designVariantVariableKeys.has(candidateKey as DesignVariantVariableKey) && typeof candidateValue === 'string') {
      output[candidateKey as DesignVariantVariableKey] = candidateValue;
    }
  }
  return output;
}

function readDesignVariantMatrixBatchCount(config: GenerationConfig): DesignVariantBatchCount {
  if (config.batchCount === 1 || config.batchCount === 2 || config.batchCount === 4 || config.batchCount === 6 || config.batchCount === 8) return config.batchCount;
  const matrixLength = Array.isArray(config.variantMatrix) ? config.variantMatrix.length : 0;
  return matrixLength >= 8 ? 8 : matrixLength >= 6 ? 6 : matrixLength >= 4 ? 4 : matrixLength >= 2 ? 2 : 1;
}

function readMetadataNumber(metadata: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = metadata?.[key];
  return typeof value === 'number' ? value : undefined;
}

async function materializeNormalizedResultImages(
  normalizedJob: ReturnType<typeof normalizeGenerationJobResult>,
  job: Awaited<ReturnType<typeof getGenerationJob>>,
): Promise<GenerationResultOption[]> {
  if (normalizedJob.resultImages.length > 0) return normalizedJob.resultImages;

  const outputAssetIds = normalizedJob.outputAssetIds.length > 0
    ? normalizedJob.outputAssetIds
    : job.outputAssetId ? [job.outputAssetId] : [];

  const assets: Array<GenerationResultOption | null> = await Promise.all(outputAssetIds.map(async (assetId, index) => {
    try {
      const asset = await getImageAsset(assetId);
      return {
        id: `${job.id}:asset:${asset.id}`,
        imageUrl: asset.url,
        assetId: asset.id,
        isSelected: index === 0,
        isFavorite: false,
        createdAt: job.finishedAt || job.updatedAt,
      } satisfies GenerationResultOption;
    } catch (error) {
      if (import.meta.env.DEV) {
        console.debug('[GenerationRunner] failed to materialize output asset', {
          jobId: job.id,
          assetId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return null;
    }
  }));

  return assets.filter((asset): asset is GenerationResultOption => Boolean(asset));
}

async function refreshProjectGenerationRecords(projectId: string): Promise<void> {
  try {
    const records = await listProjectGenerations(projectId);
    if (import.meta.env.DEV) {
      console.debug('[GenerationRunner] refreshed project generation records', {
        projectId,
        recordCount: records.length,
      });
    }
  } catch (error) {
    if (import.meta.env.DEV) {
      console.debug('[GenerationRunner] failed to refresh project generation records', {
        projectId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function toAsyncGenerationStatus(status: ReturnType<typeof normalizeGenerationJobResult>['status']): StepState['generationJobStatus'] {
  if (status === 'queued' || status === 'running' || status === 'succeeded' || status === 'failed' || status === 'cancelled' || status === 'timeout') {
    return status;
  }
  return null;
}

function logGenerationJobPollDebug(
  jobId: string,
  job: unknown,
  normalizedJob: ReturnType<typeof normalizeGenerationJobResult>,
  stopPolling: boolean,
): void {
  if (!import.meta.env.DEV) return;
  console.debug('[GenerationRunner] poll generation job', {
    jobId,
    rawStatus: isRecord(job) ? job.status : undefined,
    normalizedStatus: normalizedJob.status,
    resultFields: readGenerationJobDebugResultFields(job),
    normalizedResultImages: normalizedJob.resultImages.map(result => ({
      id: result.id,
      imageUrl: result.imageUrl,
      assetId: result.assetId,
    })),
    outputAssetIds: normalizedJob.outputAssetIds,
    stopPolling,
  });
}

function readGenerationJobDebugResultFields(job: unknown): Record<string, unknown> {
  if (!isRecord(job)) return {};
  return {
    resultUrl: job.resultUrl,
    outputUrl: job.outputUrl,
    imageUrl: job.imageUrl,
    outputImageUrl: job.outputImageUrl,
    outputAssetUrl: job.outputAssetUrl,
    outputAssetId: job.outputAssetId,
    outputAssetIds: job.outputAssetIds,
    result: summarizeDebugResult(job.result),
    results: Array.isArray(job.results) ? job.results.map(summarizeDebugResult) : undefined,
    records: Array.isArray(job.records) ? job.records.map(summarizeDebugResult) : undefined,
  };
}

function summarizeDebugResult(value: unknown): Record<string, unknown> | unknown {
  if (!isRecord(value)) return value;
  const asset = isRecord(value.asset) ? value.asset : null;
  return {
    id: value.id,
    url: value.url,
    imageUrl: value.imageUrl,
    outputUrl: value.outputUrl,
    outputImageUrl: value.outputImageUrl,
    assetId: value.assetId,
    assetUrl: asset?.url,
  };
}

function readConfigStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
}

function readVariantStyleLabel(style: string | undefined): string | undefined {
  if (!style) return undefined;
  return readDesignVariantStylePresetName(style);
}

function readHistoryStyle(step: GenerationStep, config: GenerationConfig): string {
  if (step === GenerationStep.ImagePolish) {
    return isImagePolishMaterializationMode(resolveImagePolishMode(config.imagePolishMode, config.enhanceMaterials === true))
      ? '质感提升（白模材质化）'
      : '质感提升（保守提质）';
  }
  if (step === GenerationStep.FloorplanTo3D) return '彩平表达';
  if (step === GenerationStep.PlanColorize) return config.template || '图纸智能表达';
  if (step === GenerationStep.ModelSnapshotRender) return config.renderStyle || config.style || '白模快渲';
  if (step === GenerationStep.ObjectInsert) return config.style || '元素植入';
  if (step === GenerationStep.FreeReferenceImage) return config.style || '自由参考生图';
  return config.style || '未设置风格';
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getGenerationJobPollDelayMs(elapsedMs: number): number {
  if (elapsedMs < 10_000) return 1_000;
  if (elapsedMs < 120_000) return 2_500;
  return 5_000;
}

function readJobPhaseLabel(phase: string | undefined, status: string): string {
  if (phase === 'prepare-input') return '准备输入中';
  if (phase === 'provider-request') return '正在调用 AI 生成';
  if (phase === 'postprocess') return '正在后处理图片';
  if (phase === 'save-result') return '正在保存结果';
  if (phase === 'succeeded') return '已完成';
  if (phase === 'failed') return '生成失败';
  if (phase === 'cancelled') return '已取消';
  return status;
}

function parseGenerationProvider(value: string): GenerationProvider | null {
  if (value === 'mock'
    || value === 'gemini'
    || value === 'grsai-banana2'
    || value === 'grsai-nano-banana'
    || value === 'apiyi'
    || value === 'apiyi-nano-banana2-edit') {
    return value;
  }

  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function ensureUploadedInputImageAsset(image: UploadedImage, basename: string): Promise<UploadedImage> {
  if (image.assetId) return image;
  const file = image.dataUrl.startsWith('data:')
    ? dataUrlToFile(image.dataUrl, basename)
    : await imageUrlToFile(image.url || image.dataUrl, basename, image.type);
  const asset = await uploadImageAsset(file, file.name);
  return {
    ...image,
    url: asset.url,
    assetId: asset.id,
  };
}

async function imageUrlToFile(imageUrl: string, basename: string, fallbackMimeType?: string): Promise<File> {
  const response = await fetch(imageUrl);
  if (!response.ok) {
    throw new Error('来源结果图下载失败，请重新上传图片后再生成。');
  }
  const blob = await response.blob();
  const mimeType = blob.type || fallbackMimeType || 'image/png';
  const extension = getImageExtension(mimeType);
  return new File([blob], `${basename}.${extension}`, { type: mimeType });
}

function dataUrlToFile(dataUrl: string, basename: string): File {
  const [header, encoded] = dataUrl.split(',');
  const mimeType = /^data:([^;,]+)/u.exec(header || '')?.[1] || 'image/png';
  const extension = getImageExtension(mimeType);
  const binary = window.atob(encoded || '');
  const bytes = new Uint8Array(binary.length);

  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }

  return new File([bytes], `${basename}.${extension}`, { type: mimeType });
}

function getImageExtension(mimeType: string): string {
  if (mimeType === 'image/png') return 'png';
  if (mimeType === 'image/jpeg') return 'jpg';
  if (mimeType === 'image/webp') return 'webp';
  return 'png';
}

function isLegacyGenerationFallbackEnabled(): boolean {
  return import.meta.env.DEV && import.meta.env.VITE_ENABLE_LEGACY_GENERATION_FALLBACK === 'true';
}

