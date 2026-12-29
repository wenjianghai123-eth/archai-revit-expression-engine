import { describe, expect, it } from 'vitest';
import { buildQrMatrix, generateQrCodeSvgDataUrl } from './qrCodeSvg';

describe('qrCodeSvg (offline China-friendly QR generator)', () => {
  it('builds a valid square QR matrix with standard 7x7 finder patterns in three corners', () => {
    const matrix = buildQrMatrix('https://archai.example.cn/share/panorama/demo-123');
    const size = matrix.length;

    expect(size).toBeGreaterThanOrEqual(21);
    expect(matrix.every(row => row.length === size)).toBe(true);

    // Top-left finder outer border and 3x3 dark center
    expect(matrix[0][0]).toBe(true);
    expect(matrix[0][6]).toBe(true);
    expect(matrix[6][0]).toBe(true);
    expect(matrix[3][3]).toBe(true);
    expect(matrix[1][1]).toBe(false);

    // Top-right and bottom-left finder centers
    expect(matrix[3][size - 4]).toBe(true);
    expect(matrix[size - 4][3]).toBe(true);
  });

  it('scales cleanly for long share URLs and outputs self-contained SVG data URLs without external hosts', () => {
    const longUrl = 'https://archai.example.cn/share/panorama/share_abc?image=https%3A%2F%2Fcdn.archai.cn%2Fusers%2Fu1%2Fimages%2Fpano-4096.jpg&createdAt=2026-08-01T00:00:00.000Z';
    const dataUrl = generateQrCodeSvgDataUrl(longUrl, 168);

    expect(dataUrl.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true);
    expect(dataUrl).not.toContain('qrserver.com');
    const decodedSvg = decodeURIComponent(dataUrl.replace('data:image/svg+xml;charset=utf-8,', ''));
    expect(decodedSvg).toContain('<svg');
    expect(decodedSvg).toContain('width="168"');
    expect(decodedSvg).toContain('<path fill="#0f172a"');
  });

  it('returns empty string for blank input', () => {
    expect(generateQrCodeSvgDataUrl('   ')).toBe('');
  });
});
