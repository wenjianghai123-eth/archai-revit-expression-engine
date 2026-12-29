import { randomUUID } from 'node:crypto';
import { access, copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BlenderCliError, isBlenderStartupUnavailable, normalizeBlenderBin, runBlender, summarizeOutput } from './blenderCli';
import { createStoredFilename, fileStorageProvider, uploadsDir } from './fileStorage';
import { materializeModelInput } from './modelConversionService';
import { getModelAsset, updateModelAsset, ModelAsset, ModelOptimizationMetadata } from './storage';

export interface ModelOptimizationConfig {
  enabled: boolean;
  thresholdBytes: number;
  targetFaces: number;
  maxTextureSize: number;
  imageQuality: number;
  dracoLevel: number;
  concurrency: number;
  blenderBin: string;
  timeoutMs: number;
}

export interface BlenderOptimizationMetrics {
  inputBytes?: number;
  outputBytes?: number;
  originalFaces?: number;
  optimizedFaces?: number;
  originalVertices?: number;
  optimizedVertices?: number;
  originalMeshCount?: number;
  optimizedMeshCount?: number;
  materialCount?: number;
  textureCount?: number;
  resizedTextureCount?: number;
  removedMissingImages?: number;
  dracoCompressed?: boolean;
  imageFormat?: string;
  durationMs?: number;
}

export type ModelOptimizationRunner = (input: {
  asset: ModelAsset;
  inputPath: string;
  outputPath: string;
  config: ModelOptimizationConfig;
}) => Promise<{ metrics?: BlenderOptimizationMetrics | null }>;

let customOptimizationRunner: ModelOptimizationRunner | null = null;
const pendingQueue: string[] = [];
const queuedAssetIds = new Set<string>();
const activeAssetIds = new Set<string>();

export function setModelOptimizationRunnerForTests(runner: ModelOptimizationRunner | null): void {
  customOptimizationRunner = runner;
}

export function getModelOptimizationQueueStatus(): {
  enabled: boolean;
  concurrency: number;
  activeCount: number;
  queuedCount: number;
} {
  const config = getModelOptimizationConfig();
  return {
    enabled: config.enabled,
    concurrency: config.concurrency,
    activeCount: activeAssetIds.size,
    queuedCount: pendingQueue.length,
  };
}

export function getModelOptimizationConfig(): ModelOptimizationConfig {
  const enabledValue = process.env.MODEL_OPTIMIZATION_ENABLED ?? process.env.ENABLE_MODEL_OPTIMIZATION;
  return {
    enabled: enabledValue === undefined ? true : enabledValue.trim() === 'true',
    thresholdBytes: Math.max(0, Number(process.env.MODEL_OPTIMIZATION_THRESHOLD_MB ?? 15)) * 1024 * 1024,
    targetFaces: Math.max(1_000, Number(process.env.MODEL_PREVIEW_TARGET_FACES || 150_000)),
    maxTextureSize: Math.max(0, Number(process.env.MODEL_PREVIEW_MAX_TEXTURE_SIZE ?? 1024)),
    imageQuality: Math.max(10, Math.min(100, Number(process.env.MODEL_PREVIEW_IMAGE_QUALITY ?? 80))),
    dracoLevel: Math.max(0, Math.min(10, Number(process.env.MODEL_PREVIEW_DRACO_LEVEL ?? 6))),
    concurrency: Math.max(1, Math.min(4, Math.floor(Number(process.env.MODEL_OPTIMIZATION_CONCURRENCY || 1)))),
    blenderBin: normalizeBlenderBin(process.env.BLENDER_BIN),
    timeoutMs: Math.max(1_000, Number(process.env.MODEL_OPTIMIZATION_TIMEOUT_MS || 15 * 60 * 1000)),
  };
}

export function buildInitialModelOptimizationMetadata(input: {
  url: string;
  fileType: ModelAsset['fileType'];
  size: number;
}): ModelOptimizationMetadata {
  const config = getModelOptimizationConfig();
  const shouldOptimize = config.enabled && input.size >= config.thresholdBytes;
  const now = new Date().toISOString();

  return {
    originalUrl: input.url,
    format: input.fileType,
    originalFileSize: input.size,
    optimizationStatus: shouldOptimize ? 'pending' : 'skipped',
    createdAt: now,
    completedAt: shouldOptimize ? undefined : now,
  };
}

export function shouldOptimizeModelAsset(asset: ModelAsset): boolean {
  const config = getModelOptimizationConfig();
  if (!config.enabled) return false;
  return asset.size >= config.thresholdBytes;
}

export function startModelOptimization(assetId: string, options: { force?: boolean } = {}): void {
  if (!options.force && process.env.ARCHAI_DISABLE_MODEL_OPTIMIZATION_WORKER === 'true') return;
  if (activeAssetIds.has(assetId) || queuedAssetIds.has(assetId)) return;

  queuedAssetIds.add(assetId);
  pendingQueue.push(assetId);
  setTimeout(() => {
    drainOptimizationQueue();
  }, 0);
}

function drainOptimizationQueue(): void {
  const { concurrency } = getModelOptimizationConfig();
  while (activeAssetIds.size < concurrency && pendingQueue.length > 0) {
    const assetId = pendingQueue.shift();
    if (!assetId) continue;
    queuedAssetIds.delete(assetId);
    if (activeAssetIds.has(assetId)) continue;
    activeAssetIds.add(assetId);

    void optimizeModelAsset(assetId)
      .catch(error => {
        console.error('Model optimization failed unexpectedly', { assetId, error });
      })
      .finally(() => {
        activeAssetIds.delete(assetId);
        drainOptimizationQueue();
      });
  }
}

export async function optimizeModelAsset(assetId: string): Promise<ModelAsset | null> {
  const asset = await getModelAsset(assetId);
  if (!asset) return null;

  const config = getModelOptimizationConfig();
  const baseMetadata = asset.metadata || buildInitialModelOptimizationMetadata({
    url: asset.url,
    fileType: asset.fileType,
    size: asset.size,
  });

  await updateModelAsset(asset.id, {
    metadata: {
      ...baseMetadata,
      optimizationStatus: 'processing',
      optimizationStartedAt: new Date().toISOString(),
      optimizationError: undefined,
    },
  });

  let materializedInput: { inputPath: string; cleanup: () => Promise<void> } | null = null;
  const outputTempDir = await createTempDir();
  const tempOutputPath = path.resolve(outputTempDir, `${asset.id}.glb`);

  try {
    materializedInput = await materializeOptimizationInput(asset);

    let metrics: BlenderOptimizationMetrics | null = null;
    if (customOptimizationRunner) {
      const result = await customOptimizationRunner({
        asset,
        inputPath: materializedInput.inputPath,
        outputPath: tempOutputPath,
        config,
      });
      metrics = result.metrics ?? null;
    } else {
      metrics = await runBlenderOptimization(materializedInput.inputPath, tempOutputPath, config);
    }

    const optimizedStats = await stat(tempOutputPath);
    if (optimizedStats.size <= 0) {
      throw new Error('轻量化生成的 GLB 文件为空。');
    }

    let finalSourcePath = tempOutputPath;
    let finalDracoCompressed = metrics?.dracoCompressed;
    if (shouldKeepOriginalGlb(asset, metrics, optimizedStats.size, config)) {
      finalSourcePath = materializedInput.inputPath;
      finalDracoCompressed = false;
    }

    const storedPreview = await persistOptimizedPreview(asset, finalSourcePath);
    const originalFileSize = baseMetadata.originalFileSize || asset.size;
    const compressionRatio = originalFileSize > 0
      ? Number(((originalFileSize - storedPreview.size) / originalFileSize).toFixed(4))
      : undefined;
    const completedAt = new Date().toISOString();

    return updateModelAsset(asset.id, {
      previewUrl: storedPreview.url,
      optimizedUrl: storedPreview.url,
      metadata: {
        ...baseMetadata,
        previewUrl: storedPreview.url,
        optimizedUrl: storedPreview.url,
        optimizedFilename: storedPreview.filename,
        optimizedFileSize: storedPreview.size,
        faceCount: metrics?.originalFaces ?? baseMetadata.faceCount,
        optimizedFaceCount: metrics?.optimizedFaces ?? baseMetadata.optimizedFaceCount,
        vertexCount: metrics?.originalVertices ?? baseMetadata.vertexCount,
        optimizedVertexCount: metrics?.optimizedVertices ?? baseMetadata.optimizedVertexCount,
        meshCount: metrics?.originalMeshCount ?? baseMetadata.meshCount,
        optimizedMeshCount: metrics?.optimizedMeshCount ?? baseMetadata.optimizedMeshCount,
        materialCount: metrics?.materialCount ?? baseMetadata.materialCount,
        textureCount: metrics?.textureCount ?? baseMetadata.textureCount,
        resizedTextureCount: metrics?.resizedTextureCount ?? baseMetadata.resizedTextureCount,
        dracoCompressed: finalDracoCompressed ?? baseMetadata.dracoCompressed,
        imageFormat: metrics?.imageFormat ?? baseMetadata.imageFormat,
        compressionRatio,
        optimizationDurationMs: metrics?.durationMs,
        optimizationStatus: 'succeeded',
        optimizationError: undefined,
        completedAt,
      },
    });
  } catch (error) {
    const message = normalizeOptimizationError(error);
    return updateModelAsset(asset.id, {
      metadata: {
        ...baseMetadata,
        optimizationStatus: 'failed',
        optimizationError: message,
        completedAt: new Date().toISOString(),
      },
    });
  } finally {
    await materializedInput?.cleanup().catch(() => undefined);
    await rm(outputTempDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export function parseBlenderOptimizationMetrics(stdout: string): BlenderOptimizationMetrics | null {
  const lines = stdout.split(/\r?\n/u);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith('ARCHAI_METRICS_JSON:')) continue;
    const rawJson = line.slice('ARCHAI_METRICS_JSON:'.length).trim();
    try {
      const parsed = JSON.parse(rawJson) as BlenderOptimizationMetrics;
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

async function runBlenderOptimization(
  inputPath: string,
  outputPath: string,
  config: ModelOptimizationConfig,
): Promise<BlenderOptimizationMetrics | null> {
  const scriptPath = path.resolve(process.cwd(), 'scripts', 'convert_model_to_glb.py');
  const result = await runBlender(process.env.BLENDER_BIN, [
    '-b',
    '--python',
    scriptPath,
    '--',
    '--input',
    inputPath,
    '--output',
    outputPath,
    '--target-faces',
    String(config.targetFaces),
    '--max-texture-size',
    String(config.maxTextureSize),
    '--image-quality',
    String(config.imageQuality),
    '--draco-level',
    String(config.dracoLevel),
  ], {
    timeoutMs: config.timeoutMs,
    logLabel: 'model-optimization',
  });

  return parseBlenderOptimizationMetrics(result.stdout);
}

async function materializeOptimizationInput(asset: ModelAsset): Promise<{ inputPath: string; cleanup: () => Promise<void> }> {
  const convertedUrl = asset.convertedUrl || asset.metadata?.convertedUrl;
  if (convertedUrl && asset.fileType !== 'glb') {
    const localConvertedPath = await resolveLocalUrlPath(convertedUrl);
    if (localConvertedPath) {
      return { inputPath: localConvertedPath, cleanup: async () => undefined };
    }
    if (/^https?:\/\//iu.test(convertedUrl)) {
      return downloadToTempFile(convertedUrl, 'glb');
    }
  }

  if (asset.fileType === 'zip') {
    const extracted = await materializeModelInput(asset);
    return { inputPath: extracted.inputPath, cleanup: extracted.cleanup };
  }

  const localPath = await resolveExistingLocalUploadPath(asset.filename);
  if (localPath) {
    return { inputPath: localPath, cleanup: async () => undefined };
  }

  if (/^https?:\/\//iu.test(asset.url)) {
    return downloadToTempFile(asset.url, asset.fileType);
  }

  throw new Error(`找不到模型源文件：${asset.filename}`);
}

async function persistOptimizedPreview(
  asset: ModelAsset,
  sourceGlbPath: string,
): Promise<{ url: string; filename: string; size: number }> {
  const stats = await stat(sourceGlbPath);
  const storageMode = process.env.FILE_STORAGE || 'local';

  if (storageMode === 'supabase') {
    const content = await readFile(sourceGlbPath);
    const stored = await fileStorageProvider.uploadModel({
      content,
      filename: createStoredFilename('glb', `preview-${asset.id}`),
      mimeType: 'model/gltf-binary',
      userId: asset.userId,
    });
    return {
      url: stored.url,
      filename: stored.filename,
      size: stored.size,
    };
  }

  const previewFilename = `models/preview/${asset.id}.glb`;
  const targetPath = path.resolve(uploadsDir, previewFilename);
  await mkdir(path.dirname(targetPath), { recursive: true });
  await copyFile(sourceGlbPath, targetPath);

  return {
    url: fileStorageProvider.getPublicUrl(previewFilename),
    filename: previewFilename,
    size: stats.size,
  };
}

function shouldKeepOriginalGlb(
  asset: ModelAsset,
  metrics: BlenderOptimizationMetrics | null,
  optimizedBytes: number,
  config: ModelOptimizationConfig,
): boolean {
  if (asset.fileType !== 'glb') return false;
  if (optimizedBytes < asset.size) return false;
  const originalMeshes = metrics?.originalMeshCount ?? 0;
  const originalFaces = metrics?.originalFaces ?? 0;
  return originalMeshes <= 64 && originalFaces <= config.targetFaces;
}

async function resolveExistingLocalUploadPath(filename: string): Promise<string | null> {
  const resolved = path.resolve(uploadsDir, filename);
  if (!resolved.startsWith(uploadsDir)) {
    throw new Error('Invalid model upload path.');
  }
  return access(resolved).then(() => resolved).catch(() => null);
}

async function resolveLocalUrlPath(url: string): Promise<string | null> {
  if (!url.startsWith('/uploads/')) return null;
  const relative = url.replace(/^\/uploads\//u, '');
  return resolveExistingLocalUploadPath(relative).catch(() => null);
}

async function downloadToTempFile(url: string, extension: string): Promise<{ inputPath: string; cleanup: () => Promise<void> }> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`模型源文件下载失败：${response.status} ${response.statusText}`);
  }
  const content = Buffer.from(await response.arrayBuffer());
  const tempDir = await createTempDir();
  const inputPath = path.join(tempDir, `input.${extension}`);
  await writeFile(inputPath, content);
  return {
    inputPath,
    cleanup: async () => {
      await rm(tempDir, { recursive: true, force: true });
    },
  };
}

async function createTempDir(): Promise<string> {
  const root = path.join(os.tmpdir(), 'archai-model-optimization');
  await mkdir(root, { recursive: true });
  const dir = path.join(root, randomUUID());
  await mkdir(dir, { recursive: true });
  return dir;
}

function normalizeOptimizationError(error: unknown): string {
  const config = getModelOptimizationConfig();
  if (error instanceof BlenderCliError) {
    if (isBlenderStartupUnavailable(error)) {
      const stderrSummary = summarizeOutput(error.stderr, 1000);
      return `Blender 可执行文件不可用，请检查 BLENDER_BIN 配置：${error.diagnostics.normalizedBlenderBin || config.blenderBin}.${stderrSummary ? ` stderr: ${stderrSummary}` : ''}`;
    }

    if (error.failureKind === 'timeout') {
      return `模型轻量化超时（>${Math.round(config.timeoutMs / 1000)}s），可在环境变量调大 MODEL_OPTIMIZATION_TIMEOUT_MS 或先简化模型后重试。`;
    }

    const stderrPreview = summarizeOutput(error.stderr, 2000);
    const stdoutPreview = summarizeOutput(error.stdout, 1000);
    if (error.failureKind === 'startup') {
      return `Blender 轻量化启动失败：code=${error.code ?? 'unknown'} ${stderrPreview || stdoutPreview || error.message}`;
    }

    return `Blender 轻量化失败：exitCode=${error.code ?? 'unknown'}${error.signal ? ` signal=${error.signal}` : ''} ${stderrPreview || stdoutPreview || error.message}`;
  }

  const message = error instanceof Error ? error.message : String(error);
  return message || 'Model optimization failed.';
}
