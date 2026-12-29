import React, { useState } from 'react';
import { motion } from 'motion/react';
import {
  AlertCircle,
  Database,
  FolderKanban,
  History,
  LayoutDashboard,
  Layers,
  LogOut,
  MessageSquarePlus,
  PanelLeftClose,
  PanelLeftOpen,
  Settings,
  ShieldCheck,
  Sparkles,
  WalletCards,
  X,
} from 'lucide-react';
import { AuthUser, CreditBalance } from '../lib/api';
import { GenerationStep } from '../types';
import {
  FeatureDefinition,
  debugFeatureClick,
  defaultFeatureIds,
  getOptionalFeatures,
  getVisibleFeatures,
  readStoredVisibleFeatureIds,
  writeStoredVisibleFeatureIds,
} from '../featureRegistry';
import { FeatureScrollBar } from './workspace/FeatureScrollBar';

interface SidebarProps {
  activeTab: string;
  onTabChange: (id: string) => void;
  onSettingsOpen: () => void;
  isAdmin?: boolean;
  currentUser?: AuthUser | null;
  creditBalance?: CreditBalance | null;
  creditError?: string | null;
  onSignOut?: () => void;
  collapsed?: boolean;
  onToggleCollapse?: () => void;
}

export function Sidebar({
  activeTab,
  onTabChange,
  onSettingsOpen,
  isAdmin = false,
  currentUser = null,
  creditBalance = null,
  creditError = null,
  onSignOut,
  collapsed,
  onToggleCollapse,
}: SidebarProps) {
  const [internalCollapsed, setInternalCollapsed] = useState(false);
  const isCollapsed = collapsed ?? internalCollapsed;
  const handleToggleCollapse = onToggleCollapse ?? (() => setInternalCollapsed(prev => !prev));

  const groups = [
    {
      title: '创作',
      items: [
        { id: 'home', icon: Sparkles, label: '首页', desc: '创作台概览' },
        { id: 'projects', icon: FolderKanban, label: '项目', desc: '方案项目管理' },
        { id: 'generate', icon: LayoutDashboard, label: 'AI 工作台', desc: '空间表达生成' },
      ],
    },
    {
      title: '资源',
      items: [
        { id: 'assets', icon: Database, label: '模型资产', desc: '管理三维资产' },
        { id: 'templates', icon: Layers, label: '提示词模板', desc: '效果图提示词库' },
        { id: 'history', icon: History, label: '生成历史', desc: '回溯方案记录' },
      ],
    },
  ];
  const mobileTabs = groups.flatMap((group) => group.items);

  return (
    <>
      <div
        data-collapsed={isCollapsed ? 'true' : 'false'}
        className={`hidden h-screen shrink-0 flex-col border-r border-white/10 bg-[linear-gradient(180deg,#071a1d_0%,#0b2428_58%,#102f35_100%)] text-white shadow-2xl transition-[width] duration-200 lg:flex ${
          isCollapsed ? 'w-[76px]' : 'w-64'
        }`}
      >
        <div className={`border-b border-white/10 ${isCollapsed ? 'px-3 py-4' : 'px-4 py-4'}`}>
          <div className={`flex items-center ${isCollapsed ? 'flex-col gap-3' : 'justify-between gap-2'}`}>
            <div className={`flex items-center ${isCollapsed ? 'justify-center' : 'min-w-0 gap-3'}`}>
              <div className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-xl bg-white shadow-lg shadow-blue-950/40">
                <img src="/gtlogo.png" alt="烛照AI Logo" className="h-full w-full object-cover" />
              </div>
              {!isCollapsed ? (
                <div className="min-w-0">
                  <p className="truncate text-lg font-black tracking-tight">烛照AI</p>
                  <p className="mt-0.5 truncate text-[10px] font-bold tracking-[0.14em] text-slate-400">建筑空间智能表达平台</p>
                </div>
              ) : null}
            </div>
            <button
              type="button"
              onClick={handleToggleCollapse}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-white/5 text-slate-300 transition hover:bg-white/15 hover:text-white"
              title={isCollapsed ? '展开导航栏' : '收起导航栏，扩大画布视野'}
              aria-label={isCollapsed ? '展开导航栏' : '收起导航栏'}
            >
              {isCollapsed ? <PanelLeftOpen className="h-4 w-4" /> : <PanelLeftClose className="h-4 w-4" />}
            </button>
          </div>
        </div>

        <nav className={`min-h-0 flex-1 overflow-y-auto custom-scrollbar ${isCollapsed ? 'space-y-4 px-2.5 py-4' : 'space-y-5 p-3.5'}`}>
          {groups.map((group) => (
            <div key={group.title} className="space-y-1.5">
              {!isCollapsed ? (
                <p className="px-3 text-[10px] font-bold uppercase tracking-[0.22em] text-slate-500">{group.title}</p>
              ) : (
                <div className="mx-auto my-1 h-px w-7 bg-white/10" />
              )}
              {group.items.map((tab) => (
                <NavItem
                  key={tab.id}
                  tab={tab}
                  active={activeTab === tab.id}
                  collapsed={isCollapsed}
                  onClick={() => onTabChange(tab.id)}
                />
              ))}
            </div>
          ))}
        </nav>

        <div className={`border-t border-white/10 ${isCollapsed ? 'space-y-2 px-2.5 py-3' : 'p-3.5'}`}>
          {currentUser ? (
            <AccountPanel
              currentUser={currentUser}
              creditBalance={creditBalance}
              creditError={creditError}
              collapsed={isCollapsed}
              onSignOut={onSignOut}
            />
          ) : null}
          {!isCollapsed ? (
            <p className="mb-1.5 px-3 text-[10px] font-bold uppercase tracking-[0.22em] text-slate-500">系统</p>
          ) : null}
          <button
            type="button"
            onClick={onSettingsOpen}
            className={`group flex w-full items-center rounded-2xl text-left text-slate-400 transition-colors hover:bg-white/5 hover:text-white ${
              isCollapsed ? 'justify-center p-2' : 'gap-3 px-3 py-2.5'
            }`}
            title="设置（后端与模型状态）"
            aria-label="设置"
          >
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-white/5 group-hover:bg-white/10">
              <Settings className="h-4 w-4" />
            </div>
            {!isCollapsed ? (
              <span className="min-w-0">
                <span className="block text-sm font-bold">设置</span>
                <span className="block text-xs text-slate-500">后端与模型状态</span>
              </span>
            ) : null}
          </button>
          {isAdmin ? (
            <button
              type="button"
              onClick={() => { window.location.href = '/admin'; }}
              className={`group mt-1.5 flex w-full items-center rounded-2xl text-left text-slate-400 transition-colors hover:bg-white/5 hover:text-white ${
                isCollapsed ? 'justify-center p-2' : 'gap-3 px-3 py-2.5'
              }`}
              title="后台管理（用户与额度管理）"
              aria-label="后台管理"
            >
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-white/5 group-hover:bg-white/10">
                <ShieldCheck className="h-4 w-4" />
              </div>
              {!isCollapsed ? (
                <span className="min-w-0">
                  <span className="block text-sm font-bold">后台管理</span>
                  <span className="block text-xs text-slate-500">用户与额度管理</span>
                </span>
              ) : null}
            </button>
          ) : null}
        </div>
      </div>

      <div className="fixed bottom-0 left-0 right-0 z-40 flex border-t border-white/10 bg-slate-950/95 px-2 py-2 text-white backdrop-blur lg:hidden">
        {mobileTabs.map((tab) => (
          <button
            key={tab.id}
            onClick={() => onTabChange(tab.id)}
            className={`flex flex-1 flex-col items-center gap-1 rounded-xl px-2 py-2 text-[10px] font-bold ${
              activeTab === tab.id ? 'bg-blue-600 text-white' : 'text-slate-400'
            }`}
          >
            <tab.icon className="h-4 w-4" />
            {tab.id === 'generate' ? '工作台' : tab.label}
          </button>
        ))}
        <button onClick={onSettingsOpen} className="flex flex-1 flex-col items-center gap-1 rounded-xl px-2 py-2 text-[10px] font-bold text-slate-400">
          <Settings className="h-4 w-4" />
          设置
        </button>
      </div>
    </>
  );
}

function AccountPanel({
  currentUser,
  creditBalance,
  creditError,
  collapsed = false,
  onSignOut,
}: {
  currentUser: AuthUser;
  creditBalance: CreditBalance | null;
  creditError: string | null;
  collapsed?: boolean;
  onSignOut?: () => void;
}) {
  const roleLabel = currentUser.role === 'admin' ? '管理员' : '设计师';
  const statusLabel = currentUser.status === 'active' ? '账号正常' : '状态受限';
  const primaryIdentity = currentUser.email?.trim() || currentUser.name?.trim() || '微信设计师';
  const displayNickname = currentUser.email?.trim() && currentUser.name?.trim() && currentUser.name !== currentUser.email
    ? currentUser.name.trim()
    : null;

  if (collapsed) {
    return (
      <div className="mb-2 flex flex-col items-center gap-2 rounded-2xl border border-white/10 bg-white/[0.04] p-2">
        <div
          className="flex flex-col items-center gap-1 text-center"
          title={`${primaryIdentity}（${roleLabel}）· ${creditError ? '额度读取失败' : `剩余算力点：${creditBalance?.balance ?? '读取中'}`}`}
        >
          <WalletCards className={`h-4 w-4 ${creditError ? 'text-amber-300' : 'text-emerald-300'}`} />
          <span className="text-[10px] font-bold text-slate-200">
            {creditError ? '!' : (creditBalance?.balance ?? '…')}
          </span>
        </div>
        {onSignOut ? (
          <button
            type="button"
            onClick={onSignOut}
            className="flex h-8 w-8 items-center justify-center rounded-xl bg-white/5 text-slate-300 transition hover:bg-rose-500/15 hover:text-rose-200"
            title="退出登录"
            aria-label="退出登录"
          >
            <LogOut className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="mb-3 rounded-2xl border border-white/10 bg-white/[0.04] p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-start gap-2.5">
          {currentUser.avatarUrl ? (
            <img
              src={currentUser.avatarUrl}
              alt={primaryIdentity}
              className="mt-0.5 h-8 w-8 shrink-0 rounded-full border border-white/15 object-cover"
            />
          ) : null}
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="rounded-md bg-teal-500/20 px-1.5 py-0.5 text-[10px] font-bold text-teal-200">{roleLabel}</span>
              {currentUser.wechatOpenId ? (
                <span className="rounded-md bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-bold text-emerald-200">微信</span>
              ) : null}
              {currentUser.status !== 'active' ? (
                <span className="rounded-md bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-bold text-amber-200">{statusLabel}</span>
              ) : null}
            </div>
            {displayNickname ? (
              <p className="mt-1 truncate text-xs font-bold text-white" title={displayNickname}>{displayNickname}</p>
            ) : null}
            <p className={`${displayNickname ? 'mt-0.5 text-[11px] text-slate-300' : 'mt-1.5 text-xs font-bold text-white'} truncate`} title={primaryIdentity}>{primaryIdentity}</p>
          </div>
        </div>
        {onSignOut ? (
          <button
            type="button"
            onClick={onSignOut}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-white/5 text-slate-300 transition hover:bg-rose-500/15 hover:text-rose-200"
            title="退出登录"
            aria-label="退出登录"
          >
            <LogOut className="h-4 w-4" />
          </button>
        ) : null}
      </div>

      <div className="mt-2.5 flex items-center gap-2 rounded-xl bg-white/5 px-2.5 py-2 text-xs font-bold">
        {creditError ? (
          <>
            <AlertCircle className="h-4 w-4 shrink-0 text-amber-300" />
            <span className="min-w-0 text-amber-100">额度读取失败，可继续退出登录</span>
          </>
        ) : (
          <>
            <WalletCards className="h-4 w-4 shrink-0 text-emerald-300" />
            <span className="text-slate-200">剩余算力点：{creditBalance?.balance ?? '读取中'}</span>
          </>
        )}
      </div>
    </div>
  );
}

function NavItem({
  tab,
  active,
  collapsed = false,
  onClick,
}: {
  tab: { id: string; icon: React.ComponentType<{ className?: string }>; label: string; desc: string };
  active: boolean;
  collapsed?: boolean;
  onClick: () => void;
}) {
  const Icon = tab.icon;

  return (
    <button
      type="button"
      onClick={onClick}
      title={collapsed ? `${tab.label} · ${tab.desc}` : undefined}
      aria-label={tab.label}
      className={`group relative flex w-full items-center rounded-2xl text-left transition-all ${
        collapsed ? 'justify-center p-2' : 'gap-3 px-3 py-2.5'
      } ${
        active
          ? 'bg-gradient-to-r from-teal-600/90 to-cyan-700/90 text-white shadow-lg shadow-teal-950/40'
          : 'text-slate-400 hover:bg-white/5 hover:text-white'
      }`}
    >
      <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${active ? 'bg-white/15' : 'bg-white/5 group-hover:bg-white/10'}`}>
        <Icon className="h-4 w-4 shrink-0" />
      </div>
      {!collapsed ? (
        <span className="min-w-0">
          <span className="block truncate text-sm font-bold">{tab.label}</span>
          <span className={`mt-0.5 block truncate text-[11px] ${active ? 'text-teal-50' : 'text-slate-500'}`}>{tab.desc}</span>
        </span>
      ) : null}
      {active && <motion.div layoutId="active-pill" className={`absolute h-7 w-1 rounded-r-full bg-teal-200 ${collapsed ? '-left-2.5' : '-left-3.5'}`} />}
    </button>
  );
}

interface StepperProps {
  currentStep: GenerationStep;
  onStepChange: (step: GenerationStep) => void;
  creditBalance?: number | null;
  onOpenContinuousEdit?: () => void;
  isContinuousEditActive?: boolean;
}

export function Stepper({
  currentStep,
  onStepChange,
  creditBalance = null,
  onOpenContinuousEdit,
  isContinuousEditActive = false,
}: StepperProps) {
  const [addedFeatureIds, setAddedFeatureIds] = useState<string[]>(() => readStoredVisibleFeatureIds());
  const [isFeaturePickerOpen, setIsFeaturePickerOpen] = useState(false);
  const visibleFeatures = getVisibleFeatures(addedFeatureIds);
  const optionalFeatures = getOptionalFeatures();
  const visibleFeatureIdSet = new Set(visibleFeatures.map(feature => feature.id));
  const activeFeatureId = isContinuousEditActive
    ? null
    : (visibleFeatures.find(feature => feature.step === currentStep)?.id ?? null);

  const handleSelectFeature = (feature: FeatureDefinition) => {
    debugFeatureClick(feature);
    onStepChange(feature.step);
  };
  const handleAddFeature = (featureId: string) => {
    if (defaultFeatureIds.includes(featureId as typeof defaultFeatureIds[number]) || addedFeatureIds.includes(featureId)) return;
    const nextIds = [...addedFeatureIds, featureId];
    setAddedFeatureIds(nextIds);
    writeStoredVisibleFeatureIds(nextIds);
  };
  const handleRemoveFeature = (featureId: string) => {
    if (defaultFeatureIds.includes(featureId as typeof defaultFeatureIds[number])) return;
    const nextIds = addedFeatureIds.filter(id => id !== featureId);
    setAddedFeatureIds(nextIds);
    writeStoredVisibleFeatureIds(nextIds);
  };

  return (
    <div className="workspace-topbar shrink-0 border-b border-white/60">
      <div className="flex flex-wrap items-center gap-2.5 px-4 py-2 md:flex-nowrap md:px-5">
        <div className="flex shrink-0 items-center gap-2 pr-1">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-teal-50 text-teal-700">
            <Sparkles className="h-3.5 w-3.5" />
          </span>
          <div className="leading-tight">
            <h1 className="text-sm font-black tracking-tight text-slate-950">AI 工作台</h1>
            <p className="hidden text-[10px] font-semibold text-slate-400 xl:block">
              当前功能：{isContinuousEditActive ? '画布连续改稿' : readStepperFeatureLabel(currentStep)}
            </p>
          </div>
        </div>

        <FeatureScrollBar
          features={visibleFeatures}
          activeFeatureId={activeFeatureId}
          onSelectFeature={handleSelectFeature}
          onAddFeature={() => setIsFeaturePickerOpen(true)}
          compact
        />

        <div className="ml-auto flex shrink-0 items-center gap-2">
          {onOpenContinuousEdit ? (
            <button
              type="button"
              onClick={onOpenContinuousEdit}
              className={`inline-flex h-8 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-xs font-bold transition ${
                isContinuousEditActive
                  ? 'border-blue-500 bg-blue-600 text-white shadow-sm'
                  : 'border-blue-200 bg-blue-50/90 text-blue-700 hover:bg-blue-100'
              }`}
            >
              <MessageSquarePlus className="h-3.5 w-3.5" />
              <span>画布连续改稿</span>
            </button>
          ) : null}
          {creditBalance !== null ? (
            <div className="hidden items-center gap-1.5 rounded-full border border-white/70 bg-white/70 px-3 py-1.5 text-xs font-bold text-slate-700 shadow-sm backdrop-blur sm:inline-flex">
              <WalletCards className="h-3.5 w-3.5 text-emerald-600" />
              <span>余额：{creditBalance}</span>
            </div>
          ) : null}
        </div>
      </div>

      {isFeaturePickerOpen ? (
        <FeaturePicker
          optionalFeatures={optionalFeatures}
          visibleFeatureIdSet={visibleFeatureIdSet}
          onAddFeature={handleAddFeature}
          onRemoveFeature={handleRemoveFeature}
          onClose={() => setIsFeaturePickerOpen(false)}
        />
      ) : null}
    </div>
  );
}

function FeaturePicker({
  optionalFeatures,
  visibleFeatureIdSet,
  onAddFeature,
  onRemoveFeature,
  onClose,
}: {
  optionalFeatures: FeatureDefinition[];
  visibleFeatureIdSet: Set<string>;
  onAddFeature: (featureId: string) => void;
  onRemoveFeature: (featureId: string) => void;
  onClose: () => void;
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/45 p-4 backdrop-blur-sm">
      <div className="flex max-h-[82vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
        <div className="flex shrink-0 items-center justify-between border-b border-slate-100 px-4 py-3">
          <div>
            <h2 className="text-lg font-black text-slate-950">更多专业工具</h2>
            <p className="mt-1 text-xs text-slate-500">默认核心工作流始终保留，以下专项工具可按需添加到首页与工作台顶栏。</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-9 w-9 items-center justify-center rounded-full bg-slate-100 text-slate-500 transition hover:bg-slate-200 hover:text-slate-900"
            aria-label="关闭更多工具"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="min-h-0 overflow-y-auto p-3">
          <div className="grid gap-2">
            {optionalFeatures.map(feature => {
              const Icon = feature.icon;
              const isAdded = visibleFeatureIdSet.has(feature.id);
              return (
                <div key={feature.id} className="flex items-center gap-3 rounded-xl border border-slate-100 bg-slate-50 p-3">
                  <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-white text-blue-600">
                    <Icon className="h-5 w-5" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-black text-slate-900">{feature.title}</p>
                    <p className="mt-0.5 line-clamp-1 text-xs text-slate-500">{feature.desc}</p>
                  </div>
                  {isAdded ? (
                    <span className="shrink-0 rounded-full bg-blue-50 px-2 py-1 text-[10px] font-black text-blue-600">已添加</span>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => isAdded ? onRemoveFeature(feature.id) : onAddFeature(feature.id)}
                    className={`h-9 shrink-0 rounded-xl px-3 text-xs font-black transition ${
                      isAdded
                        ? 'bg-white text-slate-500 hover:bg-rose-50 hover:text-rose-600'
                        : 'bg-blue-600 text-white hover:bg-blue-700'
                    }`}
                  >
                    {isAdded ? '移除' : '添加'}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function readStepperFeatureLabel(step: GenerationStep): string {
  if (step === GenerationStep.FloorplanTo3D) return '平面彩平';
  if (step === GenerationStep.FreeReferenceImage) return '自由参考生图';
  if (step === GenerationStep.ImagePolish) return '质感提升';
  if (step === GenerationStep.MaterialReplace) return '材质软装替换';
  if (step === GenerationStep.ObjectInsert) return '元素植入';
  if (step === GenerationStep.DesignVariants) return '方案变体';
  if (step === GenerationStep.PlanColorize) return '快速彩平（极速版）';
  if (step === GenerationStep.ModelSnapshotRender) return '白模快渲';
  if (step === GenerationStep.PanoramaQuickRender) return '漫游全景快渲';
  if (step === GenerationStep.StyleRender) return '风格渲染';
  return '局部重绘修饰';
}
