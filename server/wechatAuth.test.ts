import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { hashPassword, verifyPassword } from './passwordHash';
import {
  buildWeChatQrConnectUrl,
  exchangeWeChatCodeForIdentity,
  readPublicAuthConfig,
  signWeChatState,
  verifyWeChatState,
} from './wechatAuth';

const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
});

describe('passwordHash (scrypt standalone password auth)', () => {
  it('hashes and verifies passwords safely without plaintext storage', () => {
    const hash = hashPassword('ArchAI@2026!');
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(hash).not.toContain('ArchAI@2026!');
    expect(verifyPassword('ArchAI@2026!', hash)).toBe(true);
    expect(verifyPassword('wrong-password', hash)).toBe(false);
    expect(verifyPassword('ArchAI@2026!', 'invalid-hash-format')).toBe(false);
  });
});

describe('WeChat Open Platform Website App OAuth2 helpers', () => {
  it('signs and verifies CSRF state tokens and rejects tampered tokens', () => {
    const state = signWeChatState('/app');
    expect(verifyWeChatState(state)).toEqual({ valid: true, redirectTo: '/app' });
    expect(verifyWeChatState(`${state}tampered`)).toEqual({ valid: false });
    expect(verifyWeChatState('')).toEqual({ valid: false });
  });

  it('builds official WeChat Open Platform qrconnect URL with snsapi_login scope', () => {
    const url = buildWeChatQrConnectUrl({
      appId: 'wx123456',
      redirectUri: 'https://archai.example.cn/app',
      state: 'state_token_1',
    });

    expect(url).toContain('https://open.weixin.qq.com/connect/qrconnect?');
    expect(url).toContain('appid=wx123456');
    expect(url).toContain('redirect_uri=https%3A%2F%2Farchai.example.cn%2Fapp');
    expect(url).toContain('scope=snsapi_login');
    expect(url).toContain('state=state_token_1');
    expect(url.endsWith('#wechat_redirect')).toBe(true);
  });

  it('exchanges code for WeChat identity and upgrades http avatar URL to https', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: 'wx_access_token_1',
            openid: 'wx_openid_abc',
            unionid: 'wx_unionid_xyz',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            openid: 'wx_openid_abc',
            unionid: 'wx_unionid_xyz',
            nickname: '林建筑师',
            headimgurl: 'http://thirdwx.qlogo.cn/mmopen/avatar.jpg',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );

    const identity = await exchangeWeChatCodeForIdentity('oauth_code_123', {
      config: {
        appId: 'wx123456',
        appSecret: 'secret_abc',
        redirectUri: 'https://archai.example.cn/app',
        mockEnabled: false,
      },
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(identity).toEqual({
      openId: 'wx_openid_abc',
      unionId: 'wx_unionid_xyz',
      nickname: '林建筑师',
      avatarUrl: 'https://thirdwx.qlogo.cn/mmopen/avatar.jpg',
    });
  });

  it('reports public auth config accurately across hybrid and wechat modes', () => {
    const hybrid = readPublicAuthConfig({
      NODE_ENV: 'production',
      AUTH_MODE: 'hybrid',
      WECHAT_OPEN_APP_ID: 'wx_app_1',
      WECHAT_OPEN_APP_SECRET: 'wx_sec_1',
      WECHAT_OPEN_REDIRECT_URI: 'https://archai.cn/app',
    });
    expect(hybrid.wechatEnabled).toBe(true);
    expect(hybrid.passwordEnabled).toBe(true);
    expect(hybrid.wechatMockEnabled).toBe(false);

    const pureWeChat = readPublicAuthConfig({
      NODE_ENV: 'production',
      AUTH_MODE: 'wechat',
      WECHAT_OPEN_APP_ID: 'wx_app_1',
      WECHAT_OPEN_APP_SECRET: 'wx_sec_1',
      WECHAT_OPEN_REDIRECT_URI: 'https://archai.cn/app',
    });
    expect(pureWeChat.wechatEnabled).toBe(true);
    expect(pureWeChat.passwordEnabled).toBe(false);
  });
});

describe('WeChat OAuth2 & standalone password Express endpoints', () => {
  it('supports WeChat mock login with auto-signup, welcome credits, idempotent re-login, and local hybrid password login', async () => {
    process.env.NODE_ENV = 'test';
    process.env.AUTH_MODE = 'hybrid';
    process.env.DATA_BACKEND = 'json';
    process.env.WECHAT_AUTH_MOCK = 'true';
    process.env.DEFAULT_INITIAL_CREDITS = '120';

    const { app } = await import('./index');
    const { createUserProfile, getCreditBalance } = await import('./storage');

    // 1. 公开认证配置
    const configRes = await request(app).get('/api/auth/config');
    expect(configRes.status).toBe(200);
    expect(configRes.body.data.wechatEnabled).toBe(true);
    expect(configRes.body.data.wechatMockEnabled).toBe(true);
    expect(configRes.body.data.passwordEnabled).toBe(true);

    // 2. 获取微信扫码登录地址和签名 state
    const urlRes = await request(app).get('/api/auth/wechat/url?redirectTo=/app');
    expect(urlRes.status).toBe(200);
    expect(urlRes.body.data.state).toBeTruthy();

    // 3. 首次微信扫码回调 -> 自动建号 + 发放初始积分
    const uniqueMockCode = `mock_arch_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const firstCallback = await request(app)
      .post('/api/auth/wechat/callback')
      .send({ code: uniqueMockCode, state: urlRes.body.data.state });
    expect(firstCallback.status).toBe(200);
    expect(firstCallback.body.data.isNewUser).toBe(true);
    expect(firstCallback.body.data.accessToken).toBeTruthy();
    expect(firstCallback.body.data.user.passwordHash).toBeUndefined();

    const wxUserId = firstCallback.body.data.user.id;
    const balanceAfterFirst = await getCreditBalance(wxUserId);
    expect(balanceAfterFirst.balance).toBe(120);

    // 用返回的 Bearer JWT 访问 /api/me
    const meRes = await request(app)
      .get('/api/me')
      .set('Authorization', `Bearer ${firstCallback.body.data.accessToken}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.data.user.id).toBe(wxUserId);

    // 4. 同一微信用户二次扫码 -> 复用原账号且不重复送点
    const secondUrlRes = await request(app).get('/api/auth/wechat/url');
    const secondCallback = await request(app)
      .post('/api/auth/wechat/callback')
      .send({ code: uniqueMockCode, state: secondUrlRes.body.data.state });
    expect(secondCallback.status).toBe(200);
    expect(secondCallback.body.data.isNewUser).toBe(false);
    expect(secondCallback.body.data.user.id).toBe(wxUserId);
    expect((await getCreditBalance(wxUserId)).balance).toBe(120);

    // 5. 本地管理员 scrypt 密码兜底登录（无需 Supabase Auth）
    const adminEmail = `cn_admin_${Date.now()}@archai.cn`;
    await createUserProfile({
      id: `admin_test_${Date.now()}`,
      email: adminEmail,
      name: '国内管理员',
      passwordHash: hashPassword('StrongPass#2026'),
      role: 'admin',
      status: 'active',
    });

    const badPassRes = await request(app)
      .post('/api/auth/login')
      .send({ email: adminEmail, password: 'WrongPassword' });
    expect(badPassRes.status).toBe(401);

    const goodPassRes = await request(app)
      .post('/api/auth/login')
      .send({ email: adminEmail, password: 'StrongPass#2026' });
    expect(goodPassRes.status).toBe(200);
    expect(goodPassRes.body.data.user.email).toBe(adminEmail);
    expect(goodPassRes.body.data.user.passwordHash).toBeUndefined();
    expect(goodPassRes.body.data.accessToken).toBeTruthy();
  });
});
