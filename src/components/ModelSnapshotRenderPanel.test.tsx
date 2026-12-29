import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIGS } from '../constants';
import { GenerationStep, type StepState } from '../types';
import { ModelSnapshotRenderPanel } from './ModelSnapshotRenderPanel';

vi.mock('../lib/api', () => ({
  getModelAsset: vi.fn(),
  listModelAssets: vi.fn().mockResolvedValue([]),
  optimizeModelAsset: vi.fn(),
  uploadImageAsset: vi.fn(),
  uploadModelAsset: vi.fn(),
}));

function createState(): StepState {
  return {
    config: { ...DEFAULT_CONFIGS[GenerationStep.ModelSnapshotRender] },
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
  };
}

describe('ModelSnapshotRenderPanel', () => {
  it('renders clear model/screenshot modes, camera presets, bookmarks, and batch actions', () => {
    const html = renderToStaticMarkup(
      <ModelSnapshotRenderPanel
        state={createState()}
        onUpdateConfig={() => undefined}
        onUpdateInputImage={() => undefined}
        onGenerate={() => undefined}
      />,
    );

    expect(html).toContain('真实模型取景');
    expect(html).toContain('模型截图输入');
    expect(html).toContain('相机预设');
    expect(html).toContain('室内');
    expect(html).toContain('外立面');
    expect(html).toContain('鸟瞰');
    expect(html).toContain('多视角列表');
    expect(html).toContain('保存当前视角');
    expect(html).toContain('一键采集汇报四视角');
    expect(html).toContain('建筑渲染氛围一键预设');
    expect(html).toContain('批量快渲 0 个视角');
    expect(html).toContain('暂不支持 FBX 和 SKP 原生文件');
  });

  it('integrates result comparison and handoff controls inside the unified workspace without a second status sidebar', () => {
    const renderedState: StepState = {
      ...createState(),
      outputImage: '/uploads/render.png',
      generationStatus: 'success',
      generationProgress: 100,
      generationResults: [
        {
          id: 'res-1',
          imageUrl: '/uploads/render.png',
          isSelected: true,
          isFavorite: false,
        },
      ],
      selectedGenerationResultId: 'res-1',
    };

    const html = renderToStaticMarkup(
      <ModelSnapshotRenderPanel
        state={renderedState}
        previewImage="/uploads/render.png"
        originalImageUrl="/uploads/source.png"
        resultOptions={renderedState.generationResults}
        selectedResultId="res-1"
        onUpdateConfig={() => undefined}
        onUpdateInputImage={() => undefined}
        onGenerate={() => undefined}
        onSecondaryEditResult={() => undefined}
        onSendResultToStep={() => undefined}
        onReset={() => undefined}
      />,
    );

    expect(html).toContain('渲染结果对比');
    expect(html).toContain('保存文件');
    expect(html).toContain('重置');
    expect(html).toContain('设为套图主视觉锚点');
    expect(html).toContain('首视角主视觉锚点一致性');
  });

  it('displays the locked master visual anchor banner when consistency lock is configured', () => {
    const anchoredState: StepState = {
      ...createState(),
      config: {
        ...createState().config,
        modelStyleAnchorAssetId: 'asset-anchor-1',
        modelStyleAnchorUrl: '/uploads/anchor-1.png',
        modelStyleAnchorLabel: '外立面 1（自动主锚点）',
        modelConsistencyLock: true,
      },
    };

    const html = renderToStaticMarkup(
      <ModelSnapshotRenderPanel
        state={anchoredState}
        onUpdateConfig={() => undefined}
        onUpdateInputImage={() => undefined}
        onGenerate={() => undefined}
        onSwitchToPanorama={() => undefined}
      />,
    );

    expect(html).toContain('data-testid="model-style-anchor-card"');
    expect(html).toContain('套图视觉锚点已锁定');
    expect(html).toContain('外立面 1（自动主锚点）');
    expect(html).toContain('data-testid="studio-3d-mode-switcher"');
    expect(html).toContain('360° 漫游全景');
    expect(html).toContain('带锚点切换');
  });
});
