import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEV_AUTH_USER_ID } from './auth';
import type { app as ExpressApp } from './index';
import type * as GenerationService from './generationService';
import type * as Storage from './storage';

const tinyPngBuffer = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=',
  'base64',
);

let app: typeof ExpressApp;
let storage: typeof Storage;
let generationService: typeof GenerationService;
let tempRoot: string;
let originalFetch: typeof fetch;
const capturedApiYiBodies: Array<Record<string, unknown>> = [];

beforeAll(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'archai-anchor-renovation-'));
  process.env.AUTH_MODE = 'dev';
  process.env.DATA_BACKEND = 'json';
  process.env.FILE_STORAGE = 'local';
  process.env.APIYI_API_KEY = 'test-apiyi-key';
  process.env.ARCHAI_DISABLE_GENERATION_WORKER = 'true';
  process.env.ARCHAI_DISABLE_MODEL_OPTIMIZATION_WORKER = 'true';
  process.env.GENERATION_JOB_RATE_LIMIT_PER_MINUTE = '1000';
  process.env.DATA_DIR = path.join(tempRoot, 'data');
  process.env.UPLOADS_DIR = path.join(tempRoot, 'uploads');

  originalFetch = globalThis.fetch;
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const targetUrl = String(url);
    if (targetUrl.includes('api.apiyi.com')) {
      if (typeof init?.body === 'string') {
        capturedApiYiBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              inlineData: {
                mimeType: 'image/png',
                data: tinyPngBuffer.toString('base64'),
              },
            }],
          },
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return originalFetch(url, init);
  }) as unknown as typeof fetch);

  [{ app }, storage, generationService] = await Promise.all([
    import('./index'),
    import('./storage'),
    import('./generationService'),
  ]);
  await storage.ensureAppDatabase();
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await rm(tempRoot, { recursive: true, force: true });
});

async function uploadTestPng(name: string): Promise<string> {
  const asset = await storage.createImageAsset({
    userId: DEV_AUTH_USER_ID,
    url: `data:image/png;base64,${tinyPngBuffer.toString('base64')}`,
    filename: name,
    mimeType: 'image/png',
    size: tinyPngBuffer.length,
  });
  return asset.id;
}

describe('multi-view master style anchor and rough-shell renovation job APIs', () => {
  it('preserves modelStyleAnchorAssetId and sends both target view + master anchor with consistency prompt to APIYi', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: '锚点一致性测试项目' });
    const viewSnapshotId = await uploadTestPng('view-2-snapshot.png');
    const masterAnchorId = await uploadTestPng('view-1-anchor.png');

    capturedApiYiBodies.length = 0;
    const createJobRes = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'model-render',
        step: 'model_snapshot_render',
        inputAssetIds: [viewSnapshotId, masterAnchorId],
        prompt: '现代极简晴日建筑表现',
        config: {
          sourceImageAssetId: viewSnapshotId,
          snapshotAssetId: viewSnapshotId,
          modelStyleAnchorAssetId: masterAnchorId,
          modelStyleAnchorLabel: '外立面 1（自动主锚点）',
          modelConsistencyLock: true,
          modelViewBatchId: 'batch-anchor-1',
          modelViewBatchIndex: 1,
          modelViewBatchCount: 4,
        },
      });

    expect(createJobRes.status).toBe(201);
    const job = createJobRes.body.data.job;
    expect(job.config).toMatchObject({
      modelStyleAnchorAssetId: masterAnchorId,
      modelStyleAnchorLabel: '外立面 1（自动主锚点）',
      modelConsistencyLock: true,
      modelViewBatchId: 'batch-anchor-1',
    });

    await generationService.runGenerationWorkerOnce('test-anchor-worker');
    expect(capturedApiYiBodies.length).toBeGreaterThanOrEqual(1);
    const parts = ((capturedApiYiBodies[0].contents as Array<{ parts?: Array<Record<string, unknown>> }>)?.[0]?.parts) || [];
    const textPart = parts.find(part => typeof part.text === 'string')?.text as string | undefined;
    const imageParts = parts.filter(part => Boolean(part.inlineData));

    expect(imageParts).toHaveLength(2);
    expect(textPart).toContain('Master Visual Anchor');
    expect(textPart).toContain('multi-view consistent architectural model rendering');
  });

  it('preserves renovation workflow mode and metadata on free_reference_image jobs', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: '毛坯翻新测试项目' });
    const roughShellId = await uploadTestPng('rough-shell.png');

    const createJobRes = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'style-render',
        step: 'free_reference_image',
        inputAssetIds: [roughShellId],
        prompt: '毛坯房实拍现代原木精装翻新',
        config: {
          step: 'free_reference_image',
          sourceImageAssetId: roughShellId,
          freeReferenceWorkflowMode: 'renovation',
          freeReferenceStructureControl: 'strict',
          freeReferenceAspectRatio: 'source',
          freeReferenceCandidateCount: 4,
          renovationSourceType: 'rough-shell',
          renovationSpaceType: 'living-room',
          renovationStyleId: 'modern-natural-wood',
        },
      });

    expect(createJobRes.status).toBe(201);
    expect(createJobRes.body.data.job.config).toMatchObject({
      freeReferenceWorkflowMode: 'renovation',
      freeReferenceStructureControl: 'strict',
      renovationSourceType: 'rough-shell',
      renovationSpaceType: 'living-room',
      renovationStyleId: 'modern-natural-wood',
      batchCount: 4,
    });

    await generationService.runGenerationWorkerOnce('test-renovation-worker');
  });

  it('inherits master style anchor on panorama-roam-render jobs and sends consistency prompt with 2 images to APIYi', async () => {
    const project = await storage.createProject({ userId: DEV_AUTH_USER_ID, name: '全景继承主锚点测试项目' });
    const panoramaRawId = await uploadTestPng('panorama-2to1.png');
    const masterAnchorId = await uploadTestPng('perspective-master-anchor.png');

    capturedApiYiBodies.length = 0;
    const createJobRes = await request(app)
      .post('/api/generation-jobs')
      .send({
        projectId: project.id,
        mode: 'panorama-roam-render',
        step: 'panorama_quick_render',
        inputAssetIds: [panoramaRawId, masterAnchorId],
        prompt: '室内全景漫游写实渲染',
        config: {
          sourceImageAssetId: panoramaRawId,
          panoramaAssetId: panoramaRawId,
          modelStyleAnchorAssetId: masterAnchorId,
          modelStyleAnchorLabel: '客厅主视角锚点',
          modelConsistencyLock: true,
          panoramaQuality: 'standard',
        },
      });

    expect(createJobRes.status).toBe(201);
    const job = createJobRes.body.data.job;
    expect(job.config).toMatchObject({
      modelStyleAnchorAssetId: masterAnchorId,
      modelStyleAnchorLabel: '客厅主视角锚点',
      modelConsistencyLock: true,
      panoramaReferenceMode: 'reference_guided',
      panoramaReferenceAssetIds: [masterAnchorId],
    });

    await generationService.runGenerationWorkerOnce('test-panorama-anchor-worker');
    expect(capturedApiYiBodies.length).toBeGreaterThanOrEqual(1);
    const latestBody = capturedApiYiBodies[capturedApiYiBodies.length - 1];
    const parts = ((latestBody.contents as Array<{ parts?: Array<Record<string, unknown>> }>)?.[0]?.parts) || [];
    const textPart = parts.find(part => typeof part.text === 'string')?.text as string | undefined;
    const imageParts = parts.filter(part => Boolean(part.inlineData));

    expect(imageParts).toHaveLength(2);
    expect(textPart).toContain('Task type: panorama-generation.');
    expect(textPart).toContain('Master Visual Anchor');
  });
});
