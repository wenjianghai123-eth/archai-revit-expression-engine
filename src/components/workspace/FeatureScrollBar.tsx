import React, { useEffect, useRef } from 'react';
import { Plus } from 'lucide-react';
import { FeatureDefinition } from '../../featureRegistry';

interface FeatureScrollBarProps {
  features: FeatureDefinition[];
  activeFeatureId?: string | null;
  onSelectFeature: (feature: FeatureDefinition) => void;
  onAddFeature: () => void;
  compact?: boolean;
}

export function FeatureScrollBar({
  features,
  activeFeatureId = null,
  onSelectFeature,
  onAddFeature,
  compact = false,
}: FeatureScrollBarProps) {
  const activeButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    activeButtonRef.current?.scrollIntoView({
      behavior: 'smooth',
      inline: 'center',
      block: 'nearest',
    });
  }, [activeFeatureId]);

  return (
    <div className={compact ? 'relative min-w-0 flex-1' : 'relative min-w-0 px-4 pb-3 md:px-5'}>
      <div className={`pointer-events-none absolute top-0 z-10 w-4 bg-gradient-to-r from-white/75 to-transparent ${compact ? 'bottom-0 left-0' : 'bottom-3 left-4 md:left-5'}`} />
      <div className={`pointer-events-none absolute top-0 z-10 w-4 bg-gradient-to-l from-white/75 to-transparent ${compact ? 'bottom-0 right-0' : 'bottom-3 right-4 md:right-5'}`} />
      <div className={`w-full overflow-x-auto whitespace-nowrap custom-scrollbar ${compact ? 'py-0.5' : 'pb-1'}`}>
        <div className="flex w-max flex-nowrap items-center gap-1.5">
          {features.map(feature => {
            const isActive = feature.id === activeFeatureId;
            const Icon = feature.icon;

            return (
              <button
                key={feature.id}
                ref={isActive ? activeButtonRef : undefined}
                type="button"
                onClick={() => onSelectFeature(feature)}
                className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border text-xs font-medium transition ${
                  compact ? 'h-8 px-3' : 'h-9 px-3'
                } ${
                  isActive
                    ? 'border-teal-300 bg-teal-50 text-teal-800 shadow-sm shadow-teal-100'
                    : 'border-white/70 bg-white/60 text-slate-600 shadow-sm hover:border-teal-200 hover:bg-white/90 hover:text-slate-900'
                }`}
              >
                <Icon className="h-3.5 w-3.5 shrink-0" />
                <span>{feature.title}</span>
              </button>
            );
          })}
          <button
            type="button"
            onClick={onAddFeature}
            className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-dashed border-teal-300/70 bg-white/50 text-xs font-medium text-teal-700 shadow-sm transition hover:bg-teal-50 hover:text-teal-900 ${
              compact ? 'h-8 px-2.5' : 'h-9 px-3'
            }`}
          >
            <Plus className="h-3.5 w-3.5 shrink-0" />
            <span>更多工具</span>
          </button>
        </div>
      </div>
    </div>
  );
}
