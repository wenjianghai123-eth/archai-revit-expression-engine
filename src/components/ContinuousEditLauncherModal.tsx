import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowRight, ClipboardPaste, ImagePlus, Loader2, MessageSquarePlus, Sparkles, X } from 'lucide-react';
import { uploadImageAsset } from '../lib/api';
import type { UploadedImage } from '../types';
import { createUploadedImage, validateImageFile } from '../utils/file';
import { IMAGE_UPLOAD_ACCEPT, readImageTypeUploadError } from '../utils/imageValidation';
import { resolveAssetUrl } from '../utils/assetUrl';

interface ContinuousEditLauncherModalProps {
  isOpen: boolean;
  currentCanvasImage?: UploadedImage | null;
  currentCanvasLabel?: string;
  onStartSession: (image: UploadedImage) => Promise<void>;
  onClose: () => void;
}

export function ContinuousEditLauncherModal({
  isOpen,
  currentCanvasImage = null,
  currentCanvasLabel = '当前画布图片',
  onStartSession,
  onClose,
}: ContinuousEditLauncherModalProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const startFromFile = useCallback(async (file: File) => {
    const validationError = validateImageFile(file, 'continuous-edit-launcher:input');
    if (validationError) {
      setError(validationError);
      return;
    }

    setIsSubmitting(true);
    setError(null);
    try {
      const localImage = await createUploadedImage(file);
      const asset = await uploadImageAsset(file, file.name || `paste-${Date.now()}.png`);
      await onStartSession({
        ...localImage,
        assetId: asset.id,
        url: asset.publicUrl || asset.url,
        publicUrl: asset.publicUrl || asset.url,
        uploadStatus: 'uploaded',
        uploadProgress: 100,
      });
      onClose();
    } catch (uploadError) {
      const typedError = readImageTypeUploadError(uploadError);
      setError(typedError || (uploadError instanceof Error ? uploadError.message : '创建连续改稿会话失败，请重试。'));
    } finally {
      setIsSubmitting(false);
    }
  }, [onClose, onStartSession]);

  const startFromCurrentCanvas = async () => {
    if (!currentCanvasImage || isSubmitting) return;
    setIsSubmitting(true);
    setError(null);
    try {
      let preparedImage = currentCanvasImage;
      if (!preparedImage.assetId) {
        const src = resolveAssetUrl(preparedImage.url || preparedImage.dataUrl);
        if (!src) throw new Error('当前画布图片缺少可用地址，请重新上传。');
        const response = await fetch(src);
        if (!response.ok) throw new Error('无法读取当前画布图片，请重新上传。');
        const blob = await response.blob();
        const uploaded = await uploadImageAsset(blob, preparedImage.name || 'canvas-image.png');
        preparedImage = {
          ...preparedImage,
          assetId: uploaded.id,
          url: uploaded.publicUrl || uploaded.url,
          publicUrl: uploaded.publicUrl || uploaded.url,
          uploadStatus: 'uploaded',
        };
      }
      await onStartSession(preparedImage);
      onClose();
    } catch (startError) {
      setError(startError instanceof Error ? startError.message : '无法从当前图片启动连续改稿，请重试。');
    } finally {
      setIsSubmitting(false);
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    const handlePaste = (event: ClipboardEvent) => {
      if (isSubmitting) return;
      const items = Array.from(event.clipboardData?.items || []);
      const imageItem = items.find(item => item.type.startsWith('image/'));
      const file = imageItem?.getAsFile();
      if (!file) return;
      event.preventDefault();
      void startFromFile(file);
    };
    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [isOpen, isSubmitting, startFromFile]);

  if (!isOpen) return null;

  const canvasPreviewUrl = resolveAssetUrl(currentCanvasImage?.url || currentCanvasImage?.dataUrl);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="continuous-edit-launcher-title"
    >
      <div className="w-full max-w-xl overflow-hidden rounded-3xl bg-white shadow-2xl">
        <header className="flex items-start justify-between gap-3 border-b border-slate-100 px-5 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-blue-600 text-white">
              <MessageSquarePlus className="h-5 w-5" />
            </div>
            <div>
              <h2 id="continuous-edit-launcher-title" className="text-base font-black text-slate-950">画布连续改稿台</h2>
              <p className="mt-0.5 text-xs text-slate-500">1K 快速多轮对话改稿、局部涂抹、版本树对比，满意后一键出 2K/4K 定稿。</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-slate-100 text-slate-500 transition hover:bg-slate-200 hover:text-slate-900 disabled:opacity-40"
            aria-label="关闭连续改稿弹窗"
          >
            <X className="h-4 w-4" />
          </button>
        </header>

        <div className="space-y-4 p-5">
          {currentCanvasImage && canvasPreviewUrl ? (
            <button
              type="button"
              onClick={() => void startFromCurrentCanvas()}
              disabled={isSubmitting}
              className="flex w-full items-center gap-3 rounded-2xl border border-blue-200 bg-blue-50/70 p-3 text-left transition hover:border-blue-300 hover:bg-blue-50 disabled:opacity-50"
            >
              <img src={canvasPreviewUrl} alt={currentCanvasLabel} className="h-14 w-20 shrink-0 rounded-xl bg-white object-cover" />
              <div className="min-w-0 flex-1">
                <p className="text-xs font-bold text-blue-700">推荐 · 延续当前画布</p>
                <p className="mt-0.5 truncate text-sm font-black text-slate-900">用「{currentCanvasLabel}」直接开始连续改稿</p>
              </div>
              {isSubmitting ? <Loader2 className="h-4 w-4 shrink-0 animate-spin text-blue-600" /> : <ArrowRight className="h-4 w-4 shrink-0 text-blue-600" />}
            </button>
          ) : null}

          <input
            ref={fileInputRef}
            type="file"
            accept={IMAGE_UPLOAD_ACCEPT}
            className="hidden"
            onChange={event => {
              const file = event.currentTarget.files?.[0];
              if (file) void startFromFile(file);
              event.currentTarget.value = '';
            }}
          />

          <div
            onDragOver={event => {
              event.preventDefault();
              setIsDragging(true);
            }}
            onDragLeave={() => setIsDragging(false)}
            onDrop={event => {
              event.preventDefault();
              setIsDragging(false);
              const file = event.dataTransfer.files?.[0];
              if (file) void startFromFile(file);
            }}
            className={`rounded-2xl border-2 border-dashed p-6 text-center transition ${
              isDragging
                ? 'border-blue-500 bg-blue-50'
                : 'border-slate-200 bg-slate-50/70 hover:border-blue-300 hover:bg-white'
            }`}
          >
            {isSubmitting ? (
              <div className="flex flex-col items-center py-4 text-blue-700">
                <Loader2 className="h-8 w-8 animate-spin" />
                <p className="mt-3 text-sm font-bold">正在上传底图并初始化版本树…</p>
              </div>
            ) : (
              <>
                <ImagePlus className="mx-auto h-9 w-9 text-slate-400" />
                <p className="mt-3 text-sm font-black text-slate-900">上传效果图 / 实拍图 / 截图，立即进入连续改稿</p>
                <p className="mt-1 text-xs text-slate-500">支持拖拽图片、点击选择，或直接按 <kbd className="rounded bg-white px-1.5 py-0.5 font-mono text-[11px] font-bold text-slate-700 shadow-sm">Ctrl+V</kbd> 粘贴剪贴板截图</p>
                <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center gap-2 rounded-xl bg-slate-900 px-4 py-2.5 text-xs font-bold text-white transition hover:bg-slate-800"
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    选择图片开始改稿
                  </button>
                  <span className="inline-flex items-center gap-1 rounded-xl bg-white px-3 py-2 text-[11px] font-semibold text-slate-500 shadow-sm">
                    <ClipboardPaste className="h-3.5 w-3.5 text-blue-600" />
                    支持直接粘贴截图
                  </span>
                </div>
              </>
            )}
          </div>

          {error ? (
            <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2.5 text-xs font-semibold text-rose-700">
              {error}
            </p>
          ) : null}
        </div>
      </div>
    </div>
  );
}
