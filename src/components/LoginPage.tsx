import React, { FormEvent, useEffect, useState } from 'react';
import { KeyRound, Loader2, LogIn, Mail, QrCode, ShieldCheck, Sparkles } from 'lucide-react';
import type { PublicAuthConfig } from '../lib/api';

interface LoginPageProps {
  isSigningIn: boolean;
  error: string | null;
  message: string | null;
  isAuthConfigured: boolean;
  authConfig?: PublicAuthConfig;
  onSignIn: (email: string, password: string) => Promise<void>;
  onWeChatSignIn?: () => Promise<void>;
  onWeChatMockSignIn?: () => Promise<void>;
}

export function LoginPage({
  isSigningIn,
  error,
  message,
  isAuthConfigured,
  authConfig,
  onSignIn,
  onWeChatSignIn,
  onWeChatMockSignIn,
}: LoginPageProps) {
  const wechatEnabled = Boolean(authConfig?.wechatEnabled);
  const wechatMockEnabled = Boolean(authConfig?.wechatMockEnabled);
  const passwordEnabled = authConfig ? authConfig.passwordEnabled : true;

  const [activeMode, setActiveMode] = useState<'wechat' | 'password'>(() => (
    wechatEnabled ? 'wechat' : 'password'
  ));
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');

  useEffect(() => {
    if (wechatEnabled && !passwordEnabled) {
      setActiveMode('wechat');
    } else if (!wechatEnabled && passwordEnabled) {
      setActiveMode('password');
    } else if (wechatEnabled) {
      setActiveMode('wechat');
    }
  }, [passwordEnabled, wechatEnabled]);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!email.trim() || !password || isSigningIn || !isAuthConfigured) return;
    await onSignIn(email.trim(), password);
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-100 px-4 text-slate-900">
      <div className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-6 shadow-xl">
        <div className="mb-5">
          <div className="mb-4 flex h-11 w-11 items-center justify-center rounded-xl bg-teal-600 text-white shadow-sm">
            {activeMode === 'wechat' ? <QrCode className="h-5 w-5" /> : <LogIn className="h-5 w-5" />}
          </div>
          <h1 className="text-xl font-bold text-slate-950">登录烛照AI</h1>
          <p className="mt-1.5 text-sm leading-6 text-slate-500">
            {wechatEnabled
              ? '建筑与室内方案 AI 视觉表达工作台。推荐使用微信扫码登录，首次扫码自动开通设计师账号。'
              : '建筑与室内方案 AI 视觉表达工作台。请使用管理员分配的邮箱和密码登录。'}
          </p>
        </div>

        {wechatEnabled && passwordEnabled ? (
          <div className="mb-5 grid grid-cols-2 gap-1 rounded-xl bg-slate-100 p-1 text-xs font-bold">
            <button
              type="button"
              onClick={() => setActiveMode('wechat')}
              className={`rounded-lg py-2 transition ${
                activeMode === 'wechat'
                  ? 'bg-white text-slate-950 shadow-sm'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              微信扫码登录
            </button>
            <button
              type="button"
              onClick={() => setActiveMode('password')}
              className={`rounded-lg py-2 transition ${
                activeMode === 'password'
                  ? 'bg-white text-slate-950 shadow-sm'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              账号密码登录
            </button>
          </div>
        ) : null}

        {activeMode === 'wechat' && wechatEnabled ? (
          <div className="space-y-4">
            <div className="rounded-xl border border-emerald-100 bg-emerald-50/70 p-4 text-center">
              <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-[#07C160] text-white shadow-md shadow-emerald-600/20">
                <QrCode className="h-7 w-7" />
              </div>
              <p className="text-sm font-bold text-slate-900">微信开放平台安全扫码</p>
              <p className="mt-1 text-xs leading-5 text-slate-600">
                点击下方按钮跳转微信官方二维码页面，使用微信「扫一扫」确认授权即可自动进入工作台。
              </p>
            </div>

            <button
              type="button"
              disabled={isSigningIn || !isAuthConfigured || !onWeChatSignIn}
              onClick={() => { void onWeChatSignIn?.(); }}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#07C160] px-4 py-3 text-sm font-bold text-white shadow-sm transition hover:bg-[#06ad56] disabled:cursor-not-allowed disabled:opacity-60"
            >
              {isSigningIn ? <Loader2 className="h-4 w-4 animate-spin" /> : <QrCode className="h-4 w-4" />}
              {isSigningIn ? '正在连接微信授权...' : '使用微信扫码登录'}
            </button>

            {wechatMockEnabled && onWeChatMockSignIn ? (
              <button
                type="button"
                disabled={isSigningIn || !isAuthConfigured}
                onClick={() => { void onWeChatMockSignIn(); }}
                className="flex w-full items-center justify-center gap-2 rounded-xl border border-emerald-200 bg-white px-4 py-2.5 text-xs font-bold text-emerald-700 transition hover:bg-emerald-50 disabled:cursor-not-allowed disabled:opacity-60"
              >
                <Sparkles className="h-3.5 w-3.5" />
                开发模式：一键模拟微信扫码登录
              </button>
            ) : null}

            <div className="flex items-center justify-center gap-1.5 text-[11px] text-slate-400">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
              <span>通过微信开放平台网站应用 OAuth2 加密鉴权</span>
            </div>
          </div>
        ) : (
          <form className="space-y-4" onSubmit={handleSubmit}>
            <label className="block">
              <span className="mb-2 block text-xs font-bold uppercase tracking-widest text-slate-400">Email</span>
              <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 focus-within:border-blue-400 focus-within:bg-white">
                <Mail className="h-4 w-4 text-slate-400" />
                <input
                  type="email"
                  value={email}
                  onChange={event => setEmail(event.target.value)}
                  placeholder="name@example.com"
                  className="min-w-0 flex-1 bg-transparent text-sm font-medium text-slate-900 outline-none placeholder:text-slate-400"
                  disabled={isSigningIn || !isAuthConfigured}
                  required
                />
              </div>
            </label>

            <label className="block">
              <span className="mb-2 block text-xs font-bold uppercase tracking-widest text-slate-400">Password</span>
              <div className="flex items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 focus-within:border-blue-400 focus-within:bg-white">
                <KeyRound className="h-4 w-4 text-slate-400" />
                <input
                  type="password"
                  value={password}
                  onChange={event => setPassword(event.target.value)}
                  placeholder="请输入密码"
                  className="min-w-0 flex-1 bg-transparent text-sm font-medium text-slate-900 outline-none placeholder:text-slate-400"
                  disabled={isSigningIn || !isAuthConfigured}
                  required
                />
              </div>
            </label>

            <button
              type="submit"
              disabled={isSigningIn || !email.trim() || !password || !isAuthConfigured}
              className="flex w-full items-center justify-center gap-2 rounded-lg bg-blue-600 px-4 py-2.5 text-sm font-bold text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {isSigningIn ? <Loader2 className="h-4 w-4 animate-spin" /> : <LogIn className="h-4 w-4" />}
              {isSigningIn ? '登录中...' : '登录'}
            </button>
          </form>
        )}

        {!isAuthConfigured && (
          <p className="mt-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs leading-5 text-amber-700">
            后端认证服务未配置。生产模式请设置 VITE_API_BASE_URL 指向 Express 后端；设置后必须重新 build / redeploy。
          </p>
        )}

        {message && <p className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs leading-5 text-emerald-700">{message}</p>}
        {error && <p className="mt-4 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs leading-5 text-rose-700">{error}</p>}
      </div>
    </div>
  );
}
