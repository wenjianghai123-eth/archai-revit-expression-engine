import React from 'react';
import { ImagePlus, Layers, MessageSquarePlus, Paintbrush2, Sofa, Sparkles, Wand2 } from 'lucide-react';
import { GenerationStep, ResultSendTargetStep } from '../../types';

interface CanvasQuickRefineDockProps {
  currentStep?: GenerationStep;
  resultId: string | null;
  disabled?: boolean;
  isStartingContinuousEdit?: boolean;
  onStartContinuousEdit?: () => void;
  onSendResultToStep?: (resultId: string, targetStep: ResultSendTargetStep) => void;
}

interface QuickRefineAction {
  targetStep: ResultSendTargetStep;
  label: string;
  hint: string;
  icon: React.ComponentType<{ className?: string }>;
}

const QUICK_REFINE_ACTIONS: readonly QuickRefineAction[] = [
  { targetStep: GenerationStep.MaterialReplace, label: '替换材质', hint: '更换地面/墙面/软装材质', icon: Paintbrush2 },
  { targetStep: GenerationStep.ObjectInsert, label: '植入家具', hint: '摆入单品家具或配景', icon: Sofa },
  { targetStep: GenerationStep.ImagePolish, label: '质感升4K', hint: '增强写实光影与清晰度', icon: Sparkles },
  { targetStep: GenerationStep.DesignVariants, label: '方案变体', hint: '延展多风格备选方案', icon: Layers },
  { targetStep: GenerationStep.FreeReferenceImage, label: '参考再创作', hint: '叠加风格/材质参考图二次生成', icon: ImagePlus },
];

/**
 * 画布原地「快捷改稿 Dock 条」：
 * 紧贴结果画布下方，无需离开工作区即可把当前结果图一键送入下一轮精修。
 */
export function CanvasQuickRefineDock({
  currentStep,
  resultId,
  disabled = false,
  isStartingContinuousEdit = false,
  onStartContinuousEdit,
  onSendResultToStep,
}: CanvasQuickRefineDockProps) {
  const stepActions = resultId && onSendResultToStep
    ? QUICK_REFINE_ACTIONS.filter(action => action.targetStep !== currentStep)
    : [];

  if (!onStartContinuousEdit && stepActions.length === 0) return null;

  return (
    <div
      aria-label="画布原地快捷改稿工具条"
      className="mx-auto mt-3 flex w-full max-w-[1200px] flex-wrap items-center justify-between gap-2 rounded-2xl border border-slate-200/90 bg-white/95 px-3.5 py-2.5 shadow-lg shadow-slate-900/5 backdrop-blur"
    >
      <div className="flex items-center gap-1.5 text-xs font-black text-slate-700">
        <Wand2 className="h-3.5 w-3.5 text-teal-600" />
        <span>基于当前图继续精修</span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {onStartContinuousEdit ? (
          <button
            type="button"
            onClick={onStartContinuousEdit}
            disabled={disabled || isStartingContinuousEdit}
            title="用自然语言连续多轮改稿并保留版本树"
            className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3 py-1.5 text-xs font-bold text-white shadow-sm transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <MessageSquarePlus className="h-3.5 w-3.5 text-teal-300" />
            <span>{isStartingContinuousEdit ? '正在打开...' : '一句话连续改稿'}</span>
          </button>
        ) : null}

        {stepActions.map(action => {
          const Icon = action.icon;
          return (
            <button
              key={action.targetStep}
              type="button"
              onClick={() => resultId && onSendResultToStep?.(resultId, action.targetStep)}
              disabled={disabled}
              title={action.hint}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-bold text-slate-700 transition hover:border-teal-300 hover:bg-teal-50/70 hover:text-teal-800 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Icon className="h-3.5 w-3.5 text-teal-600" />
              <span>{action.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
