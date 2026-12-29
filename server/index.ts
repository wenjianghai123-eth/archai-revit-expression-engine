import 'dotenv/config';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { NextFunction, Request, Response } from 'express';
import { attachAuthUser, devAuthUser, getRequiredCurrentUser, readAuthMode, requireAuth, signAuthToken, toPublicUserProfile } from './auth';
import { hashPassword, verifyPassword } from './passwordHash';
import {
  buildWeChatQrConnectUrl,
  exchangeWeChatCodeForIdentity,
  isWeChatOpenConfigured,
  readPublicAuthConfig,
  readWeChatOpenConfig,
  signWeChatState,
  verifyWeChatState,
} from './wechatAuth';
import { createStoredFilename, fileStorageProvider, uploadsDir } from './fileStorage';
import {
  adjustCredits,
  AdminDashboard,
  createGenerationRecord,
  createGenerationJob,
  createImageAsset,
  createPromptTemplate,
  createModelAsset,
  createProject,
  createShareFeedback,
  createUserProfile,
  createGenerationResult,
  createShareLink,
  listProjectShareLinks,
  listShareFeedback,
  deleteModelAsset,
  ensureAppDatabase,
  CreditBalance,
  CreditTransaction,
  GenerationJob,
  GenerationRecord,
  getFloorPlanRegionSet,
  getImageAsset,
  getAdminDashboard,
  getPromptTemplate,
  getShareLinkByToken,
  getCreditBalance,
  getCreditTransactionByReference,
  getUserProfile,
  getUserProfileByEmail,
  getUserProfileByWeChat,
  ImageAsset,
  listFloorPlanRegionMaterials,
  listPromptTemplates,
  getModelAsset,
  getProject,
  listModelAssets,
  listRunnableGenerationJobs,
  listProjectGenerations,
  ModelAsset,
  listProjects,
  listCreditTransactions,
  listUserProfiles,
  Project,
  revokeShareLink,
  ShareFeedback,
  ShareFeedbackDecision,
  ShareLink,
  softDeleteProject,
  deletePromptTemplate,
  updateProject,
  updateUserProfile,
  UserProfile,
} from './storage';
import {
  ApiError,
  ApiResponse,
  apiError,
  apiOk,
  applySecurityHeaders,
  attachRequestContext,
  configureCors,
  createErrorHandler,
  requireAdmin,
  sanitizeLogText,
} from './http';
import { buildSystemHealthReport, checkRuntimeSchemaHealth } from './schemaHealth';
import {
  getDefaultModelMimeType,
  getImageExtension,
  getModelFileType,
  isAllowedModelMimeType,
  readMultipartFile,
  readMultipartImage,
  sniffModelFile,
} from './upload';
import {
  DEFAULT_IMAGE_GENERATION_MODEL,
  DEFAULT_IMAGE_GENERATION_PROVIDER,
  generateWithFallbackResponse,
  getGenerationProviderName,
  getSelectableGenerationProviders,
  isLegacyGenerationEndpointEnabled,
  restorePendingGenerationJobs,
} from './generationService';
import { defaultPlanColorizeStyleId, maxPlanColorizeBatchCount, resolvePlanColorizeStyles } from '../src/constants/planColorizeStyles';
import { findFloorplanColorTemplate, resolveFloorplanBatchCount, resolveFloorplanVariantPlans, readFloorplanVariantFocus, readFloorplanVariantType } from '../src/constants/floorplanVariants';
import { designVariantVariableKeys, isDesignVariantVariableKey, readDesignVariantDiversity } from '../src/utils/designVariantMatrix';
import {
  assignDesignVariantStylePresets,
  designVariantQualityPreset,
  isDesignVariantStylePresetId,
  readDesignVariantCount,
} from '../src/constants/designVariantStylePresets';
import { normalizeReplacementTarget, resolveReplacementTargetFromConfig } from '../src/utils/materialReplacementTarget';
import { createAssetsRouter } from './routes/assets';
import { createEditSessionsRouter } from './routes/editSessions';
import { createFloorPlanRouter } from './routes/floorPlan';
import { createImageRouter } from './routes/image';
import { createGenerationJobsRouter } from './routes/generationJobs';
import { authenticateSupabasePassword, createSupabaseAuthUser, getSupabaseAdminClient, resetSupabaseAuthUserPassword, updateSupabaseAuthUserMetadata } from './supabaseAdmin';
import { getModelConversionConfig } from './modelConversionService';
import { getModelOptimizationConfig } from './modelOptimizationService';
import { polishPromptText, PromptPolishRequest, PromptPolishResult } from './promptPolishService';
import {
  isImagePolishMaterializationMode,
  normalizeImagePolishAspectRatio,
  resolveImagePolishPrompts,
} from './prompts/imagePolishPrompt';
import { compileFloorPlanMaterialPrompt, readFloorPlanMaterialPromptInput } from './prompts/floorPlanMaterialPrompt';

export const app = express();
const port = Number(process.env.PORT || 8787);
const version = '0.1.0';
const maxImageMb = Number(process.env.MAX_IMAGE_MB || 10);
const maxModelMb = Number(process.env.MAX_MODEL_MB || 500);
const jsonLimit = `${Math.max(maxImageMb * 3, 15)}mb`;
const generationJobRateLimitPerMinute = Number(process.env.GENERATION_JOB_RATE_LIMIT_PER_MINUTE || 10);
const serverDir = path.dirname(fileURLToPath(import.meta.url));
const distDir = path.resolve(serverDir, '..', 'dist');
const distIndexPath = path.join(distDir, 'index.html');
const autoProjectCreateLocks = new Map<string, Promise<Project>>();

const modelConversionConfig = getModelConversionConfig();
const modelOptimizationConfig = getModelOptimizationConfig();
console.info('Model processing configuration', {
  MODEL_CONVERSION_ENABLED: process.env.MODEL_CONVERSION_ENABLED,
  MODEL_CONVERSION_ENABLED_RESOLVED: modelConversionConfig.enabled,
  MODEL_OPTIMIZATION_ENABLED: process.env.MODEL_OPTIMIZATION_ENABLED ?? process.env.ENABLE_MODEL_OPTIMIZATION,
  MODEL_OPTIMIZATION_ENABLED_RESOLVED: modelOptimizationConfig.enabled,
  BLENDER_BIN: modelConversionConfig.blenderBin,
  MODEL_CONVERSION_TIMEOUT_MS: modelConversionConfig.timeoutMs,
});
logSupabaseProjectRef();

interface GenerateRequestBody {
  inputImageDataUrl: string;
  materialImageDataUrl?: string;
  maskImageDataUrl?: string;
  prompt: string;
  config: Record<string, unknown>;
}

type MaskMode = 'asset-mask' | 'full-image';

interface PublicShareFeedback {
  id: string;
  generationId: string;
  resultId: string | null;
  reviewerName: string;
  decision: ShareFeedbackDecision;
  comment: string;
  createdAt: string;
}

interface PublicSharePayload {
  link: {
    permission: ShareLink['permission'];
    expiresAt: string;
    createdAt: string;
  };
  project: {
    name: string;
    description: string;
  };
  generations: PublicGenerationRecord[];
  feedback: PublicShareFeedback[];
}

interface PublicGenerationRecord {
  id: string;
  mode: GenerationRecord['mode'];
  step?: GenerationRecord['step'];
  prompt: string;
  inputImageUrl: string | null;
  inputImageDataPreview: string | null;
  outputImageUrl: string | null;
  outputImageDataPreview: string | null;
  createdAt: string;
  results: PublicGenerationResult[];
}

interface PublicGenerationResult {
  id: string;
  imageUrl: string;
  isSelected: boolean;
  isFavorite: boolean;
  createdAt: string;
}

type LoginPayload = { user: UserProfile; accessToken: string; tokenType: 'Bearer' };
type LoginApiResponse = ApiResponse<LoginPayload> | ({ ok: true; data: LoginPayload } & LoginPayload);
type CreditBalancePayload = { balance: number; creditBalance: CreditBalance };
type CreditBalanceApiResponse = ApiResponse<CreditBalancePayload> | ({ ok: true; data: CreditBalancePayload; balance: number });
type CreditBalanceRow = { user_id: string; balance: number; updated_at: string };

const queuedGenerationJobIds: string[] = [];
let isGenerationWorkerRunning = false;

const loginHandler = async (
  req: Request,
  res: Response<LoginApiResponse>,
  next: NextFunction,
) => {
  try {
    const body = validateLoginBody(req.body);
    if (body.ok === false) {
      res.status(400).json(apiError(body.error.message, body.error.code));
      return;
    }

    const authMode = readAuthMode();
    const publicAuthConfig = readPublicAuthConfig();
    if (!publicAuthConfig.passwordEnabled) {
      res.status(403).json(apiError('当前仅支持微信扫码登录。', 'AUTH_PASSWORD_DISABLED'));
      return;
    }

    let user: UserProfile | null = null;
    if (authMode === 'dev') {
      user = {
        ...devAuthUser,
        updatedAt: devAuthUser.createdAt,
      };
    } else if (authMode === 'supabase') {
      const authUser = await authenticateSupabasePassword(body.value.email, body.value.password);
      const profileResult = await findOrCreateLoginProfile(authUser);
      user = profileResult.profile;
      logLoginProfileCheck(user, { authUserId: authUser.id, created: profileResult.created });
    } else {
      const profile = await getUserProfileByEmail(body.value.email);
      if (!profile || !verifyPassword(body.value.password, profile.passwordHash)) {
        res.status(401).json(apiError('账号或密码错误', 'AUTH_LOGIN_FAILED'));
        return;
      }
      user = profile;
      logLoginProfileCheck(user, { created: false });
    }

    if (user.status === 'disabled') {
      res.status(403).json(apiError('账号已停用，请联系管理员。', 'AUTH_USER_DISABLED'));
      return;
    }

    const publicUser = toPublicUserProfile(user);
    const accessToken = signAuthToken(publicUser);
    const payload: LoginPayload = { user: publicUser, accessToken, tokenType: 'Bearer' };
    res.json({
      ok: true,
      data: payload,
      ...payload,
    });
  } catch (error) {
    if (error instanceof Error && /账号或密码错误|Invalid login credentials|invalid/i.test(error.message)) {
      res.status(401).json(apiError('账号或密码错误', 'AUTH_LOGIN_FAILED'));
      return;
    }
    next(error);
  }
};

const authConfigHandler = (_req: Request, res: Response) => {
  setNoStoreHeaders(res);
  res.json(apiOk(readPublicAuthConfig()));
};

const wechatAuthUrlHandler = (req: Request, res: Response) => {
  setNoStoreHeaders(res);
  const authMode = readAuthMode();
  if (authMode !== 'wechat' && authMode !== 'hybrid') {
    res.status(400).json(apiError('当前服务未启用微信扫码登录模式。', 'WECHAT_AUTH_DISABLED'));
    return;
  }

  const wxConfig = readWeChatOpenConfig();
  const redirectTo = typeof req.query.redirectTo === 'string' && req.query.redirectTo.startsWith('/')
    ? req.query.redirectTo
    : '/app';
  const state = signWeChatState(redirectTo);

  if (isWeChatOpenConfigured(wxConfig)) {
    const authorizeUrl = buildWeChatQrConnectUrl({
      appId: wxConfig.appId,
      redirectUri: wxConfig.redirectUri,
      state,
    });
    res.json(apiOk({
      authorizeUrl,
      state,
      appId: wxConfig.appId,
      redirectUri: wxConfig.redirectUri,
      mockEnabled: wxConfig.mockEnabled,
    }));
    return;
  }

  if (wxConfig.mockEnabled) {
    const mockCode = `mock_designer`;
    const mockAuthorizeUrl = `/app?code=${encodeURIComponent(mockCode)}&state=${encodeURIComponent(state)}`;
    res.json(apiOk({
      authorizeUrl: mockAuthorizeUrl,
      state,
      appId: 'mock_wechat_open_appid',
      redirectUri: '/app',
      mockEnabled: true,
    }));
    return;
  }

  res.status(503).json(apiError('微信开放平台参数尚未配置完成，请管理员配置 WECHAT_OPEN_APP_ID、WECHAT_OPEN_APP_SECRET 与 WECHAT_OPEN_REDIRECT_URI。', 'WECHAT_AUTH_NOT_CONFIGURED'));
};

const wechatAuthCallbackHandler = async (req: Request, res: Response, next: NextFunction) => {
  try {
    setNoStoreHeaders(res);
    const authMode = readAuthMode();
    if (authMode !== 'wechat' && authMode !== 'hybrid') {
      res.status(400).json(apiError('当前服务未启用微信扫码登录模式。', 'WECHAT_AUTH_DISABLED'));
      return;
    }

    const code = isRecord(req.body) && typeof req.body.code === 'string' ? req.body.code.trim() : '';
    const state = isRecord(req.body) && typeof req.body.state === 'string' ? req.body.state.trim() : '';
    if (!code || !state) {
      res.status(400).json(apiError('缺少微信授权参数 code 或 state，请重新扫码。', 'WECHAT_CALLBACK_INVALID_PARAMS'));
      return;
    }

    const stateCheck = verifyWeChatState(state);
    if (!stateCheck.valid) {
      res.status(400).json(apiError('微信登录状态已过期或校验失败，请重新扫码。', 'WECHAT_STATE_INVALID'));
      return;
    }

    const identity = await exchangeWeChatCodeForIdentity(code);
    let profile = await getUserProfileByWeChat({ openId: identity.openId, unionId: identity.unionId });
    let isNewUser = false;

    if (profile) {
      if (profile.status === 'disabled') {
        res.status(403).json(apiError('账号已停用，请联系管理员。', 'AUTH_USER_DISABLED'));
        return;
      }
      const needsSync = (identity.nickname && identity.nickname !== profile.name)
        || (identity.avatarUrl && identity.avatarUrl !== profile.avatarUrl)
        || (identity.unionId && identity.unionId !== profile.wechatUnionId)
        || (!profile.wechatOpenId && identity.openId);
      if (needsSync) {
        const updated = await updateUserProfile(profile.id, {
          name: identity.nickname || profile.name,
          avatarUrl: identity.avatarUrl ?? profile.avatarUrl ?? null,
          wechatOpenId: profile.wechatOpenId || identity.openId,
          wechatUnionId: identity.unionId ?? profile.wechatUnionId ?? null,
        });
        if (updated) profile = updated;
      }
    } else {
      isNewUser = true;
      const userId = `wx_${randomUUID()}`;
      profile = await createUserProfile({
        id: userId,
        email: '',
        name: identity.nickname || '微信设计师',
        avatarUrl: identity.avatarUrl,
        wechatOpenId: identity.openId,
        wechatUnionId: identity.unionId,
        role: 'member',
        status: 'active',
      });

      const initialCredits = readPositiveIntegerEnv(process.env.DEFAULT_INITIAL_CREDITS, 100);
      if (initialCredits > 0) {
        await adjustCredits({
          userId: profile.id,
          type: 'admin_grant',
          amount: initialCredits,
          reason: 'wechat_signup_welcome',
          referenceType: 'system',
          referenceId: `wechat_signup_${profile.id}`,
        });
      }
    }

    const publicUser = toPublicUserProfile(profile);
    const accessToken = signAuthToken(publicUser);
    const payload = {
      user: publicUser,
      accessToken,
      tokenType: 'Bearer' as const,
      isNewUser,
      redirectTo: stateCheck.redirectTo || '/app',
    };
    res.json({
      ok: true,
      data: payload,
      ...payload,
    });
  } catch (error) {
    if (error instanceof Error && /微信授权|微信开放平台|code/iu.test(error.message)) {
      res.status(401).json(apiError(error.message, 'WECHAT_AUTH_FAILED'));
      return;
    }
    next(error);
  }
};

async function findOrCreateLoginProfile(authUser: { id: string; email: string; name?: string }): Promise<{ profile: UserProfile; created: boolean }> {
  const existing = await getUserProfile(authUser.id) || await getUserProfileByEmail(authUser.email);
  if (existing) {
    return { profile: existing, created: false };
  }

  const profile = await createUserProfile({
    id: authUser.id,
    email: authUser.email,
    name: authUser.name || authUser.email.split('@')[0] || 'ArchAI User',
    role: 'member',
    status: 'active',
  });
  return { profile, created: true };
}

function logLoginProfileCheck(profile: UserProfile, options: { authUserId?: string; created: boolean }): void {
  console.info('[auth] login profile check', {
    userId: sanitizeLogText(options.authUserId || profile.id),
    profileId: sanitizeLogText(profile.id),
    hasProfile: true,
    profileCreated: options.created,
    profileStatus: profile.status,
    profileIsActive: profile.status === 'active',
    role: profile.role,
  });
}

const currentUserHandler = (req: Request, res: Response<ApiResponse<{ user: UserProfile }>>) => {
  const user = getRequiredCurrentUser(req);
  res.json(apiOk({ user: { ...user, updatedAt: user.createdAt } }));
};

const logoutHandler = (_req: Request, res: Response<ApiResponse<{ ok: true }>>) => {
  res.json(apiOk({ ok: true }));
};

const creditBalanceHandler = async (
  req: Request,
  res: Response<CreditBalanceApiResponse>,
  next: NextFunction,
) => {
  try {
    setNoStoreHeaders(res);
    const user = getRequiredCurrentUser(req);
    console.info('[credits] request user', {
      userId: sanitizeLogText(user.id),
      email: sanitizeLogText(user.email),
    });

    const creditBalance = await readCreditBalanceForCurrentBackend(user.id);
    const payload: CreditBalancePayload = {
      balance: creditBalance.balance,
      creditBalance,
    };
    res.json({
      ok: true,
      data: payload,
      balance: creditBalance.balance,
    });
  } catch (error) {
    next(error);
  }
};

async function readCreditBalanceForCurrentBackend(userId: string): Promise<CreditBalance> {
  if (process.env.DATA_BACKEND === 'supabase') {
    return readSupabaseCreditBalance(userId);
  }

  if (process.env.DATA_BACKEND === 'postgres') {
    return getCreditBalance(userId);
  }

  if (process.env.NODE_ENV === 'production') {
    throw new Error('DATA_BACKEND=postgres or DATA_BACKEND=supabase is required for production credit balance reads.');
  }

  return getCreditBalance(userId);
}

async function readSupabaseCreditBalance(userId: string): Promise<CreditBalance> {
  const supabase = getSupabaseAdminClient();
  const { data, error } = await supabase
    .from('credit_balances')
    .select('user_id,balance,updated_at')
    .eq('user_id', userId)
    .maybeSingle();

  if (error) throw error;

  const row = data as CreditBalanceRow | null;
  logSupabaseCreditBalanceRow(userId, row);
  if (row) return mapCreditBalanceRow(row);

  const { data: created, error: createError } = await supabase
    .from('credit_balances')
    .insert({
      user_id: userId,
      balance: 0,
      updated_at: new Date().toISOString(),
    })
    .select('user_id,balance,updated_at')
    .single();

  if (createError) throw createError;

  const createdRow = created as CreditBalanceRow;
  console.info('[credits] supabase balance created', {
    userId: sanitizeLogText(userId),
    balance: createdRow.balance,
    updatedAt: createdRow.updated_at,
  });
  return mapCreditBalanceRow(createdRow);
}

function logSupabaseCreditBalanceRow(userId: string, row: CreditBalanceRow | null): void {
  console.info('[credits] supabase balance row', {
    userId: sanitizeLogText(userId),
    hasRow: Boolean(row),
    balance: row?.balance ?? null,
    updatedAt: row?.updated_at ?? null,
  });
}

function mapCreditBalanceRow(row: CreditBalanceRow): CreditBalance {
  return {
    userId: row.user_id,
    balance: row.balance,
    updatedAt: row.updated_at,
  };
}

function setNoStoreHeaders(res: Response): void {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
}

function logSupabaseProjectRef(): void {
  const projectRef = readSupabaseProjectRef(process.env.SUPABASE_URL);
  if (!projectRef) return;
  console.info('[supabase] project ref', projectRef);
}

function readSupabaseProjectRef(supabaseUrl: string | undefined): string | null {
  if (!supabaseUrl) return null;
  try {
    const hostname = new URL(supabaseUrl).hostname;
    return hostname.endsWith('.supabase.co') ? hostname.split('.')[0] || null : null;
  } catch {
    return null;
  }
}

const legacyImageUploadHandler = async (
  req: Request,
  res: Response<ApiResponse<{ asset: ImageAsset }>>,
  next: NextFunction,
) => {
  try {
    const uploadedFile = await readMultipartImage(req, maxImageMb);
    if (uploadedFile.ok === false) {
      res.status(uploadedFile.status).json(apiError(uploadedFile.error.message, uploadedFile.error.code));
      return;
    }

    const extension = getImageExtension(uploadedFile.value.mimeType);
    const user = getRequiredCurrentUser(req);
    const storedFile = await fileStorageProvider.uploadImage({
      content: uploadedFile.value.content,
      filename: createStoredFilename(extension),
      mimeType: uploadedFile.value.mimeType,
      userId: user.id,
    });
    const asset = await createImageAsset({
      userId: user.id,
      url: storedFile.url,
      filename: storedFile.filename,
      mimeType: storedFile.mimeType,
      size: storedFile.size,
    });

    res.status(201).json(apiOk({ asset }));
  } catch (error) {
    next(error);
  }
};

app.disable('x-powered-by');
app.use(attachRequestContext);
app.use(applySecurityHeaders);
app.use(configureCors);
app.use(express.json({ limit: jsonLimit }));
app.use('/uploads', express.static(uploadsDir, {
  etag: true,
  setHeaders: (res, filePath) => {
    const normalized = filePath.replace(/\\/g, '/');
    if (normalized.includes('/models/preview/')) {
      res.setHeader('Cache-Control', 'public, max-age=60, must-revalidate');
    } else {
      res.setHeader('Cache-Control', 'public, max-age=604800');
    }
  },
}));
app.use(attachAuthUser);

app.get('/api/health', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const deep = req.query.deep === '1' || req.query.deep === 'true';
    const report = await buildSystemHealthReport({
      version,
      provider: getGenerationProviderName(),
      deep,
    });
    res.status(report.ok ? 200 : 503).json(report);
  } catch (error) {
    next(error);
  }
});

app.get('/api/ai-providers', (_req: Request, res: Response) => {
  res.json(apiOk(getSelectableGenerationProviders()));
});

app.get('/api/auth/config', authConfigHandler);
app.get('/api/auth/wechat/url', wechatAuthUrlHandler);
app.post('/api/auth/wechat/callback', wechatAuthCallbackHandler);
app.post('/api/auth/login', loginHandler);
app.post('/api/login', loginHandler);
app.post('/api/auth/logout', logoutHandler);
app.post('/api/logout', logoutHandler);
app.get('/api/me', requireAuth, currentUserHandler);
app.get('/api/auth/me', requireAuth, currentUserHandler);

app.post('/api/prompts/polish', requireAuth, async (
  req: Request,
  res: Response<ApiResponse<PromptPolishResult>>,
  next: NextFunction,
) => {
  const body = validatePromptPolishBody(req.body);
  if (body.ok === false) {
    res.status(400).json(apiError(body.error.message, body.error.code));
    return;
  }

  try {
    res.json(apiOk(await polishPromptText(body.value)));
  } catch (error) {
    next(error);
  }
});

app.get('/api/prompt-templates', requireAuth, async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    res.json(apiOk({ templates: await listPromptTemplates(readPromptTemplateFilters(req.query)) }));
  } catch (error) {
    next(error);
  }
});

app.post('/api/prompt-templates', requireAuth, async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const body = validatePromptTemplateCreateBody(req.body);
  if (body.ok === false) {
    res.status(400).json(apiError(body.error.message, body.error.code));
    return;
  }

  try {
    const user = getRequiredCurrentUser(req);
    let outputUrl = body.value.outputUrl;
    if (!outputUrl && body.value.outputAssetId) {
      const outputAsset = await getImageAsset(body.value.outputAssetId);
      if (!outputAsset) {
        res.status(400).json(apiError('未找到本次生成结果图，不能保存为模板。', 'PROMPT_TEMPLATE_OUTPUT_ASSET_NOT_FOUND'));
        return;
      }
      outputUrl = outputAsset.url;
    }
    const template = await createPromptTemplate({ ...body.value, outputUrl, createdBy: user.id });
    res.status(201).json(apiOk({ template }));
  } catch (error) {
    next(error);
  }
});

app.get('/api/prompt-templates/:id', requireAuth, async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const template = await getPromptTemplate(req.params.id);
    if (!template) {
      res.status(404).json(apiError('Prompt template not found.', 'PROMPT_TEMPLATE_NOT_FOUND'));
      return;
    }
    res.json(apiOk({ template }));
  } catch (error) {
    next(error);
  }
});

app.delete('/api/prompt-templates/:id', requireAuth, requireAdmin, async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const template = await deletePromptTemplate(req.params.id);
    if (!template) {
      res.status(404).json(apiError('Prompt template not found.', 'PROMPT_TEMPLATE_NOT_FOUND'));
      return;
    }
    res.json(apiOk({ template }));
  } catch (error) {
    next(error);
  }
});

app.use('/api/assets', createAssetsRouter({ maxImageMb, maxModelMb }));
app.use('/api/edit-sessions', createEditSessionsRouter());
app.use('/api/floor-plan', createFloorPlanRouter());
app.use('/api/image', createImageRouter());
app.post('/api/upload', requireAuth, legacyImageUploadHandler);

app.get('/api/billing/credits', requireAuth, creditBalanceHandler);
app.get('/api/credits', requireAuth, creditBalanceHandler);

app.get('/api/billing/transactions', requireAuth, async (
  req: Request,
  res: Response<ApiResponse<{ transactions: CreditTransaction[] }>>,
  next: NextFunction,
) => {
  try {
    res.json(apiOk({ transactions: await listCreditTransactions(getRequiredCurrentUser(req).id) }));
  } catch (error) {
    next(error);
  }
});

app.get('/api/admin/dashboard', requireAuth, requireAdmin, async (
  _req: Request,
  res: Response<ApiResponse<{ dashboard: AdminDashboard }>>,
  next: NextFunction,
) => {
  try {
    res.json(apiOk({ dashboard: await getAdminDashboard() }));
  } catch (error) {
    next(error);
  }
});

app.get('/api/admin/users', requireAuth, requireAdmin, async (
  _req: Request,
  res: Response<ApiResponse<{ users: UserProfile[] }>>,
  next: NextFunction,
) => {
  try {
    const users = (await listUserProfiles()).map(toPublicUserProfile);
    res.json(apiOk({ users }));
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/users', requireAuth, requireAdmin, async (
  req: Request,
  res: Response<ApiResponse<{ user: UserProfile; balance: CreditBalance }>>,
  next: NextFunction,
) => {
  const body = validateAdminUserCreateBody(req.body);
  if (body.ok === false) {
    res.status(400).json(apiError(body.error.message, body.error.code));
    return;
  }

  try {
    const existing = await getUserProfileByEmail(body.value.email);
    if (existing) {
      res.status(409).json(apiError('Email already exists.', 'ADMIN_USER_EMAIL_EXISTS'));
      return;
    }

    let user: UserProfile;
    if (readAuthMode() === 'supabase' || (readAuthMode() === 'dev' && process.env.DATA_BACKEND === 'supabase')) {
      const authUser = await createSupabaseAuthUser({
        email: body.value.email,
        password: body.value.password,
        name: body.value.name,
      });
      user = await createUserProfile({
        id: authUser.id,
        email: authUser.email || body.value.email,
        name: body.value.name,
        role: body.value.role,
        status: 'active',
      });
    } else {
      user = await createUserProfile({
        id: `user_${randomUUID()}`,
        email: body.value.email,
        name: body.value.name,
        passwordHash: hashPassword(body.value.password),
        role: body.value.role,
        status: 'active',
      });
    }
    const creditResult = await adjustCredits({
      userId: user.id,
      type: 'admin_grant',
      amount: body.value.initialCredits,
      reason: 'admin_user_create',
      referenceType: 'system',
      referenceId: `admin_user_create_${user.id}`,
    });

    if (!creditResult) {
      res.status(400).json(apiError('Unable to initialize user credits.', 'ADMIN_USER_CREDITS_FAILED'));
      return;
    }

    res.status(201).json(apiOk({ user: toPublicUserProfile(user), balance: creditResult.balance }));
  } catch (error) {
    if (error instanceof Error && /Email already exists/i.test(error.message)) {
      res.status(409).json(apiError('Email already exists.', 'ADMIN_USER_EMAIL_EXISTS'));
      return;
    }
    next(error);
  }
});

app.patch('/api/admin/users/:userId', requireAuth, requireAdmin, async (
  req: Request,
  res: Response<ApiResponse<{ user: UserProfile }>>,
  next: NextFunction,
) => {
  const body = validateAdminUserUpdateBody(req.body);
  if (body.ok === false) {
    res.status(400).json(apiError(body.error.message, body.error.code));
    return;
  }

  try {
    const user = await updateUserProfile(req.params.userId, body.value);
    if (!user) {
      res.status(404).json(apiError('User not found.', 'ADMIN_USER_NOT_FOUND'));
      return;
    }

    if (readAuthMode() === 'supabase') {
      await updateSupabaseAuthUserMetadata({
        userId: user.id,
        email: body.value.email,
        name: body.value.name,
      });
    }

    res.json(apiOk({ user: toPublicUserProfile(user) }));
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/users/:userId/reset-password', requireAuth, requireAdmin, async (
  req: Request,
  res: Response<ApiResponse<{ ok: true }>>,
  next: NextFunction,
) => {
  const body = validateAdminPasswordResetBody(req.body);
  if (body.ok === false) {
    res.status(400).json(apiError(body.error.message, body.error.code));
    return;
  }

  try {
    if (readAuthMode() === 'supabase') {
      await resetSupabaseAuthUserPassword({ userId: req.params.userId, password: body.value.password });
    } else {
      const updated = await updateUserProfile(req.params.userId, {
        passwordHash: hashPassword(body.value.password),
      });
      if (!updated) {
        res.status(404).json(apiError('User not found.', 'ADMIN_USER_NOT_FOUND'));
        return;
      }
    }
    res.json(apiOk({ ok: true }));
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/users/:userId/credits', requireAuth, requireAdmin, async (
  req: Request,
  res: Response<ApiResponse<{ balance: CreditBalance; transaction: CreditTransaction }>>,
  next: NextFunction,
) => {
  const body = validateAdminUserCreditBody(req.body);
  if (body.ok === false) {
    res.status(400).json(apiError(body.error.message, body.error.code));
    return;
  }

  try {
    const result = await adjustCredits({
      userId: req.params.userId,
      type: 'admin_grant',
      amount: body.value.amount,
      reason: body.value.reason,
      referenceType: 'system',
      referenceId: `admin_user_credit_${req.params.userId}_${Date.now()}`,
    });

    if (!result) {
      res.status(400).json(apiError('Unable to grant credits.', 'ADMIN_CREDIT_GRANT_FAILED'));
      return;
    }

    res.json(apiOk(result));
  } catch (error) {
    next(error);
  }
});

app.post('/api/admin/credits/grant', requireAuth, requireAdmin, async (
  req: Request,
  res: Response<ApiResponse<{ balance: CreditBalance; transaction: CreditTransaction }>>,
  next: NextFunction,
) => {
  const body = validateAdminCreditGrantBody(req.body);
  if (body.ok === false) {
    res.status(400).json(apiError(body.error.message, body.error.code));
    return;
  }

  try {
    const result = await adjustCredits({
      userId: body.value.userId,
      type: 'admin_grant',
      amount: body.value.amount,
      reason: body.value.reason,
      referenceType: 'system',
      referenceId: `admin_grant_${Date.now()}`,
    });

    if (!result) {
      res.status(400).json(apiError('Unable to grant credits.', 'ADMIN_CREDIT_GRANT_FAILED'));
      return;
    }

    res.status(201).json(apiOk(result));
  } catch (error) {
    next(error);
  }
});

app.use('/api', createGenerationJobsRouter({
  rateLimitPerMinute: generationJobRateLimitPerMinute,
  validateCreateBody: validateGenerationJobCreateBody,
  validateAssets: validateGenerationJobAssets,
  logModeStepDebug: logGenerationJobModeStepDebug,
}));

app.post('/api/generate/floorplan', requireLegacyGenerationEndpoint, requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  const body = validateGenerateBody(req.body, { promptRequired: false });
  if (body.ok === false) {
    res.status(400).json(apiError(body.error, 'INVALID_GENERATE_REQUEST'));
    return;
  }

  try {
    res.json(await generateWithFallbackResponse({ ...body.value, mode: 'floorplan' }, getRequiredCurrentUser(req).id));
  } catch (error) {
    next(error);
  }
});

app.post('/api/generate/style-render', requireLegacyGenerationEndpoint, requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  const body = validateGenerateBody(req.body);
  if (body.ok === false) {
    res.status(400).json(apiError(body.error, 'INVALID_GENERATE_REQUEST'));
    return;
  }

  try {
    res.json(await generateWithFallbackResponse({ ...body.value, mode: 'style-render' }, getRequiredCurrentUser(req).id));
  } catch (error) {
    next(error);
  }
});

app.post('/api/generate/inpaint', requireLegacyGenerationEndpoint, requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  const body = validateGenerateBody(req.body, { promptRequired: true });
  if (body.ok === false) {
    res.status(400).json(apiError(body.error, 'INVALID_GENERATE_REQUEST'));
    return;
  }

  try {
    res.json(await generateWithFallbackResponse({ ...body.value, mode: 'inpaint' }, getRequiredCurrentUser(req).id));
  } catch (error) {
    next(error);
  }
});

app.get('/api/projects', requireAuth, async (req: Request, res: Response<ApiResponse<{ projects: Project[] }>>, next: NextFunction) => {
  try {
    res.json(apiOk({ projects: await listProjects(getRequiredCurrentUser(req).id) }));
  } catch (error) {
    next(error);
  }
});

app.post('/api/projects', requireAuth, async (req: Request, res: Response<ApiResponse<{ project: Project }>>, next: NextFunction) => {
  const body = validateProjectCreateBody(req.body);
  if (body.ok === false) {
    res.status(400).json(apiError(body.error.message, body.error.code));
    return;
  }

  try {
    const project = await createProject({ ...body.value, userId: getRequiredCurrentUser(req).id });
    res.status(201).json(apiOk({ project }));
  } catch (error) {
    next(error);
  }
});

app.post('/api/projects/auto', requireAuth, async (req: Request, res: Response<ApiResponse<{ project: Project }>>, next: NextFunction) => {
  try {
    const project = await createNextAutoProject(getRequiredCurrentUser(req).id);
    res.status(201).json(apiOk({ project }));
  } catch (error) {
    next(error);
  }
});

app.get('/api/projects/:id', requireAuth, async (req: Request, res: Response<ApiResponse<{ project: Project }>>, next: NextFunction) => {
  try {
    const project = await getProject(req.params.id, getRequiredCurrentUser(req).id);
    if (!project) {
      res.status(404).json(apiError('Project not found.', 'PROJECT_NOT_FOUND'));
      return;
    }

    res.json(apiOk({ project }));
  } catch (error) {
    next(error);
  }
});

app.patch('/api/projects/:id', requireAuth, async (req: Request, res: Response<ApiResponse<{ project: Project }>>, next: NextFunction) => {
  const body = validateProjectUpdateBody(req.body);
  if (body.ok === false) {
    res.status(400).json(apiError(body.error.message, body.error.code));
    return;
  }

  try {
    const project = await updateProject(req.params.id, getRequiredCurrentUser(req).id, body.value);
    if (!project) {
      res.status(404).json(apiError('Project not found.', 'PROJECT_NOT_FOUND'));
      return;
    }

    res.json(apiOk({ project }));
  } catch (error) {
    next(error);
  }
});

app.delete('/api/projects/:id', requireAuth, async (req: Request, res: Response<ApiResponse<{ project: Project }>>, next: NextFunction) => {
  try {
    const project = await softDeleteProject(req.params.id, getRequiredCurrentUser(req).id);
    if (!project) {
      res.status(404).json(apiError('Project not found.', 'PROJECT_NOT_FOUND'));
      return;
    }

    res.json(apiOk({ project }));
  } catch (error) {
    next(error);
  }
});

app.post('/api/projects/:id/share-links', requireAuth, async (
  req: Request,
  res: Response<ApiResponse<{ shareLink: ShareLink; url: string }>>,
  next: NextFunction,
) => {
  const body = validateShareLinkCreateBody(req.body);
  if (body.ok === false) {
    res.status(400).json(apiError(body.error.message, body.error.code));
    return;
  }

  try {
    const shareLink = await createShareLink({
      userId: getRequiredCurrentUser(req).id,
      projectId: req.params.id,
      token: createShareToken(),
      expiresAt: body.value.expiresAt,
    });

    if (!shareLink) {
      res.status(404).json(apiError('Project not found.', 'PROJECT_NOT_FOUND'));
      return;
    }

    res.status(201).json(apiOk({ shareLink, url: buildShareUrl(req, shareLink.token) }));
  } catch (error) {
    next(error);
  }
});

app.get('/api/projects/:id/share-links', requireAuth, async (
  req: Request,
  res: Response<ApiResponse<{ shareLinks: ShareLink[] }>>,
  next: NextFunction,
) => {
  try {
    const project = await getProject(req.params.id, getRequiredCurrentUser(req).id);
    if (!project) {
      res.status(404).json(apiError('Project not found.', 'PROJECT_NOT_FOUND'));
      return;
    }
    const shareLinks = await listProjectShareLinks(project.id, project.userId);
    res.json(apiOk({ shareLinks }));
  } catch (error) {
    next(error);
  }
});

app.get('/api/projects/:id/share-feedback', requireAuth, async (
  req: Request,
  res: Response<ApiResponse<{ feedback: PublicShareFeedback[] }>>,
  next: NextFunction,
) => {
  try {
    const project = await getProject(req.params.id, getRequiredCurrentUser(req).id);
    if (!project) {
      res.status(404).json(apiError('Project not found.', 'PROJECT_NOT_FOUND'));
      return;
    }

    const feedback = await listShareFeedback(project.id);
    res.json(apiOk({ feedback: feedback.map(toPublicShareFeedback) }));
  } catch (error) {
    next(error);
  }
});

app.delete('/api/projects/:id/share-links/:shareLinkId', requireAuth, async (
  req: Request,
  res: Response<ApiResponse<{ shareLink: ShareLink }>>,
  next: NextFunction,
) => {
  try {
    const shareLink = await revokeShareLink(req.params.id, getRequiredCurrentUser(req).id, req.params.shareLinkId);
    if (!shareLink) {
      res.status(404).json(apiError('Share link not found.', 'SHARE_LINK_NOT_FOUND'));
      return;
    }

    res.json(apiOk({ shareLink }));
  } catch (error) {
    next(error);
  }
});

app.get('/api/projects/:id/generations', requireAuth, async (
  req: Request,
  res: Response<ApiResponse<{ generations: GenerationRecord[] }>>,
  next: NextFunction,
) => {
  try {
    const project = await getProject(req.params.id, getRequiredCurrentUser(req).id);
    if (!project) {
      res.status(404).json(apiError('Project not found.', 'PROJECT_NOT_FOUND'));
      return;
    }

    res.json(apiOk({ generations: await listProjectGenerations(req.params.id, getRequiredCurrentUser(req).id) }));
  } catch (error) {
    next(error);
  }
});

app.post('/api/projects/:id/generations', requireAuth, async (
  req: Request,
  res: Response<ApiResponse<{ generation: GenerationRecord }>>,
  next: NextFunction,
) => {
  const body = validateGenerationRecordCreateBody(req.body, req.params.id);
  if (body.ok === false) {
    res.status(400).json(apiError(body.error.message, body.error.code));
    return;
  }

  try {
    const generation = await createGenerationRecord({ ...body.value, userId: getRequiredCurrentUser(req).id });
    if (!generation) {
      res.status(404).json(apiError('Project not found.', 'PROJECT_NOT_FOUND'));
      return;
    }

    res.status(201).json(apiOk({ generation }));
  } catch (error) {
    next(error);
  }
});

app.get('/api/generation-records', requireAuth, async (
  req: Request,
  res: Response<ApiResponse<{ generations: GenerationRecord[] }>>,
  next: NextFunction,
) => {
  try {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId.trim() : '';
    if (!projectId) {
      res.status(400).json(apiError('projectId is required. Use /api/projects/:id/generations when possible.', 'GENERATION_RECORDS_PROJECT_ID_REQUIRED'));
      return;
    }

    const user = getRequiredCurrentUser(req);
    const project = await getProject(projectId, user.id);
    if (!project) {
      res.status(404).json(apiError('Project not found.', 'PROJECT_NOT_FOUND'));
      return;
    }

    res.json(apiOk({ generations: await listProjectGenerations(projectId, user.id) }));
  } catch (error) {
    next(error);
  }
});

app.post('/api/generation-records', requireAuth, async (
  req: Request,
  res: Response<ApiResponse<{ generation: GenerationRecord }>>,
  next: NextFunction,
) => {
  const projectId = isRecord(req.body) && typeof req.body.projectId === 'string' ? req.body.projectId.trim() : '';
  if (!projectId) {
    res.status(400).json(apiError('projectId is required. Use /api/projects/:id/generations when possible.', 'GENERATION_RECORDS_PROJECT_ID_REQUIRED'));
    return;
  }

  const body = validateGenerationRecordCreateBody(req.body, projectId);
  if (body.ok === false) {
    res.status(400).json(apiError(body.error.message, body.error.code));
    return;
  }

  try {
    const generation = await createGenerationRecord({ ...body.value, userId: getRequiredCurrentUser(req).id });
    if (!generation) {
      res.status(404).json(apiError('Project not found.', 'PROJECT_NOT_FOUND'));
      return;
    }

    res.status(201).json(apiOk({ generation }));
  } catch (error) {
    next(error);
  }
});

app.get('/api/share/:token', async (
  req: Request,
  res: Response<ApiResponse<{ share: PublicSharePayload }>>,
  next: NextFunction,
) => {
  try {
    const shareLink = await getShareLinkByToken(req.params.token);
    if (!shareLink) {
      res.status(404).json(apiError('分享链接不存在或已失效。', 'SHARE_LINK_NOT_FOUND'));
      return;
    }

    if (shareLink.revokedAt) {
      res.status(410).json(apiError('分享链接已撤销。', 'SHARE_LINK_REVOKED'));
      return;
    }

    if (new Date(shareLink.expiresAt).getTime() <= Date.now()) {
      res.status(410).json(apiError('分享链接已过期。', 'SHARE_LINK_EXPIRED'));
      return;
    }

    const project = await getProject(shareLink.projectId);
    if (!project) {
      res.status(404).json(apiError('分享的项目不存在或已被删除。', 'PROJECT_NOT_FOUND'));
      return;
    }

    const [generations, feedback] = await Promise.all([
      listProjectGenerations(project.id, project.userId),
      listShareFeedback(project.id),
    ]);
    res.json(apiOk({ share: toPublicSharePayload(project, shareLink, generations, feedback) }));
  } catch (error) {
    next(error);
  }
});

app.post('/api/share/:token/feedback', shareFeedbackRateLimiter, async (
  req: Request,
  res: Response<ApiResponse<{ feedback: PublicShareFeedback }>>,
  next: NextFunction,
) => {
  try {
    const shareLink = await getShareLinkByToken(req.params.token);
    if (!shareLink) {
      res.status(404).json(apiError('分享链接不存在或已失效。', 'SHARE_LINK_NOT_FOUND'));
      return;
    }
    if (shareLink.revokedAt) {
      res.status(410).json(apiError('分享链接已撤销。', 'SHARE_LINK_REVOKED'));
      return;
    }
    if (new Date(shareLink.expiresAt).getTime() <= Date.now()) {
      res.status(410).json(apiError('分享链接已过期。', 'SHARE_LINK_EXPIRED'));
      return;
    }

    const project = await getProject(shareLink.projectId);
    if (!project) {
      res.status(404).json(apiError('分享的项目不存在或已被删除。', 'PROJECT_NOT_FOUND'));
      return;
    }

    const parsed = validateShareFeedbackBody(req.body);
    if (parsed.ok === false) {
      res.status(400).json(apiError(parsed.error.message, parsed.error.code));
      return;
    }

    const generations = await listProjectGenerations(project.id, project.userId);
    const matchedGeneration = generations.find(item => item.id === parsed.value.generationId);
    if (!matchedGeneration) {
      res.status(404).json(apiError('对应的方案记录不存在。', 'SHARE_GENERATION_NOT_FOUND'));
      return;
    }

    const created = await createShareFeedback({
      projectId: project.id,
      shareLinkId: shareLink.id,
      generationId: matchedGeneration.id,
      resultId: parsed.value.resultId ?? null,
      reviewerName: parsed.value.reviewerName,
      decision: parsed.value.decision,
      comment: parsed.value.comment,
    });
    res.status(201).json(apiOk({ feedback: toPublicShareFeedback(created) }));
  } catch (error) {
    next(error);
  }
});

app.use('/api', (req: Request, res: Response) => {
  console.warn('[api] route not found', {
    method: req.method,
    path: sanitizeLogText(req.path),
    originalUrl: sanitizeLogText(req.originalUrl),
  });
  res.status(404).json(apiError('API route not found.', 'API_ROUTE_NOT_FOUND'));
});

if (existsSync(distIndexPath)) {
  app.use(express.static(distDir, {
    etag: true,
    setHeaders: (res, filePath) => {
      const normalized = filePath.replace(/\\/g, '/');
      if (normalized.includes('/assets/') || normalized.includes('/draco/')) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      } else if (normalized.endsWith('/index.html')) {
        res.setHeader('Cache-Control', 'no-cache');
      } else {
        res.setHeader('Cache-Control', 'public, max-age=3600');
      }
    },
  }));
  app.get('*', (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(distIndexPath);
  });
} else {
  console.warn(`Production frontend build not found at ${distDir}. Run npm run build before npm run start.`);
}

app.use(createErrorHandler(jsonLimit));

export async function startServer(): Promise<void> {
  validateAuthEnvironment();
  await ensureAppDatabase();
  await fileStorageProvider.ensureReady();

  const schemaHealth = await checkRuntimeSchemaHealth().catch(error => ({
    ok: false,
    backend: (process.env.DATA_BACKEND || 'json') as 'json' | 'supabase' | 'postgres',
    checkedAt: new Date().toISOString(),
    issues: [{
      area: 'schema_health_check',
      severity: 'warning' as const,
      message: error instanceof Error ? error.message : String(error),
      migration: process.env.DATA_BACKEND === 'postgres'
        ? 'db/postgres/001_standalone_schema.sql'
        : 'supabase/migrations/20260725000000_align_credits_and_share_feedback.sql',
    }],
  }));
  if (schemaHealth.issues.length > 0) {
    console.warn('[schema-health] 发现数据库结构滞后或缺失项，请执行对应迁移 SQL', schemaHealth.issues);
  }

  await restorePendingGenerationJobs();

  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`Server listening on ${port}`);
  });

  const gracefulShutdown = (signal: string) => {
    console.info(`[server] received ${signal}, closing HTTP server gracefully...`);
    server.close(() => {
      console.info('[server] HTTP server closed.');
      process.exit(0);
    });
    setTimeout(() => {
      console.warn('[server] forced shutdown after timeout.');
      process.exit(1);
    }, 10_000).unref();
  };

  process.once('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.once('SIGINT', () => gracefulShutdown('SIGINT'));
  process.on('unhandledRejection', reason => {
    console.error('[server] unhandled promise rejection', {
      reason: reason instanceof Error ? sanitizeLogText(reason.message) : sanitizeLogText(String(reason)),
    });
  });
}

if (process.env.NODE_ENV !== 'test') {
  await startServer();
}

export function validateAuthEnvironment(): void {
  const authMode = readAuthMode();
  if (!authMode) {
    throw new Error(`Unsupported AUTH_MODE=${process.env.AUTH_MODE}. AUTH_MODE must be dev, supabase, wechat, or hybrid.`);
  }

  if (process.env.NODE_ENV === 'production' && authMode === 'dev') {
    throw new Error('AUTH_MODE=dev is not allowed when NODE_ENV=production.');
  }

  if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET?.trim()) {
    throw new Error('JWT_SECRET is required in production.');
  }

  if (authMode === 'supabase') {
    const missing = ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY']
      .filter(name => !process.env[name]);
    if (missing.length > 0) {
      throw new Error(`AUTH_MODE=supabase requires ${missing.join(', ')}.`);
    }
  }

  if (authMode === 'wechat') {
    const wx = readWeChatOpenConfig();
    if (!isWeChatOpenConfigured(wx) && !wx.mockEnabled) {
      const missing = ['WECHAT_OPEN_APP_ID', 'WECHAT_OPEN_APP_SECRET', 'WECHAT_OPEN_REDIRECT_URI']
        .filter(name => !process.env[name]?.trim());
      throw new Error(`AUTH_MODE=wechat requires ${missing.join(', ')}.`);
    }
  }
}

function readPositiveIntegerEnv(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function requireLegacyGenerationEndpoint(_req: Request, res: Response, next: NextFunction): void {
  if (!isLegacyGenerationEndpointEnabled()) {
    res.status(404).json(apiError('Legacy generation endpoints are disabled. Use /api/generation-jobs instead.', 'LEGACY_GENERATION_ENDPOINT_DISABLED'));
    return;
  }

  next();
}

function validatePromptPolishBody(
  body: unknown,
): { ok: true; value: PromptPolishRequest } | { ok: false; error: ApiError } {
  if (!isRecord(body)) {
    return { ok: false, error: { message: 'Request body must be a JSON object.', code: 'INVALID_REQUEST_BODY' } };
  }

  if (!isNonEmptyString(body.rawText)) {
    return { ok: false, error: { message: '请先输入或识别一段语音文本。', code: 'PROMPT_POLISH_RAW_TEXT_REQUIRED' } };
  }

  const rawText = body.rawText.trim();
  if (rawText.length > 2000) {
    return { ok: false, error: { message: '语音文本过长，请控制在 2000 字以内。', code: 'PROMPT_POLISH_RAW_TEXT_TOO_LONG' } };
  }

  const generationStep = typeof body.generationStep === 'string' || typeof body.generationStep === 'number'
    ? String(body.generationStep).trim()
    : '';
  if (!generationStep) {
    return { ok: false, error: { message: 'generationStep is required.', code: 'PROMPT_POLISH_STEP_REQUIRED' } };
  }

  if (body.context !== undefined && !isRecord(body.context)) {
    return { ok: false, error: { message: 'context must be an object.', code: 'PROMPT_POLISH_CONTEXT_INVALID' } };
  }

  return {
    ok: true,
    value: {
      rawText,
      generationStep,
      context: isRecord(body.context) ? body.context : undefined,
    },
  };
}

function validateGenerateBody(
  body: unknown,
  options: { promptRequired: boolean } = { promptRequired: false },
): { ok: true; value: GenerateRequestBody } | { ok: false; error: string } {
  if (!isRecord(body)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }

  if (!isNonEmptyString(body.inputImageDataUrl)) {
    return { ok: false, error: 'inputImageDataUrl is required.' };
  }

  const inputImageError = validateDataUrlSize('inputImageDataUrl', body.inputImageDataUrl);
  if (inputImageError) {
    return { ok: false, error: inputImageError };
  }

  if (options.promptRequired && !isNonEmptyString(body.prompt)) {
    return { ok: false, error: 'prompt is required.' };
  }

  if (typeof body.prompt !== 'string') {
    return { ok: false, error: 'prompt must be a string.' };
  }

  if (!isRecord(body.config)) {
    return { ok: false, error: 'config must be an object.' };
  }

  const materialImageDataUrl = body.materialImageDataUrl;
  const maskImageDataUrl = body.maskImageDataUrl;

  if (materialImageDataUrl !== undefined && typeof materialImageDataUrl !== 'string') {
    return { ok: false, error: 'materialImageDataUrl must be a string.' };
  }

  if (maskImageDataUrl !== undefined && typeof maskImageDataUrl !== 'string') {
    return { ok: false, error: 'maskImageDataUrl must be a string.' };
  }

  if (typeof materialImageDataUrl === 'string') {
    const materialImageError = validateDataUrlSize('materialImageDataUrl', materialImageDataUrl);
    if (materialImageError) {
      return { ok: false, error: materialImageError };
    }
  }

  if (typeof maskImageDataUrl === 'string') {
    const maskImageError = validateDataUrlSize('maskImageDataUrl', maskImageDataUrl);
    if (maskImageError) {
      return { ok: false, error: maskImageError };
    }
  }

  const validMaterialImageDataUrl = typeof materialImageDataUrl === 'string' ? materialImageDataUrl : undefined;
  const validMaskImageDataUrl = typeof maskImageDataUrl === 'string' ? maskImageDataUrl : undefined;

  return {
    ok: true,
    value: {
      inputImageDataUrl: body.inputImageDataUrl,
      materialImageDataUrl: validMaterialImageDataUrl,
      maskImageDataUrl: validMaskImageDataUrl,
      prompt: body.prompt,
      config: sanitizeClientGenerationConfig(body.config),
    },
  };
}

function sanitizeClientGenerationConfig(config: Record<string, unknown>): Record<string, unknown> {
  const {
    aiProvider: _aiProvider,
    selectedProvider: _selectedProvider,
    provider: _provider,
    model: _model,
    api_url: _apiUrlSnake,
    api_key: _apiKeySnake,
    apiUrl: _apiUrl,
    apiKey: _apiKey,
    ...safeConfig
  } = config;
  return safeConfig;
}

function validateProjectCreateBody(
  body: unknown,
): { ok: true; value: Omit<Parameters<typeof createProject>[0], 'userId'> } | { ok: false; error: ApiError } {
  if (!isRecord(body)) {
    return { ok: false, error: { message: 'Request body must be a JSON object.', code: 'INVALID_REQUEST_BODY' } };
  }

  if (!isNonEmptyString(body.name)) {
    return { ok: false, error: { message: 'Project name is required.', code: 'PROJECT_NAME_REQUIRED' } };
  }

  const description = body.description;
  const status = body.status;
  const coverImageUrl = body.coverImageUrl;
  const validCoverImageUrl: string | null | undefined = isNullableString(coverImageUrl) ? coverImageUrl : undefined;

  if (description !== undefined && typeof description !== 'string') {
    return { ok: false, error: { message: 'Project description must be a string.', code: 'PROJECT_DESCRIPTION_INVALID' } };
  }

  if (status !== undefined && !isProjectStatus(status)) {
    return { ok: false, error: { message: 'Project status must be active or archived.', code: 'PROJECT_STATUS_INVALID' } };
  }

  if (coverImageUrl !== undefined && coverImageUrl !== null && typeof coverImageUrl !== 'string') {
    return { ok: false, error: { message: 'Project coverImageUrl must be a string or null.', code: 'PROJECT_COVER_INVALID' } };
  }

  return {
    ok: true,
    value: {
      name: body.name.trim(),
      description: typeof description === 'string' ? description : undefined,
      status: isProjectStatus(status) ? status : undefined,
      coverImageUrl: validCoverImageUrl,
    },
  };
}

async function createNextAutoProject(userId: string): Promise<Project> {
  const previous = autoProjectCreateLocks.get(userId);
  const next = (previous ?? Promise.resolve())
    .catch(() => undefined)
    .then(() => createNextAutoProjectUnlocked(userId));
  autoProjectCreateLocks.set(userId, next);

  try {
    return await next;
  } finally {
    if (autoProjectCreateLocks.get(userId) === next) {
      autoProjectCreateLocks.delete(userId);
    }
  }
}

async function createNextAutoProjectUnlocked(userId: string): Promise<Project> {
  let nextNumber = readNextAutoProjectNumber(await listProjects(userId));

  for (let attempt = 0; attempt < 100; attempt += 1) {
    const name = formatAutoProjectName(nextNumber);
    const existing = await listProjects(userId);
    if (existing.some(project => project.name === name)) {
      nextNumber += 1;
      continue;
    }

    try {
      return await createProject({
        userId,
        name,
        description: '',
        status: 'active',
        coverImageUrl: null,
      });
    } catch (error) {
      const refreshed = await listProjects(userId);
      if (refreshed.some(project => project.name === name)) {
        nextNumber += 1;
        continue;
      }
      throw error;
    }
  }

  throw new Error('Unable to create an automatic project name.');
}

function readNextAutoProjectNumber(projects: Project[]): number {
  const maxNumber = projects.reduce((max, project) => {
    const match = /^gt-(\d+)$/u.exec(project.name.trim());
    if (!match) return max;
    const value = Number.parseInt(match[1], 10);
    return Number.isFinite(value) ? Math.max(max, value) : max;
  }, 0);
  return maxNumber + 1;
}

function formatAutoProjectName(value: number): string {
  return `gt-${String(value).padStart(3, '0')}`;
}

function validateProjectUpdateBody(
  body: unknown,
): { ok: true; value: Parameters<typeof updateProject>[2] } | { ok: false; error: ApiError } {
  if (!isRecord(body)) {
    return { ok: false, error: { message: 'Request body must be a JSON object.', code: 'INVALID_REQUEST_BODY' } };
  }

  const value: Parameters<typeof updateProject>[2] = {};

  if (body.name !== undefined) {
    if (!isNonEmptyString(body.name)) {
      return { ok: false, error: { message: 'Project name must be a non-empty string.', code: 'PROJECT_NAME_INVALID' } };
    }
    value.name = body.name.trim();
  }

  if (body.description !== undefined) {
    if (typeof body.description !== 'string') {
      return { ok: false, error: { message: 'Project description must be a string.', code: 'PROJECT_DESCRIPTION_INVALID' } };
    }
    value.description = body.description;
  }

  if (body.status !== undefined) {
    if (!isProjectStatus(body.status)) {
      return { ok: false, error: { message: 'Project status must be active or archived.', code: 'PROJECT_STATUS_INVALID' } };
    }
    value.status = body.status;
  }

  if (body.coverImageUrl !== undefined) {
    const coverImageUrl = body.coverImageUrl;
    if (coverImageUrl !== null && typeof coverImageUrl !== 'string') {
      return { ok: false, error: { message: 'Project coverImageUrl must be a string or null.', code: 'PROJECT_COVER_INVALID' } };
    }
    value.coverImageUrl = isNullableString(coverImageUrl) ? coverImageUrl : null;
  }

  if (Object.keys(value).length === 0) {
    return { ok: false, error: { message: 'At least one project field is required.', code: 'PROJECT_UPDATE_EMPTY' } };
  }

  return { ok: true, value };
}

function validateShareLinkCreateBody(
  body: unknown,
): { ok: true; value: { expiresAt: string } } | { ok: false; error: ApiError } {
  const fallbackExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  if (body === undefined || body === null) {
    return { ok: true, value: { expiresAt: fallbackExpiresAt } };
  }

  if (!isRecord(body)) {
    return { ok: false, error: { message: 'Request body must be a JSON object.', code: 'INVALID_REQUEST_BODY' } };
  }

  if (body.expiresAt === undefined || body.expiresAt === null || body.expiresAt === '') {
    return { ok: true, value: { expiresAt: fallbackExpiresAt } };
  }

  if (typeof body.expiresAt !== 'string') {
    return { ok: false, error: { message: 'expiresAt must be an ISO date string.', code: 'SHARE_LINK_EXPIRES_INVALID' } };
  }

  const expiresTime = new Date(body.expiresAt).getTime();
  if (!Number.isFinite(expiresTime) || expiresTime <= Date.now()) {
    return { ok: false, error: { message: 'expiresAt must be a future date.', code: 'SHARE_LINK_EXPIRES_INVALID' } };
  }

  return { ok: true, value: { expiresAt: new Date(expiresTime).toISOString() } };
}

function validateAdminCreditGrantBody(
  body: unknown,
): { ok: true; value: { userId: string; amount: number; reason: string } } | { ok: false; error: ApiError } {
  if (!isRecord(body)) {
    return { ok: false, error: { message: 'Request body must be a JSON object.', code: 'INVALID_REQUEST_BODY' } };
  }

  if (!isNonEmptyString(body.userId)) {
    return { ok: false, error: { message: 'userId is required.', code: 'ADMIN_USER_ID_REQUIRED' } };
  }

  if (typeof body.amount !== 'number' || !Number.isInteger(body.amount) || body.amount <= 0) {
    return { ok: false, error: { message: 'amount must be a positive integer.', code: 'ADMIN_CREDIT_AMOUNT_INVALID' } };
  }

  const reason = typeof body.reason === 'string' && body.reason.trim().length > 0
    ? body.reason.trim()
    : 'Admin manual credit grant';

  return {
    ok: true,
    value: {
      userId: body.userId.trim(),
      amount: body.amount,
      reason,
    },
  };
}

function validateAdminUserCreateBody(
  body: unknown,
): { ok: true; value: { name: string; email: string; password: string; role: UserProfile['role']; initialCredits: number } } | { ok: false; error: ApiError } {
  if (!isRecord(body)) {
    return { ok: false, error: { message: 'Request body must be a JSON object.', code: 'INVALID_REQUEST_BODY' } };
  }

  if (!isNonEmptyString(body.name)) {
    return { ok: false, error: { message: 'name is required.', code: 'ADMIN_USER_NAME_REQUIRED' } };
  }

  if (!isEmailString(body.email)) {
    return { ok: false, error: { message: 'email is invalid.', code: 'ADMIN_USER_EMAIL_INVALID' } };
  }

  if (!isNonEmptyString(body.password) || body.password.trim().length < 8) {
    return { ok: false, error: { message: 'password must be at least 8 characters.', code: 'ADMIN_USER_PASSWORD_INVALID' } };
  }

  const role = body.role === 'admin' ? 'admin' : 'member';
  const initialCreditsValue = body.initialCredits === undefined
    ? Number(process.env.DEFAULT_INITIAL_CREDITS || 100)
    : body.initialCredits;
  if (typeof initialCreditsValue !== 'number' || !Number.isInteger(initialCreditsValue) || initialCreditsValue < 0) {
    return { ok: false, error: { message: 'initialCredits must be a non-negative integer.', code: 'ADMIN_USER_INITIAL_CREDITS_INVALID' } };
  }

  return {
    ok: true,
    value: {
      name: body.name.trim(),
      email: body.email.trim().toLowerCase(),
      password: body.password,
      role,
      initialCredits: initialCreditsValue,
    },
  };
}

function validateLoginBody(
  body: unknown,
): { ok: true; value: { email: string; password: string } } | { ok: false; error: ApiError } {
  if (!isRecord(body)) {
    return { ok: false, error: { message: 'Request body must be a JSON object.', code: 'INVALID_REQUEST_BODY' } };
  }

  if (!isEmailString(body.email)) {
    return { ok: false, error: { message: '邮箱格式不正确。', code: 'AUTH_EMAIL_INVALID' } };
  }

  if (!isNonEmptyString(body.password)) {
    return { ok: false, error: { message: '请输入密码。', code: 'AUTH_PASSWORD_REQUIRED' } };
  }

  return {
    ok: true,
    value: {
      email: body.email.trim().toLowerCase(),
      password: body.password,
    },
  };
}

function validatePromptTemplateCreateBody(
  body: unknown,
): { ok: true; value: Omit<Parameters<typeof createPromptTemplate>[0], 'createdBy'> } | { ok: false; error: ApiError } {
  if (!isRecord(body)) {
    return { ok: false, error: { message: 'Request body must be a JSON object.', code: 'INVALID_REQUEST_BODY' } };
  }

  if (!isNonEmptyString(body.name)) {
    return { ok: false, error: { message: '模板名称不能为空。', code: 'PROMPT_TEMPLATE_NAME_REQUIRED' } };
  }
  if (!isGenerationStep(body.generationStep)) {
    return { ok: false, error: { message: 'generationStep is invalid.', code: 'PROMPT_TEMPLATE_STEP_INVALID' } };
  }
  const feature = isPromptTemplateFeature(body.feature) ? body.feature : inferPromptTemplateFeature(body.generationStep);
  if (body.feature !== undefined && !isPromptTemplateFeature(body.feature)) {
    return { ok: false, error: { message: 'feature is invalid.', code: 'PROMPT_TEMPLATE_FEATURE_INVALID' } };
  }
  if (!isRecord(body.config)) {
    return { ok: false, error: { message: 'config must be an object.', code: 'PROMPT_TEMPLATE_CONFIG_INVALID' } };
  }
  const outputAssetId = isNonEmptyString(body.outputAssetId) ? body.outputAssetId.trim() : null;
  const outputUrl = typeof body.outputUrl === 'string' ? body.outputUrl.trim() : '';
  if (!outputAssetId && !outputUrl) {
    return { ok: false, error: { message: '缺少本次生成结果图，不能保存为模板。', code: 'PROMPT_TEMPLATE_OUTPUT_REQUIRED' } };
  }

  return {
    ok: true,
    value: {
      name: body.name.trim().slice(0, 120),
      description: typeof body.description === 'string' ? body.description.trim().slice(0, 1000) : '',
      generationStep: body.generationStep,
      feature,
      featureName: isNonEmptyString(body.featureName) ? body.featureName.trim().slice(0, 80) : promptTemplateFeatureName(feature),
      prompt: typeof body.prompt === 'string' ? body.prompt.trim() : '',
      negativePrompt: typeof body.negativePrompt === 'string' ? body.negativePrompt.trim().slice(0, 2000) : undefined,
      config: body.config,
      inputAssetIds: readStringArray(body.inputAssetIds).slice(0, 20),
      referenceAssetIds: readStringArray(body.referenceAssetIds).slice(0, 30),
      materialAssetIds: readStringArray(body.materialAssetIds).slice(0, 20),
      sourceAssetId: isNonEmptyString(body.sourceAssetId) ? body.sourceAssetId.trim() : null,
      placementPreviewAssetId: isNonEmptyString(body.placementPreviewAssetId) ? body.placementPreviewAssetId.trim() : null,
      outputAssetId,
      outputUrl,
      previewAssetId: isNonEmptyString(body.previewAssetId) ? body.previewAssetId.trim() : outputAssetId,
      tags: readStringArray(body.tags).map(tag => tag.trim()).filter(Boolean).slice(0, 12),
      isPublic: true,
      createdFromGenerationRecordId: isNonEmptyString(body.createdFromGenerationRecordId) ? body.createdFromGenerationRecordId.trim() : null,
      createdFromJobId: isNonEmptyString(body.createdFromJobId) ? body.createdFromJobId.trim() : null,
      inputPreviews: readInputPreviews(body.inputPreviews),
      outputPreview: isRecord(body.outputPreview) ? body.outputPreview : {},
      parameterSummary: isRecord(body.parameterSummary) ? body.parameterSummary : {},
      templateSource: isNonEmptyString(body.templateSource) ? body.templateSource.trim().slice(0, 80) : 'generation_result',
      coverAssetId: isNonEmptyString(body.coverAssetId) ? body.coverAssetId.trim() : outputAssetId,
      coverUrl: typeof body.coverUrl === 'string' && body.coverUrl.trim() ? body.coverUrl.trim() : outputUrl || null,
    },
  };
}

function validateAdminUserUpdateBody(
  body: unknown,
): { ok: true; value: Parameters<typeof updateUserProfile>[1] } | { ok: false; error: ApiError } {
  if (!isRecord(body)) {
    return { ok: false, error: { message: 'Request body must be a JSON object.', code: 'INVALID_REQUEST_BODY' } };
  }

  const value: Parameters<typeof updateUserProfile>[1] = {};
  if (body.name !== undefined) {
    if (!isNonEmptyString(body.name)) {
      return { ok: false, error: { message: 'name must be a non-empty string.', code: 'ADMIN_USER_NAME_INVALID' } };
    }
    value.name = body.name.trim();
  }
  if (body.email !== undefined) {
    if (!isEmailString(body.email)) {
      return { ok: false, error: { message: 'email is invalid.', code: 'ADMIN_USER_EMAIL_INVALID' } };
    }
    value.email = body.email.trim().toLowerCase();
  }
  if (body.role !== undefined) {
    if (body.role !== 'admin' && body.role !== 'member') {
      return { ok: false, error: { message: 'role must be admin or member.', code: 'ADMIN_USER_ROLE_INVALID' } };
    }
    value.role = body.role;
  }
  if (body.status !== undefined) {
    if (body.status !== 'active' && body.status !== 'disabled') {
      return { ok: false, error: { message: 'status must be active or disabled.', code: 'ADMIN_USER_STATUS_INVALID' } };
    }
    value.status = body.status;
  }

  if (Object.keys(value).length === 0) {
    return { ok: false, error: { message: 'At least one user field is required.', code: 'ADMIN_USER_UPDATE_EMPTY' } };
  }

  return { ok: true, value };
}

function validateAdminPasswordResetBody(
  body: unknown,
): { ok: true; value: { password: string } } | { ok: false; error: ApiError } {
  if (!isRecord(body)) {
    return { ok: false, error: { message: 'Request body must be a JSON object.', code: 'INVALID_REQUEST_BODY' } };
  }
  if (!isNonEmptyString(body.password) || body.password.trim().length < 8) {
    return { ok: false, error: { message: 'password must be at least 8 characters.', code: 'ADMIN_USER_PASSWORD_INVALID' } };
  }
  return { ok: true, value: { password: body.password } };
}

function validateAdminUserCreditBody(
  body: unknown,
): { ok: true; value: { amount: number; reason: string } } | { ok: false; error: ApiError } {
  if (!isRecord(body)) {
    return { ok: false, error: { message: 'Request body must be a JSON object.', code: 'INVALID_REQUEST_BODY' } };
  }
  if (typeof body.amount !== 'number' || !Number.isInteger(body.amount) || body.amount <= 0) {
    return { ok: false, error: { message: 'amount must be a positive integer.', code: 'ADMIN_CREDIT_AMOUNT_INVALID' } };
  }
  return {
    ok: true,
    value: {
      amount: body.amount,
      reason: typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'Admin user credit grant',
    },
  };
}

function validateGenerationRecordCreateBody(
  body: unknown,
  projectId: string,
): { ok: true; value: Omit<Parameters<typeof createGenerationRecord>[0], 'userId'> } | { ok: false; error: ApiError } {
  if (!isRecord(body)) {
    return { ok: false, error: { message: 'Request body must be a JSON object.', code: 'INVALID_REQUEST_BODY' } };
  }

  if (!isGenerationMode(body.mode)) {
    return { ok: false, error: { message: 'Generation mode is invalid.', code: 'GENERATION_MODE_INVALID' } };
  }

  if (body.step !== undefined && body.step !== null && body.step !== '' && !isGenerationStep(body.step)) {
    return { ok: false, error: { message: 'Generation step is invalid.', code: 'GENERATION_STEP_INVALID' } };
  }

  if (typeof body.prompt !== 'string') {
    return { ok: false, error: { message: 'Generation prompt must be a string.', code: 'GENERATION_PROMPT_INVALID' } };
  }

  if (typeof body.provider !== 'string' || body.provider.trim().length === 0) {
    return { ok: false, error: { message: 'Generation provider is required.', code: 'GENERATION_PROVIDER_REQUIRED' } };
  }

  if (body.status !== undefined && !isGenerationStatus(body.status)) {
    return { ok: false, error: { message: 'Generation status is invalid.', code: 'GENERATION_STATUS_INVALID' } };
  }

  const inputImageUrl = readOptionalNullableString(body.inputImageUrl, 'GENERATION_INPUT_URL_INVALID');
  if (inputImageUrl.ok === false) return { ok: false, error: inputImageUrl.error };

  const inputImageDataPreview = readOptionalNullableString(body.inputImageDataPreview, 'GENERATION_INPUT_PREVIEW_INVALID');
  if (inputImageDataPreview.ok === false) return { ok: false, error: inputImageDataPreview.error };

  const outputImageUrl = readOptionalNullableString(body.outputImageUrl, 'GENERATION_OUTPUT_URL_INVALID');
  if (outputImageUrl.ok === false) return { ok: false, error: outputImageUrl.error };

  const outputImageDataPreview = readOptionalNullableString(body.outputImageDataPreview, 'GENERATION_OUTPUT_PREVIEW_INVALID');
  if (outputImageDataPreview.ok === false) return { ok: false, error: outputImageDataPreview.error };

  return {
    ok: true,
    value: {
      projectId,
      mode: body.mode,
      step: isGenerationStep(body.step) ? body.step : undefined,
      prompt: body.prompt,
      provider: body.provider.trim(),
      status: isGenerationStatus(body.status) ? body.status : undefined,
      inputImageUrl: inputImageUrl.value,
      inputImageDataPreview: inputImageDataPreview.value,
      outputImageUrl: outputImageUrl.value,
      outputImageDataPreview: outputImageDataPreview.value,
    },
  };
}

const variantChangeScopes = new Set(['material-only', 'soft-decoration', 'lighting', 'furniture-layout', 'color-palette', 'full-design']);
const variantLocks = new Set(['structure', 'space-layout', 'fixed-hard-decoration', 'camera', 'walls-openings', 'fixed-furniture', 'floor-material', 'ceiling', 'main-color']);
const defaultDesignVariantChangeVariables = ['material-system', 'color-system', 'lighting-atmosphere', 'soft-decoration-richness', 'decoration-details'];
const MAX_DESIGN_VARIANT_BATCH = Number(process.env.MAX_DESIGN_VARIANT_BATCH || 8);
const designVariantPackIds = new Set(['interior-common', 'commercial', 'office', 'hotel', 'facade']);

const materialReplaceObjectTypes = new Set(['floor', 'wall', 'ceiling', 'cabinet', 'sofa', 'table-chair', 'lighting', 'plant', 'artwork', 'decor', 'door-window', 'feature-wall', 'other']);
const materialReplaceMaterials = new Set(['light-wood', 'dark-wood', 'walnut', 'microcement', 'rock-slab', 'marble', 'terrazzo', 'tile', 'leather', 'fabric', 'metal', 'glass', 'art-paint', 'linear-light', 'warm-light-strip', 'plant', 'custom']);
const materialReplacementModes = new Set(['object-category', 'material-category', 'smart-select']);
const materialCategories = new Set(['wood', 'stone', 'metal', 'glass', 'fabric', 'leather', 'tile', 'paint', 'concrete', 'custom']);
const materialReplacementTargetScopes = new Set(['all-scene', 'selected-region', 'current-object']);
const materialPatternScales = new Set(['small', 'medium', 'large']);
const materialDirections = new Set(['auto', 'horizontal', 'vertical', 'diagonal', 'herringbone']);
const materialFinishes = new Set(['matte', 'satin', 'glossy', 'rough']);
const materialReplaceScopes = new Set(['material-only', 'material-and-soft-decor', 'creative']);
const materialTextureAlignments = new Set(['auto', 'surface', 'center', 'edge', 'custom-origin']);
const objectInsertSurfaces = new Set(['floor', 'wall', 'ceiling', 'tabletop', 'outdoor-ground', 'auto']);
const objectInsertTypes = new Set([
  'sofa',
  'chair',
  'table',
  'lamp',
  'plant',
  'artwork',
  'sculpture',
  'car',
  'person',
  'tree',
  'signage',
  'logo',
  'wall-text',
  'hospital-signage',
  'brand-signage',
  'poster',
  'wayfinding',
  'screen-content',
  'custom',
]);
const objectFidelities = new Set(['strict', 'balanced', 'loose']);
const objectInsertCandidateStrategies = new Set(['strict-placement', 'natural-fit', 'object-fidelity', 'scene-harmony']);

function normalizeDesignVariantConfig(
  mode: GenerationRecord['mode'],
  config: Record<string, unknown>,
): { ok: true } | { ok: false; error: ApiError } {
  if (mode === 'floorplan') {
    return { ok: true };
  }
  if (mode !== 'design-variants') {
    const isFreeReferenceStep = config.step === 'free_reference_image' || config.generationStep === 'free_reference_image';
    config.batchCount = mode === 'material-replace' || isFreeReferenceStep
      ? config.batchCount
      : isObjectInsertRequestConfig(config) ? readObjectInsertCandidateCount(config) : 1;
    delete config.variantStrategy;
    delete config.variantStyles;
    delete config.selectedStyleIds;
    delete config.variantNames;
    delete config.variantChangeScope;
    delete config.variantLocks;
    delete config.variantStrategyNotes;
    delete config.variantDiversity;
    delete config.variantMatrixVariables;
    delete config.variantVariableLocks;
    delete config.variantMatrix;
    delete config.retryVariantIndex;
    delete config.targetVariantIndex;
    delete config.stylePackId;
    delete config.customStyleLabel;
    delete config.qualityPreset;
    return { ok: true };
  }

  const requestedBatchCount = typeof config.batchCount === 'number' ? config.batchCount : undefined;
  const retryVariantIndex = readDesignRetryVariantIndex(config);
  const isSingleVariantRetry = typeof retryVariantIndex === 'number' && requestedBatchCount === 1;
  const batchCount = isSingleVariantRetry ? 1 : requestedBatchCount ?? 1;
  if ((batchCount !== 1 && batchCount !== 2 && batchCount !== 4 && batchCount !== 6 && batchCount !== 8) || batchCount > MAX_DESIGN_VARIANT_BATCH) {
    return {
      ok: false,
      error: {
        message: '方案数量只能为 1、2、4、6 或 8',
        code: 'GENERATION_JOB_BATCH_COUNT_INVALID',
      },
    };
  }

  const variantStrategy = config.variantStrategy === undefined ? 'style-matrix' : config.variantStrategy;
  if (variantStrategy !== 'style-matrix' && variantStrategy !== 'same-style') {
    return {
      ok: false,
      error: {
        message: 'variantStrategy must be style-matrix or same-style.',
        code: 'GENERATION_JOB_VARIANT_STRATEGY_INVALID',
      },
    };
  }

  const requestedStyles = Array.isArray(config.variantStyles)
    ? config.variantStyles.filter(isDesignVariantStylePresetId)
    : [];
  const variantCount = readDesignVariantCount(batchCount);
  const styles = assignDesignVariantStylePresets(variantCount, requestedStyles).map(style => style.id);

  config.batchCount = batchCount;
  if (isSingleVariantRetry) {
    config.retryVariantIndex = retryVariantIndex;
    config.targetVariantIndex = retryVariantIndex;
  } else {
    delete config.retryVariantIndex;
    delete config.targetVariantIndex;
  }
  config.variantStrategy = variantStrategy;
  config.variantStyles = styles.slice(0, batchCount);
  config.selectedStyleIds = config.variantStyles;
  config.qualityPreset = designVariantQualityPreset;
  config.qualityMode = 'high';
  config.apiyiImageSize = '4K';
  config.preserveArchitecture = true;
  config.preserveSpatialLayout = true;
  config.preserveCamera = true;
  config.preserveHardscapeFramework = true;
  config.preserveFurnitureLayout = true;
  config.variantChangeScope = typeof config.variantChangeScope === 'string' && variantChangeScopes.has(config.variantChangeScope)
    ? config.variantChangeScope
    : 'full-design';
  config.variantLocks = Array.isArray(config.variantLocks)
    ? config.variantLocks.filter((item): item is string => typeof item === 'string' && variantLocks.has(item))
    : ['structure', 'space-layout', 'fixed-hard-decoration', 'camera'];
  config.variantStrategyNotes = readStringArray(config.variantStrategyNotes)
    .slice(0, batchCount)
    .map(item => item.trim().slice(0, 200));
  config.variantDiversity = readDesignVariantDiversity(config.variantDiversity);
  config.variantMatrixVariables = readDesignVariantVariableKeys(config.variantMatrixVariables, defaultDesignVariantChangeVariables);
  config.variantVariableLocks = readDesignVariantVariableKeys(config.variantVariableLocks, []);
  config.variantMatrix = normalizeDesignVariantMatrix(config.variantMatrix, batchCount, retryVariantIndex);
  config.stylePackId = typeof config.stylePackId === 'string' && designVariantPackIds.has(config.stylePackId) ? config.stylePackId : 'interior-common';
  config.variantNames = readStringArray(config.variantNames)
    .slice(0, batchCount)
    .map(item => item.trim())
    .filter(Boolean);
  config.preserveStructure = config.preserveStructure !== false;
  config.preserveCamera = config.preserveCamera !== false;
  config.strength = config.strength === 'subtle' || config.strength === 'strong' ? config.strength : 'balanced';
  if (typeof config.customPrompt !== 'string' || config.customPrompt.trim().length === 0) delete config.customPrompt;
  else config.customPrompt = config.customPrompt.trim();
  if (typeof config.customStyleLabel !== 'string' || config.customStyleLabel.trim().length === 0) delete config.customStyleLabel;
  else config.customStyleLabel = config.customStyleLabel.trim();
  return { ok: true };
}

function readDesignRetryVariantIndex(config: Record<string, unknown>): number | undefined {
  const raw = typeof config.targetVariantIndex === 'number'
    ? config.targetVariantIndex
    : typeof config.retryVariantIndex === 'number'
      ? config.retryVariantIndex
      : undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return undefined;
  const index = Math.floor(raw);
  return index >= 0 && index <= 7 ? index : undefined;
}

type MaterialSelectionModeLike = 'semantic-auto' | 'smart-select';
type MaskWorkflowModeLike = 'none' | 'smart';
type MaterialReplacementModeLike = 'object-category' | 'material-category' | 'smart-select';
type MaterialReplacementTargetScopeLike = 'all-scene' | 'selected-region' | 'current-object';

function readSelectionMode(value: unknown): MaterialSelectionModeLike | null {
  return value === 'semantic-auto' || value === 'smart-select'
    ? value
    : null;
}

function readMaterialReplacementMode(value: unknown): MaterialReplacementModeLike | null {
  if (materialReplacementModes.has(value as string)) return value as MaterialReplacementModeLike;
  if (value === 'object-target') return 'object-category';
  if (value === 'smart-selection') return 'smart-select';
  return null;
}

function readMaterialReplacementScope(value: unknown): MaterialReplacementTargetScopeLike | null {
  if (materialReplacementTargetScopes.has(value as string)) return value as MaterialReplacementTargetScopeLike;
  if (value === 'all_scene') return 'all-scene';
  if (value === 'selected_region') return 'selected-region';
  if (value === 'current_object') return 'current-object';
  return null;
}

function normalizeMaterialReplaceConfig(
  mode: GenerationRecord['mode'],
  config: Record<string, unknown>,
): { ok: true } | { ok: false; error: ApiError } {
  if (mode !== 'material-replace') {
    delete config.targetObjectType;
    delete config.replacementTarget;
    delete config.editingScope;
    delete config.replacementStrategy;
    delete config.preserveUnmaskedArea;
    delete config.materialReplacementMode;
    delete config.materialReplaceMode;
    delete config.materialCategory;
    delete config.replacementScope;
    delete config.targetObjectCategory;
    delete config.confirmedSelectionMask;
    delete config.targetMaterial;
    delete config.customMaterialPrompt;
    delete config.materialReferenceAssetIds;
    delete config.materialPatternScale;
    delete config.materialDirection;
    delete config.materialFinish;
    delete config.materialReplaceScope;
    delete config.preserveLighting;
    delete config.semanticObjectSelections;
    delete config.materialRealSizeMm;
    delete config.materialJointWidthMm;
    delete config.enablePhysicalMaterialLayout;
    delete config.materialTextureAlignment;
    delete config.materialTextureOrigin;
    delete config.materialCandidateCount;
    delete config.selectionMode;
    delete config.maskSelectionMode;
    delete config.maskWorkflowMode;
    delete config.maskWorkflowActive;
    delete config.smartSelectionStatus;
    delete config.smartSelectionConfirmed;
    delete config.smartMaskConfirmed;
    delete config.smartMaskIsRefining;
    delete config.smartMaskStage;
    delete config.smartMaskDetectedObject;
    delete config.smartMaskConfidence;
    delete config.smartMaskRefinementMethod;
    delete config.semanticAssistFromSelection;
    delete config.confirmedSmartMaskAssetId;
    delete config.confirmedManualMaskAssetId;
    return { ok: true };
  }

  const requestedCandidateCount = config.materialCandidateCount ?? config.batchCount;
  const isLegacySingleResult = requestedCandidateCount === undefined
    || (config.materialCandidateCount === undefined && requestedCandidateCount === 1);
  const candidateCount = isLegacySingleResult ? 1 : requestedCandidateCount;
  if (candidateCount !== 1 && candidateCount !== 2 && candidateCount !== 3 && candidateCount !== 4) {
    return { ok: false, error: { message: '材质铺贴候选数只支持 1、2、3 或 4。', code: 'GENERATION_JOB_MATERIAL_CANDIDATE_COUNT_INVALID' } };
  }
  if (candidateCount === 1) delete config.materialCandidateCount;
  else config.materialCandidateCount = candidateCount;
  config.batchCount = candidateCount;
  config.editTarget = 'material';
  const rawRequestedMaterialReplacementMode = typeof config.materialReplacementMode === 'string'
    ? config.materialReplacementMode
    : typeof config.materialReplaceMode === 'string'
      ? config.materialReplaceMode
      : undefined;
  const requestedMaterialReplacementMode = readMaterialReplacementMode(rawRequestedMaterialReplacementMode);
  if (rawRequestedMaterialReplacementMode !== undefined && !requestedMaterialReplacementMode) {
    return { ok: false, error: { message: 'materialReplacementMode must be object-category, material-category, or smart-select.', code: 'GENERATION_JOB_MATERIAL_REPLACE_MODE_INVALID' } };
  }
  const materialReplacementMode: MaterialReplacementModeLike = requestedMaterialReplacementMode || (
    typeof config.materialCategory === 'string' && materialCategories.has(config.materialCategory)
      ? 'material-category'
      : config.editMode === 'mask' || config.maskWorkflowActive === true || isMaskMode(config.maskMode) || isNonEmptyString(config.maskAssetId)
        ? 'smart-select'
        : 'object-category'
  );
  const requestedReplacementScope = typeof config.replacementScope === 'string' ? config.replacementScope : undefined;
  const normalizedRequestedReplacementScope = readMaterialReplacementScope(requestedReplacementScope);
  if (requestedReplacementScope !== undefined && !normalizedRequestedReplacementScope) {
    return { ok: false, error: { message: 'replacementScope must be all-scene, selected-region, or current-object.', code: 'GENERATION_JOB_MATERIAL_REPLACEMENT_SCOPE_INVALID' } };
  }
  let replacementScope: MaterialReplacementTargetScopeLike = normalizedRequestedReplacementScope || (
    materialReplacementMode === 'material-category'
      ? 'all-scene'
      : materialReplacementMode === 'object-category'
        ? 'current-object'
        : 'selected-region'
  );
  const requestedMaskWorkflowMode = typeof config.maskWorkflowMode === 'string' ? config.maskWorkflowMode : undefined;
  if (
    requestedMaskWorkflowMode !== undefined
    && requestedMaskWorkflowMode !== 'none'
    && requestedMaskWorkflowMode !== 'smart'
  ) {
    return { ok: false, error: { message: 'maskWorkflowMode must be none or smart.', code: 'GENERATION_JOB_MASK_WORKFLOW_MODE_INVALID' } };
  }
  const requestedSelectionMode = readSelectionMode(config.selectionMode);
  if (typeof config.selectionMode === 'string' && !requestedSelectionMode) {
    return { ok: false, error: { message: 'selectionMode must be semantic-auto or smart-select.', code: 'GENERATION_JOB_SELECTION_MODE_INVALID' } };
  }
  const selectionMode: MaterialSelectionModeLike = materialReplacementMode === 'smart-select' || replacementScope === 'selected-region'
    ? 'smart-select'
    : 'semantic-auto';
  if (materialReplacementMode === 'smart-select') {
    replacementScope = 'selected-region';
  }
  config.materialReplacementMode = materialReplacementMode;
  config.materialReplaceMode = materialReplacementMode;
  config.replacementScope = replacementScope;
  config.selectionMode = selectionMode;
  const maskWorkflowMode: MaskWorkflowModeLike = selectionMode === 'semantic-auto'
    ? 'none'
    : 'smart';
  config.maskWorkflowMode = maskWorkflowMode;
  config.maskWorkflowActive = maskWorkflowMode !== 'none';
  config.editMode = maskWorkflowMode === 'none' ? 'smart-type' : 'mask';
  if (maskWorkflowMode !== 'none') {
    if (config.maskSelectionMode === undefined || config.maskSelectionMode === null || config.maskSelectionMode === '') {
      config.maskSelectionMode = 'smart';
    } else if (config.maskSelectionMode !== 'smart') {
      return { ok: false, error: { message: 'maskSelectionMode must be smart for material replacement.', code: 'GENERATION_JOB_MASK_SELECTION_MODE_INVALID' } };
    }
    config.maskSelectionMode = 'smart';
    const explicitSmartSelectionConfirmed = config.confirmedSelectionMask === true || config.smartSelectionConfirmed === true || config.smartMaskConfirmed === true;
    const explicitSmartSelectionUnconfirmed = config.confirmedSelectionMask === false || config.smartSelectionConfirmed === false || config.smartMaskConfirmed === false;
    config.smartSelectionConfirmed = explicitSmartSelectionConfirmed
      || (!explicitSmartSelectionUnconfirmed && (isMaskMode(config.maskMode) || isNonEmptyString(config.maskAssetId)));
    config.smartMaskConfirmed = config.smartSelectionConfirmed;
    config.confirmedSelectionMask = config.smartSelectionConfirmed;
    config.semanticAssistFromSelection = config.semanticAssistFromSelection !== false;
    delete config.smartSelectionStatus;
    delete config.smartMaskStage;
    delete config.smartMaskIsRefining;
    if (typeof config.smartMaskDetectedObject === 'string' && config.smartMaskDetectedObject.trim()) {
      config.smartMaskDetectedObject = config.smartMaskDetectedObject.trim().slice(0, 64);
    } else {
      delete config.smartMaskDetectedObject;
    }
    config.smartMaskConfidence = normalizeBoundedNumber(config.smartMaskConfidence, 0, 0, 1);
    if (typeof config.smartMaskRefinementMethod === 'string' && config.smartMaskRefinementMethod.trim()) {
      config.smartMaskRefinementMethod = config.smartMaskRefinementMethod.trim().slice(0, 80);
    } else {
      delete config.smartMaskRefinementMethod;
    }
  } else {
    delete config.maskSelectionMode;
    delete config.smartSelectionStatus;
    delete config.smartSelectionConfirmed;
    delete config.smartMaskConfirmed;
    delete config.smartMaskStage;
    delete config.smartMaskIsRefining;
    delete config.smartMaskDetectedObject;
    delete config.smartMaskConfidence;
    delete config.smartMaskRefinementMethod;
    delete config.semanticAssistFromSelection;
    delete config.confirmedSmartMaskAssetId;
    delete config.confirmedManualMaskAssetId;
    delete config.confirmedSelectionMask;
  }
  config.preserveLighting = config.preserveLighting !== false;
  config.preserveGeometry = config.preserveGeometry !== false;
  config.preserveStructure = config.preserveStructure !== false;
  config.strength = config.strength === 'subtle' || config.strength === 'strong' ? config.strength : 'balanced';
  config.materialPatternScale = typeof config.materialPatternScale === 'string' && materialPatternScales.has(config.materialPatternScale) ? config.materialPatternScale : 'medium';
  config.materialDirection = typeof config.materialDirection === 'string' && materialDirections.has(config.materialDirection) ? config.materialDirection : 'auto';
  config.materialFinish = typeof config.materialFinish === 'string' && materialFinishes.has(config.materialFinish) ? config.materialFinish : 'matte';
  config.materialReplaceScope = typeof config.materialReplaceScope === 'string' && materialReplaceScopes.has(config.materialReplaceScope) ? config.materialReplaceScope : 'material-only';
  if (config.materialReplacementMode === 'material-category') {
    if (typeof config.materialCategory !== 'string' || !materialCategories.has(config.materialCategory)) {
      return { ok: false, error: { message: '请选择材质类别', code: 'GENERATION_JOB_MATERIAL_CATEGORY_REQUIRED' } };
    }
  } else {
    delete config.materialCategory;
  }
  config.enablePhysicalMaterialLayout = config.enablePhysicalMaterialLayout === true;
  if (config.enablePhysicalMaterialLayout) {
    config.materialRealSizeMm = normalizeBoundedNumber(config.materialRealSizeMm, 600, 20, 5000);
    config.materialJointWidthMm = normalizeBoundedNumber(config.materialJointWidthMm, 2, 0, 50);
  } else {
    delete config.materialRealSizeMm;
    delete config.materialJointWidthMm;
  }
  config.materialTextureAlignment = typeof config.materialTextureAlignment === 'string' && materialTextureAlignments.has(config.materialTextureAlignment) ? config.materialTextureAlignment : 'auto';
  config.materialTextureOrigin = normalizeMaterialTextureOrigin(config.materialTextureOrigin);
  config.semanticObjectSelections = normalizeSemanticObjectSelections(config.semanticObjectSelections);
  config.feather = normalizeBoundedNumber(config.feather, 0, 0, 30);
  config.maskExpansion = normalizeBoundedNumber(config.maskExpansion, 0, -30, 30);

  if (config.selectionMode === 'smart-select') {
    delete config.targetObjectCategory;
    delete config.targetObjectType;
    delete config.replacementTarget;
  }

  const rawTargetObjectCategory = config.targetObjectCategory ?? config.targetObjectType;
  if (rawTargetObjectCategory === undefined || rawTargetObjectCategory === null || rawTargetObjectCategory === '') {
    delete config.targetObjectCategory;
    delete config.targetObjectType;
  } else if (typeof rawTargetObjectCategory !== 'string' || !materialReplaceObjectTypes.has(rawTargetObjectCategory)) {
    return { ok: false, error: { message: 'targetObjectCategory is invalid.', code: 'GENERATION_JOB_MATERIAL_TARGET_OBJECT_INVALID' } };
  } else {
    config.targetObjectCategory = rawTargetObjectCategory;
    config.targetObjectType = rawTargetObjectCategory;
  }

  if (config.replacementTarget !== undefined && config.replacementTarget !== null && config.replacementTarget !== '') {
    if (!normalizeReplacementTarget(config.replacementTarget)) {
      return { ok: false, error: { message: '替换目标类型无效，请重新选择。', code: 'GENERATION_JOB_REPLACEMENT_TARGET_INVALID' } };
    }
  }
  const replacementTarget = resolveReplacementTargetFromConfig(config);
  if (replacementTarget) config.replacementTarget = replacementTarget;
  else delete config.replacementTarget;
  if (config.materialReplacementMode !== 'object-category') {
    delete config.targetObjectCategory;
    delete config.targetObjectType;
    delete config.replacementTarget;
  }
  config.preserveUnmaskedArea = true;

  if (config.targetMaterial !== undefined && config.targetMaterial !== null && config.targetMaterial !== '') {
    if (typeof config.targetMaterial !== 'string' || !materialReplaceMaterials.has(config.targetMaterial)) {
      return { ok: false, error: { message: 'targetMaterial is invalid.', code: 'GENERATION_JOB_MATERIAL_TARGET_INVALID' } };
    }
  } else {
    delete config.targetMaterial;
  }

  if (typeof config.customMaterialPrompt === 'string' && config.customMaterialPrompt.trim().length > 0) {
    config.customMaterialPrompt = config.customMaterialPrompt.trim();
  } else {
    delete config.customMaterialPrompt;
  }

  const materialReferenceAssetIds = readStringArray(config.materialReferenceAssetIds);
  const requiresObjectTarget = config.materialReplacementMode === 'object-category';
  if (requiresObjectTarget && !config.replacementTarget) {
    return {
      ok: false,
      error: {
        message: '请选择要替换的对象类别',
        code: 'GENERATION_JOB_MATERIAL_TARGET_OBJECT_REQUIRED',
      },
    };
  }

  if (!config.targetMaterial && materialReferenceAssetIds.length === 0 && !config.customMaterialPrompt) {
    return {
      ok: false,
      error: {
        message: '请选择目标材质、上传贴图，或输入替换描述',
        code: 'GENERATION_JOB_MATERIAL_TARGET_REQUIRED',
      },
    };
  }

  if (config.materialReferenceAssetIds !== undefined && !isStringArrayWithLimit(config.materialReferenceAssetIds, 3)) {
    return { ok: false, error: { message: 'materialReferenceAssetIds must contain at most 3 asset ids.', code: 'GENERATION_JOB_MATERIAL_REFERENCES_INVALID' } };
  }

  return { ok: true };
}

const planDrawingTypes = new Set(['residential', 'commercial', 'office', 'hotel', 'landscape', 'site-plan', 'custom']);
const planExpressionTemplates = new Set(['zoning-color', 'colored-plan', 'landscape-plan', 'furniture-enhance', 'annotation-plan', 'circulation-analysis']);
const floorPlanExpressionModes = new Set(['precise-material', 'three-dimensional', 'analysis', 'multi-option']);
const floorPlanTextLanguages = new Set(['zh-CN', 'en', 'none']);

function normalizePlanColorizeConfig(
  mode: GenerationRecord['mode'],
  config: Record<string, unknown>,
): { ok: true } | { ok: false; error: ApiError } {
  if (mode === 'floorplan') {
    return { ok: true };
  }
  if (mode !== 'plan-colorize') {
    delete config.drawingType;
    delete config.template;
    delete config.enableZoningColor;
    delete config.enableRoomLabels;
    delete config.enableFurnitureEnhance;
    delete config.enableCirculationArrows;
    delete config.enableScaleEnhance;
    delete config.enableLandscapeFill;
    delete config.preserveLinework;
    delete config.manualRoomLabels;
    delete config.planColorizeBatchEnabled;
    delete config.planColorizeStyleIds;
    delete config.planColorizeStyleNames;
    delete config.planColorizeStylePromptHints;
    delete config.selectedStyleId;
    delete config.selectedStyleName;
    delete config.selectedStylePromptHint;
    delete config.batchGroupId;
    return { ok: true };
  }

  config.drawingType = typeof config.drawingType === 'string' && planDrawingTypes.has(config.drawingType) ? config.drawingType : 'residential';
  config.template = typeof config.template === 'string' && planExpressionTemplates.has(config.template) ? config.template : 'colored-plan';
  config.enableZoningColor = config.enableZoningColor !== false;
  config.enableRoomLabels = config.enableRoomLabels === true;
  config.enableFurnitureEnhance = config.enableFurnitureEnhance !== false;
  config.enableCirculationArrows = config.enableCirculationArrows === true;
  config.enableScaleEnhance = config.enableScaleEnhance !== false;
  config.enableLandscapeFill = config.enableLandscapeFill === true;
  config.preserveLinework = config.preserveLinework !== false;
  config.manualRoomLabels = readStringArray(config.manualRoomLabels).slice(0, 24);
  const requestedStyleIds = readStringArray(config.planColorizeStyleIds).slice(0, maxPlanColorizeBatchCount);
  const selectedStyleId = typeof config.selectedStyleId === 'string' && config.selectedStyleId.trim().length > 0
    ? config.selectedStyleId.trim()
    : defaultPlanColorizeStyleId;
  const styles = resolvePlanColorizeStyles(requestedStyleIds.length > 0 ? requestedStyleIds : selectedStyleId, selectedStyleId)
    .slice(0, maxPlanColorizeBatchCount);
  const primaryStyle = styles[0];
  config.batchCount = styles.length;
  config.planColorizeBatchEnabled = styles.length > 1 || config.planColorizeBatchEnabled === true;
  config.planColorizeStyleIds = styles.map(style => style.id);
  config.planColorizeStyleNames = styles.map(style => style.name);
  config.planColorizeStylePromptHints = styles.map(style => style.promptHint);
  config.selectedStyleId = primaryStyle.id;
  config.selectedStyleName = primaryStyle.name;
  config.selectedStylePromptHint = primaryStyle.promptHint;
  config.batchGroupId = typeof config.batchGroupId === 'string' && config.batchGroupId.trim().length > 0
    ? config.batchGroupId.trim().slice(0, 120)
    : `plan-colorize-${Date.now()}-${randomBytes(4).toString('hex')}`;
  if (typeof config.customPrompt !== 'string' || config.customPrompt.trim().length === 0) delete config.customPrompt;
  else config.customPrompt = config.customPrompt.trim();
  return { ok: true };
}

function normalizeFloorplanConfig(
  mode: GenerationRecord['mode'],
  config: Record<string, unknown>,
): { ok: true } | { ok: false; error: ApiError } {
  if (mode !== 'floorplan') {
    delete config.floorplanOutputMode;
    delete config.floorplanVariantType;
    delete config.floorplanVariantFocus;
    delete config.floorplanRenderMode;
    delete config.lineworkPreservation;
    delete config.enableLegend;
    delete config.enableAreaText;
    delete config.enableMaterialLegend;
    delete config.floorplanTemplateId;
    delete config.floorplanRoomLabels;
    delete config.floorplanStyleTemplateIds;
    delete config.floorplanStyleTemplateNames;
    delete config.floorplanLayoutVariantIds;
    delete config.floorplanLayoutVariantNames;
    return { ok: true };
  }

  const outputMode = config.floorplanOutputMode === 'multi' ? 'multi' : 'single';
  config.floorplanOutputMode = outputMode;
  config.floorplanRenderMode = readFloorplanRenderMode(config.floorplanRenderMode);
  config.lineworkPreservation = readLineworkPreservation(config.lineworkPreservation);
  config.enableLegend = config.enableLegend === true;
  config.enableAreaText = config.enableAreaText === true;
  config.enableMaterialLegend = config.enableMaterialLegend === true;
  config.floorplanTemplateId = findFloorplanColorTemplate(config.floorplanTemplateId)?.id || 'residential-warm-wood';
  config.floorplanRoomLabels = normalizeFloorplanRoomLabels(config.floorplanRoomLabels);
  if (outputMode !== 'multi') {
    config.batchCount = 1;
    delete config.floorplanVariantType;
    delete config.floorplanVariantFocus;
    delete config.floorplanStyleTemplateIds;
    delete config.floorplanStyleTemplateNames;
    delete config.floorplanLayoutVariantIds;
    delete config.floorplanLayoutVariantNames;
    delete config.variantNames;
    delete config.batchGroupId;
    return { ok: true };
  }

  const variantIndex = typeof config.variantIndex === 'number' && Number.isInteger(config.variantIndex)
    ? config.variantIndex
    : null;
  const isSingleVariantJob = variantIndex !== null && config.batchCount === 1;
  const batchCount = isSingleVariantJob ? 1 : resolveFloorplanBatchCount(config.batchCount);
  config.batchCount = batchCount;
  config.floorplanVariantType = readFloorplanVariantType(config.floorplanVariantType);
  config.floorplanVariantFocus = readFloorplanVariantFocus(config.floorplanVariantFocus);
  const plans = resolveFloorplanVariantPlans(config, batchCount);
  const primaryPlan = plans[0];
  config.floorplanStyleTemplateIds = plans.map(plan => plan.selectedStyleId).filter(isNonEmptyString);
  config.floorplanStyleTemplateNames = plans.map(plan => plan.selectedStyleName).filter(isNonEmptyString);
  config.floorplanLayoutVariantIds = plans.map(plan => plan.layoutVariantId).filter(isNonEmptyString);
  config.floorplanLayoutVariantNames = plans.map(plan => plan.layoutVariantName).filter(isNonEmptyString);
  config.variantNames = plans.map(plan => plan.variantName);
  if (isSingleVariantJob) {
    config.variantIndex = variantIndex;
    config.schemeName = typeof config.schemeName === 'string' && config.schemeName.trim().length > 0
      ? config.schemeName.trim().slice(0, 120)
      : primaryPlan?.variantName;
    config.selectedStyleId = typeof config.selectedStyleId === 'string' && config.selectedStyleId.trim().length > 0 ? config.selectedStyleId.trim() : primaryPlan?.selectedStyleId;
    config.selectedStyleName = typeof config.selectedStyleName === 'string' && config.selectedStyleName.trim().length > 0 ? config.selectedStyleName.trim() : primaryPlan?.selectedStyleName;
    config.layoutVariantId = typeof config.layoutVariantId === 'string' && config.layoutVariantId.trim().length > 0 ? config.layoutVariantId.trim() : primaryPlan?.layoutVariantId;
    config.layoutVariantName = typeof config.layoutVariantName === 'string' && config.layoutVariantName.trim().length > 0 ? config.layoutVariantName.trim() : primaryPlan?.layoutVariantName;
    config.variantFocus = config.floorplanVariantType === 'mixed'
      ? 'mixed'
      : config.floorplanVariantFocus === 'furniture_layout'
        ? 'layout'
        : 'material';
  }
  config.batchGroupId = typeof config.batchGroupId === 'string' && config.batchGroupId.trim().length > 0
    ? config.batchGroupId.trim().slice(0, 120)
    : `floorplan-multi-${Date.now()}-${randomBytes(4).toString('hex')}`;
  config.preserveStructure = true;
  if (typeof config.customPrompt !== 'string' || config.customPrompt.trim().length === 0) delete config.customPrompt;
  else config.customPrompt = config.customPrompt.trim();
  return { ok: true };
}

function readFloorplanRenderMode(value: unknown): 'flat-color' | 'semi-3d' | 'presentation' {
  return value === 'flat-color' || value === 'presentation' || value === 'semi-3d' ? value : 'semi-3d';
}

function readLineworkPreservation(value: unknown): 'strict' | 'high' | 'medium' {
  return value === 'strict' || value === 'medium' || value === 'high' ? value : 'high';
}

function normalizeFloorplanRoomLabels(value: unknown): Array<{
  id: string;
  name: string;
  roomType: string;
  positionDescription: string;
  customTypeLabel?: string;
}> {
  const allowedRoomTypes = new Set(['living-room', 'dining-room', 'bedroom', 'kitchen', 'bathroom', 'balcony', 'entry', 'study', 'office', 'commercial', 'custom']);
  if (!Array.isArray(value)) return [];
  return value
    .filter(isRecord)
    .slice(0, 20)
    .map((item, index) => {
      const roomType = typeof item.roomType === 'string' && allowedRoomTypes.has(item.roomType) ? item.roomType : 'custom';
      const normalized = {
        id: typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 80) : `room-${index + 1}`,
        name: typeof item.name === 'string' && item.name.trim() ? item.name.trim().slice(0, 60) : `区域 ${index + 1}`,
        roomType,
        positionDescription: typeof item.positionDescription === 'string' ? item.positionDescription.trim().slice(0, 120) : '',
      };
      if (roomType === 'custom' && typeof item.customTypeLabel === 'string' && item.customTypeLabel.trim()) {
        return { ...normalized, customTypeLabel: item.customTypeLabel.trim().slice(0, 60) };
      }
      return normalized;
    });
}

function normalizeObjectPlacement(value: unknown): ObjectPlacementForRequest | null {
  if (!isRecord(value)) return null;
  const x = readFiniteNumber(value.x);
  const y = readFiniteNumber(value.y);
  const width = readFiniteNumber(value.width);
  const height = readFiniteNumber(value.height);
  const rotation = readFiniteNumber(value.rotation);
  if (x === null || y === null || width === null || height === null || rotation === null) return null;
  if (width <= 0 || height <= 0) return null;
  const normalizedBox = normalizeObjectPlacementBox(value.normalizedBox);
  const cornerPoints = normalizeObjectPlacementCornerPoints(value.cornerPoints);
  const surfacePlane = typeof value.surfacePlane === 'string' && objectInsertSurfaces.has(value.surfacePlane)
    ? value.surfacePlane as ObjectInsertSurface
    : undefined;
  return {
    x,
    y,
    width,
    height,
    rotation,
    anchor: value.anchor === 'center' ? 'center' : value.anchor === 'top-left' ? 'top-left' : undefined,
    cornerPoints: cornerPoints || undefined,
    normalizedBox: normalizedBox || undefined,
    surfacePlane,
    sizeLocked: value.sizeLocked === true,
  };
}

function normalizeObjectPlacementCornerPoints(value: unknown): ObjectPlacementForRequest['cornerPoints'] | null {
  if (!Array.isArray(value)) return null;
  const points = value
    .filter(isRecord)
    .map(point => {
      const x = readFiniteNumber(point.x);
      const y = readFiniteNumber(point.y);
      return x === null || y === null ? null : { x, y };
    })
    .filter((point): point is { x: number; y: number } => Boolean(point))
    .slice(0, 4);
  return points.length === 4 ? points : null;
}

function normalizeObjectPlacementBox(value: unknown): ObjectPlacementForRequest['normalizedBox'] | null {
  if (!isRecord(value)) return null;
  const x = readFiniteNumber(value.x);
  const y = readFiniteNumber(value.y);
  const width = readFiniteNumber(value.width);
  const height = readFiniteNumber(value.height);
  if (x === null || y === null || width === null || height === null) return null;
  if (width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

function readFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function validateGenerationJobCreateBody(
  body: unknown,
): {
  ok: true;
  value: Omit<Parameters<typeof createGenerationJob>[0], 'userId'>;
  requestedProvider: string | null;
} | { ok: false; error: ApiError } {
  if (!isRecord(body)) {
    return { ok: false, error: { message: 'Request body must be a JSON object.', code: 'INVALID_REQUEST_BODY' } };
  }

  if (!isNonEmptyString(body.projectId)) {
    return { ok: false, error: { message: 'projectId is required.', code: 'GENERATION_JOB_PROJECT_REQUIRED' } };
  }

  if (typeof body.prompt !== 'string') {
    return { ok: false, error: { message: 'prompt must be a string.', code: 'GENERATION_JOB_PROMPT_INVALID' } };
  }

  if (!isRecord(body.config)) {
    return { ok: false, error: { message: 'config must be an object.', code: 'GENERATION_JOB_CONFIG_INVALID' } };
  }

  let requestedMode = typeof body.mode === 'string' ? body.mode.trim() : body.mode;

  if (
    !Array.isArray(body.inputAssetIds) ||
    body.inputAssetIds.length === 0 ||
    !body.inputAssetIds.every(item => typeof item === 'string' && item.trim().length > 0)
  ) {
    return {
      ok: false,
      error: {
        message: requestedMode === 'design-variants'
          ? '请先上传或选择参考图'
          : requestedMode === 'plan-colorize'
            ? '请先上传或选择一张平面图'
          : 'inputAssetIds must contain at least one asset id.',
        code: 'GENERATION_JOB_INPUTS_INVALID',
      },
    };
  }

  const config: Record<string, unknown> = { ...body.config };
  delete config.designWorkflowId;
  delete config.designWorkflowNodeId;
  delete config.designWorkflowStageKey;
  const requestedProviderValue = body.provider ?? body.selectedProvider ?? config.aiProvider ?? config.selectedProvider;
  const requestedProvider = typeof requestedProviderValue === 'string' ? requestedProviderValue.trim() : null;
  const normalizedProvider = DEFAULT_IMAGE_GENERATION_PROVIDER;
  delete config.aiProvider;
  delete config.selectedProvider;
  delete config.provider;
  delete config.model;
  delete config.api_url;
  delete config.api_key;
  delete config.apiUrl;
  delete config.apiKey;
  const explicitTaskType = typeof body.taskType === 'string'
    ? body.taskType.trim()
    : typeof config.taskType === 'string'
      ? config.taskType.trim()
      : typeof config.panoramaTaskType === 'string'
        ? config.panoramaTaskType.trim()
        : '';
  const requestedPanoramaGenerationMode = requestedMode === 'panorama-generation' || explicitTaskType === 'panorama-generation';
  if (requestedMode === 'panorama-generation') {
    requestedMode = 'panorama-roam-render';
  }

  let stepCandidate = body.step !== undefined
    ? body.step
    : body.generationStep !== undefined
      ? body.generationStep
    : config.generationStep !== undefined
      ? config.generationStep
    : config.step !== undefined
      ? config.step
      : isRecord(config.objectInsert)
        ? 'object_insert'
        : undefined;
  if ((requestedMode === 'image_polish' || requestedMode === 'image_enhancement') && (stepCandidate === undefined || stepCandidate === null || stepCandidate === '')) {
    stepCandidate = 'image_polish';
  }
  if (requestedPanoramaGenerationMode && (stepCandidate === undefined || stepCandidate === null || stepCandidate === '')) {
    stepCandidate = 'panorama_quick_render';
  }
  if (stepCandidate !== undefined && stepCandidate !== null && stepCandidate !== '') {
    if (!isGenerationStep(stepCandidate)) {
      logGenerationJobModeStepDebug('step validation failed', { mode: requestedMode, step: stepCandidate });
      return { ok: false, error: { message: 'Generation step is invalid.', code: 'GENERATION_JOB_STEP_INVALID' } };
    }
    config.step = stepCandidate;
    config.generationStep = stepCandidate;
  }
  const generationStep = isGenerationStep(config.step) ? config.step : null;
  if (generationStep === 'image_polish' && (requestedMode === 'image_polish' || requestedMode === 'image_enhancement')) {
    if (process.env.NODE_ENV !== 'production') {
      console.debug({
        event: 'generation_mode_normalized',
        fromMode: requestedMode,
        toMode: 'inpaint',
        step: 'image_polish',
      });
    }
    requestedMode = 'inpaint';
  }
  if (!isGenerationMode(requestedMode)) {
    logGenerationJobModeStepDebug('mode validation failed', { mode: requestedMode, step: generationStep });
    return { ok: false, error: { message: 'Generation mode is invalid.', code: 'GENERATION_JOB_MODE_INVALID' } };
  }
  const generationMode = requestedMode;
  logGenerationJobModeStepDebug('validate body mode/step', { mode: generationMode, step: generationStep });
  if (generationStep === 'object_insert' && generationMode !== 'inpaint') {
    return {
      ok: false,
      error: {
        message: '元素植入应使用合法的局部编辑 mode=inpaint，并通过 step=object_insert 标识业务功能。',
        code: 'GENERATION_JOB_OBJECT_INSERT_MODE_INVALID',
      },
    };
  }
  if (generationStep === 'free_reference_image' && generationMode !== 'style-render') {
    return {
      ok: false,
      error: {
        message: '自由参考生图应使用 mode=style-render，并通过 step=free_reference_image 标识业务功能。',
        code: 'GENERATION_JOB_FREE_REFERENCE_MODE_INVALID',
      },
    };
  }
  if (generationStep === 'image_polish' && generationMode !== 'inpaint') {
    return {
      ok: false,
      error: {
        message: '质感提升应使用 mode=inpaint，并通过 step=image_polish 标识业务功能。',
        code: 'GENERATION_JOB_IMAGE_POLISH_MODE_INVALID',
      },
    };
  }
  if (config.sourceImageAssetId === undefined && isNonEmptyString(body.sourceImageAssetId)) {
    config.sourceImageAssetId = body.sourceImageAssetId.trim();
  }
  if (config.maskAssetId === undefined && isNonEmptyString(body.maskAssetId)) {
    config.maskAssetId = body.maskAssetId.trim();
  }
  if (config.maskMode === undefined && isMaskMode(body.maskMode)) {
    config.maskMode = body.maskMode;
  }
  if (config.maskMode === undefined && isNonEmptyString(config.maskAssetId)) {
    config.maskMode = 'asset-mask';
  }
  if (config.materialReferenceAssetIds === undefined && Array.isArray(body.materialReferenceAssetIds)) {
    config.materialReferenceAssetIds = body.materialReferenceAssetIds;
  }
  if (generationStep === 'free_reference_image') {
    const inputAssetIds = body.inputAssetIds.map(item => item.trim());
    const sourceImageAssetId = isNonEmptyString(config.sourceImageAssetId) ? config.sourceImageAssetId.trim() : inputAssetIds[0] || '';
    const referenceImageAssetIds = Array.from(new Set([
      ...readStringArray(config.referenceImageAssetIds),
      ...(isNonEmptyString(config.referenceImageAssetId) ? [config.referenceImageAssetId.trim()] : []),
      ...inputAssetIds.slice(1),
    ]))
      .filter(assetId => assetId !== sourceImageAssetId && inputAssetIds.includes(assetId))
      .slice(0, 6);
    if (!sourceImageAssetId || !inputAssetIds.includes(sourceImageAssetId)) {
      return { ok: false, error: { message: '自由参考生图需要原图素材。', code: 'GENERATION_JOB_FREE_REFERENCE_SOURCE_REQUIRED' } };
    }
    config.sourceImageAssetId = sourceImageAssetId;
    if (referenceImageAssetIds.length > 0) {
      config.referenceImageAssetIds = referenceImageAssetIds;
      config.referenceImageAssetId = referenceImageAssetIds[0];
      config.freeReferenceReferences = normalizeFreeReferenceReferences(config.freeReferenceReferences, referenceImageAssetIds);
    } else {
      delete config.freeReferenceReferences;
    }
    const requestedAspectRatio = normalizeFreeReferenceAspectRatio(config.freeReferenceAspectRatio);
    if (!requestedAspectRatio) {
      return { ok: false, error: { message: '自由参考生图比例不受支持。', code: 'GENERATION_JOB_FREE_REFERENCE_ASPECT_RATIO_INVALID' } };
    }
    const candidateCount = config.freeReferenceCandidateCount ?? config.batchCount ?? 1;
    if (candidateCount !== 1 && candidateCount !== 2 && candidateCount !== 4) {
      return { ok: false, error: { message: '自由参考生图候选数只支持 1、2 或 4。', code: 'GENERATION_JOB_FREE_REFERENCE_CANDIDATE_COUNT_INVALID' } };
    }
    config.freeReferenceAspectRatio = requestedAspectRatio;
    config.freeReferenceCandidateCount = candidateCount;
    config.batchCount = candidateCount;
    config.freeReferenceStructureControl = normalizeFreeReferenceStructureControl(config.freeReferenceStructureControl);
    config.freeReferenceWorkflowMode = config.freeReferenceWorkflowMode === 'quick-style'
      ? 'quick-style'
      : config.freeReferenceWorkflowMode === 'renovation'
        ? 'renovation'
        : 'custom';
    if (config.freeReferenceWorkflowMode === 'renovation') {
      config.renovationSourceType = config.renovationSourceType === 'old-renovation' ? 'old-renovation' : 'rough-shell';
      config.renovationSpaceType = typeof config.renovationSpaceType === 'string' ? config.renovationSpaceType.trim().slice(0, 40) : 'living-room';
      config.renovationStyleId = typeof config.renovationStyleId === 'string' ? config.renovationStyleId.trim().slice(0, 60) : 'modern-natural-wood';
    } else {
      delete config.renovationSourceType;
      delete config.renovationSpaceType;
      delete config.renovationStyleId;
    }
    config.targetAspectRatio = requestedAspectRatio === 'source'
      ? (typeof config.targetAspectRatio === 'string' ? config.targetAspectRatio : '1:1')
      : requestedAspectRatio;
    config.aspectRatio = config.targetAspectRatio;
    config.apiyiAspectRatio = requestedAspectRatio === 'source' ? undefined : requestedAspectRatio;
  } else {
    delete config.freeReferenceReferences;
  }
  if (generationStep === 'image_polish') {
    const inputAssetIds = body.inputAssetIds.map(item => item.trim());
    const sourceImageAssetId = isNonEmptyString(config.sourceImageAssetId) ? config.sourceImageAssetId.trim() : inputAssetIds[0] || '';
    if (!sourceImageAssetId || !inputAssetIds.includes(sourceImageAssetId)) {
      return { ok: false, error: { message: '请先上传原图。', code: 'GENERATION_JOB_IMAGE_POLISH_SOURCE_REQUIRED' } };
    }
    const imagePolishAspectRatio = normalizeImagePolishAspectRatio(config.aspectRatio);
    const imagePolishPrompts = resolveImagePolishPrompts({
      mode: readImagePolishModeInput(config.imagePolishMode),
      controls: isRecord(config.imagePolishControls) ? config.imagePolishControls : undefined,
      enhanceMaterials: config.enhanceMaterials === true,
      addPeople: config.addPeople,
      peopleLevel: config.peopleLevel,
      addPlants: config.addPlants,
      plantLevel: config.plantLevel,
      preserveStrictness: config.preserveStrictness,
      aspectRatio: imagePolishAspectRatio,
    });
    const imagePolishMode = imagePolishPrompts.mode;
    const imagePolishControls = imagePolishPrompts.controls;
    const imagePolishOptions = imagePolishPrompts.options;
    const enhanceMaterials = isImagePolishMaterializationMode(imagePolishMode);
    const promptMode = enhanceMaterials ? 'materialization' : imagePolishMode === 'standard' ? 'standard_polish' : 'conservative_polish';
    config.sourceImageAssetId = sourceImageAssetId;
    config.generationStep = 'image_polish';
    config.featureKey = 'image_polish';
    config.featureName = '质感提升';
    config.imagePolishMode = imagePolishMode;
    config.imagePolishControls = imagePolishControls;
    config.addPeople = imagePolishOptions.addPeople;
    config.peopleLevel = imagePolishOptions.peopleLevel;
    config.addPlants = imagePolishOptions.addPlants;
    config.plantLevel = imagePolishOptions.plantLevel;
    config.preserveStrictness = imagePolishOptions.preserveStrictness;
    config.enhanceMaterials = enhanceMaterials;
    config.promptMode = promptMode;
    config.batchCount = 1;
    config.targetCount = 1;
    config.prompt = imagePolishPrompts.prompt;
    config.negativePrompt = imagePolishPrompts.negativePrompt;
    config.changeStrength = enhanceMaterials ? 'medium' : 'weak';
    config.strength = enhanceMaterials ? 'balanced' : 'weak';
    config.styleStrength = enhanceMaterials ? 'medium' : 'low';
    config.preserveStructure = true;
    config.preserveCamera = true;
    config.preserveColor = imagePolishControls.colorPreservation !== 'off';
    config.preserveMaterialAppearance = !enhanceMaterials;
    config.preserveGeometry = true;
    config.aspectRatio = imagePolishAspectRatio;
    config.keepOriginalAspectRatio = imagePolishAspectRatio === 'source';
    if (imagePolishAspectRatio === 'source') {
      delete config.apiyiAspectRatio;
    } else {
      config.targetAspectRatio = imagePolishAspectRatio;
      config.apiyiAspectRatio = imagePolishAspectRatio;
    }
    delete config.maskMode;
    delete config.maskAssetId;
    delete config.referenceImageAssetId;
    delete config.referenceImageAssetIds;
    delete config.materialReferenceAssetIds;
    delete config.materialTextureAssetIds;
    delete config.furnitureReferenceAssetIds;
    delete config.objectReferenceAssetId;
    delete config.objectInsert;
    delete config.placementGuideAssetId;
    delete config.placementPreviewAssetId;
    delete config.placementMaskAssetId;
  }
  if (generationMode === 'material-replace') {
    const sourceImageAssetId = typeof config.sourceImageAssetId === 'string' ? config.sourceImageAssetId.trim() : '';
    if (!sourceImageAssetId || !body.inputAssetIds.includes(sourceImageAssetId)) {
      return { ok: false, error: { message: '请先上传或选择一张图片。', code: 'GENERATION_JOB_SOURCE_IMAGE_REQUIRED' } };
    }
    config.sourceImageAssetId = sourceImageAssetId;
  }
  const variantConfig = normalizeDesignVariantConfig(generationMode, config);
  if (variantConfig.ok === false) {
    return { ok: false, error: variantConfig.error };
  }
  const floorplanConfig = normalizeFloorplanConfig(generationMode, config);
  if (floorplanConfig.ok === false) {
    return { ok: false, error: floorplanConfig.error };
  }
  const materialReplaceConfig = normalizeMaterialReplaceConfig(generationMode, config);
  if (materialReplaceConfig.ok === false) {
    return { ok: false, error: materialReplaceConfig.error };
  }
  const planColorizeConfig = normalizePlanColorizeConfig(generationMode, config);
  if (planColorizeConfig.ok === false) {
    return { ok: false, error: planColorizeConfig.error };
  }
  normalizeFloorPlanExpressionConfig(generationMode, config);
  const floorPlanMaterialPromptInput = readFloorPlanMaterialPromptInput(config);
  if (config.floorPlanMaterialMapping === true) {
    if (generationMode !== 'plan-colorize' || generationStep !== 'plan_colorize' || !floorPlanMaterialPromptInput) {
      return { ok: false, error: { message: '区域材质彩平配置无效。', code: 'FLOOR_PLAN_MATERIAL_GENERATION_CONFIG_INVALID' } };
    }
    config.sourceImageAssetId = floorPlanMaterialPromptInput.sourceAssetId;
    config.floorPlanControlAssetId = floorPlanMaterialPromptInput.controlAssetId;
    config.floorPlanRegionSetId = floorPlanMaterialPromptInput.regionSetId;
    config.floorPlanMaterialAssignments = floorPlanMaterialPromptInput.assignments;
    config.floorPlanMaterialReferenceAssetIds = floorPlanMaterialPromptInput.referenceAssetIds || [];
    config.batchCount = 1;
    config.planColorizeBatchEnabled = false;
    const explicitPlanSize = typeof config.apiyiImageSize === 'string'
      ? config.apiyiImageSize
      : typeof config.imageSize === 'string'
        ? config.imageSize
        : '';
    config.apiyiImageSize = explicitPlanSize === '1K' || explicitPlanSize === '4K' ? explicitPlanSize : '2K';
  }
  if (generationMode === 'model-render') {
    if (!isNonEmptyString(config.sourceImageAssetId) && !isNonEmptyString(config.snapshotAssetId)) {
      return { ok: false, error: { message: 'sourceImageAssetId is required for model-render jobs.', code: 'GENERATION_JOB_SNAPSHOT_ASSET_REQUIRED' } };
    }
    if (isNonEmptyString(config.sourceImageAssetId)) config.sourceImageAssetId = config.sourceImageAssetId.trim();
    if (isNonEmptyString(config.snapshotAssetId)) config.snapshotAssetId = config.snapshotAssetId.trim();
    if (isNonEmptyString(config.sourceModelAssetId)) config.sourceModelAssetId = config.sourceModelAssetId.trim();
    config.modelViewBookmarkId = isNonEmptyString(config.modelViewBookmarkId) ? config.modelViewBookmarkId.trim().slice(0, 160) : undefined;
    config.modelViewBookmarkName = isNonEmptyString(config.modelViewBookmarkName) ? config.modelViewBookmarkName.trim().slice(0, 120) : undefined;
    config.modelCameraPreset = config.modelCameraPreset === 'interior'
      || config.modelCameraPreset === 'exterior-front'
      || config.modelCameraPreset === 'exterior-side'
      || config.modelCameraPreset === 'bird-eye'
      || config.modelCameraPreset === 'top'
      || config.modelCameraPreset === 'custom'
      ? config.modelCameraPreset
      : undefined;
    config.modelViewBatchId = isNonEmptyString(config.modelViewBatchId) ? config.modelViewBatchId.trim().slice(0, 160) : undefined;
    config.modelViewBatchIndex = typeof config.modelViewBatchIndex === 'number' && Number.isInteger(config.modelViewBatchIndex) && config.modelViewBatchIndex >= 0
      ? config.modelViewBatchIndex
      : undefined;
    config.modelViewBatchCount = typeof config.modelViewBatchCount === 'number' && Number.isInteger(config.modelViewBatchCount) && config.modelViewBatchCount > 0 && config.modelViewBatchCount <= 20
      ? config.modelViewBatchCount
      : undefined;
    const rawAnchorAssetId = isNonEmptyString(config.modelStyleAnchorAssetId) ? config.modelStyleAnchorAssetId.trim() : '';
    const sourceSnapshotId = isNonEmptyString(config.sourceImageAssetId)
      ? config.sourceImageAssetId
      : isNonEmptyString(config.snapshotAssetId)
        ? config.snapshotAssetId
        : body.inputAssetIds[0];
    if (rawAnchorAssetId && rawAnchorAssetId !== sourceSnapshotId && body.inputAssetIds.includes(rawAnchorAssetId)) {
      config.modelStyleAnchorAssetId = rawAnchorAssetId;
      config.modelStyleAnchorLabel = isNonEmptyString(config.modelStyleAnchorLabel)
        ? config.modelStyleAnchorLabel.trim().slice(0, 120)
        : undefined;
      config.modelConsistencyLock = config.modelConsistencyLock !== false;
    } else {
      delete config.modelStyleAnchorAssetId;
      delete config.modelStyleAnchorLabel;
      delete config.modelConsistencyLock;
    }
    delete config.modelStyleAnchorUrl;
    delete config.modelViewBookmarks;
  }
  if (generationMode === 'panorama-roam-render') {
    const panoramaAssetId = isNonEmptyString(config.panoramaAssetId)
      ? config.panoramaAssetId.trim()
      : isNonEmptyString(config.sourceImageAssetId)
        ? config.sourceImageAssetId.trim()
        : '';
    if (!panoramaAssetId || !body.inputAssetIds.includes(panoramaAssetId)) {
      return { ok: false, error: { message: 'panoramaAssetId is required for panorama-roam-render jobs.', code: 'GENERATION_JOB_PANORAMA_ASSET_REQUIRED' } };
    }
    config.sourceImageAssetId = panoramaAssetId;
    config.panoramaAssetId = panoramaAssetId;
    config.taskType = 'panorama-generation';
    config.panoramaTaskType = 'panorama-generation';
    config.generationKind = 'panorama-generation';
    config.targetAspectRatio = '2:1';
    config.aspectRatio = '2:1';
    config.apiyiAspectRatio = '2:1';
    config.targetWidth = isReasonableImageDimension(config.targetWidth) ? config.targetWidth : 2048;
    config.targetHeight = isReasonableImageDimension(config.targetHeight) ? config.targetHeight : 1024;
    const explicitPanoSize = typeof config.apiyiImageSize === 'string'
      ? config.apiyiImageSize
      : typeof config.imageSize === 'string'
        ? config.imageSize
        : '';
    config.apiyiImageSize = explicitPanoSize === '1K' || explicitPanoSize === '2K' || explicitPanoSize === '4K'
      ? explicitPanoSize
      : (config.panoramaQuality === 'standard' ? '2K' : '4K');
    if (isNonEmptyString(config.sourceModelAssetId)) config.sourceModelAssetId = config.sourceModelAssetId.trim();
    const allowedPanoramaInputIds = body.inputAssetIds;
    const rawPanoramaAnchorId = isNonEmptyString(config.modelStyleAnchorAssetId) ? config.modelStyleAnchorAssetId.trim() : '';
    if (rawPanoramaAnchorId && rawPanoramaAnchorId !== panoramaAssetId && allowedPanoramaInputIds.includes(rawPanoramaAnchorId)) {
      config.modelStyleAnchorAssetId = rawPanoramaAnchorId;
      config.modelStyleAnchorLabel = isNonEmptyString(config.modelStyleAnchorLabel)
        ? config.modelStyleAnchorLabel.trim().slice(0, 120)
        : undefined;
      config.modelConsistencyLock = config.modelConsistencyLock !== false;
      const existingRefs = readStringArray(config.panoramaReferenceAssetIds).filter(id => id !== panoramaAssetId && allowedPanoramaInputIds.includes(id));
      config.panoramaReferenceAssetIds = Array.from(new Set([rawPanoramaAnchorId, ...existingRefs])).slice(0, 6);
      config.panoramaReferenceMode = 'reference_guided';
    } else {
      delete config.modelStyleAnchorAssetId;
      delete config.modelStyleAnchorLabel;
      delete config.modelConsistencyLock;
    }
    delete config.modelStyleAnchorUrl;
  }
  if (generationStep === 'object_insert') {
    const inputAssetIds = body.inputAssetIds.map(item => item.trim());
    const objectInsertConfig = isRecord(config.objectInsert) ? { ...config.objectInsert } : {};
    const previewFusionMode = readObjectInsertPreviewFusionMode(config, generationMode);
    const debugMode = readObjectInsertDebugMode(config);
    const positionConstraintStrength = readObjectInsertPositionConstraintStrength(config);
    const placementMode = readObjectInsertPlacementMode(config);
    const placementConstraintMode = readObjectInsertPlacementConstraintMode(config);
    const placementAnchorStrength = readObjectInsertRatioValue(config, 'placementAnchorStrength', 0.72);
    const maxCenterOffsetRatio = readObjectInsertRatioValue(config, 'maxCenterOffsetRatio', 0.12);
    const maxScaleAdjustmentRatio = readObjectInsertRatioValue(config, 'maxScaleAdjustmentRatio', 0.18);
    const maxRotationAdjustmentDeg = readObjectInsertRatioValue(config, 'maxRotationAdjustmentDeg', 20);
    const placementIntent = readObjectInsertPlacementIntent(config);
    const harmonyPriority = readObjectInsertHarmonyPriority(config);
    const fusionPreference = readObjectInsertFusionPreference(config);
    const allowAutoAdjustPosition = readObjectInsertAutoAdjust(config, 'allowAutoAdjustPosition');
    const allowAutoAdjustRotation = readObjectInsertAutoAdjust(config, 'allowAutoAdjustRotation');
    const allowAutoAdjustScale = readObjectInsertAutoAdjust(config, 'allowAutoAdjustScale');
    const objectType = readObjectInsertType(config);
    const objectInsertSurface = readObjectInsertSurface(config);
    const insertElementKind = readObjectInsertElementKind(config, objectType, objectInsertSurface);
    const objectFidelity = readObjectFidelity(config);
    const enforceContactShadow = readObjectInsertBooleanConstraint(config, 'enforceContactShadow');
    const enforceOcclusion = readObjectInsertBooleanConstraint(config, 'enforceOcclusion');
    const enforcePerspectiveScale = readObjectInsertBooleanConstraint(config, 'enforcePerspectiveScale');
    const objectInsertWorkflowMode = readObjectInsertWorkflowMode(config);
    const objectInsertSceneEnrichment = readObjectInsertSceneEnrichment(config);
    let needsObject = previewFusionMode ? false : objectInsertIncludesObject(debugMode);
    const needsPreview = previewFusionMode ? true : objectInsertIncludesPreview(debugMode);
    let needsMask = previewFusionMode ? false : objectInsertIncludesMask(debugMode);
    let needsPlacement = previewFusionMode ? false : needsPreview || needsMask;
    const objectItems = normalizeObjectInsertItemsForRequest(objectInsertConfig.objectItems, {
      defaultPlacementMode: placementMode,
      defaultObjectType: objectType,
      defaultInsertElementKind: insertElementKind,
      defaultSurface: objectInsertSurface,
      defaultFidelity: objectFidelity,
      defaultEnforceContactShadow: enforceContactShadow,
      defaultEnforceOcclusion: enforceOcclusion,
      defaultEnforcePerspectiveScale: enforcePerspectiveScale,
      inputAssetIds,
      allowUnlistedReferenceAssetIds: previewFusionMode,
    });
    const previewFusionHasPlanarGraphic = previewFusionMode
      && (insertElementKind === 'planar-graphic' || objectItems.some(item => item.insertElementKind === 'planar-graphic'));
    if (previewFusionHasPlanarGraphic) needsObject = true;
    const firstObjectItem = objectItems[0];
    const sourceImageAssetId = isNonEmptyString(config.sourceImageAssetId)
      ? config.sourceImageAssetId.trim()
      : isNonEmptyString(objectInsertConfig.sourceImageAssetId)
        ? objectInsertConfig.sourceImageAssetId.trim()
      : inputAssetIds[0] || '';
    const objectReferenceAssetId = isNonEmptyString(objectInsertConfig.objectReferenceAssetId)
      ? objectInsertConfig.objectReferenceAssetId.trim()
      : isNonEmptyString(config.objectReferenceAssetId)
        ? config.objectReferenceAssetId.trim()
      : firstObjectItem?.referenceAssetIds[0]
        ? firstObjectItem.referenceAssetIds[0]
      : inputAssetIds[1] || '';
    const placementPreviewAssetId = isNonEmptyString(objectInsertConfig.guideAssetId)
      ? objectInsertConfig.guideAssetId.trim()
      : isNonEmptyString(objectInsertConfig.previewAssetId)
      ? objectInsertConfig.previewAssetId.trim()
      : isNonEmptyString(firstObjectItem?.placementPreviewAssetId)
      ? firstObjectItem.placementPreviewAssetId
      : isNonEmptyString(config.placementGuideAssetId)
      ? config.placementGuideAssetId.trim()
      : isNonEmptyString(config.placementPreviewAssetId)
      ? config.placementPreviewAssetId.trim()
      : previewFusionMode
        ? inputAssetIds[1] || ''
      : inputAssetIds[2] || '';
    const placementMaskAssetId = isNonEmptyString(objectInsertConfig.maskAssetId)
      ? objectInsertConfig.maskAssetId.trim()
      : isNonEmptyString(firstObjectItem?.placementMaskAssetId)
        ? firstObjectItem.placementMaskAssetId
      : isNonEmptyString(config.placementMaskAssetId)
        ? config.placementMaskAssetId.trim()
      : isNonEmptyString(config.maskAssetId)
        ? config.maskAssetId.trim()
        : inputAssetIds[3] || '';
    const previewFusionHasPlanarEdgeMask = previewFusionMode
      && objectItems.some(item => item.insertElementKind === 'planar-graphic' && item.aiEditableRegion === 'edge-band-only')
      && Boolean(placementMaskAssetId);
    needsMask = previewFusionHasPlanarEdgeMask ? true : needsMask;
    needsPlacement = previewFusionMode ? previewFusionHasPlanarEdgeMask : needsPreview || needsMask;

    const objectItemsMissingReferences = needsObject && objectItems.some(item => item.referenceAssetIds.length === 0 || item.referenceAssetIds.some(assetId => !inputAssetIds.includes(assetId)));
    const objectItemsMissingGuides = !previewFusionMode && objectItems.some(item => !item.placementPreviewAssetId || !inputAssetIds.includes(item.placementPreviewAssetId));
    const objectItemsMissingMasks = objectItems.some(item => !item.placementMaskAssetId || !inputAssetIds.includes(item.placementMaskAssetId));
    const hasObjectItems = objectItems.length > 0;
    if (process.env.NODE_ENV !== 'production') {
      console.debug('[ObjectInsert] generation job validation', {
        requestMode: generationMode,
        configMode: typeof config.mode === 'string' ? config.mode : undefined,
        objectInsertMode: previewFusionMode ? 'object_insert_preview_fusion' : 'legacy_object_insert',
        inputAssetIds,
        sourceImageAssetId,
        placementPreviewAssetId,
        objectItemsCount: objectItems.length,
        objectItemsReferenceCount: objectItems.reduce((sum, item) => sum + item.referenceAssetIds.length, 0),
        legacyObjectReferenceAssetId: objectReferenceAssetId || undefined,
        requiresObjectReferences: needsObject,
        requiresPlacementPreview: needsPreview,
        requiresPlacementMask: needsMask,
      });
    }
    const missingAssetMessage = previewFusionMode
      ? !sourceImageAssetId || !inputAssetIds.includes(sourceImageAssetId)
        ? '元素植入需要上传原图。'
        : needsObject && hasObjectItems && objectItemsMissingReferences
          ? '二维平面图形需要参考图素材。'
        : needsObject && !hasObjectItems && (!objectReferenceAssetId || !inputAssetIds.includes(objectReferenceAssetId))
          ? '二维平面图形需要参考图素材。'
        : !placementPreviewAssetId || !inputAssetIds.includes(placementPreviewAssetId)
          ? '元素植入需要先生成摆放示意图，请重新点击生成。'
          : ''
      : !sourceImageAssetId || !inputAssetIds.includes(sourceImageAssetId)
      ? '元素植入需要原始场景图素材。'
      : needsObject && hasObjectItems && objectItemsMissingReferences
        ? '元素植入需要每个对象的参考图素材。'
      : needsObject && !hasObjectItems && (!objectReferenceAssetId || !inputAssetIds.includes(objectReferenceAssetId))
        ? '元素植入需要物体参考图素材。'
      : needsPreview && hasObjectItems && objectItemsMissingGuides
        ? '元素植入需要每个对象的 placement guide 素材。'
      : needsPreview && !hasObjectItems && (!placementPreviewAssetId || !inputAssetIds.includes(placementPreviewAssetId))
        ? '元素植入需要 placement guide 素材。'
      : needsMask && hasObjectItems && objectItemsMissingMasks
        ? '元素植入需要每个对象的 placement mask 素材。'
      : needsMask && !hasObjectItems && (!placementMaskAssetId || !inputAssetIds.includes(placementMaskAssetId))
        ? '元素植入需要 placement mask 素材。'
      : '';
    if (missingAssetMessage) {
      return { ok: false, error: { message: missingAssetMessage, code: 'GENERATION_JOB_OBJECT_INSERT_INPUTS_REQUIRED' } };
    }

    const placement = normalizeObjectPlacement(objectInsertConfig.placement ?? firstObjectItem?.placement ?? config.objectPlacement);
    const objectItemsMissingPlacement = hasObjectItems && objectItems.some(item => !normalizeObjectPlacement(item.placement));
    if (needsPlacement && (!placement && (!hasObjectItems || objectItemsMissingPlacement))) {
      return { ok: false, error: { message: '元素植入需要有效的 placement 信息。', code: 'GENERATION_JOB_OBJECT_PLACEMENT_INVALID' } };
    }

    const extraPrompt = isNonEmptyString(objectInsertConfig.extraPrompt)
      ? objectInsertConfig.extraPrompt.trim()
      : typeof config.objectInsertExtraPrompt === 'string'
        ? config.objectInsertExtraPrompt.trim()
        : '';
    const objectInsertInputOrder = previewFusionMode && !needsObject ? [] : buildObjectInsertInputOrderForRequest(objectItems, needsObject, needsPreview, needsMask);
    const objectInsertCandidateCount = readObjectInsertCandidateCount(config);
    const candidateStrategy = readObjectInsertCandidateStrategy(config);
    const candidateStrategies = readObjectInsertCandidateStrategies(config, objectInsertCandidateCount);
    const candidatePromptHints = readObjectInsertCandidatePromptHints(config, objectInsertCandidateCount);

    config.sourceImageAssetId = sourceImageAssetId;
    config.objectInsertMode = previewFusionMode ? 'object_insert_preview_fusion' : 'legacy_object_insert';
    config.objectInsertDebugMode = debugMode;
    config.positionConstraintStrength = positionConstraintStrength;
    config.placementMode = placementMode;
    config.placementConstraintMode = placementConstraintMode;
    config.placementAnchorStrength = placementAnchorStrength;
    config.maxCenterOffsetRatio = maxCenterOffsetRatio;
    config.maxScaleAdjustmentRatio = maxScaleAdjustmentRatio;
    config.maxRotationAdjustmentDeg = maxRotationAdjustmentDeg;
    config.placementIntent = placementIntent;
    config.harmonyPriority = harmonyPriority;
    config.objectInsertFusionPreference = fusionPreference;
    config.objectType = objectType;
    config.insertElementKind = insertElementKind;
    config.objectInsertSurface = objectInsertSurface;
    config.objectFidelity = objectFidelity;
    config.enforceContactShadow = enforceContactShadow;
    config.enforceOcclusion = enforceOcclusion;
    config.enforcePerspectiveScale = enforcePerspectiveScale;
    config.objectInsertWorkflowMode = objectInsertWorkflowMode;
    config.objectInsertSceneEnrichment = objectInsertSceneEnrichment;
    config.allowAutoAdjustPosition = allowAutoAdjustPosition;
    config.allowAutoAdjustRotation = allowAutoAdjustRotation;
    config.allowAutoAdjustScale = allowAutoAdjustScale;
    if (needsObject) config.objectReferenceAssetId = objectReferenceAssetId;
    else delete config.objectReferenceAssetId;
    if (needsPreview) config.placementPreviewAssetId = placementPreviewAssetId;
    else delete config.placementPreviewAssetId;
    if (needsPreview) config.placementGuideAssetId = placementPreviewAssetId;
    else delete config.placementGuideAssetId;
    if (needsMask) config.placementMaskAssetId = placementMaskAssetId;
    else delete config.placementMaskAssetId;
    if (placement) config.objectPlacement = placement;
    else delete config.objectPlacement;
    if (hasObjectItems && objectInsertInputOrder.length > 0) config.objectInsertInputOrder = objectInsertInputOrder;
    else delete config.objectInsertInputOrder;
    config.objectInsert = {
      ...objectInsertConfig,
      sourceImageAssetId,
      objectItems: hasObjectItems ? objectItems : objectInsertConfig.objectItems,
      objectReferenceAssetId: needsObject ? objectReferenceAssetId : undefined,
      guideAssetId: needsPreview ? placementPreviewAssetId : undefined,
      previewAssetId: needsPreview ? placementPreviewAssetId : undefined,
      maskAssetId: needsMask ? placementMaskAssetId : undefined,
      placement,
      extraPrompt,
      debugMode,
      positionConstraintStrength,
      placementMode,
      placementConstraintMode,
      placementAnchorStrength,
      maxCenterOffsetRatio,
      maxScaleAdjustmentRatio,
      maxRotationAdjustmentDeg,
      placementIntent,
      harmonyPriority,
      fusionPreference,
      objectType,
      insertElementKind,
      objectInsertSurface,
      objectFidelity,
      enforceContactShadow,
      enforceOcclusion,
      enforcePerspectiveScale,
      allowAutoAdjustPosition,
      allowAutoAdjustRotation,
      allowAutoAdjustScale,
      attachmentMode: firstObjectItem?.attachmentMode,
      fusionStrategy: firstObjectItem?.fusionStrategy,
      lockPosition: firstObjectItem?.lockPosition,
      lockSize: firstObjectItem?.lockSize,
      lockAspectRatio: firstObjectItem?.lockAspectRatio,
      preserveGraphicContent: firstObjectItem?.preserveGraphicContent,
      preserveBackground: firstObjectItem?.preserveBackground,
      aiEditableRegion: firstObjectItem?.aiEditableRegion,
      coreMaskMode: firstObjectItem?.coreMaskMode,
      edgeBandPx: firstObjectItem?.edgeBandPx,
      maxMaskExpansionPx: firstObjectItem?.maxMaskExpansionPx,
      objectInsertCandidateStrategy: candidateStrategy,
      objectInsertCandidateStrategies: candidateStrategies,
      objectInsertCandidatePromptHints: candidatePromptHints,
      workflowMode: objectInsertWorkflowMode,
      sceneEnrichment: objectInsertSceneEnrichment,
    };
    if (needsMask) {
      config.maskMode = 'asset-mask';
      config.maskAssetId = placementMaskAssetId;
    } else {
      delete config.maskMode;
      delete config.maskAssetId;
    }
    config.editTarget = 'furniture';
    config.batchCount = objectInsertCandidateCount;
    config.objectInsertCandidateStrategy = candidateStrategy;
    config.objectInsertCandidateStrategies = candidateStrategies;
    config.objectInsertCandidatePromptHints = candidatePromptHints;
    config.preserveStructure = config.preserveStructure !== false;
    config.preserveCamera = config.preserveCamera !== false;
    if (typeof config.objectInsertExtraPrompt === 'string') config.objectInsertExtraPrompt = config.objectInsertExtraPrompt.trim();
  } else {
    delete config.objectType;
    delete config.objectInsertSurface;
    delete config.objectFidelity;
    delete config.enforceContactShadow;
    delete config.enforceOcclusion;
    delete config.enforcePerspectiveScale;
    delete config.objectInsertCandidateStrategy;
    delete config.objectInsertCandidateStrategies;
    delete config.objectInsertCandidatePromptHints;
    delete config.objectInsertWorkflowMode;
    delete config.objectInsertSceneEnrichment;
    if (isRecord(config.objectInsert)) {
      delete config.objectInsert.objectType;
      delete config.objectInsert.objectInsertSurface;
      delete config.objectInsert.objectFidelity;
      delete config.objectInsert.enforceContactShadow;
      delete config.objectInsert.enforceOcclusion;
      delete config.objectInsert.enforcePerspectiveScale;
      delete config.objectInsert.objectInsertCandidateStrategy;
      delete config.objectInsert.objectInsertCandidateStrategies;
      delete config.objectInsert.objectInsertCandidatePromptHints;
      delete config.objectInsert.workflowMode;
      delete config.objectInsert.sceneEnrichment;
    }
  }
  if (config.editTarget !== undefined && config.editTarget !== 'general' && config.editTarget !== 'material' && config.editTarget !== 'furniture') {
    return { ok: false, error: { message: 'editTarget must be general, material, or furniture.', code: 'GENERATION_JOB_EDIT_TARGET_INVALID' } };
  }
  for (const key of ['sourceImageWidth', 'sourceImageHeight', 'targetWidth', 'targetHeight']) {
    if (config[key] !== undefined && !isReasonableImageDimension(config[key])) {
      return { ok: false, error: { message: `${key} must be an integer between 64 and 8192.`, code: 'GENERATION_JOB_TARGET_SIZE_INVALID' } };
    }
  }
  if (config.targetAspectRatio !== undefined && typeof config.targetAspectRatio !== 'string') {
    return { ok: false, error: { message: 'targetAspectRatio must be a string.', code: 'GENERATION_JOB_ASPECT_RATIO_INVALID' } };
  }
  if (usesStandardImageAspectRatio(generationMode) && generationStep !== 'free_reference_image' && generationStep !== 'image_polish') {
    config.targetAspectRatio = '16:9';
    config.aspectRatio = '16:9';
    config.apiyiAspectRatio = '16:9';
    config.targetWidth = 2048;
    config.targetHeight = 1152;
  }
  if (config.furnitureReferenceAssetIds !== undefined && !isStringArrayWithLimit(config.furnitureReferenceAssetIds, 3)) {
    return { ok: false, error: { message: 'furnitureReferenceAssetIds must contain at most 3 asset ids.', code: 'GENERATION_JOB_FURNITURE_REFERENCES_INVALID' } };
  }
  if (config.materialTextureAssetIds !== undefined && !isStringArrayWithLimit(config.materialTextureAssetIds, 3)) {
    return { ok: false, error: { message: 'materialTextureAssetIds must contain at most 3 asset ids.', code: 'GENERATION_JOB_MATERIAL_REFERENCES_INVALID' } };
  }
  if (config.materialReferenceAssetIds !== undefined && !isStringArrayWithLimit(config.materialReferenceAssetIds, 3)) {
    return { ok: false, error: { message: 'materialReferenceAssetIds must contain at most 3 asset ids.', code: 'GENERATION_JOB_MATERIAL_REFERENCES_INVALID' } };
  }
  if (generationMode === 'material-replace') {
    const sourceImageAssetId = typeof config.sourceImageAssetId === 'string' ? config.sourceImageAssetId.trim() : '';
    if (!sourceImageAssetId || !body.inputAssetIds.includes(sourceImageAssetId)) {
      return { ok: false, error: { message: '请先上传或选择一张图片。', code: 'GENERATION_JOB_SOURCE_IMAGE_REQUIRED' } };
    }
    config.sourceImageAssetId = sourceImageAssetId;
  }
  if (generationMode === 'inpaint' || generationMode === 'material-replace' || generationStep === 'object_insert') {
    if (isNonEmptyString(config.protectionMaskAssetId)) {
      config.protectionMaskAssetId = config.protectionMaskAssetId.trim();
      if (!body.inputAssetIds.includes(config.protectionMaskAssetId)) {
        return { ok: false, error: { message: '保护区域素材无效或不属于当前任务。', code: 'GENERATION_JOB_PROTECTION_MASK_INVALID' } };
      }
      config.hasProtectionMask = true;
    } else {
      delete config.protectionMaskAssetId;
      config.hasProtectionMask = false;
    }
    if (config.maskMode === undefined || config.maskMode === null || config.maskMode === '') {
      if (generationMode === 'material-replace' && config.maskWorkflowMode === 'smart') {
        return {
          ok: false,
          error: {
            message: '请在需要替换的对象或区域上轻微涂抹一下。',
            code: 'GENERATION_JOB_SMART_SELECTION_REQUIRED',
          },
        };
      }
      delete config.maskMode;
      delete config.maskAssetId;
      delete config.confirmedSmartMaskAssetId;
      delete config.confirmedManualMaskAssetId;
    } else {
      if (!isMaskMode(config.maskMode)) {
        return {
          ok: false,
          error: {
            message: 'maskMode must be asset-mask or full-image when provided for masked edit jobs.',
            code: 'GENERATION_JOB_MASK_MODE_INVALID',
          },
        };
      }

      if (config.maskMode === 'asset-mask') {
        if (!isNonEmptyString(config.maskAssetId)) {
          return {
            ok: false,
            error: {
              message: 'maskAssetId is required when maskMode is asset-mask.',
              code: 'GENERATION_JOB_MASK_ASSET_REQUIRED',
            },
          };
        }

        config.maskAssetId = config.maskAssetId.trim();
      } else {
        delete config.maskAssetId;
      }
      if (
        generationMode === 'material-replace'
        && config.maskWorkflowMode === 'smart'
        && config.smartMaskConfirmed !== true
      ) {
        return {
          ok: false,
          error: {
            message: '请确认当前识别区域。',
            code: 'GENERATION_JOB_SMART_SELECTION_NOT_CONFIRMED',
          },
        };
      }
      if (generationMode === 'material-replace' && config.maskMode === 'asset-mask') {
        if (config.maskWorkflowMode === 'smart') {
          config.confirmedSmartMaskAssetId = config.maskAssetId;
          delete config.confirmedManualMaskAssetId;
        } else {
          delete config.confirmedSmartMaskAssetId;
          delete config.confirmedManualMaskAssetId;
        }
      } else {
        delete config.confirmedSmartMaskAssetId;
        delete config.confirmedManualMaskAssetId;
      }
    }
    if (generationMode === 'material-replace') {
      config.editingScope = config.maskWorkflowMode === 'none' ? 'semantic-auto' : 'masked';
      config.replacementStrategy = config.editingScope === 'masked' ? 'replace-masked' : 'replace-existing';
      config.preserveUnmaskedArea = true;
    }
  } else {
    delete config.maskMode;
    delete config.maskAssetId;
    delete config.protectionMaskAssetId;
  }
  config.model = DEFAULT_IMAGE_GENERATION_MODEL;

  const normalizedInputAssetIds = generationStep === 'image_polish' && isNonEmptyString(config.sourceImageAssetId)
    ? [config.sourceImageAssetId]
    : body.inputAssetIds.map(item => item.trim());
  const normalizedPrompt = generationStep === 'image_polish'
    ? resolveImagePolishPrompts({
        mode: readImagePolishModeInput(config.imagePolishMode),
        controls: isRecord(config.imagePolishControls) ? config.imagePolishControls : undefined,
        enhanceMaterials: config.enhanceMaterials === true,
        addPeople: config.addPeople,
        peopleLevel: config.peopleLevel,
        addPlants: config.addPlants,
        plantLevel: config.plantLevel,
        preserveStrictness: config.preserveStrictness,
        aspectRatio: config.aspectRatio,
      }).prompt
    : floorPlanMaterialPromptInput
      ? compileFloorPlanMaterialPrompt(floorPlanMaterialPromptInput)
      : body.prompt;

  return {
    ok: true,
    requestedProvider,
    value: {
      projectId: body.projectId.trim(),
      mode: generationMode,
      step: generationStep,
      prompt: normalizedPrompt,
      config,
      inputAssetIds: normalizedInputAssetIds,
      provider: normalizedProvider,
    },
  };
}

function createShareToken(): string {
  return randomBytes(32).toString('base64url');
}

function buildShareUrl(req: Request, token: string): string {
  const protocol = req.headers['x-forwarded-proto'] || req.protocol;
  const hostHeader = req.headers['x-forwarded-host'] || req.headers.host;
  const hostValue = Array.isArray(hostHeader) ? hostHeader[0] : hostHeader;
  const origin = hostValue ? `${protocol}://${hostValue}` : '';
  return `${origin}/share/${token}`;
}

function toPublicShareFeedback(item: ShareFeedback): PublicShareFeedback {
  return {
    id: item.id,
    generationId: item.generationId,
    resultId: item.resultId,
    reviewerName: item.reviewerName,
    decision: item.decision,
    comment: item.comment,
    createdAt: item.createdAt,
  };
}

function toPublicSharePayload(
  project: Project,
  shareLink: ShareLink,
  generations: GenerationRecord[],
  feedback: ShareFeedback[] = [],
): PublicSharePayload {
  return {
    link: {
      permission: shareLink.permission,
      expiresAt: shareLink.expiresAt,
      createdAt: shareLink.createdAt,
    },
    project: {
      name: project.name,
      description: project.description,
    },
    generations: generations.map(generation => ({
      id: generation.id,
      mode: generation.mode,
      step: generation.step ?? null,
      prompt: generation.prompt,
      inputImageUrl: generation.inputImageUrl ?? null,
      inputImageDataPreview: generation.inputImageDataPreview ?? null,
      outputImageUrl: generation.outputImageUrl ?? null,
      outputImageDataPreview: generation.outputImageDataPreview ?? null,
      createdAt: generation.createdAt,
      results: (generation.results ?? []).map(result => ({
        id: result.id,
        imageUrl: result.imageUrl,
        isSelected: result.isSelected,
        isFavorite: result.isFavorite,
        createdAt: result.createdAt,
      })),
    })),
    feedback: feedback.map(toPublicShareFeedback),
  };
}

const shareFeedbackBuckets = new Map<string, { count: number; windowStartedAt: number }>();

function shareFeedbackRateLimiter(req: Request, res: Response<ApiResponse<never>>, next: NextFunction): void {
  const ip = req.ip || req.socket.remoteAddress || 'unknown';
  const now = Date.now();
  const windowMs = 60 * 1000;
  const maxPerMinute = Math.max(5, Number(process.env.SHARE_FEEDBACK_RATE_LIMIT_PER_MINUTE || 30));
  const bucket = shareFeedbackBuckets.get(ip);

  if (!bucket || now - bucket.windowStartedAt >= windowMs) {
    shareFeedbackBuckets.set(ip, { count: 1, windowStartedAt: now });
    next();
    return;
  }

  if (bucket.count >= maxPerMinute) {
    res.status(429).json(apiError('提交评审意见过于频繁，请稍后再试。', 'SHARE_FEEDBACK_RATE_LIMITED'));
    return;
  }

  bucket.count += 1;
  next();
}

function validateShareFeedbackBody(body: unknown):
  | {
      ok: true;
      value: {
        generationId: string;
        resultId?: string | null;
        reviewerName: string;
        decision: ShareFeedbackDecision;
        comment: string;
      };
    }
  | { ok: false; error: { code: string; message: string } } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: { code: 'SHARE_FEEDBACK_INVALID', message: '评审请求格式无效。' } };
  }
  const record = body as Record<string, unknown>;
  const generationId = typeof record.generationId === 'string' ? record.generationId.trim() : '';
  const resultId = typeof record.resultId === 'string' && record.resultId.trim() ? record.resultId.trim() : null;
  const reviewerName = typeof record.reviewerName === 'string' ? record.reviewerName.trim() : '';
  const decision = record.decision;
  const comment = typeof record.comment === 'string' ? record.comment.trim() : '';

  if (!generationId) {
    return { ok: false, error: { code: 'SHARE_FEEDBACK_GENERATION_REQUIRED', message: '请选择要评审的方案记录。' } };
  }
  if (!reviewerName || reviewerName.length > 40) {
    return { ok: false, error: { code: 'SHARE_FEEDBACK_REVIEWER_INVALID', message: '请填写 1~40 字的评审人称呼。' } };
  }
  if (decision !== 'approved' && decision !== 'needs_revision' && decision !== 'favorite') {
    return { ok: false, error: { code: 'SHARE_FEEDBACK_DECISION_INVALID', message: '不支持的评审结论类型。' } };
  }
  if (comment.length > 500) {
    return { ok: false, error: { code: 'SHARE_FEEDBACK_COMMENT_TOO_LONG', message: '评审意见最多支持 500 字。' } };
  }
  if (decision === 'needs_revision' && comment.length === 0) {
    return { ok: false, error: { code: 'SHARE_FEEDBACK_COMMENT_REQUIRED', message: '标记为“需局部修改”时请填写具体修改意见。' } };
  }

  return {
    ok: true,
    value: {
      generationId,
      resultId,
      reviewerName,
      decision,
      comment: comment || (decision === 'approved' ? '认可该方案方向。' : '加入备选收藏。'),
    },
  };
}

function isProjectStatus(value: unknown): value is Project['status'] {
  return value === 'active' || value === 'archived';
}

function isNullableString(value: unknown): value is string | null {
  return typeof value === 'string' || value === null;
}

const allowedGenerationModes: GenerationRecord['mode'][] = [
  'floorplan',
  'style-render',
  'inpaint',
  'model-render',
  'design-variants',
  'material-replace',
  'plan-colorize',
  'panorama-roam-render',
];

const allowedGenerationSteps: Array<NonNullable<GenerationJob['step']>> = [
  'floorplan_to_3d',
  'style_render',
  'local_inpainting',
  'model_snapshot_render',
  'design_variants',
  'material_replace',
  'plan_colorize',
  'panorama_quick_render',
  'object_insert',
  'free_reference_image',
  'image_polish',
];

const allowedPromptTemplateFeatures = [
  'floorplan',
  'style-render',
  'design-variants',
  'material-replace',
  'object-insert',
  'free-reference-image',
  'image-polish',
];

function readPromptTemplateFilters(query: Request['query']): Parameters<typeof listPromptTemplates>[0] {
  const generationStep = readQueryString(query.generationStep);
  const search = readQueryString(query.search);
  const tag = readQueryString(query.tag);
  return {
    ...(generationStep && isGenerationStep(generationStep) ? { generationStep } : {}),
    ...(search ? { search: search.slice(0, 120) } : {}),
    ...(tag ? { tag: tag.slice(0, 40) } : {}),
  };
}

function readQueryString(value: unknown): string {
  if (Array.isArray(value)) return readQueryString(value[0]);
  return typeof value === 'string' ? value.trim() : '';
}

function isGenerationMode(value: unknown): value is GenerationRecord['mode'] {
  return allowedGenerationModes.includes(value as GenerationRecord['mode']);
}

function usesStandardImageAspectRatio(mode: GenerationRecord['mode']): boolean {
  return mode !== 'panorama-roam-render' && mode !== 'model-render';
}

function isGenerationStep(value: unknown): value is NonNullable<GenerationJob['step']> {
  return allowedGenerationSteps.includes(value as NonNullable<GenerationJob['step']>);
}

function isPromptTemplateFeature(value: unknown): value is Parameters<typeof createPromptTemplate>[0]['feature'] {
  return allowedPromptTemplateFeatures.includes(value as Parameters<typeof createPromptTemplate>[0]['feature']);
}

function inferPromptTemplateFeature(step: NonNullable<GenerationJob['step']>): Parameters<typeof createPromptTemplate>[0]['feature'] {
  switch (step) {
    case 'floorplan_to_3d':
      return 'floorplan';
    case 'style_render':
      return 'style-render';
    case 'design_variants':
      return 'design-variants';
    case 'material_replace':
      return 'material-replace';
    case 'object_insert':
      return 'object-insert';
    case 'free_reference_image':
      return 'free-reference-image';
    case 'image_polish':
      return 'image-polish';
    default:
      return 'floorplan';
  }
}

function promptTemplateFeatureName(feature: Parameters<typeof createPromptTemplate>[0]['feature']): string {
  switch (feature) {
    case 'floorplan':
      return '平面彩平';
    case 'style-render':
      return '参考图风格渲染';
    case 'design-variants':
      return '方案变体';
    case 'material-replace':
      return '材质软装替换';
    case 'object-insert':
      return '元素植入';
    case 'free-reference-image':
      return '自由参考生图';
    case 'image-polish':
      return '质感提升';
    default:
      return '提示词模板';
  }
}

function readInputPreviews(value: unknown): Parameters<typeof createPromptTemplate>[0]['inputPreviews'] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isRecord)
    .map(item => ({
      label: typeof item.label === 'string' && item.label.trim() ? item.label.trim().slice(0, 40) : '输入素材',
      url: typeof item.url === 'string' ? item.url.trim() : '',
      assetId: typeof item.assetId === 'string' && item.assetId.trim() ? item.assetId.trim() : undefined,
    }))
    .filter(item => item.url)
    .slice(0, 12);
}

function isObjectInsertStep(step: GenerationJob['step'], config: Record<string, unknown>): boolean {
  return step === 'object_insert' || config.step === 'object_insert' || isRecord(config.objectInsert);
}

type ObjectInsertDebugMode = 'full' | 'source_prompt' | 'source_object' | 'source_object_mask' | 'source_object_preview' | 'source_placement_preview';
type ObjectInsertPositionConstraintStrength = 'low' | 'medium' | 'high';
type ObjectInsertPlacementMode = 'strict' | 'natural';
type ObjectInsertPlacementConstraintMode = 'soft-anchor' | 'strict' | 'natural';
type ObjectInsertHarmonyPriority = 'layout' | 'style' | 'balance';
type ObjectInsertFusionPreference = 'conservative' | 'balanced' | 'design';
type ObjectInsertSurface = 'floor' | 'wall' | 'ceiling' | 'tabletop' | 'outdoor-ground' | 'auto';
type ObjectFidelity = 'strict' | 'balanced' | 'loose';
type InsertElementKind = 'volumetric-object' | 'planar-graphic';
type PlanarAttachmentMode = 'flat-decal' | 'flat-sign' | 'raised-lettering' | 'screen-content';

interface ObjectPlacementForRequest {
  x: number;
  y: number;
  width: number;
  height: number;
  rotation: number;
  anchor?: 'top-left' | 'center';
  cornerPoints?: Array<{ x: number; y: number }>;
  normalizedBox?: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
  surfacePlane?: ObjectInsertSurface;
  sizeLocked?: boolean;
}

interface ObjectInsertRequestItem {
  id: string;
  objectType: string;
  objectLabel?: string;
  insertElementKind: InsertElementKind;
  elementType: InsertElementKind;
  referenceAssetIds: string[];
  placement?: ObjectPlacementForRequest;
  placementPreviewAssetId?: string;
  placementMaskAssetId?: string;
  objectInsertSurface: ObjectInsertSurface;
  objectFidelity: ObjectFidelity;
  enforceContactShadow: boolean;
  enforceOcclusion: boolean;
  enforcePerspectiveScale: boolean;
  placementMode: ObjectInsertPlacementMode;
  placementIntent?: string;
  placementConstraintMode?: ObjectInsertPlacementConstraintMode;
  placementAnchorStrength?: number;
  maxCenterOffsetRatio?: number;
  maxScaleAdjustmentRatio?: number;
  maxRotationAdjustmentDeg?: number;
  planarSizeLocked?: boolean;
  attachmentMode?: PlanarAttachmentMode;
  fusionStrategy?: 'deterministic-planar-composite' | 'model-assisted-object-insert';
  lockPosition?: boolean;
  lockSize?: boolean;
  lockAspectRatio?: boolean;
  preserveGraphicContent?: boolean;
  preserveBackground?: boolean;
  aiEditableRegion?: 'edge-band-only' | 'full-object';
  coreMaskMode?: 'locked';
  edgeBandPx?: number;
  maxMaskExpansionPx?: number;
  extraPrompt?: string;
}

function readObjectInsertDebugMode(config: Record<string, unknown>): ObjectInsertDebugMode {
  const nested = isRecord(config.objectInsert) ? config.objectInsert : {};
  const value = typeof nested.debugMode === 'string'
    ? nested.debugMode
    : typeof config.objectInsertDebugMode === 'string'
      ? config.objectInsertDebugMode
      : '';
  return value === 'source_prompt'
    || value === 'source_object'
    || value === 'source_object_mask'
    || value === 'source_object_preview'
    || value === 'source_placement_preview'
    ? value
    : 'full';
}

function readObjectInsertPositionConstraintStrength(config: Record<string, unknown>): ObjectInsertPositionConstraintStrength {
  const nested = isRecord(config.objectInsert) ? config.objectInsert : {};
  const value = typeof nested.positionConstraintStrength === 'string'
    ? nested.positionConstraintStrength
    : typeof config.positionConstraintStrength === 'string'
      ? config.positionConstraintStrength
      : '';
  return value === 'low' || value === 'medium' || value === 'high' ? value : 'high';
}

function readObjectInsertPlacementMode(config: Record<string, unknown>): ObjectInsertPlacementMode {
  const nested = isRecord(config.objectInsert) ? config.objectInsert : {};
  const value = typeof nested.placementMode === 'string'
    ? nested.placementMode
    : typeof config.placementMode === 'string'
      ? config.placementMode
      : '';
  return value === 'strict' || value === 'natural' ? value : 'natural';
}

function readObjectInsertPlacementConstraintMode(config: Record<string, unknown>): ObjectInsertPlacementConstraintMode {
  const nested = isRecord(config.objectInsert) ? config.objectInsert : {};
  const value = typeof nested.placementConstraintMode === 'string'
    ? nested.placementConstraintMode
    : typeof config.placementConstraintMode === 'string'
      ? config.placementConstraintMode
      : '';
  return value === 'strict' || value === 'natural' || value === 'soft-anchor' ? value : 'soft-anchor';
}

function readObjectInsertRatioValue(config: Record<string, unknown>, key: string, fallback: number): number {
  const nested = isRecord(config.objectInsert) ? config.objectInsert : {};
  const value = typeof nested[key] === 'number'
    ? nested[key]
    : typeof config[key] === 'number'
      ? config[key]
      : fallback;
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function readObjectInsertHarmonyPriority(config: Record<string, unknown>): ObjectInsertHarmonyPriority {
  const nested = isRecord(config.objectInsert) ? config.objectInsert : {};
  const value = typeof nested.harmonyPriority === 'string'
    ? nested.harmonyPriority
    : typeof config.harmonyPriority === 'string'
      ? config.harmonyPriority
      : '';
  return value === 'style' || value === 'balance' || value === 'layout' ? value : 'layout';
}

function readObjectInsertFusionPreference(config: Record<string, unknown>): ObjectInsertFusionPreference {
  const nested = isRecord(config.objectInsert) ? config.objectInsert : {};
  const value = typeof nested.fusionPreference === 'string'
    ? nested.fusionPreference
    : typeof config.objectInsertFusionPreference === 'string'
      ? config.objectInsertFusionPreference
      : '';
  return value === 'conservative' || value === 'design' || value === 'balanced' ? value : 'balanced';
}

function readObjectInsertCandidateCount(config: Record<string, unknown>): 1 | 2 | 3 {
  return config.batchCount === 2 || config.batchCount === 3 ? config.batchCount : 1;
}

function readDesignVariantVariableKeys(value: unknown, fallback: string[]): string[] {
  if (!Array.isArray(value)) return [...fallback];
  return Array.from(new Set(value.filter(isDesignVariantVariableKey)));
}

function normalizeDesignVariantMatrix(value: unknown, batchCount: number, retryVariantIndex: number | undefined): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  const allowedIndexes = typeof retryVariantIndex === 'number'
    ? new Set([retryVariantIndex])
    : new Set(Array.from({ length: batchCount }, (_, index) => index));
  return value.slice(0, 8).flatMap(item => {
    if (!isRecord(item) || typeof item.variantIndex !== 'number') return [];
    const variantIndex = Math.floor(item.variantIndex);
    if (!allowedIndexes.has(variantIndex)) return [];
    const values = isRecord(item.values)
      ? Object.fromEntries(Object.entries(item.values).flatMap(([key, candidate]) => isDesignVariantVariableKey(key) && typeof candidate === 'string'
        ? [[key, candidate.trim().slice(0, 120)]]
        : []))
      : {};
    return [{
      variantIndex,
      changedVariables: readDesignVariantVariableKeys(item.changedVariables, []),
      lockedVariables: readDesignVariantVariableKeys(item.lockedVariables, []),
      values,
      description: typeof item.description === 'string' ? item.description.trim().slice(0, 500) : '',
      differenceSummary: typeof item.differenceSummary === 'string' ? item.differenceSummary.trim().slice(0, 500) : '',
      parentResultId: typeof item.parentResultId === 'string' ? item.parentResultId.trim().slice(0, 100) : undefined,
      parentJobId: typeof item.parentJobId === 'string' ? item.parentJobId.trim().slice(0, 100) : undefined,
    }];
  });
}

function readObjectInsertWorkflowMode(config: Record<string, unknown>): 'placement' | 'scene-enrichment' {
  const nested = isRecord(config.objectInsert) ? config.objectInsert : {};
  const value = typeof nested.workflowMode === 'string' ? nested.workflowMode : config.objectInsertWorkflowMode;
  return value === 'scene-enrichment' ? 'scene-enrichment' : 'placement';
}

function readObjectInsertSceneEnrichment(config: Record<string, unknown>): { plants: 'few' | 'moderate' | 'many'; people: 'few' | 'moderate' | 'many'; decorations: 'few' | 'moderate' | 'many' } {
  const nested = isRecord(config.objectInsert) ? config.objectInsert : {};
  const value = isRecord(nested.sceneEnrichment)
    ? nested.sceneEnrichment
    : isRecord(config.objectInsertSceneEnrichment) ? config.objectInsertSceneEnrichment : {};
  const readLevel = (key: string, fallback: 'few' | 'moderate' | 'many') => {
    const level = value[key];
    return level === 'few' || level === 'moderate' || level === 'many' ? level : fallback;
  };
  return {
    plants: readLevel('plants', 'moderate'),
    people: readLevel('people', 'few'),
    decorations: readLevel('decorations', 'moderate'),
  };
}

function readObjectInsertCandidateStrategy(config: Record<string, unknown>): string {
  const nested = isRecord(config.objectInsert) ? config.objectInsert : {};
  const value = typeof nested.objectInsertCandidateStrategy === 'string'
    ? nested.objectInsertCandidateStrategy
    : typeof config.objectInsertCandidateStrategy === 'string'
      ? config.objectInsertCandidateStrategy
      : '';
  return objectInsertCandidateStrategies.has(value) ? value : 'natural-fit';
}

function readObjectInsertCandidateStrategies(config: Record<string, unknown>, count: 1 | 2 | 3): string[] {
  const nested = isRecord(config.objectInsert) ? config.objectInsert : {};
  const configured = [
    ...(Array.isArray(config.objectInsertCandidateStrategies) ? config.objectInsertCandidateStrategies : []),
    ...(Array.isArray(nested.objectInsertCandidateStrategies) ? nested.objectInsertCandidateStrategies : []),
  ].filter((value): value is string => typeof value === 'string' && objectInsertCandidateStrategies.has(value));
  const preferred = readObjectInsertCandidateStrategy(config);
  const defaults = [preferred, 'natural-fit', 'strict-placement', 'object-fidelity', 'scene-harmony'];
  return Array.from(new Set([...configured, ...defaults])).slice(0, count);
}

function readObjectInsertCandidatePromptHints(config: Record<string, unknown>, count: 1 | 2 | 3): string[] {
  const nested = isRecord(config.objectInsert) ? config.objectInsert : {};
  return [
    ...(Array.isArray(config.objectInsertCandidatePromptHints) ? config.objectInsertCandidatePromptHints : []),
    ...(Array.isArray(nested.objectInsertCandidatePromptHints) ? nested.objectInsertCandidatePromptHints : []),
  ]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
    .slice(0, count)
    .map(value => value.trim().slice(0, 400));
}

function readObjectInsertPreviewFusionMode(config: Record<string, unknown>, requestMode?: unknown): boolean {
  const nested = isRecord(config.objectInsert) ? config.objectInsert : {};
  const values = [config.objectInsertMode, config.mode, nested.mode, nested.objectInsertMode, requestMode]
    .filter((value): value is string => typeof value === 'string');
  return !values.some(value => value === 'legacy_object_insert' || value === 'precise_inpaint');
}

function isObjectInsertRequestConfig(config: Record<string, unknown>): boolean {
  return config.step === 'object_insert' || isRecord(config.objectInsert);
}

function readObjectInsertPlacementIntent(config: Record<string, unknown>): string {
  const nested = isRecord(config.objectInsert) ? config.objectInsert : {};
  const value = typeof nested.placementIntent === 'string'
    ? nested.placementIntent
    : typeof config.placementIntent === 'string'
      ? config.placementIntent
      : '';
  return value.trim();
}

function readObjectInsertAutoAdjust(
  config: Record<string, unknown>,
  key: 'allowAutoAdjustPosition' | 'allowAutoAdjustRotation' | 'allowAutoAdjustScale',
): boolean {
  const nested = isRecord(config.objectInsert) ? config.objectInsert : {};
  const value = typeof nested[key] === 'boolean' ? nested[key] : typeof config[key] === 'boolean' ? config[key] : undefined;
  return value === undefined ? true : value !== false;
}

function readObjectInsertType(config: Record<string, unknown>): string {
  const nested = isRecord(config.objectInsert) ? config.objectInsert : {};
  const value = typeof nested.objectType === 'string'
    ? nested.objectType
    : typeof config.objectType === 'string'
      ? config.objectType
      : '';
  return objectInsertTypes.has(value) ? value : 'custom';
}

function readObjectInsertElementKind(
  config: Record<string, unknown>,
  objectType = readObjectInsertType(config),
  surface: ObjectInsertSurface = readObjectInsertSurface(config),
  fallback: InsertElementKind = 'volumetric-object',
): InsertElementKind {
  const nested = isRecord(config.objectInsert) ? config.objectInsert : {};
  const explicit = readInsertElementKindValue(nested.insertElementKind)
    || readInsertElementKindValue(nested.elementType)
    || readInsertElementKindValue(config.insertElementKind)
    || readInsertElementKindValue(config.elementType);
  if (explicit) return explicit;
  if (isPlanarGraphicObjectType(objectType)) return 'planar-graphic';
  const text = [
    objectType,
    typeof nested.objectLabel === 'string' ? nested.objectLabel : '',
    typeof config.objectLabel === 'string' ? config.objectLabel : '',
    typeof nested.extraPrompt === 'string' ? nested.extraPrompt : '',
    typeof config.objectInsertExtraPrompt === 'string' ? config.objectInsertExtraPrompt : '',
    typeof config.customPrompt === 'string' ? config.customPrompt : '',
    typeof nested.placementIntent === 'string' ? nested.placementIntent : '',
    typeof config.placementIntent === 'string' ? config.placementIntent : '',
  ].join('\n');
  if (surface === 'wall' && /logo|标识|导视|海报|医院|名称|文字|屏幕|screen|poster|signage|wayfinding|brand/iu.test(text)) {
    return 'planar-graphic';
  }
  return fallback;
}

function readInsertElementKindValue(value: unknown): InsertElementKind | undefined {
  return value === 'planar-graphic' || value === 'volumetric-object' ? value : undefined;
}

function isPlanarGraphicObjectType(value: string | undefined): boolean {
  return value === 'signage'
    || value === 'logo'
    || value === 'wall-text'
    || value === 'hospital-signage'
    || value === 'brand-signage'
    || value === 'poster'
    || value === 'wayfinding'
    || value === 'screen-content';
}

function readPlanarAttachmentMode(
  value: unknown,
  objectType?: string,
  objectLabel?: unknown,
  extraPrompt?: unknown,
): PlanarAttachmentMode {
  if (value === 'flat-decal' || value === 'flat-sign' || value === 'raised-lettering' || value === 'screen-content') return value;
  const text = [
    objectType || '',
    typeof objectLabel === 'string' ? objectLabel : '',
    typeof extraPrompt === 'string' ? extraPrompt : '',
  ].join('\n');
  if (objectType === 'screen-content' || /screen|屏幕|显示屏|电视|monitor/iu.test(text)) return 'screen-content';
  if (/立体字|发光字|立体logo|raised|channel letter|3d letter/iu.test(text)) return 'raised-lettering';
  if (objectType === 'poster' || objectType === 'artwork' || /海报|墙贴|贴膜|喷绘|poster|decal|vinyl/iu.test(text)) return 'flat-decal';
  return 'flat-sign';
}

function readPlanarEdgeBandPx(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.max(1, Math.min(2, Math.round(value)));
  return 2;
}

function readObjectInsertSurface(config: Record<string, unknown>): ObjectInsertSurface {
  const nested = isRecord(config.objectInsert) ? config.objectInsert : {};
  const value = typeof nested.objectInsertSurface === 'string'
    ? nested.objectInsertSurface
    : typeof config.objectInsertSurface === 'string'
      ? config.objectInsertSurface
      : '';
  return objectInsertSurfaces.has(value) ? value as ObjectInsertSurface : 'auto';
}

function readObjectFidelity(config: Record<string, unknown>): ObjectFidelity {
  const nested = isRecord(config.objectInsert) ? config.objectInsert : {};
  const value = typeof nested.objectFidelity === 'string'
    ? nested.objectFidelity
    : typeof config.objectFidelity === 'string'
      ? config.objectFidelity
      : '';
  return objectFidelities.has(value) ? value as ObjectFidelity : 'balanced';
}

function readObjectInsertBooleanConstraint(
  config: Record<string, unknown>,
  key: 'enforceContactShadow' | 'enforceOcclusion' | 'enforcePerspectiveScale',
): boolean {
  const nested = isRecord(config.objectInsert) ? config.objectInsert : {};
  const value = typeof nested[key] === 'boolean' ? nested[key] : typeof config[key] === 'boolean' ? config[key] : undefined;
  return value === undefined ? true : value !== false;
}

function objectInsertIncludesObject(mode: ObjectInsertDebugMode): boolean {
  if (mode === 'source_placement_preview') return false;
  return mode !== 'source_prompt';
}

function objectInsertIncludesPreview(mode: ObjectInsertDebugMode): boolean {
  if (mode === 'source_placement_preview') return true;
  return mode === 'full' || mode === 'source_object_preview';
}

function objectInsertIncludesMask(mode: ObjectInsertDebugMode): boolean {
  return mode === 'full' || mode === 'source_object_mask';
}

function normalizeObjectInsertItemsForRequest(
  value: unknown,
  input: {
    defaultPlacementMode: ObjectInsertPlacementMode;
    defaultObjectType: string;
    defaultInsertElementKind: InsertElementKind;
    defaultSurface: ObjectInsertSurface;
    defaultFidelity: ObjectFidelity;
    defaultEnforceContactShadow: boolean;
    defaultEnforceOcclusion: boolean;
    defaultEnforcePerspectiveScale: boolean;
    inputAssetIds: string[];
    allowUnlistedReferenceAssetIds?: boolean;
  },
): ObjectInsertRequestItem[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isRecord)
    .map((item, index): ObjectInsertRequestItem => {
      const referenceAssetIds = readStringArray(item.referenceAssetIds)
        .map(assetId => assetId.trim())
        .filter(assetId => input.allowUnlistedReferenceAssetIds || input.inputAssetIds.includes(assetId))
        .slice(0, 6);
      const placement = normalizeObjectPlacement(item.placement);
      const placementMode = item.placementMode === 'strict' || item.placementMode === 'natural'
        ? item.placementMode
        : input.defaultPlacementMode;
      const placementConstraintMode = item.placementConstraintMode === 'strict' || item.placementConstraintMode === 'natural' || item.placementConstraintMode === 'soft-anchor'
        ? item.placementConstraintMode
        : 'soft-anchor';
      const objectType = isNonEmptyString(item.objectType) && objectInsertTypes.has(item.objectType.trim())
        ? item.objectType.trim()
        : input.defaultObjectType;
      const objectInsertSurface = typeof item.objectInsertSurface === 'string' && objectInsertSurfaces.has(item.objectInsertSurface)
        ? item.objectInsertSurface as ObjectInsertSurface
        : input.defaultSurface;
      const insertElementKind = readObjectInsertElementKind(item, objectType, objectInsertSurface, input.defaultInsertElementKind);
      const objectFidelity = typeof item.objectFidelity === 'string' && objectFidelities.has(item.objectFidelity)
        ? item.objectFidelity as ObjectFidelity
        : input.defaultFidelity;
      const attachmentMode = readPlanarAttachmentMode(item.attachmentMode, objectType, item.objectLabel, item.extraPrompt);
      const edgeBandPx = readPlanarEdgeBandPx(item.edgeBandPx);
      return {
        id: isNonEmptyString(item.id) ? item.id.trim() : `object-item-${index + 1}`,
        objectType,
        objectLabel: isNonEmptyString(item.objectLabel) ? item.objectLabel.trim() : undefined,
        insertElementKind,
        elementType: insertElementKind,
        referenceAssetIds,
        placement: placement || undefined,
        placementPreviewAssetId: isNonEmptyString(item.placementPreviewAssetId) ? item.placementPreviewAssetId.trim() : undefined,
        placementMaskAssetId: isNonEmptyString(item.placementMaskAssetId) ? item.placementMaskAssetId.trim() : undefined,
        objectInsertSurface,
        objectFidelity,
        enforceContactShadow: typeof item.enforceContactShadow === 'boolean' ? item.enforceContactShadow : input.defaultEnforceContactShadow,
        enforceOcclusion: typeof item.enforceOcclusion === 'boolean' ? item.enforceOcclusion : input.defaultEnforceOcclusion,
        enforcePerspectiveScale: typeof item.enforcePerspectiveScale === 'boolean' ? item.enforcePerspectiveScale : input.defaultEnforcePerspectiveScale,
        placementMode: insertElementKind === 'planar-graphic' ? 'strict' : placementMode,
        placementConstraintMode: insertElementKind === 'planar-graphic' ? 'strict' : placementConstraintMode,
        placementAnchorStrength: insertElementKind === 'planar-graphic' ? 1 : typeof item.placementAnchorStrength === 'number' && Number.isFinite(item.placementAnchorStrength) ? item.placementAnchorStrength : 0.72,
        maxCenterOffsetRatio: insertElementKind === 'planar-graphic' ? 0 : typeof item.maxCenterOffsetRatio === 'number' && Number.isFinite(item.maxCenterOffsetRatio) ? item.maxCenterOffsetRatio : 0.12,
        maxScaleAdjustmentRatio: insertElementKind === 'planar-graphic' ? 0 : typeof item.maxScaleAdjustmentRatio === 'number' && Number.isFinite(item.maxScaleAdjustmentRatio) ? item.maxScaleAdjustmentRatio : 0.18,
        maxRotationAdjustmentDeg: insertElementKind === 'planar-graphic' ? 0 : typeof item.maxRotationAdjustmentDeg === 'number' && Number.isFinite(item.maxRotationAdjustmentDeg) ? item.maxRotationAdjustmentDeg : 20,
        planarSizeLocked: insertElementKind === 'planar-graphic' ? true : item.planarSizeLocked === true,
        attachmentMode: insertElementKind === 'planar-graphic' ? attachmentMode : undefined,
        fusionStrategy: insertElementKind === 'planar-graphic' ? 'deterministic-planar-composite' : 'model-assisted-object-insert',
        lockPosition: insertElementKind === 'planar-graphic' ? true : item.lockPosition === true,
        lockSize: insertElementKind === 'planar-graphic' ? true : item.lockSize === true,
        lockAspectRatio: insertElementKind === 'planar-graphic' ? true : item.lockAspectRatio === true,
        preserveGraphicContent: insertElementKind === 'planar-graphic' ? true : item.preserveGraphicContent === true,
        preserveBackground: insertElementKind === 'planar-graphic' ? true : item.preserveBackground === true,
        aiEditableRegion: insertElementKind === 'planar-graphic' ? 'edge-band-only' : item.aiEditableRegion === 'edge-band-only' ? 'edge-band-only' : item.aiEditableRegion === 'full-object' ? 'full-object' : undefined,
        coreMaskMode: insertElementKind === 'planar-graphic' ? 'locked' : item.coreMaskMode === 'locked' ? 'locked' : undefined,
        edgeBandPx: insertElementKind === 'planar-graphic' ? edgeBandPx : undefined,
        maxMaskExpansionPx: insertElementKind === 'planar-graphic' ? edgeBandPx : typeof item.maxMaskExpansionPx === 'number' && Number.isFinite(item.maxMaskExpansionPx) ? Math.max(0, Math.round(item.maxMaskExpansionPx)) : undefined,
        placementIntent: isNonEmptyString(item.placementIntent) ? item.placementIntent.trim() : undefined,
        extraPrompt: isNonEmptyString(item.extraPrompt) ? item.extraPrompt.trim() : undefined,
      };
    })
    .filter(item => item.referenceAssetIds.length > 0 || item.placementPreviewAssetId || item.placementMaskAssetId)
    .slice(0, 8);
}

function buildObjectInsertInputOrderForRequest(
  items: ObjectInsertRequestItem[],
  needsObject: boolean,
  needsPreview: boolean,
  needsMask: boolean,
): Array<Record<string, unknown>> {
  let imageIndex = 2;
  const orders = items.map((item, itemIndex) => ({
    itemIndex,
    id: item.id,
    objectType: item.objectType,
    objectLabel: item.objectLabel,
    insertElementKind: item.insertElementKind,
    elementType: item.elementType,
    referenceImageIndexes: needsObject ? item.referenceAssetIds.map(() => imageIndex++) : [],
    objectInsertSurface: item.objectInsertSurface,
    objectFidelity: item.objectFidelity,
    enforceContactShadow: item.enforceContactShadow,
    enforceOcclusion: item.enforceOcclusion,
    enforcePerspectiveScale: item.enforcePerspectiveScale,
    placementMode: item.placementMode,
    placement: item.placement,
    planarSizeLocked: item.planarSizeLocked,
    attachmentMode: item.attachmentMode,
    fusionStrategy: item.fusionStrategy,
    lockPosition: item.lockPosition,
    lockSize: item.lockSize,
    lockAspectRatio: item.lockAspectRatio,
    preserveGraphicContent: item.preserveGraphicContent,
    preserveBackground: item.preserveBackground,
    aiEditableRegion: item.aiEditableRegion,
    coreMaskMode: item.coreMaskMode,
    edgeBandPx: item.edgeBandPx,
    maxMaskExpansionPx: item.maxMaskExpansionPx,
    placementIntent: item.placementIntent,
    extraPrompt: item.extraPrompt,
  }));
  const controlIndexes = new Map<string, number>();
  const readControlIndex = (assetId: string | undefined): number | undefined => {
    if (!assetId) return undefined;
    const existing = controlIndexes.get(assetId);
    if (existing) return existing;
    const next = imageIndex++;
    controlIndexes.set(assetId, next);
    return next;
  };
  return orders.map((order, itemIndex) => {
    const item = items[itemIndex];
    return {
      ...order,
      placementGuideImageIndex: needsPreview ? readControlIndex(item.placementPreviewAssetId) : undefined,
      placementMaskImageIndex: needsMask ? readControlIndex(item.placementMaskAssetId) : undefined,
    };
  });
}

function logGenerationJobModeStepDebug(stage: string, fields: { mode?: unknown; step?: unknown } = {}): void {
  if (process.env.NODE_ENV === 'production') return;
  console.debug('[GenerationJob mode/step]', {
    stage,
    mode: typeof fields.mode === 'string' ? sanitizeLogText(fields.mode) : fields.mode,
    step: typeof fields.step === 'string' ? sanitizeLogText(fields.step) : fields.step,
    allowedModes: allowedGenerationModes,
    allowedSteps: allowedGenerationSteps,
  });
}

function isGenerationStatus(value: unknown): value is GenerationRecord['status'] {
  return value === 'succeeded' || value === 'failed';
}

function isMaskMode(value: unknown): value is MaskMode {
  return value === 'asset-mask' || value === 'full-image';
}

function isReasonableImageDimension(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 64 && value <= 8192;
}

function isStringArrayWithLimit(value: unknown, limit: number): value is string[] {
  return Array.isArray(value) && value.length <= limit && value.every(item => typeof item === 'string' && item.trim().length > 0);
}

async function validateGenerationJobAssets(
  inputAssetIds: string[],
  mode: GenerationRecord['mode'],
  step: GenerationJob['step'],
  config: Record<string, unknown>,
  userId: string,
): Promise<{ ok: true } | { ok: false; error: ApiError }> {
  const isObjectInsert = isObjectInsertStep(step, config);
  for (const assetId of inputAssetIds) {
    const asset = await getImageAsset(assetId, userId);
    if (!asset) {
      return {
        ok: false,
        error: {
          message: 'Input image asset not found.',
          code: 'GENERATION_JOB_INPUT_ASSET_NOT_FOUND',
        },
      };
    }
  }

  if (mode === 'plan-colorize' && config.floorPlanMaterialMapping === true) {
    const validation = await validateFloorPlanMaterialGenerationAssets(inputAssetIds, step, config, userId);
    if (validation.ok === false) return validation;
  }

  for (const assetId of [
    ...readStringArray(config.materialTextureAssetIds),
    ...readStringArray(config.materialReferenceAssetIds),
    ...readStringArray(config.furnitureReferenceAssetIds),
  ]) {
    const asset = await getImageAsset(assetId, userId);
    if (!asset) {
      return {
        ok: false,
        error: {
          message: 'Reference image asset not found.',
          code: 'GENERATION_JOB_REFERENCE_ASSET_NOT_FOUND',
        },
      };
    }
  }

  const maskAssetId = (mode === 'inpaint' || mode === 'material-replace' || isObjectInsert) && config.maskMode === 'asset-mask' && typeof config.maskAssetId === 'string'
    ? config.maskAssetId.trim()
    : '';
  if (maskAssetId.length > 0) {
    const maskAsset = await getImageAsset(maskAssetId, userId);
    if (!maskAsset) {
      return {
        ok: false,
        error: {
          message: 'Mask image asset not found.',
          code: 'GENERATION_JOB_MASK_ASSET_NOT_FOUND',
        },
      };
    }
  }

  if (mode === 'material-replace') {
    const sourceImageAssetId = typeof config.sourceImageAssetId === 'string' ? config.sourceImageAssetId.trim() : '';
    if (!sourceImageAssetId || !inputAssetIds.includes(sourceImageAssetId)) {
      return {
        ok: false,
        error: {
          message: 'Source image asset is required for material-replace.',
          code: 'GENERATION_JOB_SOURCE_IMAGE_NOT_FOUND',
        },
      };
    }
  }

  if (mode === 'model-render') {
    const sourceImageAssetId = typeof config.sourceImageAssetId === 'string'
      ? config.sourceImageAssetId.trim()
      : typeof config.snapshotAssetId === 'string'
        ? config.snapshotAssetId.trim()
        : '';
    if (!sourceImageAssetId || !inputAssetIds.includes(sourceImageAssetId)) {
      return {
        ok: false,
        error: {
          message: 'Snapshot image asset is required for model-render.',
          code: 'GENERATION_JOB_SNAPSHOT_ASSET_NOT_FOUND',
        },
      };
    }

    const sourceModelAssetId = typeof config.sourceModelAssetId === 'string' ? config.sourceModelAssetId.trim() : '';
    if (sourceModelAssetId) {
      const modelAsset = await getModelAsset(sourceModelAssetId, userId);
      if (!modelAsset) {
        return {
          ok: false,
          error: {
            message: 'Source model asset not found.',
            code: 'GENERATION_JOB_SOURCE_MODEL_NOT_FOUND',
          },
        };
      }
    }
  }

  if (mode === 'panorama-roam-render') {
    const panoramaAssetId = typeof config.panoramaAssetId === 'string'
      ? config.panoramaAssetId.trim()
      : typeof config.sourceImageAssetId === 'string'
        ? config.sourceImageAssetId.trim()
        : '';
    if (!panoramaAssetId || !inputAssetIds.includes(panoramaAssetId)) {
      return {
        ok: false,
        error: {
          message: 'Panorama image asset is required for panorama-roam-render.',
          code: 'GENERATION_JOB_PANORAMA_ASSET_NOT_FOUND',
        },
      };
    }

    const sourceModelAssetId = typeof config.sourceModelAssetId === 'string' ? config.sourceModelAssetId.trim() : '';
    if (sourceModelAssetId) {
      const modelAsset = await getModelAsset(sourceModelAssetId, userId);
      if (!modelAsset) {
        return {
          ok: false,
          error: {
            message: 'Source model asset not found.',
            code: 'GENERATION_JOB_SOURCE_MODEL_NOT_FOUND',
          },
        };
      }
    }
  }

  return { ok: true };
}

function normalizeFloorPlanExpressionConfig(mode: GenerationRecord['mode'], config: Record<string, unknown>): void {
  if (mode !== 'floorplan' && mode !== 'plan-colorize') {
    delete config.floorPlanExpressionMode;
    delete config.floorPlanTextLanguage;
    return;
  }
  config.floorPlanExpressionMode = typeof config.floorPlanExpressionMode === 'string' && floorPlanExpressionModes.has(config.floorPlanExpressionMode)
    ? config.floorPlanExpressionMode
    : mode === 'floorplan'
      ? config.floorplanOutputMode === 'multi' ? 'multi-option' : config.floorplanRenderMode === 'flat-color' ? 'precise-material' : 'three-dimensional'
      : config.planColorizeBatchEnabled === true ? 'multi-option' : config.template === 'colored-plan' ? 'three-dimensional' : 'analysis';
  config.floorPlanTextLanguage = typeof config.floorPlanTextLanguage === 'string' && floorPlanTextLanguages.has(config.floorPlanTextLanguage)
    ? config.floorPlanTextLanguage
    : 'en';
  if (config.floorPlanTextLanguage === 'none') {
    config.enableLegend = false;
    config.enableAreaText = false;
    config.enableMaterialLegend = false;
    config.enableRoomLabels = false;
  }
}

async function validateFloorPlanMaterialGenerationAssets(
  inputAssetIds: string[],
  step: GenerationJob['step'],
  config: Record<string, unknown>,
  userId: string,
): Promise<{ ok: true } | { ok: false; error: ApiError }> {
  const promptInput = readFloorPlanMaterialPromptInput(config);
  if (!promptInput || step !== 'plan_colorize') {
    return { ok: false, error: { message: '区域材质彩平配置无效。', code: 'FLOOR_PLAN_MATERIAL_GENERATION_CONFIG_INVALID' } };
  }
  if (inputAssetIds[0] !== promptInput.sourceAssetId || inputAssetIds[1] !== promptInput.controlAssetId) {
    return { ok: false, error: { message: '输入图片顺序必须为原始平面图、材质控制图。', code: 'FLOOR_PLAN_MATERIAL_INPUT_ORDER_INVALID' } };
  }
  const regionSet = await getFloorPlanRegionSet(promptInput.regionSetId, userId);
  if (!regionSet || regionSet.status !== 'confirmed') {
    return { ok: false, error: { message: '已确认区域版本不存在或无权访问。', code: 'FLOOR_PLAN_REGION_SET_NOT_FOUND' } };
  }
  if (regionSet.sourceAssetId !== promptInput.sourceAssetId) {
    return { ok: false, error: { message: '原始平面图与区域版本不匹配。', code: 'FLOOR_PLAN_MATERIAL_SOURCE_MISMATCH' } };
  }
  const regionById = new Map(regionSet.regions.map(region => [region.id, region]));
  const savedMaterials = await listFloorPlanRegionMaterials(regionSet.id, userId);
  const materialByRegionId = new Map(savedMaterials.map(material => [material.regionId, material]));
  if (promptInput.assignments.length !== regionSet.regions.length || savedMaterials.length !== regionSet.regions.length) {
    return { ok: false, error: { message: '区域材质配置尚未完整保存。', code: 'FLOOR_PLAN_MATERIAL_REGION_MISMATCH' } };
  }
  for (const assignment of promptInput.assignments) {
    const region = regionById.get(assignment.regionId);
    const saved = materialByRegionId.get(assignment.regionId);
    if (!region || !saved || region.number !== assignment.number
      || saved.materialAssetId !== assignment.materialAssetId
      || saved.materialName !== assignment.materialName
      || saved.fallbackMode !== assignment.fallbackMode
      || saved.scale !== assignment.scale
      || saved.rotation !== assignment.rotation
      || saved.direction !== assignment.direction
      || saved.jointMode !== assignment.jointMode) {
      return { ok: false, error: { message: '材质配置已变化，请重新保存并生成控制图。', code: 'FLOOR_PLAN_MATERIAL_CONFIG_STALE' } };
    }
  }
  const allowedReferenceIds = new Set(promptInput.assignments.map(assignment => assignment.materialAssetId).filter((id): id is string => Boolean(id)));
  const referenceIds = readStringArray(config.floorPlanMaterialReferenceAssetIds);
  if (referenceIds.length > 2 || referenceIds.some(assetId => !allowedReferenceIds.has(assetId))) {
    return { ok: false, error: { message: '区域材质参考图配置无效。', code: 'FLOOR_PLAN_MATERIAL_REFERENCES_INVALID' } };
  }
  if (inputAssetIds.length !== 2 + referenceIds.length || referenceIds.some((assetId, index) => inputAssetIds[index + 2] !== assetId)) {
    return { ok: false, error: { message: '区域材质彩平输入图片顺序无效。', code: 'FLOOR_PLAN_MATERIAL_INPUT_ORDER_INVALID' } };
  }
  return { ok: true };
}

function readOptionalNullableString(
  value: unknown,
  code: string,
): { ok: true; value: string | null | undefined } | { ok: false; error: ApiError } {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }

  if (isNullableString(value)) {
    return { ok: true, value };
  }

  return { ok: false, error: { message: 'Generation image field must be a string or null.', code } };
}

function validateDataUrlSize(fieldName: string, dataUrl: string): string | null {
  const commaIndex = dataUrl.indexOf(',');
  if (commaIndex === -1) {
    return `${fieldName} must be a data URL.`;
  }

  const encoded = dataUrl.slice(commaIndex + 1);
  const estimatedBytes = Math.ceil((encoded.length * 3) / 4);
  const maxBytes = maxImageMb * 1024 * 1024;

  if (estimatedBytes > maxBytes) {
    return `${fieldName} exceeds ${maxImageMb}MB.`;
  }

  return null;
}

type ImagePolishModeInput = 'conservative' | 'standard' | 'materialization' | 'white-model-materialization';

function readImagePolishModeInput(value: unknown): ImagePolishModeInput | undefined {
  return value === 'conservative'
    || value === 'standard'
    || value === 'materialization'
    || value === 'white-model-materialization'
    ? value
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeFreeReferenceReferences(value: unknown, allowedAssetIds: string[]) {
  const allowedRoles = new Set(['style', 'material', 'furniture', 'lighting', 'composition', 'color', 'detail']);
  const allowedStrengths = new Set(['low', 'medium', 'high']);
  const items = Array.isArray(value) ? value : [];
  return allowedAssetIds.slice(0, 6).map(assetId => {
    const matched = items.find(item => isRecord(item) && item.assetId === assetId);
    const role = isRecord(matched) && typeof matched.role === 'string' && allowedRoles.has(matched.role)
      ? matched.role
      : 'style';
    const strength = isRecord(matched) && typeof matched.strength === 'string' && allowedStrengths.has(matched.strength)
      ? matched.strength
      : 'medium';
    const weight = isRecord(matched) && typeof matched.weight === 'number' && Number.isFinite(matched.weight)
      ? Math.max(0, Math.min(100, Math.round(matched.weight)))
      : strength === 'high' ? 85 : strength === 'low' ? 30 : 60;
    const crop = isRecord(matched) ? normalizeFreeReferenceCrop(matched.crop) : undefined;
    const allowedFocusAreas = new Set(['full', 'center', 'foreground', 'background', 'left', 'right', 'custom']);
    const focusArea = isRecord(matched) && typeof matched.focusArea === 'string' && allowedFocusAreas.has(matched.focusArea) ? matched.focusArea : 'full';
    const focusDescription = isRecord(matched) && typeof matched.focusDescription === 'string' ? matched.focusDescription.trim().slice(0, 160) : '';
    return { assetId, role, strength, weight, crop, focusArea, focusDescription: focusDescription || undefined };
  });
}

function normalizeFreeReferenceAspectRatio(value: unknown): string | null {
  const allowed = new Set(['source', '1:1', '4:3', '3:2', '16:9', '9:16', '2:1', '3:4']);
  if (value === undefined || value === null || value === '') return '16:9';
  return typeof value === 'string' && allowed.has(value) ? value : null;
}

function normalizeFreeReferenceStructureControl(value: unknown): 'strict' | 'balanced' | 'creative' {
  return value === 'strict' || value === 'creative' ? value : 'balanced';
}

function normalizeFreeReferenceCrop(value: unknown): { x: number; y: number; width: number; height: number } | undefined {
  if (!isRecord(value)) return undefined;
  const x = typeof value.x === 'number' && Number.isFinite(value.x) ? Math.max(0, Math.min(1, value.x)) : 0;
  const y = typeof value.y === 'number' && Number.isFinite(value.y) ? Math.max(0, Math.min(1, value.y)) : 0;
  const width = typeof value.width === 'number' && Number.isFinite(value.width) ? Math.max(0.05, Math.min(1 - x, value.width)) : 1 - x;
  const height = typeof value.height === 'number' && Number.isFinite(value.height) ? Math.max(0.05, Math.min(1 - y, value.height)) : 1 - y;
  return { x, y, width, height };
}

function normalizeBoundedNumber(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback;
}

function normalizeMaterialTextureOrigin(value: unknown): { x: number; y: number } {
  if (!isRecord(value)) return { x: 0.5, y: 0.5 };
  return {
    x: normalizeBoundedNumber(value.x, 0.5, 0, 1),
    y: normalizeBoundedNumber(value.y, 0.5, 0, 1),
  };
}

function normalizeSemanticObjectSelections(value: unknown): Array<{ id: string; objectType: string; x: number; y: number; label?: string }> {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).slice(0, 24).flatMap((item, index) => {
    if (typeof item.objectType !== 'string' || !materialReplaceObjectTypes.has(item.objectType)) return [];
    return [{
      id: typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 120) : `semantic-${index + 1}`,
      objectType: item.objectType,
      x: normalizeBoundedNumber(item.x, 0.5, 0, 1),
      y: normalizeBoundedNumber(item.y, 0.5, 0, 1),
      label: typeof item.label === 'string' && item.label.trim() ? item.label.trim().slice(0, 80) : undefined,
    }];
  });
}

function readStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0) : [];
}

function isEmailString(value: unknown): value is string {
  return typeof value === 'string' && /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(value.trim());
}

function readNonNegativeInteger(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback;
}
