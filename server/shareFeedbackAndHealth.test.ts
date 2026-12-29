import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sanitizeLogText } from './http';
import type { app as ExpressApp } from './index';
import type * as Storage from './storage';

let app: typeof ExpressApp;
let storage: typeof Storage;
let tempRoot: string;

beforeAll(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'archai-share-health-'));
  process.env.AUTH_MODE = 'dev';
  process.env.DATA_BACKEND = 'json';
  process.env.FILE_STORAGE = 'local';
  process.env.ARCHAI_DISABLE_GENERATION_WORKER = 'true';
  process.env.ARCHAI_DISABLE_MODEL_OPTIMIZATION_WORKER = 'true';
  process.env.DATA_DIR = path.join(tempRoot, 'data');
  process.env.UPLOADS_DIR = path.join(tempRoot, 'uploads');

  [{ app }, storage] = await Promise.all([
    import('./index'),
    import('./storage'),
  ]);
  await storage.ensureAppDatabase();
});

afterAll(async () => {
  await rm(tempRoot, { recursive: true, force: true });
});

describe('runtime security headers, request tracing, and deep health', () => {
  it('attaches X-Request-Id, security headers, and hides X-Powered-By', async () => {
    const response = await request(app).get('/api/health?deep=1');

    expect(response.status).toBe(200);
    expect(response.headers['x-request-id']).toMatch(/^req_/u);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(response.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(response.headers['x-powered-by']).toBeUndefined();
    expect(response.body).toMatchObject({
      ok: true,
      status: 'healthy',
      dataBackend: 'json',
      modelOptimization: {
        enabled: expect.any(Boolean),
        concurrency: expect.any(Number),
      },
      schema: {
        ok: true,
        backend: 'json',
        issues: [],
      },
    });
  });

  it('preserves Chinese log text while redacting credentials and Bearer tokens', () => {
    const sanitized = sanitizeLogText('模型轻量化失败 Authorization: Bearer eyJhbGciOi.secret.sig api_key=sk-123456 password=mysecret');
    expect(sanitized).toContain('模型轻量化失败');
    expect(sanitized).not.toContain('eyJhbGciOi');
    expect(sanitized).not.toContain('sk-123456');
    expect(sanitized).not.toContain('mysecret');
    expect(sanitized).toContain('[REDACTED]');
  });
});

describe('public share client review feedback workflow', () => {
  it('accepts client approval/revision feedback and syncs it to both public share and project detail', async () => {
    const projectRes = await request(app)
      .post('/api/projects')
      .send({ name: '售楼处室内方案', description: '大堂与洽谈区概念提案' });
    expect(projectRes.status).toBe(201);
    const projectId = projectRes.body.data.project.id as string;

    const genRes = await request(app)
      .post(`/api/projects/${encodeURIComponent(projectId)}/generations`)
      .send({
        mode: 'model-render',
        step: 'model_snapshot_render',
        provider: 'mock',
        prompt: '现代轻奢大堂白模快渲',
        outputImageUrl: '/uploads/mock-lobby.png',
      });
    expect(genRes.status).toBe(201);
    const generationId = genRes.body.data.generation.id as string;

    const shareRes = await request(app).post(`/api/projects/${encodeURIComponent(projectId)}/share-links`).send({});
    expect(shareRes.status).toBe(201);
    const token = shareRes.body.data.shareLink.token as string;

    const invalidRevision = await request(app)
      .post(`/api/share/${encodeURIComponent(token)}/feedback`)
      .send({
        generationId,
        reviewerName: '张总',
        decision: 'needs_revision',
        comment: '   ',
      });
    expect(invalidRevision.status).toBe(400);
    expect(invalidRevision.body.error.code).toBe('SHARE_FEEDBACK_COMMENT_REQUIRED');

    const submitRes = await request(app)
      .post(`/api/share/${encodeURIComponent(token)}/feedback`)
      .send({
        generationId,
        reviewerName: '张总',
        decision: 'needs_revision',
        comment: '地面石材偏冷，请调整为暖米色洞石并增强顶面灯带层次。',
      });
    expect(submitRes.status).toBe(201);
    expect(submitRes.body.data.feedback).toMatchObject({
      generationId,
      reviewerName: '张总',
      decision: 'needs_revision',
      comment: '地面石材偏冷，请调整为暖米色洞石并增强顶面灯带层次。',
    });

    const publicRes = await request(app).get(`/api/share/${encodeURIComponent(token)}`);
    expect(publicRes.status).toBe(200);
    expect(publicRes.body.data.share.feedback).toHaveLength(1);
    expect(publicRes.body.data.share.feedback[0].reviewerName).toBe('张总');

    const projectFeedbackRes = await request(app).get(`/api/projects/${encodeURIComponent(projectId)}/share-feedback`);
    expect(projectFeedbackRes.status).toBe(200);
    expect(projectFeedbackRes.body.data.feedback).toHaveLength(1);
    expect(projectFeedbackRes.body.data.feedback[0].decision).toBe('needs_revision');
  });
});
