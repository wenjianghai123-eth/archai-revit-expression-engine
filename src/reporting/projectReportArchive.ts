import { buildApiUrl } from '../lib/apiBaseUrl';
import { getAccessToken } from '../lib/authToken';
import { resolveAssetUrl } from '../utils/assetUrl';
import type { ProjectReportImage, ProjectReportPackage } from './projectReport';

export interface ArchiveEntry {
  name: string;
  data: Uint8Array;
  modifiedAt?: Date;
}

export interface ProjectReportArchiveResult {
  includedImages: number;
  skippedImages: number;
  format: 'zip';
}

export async function downloadProjectReportArchive(report: ProjectReportPackage): Promise<ProjectReportArchiveResult> {
  const imageEntries: ArchiveEntry[] = [];
  let skippedImages = 0;
  for (let index = 0; index < report.imageFiles.length; index += 1) {
    const image = report.imageFiles[index];
    try {
      const blob = await fetchReportImage(image);
      imageEntries.push({
        name: `images/${String(index + 1).padStart(3, '0')}-${sanitizeArchiveFilename(image.filename)}`,
        data: new Uint8Array(await blob.arrayBuffer()),
        modifiedAt: image.createdAt ? new Date(image.createdAt) : undefined,
      });
    } catch (error) {
      skippedImages += 1;
      console.error('[project-report] image packaging failed', {
        imageId: image.id,
        assetId: image.assetId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const manifest = {
    ...report,
    archive: {
      format: 'zip',
      includedImages: imageEntries.length,
      skippedImages,
      imageDirectory: 'images/',
    },
  };
  const encoder = new TextEncoder();
  const readmeBytes = encoder.encode(buildReportReadmeText(report, imageEntries.map(entry => entry.name), skippedImages));
  const manifestBytes = encoder.encode(JSON.stringify(manifest, null, 2));
  const archive = createZipArchive([
    { name: '汇报说明.txt', data: readmeBytes },
    { name: 'project-report.json', data: manifestBytes },
    ...imageEntries,
  ]);
  downloadBlob(archive, `${sanitizeArchiveFilename(report.project.name)}-汇报包.zip`);
  return { includedImages: imageEntries.length, skippedImages, format: 'zip' };
}

/**
 * Generates a standard PKZIP archive (Store method, UTF-8 filename flag)
 * natively readable by Windows Explorer, macOS Finder, and standard unzip tools.
 */
export function createZipArchive(entries: ArchiveEntry[]): Blob {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const normalizedName = entry.name.replace(/^\/+/u, '').replace(/\\/gu, '/');
    const nameBytes = encoder.encode(normalizedName);
    const data = entry.data;
    const crc = computeCrc32(data);
    const { dosTime, dosDate } = toDosDateTime(entry.modifiedAt || new Date());

    const localHeader = new Uint8Array(30 + nameBytes.length);
    const localView = new DataView(localHeader.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0x0800, true);
    localView.setUint16(8, 0, true);
    localView.setUint16(10, dosTime, true);
    localView.setUint16(12, dosDate, true);
    localView.setUint32(14, crc, true);
    localView.setUint32(18, data.length, true);
    localView.setUint32(22, data.length, true);
    localView.setUint16(26, nameBytes.length, true);
    localView.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(centralHeader.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0x0800, true);
    centralView.setUint16(10, 0, true);
    centralView.setUint16(12, dosTime, true);
    centralView.setUint16(14, dosDate, true);
    centralView.setUint32(16, crc, true);
    centralView.setUint32(20, data.length, true);
    centralView.setUint32(24, data.length, true);
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint16(30, 0, true);
    centralView.setUint16(32, 0, true);
    centralView.setUint16(34, 0, true);
    centralView.setUint16(36, 0, true);
    centralView.setUint32(38, 0, true);
    centralView.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    localParts.push(localHeader, data);
    centralParts.push(centralHeader);
    offset += localHeader.length + data.length;
  }

  const centralDirectorySize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const endRecord = new Uint8Array(22);
  const endView = new DataView(endRecord.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(4, 0, true);
  endView.setUint16(6, 0, true);
  endView.setUint16(8, entries.length, true);
  endView.setUint16(10, entries.length, true);
  endView.setUint32(12, centralDirectorySize, true);
  endView.setUint32(16, offset, true);
  endView.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralParts, endRecord] as BlobPart[], { type: 'application/zip' });
}

function buildReportReadmeText(
  report: ProjectReportPackage,
  imagePaths: string[],
  skippedImages: number,
): string {
  const lines = [
    '========================================',
    `烛照AI 项目汇报包 · ${report.project.name}`,
    '========================================',
    `导出时间：${report.generatedAt}`,
    report.project.objective ? `项目说明：${report.project.objective}` : '',
    `包含高清图片：${imagePaths.length} 张${skippedImages ? `（另有 ${skippedImages} 张图片读取失败，元信息已保留于 project-report.json）` : ''}`,
    `候选方案数：${report.candidateSchemes.length}`,
    report.sharing.status === 'active' && report.sharing.url
      ? `客户在线评审链接：${report.sharing.url}`
      : '',
    '',
    '目录说明：',
    '- images/             已选定稿与方案原图',
    '- project-report.json 完整结构化项目与方案元数据',
    '- 汇报说明.txt         本概览文档',
    '',
    '图片清单：',
    ...(imagePaths.length > 0 ? imagePaths.map((path, index) => `${index + 1}. ${path}`) : ['（暂无图片）']),
  ];
  return lines.filter((line, index, arr) => line !== '' || (index > 0 && arr[index - 1] !== '')).join('\r\n') + '\r\n';
}

const crc32Table = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let value = i;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1);
    }
    table[i] = value >>> 0;
  }
  return table;
})();

function computeCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index += 1) {
    crc = crc32Table[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const validDate = Number.isNaN(date.getTime()) ? new Date() : date;
  const year = Math.min(2107, Math.max(1980, validDate.getFullYear()));
  const month = validDate.getMonth() + 1;
  const day = validDate.getDate();
  const hours = validDate.getHours();
  const minutes = validDate.getMinutes();
  const seconds = Math.floor(validDate.getSeconds() / 2);
  return {
    dosTime: ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f),
    dosDate: (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f),
  };
}

async function fetchReportImage(image: ProjectReportImage): Promise<Blob> {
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
  if (!blob.type.startsWith('image/') && blob.size === 0) throw new Error('Empty or invalid image response.');
  return blob;
}

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function sanitizeArchiveFilename(value: string): string {
  const sanitized = value
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/gu, '-')
    .replace(/\s+/gu, '-')
    .replace(/^-+|-+$/gu, '')
    .slice(0, 90);
  return sanitized || 'archai-report';
}
