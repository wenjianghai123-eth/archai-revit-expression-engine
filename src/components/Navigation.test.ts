import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GenerationStep } from '../types';
import { Sidebar, Stepper } from './Navigation';

const currentUser = {
  id: 'user_1',
  email: 'member@example.com',
  name: 'Member User',
  role: 'member' as const,
  status: 'active' as const,
  createdAt: '2026-01-01T00:00:00.000Z',
};

describe('Sidebar account panel and collapsible rail', () => {
  it('shows clean Chinese user identity, credits, and sign out action without raw dev fields', () => {
    const html = renderToStaticMarkup(React.createElement(Sidebar, {
      activeTab: 'home',
      onTabChange: () => undefined,
      onSettingsOpen: () => undefined,
      currentUser,
      creditBalance: { userId: currentUser.id, balance: 88, updatedAt: '2026-01-01T00:00:00.000Z' },
      onSignOut: () => undefined,
    }));

    expect(html).toContain('member@example.com');
    expect(html).toContain('设计师');
    expect(html).not.toContain('role: member');
    expect(html).not.toContain('status: active');
    expect(html).toContain('剩余算力点：88');
    expect(html).toContain('退出登录');
    expect(html).toContain('收起导航栏');
  });

  it('supports compact icon-rail collapsed mode to maximize workspace canvas width', () => {
    const html = renderToStaticMarkup(React.createElement(Sidebar, {
      activeTab: 'generate',
      onTabChange: () => undefined,
      onSettingsOpen: () => undefined,
      currentUser,
      creditBalance: { userId: currentUser.id, balance: 88, updatedAt: '2026-01-01T00:00:00.000Z' },
      onSignOut: () => undefined,
      collapsed: true,
    }));

    expect(html).toContain('data-collapsed="true"');
    expect(html).toContain('w-[76px]');
    expect(html).toContain('展开导航栏');
    expect(html).toContain('88');
  });

  it('shows a friendly credit error without hiding sign out', () => {
    const html = renderToStaticMarkup(React.createElement(Sidebar, {
      activeTab: 'home',
      onTabChange: () => undefined,
      onSettingsOpen: () => undefined,
      currentUser,
      creditError: 'HTTP 500',
      onSignOut: () => undefined,
    }));

    expect(html).toContain('额度读取失败，可继续退出登录');
    expect(html).toContain('退出登录');
    expect(html).not.toContain('HTTP 500');
  });
});

describe('Stepper compact workspace bar', () => {
  it('renders flagship features and direct continuous-edit shortcut in a compact top bar', () => {
    const html = renderToStaticMarkup(React.createElement(Stepper, {
      currentStep: GenerationStep.ModelSnapshotRender,
      onStepChange: () => undefined,
      creditBalance: 66,
      onOpenContinuousEdit: () => undefined,
    }));

    expect(html).toContain('AI 工作台');
    expect(html).toContain('白模快渲');
    expect(html).toContain('画布连续改稿');
    expect(html).toContain('余额：66');
  });
});
