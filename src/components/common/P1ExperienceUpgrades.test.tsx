import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GenerationStep, type StepState } from '../../types';
import { BackgroundTaskDock, collectBackgroundDockTasks } from './BackgroundTaskDock';
import { CanvasQuickRefineDock } from './CanvasQuickRefineDock';
import { GenerationImageViewer, isEditableKeyboardTarget } from './GenerationImageViewer';
import { ARCH_PROMPT_CAPSULES, SmartPromptAssistant, togglePromptCapsuleText } from '../workspace/SmartPromptAssistant';

function createEmptyStepState(overrides: Partial<StepState> = {}): StepState {
  return {
    config: { prompt: '', style: '', aspectRatio: '16:9', lighting: '自动匹配', materialStrength: 50 },
    inputImage: null,
    materialImage: null,
    materialTextures: [],
    furnitureReferences: [],
    maskImage: null,
    protectionMaskImage: null,
    useFullImageMask: false,
    outputImage: null,
    isGenerating: false,
    generationStatus: 'ready',
    generationProgress: 0,
    generationError: null,
    generationWarnings: [],
    generationLogs: [],
    generationJobId: null,
    generationJobStatus: null,
    generationJobDiagnostics: null,
    generationResults: [],
    selectedGenerationResultId: null,
    generationProvider: null,
    generationResultId: null,
    generationCreatedAt: null,
    viewMode: 'after',
    ...overrides,
  };
}

function createStepStates(patch: Partial<Record<GenerationStep, Partial<StepState>>> = {}): Record<GenerationStep, StepState> {
  const steps = Object.values(GenerationStep).filter((v): v is GenerationStep => typeof v === 'number');
  const map = {} as Record<GenerationStep, StepState>;
  for (const step of steps) {
    map[step] = createEmptyStepState(patch[step]);
  }
  return map;
}

describe('P1 UX upgrades: BackgroundTaskDock, Space compare, QuickRefineDock, ArchPromptCapsules', () => {
  it('collects running and recently completed background tasks and renders floating dock', () => {
    const completedSig = 'done:1:res_1';
    const stepStates = createStepStates({
      [GenerationStep.StyleRender]: {
        isGenerating: true,
        generationProgress: 62,
        generationJobId: 'job_style_1',
        generationJobDiagnostics: { phase: 'provider-request' },
      },
      [GenerationStep.FloorplanTo3D]: {
        isGenerating: false,
        generationStatus: 'success',
        generationResultId: 'res_1',
        outputImage: '/uploads/result-1.jpg',
        generationResults: [
          {
            id: 'res_1',
            imageUrl: '/uploads/result-1.jpg',
            isSelected: true,
            isFavorite: false,
            createdAt: '2026-08-01T00:00:00.000Z',
            metadata: { thumbnailUrl: '/uploads/thumbnails/result-1-thumb.webp' },
          },
        ],
      },
    });

    const tasks = collectBackgroundDockTasks(
      stepStates,
      'projects',
      GenerationStep.ModelSnapshotRender,
      new Set([completedSig]),
      new Set(),
    );
    expect(tasks).toHaveLength(2);
    expect(tasks.find(t => t.step === GenerationStep.StyleRender)?.progress).toBe(62);
    expect(tasks.find(t => t.step === GenerationStep.FloorplanTo3D)?.thumbnailUrl).toContain('result-1-thumb.webp');

    const html = renderToStaticMarkup(
      React.createElement(BackgroundTaskDock, {
        stepStates,
        activeTab: 'projects',
        currentStep: GenerationStep.ModelSnapshotRender,
        onJumpToStep: () => undefined,
      }),
    );
    expect(html).toContain('风格渲染');
    expect(html).toContain('62%');
    expect(html).toContain('切换查看进度');
  });

  it('shows Space hold-to-compare affordance in GenerationImageViewer and ignores editable inputs', () => {
    const html = renderToStaticMarkup(
      React.createElement(GenerationImageViewer, {
        sourceImageUrl: '/uploads/source.jpg',
        resultImageUrl: '/uploads/result.jpg',
        viewMode: 'result',
      }),
    );
    expect(html).toContain('按住 Space 对比原图');

    expect(isEditableKeyboardTarget({ tagName: 'INPUT' } as unknown as EventTarget)).toBe(true);
    expect(isEditableKeyboardTarget({ tagName: 'TEXTAREA' } as unknown as EventTarget)).toBe(true);
    expect(isEditableKeyboardTarget({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget)).toBe(true);
    expect(isEditableKeyboardTarget({ tagName: 'DIV', isContentEditable: false } as unknown as EventTarget)).toBe(false);
  });

  it('renders CanvasQuickRefineDock actions and omits the active step to prevent self-routing', () => {
    const html = renderToStaticMarkup(
      React.createElement(CanvasQuickRefineDock, {
        currentStep: GenerationStep.StyleRender,
        resultId: 'result_abc',
        onStartContinuousEdit: () => undefined,
        onSendResultToStep: () => undefined,
      }),
    );
    expect(html).toContain('基于当前图继续精修');
    expect(html).toContain('一句话连续改稿');
    expect(html).toContain('替换材质');
    expect(html).toContain('植入家具');
    expect(html).toContain('质感升4K');
    expect(html).toContain('方案变体');
    expect(html).toContain('参考再创作');

    const polishHtml = renderToStaticMarkup(
      React.createElement(CanvasQuickRefineDock, {
        currentStep: GenerationStep.ImagePolish,
        resultId: 'result_abc',
        onSendResultToStep: () => undefined,
      }),
    );
    expect(polishHtml).not.toContain('质感升4K');
  });

  it('toggles architectural prompt capsules cleanly and renders 3-tier structure fidelity labels', () => {
    const p1 = ARCH_PROMPT_CAPSULES[0].phrase;
    const p2 = ARCH_PROMPT_CAPSULES[2].phrase;

    const added1 = togglePromptCapsuleText('', p1);
    expect(added1).toBe(p1);
    const added2 = togglePromptCapsuleText(added1, p2);
    expect(added2).toContain(p1);
    expect(added2).toContain(p2);
    const removed1 = togglePromptCapsuleText(added2, p1);
    expect(removed1).not.toContain(p1);
    expect(removed1).toBe(p2);

    const html = renderToStaticMarkup(
      React.createElement(SmartPromptAssistant, {
        mode: 'style-render',
        config: { prompt: p1, style: '自动判断', aspectRatio: '16:9', lighting: '自动匹配', materialStrength: 50 },
        onUpdateConfig: () => undefined,
      }),
    );
    expect(html).toContain('建筑快捷意图胶囊');
    expect(html).toContain('✓ 严保原建筑结构');
    expect(html).toContain('严格保结构');
    expect(html).toContain('适度优软装');
    expect(html).toContain('创意重构');
  });
});
