import { useCallback, useEffect, useState } from 'react';
import {
  AuthUser,
  completeWeChatLogin,
  getAuthConfig,
  getCurrentUser,
  getWeChatLoginUrl,
  loginWithPassword,
  type PublicAuthConfig,
} from '../lib/api';
import { clearAuthSession, getAccessToken, readStoredAuthUser, saveAuthSession } from '../lib/authToken';
import { getConfiguredApiBaseUrl } from '../lib/apiBaseUrl';

const DEFAULT_AUTH_CONFIG: PublicAuthConfig = {
  authMode: 'hybrid',
  wechatEnabled: false,
  wechatMockEnabled: false,
  passwordEnabled: true,
  wechatAppId: null,
  wechatRedirectUri: null,
};

export function useCurrentUser() {
  const [user, setUser] = useState<AuthUser | null>(() => readStoredAuthUser());
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isSigningIn, setIsSigningIn] = useState(false);
  const [authMessage, setAuthMessage] = useState<string | null>(null);
  const [authConfig, setAuthConfig] = useState<PublicAuthConfig>(DEFAULT_AUTH_CONFIG);

  const loadAuthConfig = useCallback(async () => {
    try {
      const config = await getAuthConfig();
      setAuthConfig(config);
    } catch {
      setAuthConfig(DEFAULT_AUTH_CONFIG);
    }
  }, []);

  const refresh = useCallback(async () => {
    setIsLoading(true);
    setError(null);

    // 优先检测微信开放平台 OAuth2 扫码回调参数 (?code=...&state=...)
    if (typeof window !== 'undefined') {
      const params = new URLSearchParams(window.location.search);
      const code = params.get('code')?.trim();
      const state = params.get('state')?.trim();
      if (code && state) {
        setIsSigningIn(true);
        setAuthMessage('正在验证微信扫码授权，请稍候...');
        try {
          const login = await completeWeChatLogin({ code, state });
          saveAuthSession(login.accessToken, login.user);
          const currentUser = await getCurrentUser(login.accessToken);
          saveAuthSession(login.accessToken, currentUser);
          setUser(currentUser);
          setAuthMessage(login.isNewUser ? '微信首次登录成功，已自动开通设计师账号并赠送体验算力点。' : null);

          // 立即清理地址栏中的一次性授权 code/state，防止刷新重复兑换
          params.delete('code');
          params.delete('state');
          const nextSearch = params.toString();
          const targetPath = window.location.pathname === '/auth/wechat/callback'
            ? (login.redirectTo || '/app')
            : window.location.pathname;
          window.history.replaceState({}, '', `${targetPath}${nextSearch ? `?${nextSearch}` : ''}`);
          setIsSigningIn(false);
          setIsLoading(false);
          return;
        } catch (err) {
          setUser(null);
          setAuthMessage(null);
          setError(readAuthErrorMessage(err, '微信扫码登录失败，请重新扫码。'));
          params.delete('code');
          params.delete('state');
          const nextSearch = params.toString();
          const fallbackPath = window.location.pathname === '/auth/wechat/callback' ? '/app' : window.location.pathname;
          window.history.replaceState({}, '', `${fallbackPath}${nextSearch ? `?${nextSearch}` : ''}`);
          setIsSigningIn(false);
          setIsLoading(false);
          return;
        }
      }
    }

    const accessToken = getAccessToken();
    if (!accessToken) {
      setUser(null);
      setIsLoading(false);
      return;
    }

    try {
      if (import.meta.env.DEV) {
        console.debug('[auth] verify /api/me', {
          hasToken: Boolean(accessToken),
        });
      }
      const currentUser = await getCurrentUser(accessToken);
      setUser(currentUser);
      saveAuthSession(accessToken, currentUser);
    } catch (err) {
      setUser(null);
      if (isInvalidTokenError(err)) {
        clearAuthSession();
      }
      setError(readAuthErrorMessage(err, '无法读取当前用户。'));
    } finally {
      setIsLoading(false);
    }
  }, []);

  const signInWithEmail = useCallback(async (email: string, password: string) => {
    setIsSigningIn(true);
    setIsLoading(true);
    setError(null);
    setAuthMessage(null);

    try {
      const login = await loginWithPassword({ email, password });

      if (import.meta.env.DEV) {
        console.debug('[auth] login success', {
          hasUser: Boolean(login.user),
          hasAccessToken: Boolean(login.accessToken),
          userId: login.user?.id,
        });
      }

      saveAuthSession(login.accessToken, login.user);
      const currentUser = await getCurrentUser(login.accessToken);
      saveAuthSession(login.accessToken, currentUser);
      setUser(currentUser);
      setAuthMessage(null);
    } catch (err) {
      setUser(null);
      setError(readAuthErrorMessage(err, '账号或密码错误'));
    } finally {
      setIsSigningIn(false);
      setIsLoading(false);
    }
  }, []);

  const startWeChatLogin = useCallback(async () => {
    setIsSigningIn(true);
    setError(null);
    setAuthMessage('正在跳转微信安全扫码登录...');
    try {
      const targetPath = typeof window !== 'undefined' && window.location.pathname.startsWith('/admin')
        ? '/admin'
        : '/app';
      const result = await getWeChatLoginUrl(targetPath);
      if (typeof window !== 'undefined') {
        window.location.href = result.authorizeUrl;
      }
    } catch (err) {
      setAuthMessage(null);
      setError(readAuthErrorMessage(err, '无法启动微信扫码登录，请检查微信开放平台配置。'));
      setIsSigningIn(false);
    }
  }, []);

  const signInWithWeChatMock = useCallback(async () => {
    setIsSigningIn(true);
    setIsLoading(true);
    setError(null);
    setAuthMessage('正在执行本地模拟微信扫码登录...');
    try {
      const { state } = await getWeChatLoginUrl('/app');
      const login = await completeWeChatLogin({ code: 'mock_designer', state });
      saveAuthSession(login.accessToken, login.user);
      const currentUser = await getCurrentUser(login.accessToken);
      saveAuthSession(login.accessToken, currentUser);
      setUser(currentUser);
      setAuthMessage(null);
    } catch (err) {
      setUser(null);
      setAuthMessage(null);
      setError(readAuthErrorMessage(err, '本地模拟微信登录失败。'));
    } finally {
      setIsSigningIn(false);
      setIsLoading(false);
    }
  }, []);

  const signOut = useCallback(async () => {
    clearAuthSession();
    setUser(null);
    setAuthMessage(null);
    setIsLoading(false);
  }, []);

  useEffect(() => {
    void loadAuthConfig();
    void refresh();
  }, [loadAuthConfig, refresh]);

  return {
    user,
    isLoading,
    error,
    isSigningIn,
    authMessage,
    authConfig,
    isAuthConfigured: isAuthConfigured(),
    refresh,
    signInWithEmail,
    startWeChatLogin,
    signInWithWeChatMock,
    signOut,
  };
}

function isAuthConfigured(): boolean {
  return Boolean(getConfiguredApiBaseUrl() || typeof window !== 'undefined');
}

function isInvalidTokenError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error || '');
  return /登录已过期|登录状态已失效|AUTH_INVALID|TOKEN_EXPIRED|expired|invalid token/iu.test(message);
}

function readAuthErrorMessage(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : String(error || '');
  if (/AUTH_LOGIN_FAILED|账号或密码错误|invalid login credentials|invalid email or password|email not confirmed|invalid credentials/iu.test(message)) {
    return '账号或密码错误';
  }
  if (/WECHAT_STATE_INVALID/iu.test(message)) {
    return '微信扫码登录状态已过期，请重新扫码。';
  }
  if (/WECHAT_AUTH_NOT_CONFIGURED/iu.test(message)) {
    return '微信开放平台网站应用参数尚未配置完成，请管理员先填写 AppID / AppSecret / 回调地址。';
  }
  if (/API_ROUTE_NOT_FOUND|接口地址不存在/iu.test(message)) {
    return '接口地址不存在，请检查前后端 API 路径或后端部署配置。';
  }
  if (/AUTH_INVALID|JWT|expired|invalid token|TOKEN_EXPIRED/iu.test(message)) {
    return '登录状态已失效，请重新登录。';
  }
  if (/AUTH_REQUIRED|Authentication is required/iu.test(message)) {
    return getAccessToken()
      ? '登录凭证未被后端识别，请检查认证配置。'
      : '请先登录。';
  }
  if (/AUTH_PROFILE_REQUIRED/iu.test(message)) {
    return '账号尚未由管理员激活，请联系管理员。';
  }
  if (/AUTH_USER_DISABLED/iu.test(message)) {
    return '账号已停用，请联系管理员。';
  }
  if (/后端服务暂不可用|VITE_API_BASE_URL/iu.test(message)) {
    return '后端认证服务暂不可用，请确认 Express 服务已启动，并检查部署环境变量。';
  }
  return message.trim() || fallback;
}
