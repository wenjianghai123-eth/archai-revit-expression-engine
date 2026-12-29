import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpRight, CheckCircle2, Loader2, Sparkles, X, XCircle } from 'lucide-react';
import { GenerationStep, StepState } from '../../types';
import { resolveAssetUrl } from '../../utils/assetUrl';

interface BackgroundTaskDockProps {
  stepStates: Record<GenerationStep, StepState>;
  activeTab: string;
  currentStep: GenerationStep;
  onJumpToStep: (step: GenerationStep) => void;
}

interface DockTaskItem {
  step: GenerationStep;
  label: string;
  status: 'running' | 'completed' | 'failed';
  progress: number;
  progressText: string;
  thumbnailUrl?: string | null;
  errorMessage?: string | null;
  signature: string;
}

const STEP_LABELS: Record<GenerationStep, string> = {
  [GenerationStep.FloorplanTo3D]: '平面彩平',
  [GenerationStep.StyleRender]: '风格渲染',
  [GenerationStep.LocalInpainting]: '局部重绘',
  [GenerationStep.ModelSnapshotRender]: '白模快渲',
  [GenerationStep.DesignVariants]: '方案变体',
  [GenerationStep.MaterialReplace]: '材质软装替换',
  [GenerationStep.PlanColorize]: '快速彩平',
  [GenerationStep.PanoramaQuickRender]: '360° 全景快渲',
  [GenerationStep.ObjectInsert]: '元素植入',
  [GenerationStep.FreeReferenceImage]: '自由参考生图',
  [GenerationStep.ImagePolish]: '质感提升',
};

export function collectBackgroundDockTasks(
  stepStates: Record<GenerationStep, StepState>,
  activeTab: string,
  currentStep: GenerationStep,
  completedSinceMount: Set<string>,
  dismissedSignatures: Set<string>,
): DockTaskItem[] {
  const items: DockTaskItem[] = [];

  for (const [rawStep, state] of Object.entries(stepStates)) {
    const step = Number(rawStep) as GenerationStep;
    const isCurrentVisible = activeTab === 'generate' && currentStep === step;
    const label = STEP_LABELS[step] || 'AI 生成';

    if (state.isGenerating) {
      const signature = `running:${step}:${state.generationJobId || 'active'}`;
      if (dismissedSignatures.has(signature)) continue;
      const progress = Math.max(0, Math.min(99, Math.round(state.generationProgress || 0)));
      const phase = state.generationJobDiagnostics?.phase;
      const progressText = phase === 'prepare-input'
        ? '正在预处理输入图片...'
        : phase === 'provider-request'
          ? '正在调用 AI 渲染光影与材质...'
          : phase === 'postprocess' || phase === 'save-result'
            ? '正在进行画质后处理与保存...'
            : progress > 15
              ? '正在渲染光影与材质...'
              : '任务已提交，正在排队...';
      items.push({
        step,
        label,
        status: 'running',
        progress,
        progressText,
        signature,
      });
      continue;
    }

    if (state.generationStatus === 'success' && state.outputImage) {
      const signature = `done:${step}:${state.generationResultId || state.generationCreatedAt || state.outputImage.slice(0, 48)}`;
      if (!completedSinceMount.has(signature) || dismissedSignatures.has(signature) || isCurrentVisible) {
        continue;
      }
      const firstResult = state.generationResults?.[0];
      const thumbRaw = (typeof firstResult?.metadata?.thumbnailUrl === 'string' && firstResult.metadata.thumbnailUrl)
        || state.outputImage;
      items.push({
        step,
        label,
        status: 'completed',
        progress: 100,
        progressText: '出图已完成，点击立即查看',
        thumbnailUrl: resolveAssetUrl(thumbRaw),
        signature,
      });
      continue;
    }

    if (state.generationStatus === 'error' && state.generationError) {
      const signature = `err:${step}:${state.generationJobId || state.generationError.slice(0, 32)}`;
      if (!completedSinceMount.has(signature) || dismissedSignatures.has(signature) || isCurrentVisible) {
        continue;
      }
      items.push({
        step,
        label,
        status: 'failed',
        progress: 0,
        progressText: '生成失败 · 算力点已自动退还',
        errorMessage: state.generationError,
        signature,
      });
    }
  }

  return items;
}

/**
 * 全局右上角后台悬浮出图胶囊：
 * - 允许设计师发起 AI 出图后直接切到其他功能/3D 视角/项目画廊，无需死等进度条；
 * - 实时显示后台出图进度，完成后弹出带微缩预览图的直达卡片，一键切回查看。
 */
export function BackgroundTaskDock({
  stepStates,
  activeTab,
  currentStep,
  onJumpToStep,
}: BackgroundTaskDockProps) {
  const runningStepsRef = useRef<Set<GenerationStep>>(new Set());
  const [recentFinished, setRecentFinished] = useState<Set<string>>(() => new Set());
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    const nextFinished = new Set(recentFinished);
    let changed = false;

    for (const [rawStep, state] of Object.entries(stepStates)) {
      const step = Number(rawStep) as GenerationStep;
      if (state.isGenerating) {
        runningStepsRef.current.add(step);
      } else if (runningStepsRef.current.has(step)) {
        runningStepsRef.current.delete(step);
        if (state.generationStatus === 'success' && state.outputImage) {
          const sig = `done:${step}:${state.generationResultId || state.generationCreatedAt || state.outputImage.slice(0, 48)}`;
          if (!nextFinished.has(sig)) {
            nextFinished.add(sig);
            changed = true;
          }
        } else if (state.generationStatus === 'error' && state.generationError) {
          const sig = `err:${step}:${state.generationJobId || state.generationError.slice(0, 32)}`;
          if (!nextFinished.has(sig)) {
            nextFinished.add(sig);
            changed = true;
          }
        }
      }
    }

    if (changed) {
      setRecentFinished(nextFinished);
    }
  }, [recentFinished, stepStates]);

  const tasks = useMemo(
    () => collectBackgroundDockTasks(stepStates, activeTab, currentStep, recentFinished, dismissed),
    [activeTab, currentStep, dismissed, recentFinished, stepStates],
  );

  if (tasks.length === 0) return null;

  const dismiss = (signature: string) => {
    setDismissed(prev => {
      const next = new Set(prev);
      next.add(signature);
      return next;
    });
  };

  return (
    <aside
      aria-label="后台出图任务悬浮胶囊"
      className="pointer-events-none fixed right-4 top-16 z-40 flex w-80 max-w-[calc(100vw-2rem)] flex-col gap-2"
    >
      {tasks.map(task => {
        const isCurrent = activeTab === 'generate' && currentStep === task.step;
        return (
          <div
            key={task.signature}
            className={`pointer-events-auto overflow-hidden rounded-2xl border bg-white/95 p-3 shadow-xl backdrop-blur-md transition ${
              task.status === 'completed'
                ? 'border-emerald-200 ring-1 ring-emerald-500/20'
                : task.status === 'failed'
                  ? 'border-rose-200 ring-1 ring-rose-500/20'
                  : 'border-teal-200/80 ring-1 ring-teal-500/15'
            }`}
          >
            <div className="flex items-start gap-2.5">
              {task.status === 'completed' && task.thumbnailUrl ? (
                <img
                  src={task.thumbnailUrl}
                  alt={task.label}
                  className="h-11 w-14 shrink-0 rounded-lg border border-slate-200 object-cover"
                />
              ) : (
                <div
                  className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                    task.status === 'completed'
                      ? 'bg-emerald-50 text-emerald-600'
                      : task.status === 'failed'
                        ? 'bg-rose-50 text-rose-600'
                        : 'bg-teal-50 text-teal-600'
                  }`}
                >
                  {task.status === 'running' ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : task.status === 'completed' ? (
                    <CheckCircle2 className="h-4 w-4" />
                  ) : (
                    <XCircle className="h-4 w-4" />
                  )}
                </div>
              )}

              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between gap-2">
                  <p className="flex items-center gap-1.5 truncate text-xs font-black text-slate-900">
                    <Sparkles className="h-3 w-3 shrink-0 text-teal-600" />
                    <span>{task.label}</span>
                  </p>
                  <button
                    type="button"
                    onClick={() => dismiss(task.signature)}
                    className="rounded-md p-0.5 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
                    aria-label="关闭任务提示"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>

                <p className="mt-0.5 line-clamp-1 text-[11px] font-medium text-slate-500">
                  {task.progressText}
                </p>

                {task.status === 'running' ? (
                  <div className="mt-2 flex items-center gap-2">
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-100">
                      <div
                        className="h-full rounded-full bg-gradient-to-r from-teal-500 to-cyan-500 transition-all duration-300"
                        style={{ width: `${Math.max(8, task.progress)}%` }}
                      />
                    </div>
                    <span className="text-[10px] font-bold text-teal-700">{task.progress}%</span>
                  </div>
                ) : null}

                {!isCurrent ? (
                  <button
                    type="button"
                    onClick={() => {
                      if (task.status !== 'running') dismiss(task.signature);
                      onJumpToStep(task.step);
                    }}
                    className={`mt-2 inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-bold transition ${
                      task.status === 'completed'
                        ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                        : task.status === 'failed'
                          ? 'bg-rose-600 text-white hover:bg-rose-700'
                          : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                    }`}
                  >
                    <span>{task.status === 'completed' ? '立即查看结果' : task.status === 'failed' ? '前往重试' : '切换查看进度'}</span>
                    <ArrowUpRight className="h-3 w-3" />
                  </button>
                ) : (
                  <p className="mt-1.5 text-[10px] font-medium text-slate-400">
                    后台自动生成中，可自由切换其他页面继续工作
                  </p>
                )}
              </div>
            </div>
          </div>
        );
      })}
    </aside>
  );
}
