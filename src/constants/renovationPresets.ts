import type { RenovationSourceType, RenovationSpaceType } from '../types';

export interface RenovationSourceOption {
  value: RenovationSourceType;
  label: string;
  desc: string;
  promptRule: string;
}

export interface RenovationSpaceOption {
  value: RenovationSpaceType;
  label: string;
  promptHint: string;
}

export interface RenovationStylePreset {
  id: string;
  label: string;
  tag: string;
  desc: string;
  promptHint: string;
}

export const RENOVATION_SOURCE_OPTIONS: readonly RenovationSourceOption[] = [
  {
    value: 'rough-shell',
    label: '毛坯房实拍',
    desc: '锁死原始水泥墙、梁柱、门窗洞口与透视，自动补全成品硬软装与无主灯采光。',
    promptRule:
      'Input photo is an unfinished rough-shell concrete interior/building site. Strictly lock all structural walls, beams, columns, ceiling height, window and door openings, camera viewpoint, and perspective lines. Completely remove exposed concrete, raw masonry, exposed pipes, construction dust, and debris, and build realistic finished ceilings, flooring, wall finishes, custom cabinetry, lighting fixtures, and turnkey furniture.',
  },
  {
    value: 'old-renovation',
    label: '旧房 / 老空间翻新',
    desc: '保留主体承重结构、门窗位置与透视，彻底拆除老旧家具墙地，焕新成品精装。',
    promptRule:
      'Input photo is an outdated existing interior or aging building space. Strictly preserve load-bearing walls, structural columns, ceiling geometry, window/door positions, camera position, and exact perspective. Completely replace dated furniture, worn flooring, aging wall paint/tiles, messy cables, and obsolete fixtures with fresh, cohesive contemporary finishes and curated furnishings.',
  },
] as const;

export const RENOVATION_SPACE_OPTIONS: readonly RenovationSpaceOption[] = [
  { value: 'living-room', label: '客厅公区', promptHint: '住宅客厅与公共起居空间，注重动线通透、沙发围合、电视背景墙与自然采光。' },
  { value: 'dining-kitchen', label: '餐厨空间', promptHint: '开放或半开放餐厨一体化空间，含岛台/餐桌、定制橱柜与温润餐吊灯。' },
  { value: 'bedroom', label: '卧室套房', promptHint: '安静舒适的卧室空间，含床品软装、定制衣柜、柔和间接照明与遮光窗帘。' },
  { value: 'office', label: '办公工装', promptHint: '现代高效办公与接待工装空间，含整洁工位/洽谈区、声学吊顶与均匀线性照明。' },
  { value: 'retail', label: '商业门店', promptHint: '品牌展陈与商业零售空间，突出入口展示焦点、货架陈列与商业级重点射灯。' },
  { value: 'facade', label: '旧改外立面', promptHint: '建筑老旧外立面更新改造，保持原始开窗与体量，更新幕墙/饰面、店招与泛光照明。' },
] as const;

export const RENOVATION_STYLE_PRESETS: readonly RenovationStylePreset[] = [
  {
    id: 'modern-natural-wood',
    label: '现代原木精装',
    tag: '家装热门',
    desc: '浅橡木地板、温润白墙、隐藏灯槽与简洁定制柜，耐看通透。',
    promptHint: '现代原木精装风格，浅橡木人字拼或通铺木地板，哑光奶白艺术漆墙面，悬浮吊顶加隐藏暖白灯槽，简洁原木定制柜与浅灰布艺沙发，自然明亮的真实室内摄影质感。',
  },
  {
    id: 'french-cream',
    label: '法式奶油温润',
    tag: '柔和温馨',
    desc: '奶油微水泥/乳胶漆、克制法式线条、柔光窗纱与圆润家具。',
    promptHint: '法式奶油风格精装，暖米色哑光墙面配克制石膏线条，浅色木地板，柔光白纱窗帘与圆润米白布艺软装，黄铜细节点缀，温馨柔和的自然日光摄影效果。',
  },
  {
    id: 'wabi-vintage',
    label: '侘寂中古质感',
    tag: '设计感强',
    desc: '微水泥肌理、胡桃木中古家具、哑光石材与氛围壁灯。',
    promptHint: '侘寂中古混搭精装，温润微水泥与肌理艺术漆墙面，深胡桃木家具与实木柜体，低饱和陶土与亚麻织物，克制氛围壁灯与柔和侧逆光，高级杂志实拍质感。',
  },
  {
    id: 'minimal-luxury',
    label: '极简意式轻奢',
    tag: '高端改善',
    desc: '大板哑光岩板/石材、深木格栅、拉丝金属与无主灯层次光。',
    promptHint: '意式极简轻奢精装，浅灰哑光大板石材地面，深色木饰面配精致拉丝香槟金线条，极简皮质沙发与无主灯线性层次照明，建筑摄影级真实光影。',
  },
  {
    id: 'commercial-clean',
    label: '现代极简工装',
    tag: '办公商业',
    desc: '浅灰微水泥/水磨石、铝合金线性灯、克制品牌色与高效动线。',
    promptHint: '现代极简工装空间改造，浅灰微水泥或水磨石地面，白色洁净墙面与局部温润木饰面，线性防眩照明与通透玻璃隔断，专业整洁的商业建筑实景摄影。',
  },
  {
    id: 'exterior-renewal',
    label: '立面微更新',
    tag: '城市旧改',
    desc: '铝板/仿石漆焕新、超白低反玻璃、克制标识与夜景洗墙光。',
    promptHint: '城市既有建筑立面微更新改造，严格保留原有开窗比例和建筑体块，更新为浅灰铝板、哑光仿石质感饰面与超白低反射玻璃，统一规整沿街商业界面，干净真实的建筑实景摄影。',
  },
] as const;

export function buildRenovationPrompt({
  sourceType = 'rough-shell',
  spaceType = 'living-room',
  styleId = 'modern-natural-wood',
  userNote = '',
}: {
  sourceType?: RenovationSourceType;
  spaceType?: RenovationSpaceType;
  styleId?: string;
  userNote?: string;
}): string {
  const source = RENOVATION_SOURCE_OPTIONS.find(item => item.value === sourceType) || RENOVATION_SOURCE_OPTIONS[0];
  const space = RENOVATION_SPACE_OPTIONS.find(item => item.value === spaceType) || RENOVATION_SPACE_OPTIONS[0];
  const style = RENOVATION_STYLE_PRESETS.find(item => item.id === styleId) || RENOVATION_STYLE_PRESETS[0];

  return [
    source.promptRule,
    `目标空间类型：${space.label}（${space.promptHint}）`,
    `目标精装翻新风格：${style.label}（${style.promptHint}）`,
    '严格保持原图承重墙、梁柱、层高、门窗洞口位置、画面比例与真实拍摄透视不变，仅对硬装饰面、吊顶、地面、定制柜体、软装家具与照明进行完整翻新。',
    userNote.trim() ? `补充翻新需求：${userNote.trim()}` : '',
  ].filter(Boolean).join('\n');
}
