import { describe, expect, it } from 'vitest';
import {
  buildRenovationPrompt,
  RENOVATION_SOURCE_OPTIONS,
  RENOVATION_SPACE_OPTIONS,
  RENOVATION_STYLE_PRESETS,
} from './renovationPresets';

describe('renovationPresets', () => {
  it('provides rough-shell and old-renovation modes, 6 space types, and 6 turnkey renovation styles', () => {
    expect(RENOVATION_SOURCE_OPTIONS.map(item => item.value)).toEqual(['rough-shell', 'old-renovation']);
    expect(RENOVATION_SPACE_OPTIONS).toHaveLength(6);
    expect(RENOVATION_STYLE_PRESETS).toHaveLength(6);
  });

  it('builds a structure-locking prompt for rough-shell interiors with optional user supplement', () => {
    const prompt = buildRenovationPrompt({
      sourceType: 'rough-shell',
      spaceType: 'living-room',
      styleId: 'modern-natural-wood',
      userNote: '保留阳台落地窗，增加隐藏灯带',
    });

    expect(prompt).toContain('rough-shell');
    expect(prompt).toContain('客厅公区');
    expect(prompt).toContain('现代原木精装');
    expect(prompt).toContain('严格保持原图承重墙、梁柱、层高、门窗洞口位置');
    expect(prompt).toContain('保留阳台落地窗，增加隐藏灯带');
  });

  it('builds an old-renovation prompt tailored for facade renewal', () => {
    const prompt = buildRenovationPrompt({
      sourceType: 'old-renovation',
      spaceType: 'facade',
      styleId: 'exterior-renewal',
    });

    expect(prompt).toContain('outdated existing interior or aging building space');
    expect(prompt).toContain('旧改外立面');
    expect(prompt).toContain('立面微更新');
  });
});
