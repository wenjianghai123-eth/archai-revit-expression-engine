import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import type { JwtPayload } from 'jsonwebtoken';
import type jsonwebtoken from 'jsonwebtoken';
import { readAuthMode, readJwtSecret } from './auth';

const require = createRequire(import.meta.url);
const jwt = require('jsonwebtoken') as typeof jsonwebtoken;

const WECHAT_QRCONNECT_URL = 'https://open.weixin.qq.com/connect/qrconnect';
const WECHAT_ACCESS_TOKEN_URL = 'https://api.weixin.qq.com/sns/oauth2/access_token';
const WECHAT_USERINFO_URL = 'https://api.weixin.qq.com/sns/userinfo';
const WECHAT_STATE_PURPOSE = 'wechat_open_oauth_state';

export interface WeChatOpenConfig {
  appId: string;
  appSecret: string;
  redirectUri: string;
  mockEnabled: boolean;
}

export interface WeChatIdentity {
  openId: string;
  unionId: string | null;
  nickname: string;
  avatarUrl: string | null;
}

export interface PublicAuthConfig {
  authMode: string;
  wechatEnabled: boolean;
  wechatMockEnabled: boolean;
  passwordEnabled: boolean;
  wechatAppId: string | null;
  wechatRedirectUri: string | null;
}

interface WeChatStatePayload extends JwtPayload {
  purpose: typeof WECHAT_STATE_PURPOSE;
  nonce: string;
  redirectTo?: string;
}

export function readWeChatOpenConfig(env: NodeJS.ProcessEnv = process.env): WeChatOpenConfig {
  const appId = (env.WECHAT_OPEN_APP_ID || '').trim();
  const appSecret = (env.WECHAT_OPEN_APP_SECRET || '').trim();
  const redirectUri = (env.WECHAT_OPEN_REDIRECT_URI || '').trim();
  const rawMock = (env.WECHAT_AUTH_MOCK || '').trim().toLowerCase();
  const mockEnabled = env.NODE_ENV !== 'production' && (rawMock === 'true' || rawMock === '1');

  return {
    appId,
    appSecret,
    redirectUri,
    mockEnabled,
  };
}

export function isWeChatOpenConfigured(config: WeChatOpenConfig = readWeChatOpenConfig()): boolean {
  return Boolean(config.appId && config.appSecret && config.redirectUri);
}

export function readPublicAuthConfig(env: NodeJS.ProcessEnv = process.env): PublicAuthConfig {
  const authMode = (env.AUTH_MODE || (env === process.env ? readAuthMode() : null) || 'dev').trim();
  const wx = readWeChatOpenConfig(env);
  const modeSupportsWeChat = authMode === 'wechat' || authMode === 'hybrid';
  const wechatConfigured = isWeChatOpenConfigured(wx);
  const wechatEnabled = modeSupportsWeChat && (wechatConfigured || wx.mockEnabled);
  const allowPasswordFlag = (env.ALLOW_PASSWORD_LOGIN || '').trim().toLowerCase();
  const passwordEnabled = authMode !== 'wechat' || allowPasswordFlag === 'true' || allowPasswordFlag === '1';

  return {
    authMode,
    wechatEnabled,
    wechatMockEnabled: modeSupportsWeChat && wx.mockEnabled,
    passwordEnabled,
    wechatAppId: wechatConfigured ? wx.appId : null,
    wechatRedirectUri: wechatConfigured ? wx.redirectUri : null,
  };
}

export function signWeChatState(redirectTo?: string): string {
  const payload: Omit<WeChatStatePayload, 'iat' | 'exp'> = {
    purpose: WECHAT_STATE_PURPOSE,
    nonce: randomBytes(12).toString('hex'),
    ...(redirectTo ? { redirectTo } : {}),
  };
  return jwt.sign(payload, readJwtSecret(), { expiresIn: '10m' });
}

export function verifyWeChatState(state: string): { valid: true; redirectTo?: string } | { valid: false } {
  const trimmed = state.trim();
  if (!trimmed) return { valid: false };
  try {
    const decoded = jwt.verify(trimmed, readJwtSecret());
    if (
      typeof decoded === 'string'
      || decoded.purpose !== WECHAT_STATE_PURPOSE
      || typeof decoded.nonce !== 'string'
    ) {
      return { valid: false };
    }
    return {
      valid: true,
      redirectTo: typeof decoded.redirectTo === 'string' ? decoded.redirectTo : undefined,
    };
  } catch {
    return { valid: false };
  }
}

export function buildWeChatQrConnectUrl(input: {
  appId: string;
  redirectUri: string;
  state: string;
}): string {
  const params = new URLSearchParams({
    appid: input.appId,
    redirect_uri: input.redirectUri,
    response_type: 'code',
    scope: 'snsapi_login',
    state: input.state,
  });
  return `${WECHAT_QRCONNECT_URL}?${params.toString()}#wechat_redirect`;
}

export async function exchangeWeChatCodeForIdentity(
  code: string,
  options: {
    config?: WeChatOpenConfig;
    fetchImpl?: typeof fetch;
  } = {},
): Promise<WeChatIdentity> {
  const normalizedCode = code.trim();
  if (!normalizedCode) {
    throw new Error('缺少微信授权 code，请重新扫码登录。');
  }

  const config = options.config ?? readWeChatOpenConfig();
  if (config.mockEnabled && normalizedCode.startsWith('mock_')) {
    const suffix = normalizedCode.replace(/^mock_/u, '').replace(/[^a-zA-Z0-9_-]+/gu, '') || 'designer';
    return {
      openId: `mock_wx_openid_${suffix}`,
      unionId: `mock_wx_unionid_${suffix}`,
      nickname: suffix === 'designer' ? '微信测试设计师' : `微信用户_${suffix.slice(0, 8)}`,
      avatarUrl: null,
    };
  }

  if (!isWeChatOpenConfigured(config)) {
    throw new Error('微信开放平台网站应用尚未配置完成（缺少 WECHAT_OPEN_APP_ID / WECHAT_OPEN_APP_SECRET / WECHAT_OPEN_REDIRECT_URI）。');
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const tokenParams = new URLSearchParams({
    appid: config.appId,
    secret: config.appSecret,
    code: normalizedCode,
    grant_type: 'authorization_code',
  });
  const tokenResponse = await fetchImpl(`${WECHAT_ACCESS_TOKEN_URL}?${tokenParams.toString()}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  if (!tokenResponse.ok) {
    throw new Error(`微信授权服务响应异常（HTTP ${tokenResponse.status}），请稍后重试。`);
  }

  const tokenData = await tokenResponse.json() as {
    access_token?: string;
    openid?: string;
    unionid?: string;
    errcode?: number;
    errmsg?: string;
  };
  if (tokenData.errcode || !tokenData.access_token || !tokenData.openid) {
    throw new Error(
      `微信授权失败${tokenData.errcode ? `（errcode=${tokenData.errcode}）` : ''}：${tokenData.errmsg || '授权码已过期或无效，请重新扫码。'}`,
    );
  }

  let nickname = '微信设计师';
  let avatarUrl: string | null = null;
  let unionId: string | null = tokenData.unionid?.trim() || null;

  try {
    const userInfoParams = new URLSearchParams({
      access_token: tokenData.access_token,
      openid: tokenData.openid,
      lang: 'zh_CN',
    });
    const userInfoResponse = await fetchImpl(`${WECHAT_USERINFO_URL}?${userInfoParams.toString()}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
    });
    if (userInfoResponse.ok) {
      const userInfo = await userInfoResponse.json() as {
        nickname?: string;
        headimgurl?: string;
        unionid?: string;
        errcode?: number;
      };
      if (!userInfo.errcode) {
        if (userInfo.nickname?.trim()) {
          nickname = userInfo.nickname.trim();
        }
        if (userInfo.headimgurl?.trim()) {
          avatarUrl = userInfo.headimgurl.trim().replace(/^http:\/\//iu, 'https://');
        }
        if (userInfo.unionid?.trim()) {
          unionId = userInfo.unionid.trim();
        }
      }
    }
  } catch (error) {
    console.warn('[wechat-auth] failed to load userinfo, falling back to openid', {
      message: error instanceof Error ? error.message : String(error),
    });
  }

  return {
    openId: tokenData.openid.trim(),
    unionId,
    nickname,
    avatarUrl,
  };
}
