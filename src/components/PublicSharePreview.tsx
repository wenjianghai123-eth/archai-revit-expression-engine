import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  Columns2,
  Download,
  ImageIcon,
  Loader2,
  Lock,
  MessageSquarePlus,
  Send,
  Share2,
  SlidersHorizontal,
  Star,
  Wrench,
} from 'lucide-react';
import {
  getPublicShare,
  PublicShareGeneration,
  PublicSharePayload,
  ShareFeedback,
  ShareFeedbackDecision,
  submitPublicShareFeedback,
} from '../lib/api';
import { resolveAssetUrl } from '../utils/assetUrl';
import { downloadUrl } from '../utils/download';
import { GenerationImageViewer } from './common/GenerationImageViewer';
import { OverlayCompareViewer } from './OverlayCompareViewer';
import { PanoramaViewer } from './PanoramaViewer';

interface PublicSharePreviewProps {
  token: string;
}

type ReviewFilter = 'all' | 'approved' | 'needs_revision' | 'favorite';
type CompareViewMode = 'gallery' | 'slider' | 'side-by-side';

const REVIEWER_NAME_STORAGE_KEY = 'archai-public-reviewer-name';

export function PublicSharePreview({ token }: PublicSharePreviewProps) {
  const [share, setShare] = useState<PublicSharePayload | null>(null);
  const [feedbackList, setFeedbackList] = useState<ShareFeedback[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [compareModes, setCompareModes] = useState<Record<string, CompareViewMode>>({});
  const [reviewFilter, setReviewFilter] = useState<ReviewFilter>('all');
  const [reviewerName, setReviewerName] = useState<string>(() => {
    if (typeof window === 'undefined') return '';
    return window.localStorage.getItem(REVIEWER_NAME_STORAGE_KEY) || '';
  });

  useEffect(() => {
    let isMounted = true;

    async function loadShare() {
      setIsLoading(true);
      setError(null);

      try {
        const nextShare = await getPublicShare(token);
        if (isMounted) {
          setShare(nextShare);
          setFeedbackList(Array.isArray(nextShare.feedback) ? nextShare.feedback : []);
        }
      } catch (loadError) {
        if (isMounted) {
          setError(loadError instanceof Error ? loadError.message : '分享链接不可用。');
        }
      } finally {
        if (isMounted) setIsLoading(false);
      }
    }

    void loadShare();

    return () => {
      isMounted = false;
    };
  }, [token]);

  const feedbackByGeneration = useMemo(() => {
    const map = new Map<string, ShareFeedback[]>();
    for (const item of feedbackList) {
      const existing = map.get(item.generationId) || [];
      existing.push(item);
      map.set(item.generationId, existing);
    }
    return map;
  }, [feedbackList]);

  const summary = useMemo(() => {
    const approvedIds = new Set<string>();
    const revisionIds = new Set<string>();
    const favoriteIds = new Set<string>();
    for (const item of feedbackList) {
      if (item.decision === 'approved') approvedIds.add(item.generationId);
      if (item.decision === 'needs_revision') revisionIds.add(item.generationId);
      if (item.decision === 'favorite') favoriteIds.add(item.generationId);
    }
    return {
      approvedCount: approvedIds.size,
      revisionCount: revisionIds.size,
      favoriteCount: favoriteIds.size,
      totalFeedback: feedbackList.length,
    };
  }, [feedbackList]);

  const visibleGenerations = useMemo(() => {
    if (!share) return [];
    if (reviewFilter === 'all') return share.generations;
    return share.generations.filter(generation => {
      const items = feedbackByGeneration.get(generation.id) || [];
      return items.some(item => item.decision === reviewFilter);
    });
  }, [feedbackByGeneration, reviewFilter, share]);

  const handleReviewerNameChange = (value: string) => {
    setReviewerName(value);
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(REVIEWER_NAME_STORAGE_KEY, value);
    }
  };

  const handleFeedbackSubmitted = (created: ShareFeedback) => {
    setFeedbackList(previous => [created, ...previous]);
  };

  if (isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-100 text-slate-600">
        <div className="flex items-center gap-3 rounded-2xl bg-white px-5 py-4 text-sm font-bold shadow-sm">
          <Loader2 className="h-5 w-5 animate-spin text-blue-600" />
          正在加载客户方案评审页...
        </div>
      </div>
    );
  }

  if (error || !share) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-100 p-6">
        <div className="max-w-md rounded-2xl border border-slate-200 bg-white p-6 text-center shadow-sm">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-red-50 text-red-600">
            <Lock className="h-5 w-5" />
          </div>
          <h1 className="mt-4 text-xl font-bold text-slate-950">分享链接不可访问</h1>
          <p className="mt-2 text-sm leading-6 text-slate-500">
            {error || '该链接可能已被撤销、已过期，或项目已不存在。'}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-100 text-slate-900">
      <main className="mx-auto flex min-h-screen w-full max-w-6xl flex-col gap-5 px-4 py-6 sm:px-6 lg:px-8">
        <header className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
            <div>
              <div className="flex items-center gap-2 text-[10px] font-bold uppercase tracking-[0.28em] text-blue-600">
                <Share2 className="h-4 w-4" />
                方案在线评审台 · Client Review
              </div>
              <h1 className="mt-2 text-2xl font-bold tracking-tight text-slate-950">{share.project.name}</h1>
              {share.project.description ? (
                <p className="mt-2 max-w-3xl text-sm leading-6 text-slate-500">{share.project.description}</p>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-2 rounded-full bg-slate-50 px-3 py-2 text-xs font-bold text-slate-500">
                <Clock className="h-4 w-4" />
                链接有效至 {formatDate(share.link.expiresAt)}
              </div>
            </div>
          </div>

          <div className="mt-4 flex flex-col gap-3 border-t border-slate-100 pt-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex flex-wrap items-center gap-2">
              <FilterChip label={`全部方案 (${share.generations.length})`} active={reviewFilter === 'all'} onClick={() => setReviewFilter('all')} />
              <FilterChip label={`已定稿 (${summary.approvedCount})`} active={reviewFilter === 'approved'} tone="emerald" onClick={() => setReviewFilter('approved')} />
              <FilterChip label={`需修改 (${summary.revisionCount})`} active={reviewFilter === 'needs_revision'} tone="amber" onClick={() => setReviewFilter('needs_revision')} />
              <FilterChip label={`备选收藏 (${summary.favoriteCount})`} active={reviewFilter === 'favorite'} tone="blue" onClick={() => setReviewFilter('favorite')} />
            </div>

            <label className="flex items-center gap-2 text-xs font-bold text-slate-600">
              <span className="shrink-0">评审人称呼</span>
              <input
                type="text"
                value={reviewerName}
                onChange={event => handleReviewerNameChange(event.currentTarget.value)}
                placeholder="例如：张总 / 甲方设计部"
                maxLength={40}
                className="w-44 rounded-xl border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-800 outline-none focus:border-blue-400 focus:bg-white"
              />
            </label>
          </div>
        </header>

        {share.generations.length === 0 ? (
          <section className="flex flex-1 items-center justify-center rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-sm">
            <div>
              <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-slate-50 text-slate-400">
                <ImageIcon className="h-7 w-7" />
              </div>
              <h2 className="mt-4 text-lg font-bold text-slate-950">暂无可预览方案</h2>
              <p className="mt-2 text-sm text-slate-500">项目生成结果保存后，会出现在客户评审页中。</p>
            </div>
          </section>
        ) : visibleGenerations.length === 0 ? (
          <section className="rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-sm">
            <p className="text-sm font-bold text-slate-700">当前筛选条件下暂无方案</p>
            <button
              type="button"
              onClick={() => setReviewFilter('all')}
              className="mt-3 rounded-xl bg-slate-900 px-4 py-2 text-xs font-bold text-white"
            >
              查看全部方案
            </button>
          </section>
        ) : (
          <section className="grid gap-4">
            {visibleGenerations.map(generation => (
              <PublicGenerationCard
                key={generation.id}
                token={token}
                generation={generation}
                feedbackItems={feedbackByGeneration.get(generation.id) || []}
                reviewerName={reviewerName}
                onReviewerNameChange={handleReviewerNameChange}
                onFeedbackSubmitted={handleFeedbackSubmitted}
                compareMode={compareModes[generation.id] || 'gallery'}
                onCompareModeChange={mode => setCompareModes(prev => ({ ...prev, [generation.id]: mode }))}
              />
            ))}
          </section>
        )}
      </main>
    </div>
  );
}

function FilterChip({
  label,
  active,
  tone = 'slate',
  onClick,
}: {
  label: string;
  active: boolean;
  tone?: 'slate' | 'emerald' | 'amber' | 'blue';
  onClick: () => void;
}) {
  const activeStyle = {
    slate: 'bg-slate-900 text-white border-slate-900',
    emerald: 'bg-emerald-600 text-white border-emerald-600',
    amber: 'bg-amber-500 text-white border-amber-500',
    blue: 'bg-blue-600 text-white border-blue-600',
  }[tone];

  return (
    <button
      type="button"
      onClick={onClick}
      className={`rounded-full border px-3 py-1.5 text-xs font-bold transition ${
        active ? activeStyle : 'border-slate-200 bg-white text-slate-600 hover:border-slate-300'
      }`}
    >
      {label}
    </button>
  );
}

function PublicGenerationCard({
  token,
  generation,
  feedbackItems,
  reviewerName,
  onReviewerNameChange,
  onFeedbackSubmitted,
  compareMode,
  onCompareModeChange,
}: {
  token: string;
  generation: PublicShareGeneration;
  feedbackItems: ShareFeedback[];
  reviewerName: string;
  onReviewerNameChange: (value: string) => void;
  onFeedbackSubmitted: (feedback: ShareFeedback) => void;
  compareMode: CompareViewMode;
  onCompareModeChange: (mode: CompareViewMode) => void;
}) {
  const resultImages = useMemo(() => getPublicResultImages(generation), [generation]);
  const [panoramaMode, setPanoramaMode] = useState<'360' | 'image'>('360');
  const [isFeedbackOpen, setIsFeedbackOpen] = useState(false);
  const [decision, setDecision] = useState<ShareFeedbackDecision>('approved');
  const [comment, setComment] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [submitMessage, setSubmitMessage] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const inputImage = generation.inputImageDataPreview || generation.inputImageUrl || null;
  const primaryResult = resultImages.find(result => result.isSelected) || resultImages[0] || null;
  const isPanorama = generation.mode === 'panorama-roam-render';
  const latestDecision = feedbackItems[0]?.decision;

  const handleSubmitFeedback = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedName = reviewerName.trim();
    const trimmedComment = comment.trim();
    if (!trimmedName) {
      setSubmitError('请先填写您的称呼，方便设计师识别反馈来源。');
      return;
    }
    if (decision === 'needs_revision' && !trimmedComment) {
      setSubmitError('选择“需局部修改”时，请简述希望调整的材质、灯光或区域。');
      return;
    }

    setIsSubmitting(true);
    setSubmitError(null);
    setSubmitMessage(null);
    try {
      const created = await submitPublicShareFeedback(token, {
        generationId: generation.id,
        resultId: primaryResult?.id || null,
        reviewerName: trimmedName,
        decision,
        comment: trimmedComment || readDefaultDecisionNote(decision),
      });
      onFeedbackSubmitted(created);
      setComment('');
      setSubmitMessage('评审意见已同步给设计团队。');
    } catch (submitFailure) {
      setSubmitError(submitFailure instanceof Error ? submitFailure.message : '提交评审意见失败，请稍后重试。');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <article className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
      <div className="mb-3 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-bold text-slate-600">{modeLabel(generation.mode, generation.step)}</span>
            <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-bold text-slate-600">
              生成时间：{formatDate(generation.createdAt)}
            </span>
            {latestDecision ? <DecisionBadge decision={latestDecision} /> : null}
          </div>
          {generation.prompt ? <p className="mt-2 line-clamp-2 text-sm leading-6 text-slate-600">{generation.prompt}</p> : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!isPanorama && inputImage && primaryResult ? (
            <div className="inline-flex rounded-xl bg-slate-100 p-1 text-xs font-bold">
              <button
                type="button"
                onClick={() => onCompareModeChange('gallery')}
                className={`rounded-lg px-2.5 py-1.5 ${compareMode === 'gallery' ? 'bg-slate-950 text-white' : 'text-slate-600'}`}
              >
                方案图
              </button>
              <button
                type="button"
                onClick={() => onCompareModeChange('slider')}
                className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 ${compareMode === 'slider' ? 'bg-slate-950 text-white' : 'text-slate-600'}`}
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
                滑块对比
              </button>
              <button
                type="button"
                onClick={() => onCompareModeChange('side-by-side')}
                className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 ${compareMode === 'side-by-side' ? 'bg-slate-950 text-white' : 'text-slate-600'}`}
              >
                <Columns2 className="h-3.5 w-3.5" />
                并排对比
              </button>
            </div>
          ) : null}

          {isPanorama && primaryResult ? (
            <div className="inline-flex rounded-xl bg-slate-100 p-1 text-xs font-bold">
              <button type="button" onClick={() => setPanoramaMode('360')} className={`rounded-lg px-3 py-1.5 ${panoramaMode === '360' ? 'bg-slate-950 text-white' : 'text-slate-500'}`}>
                360预览
              </button>
              <button type="button" onClick={() => setPanoramaMode('image')} className={`rounded-lg px-3 py-1.5 ${panoramaMode === 'image' ? 'bg-slate-950 text-white' : 'text-slate-500'}`}>
                普通图
              </button>
            </div>
          ) : null}

          {primaryResult ? (
            <button
              type="button"
              onClick={() => void downloadUrl(resolveAssetUrl(primaryResult.imageUrl), `${modeLabel(generation.mode, generation.step)}-${generation.id}.png`)}
              className="inline-flex items-center gap-1 rounded-xl border border-slate-200 px-3 py-1.5 text-xs font-bold text-slate-600 hover:bg-slate-50"
            >
              <Download className="h-3.5 w-3.5" />
              下载原图
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => setIsFeedbackOpen(current => !current)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-blue-700"
          >
            <MessageSquarePlus className="h-3.5 w-3.5" />
            {isFeedbackOpen ? '收起评审' : `在线选稿 / 批注${feedbackItems.length > 0 ? ` (${feedbackItems.length})` : ''}`}
          </button>
        </div>
      </div>

      {isPanorama && primaryResult && panoramaMode === '360' ? (
        <PanoramaViewer imageUrl={primaryResult.imageUrl} className="h-[520px] rounded-xl" minHeight={520} />
      ) : compareMode === 'slider' && inputImage && primaryResult ? (
        <div className="overflow-hidden rounded-xl border border-slate-200 bg-slate-50">
          <OverlayCompareViewer
            originalImageUrl={resolveAssetUrl(inputImage)}
            generatedImageUrl={resolveAssetUrl(primaryResult.imageUrl)}
            originalLabel="原始底图"
            generatedLabel="方案效果"
            className="min-h-[380px]"
          />
        </div>
      ) : compareMode === 'side-by-side' && inputImage && primaryResult ? (
        <div className="grid gap-3 md:grid-cols-2">
          <PreviewImage src={inputImage} label="原图" />
          <PreviewImage src={primaryResult.imageUrl} sourceImageUrl={inputImage} label="结果图" generation={generation} />
        </div>
      ) : resultImages.length > 0 ? (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {resultImages.map(result => (
            <PreviewImage
              key={result.id}
              src={result.imageUrl}
              sourceImageUrl={inputImage}
              label={result.isSelected ? '当前方案' : '备选方案'}
              generation={generation}
            />
          ))}
        </div>
      ) : (
        <div className="flex aspect-video items-center justify-center rounded-xl border border-slate-200 bg-slate-50 text-slate-300">
          <AlertCircle className="h-8 w-8" />
        </div>
      )}

      {isFeedbackOpen || feedbackItems.length > 0 ? (
        <div className="mt-4 space-y-3 rounded-xl border border-slate-200 bg-slate-50/80 p-3.5">
          {isFeedbackOpen ? (
            <form onSubmit={event => void handleSubmitFeedback(event)} className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <DecisionButton
                  active={decision === 'approved'}
                  tone="emerald"
                  icon={<CheckCircle2 className="h-3.5 w-3.5" />}
                  label="认可定稿"
                  onClick={() => setDecision('approved')}
                />
                <DecisionButton
                  active={decision === 'needs_revision'}
                  tone="amber"
                  icon={<Wrench className="h-3.5 w-3.5" />}
                  label="需局部修改"
                  onClick={() => setDecision('needs_revision')}
                />
                <DecisionButton
                  active={decision === 'favorite'}
                  tone="blue"
                  icon={<Star className="h-3.5 w-3.5" />}
                  label="备选收藏"
                  onClick={() => setDecision('favorite')}
                />
                {!reviewerName.trim() ? (
                  <input
                    type="text"
                    value={reviewerName}
                    onChange={event => onReviewerNameChange(event.currentTarget.value)}
                    placeholder="填写您的称呼（必填）"
                    maxLength={40}
                    className="ml-auto w-44 rounded-lg border border-amber-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-slate-800 outline-none focus:border-blue-400"
                  />
                ) : null}
              </div>

              <div className="flex flex-col gap-2 sm:flex-row">
                <input
                  type="text"
                  value={comment}
                  onChange={event => setComment(event.currentTarget.value)}
                  maxLength={500}
                  placeholder={decision === 'needs_revision' ? '请填写希望修改的部位、材质或灯光意见…' : '可选：补充评价或下一轮深化方向…'}
                  className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-white px-3 py-2 text-xs text-slate-800 outline-none focus:border-blue-400"
                />
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl bg-slate-950 px-4 py-2 text-xs font-bold text-white hover:bg-slate-800 disabled:opacity-50"
                >
                  {isSubmitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Send className="h-3.5 w-3.5" />}
                  提交评审意见
                </button>
              </div>

              {submitError ? <p className="text-xs font-semibold text-rose-600">{submitError}</p> : null}
              {submitMessage ? <p className="text-xs font-semibold text-emerald-700">{submitMessage}</p> : null}
            </form>
          ) : null}

          {feedbackItems.length > 0 ? (
            <div className="space-y-2 border-t border-slate-200/80 pt-3">
              <p className="text-[11px] font-bold text-slate-500">已提交评审记录（{feedbackItems.length}）</p>
              <div className="space-y-1.5">
                {feedbackItems.map(item => (
                  <div key={item.id} className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-slate-200/70 bg-white px-3 py-2 text-xs">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-slate-800">{item.reviewerName}</span>
                        <DecisionBadge decision={item.decision} />
                      </div>
                      <p className="leading-5 text-slate-600">{item.comment}</p>
                    </div>
                    <span className="shrink-0 text-[10px] text-slate-400">{formatDate(item.createdAt)}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

function DecisionButton({
  active,
  tone,
  icon,
  label,
  onClick,
}: {
  active: boolean;
  tone: 'emerald' | 'amber' | 'blue';
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
}) {
  const styles = {
    emerald: active ? 'border-emerald-600 bg-emerald-600 text-white' : 'border-emerald-200 bg-white text-emerald-700 hover:bg-emerald-50',
    amber: active ? 'border-amber-500 bg-amber-500 text-white' : 'border-amber-200 bg-white text-amber-700 hover:bg-amber-50',
    blue: active ? 'border-blue-600 bg-blue-600 text-white' : 'border-blue-200 bg-white text-blue-700 hover:bg-blue-50',
  }[tone];

  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-bold transition ${styles}`}
    >
      {icon}
      {label}
    </button>
  );
}

function DecisionBadge({ decision }: { decision: ShareFeedbackDecision }) {
  if (decision === 'approved') {
    return <span className="rounded-full bg-emerald-50 px-2.5 py-0.5 text-[10px] font-bold text-emerald-700">已认可定稿</span>;
  }
  if (decision === 'needs_revision') {
    return <span className="rounded-full bg-amber-50 px-2.5 py-0.5 text-[10px] font-bold text-amber-700">需局部修改</span>;
  }
  return <span className="rounded-full bg-blue-50 px-2.5 py-0.5 text-[10px] font-bold text-blue-700">备选收藏</span>;
}

function readDefaultDecisionNote(decision: ShareFeedbackDecision): string {
  if (decision === 'approved') return '认可该方案方向，可作为定稿继续深化。';
  if (decision === 'favorite') return '加入备选方案收藏，供后续对比。';
  return '需进一步局部调整。';
}

function PreviewImage({
  src,
  sourceImageUrl,
  label,
  generation,
}: {
  src: string;
  sourceImageUrl?: string | null;
  label: string;
  generation?: PublicShareGeneration;
}) {
  return (
    <figure className="overflow-hidden rounded-xl border border-slate-200 bg-slate-50">
      <GenerationImageViewer
        sourceImageUrl={sourceImageUrl}
        resultImageUrl={src}
        aspectRatio={generation?.mode === 'panorama-roam-render' ? '2:1' : '16:9'}
        featureName={generation ? modeLabel(generation.mode, generation.step) : label}
        step={generation?.step || generation?.mode}
        frameClassName="rounded-none border-0 shadow-none"
        tabListClassName="m-2 mb-2"
        sourceMissingMessage="暂无原图，无法对比。"
      />
      <figcaption className="border-t border-slate-200 bg-white px-3 py-2 text-xs font-bold text-slate-500">{label}</figcaption>
    </figure>
  );
}

function getPublicResultImages(generation: PublicShareGeneration): Array<{ id: string; imageUrl: string; isSelected: boolean }> {
  if (generation.results.length > 0) {
    return generation.results.map(result => ({
      id: result.id,
      imageUrl: result.imageUrl,
      isSelected: result.isSelected,
    }));
  }

  const fallbackImage = generation.outputImageDataPreview || generation.outputImageUrl;
  return fallbackImage ? [{ id: generation.id, imageUrl: fallbackImage, isSelected: true }] : [];
}

function modeLabel(mode: PublicShareGeneration['mode'], step?: PublicShareGeneration['step']): string {
  if (step === 'image_polish') return '质感提升';
  if (step === 'object_insert') return '元素植入';
  if (step === 'free_reference_image') return '自由参考生图';
  if (mode === 'floorplan') return '平面生成';
  if (mode === 'style-render') return '风格渲染';
  if (mode === 'plan-colorize') return '图纸智能表达';
  if (mode === 'panorama-roam-render') return '漫游全景快渲';
  if (mode === 'model-render') return '白模快渲';
  if ((mode as string) === 'object-insert') return '元素植入';
  return '局部重绘';
}

function formatDate(value: string): string {
  return new Date(value).toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}
