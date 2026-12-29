import { describe, expect, it } from 'vitest';
import {
  ARCHITECTURAL_MOOD_PRESETS,
  buildArchitecturalMoodPatch,
  getArchitecturalMoodPreset,
} from './architecturalMoodPresets';

describe('architecturalMoodPresets', () => {
  it('provides five architectural mood presets with complete lighting and prompt metadata', () => {
    expect(ARCHITECTURAL_MOOD_PRESETS).toHaveLength(5);
    for (const preset of ARCHITECTURAL_MOOD_PRESETS) {
      expect(preset.label).toBeTruthy();
      expect(preset.lighting).toBeTruthy();
      expect(preset.promptSnippet.length).toBeGreaterThan(20);
    }
  });

  it('replaces empty or previous preset prompts while preserving custom designer prompts', () => {
    const dusk = buildArchitecturalMoodPatch('blue-hour-dusk', {});
    expect(dusk.lighting).toContain('蓝调');
    expect(dusk.customPrompt).toBe(getArchitecturalMoodPreset('blue-hour-dusk')?.promptSnippet);

    const switched = buildArchitecturalMoodPatch('overcast-competition', { customPrompt: dusk.customPrompt });
    expect(switched.customPrompt).toBe(getArchitecturalMoodPreset('overcast-competition')?.promptSnippet);

    const preserved = buildArchitecturalMoodPatch('warm-interior-night', { customPrompt: '保留主背景墙胡桃木格栅与定制吊灯' });
    expect(preserved.customPrompt).toBe('保留主背景墙胡桃木格栅与定制吊灯');
    expect(preserved.lighting).toContain('2800K');
  });
});
