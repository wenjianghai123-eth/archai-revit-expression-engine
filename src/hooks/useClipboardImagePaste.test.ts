import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractImageFileFromClipboardData, useClipboardImagePaste } from './useClipboardImagePaste';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(() => {
  if (root) {
    act(() => root?.unmount());
    root = null;
  }
  container?.remove();
  container = null;
});

function createMockClipboardData({
  items = [],
  files = [],
}: {
  items?: Array<{ kind: string; type: string; getAsFile: () => File | null }>;
  files?: File[];
}): DataTransfer {
  return {
    items: items as unknown as DataTransferItemList,
    files: files as unknown as FileList,
  } as DataTransfer;
}

describe('extractImageFileFromClipboardData', () => {
  it('returns null for text-only clipboard payloads so normal text pasting is untouched', () => {
    const data = createMockClipboardData({
      items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
    });
    expect(extractImageFileFromClipboardData(data)).toBeNull();
  });

  it('extracts an image file from clipboard items and normalizes generic image.png names', () => {
    const rawFile = new File([new Uint8Array([1, 2, 3])], 'image.png', { type: 'image/png' });
    const data = createMockClipboardData({
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => rawFile }],
    });

    const extracted = extractImageFileFromClipboardData(data);
    expect(extracted).toBeInstanceOf(File);
    expect(extracted?.type).toBe('image/png');
    expect(extracted?.name).toMatch(/^剪贴板截图-\d{6}\.png$/u);
  });

  it('falls back to clipboardData.files when items is empty', () => {
    const rawFile = new File([new Uint8Array([9, 8])], 'su-view.webp', { type: 'image/webp' });
    const data = createMockClipboardData({ files: [rawFile] });

    const extracted = extractImageFileFromClipboardData(data);
    expect(extracted?.name).toBe('su-view.webp');
    expect(extracted?.type).toBe('image/webp');
  });
});

describe('useClipboardImagePaste', () => {
  it('invokes onPasteImage and prevents default only when enabled and clipboard contains an image', () => {
    const onPasteImage = vi.fn();
    function Harness({ enabled }: { enabled: boolean }) {
      useClipboardImagePaste({ enabled, onPasteImage });
      return null;
    }

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => root?.render(React.createElement(Harness, { enabled: true })));

    const imageFile = new File([new Uint8Array([1, 2])], 'revit-shot.png', { type: 'image/png' });
    const imageEvent = new Event('paste', { cancelable: true }) as ClipboardEvent;
    Object.defineProperty(imageEvent, 'clipboardData', {
      value: createMockClipboardData({
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => imageFile }],
      }),
    });

    act(() => {
      window.dispatchEvent(imageEvent);
    });
    expect(imageEvent.defaultPrevented).toBe(true);
    expect(onPasteImage).toHaveBeenCalledTimes(1);
    expect(onPasteImage.mock.calls[0]?.[0]?.name).toBe('revit-shot.png');

    const textEvent = new Event('paste', { cancelable: true }) as ClipboardEvent;
    Object.defineProperty(textEvent, 'clipboardData', {
      value: createMockClipboardData({
        items: [{ kind: 'string', type: 'text/plain', getAsFile: () => null }],
      }),
    });
    act(() => {
      window.dispatchEvent(textEvent);
    });
    expect(textEvent.defaultPrevented).toBe(false);
    expect(onPasteImage).toHaveBeenCalledTimes(1);

    act(() => root?.render(React.createElement(Harness, { enabled: false })));
    const disabledEvent = new Event('paste', { cancelable: true }) as ClipboardEvent;
    Object.defineProperty(disabledEvent, 'clipboardData', {
      value: createMockClipboardData({
        items: [{ kind: 'file', type: 'image/png', getAsFile: () => imageFile }],
      }),
    });
    act(() => {
      window.dispatchEvent(disabledEvent);
    });
    expect(disabledEvent.defaultPrevented).toBe(false);
    expect(onPasteImage).toHaveBeenCalledTimes(1);
  });
});
