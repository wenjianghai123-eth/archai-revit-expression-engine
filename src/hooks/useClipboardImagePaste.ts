import { useEffect, useRef } from 'react';

interface UseClipboardImagePasteOptions {
  enabled?: boolean;
  onPasteImage: (file: File) => void | Promise<void>;
}

/**
 * Extracts the first image File from a ClipboardEvent's DataTransfer.
 * Returns null when the clipboard only contains text, so normal typing/pasting
 * inside inputs and textareas is never intercepted.
 */
export function extractImageFileFromClipboardData(
  clipboardData: DataTransfer | null | undefined,
): File | null {
  if (!clipboardData) return null;

  const items = Array.from(clipboardData.items || []);
  for (const item of items) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const file = item.getAsFile();
      if (file) return normalizeClipboardImageFile(file);
    }
  }

  const files = Array.from(clipboardData.files || []);
  for (const file of files) {
    if (file.type.startsWith('image/')) {
      return normalizeClipboardImageFile(file);
    }
  }

  return null;
}

function normalizeClipboardImageFile(file: File): File {
  if (file.name && file.name.trim().length > 0 && file.name !== 'image.png') {
    return file;
  }
  const ext = file.type === 'image/jpeg'
    ? 'jpg'
    : file.type === 'image/webp'
      ? 'webp'
      : 'png';
  const stampedName = `剪贴板截图-${formatTimestamp()}.${ext}`;
  try {
    return new File([file], stampedName, { type: file.type || 'image/png', lastModified: Date.now() });
  } catch {
    return file;
  }
}

function formatTimestamp(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${now.getHours()}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

export function useClipboardImagePaste({
  enabled = true,
  onPasteImage,
}: UseClipboardImagePasteOptions): void {
  const callbackRef = useRef(onPasteImage);
  callbackRef.current = onPasteImage;

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return;

    const handlePaste = (event: ClipboardEvent) => {
      const file = extractImageFileFromClipboardData(event.clipboardData);
      if (!file) return;
      event.preventDefault();
      void callbackRef.current(file);
    };

    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [enabled]);
}
