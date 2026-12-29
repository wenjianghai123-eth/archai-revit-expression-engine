import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type * as ModelOptimization from './modelOptimizationService';
import type * as Storage from './storage';

let tempRoot: string;
let storage: typeof Storage;
let modelOptimization: typeof ModelOptimization;
let fileStorage: typeof import('./fileStorage');

beforeAll(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'archai-model-opt-test-'));
  process.env.AUTH_MODE = 'dev';
  process.env.DATA_BACKEND = 'json';
  process.env.FILE_STORAGE = 'local';
  process.env.DATA_DIR = path.join(tempRoot, 'data');
  process.env.UPLOADS_DIR = path.join(tempRoot, 'uploads');

  [storage, modelOptimization, fileStorage] = await Promise.all([
    import('./storage'),
    import('./modelOptimizationService'),
    import('./fileStorage'),
  ]);
  await storage.ensureAppDatabase();
  await fileStorage.fileStorageProvider.ensureReady();
});

afterEach(() => {
  modelOptimization.setModelOptimizationRunnerForTests(null);
});

afterAll(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

describe('modelOptimizationService', () => {
  it('parses structured Blender metrics JSON while ignoring log noise', () => {
    const stdout = [
      'Blender 4.5.10 LTS',
      'WARNING: some noisy warning',
      'ARCHAI_METRICS_JSON:{"originalFaces":9601340,"optimizedFaces":181965,"originalMeshCount":10371,"optimizedMeshCount":1,"dracoCompressed":true,"imageFormat":"WEBP","durationMs":120000}',
      'Blender quit',
    ].join('\n');

    expect(modelOptimization.parseBlenderOptimizationMetrics(stdout)).toEqual({
      originalFaces: 9601340,
      optimizedFaces: 181965,
      originalMeshCount: 10371,
      optimizedMeshCount: 1,
      dracoCompressed: true,
      imageFormat: 'WEBP',
      durationMs: 120000,
    });
  });

  it('enables optimization for large models including GLB and ZIP packages', () => {
    const threshold = modelOptimization.getModelOptimizationConfig().thresholdBytes;
    const baseAsset = {
      id: 'model-1',
      userId: 'dev-user',
      url: '/uploads/models/test.glb',
      filename: 'models/test.glb',
      originalFilename: 'test.glb',
      mimeType: 'model/gltf-binary',
      size: threshold + 1024,
      createdAt: new Date().toISOString(),
    };

    expect(modelOptimization.shouldOptimizeModelAsset({ ...baseAsset, fileType: 'glb' })).toBe(true);
    expect(modelOptimization.shouldOptimizeModelAsset({ ...baseAsset, fileType: 'zip' })).toBe(true);
    expect(modelOptimization.shouldOptimizeModelAsset({ ...baseAsset, fileType: 'dae' })).toBe(true);
    expect(modelOptimization.shouldOptimizeModelAsset({ ...baseAsset, fileType: 'glb', size: Math.max(0, threshold - 1) })).toBe(false);
  });

  it('runs real optimization pipeline on GLB files instead of blindly copying original bytes', async () => {
    const originalContent = Buffer.concat([Buffer.from('glTF'), Buffer.alloc(4096, 1)]);
    const stored = await fileStorage.fileStorageProvider.uploadModel({
      content: originalContent,
      filename: 'heavy-scanner.glb',
      mimeType: 'model/gltf-binary',
      userId: 'dev-user',
    });

    const asset = await storage.createModelAsset({
      userId: 'dev-user',
      url: stored.url,
      filename: stored.filename,
      originalFilename: '扫描仪器.glb',
      fileType: 'glb',
      mimeType: 'model/gltf-binary',
      size: stored.size,
      metadata: modelOptimization.buildInitialModelOptimizationMetadata({
        url: stored.url,
        fileType: 'glb',
        size: stored.size,
      }),
    });

    let runnerCalled = false;
    const compressedContent = Buffer.from('glTF-draco-webp-small');
    modelOptimization.setModelOptimizationRunnerForTests(async ({ outputPath }) => {
      runnerCalled = true;
      await writeFile(outputPath, compressedContent);
      return {
        metrics: {
          originalFaces: 50000,
          optimizedFaces: 50000,
          originalVertices: 36441,
          optimizedVertices: 36441,
          originalMeshCount: 1,
          optimizedMeshCount: 1,
          materialCount: 1,
          textureCount: 3,
          resizedTextureCount: 3,
          dracoCompressed: true,
          imageFormat: 'WEBP',
          durationMs: 2400,
        },
      };
    });

    const updated = await modelOptimization.optimizeModelAsset(asset.id);
    expect(runnerCalled).toBe(true);
    expect(updated?.optimizedUrl).toBe(`/uploads/models/preview/${asset.id}.glb`);
    expect(updated?.metadata?.optimizationStatus).toBe('succeeded');
    expect(updated?.metadata?.optimizedFileSize).toBe(compressedContent.length);
    expect(updated?.metadata?.dracoCompressed).toBe(true);
    expect(updated?.metadata?.compressionRatio).toBeGreaterThan(0.99);

    const previewPath = path.resolve(fileStorage.uploadsDir, 'models', 'preview', `${asset.id}.glb`);
    expect(await readFile(previewPath)).toEqual(compressedContent);
  });

  it('keeps the smaller original GLB when an already-light GLB does not shrink', async () => {
    const tinyOriginal = Buffer.from('glTF-already-compressed');
    const stored = await fileStorage.fileStorageProvider.uploadModel({
      content: tinyOriginal,
      filename: 'tiny.glb',
      mimeType: 'model/gltf-binary',
      userId: 'dev-user',
    });

    const asset = await storage.createModelAsset({
      userId: 'dev-user',
      url: stored.url,
      filename: stored.filename,
      originalFilename: 'tiny.glb',
      fileType: 'glb',
      mimeType: 'model/gltf-binary',
      size: stored.size,
    });

    modelOptimization.setModelOptimizationRunnerForTests(async ({ outputPath }) => {
      await writeFile(outputPath, Buffer.concat([tinyOriginal, Buffer.alloc(128, 2)]));
      return {
        metrics: {
          originalFaces: 500,
          optimizedFaces: 500,
          originalMeshCount: 1,
          optimizedMeshCount: 1,
          dracoCompressed: true,
        },
      };
    });

    const updated = await modelOptimization.optimizeModelAsset(asset.id);
    expect(updated?.metadata?.optimizationStatus).toBe('succeeded');
    expect(updated?.metadata?.optimizedFileSize).toBe(tinyOriginal.length);
  });
});
