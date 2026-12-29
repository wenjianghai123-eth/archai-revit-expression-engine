import { describe, expect, it } from 'vitest';

import { createZipArchive } from './projectReportArchive';

describe('project report archive', () => {
  it('creates a standard UTF-8 ZIP package containing readme, JSON manifest, and image files', async () => {
    const readme = new TextEncoder().encode('烛照AI 项目汇报包');
    const manifest = new TextEncoder().encode('{"schemaVersion":"v1"}');
    const image = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

    const archive = createZipArchive([
      { name: '汇报说明.txt', data: readme },
      { name: 'project-report.json', data: manifest },
      { name: 'images/001-客厅主视角.png', data: image },
    ]);
    const bytes = new Uint8Array(await archive.arrayBuffer());
    const view = new DataView(bytes.buffer);
    const text = new TextDecoder().decode(bytes);

    expect(archive.type).toBe('application/zip');
    // Local file header signature: PK\x03\x04
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    // UTF-8 filename flag (bit 11 = 0x0800)
    expect(view.getUint16(6, true)).toBe(0x0800);
    // End of central directory signature: PK\x05\x06 at tail
    expect(view.getUint32(bytes.length - 22, true)).toBe(0x06054b50);
    // Total entries in EOCD = 3
    expect(view.getUint16(bytes.length - 12, true)).toBe(3);
    expect(text).toContain('汇报说明.txt');
    expect(text).toContain('project-report.json');
    expect(text).toContain('images/001-客厅主视角.png');
    expect(text).toContain('schemaVersion');
  });
});
