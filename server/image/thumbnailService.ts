import sharp from 'sharp';
import { createStoredFilename, fileStorageProvider } from '../fileStorage';

const THUMBNAIL_MIN_BYTES = 120 * 1024; // 小于 120KB 的图片（含单测小图）跳过缩略图生成
const THUMBNAIL_MAX_EDGE = 640;
const THUMBNAIL_WEBP_QUALITY = 76;

export interface GeneratedThumbnailInfo {
  url: string;
  sizeBytes: number;
  width?: number;
  height?: number;
}

/**
 * 为大体积生成结果图/上传图自动生成轻量 WebP 缩略图（宽/高 <= 640px，约 20–50KB）。
 * 列表、历史记录、项目封面与分享瀑布流优先使用缩略图实现秒开；全屏预览与下载继续使用原图。
 * 任何异常均静默降级返回 null，绝不阻塞主业务出图流程。
 */
export async function createThumbnailForImageBuffer(
  content: Buffer,
  options: { userId: string; basename?: string },
): Promise<GeneratedThumbnailInfo | null> {
  if (!content || content.length < THUMBNAIL_MIN_BYTES) {
    return null;
  }

  try {
    const meta = await sharp(content).metadata();
    if (!meta.width || !meta.height) return null;

    const thumbBuffer = await sharp(content)
      .rotate()
      .resize({
        width: THUMBNAIL_MAX_EDGE,
        height: THUMBNAIL_MAX_EDGE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: THUMBNAIL_WEBP_QUALITY })
      .toBuffer();

    if (thumbBuffer.length === 0 || thumbBuffer.length >= content.length) {
      return null;
    }

    const thumbMeta = await sharp(thumbBuffer).metadata().catch(() => null);
    const stored = await fileStorageProvider.uploadImage({
      content: thumbBuffer,
      filename: `thumbnails/${createStoredFilename('webp', options.basename ? `${options.basename}-thumb` : 'thumb')}`,
      mimeType: 'image/webp',
      userId: options.userId,
    });

    return {
      url: stored.url,
      sizeBytes: thumbBuffer.length,
      width: thumbMeta?.width,
      height: thumbMeta?.height,
    };
  } catch {
    return null;
  }
}
