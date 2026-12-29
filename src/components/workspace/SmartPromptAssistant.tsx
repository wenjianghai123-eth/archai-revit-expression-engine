import { SlidersHorizontal, Sparkles } from 'lucide-react';
import { SMART_PROMPT_OPTIONS, readSmartPromptChangeStrength, type SmartPromptChangeStrength, type SmartPromptMode } from '../../promptTemplates/intelligentPromptTemplates';
import { GenerationConfig } from '../../types';

type SmartPromptField = 'buildingType' | 'spaceType' | 'renderStyle' | 'smartMaterial' | 'lighting' | 'changeStrength';

interface SmartPromptAssistantProps {
  mode: SmartPromptMode;
  config: GenerationConfig;
  fields?: SmartPromptField[];
  compact?: boolean;
  onUpdateConfig: (config: Partial<GenerationConfig>) => void;
}

export interface ArchPromptCapsule {
  id: string;
  label: string;
  phrase: string;
  group: '光影' | '材质' | '配景';
}

export const ARCH_PROMPT_CAPSULES: readonly ArchPromptCapsule[] = [
  { id: 'preserve-structure', label: '严保原建筑结构', phrase: '严格保留原图建筑墙体、门窗洞口与透视比例不变', group: '光影' },
  { id: 'sunlight-day', label: '晴天自然日光', phrase: '通透晴天自然日光，柔和窗影与真实漫反射', group: '光影' },
  { id: 'golden-sunset', label: '傍晚暖调落日', phrase: '温暖傍晚落日余晖，开启室内柔和隐形暖光带', group: '光影' },
  { id: 'rainy-reflection', label: '雨后湿润倒影', phrase: '雨后微湿地面轻微倒影，空气通透有层次感', group: '光影' },
  { id: 'microcement-oak', label: '微水泥+温润橡木', phrase: '哑光微水泥墙面搭配温润浅色橡木木饰面', group: '材质' },
  { id: 'wabi-texture', label: '侘寂自然肌理', phrase: '自然肌理艺术漆、亚麻布艺与低饱和原木质感', group: '材质' },
  { id: 'stone-curtainwall', label: '石材+通透幕墙', phrase: '细腻干挂浅灰石材搭配高透低反玻璃幕墙', group: '材质' },
  { id: 'greenery-people', label: '增加绿植配景', phrase: '自然点缀室内外绿植景观与克制建筑配景细节', group: '配景' },
  { id: 'tilt-shift-photo', label: '建筑移轴摄影', phrase: '专业建筑移轴摄影镜头，竖线笔直，细节锐利真实', group: '配景' },
];

const defaultFields: SmartPromptField[] = ['buildingType', 'spaceType', 'renderStyle', 'smartMaterial', 'lighting', 'changeStrength'];

export function togglePromptCapsuleText(currentText: string, phrase: string): string {
  const normalized = currentText.trim();
  if (!normalized) return phrase;
  if (normalized.includes(phrase)) {
    return normalized
      .replace(phrase, '')
      .replace(/[，,、；;\s]{2,}/gu, '，')
      .replace(/^[，,、；;\s]+|[，,、；;\s]+$/gu, '')
      .trim();
  }
  const separator = /[，,。；;！!？?]$/u.test(normalized) ? ' ' : '，';
  return `${normalized}${separator}${phrase}`;
}

export function SmartPromptAssistant({
  mode,
  config,
  fields = defaultFields,
  compact = false,
  onUpdateConfig,
}: SmartPromptAssistantProps) {
  const selectedStrength = readSmartPromptChangeStrength(config, mode);
  const visibleFields = fields.filter(field => field !== 'changeStrength');
  const currentSupplement = (config.customPrompt ?? config.prompt ?? '').trim();

  const handleToggleCapsule = (phrase: string) => {
    const nextPrompt = togglePromptCapsuleText(currentSupplement, phrase);
    onUpdateConfig({
      prompt: nextPrompt,
      customPrompt: nextPrompt,
    });
  };

  return (
    <section className="space-y-3 rounded-lg border border-slate-200 bg-white p-3">
      <div className="flex items-start gap-2">
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-slate-900 text-white">
          <SlidersHorizontal className="h-3.5 w-3.5" />
        </div>
        <div>
          <p className="text-sm font-bold text-slate-900">智能提示词助手</p>
          <p className="mt-0.5 text-[11px] leading-5 text-slate-500">选择参数或点选下方建筑意图胶囊，无需背提示词即可出专业效果图。</p>
        </div>
      </div>

      {/* 建筑专业快捷意图胶囊 */}
      <div className="space-y-1.5 rounded-lg border border-slate-100 bg-slate-50/80 p-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-widest text-slate-500">
            <Sparkles className="h-3 w-3 text-teal-600" />
            建筑快捷意图胶囊（点选追加）
          </span>
          {currentSupplement ? (
            <span className="text-[10px] font-semibold text-teal-700">
              已选 {ARCH_PROMPT_CAPSULES.filter(c => currentSupplement.includes(c.phrase)).length} 项
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {ARCH_PROMPT_CAPSULES.map(capsule => {
            const active = currentSupplement.includes(capsule.phrase);
            return (
              <button
                key={capsule.id}
                type="button"
                onClick={() => handleToggleCapsule(capsule.phrase)}
                title={capsule.phrase}
                className={`rounded-full border px-2.5 py-1 text-[11px] font-bold transition ${
                  active
                    ? 'border-teal-500 bg-teal-50 text-teal-800 shadow-xs'
                    : 'border-slate-200 bg-white text-slate-600 hover:border-teal-300 hover:text-slate-900'
                }`}
              >
                {active ? `✓ ${capsule.label}` : `+ ${capsule.label}`}
              </button>
            );
          })}
        </div>
      </div>

      {visibleFields.length > 0 ? (
        <div className={`grid gap-2 ${compact ? 'grid-cols-1' : 'sm:grid-cols-2'}`}>
          {fields.includes('buildingType') ? (
            <SelectField
              label="建筑类型"
              value={config.buildingType || '自动判断'}
              options={SMART_PROMPT_OPTIONS.buildingTypes}
              onChange={value => onUpdateConfig({ buildingType: value })}
            />
          ) : null}
          {fields.includes('spaceType') ? (
            <SelectField
              label="空间类型"
              value={config.spaceType || '自动判断'}
              options={SMART_PROMPT_OPTIONS.spaceTypes}
              onChange={value => onUpdateConfig({ spaceType: value })}
            />
          ) : null}
          {fields.includes('renderStyle') ? (
            <SelectField
              label="风格"
              value={config.renderStyle || config.style || '自动判断'}
              options={SMART_PROMPT_OPTIONS.styles}
              onChange={value => onUpdateConfig({ renderStyle: value, style: value })}
            />
          ) : null}
          {fields.includes('smartMaterial') ? (
            <SelectField
              label="材质"
              value={config.smartMaterial || '自动判断'}
              options={SMART_PROMPT_OPTIONS.materials}
              onChange={value => onUpdateConfig({ smartMaterial: value })}
            />
          ) : null}
          {fields.includes('lighting') ? (
            <SelectField
              label="灯光"
              value={config.atmosphere || config.lighting || '自动匹配'}
              options={SMART_PROMPT_OPTIONS.lighting}
              onChange={value => onUpdateConfig({ lighting: value, atmosphere: value })}
            />
          ) : null}
        </div>
      ) : null}

      {fields.includes('changeStrength') ? (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <p className="text-[10px] font-bold uppercase tracking-widest text-slate-400">结构保真度 / 改动强度</p>
            <span className="text-[10px] font-bold text-blue-600">
              {selectedStrength === 'weak' ? '严格保结构' : selectedStrength === 'strong' ? '创意重构' : '适度优软装'}
            </span>
          </div>
          <div className="grid grid-cols-3 gap-2">
            {SMART_PROMPT_OPTIONS.changeStrengths.map(option => {
              const archBadge = option.value === 'weak' ? '严格保结构' : option.value === 'strong' ? '创意重构' : '适度优软装';
              return (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => onUpdateConfig(buildStrengthPatch(mode, option.value))}
                  className={`rounded-lg border px-2 py-2 text-left transition-colors ${
                    selectedStrength === option.value
                      ? 'border-blue-500 bg-blue-50 text-blue-800'
                      : 'border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100'
                  }`}
                >
                  <span className="block text-xs font-bold">{option.label} · {archBadge}</span>
                  <span className="mt-1 block text-[10px] leading-4">{option.desc}</span>
                </button>
              );
            })}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function SelectField({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: readonly string[];
  onChange: (value: string) => void;
}) {
  return (
    <label className="block">
      <span className="text-[10px] font-bold uppercase tracking-widest text-slate-400">{label}</span>
      <select
        value={value}
        onChange={event => onChange(event.target.value)}
        className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs font-semibold text-slate-700 outline-none focus:border-blue-300"
      >
        {options.map(option => <option key={option} value={option}>{option}</option>)}
      </select>
    </label>
  );
}

function buildStrengthPatch(mode: SmartPromptMode, value: SmartPromptChangeStrength): Partial<GenerationConfig> {
  const base: Partial<GenerationConfig> = { changeStrength: value };
  if (mode === 'panorama-roam-render') return { ...base, panoramaChangeStrength: value };
  if (mode === 'inpaint') return { ...base, inpaintingStrength: value, strength: value };
  if (mode === 'material-replace') {
    return {
      ...base,
      strength: value === 'weak' ? 'subtle' : value === 'strong' ? 'strong' : 'balanced',
    };
  }
  return { ...base, strength: value === 'weak' ? 'subtle' : value === 'strong' ? 'strong' : 'balanced' };
}
