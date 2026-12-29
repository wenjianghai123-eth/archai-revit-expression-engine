import type { GenerationConfig } from '../types';

export type ArchitecturalMoodPresetId =
  | 'daylight-clarity'
  | 'blue-hour-dusk'
  | 'overcast-competition'
  | 'warm-interior-night'
  | 'minimal-clay-concept';

export interface ArchitecturalMoodPreset {
  id: ArchitecturalMoodPresetId;
  label: string;
  tag: string;
  desc: string;
  lighting: string;
  atmosphere: string;
  renderStyle: string;
  materialStrength: number;
  promptSnippet: string;
}

export const ARCHITECTURAL_MOOD_PRESETS: readonly ArchitecturalMoodPreset[] = [
  {
    id: 'daylight-clarity',
    label: '晴日清透摄影',
    tag: '通用汇报',
    desc: '通透自然日光与干净明暗对比，适合外立面与日景空间汇报',
    lighting: '晴朗自然日光，柔和天光补光',
    atmosphere: '晴朗自然日光',
    renderStyle: '现代简约',
    materialStrength: 75,
    promptSnippet: '专业建筑摄影写实表现，晴朗自然日光斜射形成清晰体块阴影，真实玻璃环境反射，材质纹理细腻克制，严格保持原白模体量与透视关系。',
  },
  {
    id: 'blue-hour-dusk',
    label: '蓝调黄昏时刻',
    tag: '提案吸睛',
    desc: '冷色暮光天空与温暖室内透光对比，商业/公建提案高溢价镜头',
    lighting: '黄昏蓝调时刻，室内暖光透出',
    atmosphere: '黄昏蓝调时刻',
    renderStyle: '现代轻奢',
    materialStrength: 82,
    promptSnippet: '建筑蓝调黄昏摄影大片，深蓝紫暮色天空与室内 3000K 暖色灯光形成高级冷暖对比，立面泛光照明层次克制，地面微湿倒影，保持原始建筑几何与构图。',
  },
  {
    id: 'overcast-competition',
    label: '柔和阴天竞赛',
    tag: '建筑竞赛',
    desc: '均匀漫反射柔光，无生硬死黑投影，突出材料质感与体量比例',
    lighting: '柔和阴天漫反射自然光',
    atmosphere: '柔和阴天',
    renderStyle: '极简自然',
    materialStrength: 70,
    promptSnippet: '国际建筑竞赛级效果图表达，柔和阴天漫反射光线，低饱和高级灰调，细腻清水混凝土/木饰面/阳极氧化铝材质过渡，纯净克制的配景人与植物，严格遵循原模型结构。',
  },
  {
    id: 'warm-interior-night',
    label: '室内暖光夜景',
    tag: '室内空间',
    desc: '隐藏灯带、重点洗墙与局部吊灯氛围，适合住宅/酒店/展厅室内',
    lighting: '室内 2800K 暖色层次照明，窗外柔和夜色',
    atmosphere: '室内暖光夜景',
    renderStyle: '现代侘寂',
    materialStrength: 80,
    promptSnippet: '高端室内空间摄影，2800K-3000K 隐藏灯带与重点筒灯营造丰富明暗层次，织物、木纹与石材微光泽真实自然，窗外柔和都市夜色，严格保持室内空间格局与机位。',
  },
  {
    id: 'minimal-clay-concept',
    label: '极简概念推敲',
    tag: '早期方案',
    desc: '克制材质与高阶光影体块表达，适合前期概念沟通与体量比选',
    lighting: '干净柔和棚拍定向光',
    atmosphere: '纯净概念光影',
    renderStyle: '极简概念',
    materialStrength: 55,
    promptSnippet: '高端建筑概念表达图，素雅浅暖灰白与原木哑光材质体系，强化空间体块、进深层次与光影切割感，极简低干扰软装配景，忠实还原原始白模形体。',
  },
] as const;

export function getArchitecturalMoodPreset(id: ArchitecturalMoodPresetId): ArchitecturalMoodPreset | null {
  return ARCHITECTURAL_MOOD_PRESETS.find(preset => preset.id === id) || null;
}

export function buildArchitecturalMoodPatch(
  presetId: ArchitecturalMoodPresetId,
  currentConfig?: Partial<GenerationConfig>,
): Partial<GenerationConfig> {
  const preset = getArchitecturalMoodPreset(presetId);
  if (!preset) return {};

  const existingPrompt = (currentConfig?.customPrompt || currentConfig?.prompt || '').trim();
  const isPreviousPresetPrompt = ARCHITECTURAL_MOOD_PRESETS.some(item => item.promptSnippet === existingPrompt);
  const nextPrompt = !existingPrompt || isPreviousPresetPrompt
    ? preset.promptSnippet
    : existingPrompt;

  return {
    lighting: preset.lighting,
    atmosphere: preset.atmosphere,
    renderStyle: preset.renderStyle,
    style: preset.renderStyle,
    materialStrength: preset.materialStrength,
    customPrompt: nextPrompt,
  };
}
