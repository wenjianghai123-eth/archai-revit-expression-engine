import { buildApiUrl } from '../lib/apiBaseUrl';
import { getAccessToken } from '../lib/authToken';
import { resolveAssetUrl } from '../utils/assetUrl';
import type { ProjectReportImage, ProjectReportPackage } from './projectReport';
import { createZipArchive, type ArchiveEntry } from './projectReportArchive';

const SLIDE_W = 12192000; // 13.333 in (16:9 widescreen)
const SLIDE_H = 6858000;  // 7.5 in
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';

export interface PptxMediaAsset {
  key: string;
  bytes: Uint8Array;
  ext: 'png' | 'jpg';
  width: number;
  height: number;
}

export interface ProjectReportPptxResult {
  slideCount: number;
  includedImages: number;
  skippedImages: number;
  filename: string;
}

interface SlideImagePlacement {
  relId: string;
  mediaPath: string;
  mediaExt: 'png' | 'jpg';
  bytes: Uint8Array;
  x: number;
  y: number;
  cx: number;
  cy: number;
  name: string;
}

interface BuiltSlide {
  xml: string;
  images: SlideImagePlacement[];
}

export async function downloadProjectReportPptx(report: ProjectReportPackage): Promise<ProjectReportPptxResult> {
  const uniqueImages = collectReportImagesForPptx(report);
  const mediaMap = new Map<string, PptxMediaAsset>();
  let skippedImages = 0;

  for (const image of uniqueImages) {
    const key = readImageLookupKey(image);
    if (mediaMap.has(key)) continue;
    try {
      const media = await fetchAndNormalizeMedia(image, key);
      mediaMap.set(key, media);
    } catch (error) {
      skippedImages += 1;
      console.error('[project-report-pptx] image fetch failed', {
        imageId: image.id,
        assetId: image.assetId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const { blob, slideCount } = buildProjectReportPptxBlob(report, mediaMap);
  const filename = `${sanitizeFilename(report.project.name)}-方案汇报.pptx`;
  triggerBlobDownload(blob, filename);

  return {
    slideCount,
    includedImages: mediaMap.size,
    skippedImages,
    filename,
  };
}

/**
 * Pure synchronous builder for unit-testable, zero-dependency 16:9 PPTX generation.
 */
export function buildProjectReportPptxBlob(
  report: ProjectReportPackage,
  mediaMap: Map<string, PptxMediaAsset>,
): { blob: Blob; slideCount: number } {
  const slides: BuiltSlide[] = [];
  let mediaCounter = 0;

  const nextMedia = (image: ProjectReportImage | null | undefined, box: { x: number; y: number; w: number; h: number }, name: string): SlideImagePlacement | null => {
    if (!image) return null;
    const asset = mediaMap.get(readImageLookupKey(image));
    if (!asset) return null;
    mediaCounter += 1;
    const fitted = fitInsideBox(asset.width, asset.height, box);
    return {
      relId: `rIdImg${mediaCounter}`,
      mediaPath: `ppt/media/image${mediaCounter}.${asset.ext}`,
      mediaExt: asset.ext,
      bytes: asset.bytes,
      x: fitted.x,
      y: fitted.y,
      cx: fitted.w,
      cy: fitted.h,
      name,
    };
  };

  // Slide 1: Cover
  slides.push(buildCoverSlide(report, nextMedia));

  // Slide 2: Overview Gallery (when >= 2 schemes)
  if (report.candidateSchemes.length >= 2) {
    slides.push(buildOverviewGallerySlide(report, nextMedia));
  }

  // Slides 3..N: Individual Scheme Showcase / Before-After Compare
  const schemesToRender = report.candidateSchemes.slice(0, 12);
  schemesToRender.forEach((scheme, index) => {
    slides.push(buildSchemeSlide(scheme, index, schemesToRender.length, report.project.name, nextMedia));
  });

  // Closing Slide: Delivery & Online Client Review
  slides.push(buildClosingSlide(report));

  const encoder = new TextEncoder();
  const entries: ArchiveEntry[] = [];
  const usedExts = new Set<'png' | 'jpg'>();

  slides.forEach((slide, idx) => {
    const slideNumber = idx + 1;
    slide.images.forEach(img => {
      usedExts.add(img.mediaExt);
      entries.push({ name: img.mediaPath, data: img.bytes });
    });
    entries.push({
      name: `ppt/slides/slide${slideNumber}.xml`,
      data: encoder.encode(slide.xml),
    });
    entries.push({
      name: `ppt/slides/_rels/slide${slideNumber}.xml.rels`,
      data: encoder.encode(buildSlideRelsXml(slide.images)),
    });
  });

  entries.push(
    { name: '[Content_Types].xml', data: encoder.encode(buildContentTypesXml(slides.length, usedExts)) },
    { name: '_rels/.rels', data: encoder.encode(buildRootRelsXml()) },
    { name: 'ppt/presentation.xml', data: encoder.encode(buildPresentationXml(slides.length)) },
    { name: 'ppt/_rels/presentation.xml.rels', data: encoder.encode(buildPresentationRelsXml(slides.length)) },
    { name: 'ppt/slideMasters/slideMaster1.xml', data: encoder.encode(buildSlideMasterXml()) },
    { name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels', data: encoder.encode(buildSlideMasterRelsXml()) },
    { name: 'ppt/slideLayouts/slideLayout1.xml', data: encoder.encode(buildSlideLayoutXml()) },
    { name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels', data: encoder.encode(buildSlideLayoutRelsXml()) },
    { name: 'ppt/theme/theme1.xml', data: encoder.encode(buildThemeXml()) },
  );

  const zipBlob = createZipArchive(entries);
  return {
    blob: new Blob([zipBlob], { type: PPTX_MIME }),
    slideCount: slides.length,
  };
}

function buildCoverSlide(
  report: ProjectReportPackage,
  placeImage: (image: ProjectReportImage | null | undefined, box: { x: number; y: number; w: number; h: number }, name: string) => SlideImagePlacement | null,
): BuiltSlide {
  const coverImage = placeImage(
    report.cover || report.primaryScheme?.resultImage || report.candidateSchemes[0]?.resultImage || report.imageFiles[0],
    { x: 5150000, y: 580000, w: 6550000, h: 5680000 },
    '封面主图',
  );
  const shapes: string[] = [
    // Subtle dark architectural frame behind hero image
    rectShape(10, 5050000, 480000, 6750000, 5880000, '1E293B', '334155'),
    // Teal vertical accent stripe on left
    rectShape(11, 560000, 1280000, 72000, 2900000, '14B8A6'),
    textBox(12, 760000, 1260000, 4000000, 360000, '烛照AI · 建筑空间方案汇报', { fontSize: 1300, bold: true, color: '5EEAD4' }),
    textBox(13, 760000, 1740000, 4100000, 1500000, truncateText(report.project.name || '建筑设计方案', 36), { fontSize: 3400, bold: true, color: 'FFFFFF' }),
    textBox(14, 760000, 3360000, 4050000, 1250000, truncateText(report.project.objective || '空间概念表达、多方案对比与可视化成果汇报。', 120), { fontSize: 1400, color: 'CBD5E1' }),
    textBox(15, 760000, 5360000, 4050000, 820000, [
      `导出日期：${formatDateShort(report.generatedAt)}`,
      `精选方案：${report.candidateSchemes.length} 套 · 高清图片：${report.imageFiles.length} 张`,
      report.sharing.status === 'active' ? '在线评审状态：已开启客户批注链接' : '',
    ].filter(Boolean).join('\n'), { fontSize: 1150, color: '94A3B8' }),
  ];

  const images = coverImage ? [coverImage] : [];
  if (coverImage) {
    shapes.push(pictureShape(20, coverImage));
  } else {
    shapes.push(textBox(21, 5650000, 3100000, 5500000, 600000, '暂无封面效果图', { fontSize: 1800, color: '64748B', align: 'ctr' }));
  }

  return {
    xml: wrapSlideXml('0F172A', shapes.join('')),
    images,
  };
}

function buildOverviewGallerySlide(
  report: ProjectReportPackage,
  placeImage: (image: ProjectReportImage | null | undefined, box: { x: number; y: number; w: number; h: number }, name: string) => SlideImagePlacement | null,
): BuiltSlide {
  const shapes: string[] = [
    rectShape(10, 0, 0, SLIDE_W, 860000, 'FFFFFF', 'E2E8F0'),
    rectShape(11, 480000, 240000, 65000, 380000, '0D9488'),
    textBox(12, 620000, 200000, 7600000, 460000, `${truncateText(report.project.name, 26)} · 方案总览矩阵`, { fontSize: 2200, bold: true, color: '0F172A' }),
    textBox(13, 8600000, 270000, 3100000, 340000, `共 ${report.candidateSchemes.length} 套方案 · ${formatDateShort(report.generatedAt)}`, { fontSize: 1150, color: '64748B', align: 'r' }),
  ];

  const images: SlideImagePlacement[] = [];
  const featured = report.candidateSchemes.slice(0, 4);
  const cardPositions = [
    { x: 480000, y: 1120000, w: 5460000, h: 2560000 },
    { x: 6250000, y: 1120000, w: 5460000, h: 2560000 },
    { x: 480000, y: 3920000, w: 5460000, h: 2560000 },
    { x: 6250000, y: 3920000, w: 5460000, h: 2560000 },
  ];

  featured.forEach((scheme, idx) => {
    const pos = cardPositions[idx];
    const baseId = 30 + idx * 10;
    shapes.push(rectShape(baseId, pos.x, pos.y, pos.w, pos.h, 'FFFFFF', 'E2E8F0'));
    const placed = placeImage(
      scheme.resultImage,
      { x: pos.x + 120000, y: pos.y + 110000, w: pos.w - 240000, h: pos.h - 620000 },
      `总览图-${idx + 1}`,
    );
    if (placed) {
      images.push(placed);
      shapes.push(pictureShape(baseId + 1, placed));
    }
    const tag = scheme.isPrimary ? ' [主方案]' : scheme.isFavorite ? ' [已收藏]' : '';
    shapes.push(
      textBox(
        baseId + 2,
        pos.x + 140000,
        pos.y + pos.h - 460000,
        pos.w - 280000,
        380000,
        `${String(idx + 1).padStart(2, '0')} · ${truncateText(scheme.title, 22)}${tag}  |  ${truncateText(scheme.feature, 12)}`,
        { fontSize: 1200, bold: true, color: '1E293B' },
      ),
    );
  });

  return {
    xml: wrapSlideXml('F8FAFC', shapes.join('')),
    images,
  };
}

function buildSchemeSlide(
  scheme: ProjectReportPackage['candidateSchemes'][number],
  index: number,
  total: number,
  projectName: string,
  placeImage: (image: ProjectReportImage | null | undefined, box: { x: number; y: number; w: number; h: number }, name: string) => SlideImagePlacement | null,
): BuiltSlide {
  const images: SlideImagePlacement[] = [];
  const badgeText = scheme.isPrimary ? '推荐主方案' : scheme.isFavorite ? '精选收藏' : scheme.feature;
  const shapes: string[] = [
    rectShape(10, 0, 0, SLIDE_W, 820000, 'FFFFFF', 'E2E8F0'),
    rectShape(11, 480000, 230000, 65000, 360000, '0D9488'),
    textBox(12, 620000, 190000, 8200000, 440000, `${String(index + 1).padStart(2, '0')}  ${truncateText(scheme.title, 32)}`, { fontSize: 2100, bold: true, color: '0F172A' }),
    textBox(13, 8950000, 250000, 2750000, 340000, `${badgeText} · ${index + 1}/${total}`, { fontSize: 1150, bold: true, color: '0D9488', align: 'r' }),
  ];

  const hasSource = Boolean(scheme.sourceImage);
  const mainPlaced = placeImage(
    scheme.resultImage,
    hasSource
      ? { x: 4380000, y: 1060000, w: 7330000, h: 5260000 }
      : { x: 480000, y: 1060000, w: 7800000, h: 5260000 },
    `方案主图-${index + 1}`,
  );
  const sourcePlaced = hasSource
    ? placeImage(scheme.sourceImage, { x: 580000, y: 1440000, w: 3340000, h: 2180000 }, `原图参考-${index + 1}`)
    : null;

  if (hasSource) {
    // Left column: Source image reference + structured notes
    shapes.push(rectShape(20, 480000, 1060000, 3560000, 5260000, 'FFFFFF', 'E2E8F0'));
    shapes.push(textBox(21, 580000, 1140000, 3340000, 260000, '原图 / 白模视角参考', { fontSize: 1100, bold: true, color: '64748B' }));
    if (sourcePlaced) {
      images.push(sourcePlaced);
      shapes.push(pictureShape(22, sourcePlaced));
    }
    shapes.push(rectShape(23, 4280000, 1060000, 7430000, 5260000, 'FFFFFF', 'E2E8F0'));
    if (mainPlaced) {
      images.push(mainPlaced);
      shapes.push(pictureShape(24, mainPlaced));
    }
    shapes.push(
      textBox(25, 580000, 3760000, 3340000, 2400000, buildSchemeNotesText(scheme), { fontSize: 1150, color: '334155' }),
    );
  } else {
    // Left 65% hero image, right architectural notes column
    shapes.push(rectShape(20, 480000, 1060000, 7800000, 5260000, 'FFFFFF', 'E2E8F0'));
    if (mainPlaced) {
      images.push(mainPlaced);
      shapes.push(pictureShape(21, mainPlaced));
    }
    shapes.push(rectShape(22, 8540000, 1060000, 3170000, 5260000, 'FFFFFF', 'E2E8F0'));
    shapes.push(textBox(23, 8720000, 1220000, 2820000, 340000, '方案设计说明', { fontSize: 1400, bold: true, color: '0F172A' }));
    shapes.push(textBox(24, 8720000, 1660000, 2820000, 4460000, buildSchemeNotesText(scheme), { fontSize: 1200, color: '334155' }));
  }

  shapes.push(
    textBox(40, 480000, 6460000, 11230000, 280000, `${truncateText(projectName, 40)}  |  烛照AI 建筑空间智能表达平台`, { fontSize: 950, color: '94A3B8' }),
  );

  return {
    xml: wrapSlideXml('F8FAFC', shapes.join('')),
    images,
  };
}

function buildClosingSlide(report: ProjectReportPackage): BuiltSlide {
  const reviewLines = report.sharing.status === 'active' && report.sharing.url
    ? [
        '甲方在线互动评审链接（支持前后滑块对比与一键批注定稿）：',
        report.sharing.url,
        report.sharing.expiresAt ? `链接有效期至：${formatDateShort(report.sharing.expiresAt)}` : '',
      ].filter(Boolean)
    : ['可在项目详情页生成「客户在线评审链接」，邀请甲方直接在浏览器批注方案。'];

  const shapes: string[] = [
    rectShape(10, 960000, 1900000, 80000, 2500000, '14B8A6'),
    textBox(11, 1200000, 1920000, 9600000, 700000, '感谢审阅 · 期待反馈意见', { fontSize: 3200, bold: true, color: 'FFFFFF' }),
    textBox(12, 1200000, 2760000, 9600000, 500000, `${truncateText(report.project.name, 42)} · 共汇编 ${report.candidateSchemes.length} 套方案成果`, { fontSize: 1500, color: 'CBD5E1' }),
    rectShape(13, 1200000, 3560000, 9750000, 1520000, '1E293B', '334155'),
    textBox(14, 1440000, 3760000, 9260000, 1160000, reviewLines.join('\n'), { fontSize: 1300, color: 'E2E8F0' }),
    textBox(15, 1200000, 5860000, 9600000, 340000, `由 烛照AI（ArchAI Expression Engine）自动排版生成 · ${formatDateShort(report.generatedAt)}`, { fontSize: 1050, color: '64748B' }),
  ];

  return {
    xml: wrapSlideXml('0F172A', shapes.join('')),
    images: [],
  };
}

function buildSchemeNotesText(scheme: ProjectReportPackage['candidateSchemes'][number]): string {
  const lines: string[] = [];
  if (scheme.feature) lines.push(`功能通道：${scheme.feature}`);
  if (scheme.description) lines.push(`设计方向：${truncateText(scheme.description, 120)}`);
  if (scheme.differenceSummary) lines.push(`核心变化：${truncateText(scheme.differenceSummary, 100)}`);
  if (scheme.materialSummary.length > 0) {
    lines.push(`材质要点：${truncateText(scheme.materialSummary.join('、'), 90)}`);
  }
  if (scheme.prompt) {
    lines.push(`表达意图：${truncateText(scheme.prompt, 110)}`);
  }
  lines.push(`生成时间：${formatDateShort(scheme.createdAt)}`);
  return lines.join('\n\n');
}

function collectReportImagesForPptx(report: ProjectReportPackage): ProjectReportImage[] {
  const list: ProjectReportImage[] = [];
  if (report.cover) list.push(report.cover);
  for (const scheme of report.candidateSchemes.slice(0, 12)) {
    if (scheme.sourceImage) list.push(scheme.sourceImage);
    list.push(scheme.resultImage);
  }
  for (const image of report.imageFiles.slice(0, 4)) {
    list.push(image);
  }
  return list;
}

function readImageLookupKey(image: ProjectReportImage): string {
  return image.assetId || image.url || image.id;
}

async function fetchAndNormalizeMedia(image: ProjectReportImage, key: string): Promise<PptxMediaAsset> {
  const accessToken = getAccessToken();
  const requestUrl = image.assetId
    ? buildApiUrl(`/api/assets/${encodeURIComponent(image.assetId)}/download`)
    : resolveAssetUrl(image.url);
  const response = await fetch(requestUrl, {
    credentials: 'same-origin',
    headers: accessToken ? { Authorization: `Bearer ${accessToken}` } : undefined,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const blob = await response.blob();
  const rawBytes = new Uint8Array(await blob.arrayBuffer());
  if (rawBytes.length === 0) throw new Error('Empty image bytes');

  const detected = detectImageHeader(rawBytes);
  if (detected) {
    return { key, bytes: rawBytes, ext: detected.ext, width: detected.width, height: detected.height };
  }

  // Convert WebP or non-PNG/JPEG formats into PNG via browser Canvas so PowerPoint/WPS renders reliably
  const converted = await convertBlobToPng(blob);
  return { key, ...converted };
}

export function detectImageHeader(bytes: Uint8Array): { ext: 'png' | 'jpg'; width: number; height: number } | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width/height at offsets 16..23
  if (
    bytes.length >= 24
    && bytes[0] === 0x89
    && bytes[1] === 0x50
    && bytes[2] === 0x4e
    && bytes[3] === 0x47
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width > 0 && height > 0) return { ext: 'png', width, height };
  }

  // JPEG: FF D8
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 8 < bytes.length) {
      if (bytes[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      const marker = bytes[offset + 1];
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const segmentLength = (bytes[offset + 2] << 8) | bytes[offset + 3];
      if (segmentLength < 2) break;
      const isSof = (marker >= 0xc0 && marker <= 0xc3)
        || (marker >= 0xc5 && marker <= 0xc7)
        || (marker >= 0xc9 && marker <= 0xcb)
        || (marker >= 0xcd && marker <= 0xcf);
      if (isSof && offset + 9 <= bytes.length) {
        const height = (bytes[offset + 5] << 8) | bytes[offset + 6];
        const width = (bytes[offset + 7] << 8) | bytes[offset + 8];
        if (width > 0 && height > 0) return { ext: 'jpg', width, height };
      }
      offset += 2 + segmentLength;
    }
    return { ext: 'jpg', width: 1600, height: 900 };
  }

  return null;
}

async function convertBlobToPng(blob: Blob): Promise<{ bytes: Uint8Array; ext: 'png'; width: number; height: number }> {
  const objectUrl = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image decode failed'));
      el.src = objectUrl;
    });
    const width = img.naturalWidth || 1600;
    const height = img.naturalHeight || 900;
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D unavailable');
    ctx.drawImage(img, 0, 0, width, height);
    const pngBlob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(result => (result ? resolve(result) : reject(new Error('PNG encode failed'))), 'image/png');
    });
    return { bytes: new Uint8Array(await pngBlob.arrayBuffer()), ext: 'png', width, height };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export function fitInsideBox(
  imgW: number,
  imgH: number,
  box: { x: number; y: number; w: number; h: number },
): { x: number; y: number; w: number; h: number } {
  const safeW = Math.max(1, imgW);
  const safeH = Math.max(1, imgH);
  const scale = Math.min(box.w / safeW, box.h / safeH);
  const w = Math.round(safeW * scale);
  const h = Math.round(safeH * scale);
  return {
    x: Math.round(box.x + (box.w - w) / 2),
    y: Math.round(box.y + (box.h - h) / 2),
    w,
    h,
  };
}

function wrapSlideXml(bgHex: string, shapeTreeContent: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">',
    '<p:cSld>',
    `<p:bg><p:bgPr><a:solidFill><a:srgbClr val="${bgHex}"/></a:solidFill><a:effectLst/></p:bgPr></p:bg>`,
    '<p:spTree>',
    '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>',
    '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>',
    shapeTreeContent,
    '</p:spTree>',
    '</p:cSld>',
    '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>',
    '</p:sld>',
  ].join('');
}

function rectShape(
  id: number,
  x: number,
  y: number,
  cx: number,
  cy: number,
  fillHex: string,
  borderHex?: string,
): string {
  const lnXml = borderHex
    ? `<a:ln w="9525"><a:solidFill><a:srgbClr val="${borderHex}"/></a:solidFill></a:ln>`
    : '<a:ln><a:noFill/></a:ln>';
  return [
    '<p:sp>',
    `<p:nvSpPr><p:cNvPr id="${id}" name="Rect ${id}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>`,
    `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="${fillHex}"/></a:solidFill>${lnXml}</p:spPr>`,
    '</p:sp>',
  ].join('');
}

function textBox(
  id: number,
  x: number,
  y: number,
  cx: number,
  cy: number,
  text: string,
  options: { fontSize?: number; bold?: boolean; color?: string; align?: 'l' | 'ctr' | 'r' } = {},
): string {
  const fontSize = options.fontSize ?? 1400;
  const boldAttr = options.bold ? ' b="1"' : '';
  const color = options.color ?? '0F172A';
  const align = options.align ?? 'l';
  const paragraphs = text.split(/\r?\n/u).map(line => (
    `<a:p><a:pPr algn="${align}"/><a:r><a:rPr lang="zh-CN" sz="${fontSize}"${boldAttr} dirty="0"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:latin typeface="Microsoft YaHei"/><a:ea typeface="Microsoft YaHei"/></a:rPr><a:t>${escapeXml(line || ' ')}</a:t></a:r></a:p>`
  )).join('');

  return [
    '<p:sp>',
    `<p:nvSpPr><p:cNvPr id="${id}" name="Text ${id}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>`,
    `<p:spPr><a:xfrm><a:off x="${x}" y="${y}"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln></p:spPr>`,
    `<p:txBody><a:bodyPr wrap="square" lIns="45720" tIns="22860" rIns="45720" bIns="22860"/><a:lstStyle/>${paragraphs}</p:txBody>`,
    '</p:sp>',
  ].join('');
}

function pictureShape(id: number, image: SlideImagePlacement): string {
  return [
    '<p:pic>',
    `<p:nvPicPr><p:cNvPr id="${id}" name="${escapeXml(image.name)}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>`,
    `<p:blipFill><a:blip r:embed="${image.relId}"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>`,
    `<p:spPr><a:xfrm><a:off x="${image.x}" y="${image.y}"/><a:ext cx="${image.cx}" cy="${image.cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>`,
    '</p:pic>',
  ].join('');
}

function buildSlideRelsXml(images: SlideImagePlacement[]): string {
  const imageRels = images.map(img => (
    `<Relationship Id="${img.relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/${img.mediaPath.split('/').pop()}"/>`
  )).join('');
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>',
    imageRels,
    '</Relationships>',
  ].join('');
}

function buildContentTypesXml(slideCount: number, usedExts: Set<'png' | 'jpg'>): string {
  const imageDefaults = [
    usedExts.has('png') ? '<Default Extension="png" ContentType="image/png"/>' : '',
    usedExts.has('jpg') ? '<Default Extension="jpg" ContentType="image/jpeg"/>' : '',
  ].join('');
  const slideOverrides = Array.from({ length: slideCount }, (_, idx) => (
    `<Override PartName="/ppt/slides/slide${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`
  )).join('');

  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    imageDefaults,
    '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>',
    '<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>',
    '<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>',
    '<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>',
    slideOverrides,
    '</Types>',
  ].join('');
}

function buildRootRelsXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>',
    '</Relationships>',
  ].join('');
}

function buildPresentationXml(slideCount: number): string {
  const slideIds = Array.from({ length: slideCount }, (_, idx) => (
    `<p:sldId id="${256 + idx}" r:id="rId${idx + 2}"/>`
  )).join('');

  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">',
    '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>',
    `<p:sldIdLst>${slideIds}</p:sldIdLst>`,
    `<p:sldSz cx="${SLIDE_W}" cy="${SLIDE_H}" type="screen16x9"/>`,
    `<p:notesSz cx="${SLIDE_H}" cy="${SLIDE_W}"/>`,
    '</p:presentation>',
  ].join('');
}

function buildPresentationRelsXml(slideCount: number): string {
  const slideRels = Array.from({ length: slideCount }, (_, idx) => (
    `<Relationship Id="rId${idx + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${idx + 1}.xml"/>`
  )).join('');

  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>',
    slideRels,
    '</Relationships>',
  ].join('');
}

function buildSlideMasterXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">',
    '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld>',
    '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>',
    '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>',
    '</p:sldMaster>',
  ].join('');
}

function buildSlideMasterRelsXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>',
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>',
    '</Relationships>',
  ].join('');
}

function buildSlideLayoutXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank" preserve="1">',
    '<p:cSld name="Blank"><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld>',
    '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr>',
    '</p:sldLayout>',
  ].join('');
}

function buildSlideLayoutRelsXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>',
    '</Relationships>',
  ].join('');
}

function buildThemeXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="ArchAI Studio">',
    '<a:themeElements>',
    '<a:clrScheme name="ArchAI"><a:dk1><a:srgbClr val="0F172A"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1E293B"/></a:dk2><a:lt2><a:srgbClr val="F8FAFC"/></a:lt2><a:accent1><a:srgbClr val="0D9488"/></a:accent1><a:accent2><a:srgbClr val="2563EB"/></a:accent2><a:accent3><a:srgbClr val="D97706"/></a:accent3><a:accent4><a:srgbClr val="475569"/></a:accent4><a:accent5><a:srgbClr val="0891B2"/></a:accent5><a:accent6><a:srgbClr val="64748B"/></a:accent6><a:hlink><a:srgbClr val="2563EB"/></a:hlink><a:folHlink><a:srgbClr val="7C3AED"/></a:folHlink></a:clrScheme>',
    '<a:fontScheme name="ArchAI"><a:majorFont><a:latin typeface="Microsoft YaHei"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface="Microsoft YaHei"/></a:majorFont><a:minorFont><a:latin typeface="Microsoft YaHei"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface="Microsoft YaHei"/></a:minorFont></a:fontScheme>',
    '<a:fmtScheme name="ArchAI"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>',
    '</a:themeElements>',
    '</a:theme>',
  ].join('');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&apos;');
}

function truncateText(value: string, maxLength: number): string {
  const clean = value.replace(/\s+/gu, ' ').trim();
  if (clean.length <= maxLength) return clean;
  return `${clean.slice(0, Math.max(1, maxLength - 1))}…`;
}

function formatDateShort(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function sanitizeFilename(value: string): string {
  const sanitized = value
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/gu, '-')
    .replace(/\s+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 80);
  return sanitized || 'archai-report';
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
