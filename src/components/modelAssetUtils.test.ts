import { describe, expect, it } from 'vitest';
import type { ModelAssetRecord } from '../lib/api';
import type { AssetModel } from '../types';
import {
  formatModelCount,
  formatOptimizationReduction,
  mapModelAssetRecordToAssetModel,
  mapModelToOriginalSource,
  readPreferredModelVersionLabel,
  resolvePreferredModelSource,
} from './modelAssetUtils';

function createAsset(overrides: Partial<AssetModel> = {}): AssetModel {
  return {
    id: 'model_1',
    name: 'Building',
    fileName: 'building.dae',
    fileType: 'dae',
    format: 'dae',
    modelUrl: '/uploads/models/building.dae',
    originalUrl: '/uploads/models/building.dae',
    thumbnail: '',
    size: '450.0 MB',
    date: '2026-07-20',
    source: 'uploaded',
    previewable: true,
    ...overrides,
  };
}

describe('modelAssetUtils', () => {
  it('prefers lightweight optimized preview over heavy raw converted GLB', () => {
    const asset = createAsset({
      convertedUrl: '/uploads/models/converted-heavy-216mb.glb',
      optimizedUrl: '/uploads/models/preview/model_1.glb',
      previewUrl: '/uploads/models/preview/model_1.glb',
    });

    expect(resolvePreferredModelSource(asset)).toEqual({
      kind: 'optimized',
      url: '/uploads/models/preview/model_1.glb',
      fileType: 'glb',
    });
    expect(readPreferredModelVersionLabel(asset)).toBe('使用轻量化模型');
  });

  it('falls back to converted GLB when optimized preview does not exist yet', () => {
    const asset = createAsset({
      convertedUrl: '/uploads/models/converted.glb',
    });

    expect(resolvePreferredModelSource(asset)).toEqual({
      kind: 'converted',
      url: '/uploads/models/converted.glb',
      fileType: 'glb',
    });
    expect(readPreferredModelVersionLabel(asset)).toBe('使用转换后的 GLB');
  });

  it('respects explicit original model override even when optimized or converted URLs exist', () => {
    const asset = createAsset({
      convertedUrl: '/uploads/models/converted.glb',
      optimizedUrl: '/uploads/models/preview/model_1.glb',
      previewUrl: '/uploads/models/preview/model_1.glb',
    });
    const original = mapModelToOriginalSource(asset);

    expect(resolvePreferredModelSource(original)).toEqual({
      kind: 'original',
      url: '/uploads/models/building.dae',
      fileType: 'dae',
    });
    expect(readPreferredModelVersionLabel(original)).toBe('使用原始模型');
  });

  it('maps real optimization metrics from ModelAssetRecord instead of placeholders', () => {
    const record: ModelAssetRecord = {
      id: 'model_1',
      userId: 'dev-user',
      url: '/uploads/models/scanner.glb',
      originalUrl: '/uploads/models/scanner.glb',
      optimizedUrl: '/uploads/models/preview/model_1.glb',
      previewUrl: '/uploads/models/preview/model_1.glb',
      filename: 'models/scanner.glb',
      originalFilename: '扫描仪器.glb',
      fileType: 'glb',
      mimeType: 'model/gltf-binary',
      size: 35_847_624,
      metadata: {
        originalUrl: '/uploads/models/scanner.glb',
        optimizedUrl: '/uploads/models/preview/model_1.glb',
        previewUrl: '/uploads/models/preview/model_1.glb',
        format: 'glb',
        originalFileSize: 35_847_624,
        optimizedFileSize: 441_168,
        optimizationStatus: 'succeeded',
        faceCount: 50_000,
        optimizedFaceCount: 50_000,
        vertexCount: 36_441,
        optimizedVertexCount: 36_441,
        materialCount: 1,
        textureCount: 3,
        dracoCompressed: true,
      },
      createdAt: '2026-07-20T00:00:00.000Z',
    };

    const mapped = mapModelAssetRecordToAssetModel(record);
    expect(mapped.usesOptimizedPreview).toBe(true);
    expect(mapped.modelUrl).toBe('/uploads/models/preview/model_1.glb');
    expect(mapped.triangles).toBe('5.0万');
    expect(mapped.vertices).toBe('3.6万');
    expect(mapped.materials).toBe('1');
    expect(mapped.textures).toBe('3');
    expect(formatOptimizationReduction(mapped.originalFileSize, mapped.optimizedFileSize)).toBe('体积减少 98.8%');
    expect(formatModelCount(9_601_340)).toBe('9.60M');
  });
});
