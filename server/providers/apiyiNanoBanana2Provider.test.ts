import { describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { loadAssetAsInlineData } from './apiyiImageInput';
import {
  buildApiYiParts,
  collectApiYiImageSources,
  createApiYiNanoBanana2Provider,
} from './apiyiNanoBanana2Provider';
import type { GenerateImageInput } from './types';

const onePixelPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function createInput(overrides: Partial<GenerateImageInput> = {}): GenerateImageInput {
  return {
    mode: 'style-render',
    step: 'free_reference_image',
    inputImageDataUrl: onePixelPng,
    referenceImageDataUrls: [onePixelPng, onePixelPng],
    prompt: '生成自然协调的室内效果图',
    config: {
      step: 'free_reference_image',
      freeReferenceAspectRatio: '16:9',
      apiyiImageSize: '2K',
    },
    targetAspectRatio: '16:9',
    ...overrides,
  };
}

describe('API易 Nano Banana 2 provider', () => {
  it('builds one text part followed by pure inlineData image parts', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      return new Response(JSON.stringify({
        responseId: 'apiyi-response-1',
        candidates: [{
          content: {
            parts: [{
              inlineData: {
                mimeType: 'image/png',
                data: onePixelPng.replace(/^data:image\/png;base64,/u, ''),
              },
            }],
          },
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const provider = createApiYiNanoBanana2Provider({
      apiKey: 'test-key',
      fetchImpl: fetchImpl as typeof fetch,
    });

    const output = await provider.generateImage(createInput());
    const request = requests[0];
    const body = JSON.parse(String(request.init?.body)) as {
      contents: Array<{ parts: Array<Record<string, unknown>> }>;
      generationConfig: { responseModalities: string[]; imageConfig: { aspectRatio: string; imageSize: string } };
    };
    const parts = body.contents[0].parts;

    expect(request.url).toBe('https://api.apiyi.com/v1beta/models/gemini-3.1-flash-image-preview:generateContent');
    expect((request.init?.headers as Record<string, string>).Authorization).toBe('Bearer test-key');
    expect(parts).toHaveLength(4);
    expect(parts[0]).toEqual({ text: expect.any(String) });
    expect(parts.slice(1).every(part => 'inlineData' in part && !('text' in part))).toBe(true);
    expect(parts.slice(1).every(part => {
      const inlineData = part.inlineData as { data: string };
      return !inlineData.data.startsWith('data:image/');
    })).toBe(true);
    expect(body.generationConfig.responseModalities).toEqual(['IMAGE']);
    expect(body.generationConfig.imageConfig).toEqual({ aspectRatio: '16:9', imageSize: '2K' });
    expect(output.provider).toBe('apiyi');
    expect(output.dataUrl).toBe(onePixelPng);
  });

  it('passes the free-reference 2:1 aspect ratio through to APIYI', async () => {
    const requests: RequestInit[] = [];
    const provider = createApiYiNanoBanana2Provider({
      apiKey: 'test-key',
      fetchImpl: vi.fn(async (_url, init) => {
        requests.push(init || {});
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: onePixelPng.replace(/^data:image\/png;base64,/u, '') } }] } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as typeof fetch,
    });
    await provider.generateImage(createInput({ targetAspectRatio: '2:1', config: { step: 'free_reference_image', freeReferenceAspectRatio: '2:1' } }));
    const body = JSON.parse(String(requests[0].body)) as { generationConfig: { imageConfig: { aspectRatio: string } } };
    expect(body.generationConfig.imageConfig.aspectRatio).toBe('2:1');
  });

  it('passes the resolved image-polish aspect ratio to APIYI', async () => {
    const requests: RequestInit[] = [];
    const provider = createApiYiNanoBanana2Provider({
      apiKey: 'test-key',
      fetchImpl: vi.fn(async (_url, init) => {
        requests.push(init || {});
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: onePixelPng.replace(/^data:image\/png;base64,/u, '') } }] } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as typeof fetch,
    });

    await provider.generateImage(createInput({
      mode: 'inpaint',
      step: 'image_polish',
      targetAspectRatio: '21:9',
      config: {
        step: 'image_polish',
        generationStep: 'image_polish',
        featureKey: 'image_polish',
        aspectRatio: '21:9',
      },
    }));

    const body = JSON.parse(String(requests[0].body)) as { generationConfig: { imageConfig: { aspectRatio: string } } };
    expect(body.generationConfig.imageConfig.aspectRatio).toBe('21:9');
  });

  it('uses the panorama-generation branch with a locked 2:1 APIYI request', async () => {
    const requests: RequestInit[] = [];
    const provider = createApiYiNanoBanana2Provider({
      apiKey: 'test-key',
      fetchImpl: vi.fn(async (_url, init) => {
        requests.push(init || {});
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: onePixelPng.replace(/^data:image\/png;base64,/u, '') } }] } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as typeof fetch,
    });

    await provider.generateImage(createInput({
      mode: 'panorama-roam-render',
      step: 'panorama_quick_render',
      referenceImageDataUrls: [onePixelPng],
      targetAspectRatio: '16:9',
      prompt: 'Render a seamless panorama.',
      config: {
        step: 'panorama_quick_render',
        taskType: 'panorama-generation',
        panoramaTaskType: 'panorama-generation',
        aspectRatio: '16:9',
        apiyiAspectRatio: '16:9',
        apiyiImageSize: '4K',
      },
    }));

    const body = JSON.parse(String(requests[0].body)) as {
      contents: Array<{ parts: Array<{ text?: string; inlineData?: unknown }> }>;
      generationConfig: { imageConfig: { aspectRatio: string; imageSize: string } };
    };
    const text = body.contents[0].parts[0].text || '';
    expect(body.generationConfig.imageConfig).toEqual({ aspectRatio: '2:1', imageSize: '4K' });
    expect(body.contents[0].parts).toHaveLength(3);
    expect(text).toContain('Task type: panorama-generation');
    expect(text).toContain('equirectangular 360 panorama');
    expect(text).toContain('Do not output a normal perspective render');
  });

  it('sends only source image and placement preview for object_insert_preview_fusion', () => {
    const sources = collectApiYiImageSources(createInput({
      mode: 'inpaint',
      step: 'object_insert',
      materialImageDataUrl: onePixelPng,
      referenceImageDataUrls: [onePixelPng, 'data:image/png;base64,another'],
      maskImageDataUrl: onePixelPng,
      config: {
        step: 'object_insert',
        objectInsertMode: 'object_insert_preview_fusion',
        objectInsert: { mode: 'object_insert_preview_fusion' },
      },
    }));
    expect(sources).toEqual([onePixelPng, onePixelPng]);
  });

  it('keeps planar graphic reference images and placement preview for object_insert_preview_fusion', () => {
    const reference = 'data:image/png;base64,cmVmZXJlbmNl';
    const preview = 'data:image/png;base64,cHJldmlldw==';
    const sources = collectApiYiImageSources(createInput({
      mode: 'inpaint',
      step: 'object_insert',
      referenceImageDataUrls: [reference, preview],
      maskImageDataUrl: onePixelPng,
      config: {
        step: 'object_insert',
        objectInsertMode: 'object_insert_preview_fusion',
        insertElementKind: 'planar-graphic',
        objectInsert: {
          mode: 'object_insert_preview_fusion',
          insertElementKind: 'planar-graphic',
          objectItems: [{
            id: 'logo-1',
            objectType: 'logo',
            insertElementKind: 'planar-graphic',
            referenceAssetIds: ['asset-logo'],
            placementPreviewAssetId: 'asset-preview',
            placement: { x: 10, y: 12, width: 80, height: 24, rotation: 0 },
          }],
        },
      },
    }));
    expect(sources).toEqual([onePixelPng, reference, preview]);
  });

  it('uses element-only preservation prompts for volumetric object insertion', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const provider = createApiYiNanoBanana2Provider({
      apiKey: 'test-key',
      fetchImpl: vi.fn(async (url, init) => {
        requests.push({ url: String(url), init });
        return new Response(JSON.stringify({
          responseId: 'apiyi-object-insert-response',
          candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: onePixelPng.replace(/^data:image\/png;base64,/u, '') } }] } }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as typeof fetch,
    });

    await provider.generateImage(createInput({
      mode: 'inpaint',
      step: 'object_insert',
      prompt: 'Insert a plant near the sofa.',
      referenceImageDataUrls: [onePixelPng, onePixelPng],
      materialReferenceImageDataUrls: [],
      config: {
        step: 'object_insert',
        objectInsertMode: 'object_insert_preview_fusion',
        objectType: 'plant',
        insertElementKind: 'volumetric-object',
        objectInsert: {
          mode: 'object_insert_preview_fusion',
          objectItems: [{
            id: 'plant-1',
            objectType: 'plant',
            insertElementKind: 'volumetric-object',
            referenceAssetIds: ['asset-plant'],
            placement: { x: 120, y: 160, width: 220, height: 300, rotation: 0 },
          }],
        },
      },
    }));

    const body = JSON.parse(String(requests[0].init?.body)) as {
      contents: Array<{ parts: Array<{ text?: string }> }>;
    };
    const text = body.contents[0].parts[0].text || '';
    expect(text).toContain('Element insertion definition: only add the specified new element');
    expect(text).toContain('Do not change wall material');
    expect(text).toContain('Do not change floor material');
    expect(text).toContain('Volumetric object insertion branch');
    expect(text).toContain('The overlay position is a soft anchor, not a rigid bounding box.');
    expect(text).not.toContain('Planar graphic size lock');
    expect(text).not.toContain('Planar deterministic composite + local fusion');
    expect(text).not.toContain('coreMask=locked');
    expect(text).not.toContain('Generate a polished interior design visualization');
    expect(text).not.toContain('Do not optimize overall atmosphere');
    expect(text).not.toContain('improve the whole image');
  });

  it('uses planar graphic insertion prompts for logo and signage placement', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const provider = createApiYiNanoBanana2Provider({
      apiKey: 'test-key',
      fetchImpl: vi.fn(async (url, init) => {
        requests.push({ url: String(url), init });
        return new Response(JSON.stringify({
          responseId: 'apiyi-planar-logo-response',
          candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: onePixelPng.replace(/^data:image\/png;base64,/u, '') } }] } }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as typeof fetch,
    });

    await provider.generateImage(createInput({
      mode: 'inpaint',
      step: 'object_insert',
      prompt: 'Place the hospital logo on the wall.',
      referenceImageDataUrls: [onePixelPng, onePixelPng],
      materialReferenceImageDataUrls: [],
      config: {
        step: 'object_insert',
        objectInsertMode: 'object_insert_preview_fusion',
        objectType: 'logo',
        objectInsertSurface: 'wall',
        insertElementKind: 'planar-graphic',
        objectInsert: {
          mode: 'object_insert_preview_fusion',
          insertElementKind: 'planar-graphic',
          objectItems: [{
            id: 'logo-1',
            objectType: 'logo',
            insertElementKind: 'planar-graphic',
            planarSizeLocked: true,
            referenceAssetIds: ['asset-logo'],
            objectInsertSurface: 'wall',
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
          }],
        },
      },
    }));

    const body = JSON.parse(String(requests[0].init?.body)) as {
      contents: Array<{ parts: Array<{ text?: string; inlineData?: { data: string } }> }>;
    };
    expect(body.contents[0].parts).toHaveLength(4);
    const text = body.contents[0].parts[0].text || '';
    expect(text).toContain('Planar graphic insertion branch');
    expect(text).toContain('Image 2 is the user-uploaded planar graphic reference image');
    expect(text).toContain('Image 3 is the clean placement preview');
    expect(text).toContain('Planar graphic size lock');
    expect(text).toContain('width=240');
    expect(text).toContain('height=80');
    expect(text).toContain('normalizedBox x=0.08');
    expect(text).toContain('cornerPoints=');
    expect(text).toContain('surfacePlane=wall');
    expect(text).toContain('sizeLocked=true');
    expect(text).toContain('Planar deterministic composite + local fusion');
    expect(text).toContain('coreMask=locked');
    expect(text).toContain('edgeBandMask=only an extremely narrow 1-2 original-pixel transition/contact band');
    expect(text).toContain('protectedBackgroundMask=all original pixels outside the placement box frozen');
    expect(text).toContain('attachmentMode=flat-sign');
    expect(text).toContain('aiEditableRegion=edge-band-only');
    expect(text).toContain('edgeBandPx=2');
    expect(text).toContain('Do not AI-redraw the planar graphic core');
    expect(text).toContain('Do not let the model decide a new size');
    expect(text).toContain('Do not automatically enlarge, shrink, crop, stretch, or change proportion');
    expect(text).toContain('Preserve the reference graphic/logo/text');
    expect(text).toContain('Do not use the ordinary volumetric-object insertion strategy');
    expect(text).toContain('Do not generate a similar logo');
    expect(text).toContain('Do not change the wall/screen material itself');
    expect(text).not.toContain('Volumetric object insertion branch');
    expect(text).not.toContain('Do not generate brand Logo');
  });

  it('keeps the text part separate from all image parts', () => {
    const parts = buildApiYiParts('prompt', [
      { mimeType: 'image/png', data: 'abc' },
      { mimeType: 'image/jpeg', data: 'def' },
    ]);
    expect(parts).toEqual([
      { text: 'prompt' },
      { inlineData: { mimeType: 'image/png', data: 'abc' } },
      { inlineData: { mimeType: 'image/jpeg', data: 'def' } },
    ]);
  });

  it('keeps role-based continuous edit images in current, original, reference order', async () => {
    const current = 'data:image/png;base64,Y3VycmVudA==';
    const original = 'data:image/png;base64,b3JpZ2luYWw=';
    const reference = 'data:image/png;base64,cmVmZXJlbmNl';
    const sources = collectApiYiImageSources(createInput({
      inputImages: [
        { role: 'current', url: current },
        { role: 'original-structure-reference', url: original },
        { role: 'material-reference', url: reference },
      ],
    }));
    expect(sources).toEqual([current, original, reference]);
  });

  it('includes a continuous edit mask in the role-based APIYI image order', () => {
    const current = 'data:image/png;base64,Y3VycmVudA==';
    const original = 'data:image/png;base64,b3JpZ2luYWw=';
    const mask = 'data:image/png;base64,bWFzaw==';
    expect(collectApiYiImageSources(createInput({ inputImages: [
      { role: 'current', url: current },
      { role: 'original-structure-reference', url: original },
      { role: 'mask', url: mask },
    ] }))).toEqual([current, original, mask]);
  });

  it('stores the APIYi response id as providerTaskId', async () => {
    const provider = createApiYiNanoBanana2Provider({
      apiKey: 'test-key',
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ responseId: 'provider-task-123', candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: onePixelPng.replace(/^data:image\/png;base64,/u, '') } }] } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch,
    });
    const output = await provider.generateImage(createInput({ inputImages: [{ role: 'current', url: onePixelPng }, { role: 'original-structure-reference', url: onePixelPng }] }));
    expect(output.metadata).toMatchObject({ providerTaskId: 'provider-task-123', requestId: expect.any(String) });
  });

  it('adds the floorplan English text requirement to APIYi floorplan prompts', async () => {
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), init });
      return new Response(JSON.stringify({
        responseId: 'apiyi-floorplan-response',
        candidates: [{
          content: {
            parts: [{
              inlineData: {
                mimeType: 'image/png',
                data: onePixelPng.replace(/^data:image\/png;base64,/u, ''),
              },
            }],
          },
        }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    const provider = createApiYiNanoBanana2Provider({
      apiKey: 'test-key',
      fetchImpl: fetchImpl as typeof fetch,
    });

    await provider.generateImage(createInput({
      mode: 'floorplan',
      step: 'floorplan_to_3d',
      referenceImageDataUrls: [],
      prompt: 'Convert to a colored floor plan.',
      config: {
        generationStep: 'floorplan_to_3d',
        floorplanOutputMode: 'single',
      },
    }));

    const body = JSON.parse(String(requests[0].init?.body)) as {
      contents: Array<{ parts: Array<{ text?: string }> }>;
    };
    const text = body.contents[0].parts[0].text || '';
    expect(text).toContain('Convert to a colored floor plan.');
    expect(text).toContain('All visible text, labels, legends, room names, annotations, and material notes');
    expect(text).toContain('Do not use Chinese characters');
  });

  it('converts webp input to png inlineData', async () => {
    const webp = await sharp({
      create: {
        width: 2,
        height: 2,
        channels: 3,
        background: '#ffffff',
      },
    }).webp().toBuffer();
    const inlineData = await loadAssetAsInlineData(`data:image/webp;base64,${webp.toString('base64')}`);
    expect(inlineData.mimeType).toBe('image/png');
    expect(Buffer.from(inlineData.data, 'base64').subarray(1, 4).toString()).toBe('PNG');
  });

  it('uses the detected file header before building APIYi inlineData', async () => {
    const webp = await sharp({
      create: {
        width: 2,
        height: 2,
        channels: 3,
        background: '#ffffff',
      },
    }).webp().toBuffer();
    const inlineData = await loadAssetAsInlineData(`data:image/jpeg;base64,${webp.toString('base64')}`);

    expect(inlineData.mimeType).toBe('image/png');
    expect(Buffer.from(inlineData.data, 'base64').subarray(1, 4).toString()).toBe('PNG');
  });

  it('fails clearly when APIYI_API_KEY is missing', async () => {
    const provider = createApiYiNanoBanana2Provider({ apiKey: '' });
    const previous = process.env.APIYI_API_KEY;
    delete process.env.APIYI_API_KEY;
    try {
      await expect(provider.generateImage(createInput())).rejects.toMatchObject({
        providerError: 'APIYI_API_KEY_MISSING',
        userMessage: 'API易图片编辑失败，请稍后重试。',
      });
    } finally {
      if (previous === undefined) delete process.env.APIYI_API_KEY;
      else process.env.APIYI_API_KEY = previous;
    }
  });

  it('maps unauthorized responses to APIYI_UNAUTHORIZED', async () => {
    const provider = createApiYiNanoBanana2Provider({
      apiKey: 'invalid-key',
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({ error: { message: 'unauthorized' } }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch,
    });
    await expect(provider.generateImage(createInput())).rejects.toMatchObject({
      providerError: 'APIYI_UNAUTHORIZED',
      statusCode: 401,
    });
  });

  it('logs upstream status, error body, and trace id without image payloads', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const provider = createApiYiNanoBanana2Provider({
      apiKey: 'invalid-key',
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({
        traceId: 'trace-400',
        error: {
          message: 'invalid inline image',
          code: 'INVALID_ARGUMENT',
          details: {
            image: onePixelPng,
            raw: onePixelPng.replace(/^data:image\/png;base64,/u, ''),
          },
        },
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json', 'x-trace-id': 'trace-header-400' },
      })) as typeof fetch,
    });

    await expect(provider.generateImage(createInput())).rejects.toMatchObject({
      providerError: 'APIYI_REQUEST_FAILED',
      statusCode: 400,
      traceId: 'trace-header-400',
    });
    const [, logged] = errorSpy.mock.calls[0];
    expect(logged).toMatchObject({
      model: 'gemini-3.1-flash-image-preview',
      upstreamStatus: 400,
      traceId: 'trace-header-400',
      imageCount: 3,
      error: { message: 'invalid inline image', code: 'INVALID_ARGUMENT' },
    });
    const serialized = JSON.stringify(logged);
    expect(serialized).not.toContain('data:image/');
    expect(serialized).not.toContain(onePixelPng.replace(/^data:image\/png;base64,/u, ''));
    expect(serialized).toContain('[omitted');
    errorSpy.mockRestore();
  });

  it('fails with APIYI_IMAGE_RESULT_NOT_FOUND when candidates contain no image', async () => {
    const provider = createApiYiNanoBanana2Provider({
      apiKey: 'test-key',
      fetchImpl: vi.fn(async () => new Response(JSON.stringify({
        candidates: [{ content: { parts: [{ text: 'no image' }] } }],
      }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch,
    });
    await expect(provider.generateImage(createInput())).rejects.toMatchObject({
      providerError: 'APIYI_IMAGE_RESULT_NOT_FOUND',
    });
  });
});
