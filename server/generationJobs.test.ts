import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { DEV_AUTH_USER_ID } from './auth';
import type { app as ExpressApp } from './index';
import type * as GenerationService from './generationService';
import type * as Storage from './storage';
import { isUploadOverLimit } from './upload';

type App = typeof ExpressApp;
type StorageModule = typeof Storage;
type GenerationServiceModule = typeof GenerationService;

const tinyPngDataUrl = 'data:image/png;base64,iVBORw0KGgo=';
const validOnePixelPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64',
);

let app: App;
let storage: StorageModule;
let generationService: GenerationServiceModule;
let tempRoot: string;
let originalFetch: typeof fetch;
const apiYiRequestBodies: unknown[] = [];

function createApiYiFetchMock(fallbackFetch: typeof fetch): typeof fetch {
  return vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const targetUrl = String(url);
    if (targetUrl.includes('api.apiyi.com')) {
      if (typeof init?.body === 'string') {
        try {
          apiYiRequestBodies.push(JSON.parse(init.body));
        } catch {
          apiYiRequestBodies.push(init.body);
        }
      }
      return new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              inlineData: {
                mimeType: 'image/png',
                data: validOnePixelPng.toString('base64'),
              },
            }],
          },
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return fallbackFetch(url, init);
  }) as unknown as typeof fetch;
}

function readApiYiRequestPrompt(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const contents = 'contents' in value ? (value as { contents?: unknown }).contents : undefined;
  if (!Array.isArray(contents)) return '';
  const parts = contents.flatMap(content => {
    if (!content || typeof content !== 'object') return [];
    const rawParts = 'parts' in content ? (content as { parts?: unknown }).parts : undefined;
    return Array.isArray(rawParts) ? rawParts : [];
  });
  return parts
    .map(part => part && typeof part === 'object' && 'text' in part ? (part as { text?: unknown }).text : undefined)
    .filter((item): item is string => typeof item === 'string')
    .join('\n');
}

function readApiYiRequestImageSize(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const generationConfig = 'generationConfig' in value ? (value as { generationConfig?: unknown }).generationConfig : undefined;
  if (!generationConfig || typeof generationConfig !== 'object') return undefined;
  const imageConfig = 'imageConfig' in generationConfig ? (generationConfig as { imageConfig?: unknown }).imageConfig : undefined;
  if (!imageConfig || typeof imageConfig !== 'object') return undefined;
  const imageSize = 'imageSize' in imageConfig ? (imageConfig as { imageSize?: unknown }).imageSize : undefined;
  return typeof imageSize === 'string' ? imageSize : undefined;
}

beforeAll(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'archai-generation-jobs-'));

  process.env.AUTH_MODE = 'dev';
  process.env.DATA_BACKEND = 'json';
  process.env.FILE_STORAGE = 'local';
  process.env.GENERATION_PROVIDER = 'mock';
  process.env.AI_PROVIDER = 'mock';
  process.env.ARCHAI_DISABLE_GENERATION_WORKER = 'true';
  process.env.ARCHAI_DISABLE_MODEL_OPTIMIZATION_WORKER = 'true';
  process.env.GENERATION_JOB_RATE_LIMIT_PER_MINUTE = '1000';
  process.env.MAX_IMAGE_MB = '0.0001';
  process.env.MAX_MODEL_MB = '600';
  process.env.APIYI_API_KEY = 'test-key';
  process.env.DATA_DIR = path.join(tempRoot, 'data');
  process.env.UPLOADS_DIR = path.join(tempRoot, 'uploads');
  originalFetch = globalThis.fetch;
  vi.stubGlobal('fetch', createApiYiFetchMock(originalFetch));

  [{ app }, storage, generationService] = await Promise.all([
    import('./index'),
    import('./storage'),
    import('./generationService'),
  ]);
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await rm(tempRoot, { recursive: true, force: true });
});

describe('POST /api/generation-jobs asset ownership', () => {
  it('returns the fixed API易 provider list', async () => {
    const previousApiKey = process.env.APIYI_API_KEY;
    process.env.APIYI_API_KEY = 'test-key';

    const response = await request(app).get('/api/ai-providers');

    if (previousApiKey === undefined) delete process.env.APIYI_API_KEY;
    else process.env.APIYI_API_KEY = previousApiKey;
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({
      defaultProvider: 'apiyi',
      providers: [{
        value: 'apiyi',
        label: 'API易 Nano Banana 2',
        enabled: true,
        missingConfig: [],
      }],
    });
  });

  it('reports APIYI_API_KEY as the only missing provider secret', async () => {
    const previousApiKey = process.env.APIYI_API_KEY;
    delete process.env.APIYI_API_KEY;

    const response = await request(app).get('/api/ai-providers');

    if (previousApiKey === undefined) delete process.env.APIYI_API_KEY;
    else process.env.APIYI_API_KEY = previousApiKey;
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      defaultProvider: 'apiyi',
      providers: [
        {
          value: 'apiyi',
          label: 'API易 Nano Banana 2',
          enabled: false,
          missingConfig: ['APIYI_API_KEY'],
        },
      ],
    });
  });

  it('ignores client provider/model fields and persists the fixed API易 provider', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Fixed APIYi provider' });
    const inputAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'style-render',
        step: 'free_reference_image',
        provider: 'missing-provider',
        model: 'wrong-model',
        api_key: 'client-key-should-not-survive',
        api_url: 'https://client.example.invalid',
        prompt: 'Fixed APIYi provider',
        config: {
          step: 'free_reference_image',
          sourceImageAssetId: inputAsset.id,
          aiProvider: 'grsai-banana2',
          selectedProvider: 'mock',
          provider: 'mock',
          model: 'wrong-model',
          api_key: 'client-key-should-not-survive',
          api_url: 'https://client.example.invalid',
        },
        inputAssetIds: [inputAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job.provider).toBe('apiyi');
    expect(response.body.data.job.config).toMatchObject({
      model: 'nano-banana2',
      targetAspectRatio: '16:9',
      aspectRatio: '16:9',
      apiyiAspectRatio: '16:9',
    });
    expect(response.body.data.job.config).not.toHaveProperty('aiProvider');
    expect(response.body.data.job.config).not.toHaveProperty('selectedProvider');
    expect(response.body.data.job.config).not.toHaveProperty('provider');
    expect(response.body.data.job.config).not.toHaveProperty('api_key');
    expect(response.body.data.job.config).not.toHaveProperty('api_url');
  });

  it('ignores unknown client provider values instead of rejecting the task', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Unknown provider ignored' });
    const inputAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'style-render',
        provider: 'missing-provider',
        prompt: 'unknown provider',
        config: {},
        inputAssetIds: [inputAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job).toMatchObject({
      provider: 'apiyi',
      config: expect.objectContaining({
        model: 'nano-banana2',
      }),
    });
  });

  it('uses an idempotency key to create and charge one generation job', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Idempotent generation request' });
    const inputAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const idempotencyKey = `generation-test-${Date.now()}`;
    const payload = {
      projectId: project.id,
      mode: 'style-render',
      prompt: 'idempotent render',
      config: {},
      inputAssetIds: [inputAsset.id],
    };

    const first = await request(app)
      .post('/api/generation-jobs')
      .set('Idempotency-Key', idempotencyKey)
      .send(payload);
    const duplicate = await request(app)
      .post('/api/generation-jobs')
      .set('Idempotency-Key', idempotencyKey)
      .send(payload);

    expect(first.status).toBe(201);
    expect(duplicate.status).toBe(200);
    expect(duplicate.body.data).toMatchObject({
      idempotent: true,
      job: { id: first.body.data.job.id },
    });
    const transactions = await storage.listCreditTransactions(DEV_AUTH_USER_ID);
    expect(transactions.filter(transaction => (
      transaction.type === 'generate_charge' && transaction.referenceId === first.body.data.job.id
    ))).toHaveLength(1);

    await request(app).post(`/api/generation-jobs/${encodeURIComponent(first.body.data.job.id)}/cancel`);
  });

  it.each([
    'floorplan',
    'style-render',
    'inpaint',
    'model-render',
    'design-variants',
    'material-replace',
    'plan-colorize',
    'panorama-roam-render',
  ] as const)('creates a generation job for %s mode', async (mode) => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: `Mode ${mode}` });
    const imageAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const maskAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const modelAsset = await createModelAssetForUser(DEV_AUTH_USER_ID);
    const config = createConfigForMode(mode, imageAsset.id, maskAsset.id, modelAsset.id);

    const inputAssetIds = [imageAsset.id];

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode,
        prompt: mode === 'floorplan' || mode === 'style-render' ? 'render this' : '',
        config,
        inputAssetIds,
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job).toMatchObject({
      userId: DEV_AUTH_USER_ID,
      projectId: project.id,
      mode,
      status: 'queued',
      inputAssetIds,
    });
  });

  it('creates an object_insert step job using inpaint mode', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Object insert step' });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const previewAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const placement = { x: 12, y: 24, width: 120, height: 80, rotation: 0 };

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'inpaint',
        step: 'object_insert',
        prompt: 'insert the chair',
        config: {
          step: 'object_insert',
          sourceImageAssetId: sourceAsset.id,
          objectInsertWorkflowMode: 'scene-enrichment',
          objectInsertSceneEnrichment: {
            plants: 'many',
            people: 'moderate',
            decorations: 'few',
          },
          objectInsert: {
            mode: 'object_insert_preview_fusion',
            workflowMode: 'scene-enrichment',
            sceneEnrichment: {
              plants: 'many',
              people: 'moderate',
              decorations: 'few',
            },
            previewAssetId: previewAsset.id,
            placement,
          },
        },
        inputAssetIds: [sourceAsset.id, previewAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job).toMatchObject({
      userId: DEV_AUTH_USER_ID,
      projectId: project.id,
      mode: 'inpaint',
      step: 'object_insert',
      status: 'queued',
      inputAssetIds: [sourceAsset.id, previewAsset.id],
      config: {
        step: 'object_insert',
        sourceImageAssetId: sourceAsset.id,
        objectInsertMode: 'object_insert_preview_fusion',
        objectInsertWorkflowMode: 'scene-enrichment',
        objectInsertSceneEnrichment: {
          plants: 'many',
          people: 'moderate',
          decorations: 'few',
        },
        placementPreviewAssetId: previewAsset.id,
        editTarget: 'furniture',
        objectPlacement: placement,
        objectInsert: {
          mode: 'object_insert_preview_fusion',
          workflowMode: 'scene-enrichment',
          sceneEnrichment: {
            plants: 'many',
            people: 'moderate',
            decorations: 'few',
          },
          sourceImageAssetId: sourceAsset.id,
          previewAssetId: previewAsset.id,
          placement,
        },
      },
    });
  });

  it('preserves planar graphic locked placement size metadata in object_insert jobs', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Planar graphic placement lock' });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const referenceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const previewAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const edgeMaskAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const placement = {
      x: 96,
      y: 144,
      width: 240,
      height: 80,
      rotation: -4,
      anchor: 'top-left',
      cornerPoints: [{ x: 101.8, y: 135.8 }, { x: 341.2, y: 119.1 }, { x: 346.8, y: 198.9 }, { x: 107.4, y: 215.6 }],
      normalizedBox: { x: 0.08, y: 0.18, width: 0.2, height: 0.1 },
      surfacePlane: 'wall',
      sizeLocked: true,
    };

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'inpaint',
        step: 'object_insert',
        prompt: 'place the hospital logo on the wall',
        config: {
          step: 'object_insert',
          sourceImageAssetId: sourceAsset.id,
          objectInsertMode: 'object_insert_preview_fusion',
          objectType: 'logo',
          insertElementKind: 'planar-graphic',
          objectInsertSurface: 'wall',
          objectInsert: {
            mode: 'object_insert_preview_fusion',
            insertElementKind: 'planar-graphic',
            objectType: 'logo',
            objectInsertSurface: 'wall',
            previewAssetId: previewAsset.id,
            maskAssetId: edgeMaskAsset.id,
            objectItems: [{
              id: 'logo-1',
              objectType: 'logo',
              objectLabel: 'Hospital logo',
              insertElementKind: 'planar-graphic',
              elementType: 'planar-graphic',
              planarSizeLocked: true,
              referenceAssetIds: [referenceAsset.id],
              placementPreviewAssetId: previewAsset.id,
              placementMaskAssetId: edgeMaskAsset.id,
              objectInsertSurface: 'wall',
              attachmentMode: 'flat-sign',
              fusionStrategy: 'deterministic-planar-composite',
              aiEditableRegion: 'edge-band-only',
              coreMaskMode: 'locked',
              edgeBandPx: 2,
              placement,
            }],
          },
        },
        inputAssetIds: [sourceAsset.id, referenceAsset.id, previewAsset.id, edgeMaskAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config).toMatchObject({
      objectType: 'logo',
      insertElementKind: 'planar-graphic',
      objectReferenceAssetId: referenceAsset.id,
      maskMode: 'asset-mask',
      maskAssetId: edgeMaskAsset.id,
      objectInsert: {
        insertElementKind: 'planar-graphic',
        objectReferenceAssetId: referenceAsset.id,
        maskAssetId: edgeMaskAsset.id,
        fusionStrategy: 'deterministic-planar-composite',
        aiEditableRegion: 'edge-band-only',
        coreMaskMode: 'locked',
        objectItems: [{
          objectType: 'logo',
          insertElementKind: 'planar-graphic',
          elementType: 'planar-graphic',
          referenceAssetIds: [referenceAsset.id],
          planarSizeLocked: true,
          placementMode: 'strict',
          placementConstraintMode: 'strict',
          maxCenterOffsetRatio: 0,
          maxScaleAdjustmentRatio: 0,
          maxRotationAdjustmentDeg: 0,
          attachmentMode: 'flat-sign',
          fusionStrategy: 'deterministic-planar-composite',
          lockPosition: true,
          lockSize: true,
          lockAspectRatio: true,
          preserveGraphicContent: true,
          preserveBackground: true,
          aiEditableRegion: 'edge-band-only',
          coreMaskMode: 'locked',
          edgeBandPx: 2,
          maxMaskExpansionPx: 2,
          placement: {
            x: 96,
            y: 144,
            width: 240,
            height: 80,
            rotation: -4,
            anchor: 'top-left',
            cornerPoints: [{ x: 101.8, y: 135.8 }, { x: 341.2, y: 119.1 }, { x: 346.8, y: 198.9 }, { x: 107.4, y: 215.6 }],
            normalizedBox: { x: 0.08, y: 0.18, width: 0.2, height: 0.1 },
            surfacePlane: 'wall',
            sizeLocked: true,
          },
        }],
      },
    });
  });

  it('rejects a project owned by another user', async () => {
    const otherProject = await storage.createProject({ userId: 'other-user', name: 'Other project' });
    const ownAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: otherProject.id,
        mode: 'style-render',
        prompt: 'render this',
        config: {},
        inputAssetIds: [ownAsset.id],
      });

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'PROJECT_NOT_FOUND' },
    });
  });

  it('rejects another user input asset id', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Own project' });
    const otherAsset = await createImageAssetForUser('other-user');

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'style-render',
        prompt: 'render this',
        config: {},
        inputAssetIds: [otherAsset.id],
      });

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'GENERATION_JOB_INPUT_ASSET_NOT_FOUND' },
    });
  });

  it('rejects another user mask asset id', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Own project' });
    const ownAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const otherMaskAsset = await createImageAssetForUser('other-user');

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'inpaint',
        prompt: 'replace selected area',
        config: { maskMode: 'asset-mask', maskAssetId: otherMaskAsset.id },
        inputAssetIds: [ownAsset.id],
      });

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'GENERATION_JOB_MASK_ASSET_NOT_FOUND' },
    });
  });

  it('creates a generation job with owned input and mask assets', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Own project' });
    const ownAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const ownMaskAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'inpaint',
        prompt: 'replace selected area',
        config: { maskMode: 'asset-mask', maskAssetId: ownMaskAsset.id },
        inputAssetIds: [ownAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        job: {
          userId: DEV_AUTH_USER_ID,
          projectId: project.id,
          inputAssetIds: [ownAsset.id],
          status: 'queued',
          diagnostics: {
            phase: 'queued',
            timing: { jobCreatedAt: expect.any(String) },
          },
        },
      },
    });
  });

  it('creates a material-replace job with mask, target material, and material references', async () => {
    const originalBalance = await storage.getCreditBalance(DEV_AUTH_USER_ID);
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Material replace project' });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const maskAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const materialAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: {
          sourceImageAssetId: sourceAsset.id,
          maskMode: 'asset-mask',
          maskAssetId: maskAsset.id,
          targetObjectType: 'floor',
          targetMaterial: 'light-wood',
          materialReferenceAssetIds: [materialAsset.id],
          preserveLighting: true,
          preserveGeometry: true,
          strength: 'balanced',
        },
        inputAssetIds: [sourceAsset.id, materialAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job).toMatchObject({
      mode: 'material-replace',
      inputAssetIds: [sourceAsset.id, materialAsset.id],
      config: {
        batchCount: 1,
        editTarget: 'material',
        sourceImageAssetId: sourceAsset.id,
        maskMode: 'asset-mask',
        maskAssetId: maskAsset.id,
        selectionMode: 'smart-select',
        maskWorkflowMode: 'smart',
        maskSelectionMode: 'smart',
        targetMaterial: 'light-wood',
        materialReferenceAssetIds: [materialAsset.id],
        preserveLighting: true,
        preserveGeometry: true,
        strength: 'balanced',
      },
    });
    expect(response.body.data.job.config.materialReplacementMode).toBe('smart-select');
    expect(response.body.data.job.config.materialReplaceMode).toBe('smart-select');
    expect(response.body.data.job.config.targetObjectCategory).toBeUndefined();
    expect(response.body.data.job.config.targetObjectType).toBeUndefined();
    expect(response.body.data.job.config.replacementTarget).toBeUndefined();
    expect((await storage.getCreditBalance(DEV_AUTH_USER_ID)).balance).toBe(originalBalance.balance - 1);
  });

  it('creates a material-replace smart-type job without a mask', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Material replace smart type' });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: {
          editMode: 'smart-type',
          sourceImageAssetId: sourceAsset.id,
          targetObjectType: 'floor',
          targetMaterial: 'dark-wood',
          preserveLighting: true,
          preserveGeometry: true,
          strength: 'balanced',
        },
        inputAssetIds: [sourceAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job).toMatchObject({
      mode: 'material-replace',
      config: {
        editMode: 'smart-type',
        sourceImageAssetId: sourceAsset.id,
        targetObjectType: 'floor',
        targetMaterial: 'dark-wood',
      },
    });
    expect(response.body.data.job.config).not.toHaveProperty('maskMode');
    expect(response.body.data.job.config).not.toHaveProperty('maskAssetId');
  });

  it('normalizes table-chair material replacement to the furniture target without falling back to floor', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Furniture material target' });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: {
          editMode: 'smart-type',
          sourceImageAssetId: sourceAsset.id,
          targetObjectType: 'table-chair',
          targetMaterial: 'fabric',
          preserveUnmaskedArea: true,
        },
        inputAssetIds: [sourceAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config).toMatchObject({
      targetObjectType: 'table-chair',
      replacementTarget: 'furniture',
      editingScope: 'semantic-auto',
      preserveUnmaskedArea: true,
    });
  });

  it('creates an all-scene material-category replacement job without requiring an object target', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Wood material category replacement' });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: {
          editMode: 'smart-type',
          selectionMode: 'semantic-auto',
          maskWorkflowMode: 'none',
          sourceImageAssetId: sourceAsset.id,
          materialReplacementMode: 'material-category',
          materialCategory: 'wood',
          replacementScope: 'all-scene',
          targetMaterial: 'walnut',
        },
        inputAssetIds: [sourceAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config).toMatchObject({
      materialReplacementMode: 'material-category',
      materialCategory: 'wood',
      replacementScope: 'all-scene',
      selectionMode: 'semantic-auto',
      maskWorkflowMode: 'none',
      editingScope: 'semantic-auto',
      replacementStrategy: 'replace-existing',
      targetMaterial: 'walnut',
    });
    expect(response.body.data.job.config.materialReplaceMode).toBe('material-category');
    expect(response.body.data.job.config.targetObjectCategory).toBeUndefined();
    expect(response.body.data.job.config.targetObjectType).toBeUndefined();
    expect(response.body.data.job.config.replacementTarget).toBeUndefined();
  });

  it('keeps selected-region material-category replacement scoped to a confirmed smart mask', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Wood selected region material category replacement' });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const maskAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: {
          editMode: 'mask',
          selectionMode: 'smart-select',
          maskWorkflowMode: 'smart',
          maskSelectionMode: 'smart',
          smartMaskConfirmed: true,
          sourceImageAssetId: sourceAsset.id,
          maskMode: 'asset-mask',
          maskAssetId: maskAsset.id,
          materialReplacementMode: 'material-category',
          materialCategory: 'wood',
          replacementScope: 'selected-region',
          targetMaterial: 'dark-wood',
        },
        inputAssetIds: [sourceAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config).toMatchObject({
      materialReplacementMode: 'material-category',
      materialCategory: 'wood',
      replacementScope: 'selected-region',
      selectionMode: 'smart-select',
      maskWorkflowMode: 'smart',
      maskSelectionMode: 'smart',
      maskMode: 'asset-mask',
      maskAssetId: maskAsset.id,
      confirmedSmartMaskAssetId: maskAsset.id,
      editingScope: 'masked',
      replacementStrategy: 'replace-masked',
    });
    expect(response.body.data.job.config.confirmedSelectionMask).toBe(true);
    expect(response.body.data.job.config.targetObjectType).toBeUndefined();
    expect(response.body.data.job.config.replacementTarget).toBeUndefined();
  });

  it('rejects invalid material replacement target values instead of silently using floor', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Invalid material target' });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: {
          editMode: 'smart-type',
          sourceImageAssetId: sourceAsset.id,
          replacementTarget: 'ground',
          targetMaterial: 'fabric',
        },
        inputAssetIds: [sourceAsset.id],
      });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('GENERATION_JOB_REPLACEMENT_TARGET_INVALID');
  });

  it('rejects material-category replacement without a material category', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Missing material category' });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: {
          editMode: 'smart-type',
          selectionMode: 'semantic-auto',
          sourceImageAssetId: sourceAsset.id,
          materialReplacementMode: 'material-category',
          replacementScope: 'all-scene',
          targetMaterial: 'walnut',
        },
        inputAssetIds: [sourceAsset.id],
      });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('GENERATION_JOB_MATERIAL_CATEGORY_REQUIRED');
  });

  it('creates a multi-candidate material job with semantic controls and a protected mask', async () => {
    const originalBalance = await storage.getCreditBalance(DEV_AUTH_USER_ID);
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Controlled material replace' });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const maskAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const protectionAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: {
          editMode: 'mask',
          sourceImageAssetId: sourceAsset.id,
          maskMode: 'asset-mask',
          maskAssetId: maskAsset.id,
          selectionMode: 'smart-select',
          maskWorkflowMode: 'smart',
          maskSelectionMode: 'smart',
          protectionMaskAssetId: protectionAsset.id,
          targetMaterial: 'tile',
          materialCandidateCount: 3,
          enablePhysicalMaterialLayout: true,
          materialRealSizeMm: 900,
          materialJointWidthMm: 3,
          materialTextureAlignment: 'custom-origin',
          materialTextureOrigin: { x: 0.2, y: 0.75 },
          semanticObjectSelections: [{ id: 'floor-left', objectType: 'floor', x: 0.25, y: 0.6 }],
          feather: 6,
          maskExpansion: 4,
        },
        inputAssetIds: [sourceAsset.id, protectionAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config).toMatchObject({
      batchCount: 3,
      materialCandidateCount: 3,
      enablePhysicalMaterialLayout: true,
      protectionMaskAssetId: protectionAsset.id,
      hasProtectionMask: true,
      materialRealSizeMm: 900,
      materialJointWidthMm: 3,
      materialTextureAlignment: 'custom-origin',
      materialTextureOrigin: { x: 0.2, y: 0.75 },
      semanticObjectSelections: [{ id: 'floor-left', objectType: 'floor', x: 0.25, y: 0.6 }],
      feather: 6,
      maskExpansion: 4,
      selectionMode: 'smart-select',
      maskWorkflowMode: 'smart',
      maskSelectionMode: 'smart',
    });
    expect(response.body.data.job.config.targetObjectType).toBeUndefined();
    expect(response.body.data.job.config.replacementTarget).toBeUndefined();
    expect((await storage.getCreditBalance(DEV_AUTH_USER_ID)).balance).toBe(originalBalance.balance - 3);
  });

  it('requires smart masks to be confirmed before creating a material job', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Unconfirmed smart mask' });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const maskAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: {
          editMode: 'mask',
          maskWorkflowMode: 'smart',
          maskSelectionMode: 'smart',
          smartMaskConfirmed: false,
          sourceImageAssetId: sourceAsset.id,
          maskMode: 'asset-mask',
          maskAssetId: maskAsset.id,
          targetMaterial: 'fabric',
        },
        inputAssetIds: [sourceAsset.id],
      });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('GENERATION_JOB_SMART_SELECTION_NOT_CONFIRMED');
  });

  it('stores confirmed smart mask metadata on the generation job', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Confirmed smart mask' });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const maskAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: {
          editMode: 'mask',
          maskWorkflowMode: 'smart',
          maskSelectionMode: 'smart',
          smartMaskConfirmed: true,
          smartMaskDetectedObject: 'sofa',
          smartMaskConfidence: 0.94,
          smartMaskRefinementMethod: 'edge-aware-seeded-region-growing',
          sourceImageAssetId: sourceAsset.id,
          maskMode: 'asset-mask',
          maskAssetId: maskAsset.id,
          targetMaterial: 'fabric',
        },
        inputAssetIds: [sourceAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config).toMatchObject({
      editMode: 'mask',
      maskWorkflowMode: 'smart',
      maskSelectionMode: 'smart',
      selectionMode: 'smart-select',
      smartSelectionConfirmed: true,
      smartMaskConfirmed: true,
      confirmedSmartMaskAssetId: maskAsset.id,
      editingScope: 'masked',
      smartMaskDetectedObject: 'sofa',
      smartMaskConfidence: 0.94,
      smartMaskRefinementMethod: 'edge-aware-seeded-region-growing',
    });
  });

  it('accepts material-replace with legacy top-level maskAssetId payload shape', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Material replace top-level mask' });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const maskAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        sourceImageAssetId: sourceAsset.id,
        maskAssetId: maskAsset.id,
        config: {
          targetObjectType: 'floor',
          targetMaterial: 'microcement',
          materialReferenceAssetIds: [],
        },
        inputAssetIds: [sourceAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job).toMatchObject({
      mode: 'material-replace',
      config: {
        sourceImageAssetId: sourceAsset.id,
        maskMode: 'asset-mask',
        maskAssetId: maskAsset.id,
        targetMaterial: 'microcement',
      },
    });
  });

  it('returns a concrete validation error instead of invalid mode for material-replace', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Material replace concrete error' });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: {
          editMode: 'mask',
          sourceImageAssetId: sourceAsset.id,
          targetMaterial: 'microcement',
        },
        inputAssetIds: [sourceAsset.id],
      });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('GENERATION_JOB_SMART_SELECTION_REQUIRED');
    expect(response.body.error.message).toBe('请在需要替换的对象或区域上轻微涂抹一下。');
  });

  it('returns smart-mask-specific copy when smart mode has no confirmed mask asset', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Material replace smart mask required' });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: {
          editMode: 'mask',
          maskWorkflowMode: 'smart',
          maskSelectionMode: 'smart',
          sourceImageAssetId: sourceAsset.id,
          targetMaterial: 'microcement',
        },
        inputAssetIds: [sourceAsset.id],
      });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('GENERATION_JOB_SMART_SELECTION_REQUIRED');
    expect(response.body.error.message).toBe('请在需要替换的对象或区域上轻微涂抹一下。');
  });

  it('rejects removed material precise/manual selection modes', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Removed material selection mode' });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const preciseResponse = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: {
          selectionMode: 'precise-paint',
          sourceImageAssetId: sourceAsset.id,
          targetMaterial: 'microcement',
        },
        inputAssetIds: [sourceAsset.id],
      });

    const manualResponse = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: {
          maskWorkflowMode: 'manual',
          sourceImageAssetId: sourceAsset.id,
          targetMaterial: 'microcement',
        },
        inputAssetIds: [sourceAsset.id],
      });

    expect(preciseResponse.status).toBe(400);
    expect(preciseResponse.body.error.code).toBe('GENERATION_JOB_SELECTION_MODE_INVALID');
    expect(manualResponse.status).toBe(400);
    expect(manualResponse.body.error.code).toBe('GENERATION_JOB_MASK_WORKFLOW_MODE_INVALID');
  });

  it('accepts semantic-auto material replacement without a mask', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Material replace semantic auto' });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: {
          editMode: 'smart-type',
          maskWorkflowMode: 'none',
          sourceImageAssetId: sourceAsset.id,
          targetObjectType: 'floor',
          replacementTarget: 'plant',
          targetMaterial: 'plant',
        },
        inputAssetIds: [sourceAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config).toMatchObject({
      editMode: 'smart-type',
      maskWorkflowMode: 'none',
      editingScope: 'semantic-auto',
      replacementTarget: 'plant',
    });
    expect(response.body.data.job.config.maskMode).toBeUndefined();
    expect(response.body.data.job.config.maskAssetId).toBeUndefined();
  });

  it.each([
    ['plant', 'plant', 'plant'],
    ['wall', 'wall', 'microcement'],
    ['floor', 'floor', 'walnut'],
    ['furniture', 'table-chair', 'fabric'],
    ['lighting', 'lighting', 'linear-light'],
    ['artwork', 'artwork', 'art-paint'],
    ['decor', 'decor', 'metal'],
  ] as const)('normalizes semantic-auto replacement for %s without requiring a mask', async (replacementTarget, targetObjectType, targetMaterial) => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: `Material replace ${replacementTarget} auto` });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: {
          editMode: 'smart-type',
          maskWorkflowMode: 'none',
          sourceImageAssetId: sourceAsset.id,
          targetObjectType,
          replacementTarget,
          targetMaterial,
        },
        inputAssetIds: [sourceAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config).toMatchObject({
      editMode: 'smart-type',
      maskWorkflowMode: 'none',
      editingScope: 'semantic-auto',
      replacementStrategy: 'replace-existing',
      replacementTarget,
    });
    expect(response.body.data.job.config.maskMode).toBeUndefined();
    expect(response.body.data.job.config.maskAssetId).toBeUndefined();
  });

  it.each([
    ['plant', 'plant', 'plant'],
    ['wall', 'wall', 'microcement'],
    ['floor', 'floor', 'walnut'],
    ['furniture', 'table-chair', 'fabric'],
    ['lighting', 'lighting', 'linear-light'],
    ['artwork', 'artwork', 'art-paint'],
    ['decor', 'decor', 'metal'],
  ] as const)('normalizes smart-select replacement for %s without sending target area', async (replacementTarget, targetObjectType, targetMaterial) => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: `Material replace ${replacementTarget} masked` });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const maskAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: {
          editMode: 'mask',
          selectionMode: 'smart-select',
          maskWorkflowMode: 'smart',
          maskSelectionMode: 'smart',
          smartMaskConfirmed: true,
          sourceImageAssetId: sourceAsset.id,
          maskMode: 'asset-mask',
          maskAssetId: maskAsset.id,
          targetObjectType,
          replacementTarget,
          targetMaterial,
        },
        inputAssetIds: [sourceAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config).toMatchObject({
      editMode: 'mask',
      selectionMode: 'smart-select',
      maskWorkflowMode: 'smart',
      maskSelectionMode: 'smart',
      maskMode: 'asset-mask',
      maskAssetId: maskAsset.id,
      editingScope: 'masked',
      replacementStrategy: 'replace-masked',
      confirmedSmartMaskAssetId: maskAsset.id,
    });
    expect(response.body.data.job.config.replacementTarget).toBeUndefined();
    expect(response.body.data.job.config.targetObjectType).toBeUndefined();
  });

  it('rejects smart-type material-replace without target object type', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Material replace missing smart object' });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: {
          editMode: 'smart-type',
          sourceImageAssetId: sourceAsset.id,
          targetMaterial: 'microcement',
        },
        inputAssetIds: [sourceAsset.id],
      });

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('GENERATION_JOB_MATERIAL_TARGET_OBJECT_REQUIRED');
  });

  it('rejects material-replace without source image, mask, or target material prompt', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Invalid material replace project' });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const maskAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const missingSource = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: { maskMode: 'asset-mask', maskAssetId: maskAsset.id, targetMaterial: 'light-wood' },
        inputAssetIds: [sourceAsset.id],
      });

    const missingMask = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: { editMode: 'mask', sourceImageAssetId: sourceAsset.id, targetMaterial: 'light-wood' },
        inputAssetIds: [sourceAsset.id],
      });

    const missingTarget = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: { sourceImageAssetId: sourceAsset.id, targetObjectType: 'floor', maskMode: 'asset-mask', maskAssetId: maskAsset.id },
        inputAssetIds: [sourceAsset.id],
      });

    expect(missingSource.status).toBe(400);
    expect(missingSource.body.error.code).toBe('GENERATION_JOB_SOURCE_IMAGE_REQUIRED');
    expect(missingMask.status).toBe(400);
    expect(missingMask.body.error.code).toBe('GENERATION_JOB_SMART_SELECTION_REQUIRED');
    expect(missingTarget.status).toBe(400);
    expect(missingTarget.body.error.code).toBe('GENERATION_JOB_MATERIAL_TARGET_REQUIRED');
  });

  it('rejects another user material reference for material-replace', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Material reference ownership' });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const maskAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const otherMaterialAsset = await createImageAssetForUser('other-user');

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'material-replace',
        prompt: '',
        config: {
          sourceImageAssetId: sourceAsset.id,
          maskMode: 'asset-mask',
          maskAssetId: maskAsset.id,
          targetObjectType: 'floor',
          targetMaterial: 'light-wood',
          materialReferenceAssetIds: [otherMaterialAsset.id],
        },
        inputAssetIds: [sourceAsset.id],
      });

    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('GENERATION_JOB_REFERENCE_ASSET_NOT_FOUND');
  });

  it('creates a model-render generation job with snapshot and source model metadata', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Model render project' });
    const snapshotAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const modelAsset = await createModelAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'model-render',
        prompt: 'render the white model',
        config: {
          sourceImageAssetId: snapshotAsset.id,
          snapshotAssetId: snapshotAsset.id,
          sourceModelAssetId: modelAsset.id,
          modelSnapshotMetadata: {
            sourceType: 'model-snapshot',
            sourceModelAssetId: modelAsset.id,
            snapshotAssetId: snapshotAsset.id,
            bookmarkId: 'view-front-1',
            bookmarkName: 'Exterior view 1',
            cameraPreset: 'exterior-front',
            batchGroupId: 'view-batch-1',
            batchIndex: 0,
            batchCount: 3,
            width: 800,
            height: 600,
            createdAt: new Date().toISOString(),
          },
          modelViewBookmarkId: 'view-front-1',
          modelViewBookmarkName: 'Exterior view 1',
          modelCameraPreset: 'exterior-front',
          modelViewBatchId: 'view-batch-1',
          modelViewBatchIndex: 0,
          modelViewBatchCount: 3,
          modelViewBookmarks: [{ id: 'should-not-be-stored' }],
        },
        inputAssetIds: [snapshotAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job).toMatchObject({
      mode: 'model-render',
      inputAssetIds: [snapshotAsset.id],
      config: {
        sourceModelAssetId: modelAsset.id,
        snapshotAssetId: snapshotAsset.id,
        modelViewBookmarkId: 'view-front-1',
        modelViewBookmarkName: 'Exterior view 1',
        modelCameraPreset: 'exterior-front',
        modelViewBatchId: 'view-batch-1',
        modelViewBatchIndex: 0,
        modelViewBatchCount: 3,
      },
    });
    expect(response.body.data.job.config).not.toHaveProperty('modelViewBookmarks');
  });

  it('creates a model-render job from an uploaded snapshot without a source model asset', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Uploaded model snapshot' });
    const snapshotAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'model-render',
        prompt: 'render the uploaded white model screenshot',
        config: {
          sourceImageAssetId: snapshotAsset.id,
          snapshotAssetId: snapshotAsset.id,
          modelSnapshotMetadata: {
            sourceType: 'model-snapshot',
            inputSource: 'uploaded-snapshot',
            snapshotAssetId: snapshotAsset.id,
            width: 1200,
            height: 800,
            createdAt: new Date().toISOString(),
          },
        },
        inputAssetIds: [snapshotAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job).toMatchObject({
      mode: 'model-render',
      inputAssetIds: [snapshotAsset.id],
      config: {
        sourceImageAssetId: snapshotAsset.id,
        snapshotAssetId: snapshotAsset.id,
      },
    });
    expect(response.body.data.job.config).not.toHaveProperty('sourceModelAssetId');
  });

  it('creates a panorama-roam-render job from a captured panorama image', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Panorama render project' });
    const panoramaAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const modelAsset = await createModelAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'panorama-roam-render',
        prompt: 'render the panorama',
        config: {
          sourceImageAssetId: panoramaAsset.id,
          panoramaAssetId: panoramaAsset.id,
          sourceModelAssetId: modelAsset.id,
          targetWidth: 2048,
          targetHeight: 1024,
          targetAspectRatio: '2:1',
          buildingType: 'commercial architecture',
          spaceType: 'living room',
          renderStyle: 'cinematic realistic',
          atmosphere: 'natural daylight',
        },
        inputAssetIds: [panoramaAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job).toMatchObject({
      mode: 'panorama-roam-render',
      inputAssetIds: [panoramaAsset.id],
      config: {
        sourceImageAssetId: panoramaAsset.id,
        panoramaAssetId: panoramaAsset.id,
        sourceModelAssetId: modelAsset.id,
        targetAspectRatio: '2:1',
        taskType: 'panorama-generation',
        panoramaTaskType: 'panorama-generation',
      },
    });
  });

  it('normalizes panorama-generation task requests to the panorama worker branch', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Panorama generation task project' });
    const panoramaAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'panorama-generation',
        prompt: 'render the uploaded panorama',
        config: {
          sourceImageAssetId: panoramaAsset.id,
          panoramaAssetId: panoramaAsset.id,
          targetAspectRatio: '16:9',
          apiyiAspectRatio: '16:9',
        },
        inputAssetIds: [panoramaAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job).toMatchObject({
      mode: 'panorama-roam-render',
      step: 'panorama_quick_render',
      inputAssetIds: [panoramaAsset.id],
      config: {
        sourceImageAssetId: panoramaAsset.id,
        panoramaAssetId: panoramaAsset.id,
        taskType: 'panorama-generation',
        panoramaTaskType: 'panorama-generation',
        generationKind: 'panorama-generation',
        targetAspectRatio: '2:1',
        aspectRatio: '2:1',
        apiyiAspectRatio: '2:1',
      },
    });
  });

  it('rejects panorama-roam-render jobs without a panorama image asset', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Missing panorama' });
    const panoramaAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'panorama-roam-render',
        prompt: 'render the panorama',
        config: {},
        inputAssetIds: [panoramaAsset.id],
      });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'GENERATION_JOB_PANORAMA_ASSET_REQUIRED' },
    });
  });

  it('rejects model-render jobs without a snapshot image asset field', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Missing snapshot' });
    const snapshotAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'model-render',
        prompt: 'render the white model',
        config: {},
        inputAssetIds: [snapshotAsset.id],
      });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'GENERATION_JOB_SNAPSHOT_ASSET_REQUIRED' },
    });
  });

  it('rejects model-render jobs when source model asset belongs to another user', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Other model owner' });
    const snapshotAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const otherModelAsset = await createModelAssetForUser('other-user');

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'model-render',
        prompt: 'render the white model',
        config: {
          sourceImageAssetId: snapshotAsset.id,
          snapshotAssetId: snapshotAsset.id,
          sourceModelAssetId: otherModelAsset.id,
        },
        inputAssetIds: [snapshotAsset.id],
      });

    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'GENERATION_JOB_SOURCE_MODEL_NOT_FOUND' },
    });
  });

  it('creates an inpaint generation job with full-image mask mode and no mask asset', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Full image inpaint' });
    const ownAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'inpaint',
        prompt: 'repaint the whole image',
        config: { maskMode: 'full-image' },
        inputAssetIds: [ownAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config).toMatchObject({ maskMode: 'full-image' });
    expect(response.body.data.job.config).not.toHaveProperty('maskAssetId');
  });

  it('rejects another user furniture reference asset id', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Own project furniture' });
    const ownAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const otherFurnitureAsset = await createImageAssetForUser('other-user');

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'inpaint',
        prompt: 'replace selected chair',
        config: { editTarget: 'furniture', furnitureReferenceAssetIds: [otherFurnitureAsset.id] },
        inputAssetIds: [ownAsset.id],
      });

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'GENERATION_JOB_REFERENCE_ASSET_NOT_FOUND' },
    });
  });

  it('creates a prompt-only inpaint generation job without mask fields', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Prompt only inpaint' });
    const ownAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'inpaint',
        prompt: 'make the sofa warmer and improve lighting',
        config: {},
        inputAssetIds: [ownAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config).not.toHaveProperty('maskMode');
    expect(response.body.data.job.config).not.toHaveProperty('maskAssetId');
  });

  it('rejects an inpaint asset-mask job without maskAssetId', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Missing mask' });
    const ownAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'inpaint',
        prompt: 'replace selected area',
        config: { maskMode: 'asset-mask' },
        inputAssetIds: [ownAsset.id],
      });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'GENERATION_JOB_MASK_ASSET_REQUIRED' },
    });
  });

  it('rejects an inpaint generation job with invalid mask mode', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Invalid mask mode' });
    const ownAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'inpaint',
        prompt: 'replace selected area',
        config: { maskMode: 'invalid' },
        inputAssetIds: [ownAsset.id],
      });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'GENERATION_JOB_MASK_MODE_INVALID' },
    });
  });

  it('normalizes empty inpaint mask fields as prompt-only editing', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Empty mask fields' });
    const ownAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'inpaint',
        prompt: 'improve the lighting without a drawn mask',
        config: { maskMode: '', maskAssetId: 'image_unused' },
        inputAssetIds: [ownAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config).not.toHaveProperty('maskMode');
    expect(response.body.data.job.config).not.toHaveProperty('maskAssetId');
  });

  it('ignores mask fields on non-inpaint generation jobs', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Style render' });
    const ownAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'style-render',
        prompt: 'render this',
        config: { maskMode: 'asset-mask', maskAssetId: 'image_other' },
        inputAssetIds: [ownAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config).not.toHaveProperty('maskMode');
    expect(response.body.data.job.config).not.toHaveProperty('maskAssetId');
  });

  it('creates a plan-colorize job with default expression config', async () => {
    const originalBalance = await storage.getCreditBalance(DEV_AUTH_USER_ID);
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Plan colorize project' });
    const sourceAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'plan-colorize',
        prompt: '',
        config: {},
        inputAssetIds: [sourceAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job).toMatchObject({
      mode: 'plan-colorize',
      inputAssetIds: [sourceAsset.id],
      config: {
        batchCount: 1,
        drawingType: 'residential',
        template: 'colored-plan',
        enableZoningColor: true,
        enableRoomLabels: false,
        enableFurnitureEnhance: true,
        enableCirculationArrows: false,
        enableScaleEnhance: true,
        enableLandscapeFill: false,
        preserveLinework: true,
        manualRoomLabels: [],
      },
    });
    expect((await storage.getCreditBalance(DEV_AUTH_USER_ID)).balance).toBe(originalBalance.balance - 1);
  });

  it('rejects plan-colorize jobs without a source image', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Missing plan source' });

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'plan-colorize',
        prompt: '',
        config: {},
        inputAssetIds: [],
      });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      ok: false,
      error: {
        code: 'GENERATION_JOB_INPUTS_INVALID',
        message: '\u8bf7\u5148\u4e0a\u4f20\u6216\u9009\u62e9\u4e00\u5f20\u5e73\u9762\u56fe',
      },
    });
  });

  it('normalizes plan-colorize config and rejects another user source image', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Plan ownership' });
    const otherAsset = await createImageAssetForUser('other-plan-user');

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'plan-colorize',
        prompt: '',
        config: {
          drawingType: 'invalid',
          template: 'invalid',
          enableRoomLabels: true,
          enableCirculationArrows: true,
          customPrompt: '  Add labels only where readable.  ',
          manualRoomLabels: ['Lobby', '', 'Meeting'],
        },
        inputAssetIds: [otherAsset.id],
      });

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'GENERATION_JOB_INPUT_ASSET_NOT_FOUND' },
    });
  });

  it('creates a region-material plan-colorize job with compiled prompt and fixed input order', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Region material plan' });
    const source = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const control = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const material = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const region = { id: 'region-1', number: 1, polygon: [[0, 0], [1, 0], [1, 1], [0, 1]] as [number, number][], areaRatio: 1, suggestedName: null, name: 'Kitchen', confidence: 1, maskAssetId: null, maskUrl: null };
    const regionSet = await storage.createFloorPlanRegionSet({
      userId: DEV_AUTH_USER_ID,
      sourceAssetId: source.id,
      width: 100,
      height: 100,
      regions: [region],
      autoRegions: [region],
      overlayAssetId: null,
      overlayUrl: null,
      status: 'confirmed',
      versionNumber: 2,
      lockedAt: new Date().toISOString(),
      confirmedAt: new Date().toISOString(),
    });
    await storage.saveFloorPlanRegionMaterials(regionSet.id, DEV_AUTH_USER_ID, [{
      regionId: region.id,
      materialAssetId: material.id,
      materialName: 'grey anti-slip tile',
      scale: 1,
      rotation: 0,
      direction: 'horizontal',
      jointMode: 'subtle',
      fallbackMode: 'reference',
    }]);

    const response = await request(app).post('/api/generation-jobs').send({
      projectId: project.id,
      mode: 'plan-colorize',
      step: 'plan_colorize',
      prompt: '',
      inputAssetIds: [source.id, control.id, material.id],
      config: {
        generationStep: 'plan_colorize',
        floorPlanMaterialMapping: true,
        sourceImageAssetId: source.id,
        floorPlanControlAssetId: control.id,
        floorPlanRegionSetId: regionSet.id,
        floorPlanMaterialReferenceAssetIds: [material.id],
        floorPlanMaterialAssignments: [{ regionId: region.id, number: 1, roomName: 'Kitchen', materialName: 'grey anti-slip tile', materialAssetId: material.id, fallbackMode: 'reference', scale: 1, rotation: 0, direction: 'horizontal', jointMode: 'subtle' }],
      },
    });

    expect(response.status).toBe(201);
    expect(response.body.data.job.inputAssetIds).toEqual([source.id, control.id, material.id]);
    expect(response.body.data.job.creditCost).toBe(1);
    expect(response.body.data.job.prompt).toContain('Image 1 is the original black-and-white floor plan');
    expect(response.body.data.job.prompt).toContain('Image 2 is the deterministic material placement control image');
    expect(response.body.data.job.prompt).toContain('Region 1: Kitchen');
  });

  it('normalizes image-polish mode and all control values into the generation job', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Image polish config project' });
    const source = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const controls = {
      clarity: 'high',
      lightingOptimization: 'medium',
      materialDetail: 'low',
      removeModelFeel: 'medium',
      colorPreservation: 'high',
      structurePreservation: 'high',
      denoise: 'high',
      shadow: 'medium',
      reflection: 'off',
    };

    const response = await request(app).post('/api/generation-jobs').send({
      projectId: project.id,
      mode: 'inpaint',
      step: 'image_polish',
      prompt: '',
      inputAssetIds: [source.id],
      config: {
        sourceImageAssetId: source.id,
        imagePolishMode: 'conservative',
        imagePolishControls: controls,
      },
    });

    expect(response.status).toBe(201);
    expect(response.body.data.job).toMatchObject({
      mode: 'inpaint',
      step: 'image_polish',
      prompt: expect.stringContaining('\u6267\u884c'),
      config: {
        imagePolishMode: 'conservative',
        imagePolishControls: controls,
        addPeople: false,
        peopleLevel: 'none',
        addPlants: false,
        plantLevel: 'none',
        preserveStrictness: 'strict',
        enhanceMaterials: false,
        promptMode: 'conservative_polish',
        preserveStructure: true,
        preserveCamera: true,
        preserveColor: true,
        aspectRatio: 'source',
        keepOriginalAspectRatio: true,
      },
    });
    expect(response.body.data.job.config.targetAspectRatio).not.toBe('16:9');
    expect(response.body.data.job.config.apiyiAspectRatio).toBeUndefined();
    expect(response.body.data.job.prompt).toContain('严格跟随上传原图的宽高比');
    expect(response.body.data.job.prompt).toContain('\u53cd\u5c04\u4f18\u5316');
    expect(response.body.data.job.prompt).toContain('\u4e25\u7981\u65b0\u589e');
  });

  it('persists image polish optional element settings and compiles asymmetric safety prompts', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Image polish optional controls' });
    const source = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app).post('/api/generation-jobs').send({
      projectId: project.id,
      mode: 'inpaint',
      step: 'image_polish',
      prompt: '',
      inputAssetIds: [source.id],
      config: {
        sourceImageAssetId: source.id,
        imagePolishMode: 'conservative',
        addPeople: true,
        peopleLevel: 'high',
        addPlants: false,
        plantLevel: 'high',
        preserveStrictness: 'standard',
      },
    });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config).toMatchObject({
      addPeople: true,
      peopleLevel: 'high',
      addPlants: false,
      plantLevel: 'none',
      preserveStrictness: 'standard',
    });
    expect(response.body.data.job.prompt).toContain('增加人物：必须增加真实自然的人物');
    expect(response.body.data.job.prompt).toContain('人物数量：增加约16—25名人物');
    expect(response.body.data.job.prompt).toContain('人物是本次唯一允许新增的内容');
    expect(response.body.data.job.prompt).toContain('增加绿植：不增加；不得新增绿植');
    expect(response.body.data.job.prompt).toContain('原图保持强度：标准');
    expect(response.body.data.job.prompt).toContain('仅允许按照人物增强设置新增人物');
    expect(response.body.data.job.prompt).toContain('不得新增绿植');
    expect(response.body.data.job.prompt).not.toContain('严禁新增人物');
    expect(response.body.data.job.prompt).not.toContain('不得新增任何元素');
    expect(response.body.data.job.prompt).not.toContain('保持原图所有对象数量不变');
    expect(response.body.data.job.config.negativePrompt).toContain('新增绿植');
    expect(response.body.data.job.config.negativePrompt).not.toMatch(/people, person|新增人物|行人|访客|工作人员/iu);
    const storedJob = await storage.getGenerationJob(response.body.data.job.id, DEV_AUTH_USER_ID);
    expect(storedJob?.config).toMatchObject({
      addPeople: true,
      peopleLevel: 'high',
      addPlants: false,
      plantLevel: 'none',
      preserveStrictness: 'standard',
    });
  });

  it('maps the legacy enhanceMaterials flag to materialization mode', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Legacy image polish project' });
    const source = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app).post('/api/generation-jobs').send({
      projectId: project.id,
      mode: 'inpaint',
      step: 'image_polish',
      prompt: '',
      inputAssetIds: [source.id],
      config: { sourceImageAssetId: source.id, enhanceMaterials: true },
    });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config).toMatchObject({
      imagePolishMode: 'materialization',
      enhanceMaterials: true,
      promptMode: 'materialization',
    });
    expect(response.body.data.job.prompt).toContain('\u6267\u884c');
  });

  it('accepts an explicit image-polish ratio without changing other generation contracts', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Image polish ratio project' });
    const source = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app).post('/api/generation-jobs').send({
      projectId: project.id,
      mode: 'inpaint',
      step: 'image_polish',
      prompt: '',
      inputAssetIds: [source.id],
      config: {
        sourceImageAssetId: source.id,
        aspectRatio: '21:9',
      },
    });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config).toMatchObject({
      aspectRatio: '21:9',
      targetAspectRatio: '21:9',
      apiyiAspectRatio: '21:9',
      keepOriginalAspectRatio: false,
    });
    expect(response.body.data.job.prompt).toContain('输出必须为 21:9');
    expect(response.body.data.job.prompt).toContain('自然扩图');
  });
});

describe('project soft deletion', () => {
  it('soft deletes the current user project and hides it from reads', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Delete me' });

    const deleteResponse = await request(app).delete(`/api/projects/${encodeURIComponent(project.id)}`);
    const listResponse = await request(app).get('/api/projects');
    const getResponse = await request(app).get(`/api/projects/${encodeURIComponent(project.id)}`);

    expect(deleteResponse.status).toBe(200);
    expect(deleteResponse.body.data.project).toMatchObject({
      id: project.id,
      status: 'archived',
    });
    expect(deleteResponse.body.data.project.deletedAt).toEqual(expect.any(String));
    expect(listResponse.status).toBe(200);
    expect(listResponse.body.data.projects.map((item: { id: string }) => item.id)).not.toContain(project.id);
    expect(getResponse.status).toBe(404);
  });

  it('rejects generation jobs for a deleted project', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Deleted generation target' });
    const ownAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);
    await request(app).delete(`/api/projects/${encodeURIComponent(project.id)}`);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'style-render',
        prompt: 'render this',
        config: {},
        inputAssetIds: [ownAsset.id],
      });

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'PROJECT_NOT_FOUND' },
    });
  });

  it('does not allow deleting another user project', async () => {
    const otherProject = await storage.createProject({ userId: 'other-user', name: 'Other delete target' });

    const response = await request(app).delete(`/api/projects/${encodeURIComponent(otherProject.id)}`);

    expect(response.status).toBe(404);
    expect(await storage.getProject(otherProject.id, 'other-user')).not.toBeNull();
  });

  it('returns 404 when deleting an already deleted project again', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Double delete target' });

    const firstDelete = await request(app).delete(`/api/projects/${encodeURIComponent(project.id)}`);
    const secondDelete = await request(app).delete(`/api/projects/${encodeURIComponent(project.id)}`);

    expect(firstDelete.status).toBe(200);
    expect(secondDelete.status).toBe(404);
  });
});

describe('generation job credits', () => {
  it('rejects job creation when credits are insufficient', async () => {
    const originalBalance = await storage.getCreditBalance(DEV_AUTH_USER_ID);
    await drainDevUserCredits('insufficient');

    try {
      const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'No credits project' });
      const ownAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

      const response = await request(app)
        .post('/api/generation-jobs')
        .send({
          projectId: project.id,
          mode: 'style-render',
          prompt: 'render this',
          config: {},
          inputAssetIds: [ownAsset.id],
        });

      expect(response.status).toBe(402);
      expect(response.body).toMatchObject({
        ok: false,
        error: { code: 'CREDITS_INSUFFICIENT' },
      });
    } finally {
      await restoreDevUserCredits(originalBalance.balance, 'insufficient');
    }
  });

  it('refunds credits when a queued job is cancelled and does not double refund', async () => {
    const originalBalance = await storage.getCreditBalance(DEV_AUTH_USER_ID);
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Cancel refund project' });
    const ownAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const createResponse = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'style-render',
        prompt: 'render this',
        config: {},
        inputAssetIds: [ownAsset.id],
      });

    expect(createResponse.status).toBe(201);
    expect((await storage.getCreditBalance(DEV_AUTH_USER_ID)).balance).toBe(originalBalance.balance - 1);

    const jobId = createResponse.body.data.job.id;
    const firstCancel = await request(app).post(`/api/generation-jobs/${encodeURIComponent(jobId)}/cancel`);
    const secondCancel = await request(app).post(`/api/generation-jobs/${encodeURIComponent(jobId)}/cancel`);
    const transactions = await storage.listCreditTransactions(DEV_AUTH_USER_ID);

    expect(firstCancel.status).toBe(200);
    expect(secondCancel.status).toBe(200);
    expect((await storage.getCreditBalance(DEV_AUTH_USER_ID)).balance).toBe(originalBalance.balance);
    expect(transactions.filter(transaction => transaction.type === 'generate_refund' && transaction.referenceId === jobId)).toHaveLength(1);
  });

  it('clamps legacy batchCount requests to one result and single-image credit cost', async () => {
    const originalBalance = await storage.getCreditBalance(DEV_AUTH_USER_ID);
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Single output clamp project' });
    const ownAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'style-render',
        prompt: 'render one option',
        config: { batchCount: 4 },
        inputAssetIds: [ownAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config.batchCount).toBe(1);
    expect((await storage.getCreditBalance(DEV_AUTH_USER_ID)).balance).toBe(originalBalance.balance - 1);
  });

  it('creates design-variants jobs with batchCount 2 and charges two outputs', async () => {
    const originalBalance = await storage.getCreditBalance(DEV_AUTH_USER_ID);
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Design variants two' });
    const ownAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'design-variants',
        prompt: '',
        config: { batchCount: 2, variantStrategy: 'style-matrix', variantStyles: [] },
        inputAssetIds: [ownAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config).toMatchObject({
      batchCount: 2,
      variantStrategy: 'style-matrix',
      variantStyles: ['modern-minimal', 'light-luxury'],
      selectedStyleIds: ['modern-minimal', 'light-luxury'],
      qualityPreset: 'cinematic-4k',
      apiyiImageSize: '4K',
      preserveArchitecture: true,
      preserveSpatialLayout: true,
      preserveCamera: true,
      preserveHardscapeFramework: true,
      preserveFurnitureLayout: true,
    });
    expect((await storage.getCreditBalance(DEV_AUTH_USER_ID)).balance).toBe(originalBalance.balance - 2);
  });

  it('creates design-variants jobs with default batchCount 1 and charges one output', async () => {
    const originalBalance = await storage.getCreditBalance(DEV_AUTH_USER_ID);
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Design variants four' });
    const ownAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'design-variants',
        prompt: '',
        config: {},
        inputAssetIds: [ownAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config.batchCount).toBe(1);
    expect(response.body.data.job.config.variantStyles).toEqual(['modern-minimal']);
    expect((await storage.getCreditBalance(DEV_AUTH_USER_ID)).balance).toBe(originalBalance.balance - 1);
  });

  it('creates design-variants jobs with batchCount 6 and charges six outputs', async () => {
    const originalBalance = await storage.getCreditBalance(DEV_AUTH_USER_ID);
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Design variants six' });
    const ownAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'design-variants',
        prompt: '',
        config: { batchCount: 6, variantStrategy: 'style-matrix', variantStyles: ['modern-minimal', 'modern-minimal'] },
        inputAssetIds: [ownAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config.batchCount).toBe(6);
    expect(response.body.data.job.config.variantStyles).toHaveLength(6);
    expect(new Set(response.body.data.job.config.variantStyles).size).toBe(6);
    expect((await storage.getCreditBalance(DEV_AUTH_USER_ID)).balance).toBe(originalBalance.balance - 6);
  });

  it('creates design-variants jobs with batchCount 8 and charges eight outputs', async () => {
    const originalBalance = await storage.getCreditBalance(DEV_AUTH_USER_ID);
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Design variants eight' });
    const ownAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'design-variants',
        prompt: '',
        config: {
          batchCount: 8,
          stylePackId: 'hotel',
          variantStrategy: 'style-matrix',
          variantNames: ['Modern A', 'Natural B'],
        },
        inputAssetIds: [ownAsset.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config).toMatchObject({
      batchCount: 8,
      stylePackId: 'hotel',
      variantNames: ['Modern A', 'Natural B'],
      qualityPreset: 'cinematic-4k',
      apiyiImageSize: '4K',
    });
    expect(response.body.data.job.config.variantStyles).toHaveLength(8);
    expect(new Set(response.body.data.job.config.variantStyles).size).toBe(8);
    expect((await storage.getCreditBalance(DEV_AUTH_USER_ID)).balance).toBe(originalBalance.balance - 8);
  });

  it.each([3, 5, 7, 9])('rejects invalid design-variants batchCount %s', async (batchCount) => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: `Invalid variant ${batchCount}` });
    const ownAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'design-variants',
        prompt: '',
        config: { batchCount },
        inputAssetIds: [ownAsset.id],
      });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'GENERATION_JOB_BATCH_COUNT_INVALID' },
    });
  });

  it('rejects design-variants jobs without input asset ids', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Missing variant reference' });

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'design-variants',
        prompt: '',
        config: { batchCount: 4, variantStrategy: 'style-matrix' },
        inputAssetIds: [],
      });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      ok: false,
      error: {
        code: 'GENERATION_JOB_INPUTS_INVALID',
        message: '\u8bf7\u5148\u4e0a\u4f20\u6216\u9009\u62e9\u53c2\u8003\u56fe',
      },
    });
  });

  it('generates and saves all design-variants results sequentially with mock provider', async () => {
    const originalWorkerDisabled = process.env.ARCHAI_DISABLE_GENERATION_WORKER;
    process.env.ARCHAI_DISABLE_GENERATION_WORKER = 'false';
    apiYiRequestBodies.length = 0;

    try {
      const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Variant worker project' });
      const ownAsset = await storage.createImageAsset({
        userId: DEV_AUTH_USER_ID,
        url: `data:image/png;base64,${validOnePixelPng.toString('base64')}`,
        filename: 'variant-input.png',
        mimeType: 'image/png',
        size: validOnePixelPng.length,
      });

      const response = await request(app)
        .post('/api/generation-jobs')
        .send({
          projectId: project.id,
          mode: 'design-variants',
          prompt: '',
          config: {
            batchCount: 8,
            variantStrategy: 'style-matrix',
            stylePackId: 'interior-common',
            variantStyles: ['modern-minimal', 'light-luxury', 'modern-oriental', 'new-chinese', 'mediterranean', 'japanese-wabi-sabi', 'industrial', 'french-modern'],
            variantNames: ['Scheme A', 'Scheme B', 'Scheme C', 'Scheme D', 'Scheme E', 'Scheme F', 'Scheme G', 'Scheme H'],
            variantDiversity: 'high',
            variantMatrixVariables: ['material-system', 'color-system', 'lighting-atmosphere', 'overall-design-style'],
            variantVariableLocks: ['furniture-layout'],
            parentResultId: 'parent-result-1',
            parentJobId: 'parent-job-1',
            variantMatrix: [{
              variantIndex: 0,
              changedVariables: ['material-system', 'color-system', 'lighting-atmosphere', 'overall-design-style'],
              lockedVariables: ['furniture-layout'],
              values: {
                'material-system': 'light stone + wood veneer',
                'color-system': 'warm neutral palette',
                'lighting-atmosphere': 'bright even natural light',
                'furniture-layout': 'open seating layout',
                'overall-design-style': 'modern minimalist',
              },
              description: 'Modern minimalist scheme emphasizing materials, color, and daylight.',
              differenceSummary: 'Changed materials, colors, and lighting compared with the original.',
              parentResultId: 'parent-result-1',
              parentJobId: 'parent-job-1',
            }],
            customPrompt: 'Keep the original layout and camera angle.',
          },
          inputAssetIds: [ownAsset.id],
        });

      expect(response.status).toBe(201);
      const job = await waitForGenerationJob(response.body.data.job.id, 'succeeded');
      const results = await storage.listGenerationResults(job.id, DEV_AUTH_USER_ID);

      expect(job.outputAssetIds).toHaveLength(8);
      expect(job.outputAssetId).toBe(job.outputAssetIds?.[0]);
      expect(results).toHaveLength(8);
      expect(apiYiRequestBodies).toHaveLength(8);
      const requestPrompts = apiYiRequestBodies.map(readApiYiRequestPrompt);
      expect(new Set(requestPrompts).size).toBe(8);
      expect(requestPrompts[0]).toContain('StylePresetId: modern-minimal');
      expect(requestPrompts[0]).toContain('严格保持建筑主体结构不变');
      expect(requestPrompts[0]).toContain('电影级高端建筑可视化渲染');
      expect(requestPrompts[0]).toContain('4K超高清');
      expect(readApiYiRequestImageSize(apiYiRequestBodies[0])).toBe('4K');
      expect(results[0]).toMatchObject({ isSelected: true, isFavorite: false });
      expect(results[1]).toMatchObject({ isSelected: false, isFavorite: false });
      expect(results.map(result => result.metadata?.variantStyle)).toEqual(['modern-minimal', 'light-luxury', 'modern-oriental', 'new-chinese', 'mediterranean', 'japanese-wabi-sabi', 'industrial', 'french-modern']);
      expect(results[0].metadata).toMatchObject({
        variantIndex: 0,
        variantCode: 'A',
        variantName: 'Scheme A',
        stylePresetId: 'modern-minimal',
        selectedStyleName: '现代简约',
        styleCluster: 'modern',
        qualityPreset: 'cinematic-4k',
        requestedImageSize: '4K',
        imageSize: '4K',
        generatedWidth: 1,
        generatedHeight: 1,
        finalWidth: 1,
        finalHeight: 1,
        upscaled: false,
        stylePackId: 'interior-common',
        variantDiversity: 'high',
        changedVariables: ['material-system', 'color-system', 'lighting-atmosphere', 'overall-design-style'],
        lockedVariables: ['furniture-layout'],
        differenceSummary: 'Changed materials, colors, and lighting compared with the original.',
        reportNarrative: expect.stringContaining('Scheme A'),
        parentResultId: 'parent-result-1',
        parentJobId: 'parent-job-1',
        relationshipType: 'derived-variant',
      });
    } finally {
      process.env.ARCHAI_DISABLE_GENERATION_WORKER = originalWorkerDisabled;
    }
  });

  it('stores image-polish mode, controls, and compiled prompt in result metadata', async () => {
    const originalWorkerDisabled = process.env.ARCHAI_DISABLE_GENERATION_WORKER;
    process.env.ARCHAI_DISABLE_GENERATION_WORKER = 'false';

    try {
      const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Image polish worker project' });
      const sourceAsset = await storage.createImageAsset({
        userId: DEV_AUTH_USER_ID,
        url: `data:image/png;base64,${validOnePixelPng.toString('base64')}`,
        filename: 'image-polish-input.png',
        mimeType: 'image/png',
        size: validOnePixelPng.length,
      });
      const controls = {
        clarity: 'high',
        lightingOptimization: 'high',
        materialDetail: 'high',
        removeModelFeel: 'high',
        colorPreservation: 'medium',
        structurePreservation: 'high',
        denoise: 'medium',
        shadow: 'high',
        reflection: 'medium',
      };

      const response = await request(app).post('/api/generation-jobs').send({
        projectId: project.id,
        mode: 'inpaint',
        step: 'image_polish',
        prompt: '',
        inputAssetIds: [sourceAsset.id],
        config: {
          sourceImageAssetId: sourceAsset.id,
          imagePolishMode: 'white-model-materialization',
          imagePolishControls: controls,
          addPeople: true,
          peopleLevel: 'medium',
          addPlants: false,
          plantLevel: 'none',
          preserveStrictness: 'strict',
        },
      });

      expect(response.status).toBe(201);
      const job = await waitForGenerationJob(response.body.data.job.id, 'succeeded');
      const results = await storage.listGenerationResults(job.id, DEV_AUTH_USER_ID);

      expect(results).toHaveLength(1);
      expect(results[0].metadata).toMatchObject({
        step: 'image_polish',
        sourceImageAssetId: sourceAsset.id,
        imagePolishMode: 'materialization',
        imagePolishControls: controls,
        addPeople: true,
        peopleLevel: 'medium',
        addPlants: false,
        plantLevel: 'none',
        preserveStrictness: 'strict',
        enhanceMaterials: true,
        promptMode: 'materialization',
        compiledPrompt: expect.stringContaining('人物数量：增加约8—15名人物'),
      });
      expect(results[0].metadata?.compiledPrompt).not.toContain('严禁新增人物');
    } finally {
      process.env.ARCHAI_DISABLE_GENERATION_WORKER = originalWorkerDisabled;
    }
  });

  it('stores model camera bookmark and batch relationship in result metadata', async () => {
    const originalWorkerDisabled = process.env.ARCHAI_DISABLE_GENERATION_WORKER;
    process.env.ARCHAI_DISABLE_GENERATION_WORKER = 'false';

    try {
      const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Model view batch worker project' });
      const snapshotAsset = await storage.createImageAsset({
        userId: DEV_AUTH_USER_ID,
        url: `data:image/png;base64,${validOnePixelPng.toString('base64')}`,
        filename: 'model-view-front.png',
        mimeType: 'image/png',
        size: validOnePixelPng.length,
      });
      const modelAsset = await createModelAssetForUser(DEV_AUTH_USER_ID);
      const metadata = {
        sourceType: 'model-snapshot',
        inputSource: 'model-capture',
        sourceModelAssetId: modelAsset.id,
        snapshotAssetId: snapshotAsset.id,
        bookmarkId: 'view-front-1',
        bookmarkName: 'Exterior view 1',
        cameraPreset: 'exterior-front',
        batchGroupId: 'view-batch-1',
        batchIndex: 0,
        batchCount: 2,
        width: 1,
        height: 1,
        edgesEnabled: true,
        createdAt: new Date().toISOString(),
      };

      const response = await request(app).post('/api/generation-jobs').send({
        projectId: project.id,
        mode: 'model-render',
        step: 'model_snapshot_render',
        prompt: 'render this model view',
        inputAssetIds: [snapshotAsset.id],
        config: {
          sourceImageAssetId: snapshotAsset.id,
          snapshotAssetId: snapshotAsset.id,
          sourceModelAssetId: modelAsset.id,
          modelSnapshotMetadata: metadata,
          modelViewBookmarkId: 'view-front-1',
          modelViewBookmarkName: 'Exterior view 1',
          modelCameraPreset: 'exterior-front',
          modelViewBatchId: 'view-batch-1',
          modelViewBatchIndex: 0,
          modelViewBatchCount: 2,
        },
      });

      expect(response.status).toBe(201);
      const job = await waitForGenerationJob(response.body.data.job.id, 'succeeded');
      const results = await storage.listGenerationResults(job.id, DEV_AUTH_USER_ID);
      expect(results[0].metadata).toMatchObject({
        mode: 'model-render',
        step: 'model_snapshot_render',
        sourceModelAssetId: modelAsset.id,
        snapshotAssetId: snapshotAsset.id,
        modelViewBookmarkId: 'view-front-1',
        modelViewBookmarkName: 'Exterior view 1',
        modelCameraPreset: 'exterior-front',
        modelViewBatchId: 'view-batch-1',
        modelViewBatchIndex: 0,
        modelViewBatchCount: 2,
        modelSnapshotMetadata: expect.objectContaining({
          bookmarkId: 'view-front-1',
          cameraPreset: 'exterior-front',
          edgesEnabled: true,
        }),
      });
    } finally {
      process.env.ARCHAI_DISABLE_GENERATION_WORKER = originalWorkerDisabled;
    }
  });

  it('generates material-replace with mock provider and saves one selected result', async () => {
    const originalWorkerDisabled = process.env.ARCHAI_DISABLE_GENERATION_WORKER;
    process.env.ARCHAI_DISABLE_GENERATION_WORKER = 'false';

    try {
      const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Material replace worker project' });
      const sourceAsset = await storage.createImageAsset({
        userId: DEV_AUTH_USER_ID,
        url: `data:image/png;base64,${validOnePixelPng.toString('base64')}`,
        filename: 'material-input.png',
        mimeType: 'image/png',
        size: validOnePixelPng.length,
      });
      const maskAsset = await storage.createImageAsset({
        userId: DEV_AUTH_USER_ID,
        url: `data:image/png;base64,${validOnePixelPng.toString('base64')}`,
        filename: 'material-mask.png',
        mimeType: 'image/png',
        size: validOnePixelPng.length,
      });

      const response = await request(app)
        .post('/api/generation-jobs')
        .send({
          projectId: project.id,
          mode: 'material-replace',
          prompt: '',
          config: {
            editMode: 'mask',
            sourceImageAssetId: sourceAsset.id,
            maskMode: 'asset-mask',
            maskAssetId: maskAsset.id,
            targetObjectType: 'wall',
            targetMaterial: 'microcement',
            customMaterialPrompt: 'Use a calm warm gray finish.',
          },
          inputAssetIds: [sourceAsset.id],
        });

      expect(response.status).toBe(201);
      const job = await waitForGenerationJob(response.body.data.job.id, 'succeeded');
      const results = await storage.listGenerationResults(job.id, DEV_AUTH_USER_ID);

      expect(job.mode).toBe('material-replace');
      expect(job.outputAssetIds).toHaveLength(1);
      expect(job.outputAssetId).toBe(job.outputAssetIds?.[0]);
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ isSelected: true, isFavorite: false });
      expect(results[0].metadata?.mode).toBe('material-replace');
    } finally {
      process.env.ARCHAI_DISABLE_GENERATION_WORKER = originalWorkerDisabled;
    }
  });

  it('generates smart-type material-replace without mask using mock provider', async () => {
    const originalWorkerDisabled = process.env.ARCHAI_DISABLE_GENERATION_WORKER;
    process.env.ARCHAI_DISABLE_GENERATION_WORKER = 'false';

    try {
      const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Smart material replace worker project' });
      const sourceAsset = await storage.createImageAsset({
        userId: DEV_AUTH_USER_ID,
        url: `data:image/png;base64,${validOnePixelPng.toString('base64')}`,
        filename: 'smart-material-input.png',
        mimeType: 'image/png',
        size: validOnePixelPng.length,
      });

      const response = await request(app)
        .post('/api/generation-jobs')
        .send({
          projectId: project.id,
          mode: 'material-replace',
          prompt: '',
          config: {
            editMode: 'smart-type',
            sourceImageAssetId: sourceAsset.id,
            targetObjectType: 'floor',
            targetMaterial: 'dark-wood',
          },
          inputAssetIds: [sourceAsset.id],
        });

      expect(response.status).toBe(201);
      const job = await waitForGenerationJob(response.body.data.job.id, 'succeeded');
      const results = await storage.listGenerationResults(job.id, DEV_AUTH_USER_ID);

      expect(job.mode).toBe('material-replace');
      expect(job.config).not.toHaveProperty('maskMode');
      expect(results).toHaveLength(1);
      expect(results[0].metadata?.mode).toBe('material-replace');
    } finally {
      process.env.ARCHAI_DISABLE_GENERATION_WORKER = originalWorkerDisabled;
    }
  });

  it('generates plan-colorize with mock provider and saves expression metadata', async () => {
    const originalWorkerDisabled = process.env.ARCHAI_DISABLE_GENERATION_WORKER;
    process.env.ARCHAI_DISABLE_GENERATION_WORKER = 'false';

    try {
      const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Plan colorize worker project' });
      const sourceAsset = await storage.createImageAsset({
        userId: DEV_AUTH_USER_ID,
        url: `data:image/png;base64,${validOnePixelPng.toString('base64')}`,
        filename: 'plan-input.png',
        mimeType: 'image/png',
        size: validOnePixelPng.length,
      });

      const response = await request(app)
        .post('/api/generation-jobs')
        .send({
          projectId: project.id,
          mode: 'plan-colorize',
          prompt: '',
          config: {
            drawingType: 'landscape',
            template: 'landscape-plan',
            enableRoomLabels: true,
            enableCirculationArrows: true,
            enableLandscapeFill: true,
            preserveLinework: true,
            manualRoomLabels: ['Entry Plaza', 'Garden'],
            customPrompt: 'Use soft green landscape fills.',
          },
          inputAssetIds: [sourceAsset.id],
        });

      expect(response.status).toBe(201);
      expect(response.body.data.job.config.customPrompt).toBe('Use soft green landscape fills.');
      const job = await waitForGenerationJob(response.body.data.job.id, 'succeeded');
      const results = await storage.listGenerationResults(job.id, DEV_AUTH_USER_ID);

      expect(job.mode).toBe('plan-colorize');
      expect(job.outputAssetIds).toHaveLength(1);
      expect(job.outputAssetId).toBe(job.outputAssetIds?.[0]);
      expect(results).toHaveLength(1);
      expect(results[0]).toMatchObject({ isSelected: true, isFavorite: false });
      expect(results[0].metadata).toMatchObject({
        mode: 'plan-colorize',
        drawingType: 'landscape',
        template: 'landscape-plan',
        enableRoomLabels: true,
        enableCirculationArrows: true,
        enableLandscapeFill: true,
        preserveLinework: true,
      });
      expect(JSON.stringify(results[0].metadata)).not.toMatch(/undefined|null/);
    } finally {
      process.env.ARCHAI_DISABLE_GENERATION_WORKER = originalWorkerDisabled;
    }
  });

  it('refunds credits when a job fails and does not double refund', async () => {
    const originalBalance = await storage.getCreditBalance(DEV_AUTH_USER_ID);
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Failed refund project' });
    const ownAsset = await createImageAssetForUser(DEV_AUTH_USER_ID);

    const createResponse = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'style-render',
        prompt: 'render this',
        config: {},
        inputAssetIds: [ownAsset.id],
      });

    expect(createResponse.status).toBe(201);
    const jobId = createResponse.body.data.job.id;
    await storage.updateGenerationJob(jobId, {
      status: 'failed',
      progress: 100,
      errorMessage: 'Provider returned an invalid image data URL.',
      finishedAt: new Date().toISOString(),
    });

    await generationService.refundGenerationJobCredits(jobId);
    await generationService.refundGenerationJobCredits(jobId);

    const transactions = await storage.listCreditTransactions(DEV_AUTH_USER_ID);
    expect((await storage.getCreditBalance(DEV_AUTH_USER_ID)).balance).toBe(originalBalance.balance);
    expect(transactions.filter(transaction => transaction.type === 'generate_refund' && transaction.referenceId === jobId)).toHaveLength(1);
  });
});

describe('generation worker image inputs', () => {
  it('downloads a Supabase-style public image URL before sending provider input', async () => {
    const originalWorkerDisabled = process.env.ARCHAI_DISABLE_GENERATION_WORKER;
    const originalApiKey = process.env.APIYI_API_KEY;
    const originalFetch = globalThis.fetch;
    const imageServer = createServer((req, res) => {
      if (req.url === '/storage/v1/object/public/archai-assets/users/dev-user/images/input.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' });
        res.end(validOnePixelPng);
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>(resolve => imageServer.listen(0, '127.0.0.1', resolve));

    try {
      process.env.ARCHAI_DISABLE_GENERATION_WORKER = 'false';
      process.env.APIYI_API_KEY = 'test-key';
      vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        const targetUrl = String(url);
        if (targetUrl.includes('api.apiyi.com')) {
          return new Response(JSON.stringify({
            candidates: [{
              content: {
                parts: [{
                  inlineData: {
                    mimeType: 'image/png',
                    data: validOnePixelPng.toString('base64'),
                  },
                }],
              },
            }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return originalFetch(url, init);
      }) as typeof fetch);
      const address = imageServer.address() as AddressInfo;
      const publicImageUrl = `http://127.0.0.1:${address.port}/storage/v1/object/public/archai-assets/users/dev-user/images/input.png`;
      const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Remote storage input' });
      const remoteAsset = await storage.createImageAsset({
        userId: DEV_AUTH_USER_ID,
        url: publicImageUrl,
        filename: 'users/dev-user/images/input.png',
        mimeType: 'image/png',
        size: validOnePixelPng.length,
      });

      const response = await request(app)
        .post('/api/generation-jobs')
        .send({
          projectId: project.id,
          mode: 'style-render',
          prompt: 'render remote storage input',
          config: {},
          inputAssetIds: [remoteAsset.id],
        });

      expect(response.status).toBe(201);
      const job = await waitForGenerationJob(response.body.data.job.id, 'succeeded');

      expect(job.status).toBe('succeeded');
      expect(job.outputAssetId).toEqual(expect.any(String));
      expect(job.diagnostics?.images?.inputImages).toBe(1);
      expect(job.diagnostics?.images?.qualityMode).toBe('fast');
      expect(job.diagnostics?.images?.payloadBytesApprox).toEqual(expect.any(Number));
      expect(job.diagnostics?.images?.referenceCount).toBe(0);
      expect(job.diagnostics?.timing?.providerMs).toEqual(expect.any(Number));
      expect(job.diagnostics?.provider?.providerMs).toEqual(expect.any(Number));
      expect(job.diagnostics?.provider?.name).toBe('apiyi');
      expect(job.diagnostics?.images?.prepared?.[0]).toMatchObject({
        role: 'input',
        mime: expect.stringMatching(/^image\//u),
      });
    } finally {
      process.env.ARCHAI_DISABLE_GENERATION_WORKER = originalWorkerDisabled;
      if (originalApiKey === undefined) delete process.env.APIYI_API_KEY;
      else process.env.APIYI_API_KEY = originalApiKey;
      vi.unstubAllGlobals();
      await new Promise<void>((resolve, reject) => {
        imageServer.close(error => (error ? reject(error) : resolve()));
      });
    }
  });
});

describe('legacy generation endpoints', () => {
  it('remain available only when explicitly enabled and use the fixed API易 provider', async () => {
    const originalLegacyFlag = process.env.ENABLE_LEGACY_GENERATION_ENDPOINTS;
    const originalApiKey = process.env.APIYI_API_KEY;
    process.env.ENABLE_LEGACY_GENERATION_ENDPOINTS = 'true';
    process.env.APIYI_API_KEY = 'test-key';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      candidates: [{
        content: {
          parts: [{
            inlineData: {
              mimeType: 'image/png',
              data: validOnePixelPng.toString('base64'),
            },
          }],
        },
      }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch);

    try {
      const response = await request(app)
        .post('/api/generate/style-render')
        .send({
          inputImageDataUrl: tinyPngDataUrl,
          prompt: 'render this',
          config: {},
        });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        provider: 'apiyi',
      });
      expect(response.body.imageDataUrl).toMatch(/^data:image\/png;base64,/u);
    } finally {
      if (originalLegacyFlag === undefined) {
        delete process.env.ENABLE_LEGACY_GENERATION_ENDPOINTS;
      } else {
        process.env.ENABLE_LEGACY_GENERATION_ENDPOINTS = originalLegacyFlag;
      }
      if (originalApiKey === undefined) delete process.env.APIYI_API_KEY;
      else process.env.APIYI_API_KEY = originalApiKey;
      vi.unstubAllGlobals();
    }
  });

  it('requires authentication even when explicitly enabled for debugging', async () => {
    const originalAuthMode = process.env.AUTH_MODE;
    const originalLegacyFlag = process.env.ENABLE_LEGACY_GENERATION_ENDPOINTS;
    process.env.AUTH_MODE = 'unknown';
    process.env.ENABLE_LEGACY_GENERATION_ENDPOINTS = 'true';

    try {
      const response = await request(app)
        .post('/api/generate/style-render')
        .send({
          inputImageDataUrl: tinyPngDataUrl,
          prompt: 'render this',
          config: {},
        });

      expect(response.status).toBe(401);
      expect(response.body).toMatchObject({
        ok: false,
        error: { code: 'AUTH_REQUIRED' },
      });
    } finally {
      restoreEnv('AUTH_MODE', originalAuthMode);
      restoreEnv('ENABLE_LEGACY_GENERATION_ENDPOINTS', originalLegacyFlag);
    }
  });

  it('are disabled by default in production-like configuration', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const originalLegacyFlag = process.env.ENABLE_LEGACY_GENERATION_ENDPOINTS;
    process.env.NODE_ENV = 'production';
    delete process.env.ENABLE_LEGACY_GENERATION_ENDPOINTS;

    try {
      const response = await request(app)
        .post('/api/generate/style-render')
        .send({
          inputImageDataUrl: tinyPngDataUrl,
          prompt: 'render this',
          config: {},
        });

      expect(response.status).toBe(404);
      expect(response.body).toMatchObject({
        ok: false,
        error: { code: 'LEGACY_GENERATION_ENDPOINT_DISABLED' },
      });
    } finally {
      if (originalNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = originalNodeEnv;
      }

      if (originalLegacyFlag === undefined) {
        delete process.env.ENABLE_LEGACY_GENERATION_ENDPOINTS;
      } else {
        process.env.ENABLE_LEGACY_GENERATION_ENDPOINTS = originalLegacyFlag;
      }
    }
  });
});

describe('public share links', () => {
  it('does not expose a private project without a share token', async () => {
    const response = await request(app).get('/api/share/not-a-real-token');

    expect(response.status).toBe(404);
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'SHARE_LINK_NOT_FOUND' },
    });
  });

  it('returns only the public share payload for a valid share link', async () => {
    const project = await storage.createProject({
      userId: DEV_AUTH_USER_ID,
      name: 'Shared project',
      description: 'Public preview',
    });
    await storage.createGenerationRecord({
      userId: DEV_AUTH_USER_ID,
      projectId: project.id,
      mode: 'style-render',
      prompt: 'public prompt',
      inputImageUrl: '/uploads/input.png',
      outputImageUrl: '/uploads/output.png',
      provider: 'mock',
      status: 'succeeded',
    });

    const createShare = await request(app)
      .post(`/api/projects/${encodeURIComponent(project.id)}/share-links`)
      .send({});

    expect(createShare.status).toBe(201);
    const token = createShare.body.data.shareLink.token;

    const listed = await request(app)
      .get(`/api/projects/${encodeURIComponent(project.id)}/share-links`);
    expect(listed.status).toBe(200);
    expect(listed.body.data.shareLinks).toEqual([
      expect.objectContaining({ token, projectId: project.id }),
    ]);

    const response = await request(app).get(`/api/share/${encodeURIComponent(token)}`);

    expect(response.status).toBe(200);
    expect(response.body.data.share).toMatchObject({
      project: { name: 'Shared project', description: 'Public preview' },
      generations: [{ prompt: 'public prompt', outputImageUrl: '/uploads/output.png' }],
    });
    expect(response.body.data.share).not.toHaveProperty('userId');
    expect(response.body.data.share.project).not.toHaveProperty('userId');
    expect(response.body.data.share.generations[0]).not.toHaveProperty('userId');
    expect(response.body.data.share.generations[0]).not.toHaveProperty('projectId');
  });
});

describe('asset uploads', () => {
  it('uploads a valid image asset', async () => {
    const response = await request(app)
      .post('/api/assets/images')
      .attach('file', tinyPngBuffer(), { filename: 'floor.png', contentType: 'image/png' });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        asset: {
          userId: DEV_AUTH_USER_ID,
          filename: expect.stringMatching(/\.png$/),
          mimeType: 'image/png',
        },
      },
    });
  });

  it.each([
    ['UPPER.JPG', 'application/octet-stream'],
    ['legacy.jfif', 'image/pjpeg'],
    ['alias.PNG', 'image/x-png'],
  ])('accepts an image named %s with MIME %s based on its file header', async (filename, contentType) => {
    const content = filename.toLowerCase().endsWith('.png')
      ? tinyPngBuffer()
      : Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
    const response = await request(app)
      .post('/api/assets/images')
      .attach('file', content, { filename, contentType });

    expect(response.status).toBe(201);
    expect(response.body.data.asset.mimeType).toBe(filename.toLowerCase().endsWith('.png') ? 'image/png' : 'image/jpeg');
  });

  it('uses the detected file header when declared MIME and extension disagree', async () => {
    const response = await request(app)
      .post('/api/assets/images')
      .attach('file', tinyPngBuffer(), { filename: 'mismatch.jpg', contentType: 'image/jpeg' });

    expect(response.status).toBe(201);
    expect(response.body.data.asset.mimeType).toBe('image/png');
    expect(response.body.data.asset.filename).toMatch(/\.png$/u);
  });

  it('rejects non-image content disguised as an image', async () => {
    const response = await request(app)
      .post('/api/assets/images')
      .attach('file', Buffer.from('not actually an image'), { filename: 'fake.png', contentType: 'image/png' });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'UPLOAD_IMAGE_TYPE_INVALID' },
    });
    expect(response.body.error.message).toContain('PNG');
  });

  it('rejects an oversized image upload', async () => {
    const oversizedPng = Buffer.concat([tinyPngBuffer(), Buffer.alloc(200)]);

    const response = await request(app)
      .post('/api/assets/images')
      .attach('file', oversizedPng, { filename: 'large.png', contentType: 'image/png' });

    expect(response.status).toBe(413);
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'UPLOAD_FILE_TOO_LARGE' },
    });
    expect(response.body.error.message).toContain('\u56fe\u7247\u6587\u4ef6\u8fc7\u5927');
  });

  it.each([
    ['jpg', Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0x00]), Buffer.alloc(200)]), 'image/jpeg'],
    ['png', Buffer.concat([tinyPngBuffer(), Buffer.alloc(200)]), 'image/png'],
    ['webp', Buffer.concat([webpHeaderBuffer(), Buffer.alloc(200)]), 'image/webp'],
  ])('uses the image upload limit for oversized .%s images', async (extension, content, contentType) => {
    const response = await request(app)
      .post('/api/assets/images')
      .attach('file', content, { filename: `large.${extension}`, contentType });

    expect(response.status).toBe(413);
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'UPLOAD_FILE_TOO_LARGE' },
    });
    expect(response.body.error.message).toContain('\u56fe\u7247\u6587\u4ef6\u8fc7\u5927');
  });

  it('rejects multipart uploads without a file field', async () => {
    const response = await request(app)
      .post('/api/assets/images')
      .field('name', 'missing-file');

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'UPLOAD_FILE_MISSING' },
    });
  });

  it.each([
    ['glb', Buffer.from('glTFmock'), 'model/gltf-binary'],
    ['gltf', Buffer.from('{"asset":{"version":"2.0"}}'), 'model/gltf+json'],
    ['obj', Buffer.from('o cube\nv 0 0 0\nf 1 1 1\n'), 'application/octet-stream'],
    ['dae', Buffer.from('<?xml version="1.0"?><COLLADA></COLLADA>'), 'application/octet-stream'],
    ['stl', Buffer.from([0, 1, 2, 3, 4, 5]), 'application/octet-stream'],
  ])('uploads a valid .%s model asset', async (extension, content, contentType) => {
    const response = await request(app)
      .post('/api/assets/models')
      .attach('file', content, { filename: `model.${extension}`, contentType });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        asset: {
          userId: DEV_AUTH_USER_ID,
          fileType: extension,
          format: extension,
          originalFilename: `model.${extension}`,
          mimeType: expect.any(String),
          size: content.length,
        },
      },
    });
  });

  it('allows a .glb model over 50MB when it is below the 600MB model limit', async () => {
    const fiftyOneMbGlb = Buffer.concat([
      Buffer.from('glTF'),
      Buffer.alloc(51 * 1024 * 1024 - 4),
    ]);

    const response = await request(app)
      .post('/api/assets/models')
      .attach('file', fiftyOneMbGlb, { filename: 'large-model.glb', contentType: 'model/gltf-binary' });

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      ok: true,
      data: {
        asset: {
          fileType: 'glb',
          format: 'glb',
          size: fiftyOneMbGlb.length,
          metadata: {
            optimizationStatus: expect.stringMatching(/pending|processing|succeeded|failed|skipped/),
            originalFileSize: fiftyOneMbGlb.length,
          },
        },
      },
    });
  });

  it('marks large STL uploads for model preview optimization without failing upload', async () => {
    const originalThreshold = process.env.MODEL_OPTIMIZATION_THRESHOLD_MB;
    process.env.MODEL_OPTIMIZATION_THRESHOLD_MB = '0';

    try {
      const response = await request(app)
        .post('/api/assets/models')
        .attach('file', Buffer.from([0, 1, 2, 3, 4, 5]), { filename: 'large-preview.stl', contentType: 'application/octet-stream' });

      expect(response.status).toBe(201);
      expect(response.body.data.asset).toMatchObject({
        fileType: 'stl',
        metadata: {
          originalUrl: expect.any(String),
          format: 'stl',
          originalFileSize: 6,
          optimizationStatus: 'pending',
        },
      });

      const assetId = response.body.data.asset.id;
      const getResponse = await request(app).get(`/api/assets/models/${encodeURIComponent(assetId)}`);
      expect(getResponse.status).toBe(200);
      expect(getResponse.body.data.asset.metadata).toMatchObject({
        format: 'stl',
        originalFileSize: 6,
      });
    } finally {
      if (originalThreshold === undefined) delete process.env.MODEL_OPTIMIZATION_THRESHOLD_MB;
      else process.env.MODEL_OPTIMIZATION_THRESHOLD_MB = originalThreshold;
    }
  });

  it('can manually trigger optimization for an uploaded GLB and write preview urls', async () => {
    const { setModelOptimizationRunnerForTests } = await import('./modelOptimizationService');
    const { writeFile } = await import('node:fs/promises');
    setModelOptimizationRunnerForTests(async ({ outputPath }) => {
      await writeFile(outputPath, Buffer.from('glTFopt'));
      return {
        metrics: {
          originalFaces: 50000,
          optimizedFaces: 12000,
          originalVertices: 36000,
          optimizedVertices: 9000,
          originalMeshCount: 120,
          optimizedMeshCount: 1,
          materialCount: 4,
          textureCount: 3,
          resizedTextureCount: 3,
          dracoCompressed: true,
          imageFormat: 'WEBP',
          durationMs: 120,
        },
      };
    });

    try {
      const response = await request(app)
        .post('/api/assets/models')
        .attach('file', Buffer.from('glTFmock-larger-original'), { filename: 'manual-preview.glb', contentType: 'model/gltf-binary' });

      expect(response.status).toBe(201);
      const assetId = response.body.data.asset.id;

      const optimizeResponse = await request(app).post(`/api/assets/models/${encodeURIComponent(assetId)}/optimize`);
      expect(optimizeResponse.status).toBe(200);
      expect(optimizeResponse.body.data.asset.metadata.optimizationStatus).toBe('processing');

      const deadline = Date.now() + 3000;
      let optimizedAsset = optimizeResponse.body.data.asset;
      while (Date.now() < deadline) {
        const getResponse = await request(app).get(`/api/assets/models/${encodeURIComponent(assetId)}`);
        optimizedAsset = getResponse.body.data.asset;
        if (optimizedAsset.metadata?.optimizationStatus === 'succeeded') break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }

      expect(optimizedAsset.metadata.optimizationStatus).toBe('succeeded');
      expect(optimizedAsset.previewUrl || optimizedAsset.optimizedUrl).toContain('/uploads/models/preview/');
      expect(optimizedAsset.metadata.optimizedFileSize).toBeLessThan(optimizedAsset.size);
      expect(optimizedAsset.metadata.faceCount).toBe(50000);
      expect(optimizedAsset.metadata.optimizedFaceCount).toBe(12000);
      expect(optimizedAsset.metadata.dracoCompressed).toBe(true);
    } finally {
      setModelOptimizationRunnerForTests(null);
    }
  });

  it('treats files over 600MB as over the model upload limit', () => {
    expect(isUploadOverLimit(50 * 1024 * 1024 + 1, 600)).toBe(false);
    expect(isUploadOverLimit(600 * 1024 * 1024, 600)).toBe(false);
    expect(isUploadOverLimit(600 * 1024 * 1024 + 1, 600)).toBe(true);
  });

  it.each(['fbx', 'skp'])('rejects unsupported .%s model uploads', async (extension) => {
    const response = await request(app)
      .post('/api/assets/models')
      .attach('file', Buffer.from('unsupported model'), { filename: `model.${extension}`, contentType: 'application/octet-stream' });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'MODEL_ASSET_TYPE_INVALID' },
    });
  });

  it('rejects malformed multipart uploads', async () => {
    const response = await request(app)
      .post('/api/assets/images')
      .set('Content-Type', 'multipart/form-data; boundary=broken')
      .send('--broken\r\nContent-Disposition: form-data; name="file"; filename="bad.png"\r\nContent-Type: image/png\r\n\r\n');

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      ok: false,
      error: { code: 'UPLOAD_MULTIPART_INVALID' },
    });
  });
});

describe('credit adjustments', () => {
  it('rejects debit when balance is insufficient', async () => {
    const result = await storage.adjustCredits({
      userId: 'credit-insufficient-user',
      type: 'generate_charge',
      amount: -10,
      reason: 'Generation job',
      referenceType: 'generation_job',
      referenceId: 'job_insufficient',
    });

    const balance = await storage.getCreditBalance('credit-insufficient-user');

    expect(result).toBeNull();
    expect(balance.balance).toBe(0);
  });

  it('keeps balance and transaction consistent after a successful debit', async () => {
    await storage.adjustCredits({
      userId: 'credit-debit-user',
      type: 'admin_grant',
      amount: 30,
      reason: 'Test grant',
      referenceType: 'system',
      referenceId: 'grant_debit_user',
    });

    const result = await storage.adjustCredits({
      userId: 'credit-debit-user',
      type: 'generate_charge',
      amount: -10,
      reason: 'Generation job',
      referenceType: 'generation_job',
      referenceId: 'job_debit_user',
    });

    const balance = await storage.getCreditBalance('credit-debit-user');
    const transaction = await storage.getCreditTransactionByReference('credit-debit-user', 'generate_charge', 'job_debit_user');

    expect(result?.balance.balance).toBe(20);
    expect(result?.transaction.balanceAfter).toBe(20);
    expect(balance.balance).toBe(20);
    expect(transaction?.amount).toBe(-10);
    expect(transaction?.balanceAfter).toBe(20);
  });

  it('does not apply the same refund twice', async () => {
    await storage.adjustCredits({
      userId: 'credit-refund-user',
      type: 'admin_grant',
      amount: 20,
      reason: 'Test grant',
      referenceType: 'system',
      referenceId: 'grant_refund_user',
    });
    await storage.adjustCredits({
      userId: 'credit-refund-user',
      type: 'generate_charge',
      amount: -10,
      reason: 'Generation job',
      referenceType: 'generation_job',
      referenceId: 'job_refund_user',
    });

    const firstRefund = await storage.adjustCredits({
      userId: 'credit-refund-user',
      type: 'generate_refund',
      amount: 10,
      reason: 'Refund generation job',
      referenceType: 'generation_job',
      referenceId: 'job_refund_user',
    });
    const secondRefund = await storage.adjustCredits({
      userId: 'credit-refund-user',
      type: 'generate_refund',
      amount: 10,
      reason: 'Refund generation job',
      referenceType: 'generation_job',
      referenceId: 'job_refund_user',
    });

    const balance = await storage.getCreditBalance('credit-refund-user');
    const transactions = await storage.listCreditTransactions('credit-refund-user');

    expect(firstRefund?.transaction.id).toBe(secondRefund?.transaction.id);
    expect(balance.balance).toBe(20);
    expect(transactions.filter(transaction => transaction.type === 'generate_refund' && transaction.referenceId === 'job_refund_user')).toHaveLength(1);
  });
});

describe('removed project design workflow API', () => {
  it('does not expose the design workflow endpoint', async () => {
    const project = await storage.createProject({
      userId: DEV_AUTH_USER_ID,
      name: 'Workflow removed',
    });
    const response = await request(app)
      .get(`/api/projects/${project.id}/design-workflow`);

    expect(response.status).toBe(404);
  });

  it('does not validate or link legacy design workflow config fields when creating generation jobs', async () => {
    const project = await storage.createProject({
      userId: DEV_AUTH_USER_ID,
      name: 'Workflow fields ignored',
    });
    const source = await createImageAssetForUser(DEV_AUTH_USER_ID);
    await storage.adjustCredits({
      userId: DEV_AUTH_USER_ID,
      type: 'grant',
      amount: 10,
      reason: 'Workflow removal generation test',
      referenceType: 'system',
      referenceId: `workflow_removed_${Date.now()}`,
    });

    const response = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'design-variants',
        step: 'design_variants',
        prompt: '',
        config: {
          batchCount: 2,
          designWorkflowId: 'deleted-workflow',
          designWorkflowNodeId: 'deleted-node',
          designWorkflowStageKey: 'design-variants',
        },
        inputAssetIds: [source.id],
      });

    expect(response.status).toBe(201);
    expect(response.body.data.job.config).not.toHaveProperty('designWorkflowId');
    expect(response.body.data.job.config).not.toHaveProperty('designWorkflowNodeId');
    expect(response.body.data.job.config).not.toHaveProperty('designWorkflowStageKey');
  });
});

describe('continuous edit session API', () => {
  it('creates V0 and queues a generation job from the selected base version', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: 'Continuous edit' });
    const source = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const created = await request(app).post('/api/edit-sessions').send({ projectId: project.id, sourceAssetId: source.id, title: 'Living room revision', aspectRatio: '16:9' });
    expect(created.status).toBe(201);
    expect(created.body.data.version).toMatchObject({ assetId: source.id, versionNumber: 0, parentVersionId: null });
    expect(created.body.data.session.originalVersionId).toBe(created.body.data.version.id);
    expect(created.body.data.session.currentVersionId).toBe(created.body.data.version.id);

    await storage.adjustCredits({ userId: DEV_AUTH_USER_ID, type: 'grant', amount: 5, reason: 'Continuous edit test', referenceType: 'system', referenceId: `continuous_edit_${Date.now()}` });

    const submitted = await request(app).post('/api/edit-sessions/' + created.body.data.session.id + '/messages').send({ instruction: 'Change sofa to warm beige fabric', baseVersionId: created.body.data.version.id, imageSize: '1K', constraints: { preserveLayout: true } });
    expect(submitted.status).toBe(202);
    expect(submitted.body.data.jobId).toMatch(/^job_/u);
    const idempotentRequest = {
      instruction: 'idempotent edit',
      baseVersionId: created.body.data.version.id,
      imageSize: '1K',
      clientRequestId: 'continuous-edit-idempotency-check',
    };
    const firstIdempotent = await request(app).post(`/api/edit-sessions/${created.body.data.session.id}/messages`).send(idempotentRequest);
    const duplicateIdempotent = await request(app).post(`/api/edit-sessions/${created.body.data.session.id}/messages`).send(idempotentRequest);
    expect(duplicateIdempotent.status).toBe(200);
    expect(duplicateIdempotent.body.data).toMatchObject({ jobId: firstIdempotent.body.data.jobId, idempotent: true });
    const charges = (await storage.listCreditTransactions(DEV_AUTH_USER_ID)).filter(transaction => transaction.type === 'generate_charge' && transaction.referenceId === firstIdempotent.body.data.jobId);
    expect(charges).toHaveLength(1);
    const job = await storage.getGenerationJob(submitted.body.data.jobId, DEV_AUTH_USER_ID);
    expect(job?.inputAssetIds).toEqual([source.id, source.id]);
    expect(job?.config).toMatchObject({ editSessionId: created.body.data.session.id, baseVersionId: created.body.data.version.id, sourceImageAssetId: source.id, originalStructureAssetId: source.id, apiyiImageSize: '1K' });

    const output = await createImageAssetForUser(DEV_AUTH_USER_ID);
    await storage.createGenerationResult({ userId: DEV_AUTH_USER_ID, projectId: project.id, jobId: job!.id, assetId: output.id, imageUrl: output.url });
    const { completeEditGeneration } = await import('./editSessionLifecycle');
    await completeEditGeneration(job!, output.id);
    await completeEditGeneration(job!, output.id);
    const versions = await request(app).get(`/api/edit-sessions/${created.body.data.session.id}/versions`);
    expect(versions.body.data.versions).toHaveLength(2);
    expect(versions.body.data.versions[1]).toMatchObject({ assetId: output.id, parentVersionId: created.body.data.version.id, versionNumber: 1, generationJobId: job!.id });
    const v1 = versions.body.data.versions[1];

    const second = await request(app).post('/api/edit-sessions/' + created.body.data.session.id + '/messages').send({ instruction: 'Adjust lighting warmer', baseVersionId: v1.id, imageSize: '1K' });
    const secondJob = await storage.getGenerationJob(second.body.data.jobId, DEV_AUTH_USER_ID);
    expect(secondJob?.inputAssetIds).toEqual([output.id, source.id]);
    expect(secondJob?.config).toMatchObject({ baseVersionId: v1.id, sourceImageAssetId: output.id, originalStructureAssetId: source.id });
    const output2 = await createImageAssetForUser(DEV_AUTH_USER_ID);
    await storage.createGenerationResult({ userId: DEV_AUTH_USER_ID, projectId: project.id, jobId: secondJob!.id, assetId: output2.id, imageUrl: output2.url });
    await completeEditGeneration(secondJob!, output2.id);

    const branch = await request(app).post('/api/edit-sessions/' + created.body.data.session.id + '/messages').send({ instruction: 'Create a blue accent variation', baseVersionId: v1.id, imageSize: '1K' });
    const branchJob = await storage.getGenerationJob(branch.body.data.jobId, DEV_AUTH_USER_ID);
    expect(branchJob?.inputAssetIds).toEqual([output.id, source.id]);
    expect(branchJob?.config).toMatchObject({ baseVersionId: v1.id, sourceImageAssetId: output.id, originalStructureAssetId: source.id });

    const editMask = await createImageAssetForUser(DEV_AUTH_USER_ID);
    const finalRender = await request(app).post(`/api/edit-sessions/${created.body.data.session.id}/messages`).send({ baseVersionId: v1.id, imageSize: '4K', generationKind: 'final-render', maskAssetId: editMask.id });
    expect(finalRender.status).toBe(202);
    const finalJob = await storage.getGenerationJob(finalRender.body.data.jobId, DEV_AUTH_USER_ID);
    expect(finalJob?.inputAssetIds).toEqual([output.id, source.id, editMask.id]);
    expect(finalJob?.config).toMatchObject({ baseVersionId: v1.id, sourceImageAssetId: output.id, apiyiImageSize: '4K', generationKind: 'final-render', maskMode: 'asset-mask', maskAssetId: editMask.id });
    expect(finalJob?.prompt).toContain('Image 3 is the edit mask');
    const finalOutput = await createImageAssetForUser(DEV_AUTH_USER_ID);
    await storage.createGenerationResult({ userId: DEV_AUTH_USER_ID, projectId: project.id, jobId: finalJob!.id, assetId: finalOutput.id, imageUrl: finalOutput.url });
    await completeEditGeneration(finalJob!, finalOutput.id);
    const finalVersions = await storage.listAssetVersions(created.body.data.session.id, DEV_AUTH_USER_ID);
    expect(finalVersions.find(version => version.generationJobId === finalJob!.id)).toMatchObject({ parentVersionId: v1.id, assetId: finalOutput.id });

    const renamed = await request(app)
      .patch(`/api/edit-sessions/${created.body.data.session.id}/versions/${v1.id}`)
      .send({ displayName: 'Warm wood living room main scheme', note: 'Client confirmed wall material; lighting still needs adjustment.' });
    expect(renamed.status).toBe(200);
    expect(renamed.body.data.version).toMatchObject({
      id: v1.id,
      displayName: 'Warm wood living room main scheme',
      note: 'Client confirmed wall material; lighting still needs adjustment.',
    });

    const primary = await request(app)
      .post(`/api/edit-sessions/${created.body.data.session.id}/versions/${v1.id}/set-primary`)
      .send({});
    expect(primary.status).toBe(200);
    expect(primary.body.data.session.primaryVersionId).toBe(v1.id);

    const markedFinal = await request(app)
      .post(`/api/edit-sessions/${created.body.data.session.id}/versions/${v1.id}/set-final`)
      .send({});
    expect(markedFinal.status).toBe(200);
    expect(markedFinal.body.data.session.finalVersionId).toBe(v1.id);
    expect(markedFinal.body.data.session.status).toBe('active');

    const beforeRestore = await storage.listAssetVersions(created.body.data.session.id, DEV_AUTH_USER_ID);
    const restored = await request(app)
      .post(`/api/edit-sessions/${created.body.data.session.id}/versions/${v1.id}/restore`)
      .send({});
    expect(restored.status).toBe(201);
    expect(restored.body.data.version).toMatchObject({
      assetId: v1.assetId,
      parentVersionId: v1.id,
      restoredFromVersionId: v1.id,
    });
    expect(restored.body.data.version.id).not.toBe(v1.id);
    const afterRestore = await storage.listAssetVersions(created.body.data.session.id, DEV_AUTH_USER_ID);
    expect(afterRestore).toHaveLength(beforeRestore.length + 1);
    expect(restored.body.data.session.currentVersionId).toBe(restored.body.data.version.id);

    const exported = await request(app)
      .post(`/api/edit-sessions/${created.body.data.session.id}/versions/${v1.id}/exported`)
      .send({});
    expect(exported.status).toBe(200);
    expect(exported.body.data.version.exportedAt).toEqual(expect.any(String));

    const projectSessions = await request(app)
      .get(`/api/edit-sessions?projectId=${encodeURIComponent(project.id)}`);
    expect(projectSessions.status).toBe(200);
    expect(projectSessions.body.data.sessions[0].session.id).toBe(created.body.data.session.id);
    expect(projectSessions.body.data.sessions[0].versions.length).toBe(afterRestore.length);

    const selected = await request(app).post(`/api/edit-sessions/${created.body.data.session.id}/select-version`).send({ versionId: created.body.data.version.id });
    expect(selected.status).toBe(200);
    const finalized = await request(app).post(`/api/edit-sessions/${created.body.data.session.id}/finalize`).send({});
    expect(finalized.status).toBe(200);
    expect(finalized.body.data.session.status).toBe('finalized');
  });

  it('rejects a source asset owned by another user', async () => {
    const source = await createImageAssetForUser('another-user');
    const response = await request(app).post('/api/edit-sessions').send({ sourceAssetId: source.id });
    expect(response.status).toBe(404);
    expect(response.body.error.code).toBe('EDIT_SESSION_SOURCE_NOT_FOUND');
  });
});

function createImageAssetForUser(userId: string) {
  return storage.createImageAsset({
    userId,
    url: tinyPngDataUrl,
    filename: `${userId}-asset.png`,
    mimeType: 'image/png',
    size: 16,
  });
}

function createConfigForMode(mode: string, imageAssetId: string, maskAssetId: string, modelAssetId: string): Record<string, unknown> {
  if (mode === 'inpaint') {
    return { maskMode: 'asset-mask', maskAssetId };
  }

  if (mode === 'model-render') {
    return {
      sourceImageAssetId: imageAssetId,
      snapshotAssetId: imageAssetId,
      sourceModelAssetId: modelAssetId,
    };
  }

  if (mode === 'design-variants') {
    return { batchCount: 2, variantStrategy: 'style-matrix' };
  }

  if (mode === 'material-replace') {
    return {
      editMode: 'smart-type',
      sourceImageAssetId: imageAssetId,
      targetObjectType: 'floor',
      targetMaterial: 'light-wood',
    };
  }

  if (mode === 'panorama-roam-render') {
    return {
      sourceImageAssetId: imageAssetId,
      panoramaAssetId: imageAssetId,
      sourceModelAssetId: modelAssetId,
    };
  }

  return {};
}

function tinyPngBuffer() {
  return Buffer.from('iVBORw0KGgo=', 'base64');
}

function webpHeaderBuffer() {
  return Buffer.from('RIFF0000WEBP', 'ascii');
}

async function drainDevUserCredits(label: string) {
  const balance = await storage.getCreditBalance(DEV_AUTH_USER_ID);
  if (balance.balance <= 0) return;

  await storage.adjustCredits({
    userId: DEV_AUTH_USER_ID,
    type: 'generate_charge',
    amount: -balance.balance,
    reason: `Drain credits for ${label}`,
    referenceType: 'system',
    referenceId: `drain_${label}_${Date.now()}`,
  });
}

async function restoreDevUserCredits(targetBalance: number, label: string) {
  const balance = await storage.getCreditBalance(DEV_AUTH_USER_ID);
  const delta = targetBalance - balance.balance;
  if (delta <= 0) return;

  await storage.adjustCredits({
    userId: DEV_AUTH_USER_ID,
    type: 'admin_grant',
    amount: delta,
    reason: `Restore credits for ${label}`,
    referenceType: 'system',
    referenceId: `restore_${label}_${Date.now()}`,
  });
}

function createModelAssetForUser(userId: string) {
  return storage.createModelAsset({
    userId,
    url: `/uploads/users/${userId}/models/model.glb`,
    filename: `${userId}-model.glb`,
    originalFilename: `${userId}-model.glb`,
    fileType: 'glb',
    mimeType: 'model/gltf-binary',
    size: 32,
  });
}

async function waitForGenerationJob(jobId: string, status: 'succeeded' | 'failed') {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const job = await storage.getGenerationJob(jobId, DEV_AUTH_USER_ID);
    if (job?.status === status) return job;
    if (job?.status === 'failed' && status !== 'failed') {
      throw new Error(job.errorMessage || 'Generation job failed.');
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }

  throw new Error(`Timed out waiting for generation job ${jobId} to become ${status}.`);
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
