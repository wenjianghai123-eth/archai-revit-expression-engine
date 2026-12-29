import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LoginPage } from './LoginPage';

describe('LoginPage (WeChat Open Platform + password fallback)', () => {
  it('renders WeChat QR login and password toggle in hybrid mode', () => {
    const html = renderToStaticMarkup(
      React.createElement(LoginPage, {
        isSigningIn: false,
        error: null,
        message: null,
        isAuthConfigured: true,
        authConfig: {
          authMode: 'hybrid',
          wechatEnabled: true,
          wechatMockEnabled: true,
          passwordEnabled: true,
          wechatAppId: 'wx123456',
          wechatRedirectUri: 'https://archai.cn/app',
        },
        onSignIn: async () => undefined,
        onWeChatSignIn: async () => undefined,
        onWeChatMockSignIn: async () => undefined,
      }),
    );

    expect(html).toContain('微信扫码登录');
    expect(html).toContain('账号密码登录');
    expect(html).toContain('使用微信扫码登录');
    expect(html).toContain('开发模式：一键模拟微信扫码登录');
  });

  it('hides password form when running in strict wechat-only mode', () => {
    const html = renderToStaticMarkup(
      React.createElement(LoginPage, {
        isSigningIn: false,
        error: null,
        message: null,
        isAuthConfigured: true,
        authConfig: {
          authMode: 'wechat',
          wechatEnabled: true,
          wechatMockEnabled: false,
          passwordEnabled: false,
          wechatAppId: 'wx123456',
          wechatRedirectUri: 'https://archai.cn/app',
        },
        onSignIn: async () => undefined,
        onWeChatSignIn: async () => undefined,
      }),
    );

    expect(html).toContain('使用微信扫码登录');
    expect(html).not.toContain('账号密码登录');
    expect(html).not.toContain('请输入密码');
  });

  it('renders classic email/password form when WeChat is not enabled', () => {
    const html = renderToStaticMarkup(
      React.createElement(LoginPage, {
        isSigningIn: false,
        error: null,
        message: null,
        isAuthConfigured: true,
        onSignIn: async () => undefined,
      }),
    );

    expect(html).toContain('请输入密码');
    expect(html).not.toContain('使用微信扫码登录');
  });
});
