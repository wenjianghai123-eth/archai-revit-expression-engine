import { describe, expect, it } from 'vitest';
import type { ProjectReportPackage } from './projectReport';
import { buildProjectReportPptxBlob, detectImageHeader, fitInsideBox, type PptxMediaAsset } from './projectReportPptx';

function createFakePng(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

describe('projectReportPptx', () => {
  it('detects PNG dimensions from IHDR header and preserves aspect ratio inside target box', () => {
    const png = createFakePng(1920, 1080);
    expect(detectImageHeader(png)).toEqual({ ext: 'png', width: 1920, height: 1080 });

    const fitted = fitInsideBox(1920, 1080, { x: 100, y: 100, w: 1000, h: 1000 });
    expect(fitted.w).toBe(1000);
    expect(fitted.h).toBe(563);
    expect(fitted.x).toBe(100);
    expect(fitted.y).toBe(319);
  });

  it('builds a complete 16:9 OpenXML PPTX archive with cover, gallery, scheme compare, and review closing slides', async () => {
    const sourceImage = { id: 'src-1', role: 'source' as const, title: '白模原图', assetId: 'asset-src', url: '/uploads/src.png', filename: 'src.png' };
    const resultA = { id: 'res-a', role: 'primary' as const, title: '主入口透视', assetId: 'asset-a', url: '/uploads/a.png', filename: 'a.png' };
    const resultB = { id: 'res-b', role: 'candidate' as const, title: '鸟瞰视角', assetId: 'asset-b', url: '/uploads/b.png', filename: 'b.png' };

    const report: ProjectReportPackage = {
      schemaVersion: 'archai.project-report.v1',
      id: 'report-1',
      generatedAt: '2026-12-29T06:00:00.000Z',
      project: {
        id: 'proj-1',
        name: '滨海文化展馆',
        objective: '现代极简光影表达与四视角一致性汇报。',
        status: 'active',
        createdAt: '2026-12-28T00:00:00.000Z',
        updatedAt: '2026-12-29T00:00:00.000Z',
      },
      cover: resultA,
      sourceImages: [sourceImage],
      candidateSchemes: [
        {
          id: 'scheme-a',
          sourceType: 'generation-result',
          title: '主入口晴日透视',
          feature: '白模快渲',
          description: '清水混凝土与温润木格栅结合，晴日柔和侧光。',
          materialSummary: ['清水混凝土', '浅橡木格栅'],
          sourceImage,
          resultImage: resultA,
          isPrimary: true,
          isFavorite: true,
          createdAt: '2026-12-29T05:00:00.000Z',
        },
        {
          id: 'scheme-b',
          sourceType: 'generation-result',
          title: '东南向鸟瞰总图',
          feature: '白模快渲',
          description: '与主视角锁定同一主视觉锚点，统一材质与天光色温。',
          materialSummary: ['超白玻璃', '浅灰石材'],
          resultImage: resultB,
          isPrimary: false,
          isFavorite: false,
          createdAt: '2026-12-29T05:10:00.000Z',
        },
      ],
      comparisons: [],
      materialNotes: [],
      modificationHistory: [],
      primaryScheme: null,
      sharing: {
        status: 'active',
        url: 'https://archai.example.com/share/demo-token',
        expiresAt: '2027-01-05T00:00:00.000Z',
      },
      imageFiles: [sourceImage, resultA, resultB],
      summary: {
        sourceImageCount: 1,
        candidateSchemeCount: 2,
        comparisonCount: 1,
        materialNoteCount: 0,
        modificationCount: 0,
        imageFileCount: 3,
      },
    };

    const mediaMap = new Map<string, PptxMediaAsset>([
      ['asset-src', { key: 'asset-src', bytes: createFakePng(1600, 900), ext: 'png', width: 1600, height: 900 }],
      ['asset-a', { key: 'asset-a', bytes: createFakePng(1920, 1080), ext: 'png', width: 1920, height: 1080 }],
      ['asset-b', { key: 'asset-b', bytes: createFakePng(1920, 1080), ext: 'png', width: 1920, height: 1080 }],
    ]);

    const { blob, slideCount } = buildProjectReportPptxBlob(report, mediaMap);
    // Cover + Overview Gallery + 2 Scheme Slides + Closing Slide = 5 slides
    expect(slideCount).toBe(5);
    expect(blob.type).toBe('application/vnd.openxmlformats-officedocument.presentationml.presentation');

    const bytes = new Uint8Array(await blob.arrayBuffer());
    const view = new DataView(bytes.buffer);
    const text = new TextDecoder().decode(bytes);
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    expect(text).toContain('[Content_Types].xml');
    expect(text).toContain('ppt/presentation.xml');
    expect(text).toContain('type="screen16x9"');
    expect(text).toContain('ppt/slides/slide1.xml');
    expect(text).toContain('ppt/slides/slide5.xml');
    expect(text).toContain('ppt/media/image1.png');
    expect(text).toContain('滨海文化展馆');
    expect(text).toContain('主入口晴日透视');
    expect(text).toContain('https://archai.example.com/share/demo-token');
  });
});
