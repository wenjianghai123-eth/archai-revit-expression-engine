import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIGS } from '../constants';
import { GenerationStep, type StepState } from '../types';
import { FreeReferenceImagePanel } from './FreeReferenceImagePanel';

function createState(overrides: Partial<StepState> = {}): StepState {
  return {
    config: { ...DEFAULT_CONFIGS[GenerationStep.FreeReferenceImage] },
    inputImage: null,
    materialImage: null,
    materialTextures: [],
    furnitureReferences: [],
    maskImage: null,
    useFullImageMask: false,
    outputImage: null,
    generationResults: [],
    selectedGenerationResultId: null,
    isGenerating: false,
    generationStatus: 'ready',
    generationError: null,
    generationWarnings: [],
    generationProvider: null,
    generationResultId: null,
    generationCreatedAt: null,
    generationJobId: null,
    generationJobStatus: null,
    generationJobDiagnostics: null,
    generationProgress: 0,
    generationLogs: [],
    viewMode: 'after',
    ...overrides,
  };
}

describe('FreeReferenceImagePanel', () => {
  it('renders clear 1K/2K/4K tiers, clipboard paste hint, and collapsed reference advanced settings', () => {
    const html = renderToStaticMarkup(
      <FreeReferenceImagePanel
        state={createState({
          materialImage: {
            id: 'ref-1',
            name: 'wood-ref.png',
            type: 'image/png',
            size: 120,
            dataUrl: '/uploads/ref.png',
            assetId: 'asset-ref-1',
            uploadStatus: 'uploaded',
          },
        })}
        onUpdateInputImage={() => undefined}
        onUpdateMaterialImage={() => undefined}
        onUpdateConfig={() => undefined}
        onGenerate={() => undefined}
      />,
    );

    expect(html).toContain('data-testid="free-reference-quality-tier"');
    expect(html).toContain('1K 快试');
    expect(html).toContain('2K 汇报');
    expect(html).toContain('4K 定稿');
    expect(html).toContain('Ctrl+V');
    expect(html).toContain('data-testid="free-reference-item-advanced"');
    expect(html).toContain('高级权重、关注区与裁切');
  });

  it('offers one-click 4K polish finalization on generated results', () => {
    const html = renderToStaticMarkup(
      <FreeReferenceImagePanel
        state={createState({
          outputImage: '/uploads/out.png',
          generationStatus: 'success',
          generationResults: [
            { id: 'res-1', imageUrl: '/uploads/out.png', isSelected: true, isFavorite: false },
          ],
          selectedGenerationResultId: 'res-1',
        })}
        onUpdateInputImage={() => undefined}
        onUpdateMaterialImage={() => undefined}
        onUpdateConfig={() => undefined}
        onGenerate={() => undefined}
        onSendResultToStep={() => undefined}
      />,
    );

    expect(html).toContain('一键升 4K 定稿');
  });

  it('renders rough-shell / old-space turnkey renovation workflow controls', () => {
    const html = renderToStaticMarkup(
      <FreeReferenceImagePanel
        state={createState({
          config: {
            ...DEFAULT_CONFIGS[GenerationStep.FreeReferenceImage],
            freeReferenceWorkflowMode: 'renovation',
            renovationSourceType: 'rough-shell',
            renovationSpaceType: 'living-room',
            renovationStyleId: 'modern-natural-wood',
          },
        })}
        onUpdateInputImage={() => undefined}
        onUpdateMaterialImage={() => undefined}
        onUpdateConfig={() => undefined}
        onGenerate={() => undefined}
      />,
    );

    expect(html).toContain('毛坯/旧房翻新');
    expect(html).toContain('data-testid="renovation-workflow-panel"');
    expect(html).toContain('毛坯房实拍');
    expect(html).toContain('旧房 / 老空间翻新');
    expect(html).toContain('现代原木精装');
    expect(html).toContain('一键设 1K 出 4 套方案');
  });
});
