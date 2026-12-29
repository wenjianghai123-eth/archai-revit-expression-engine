import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { createApiYiNanoBanana2Provider } from './apiyiNanoBanana2Provider';
import { createThumbnailForImageBuffer } from '../image/thumbnailService';
import type { GenerateImageInput } from './types';

describe('P0 optimizations: 1K passthrough, panorama 2:1 fallback, and WebP thumbnails', () => {
  it('forwards explicit imageSize=1K to API易 instead of forcing 2K', async () => {
    const onePixelPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const requests: RequestInit[] = [];
    const provider = createApiYiNanoBanana2Provider({
      apiKey: 'test-key',
      fetchImpl: vi.fn(async (_url, init) => {
        requests.push(init || {});
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: onePixelPng.split(',')[1] } }] } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    const input: GenerateImageInput = {
      mode: 'style-render',
      step: 'style_render',
      inputImageDataUrl: onePixelPng,
      prompt: '现代极简客厅',
      config: { imageSize: '1K' },
      targetAspectRatio: '16:9',
    };

    await provider.generateImage(input);
    const body = JSON.parse(String(requests[0].body)) as { generationConfig: { imageConfig: { imageSize: string } } };
    expect(body.generationConfig.imageConfig.imageSize).toBe('1K');
  });

  it('falls back from 2:1 to 16:9 on HTTP 429 for panorama and normalizes output back to exact 2:1', async () => {
    const sample16x9 = await sharp({
      create: { width: 1280, height: 720, channels: 3, background: { r: 180, g: 190, b: 200 } },
    }).jpeg({ quality: 85 }).toBuffer();
    const input2x1 = await sharp({
      create: { width: 200, height: 100, channels: 3, background: { r: 100, g: 120, b: 140 } },
    }).png().toBuffer();

    const requestedRatios: string[] = [];
    const fetchMock = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { generationConfig: { imageConfig: { aspectRatio: string } } };
      const ratio = body.generationConfig.imageConfig.aspectRatio;
      requestedRatios.push(ratio);
      if (ratio === '2:1') {
        return new Response(
          JSON.stringify({ error: { code: 'upstream_rate_limit', message: '当前分组上游负载已饱和' } }),
          { status: 429, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/jpeg', data: sample16x9.toString('base64') } }] } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const provider = createApiYiNanoBanana2Provider({
      apiKey: 'test-key',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const output = await provider.generateImage({
      mode: 'panorama-roam-render',
      step: 'panorama_quick_render',
      inputImageDataUrl: `data:image/png;base64,${input2x1.toString('base64')}`,
      prompt: 'Render 360 panorama',
      config: {
        step: 'panorama_quick_render',
        panoramaQuality: 'standard',
        imageSize: '1K',
      },
    });

    expect(requestedRatios).toEqual(['2:1', '16:9']);
    expect(output.metadata?.panoramaRatioFallbackApplied).toBe(true);
    expect(output.warnings.length).toBeGreaterThan(0);

    const meta = await sharp(output.binary!.content).metadata();
    expect(meta.width).toBe(1280);
    expect(meta.height).toBe(640);
  });

  it('creates compact WebP thumbnails for large generated images and skips tiny ones', async () => {
    const tinyPng = await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 200, g: 200, b: 200 } },
    }).png().toBuffer();
    expect(await createThumbnailForImageBuffer(tinyPng, { userId: 'dev-user', basename: 'tiny' })).toBeNull();

    // 生成一张 > 120KB 的大噪声测试图
    const width = 1280;
    const height = 720;
    const raw = randomBytes(width * height * 3);
    const largePng = await sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer();
    expect(largePng.length).toBeGreaterThan(120 * 1024);

    const thumb = await createThumbnailForImageBuffer(largePng, { userId: 'dev-user', basename: 'large-test' });
    expect(thumb).not.toBeNull();
    expect(thumb!.url).toContain('/uploads/thumbnails/');
    expect(thumb!.url.endsWith('.webp')).toBe(true);
    expect(thumb!.width).toBeLessThanOrEqual(640);
    expect(thumb!.sizeBytes).toBeLessThan(largePng.length);
  });
});
