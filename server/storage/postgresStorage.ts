import { randomUUID } from 'node:crypto';
import { Pool, type PoolConfig, type QueryResult, type QueryResultRow } from 'pg';
import {
  AdminDashboard,
  AssetVersion,
  ClaimGenerationJobInput,
  CreateAssetVersionInput,
  CreateEditMessageInput,
  CreateEditSessionInput,
  CreateFloorPlanRegionSetInput,
  CreateGenerationJobInput,
  CreateGenerationRecordInput,
  CreateGenerationResultInput,
  CreateImageAssetInput,
  CreateModelAssetInput,
  CreateProjectInput,
  CreatePromptTemplateInput,
  CreateShareFeedbackInput,
  CreateShareLinkInput,
  CreateUserProfileInput,
  CreditBalance,
  CreditTransaction,
  CreditTransactionInput,
  EditMessage,
  EditSession,
  FloorPlanRegion,
  FloorPlanRegionMaterial,
  FloorPlanRegionSet,
  GenerationJob,
  GenerationRecord,
  GenerationResult,
  ImageAsset,
  ModelAsset,
  Project,
  PromptTemplateFilters,
  PromptTemplateRecord,
  SaveFloorPlanRegionMaterialInput,
  ShareFeedback,
  ShareLink,
  StorageAdapter,
  UpdateGenerationJobInput,
  UpdateGenerationResultInput,
  UpdateModelAssetInput,
  UpdateProjectInput,
  UpdateUserProfileInput,
  UserProfile,
} from './types';

export interface PostgresQueryable {
  query<T extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<T>>;
}

let sharedPostgresPool: Pool | null = null;

export function buildPostgresPoolConfig(env: NodeJS.ProcessEnv = process.env): PoolConfig {
  const connectionString = (env.DATABASE_URL || '').trim();
  const sslMode = (env.DATABASE_SSL || env.PGSSLMODE || '').trim().toLowerCase();
  const ssl = sslMode === 'require' || sslMode === 'true' || sslMode === '1'
    ? { rejectUnauthorized: false }
    : sslMode === 'verify-full'
      ? { rejectUnauthorized: true }
      : undefined;

  const max = readPositiveInteger(env.PG_POOL_MAX, 15);
  const idleTimeoutMillis = readPositiveInteger(env.PG_IDLE_TIMEOUT_MS, 30_000);
  const connectionTimeoutMillis = readPositiveInteger(env.PG_CONNECT_TIMEOUT_MS, 10_000);

  if (connectionString) {
    return {
      connectionString,
      max,
      idleTimeoutMillis,
      connectionTimeoutMillis,
      ...(ssl ? { ssl } : {}),
    };
  }

  const host = (env.PGHOST || '').trim();
  const database = (env.PGDATABASE || '').trim();
  const user = (env.PGUSER || '').trim();
  if (!host || !database || !user) {
    throw new Error(
      'DATA_BACKEND=postgres 需要配置 DATABASE_URL（或完整的 PGHOST / PGDATABASE / PGUSER / PGPASSWORD）。',
    );
  }

  return {
    host,
    port: readPositiveInteger(env.PGPORT, 5432),
    database,
    user,
    password: env.PGPASSWORD || '',
    max,
    idleTimeoutMillis,
    connectionTimeoutMillis,
    ...(ssl ? { ssl } : {}),
  };
}

export function getPostgresPool(): Pool {
  if (!sharedPostgresPool) {
    sharedPostgresPool = new Pool(buildPostgresPoolConfig());
  }
  return sharedPostgresPool;
}

export async function closePostgresPool(): Promise<void> {
  if (!sharedPostgresPool) return;
  const pool = sharedPostgresPool;
  sharedPostgresPool = null;
  await pool.end();
}

export class PostgresStorageAdapter implements StorageAdapter {
  private readonly db: PostgresQueryable;

  constructor(queryable?: PostgresQueryable) {
    this.db = queryable ?? getPostgresPool();
  }

  async ensureReady(): Promise<void> {
    await this.db.query('select 1 from public.projects limit 1');
  }

  async ensureFloorPlanSchemaReady(): Promise<void> {
    await this.db.query('select 1 from public.floor_plan_region_sets limit 1');
    await this.db.query('select 1 from public.floor_plan_region_materials limit 1');
  }

  async listUserProfiles(): Promise<UserProfile[]> {
    const res = await this.db.query<UserProfileRow>(
      'select * from public.profiles order by created_at desc',
    );
    return res.rows.map(mapUserProfileRow);
  }

  async getUserProfile(id: string): Promise<UserProfile | null> {
    const res = await this.db.query<UserProfileRow>(
      'select * from public.profiles where id = $1 limit 1',
      [id],
    );
    return res.rows[0] ? mapUserProfileRow(res.rows[0]) : null;
  }

  async getUserProfileByEmail(email: string): Promise<UserProfile | null> {
    const normalized = email.trim().toLowerCase();
    if (!normalized) return null;
    const res = await this.db.query<UserProfileRow>(
      'select * from public.profiles where lower(email) = $1 limit 1',
      [normalized],
    );
    return res.rows[0] ? mapUserProfileRow(res.rows[0]) : null;
  }

  async getUserProfileByWeChat(input: { openId: string; unionId?: string | null }): Promise<UserProfile | null> {
    const openId = input.openId.trim();
    const unionId = input.unionId?.trim() || null;

    if (unionId) {
      const byUnion = await this.db.query<UserProfileRow>(
        'select * from public.profiles where wechat_unionid = $1 limit 1',
        [unionId],
      );
      if (byUnion.rows[0]) return mapUserProfileRow(byUnion.rows[0]);
    }

    if (!openId) return null;
    const byOpen = await this.db.query<UserProfileRow>(
      'select * from public.profiles where wechat_openid = $1 limit 1',
      [openId],
    );
    return byOpen.rows[0] ? mapUserProfileRow(byOpen.rows[0]) : null;
  }

  async createUserProfile(input: CreateUserProfileInput): Promise<UserProfile> {
    const now = new Date().toISOString();
    const res = await this.db.query<UserProfileRow>(
      `insert into public.profiles (
         id, email, name, avatar_url, wechat_openid, wechat_unionid, password_hash, role, status, created_at, updated_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       on conflict (id) do update set
         email = excluded.email,
         name = excluded.name,
         avatar_url = coalesce(excluded.avatar_url, public.profiles.avatar_url),
         wechat_openid = coalesce(excluded.wechat_openid, public.profiles.wechat_openid),
         wechat_unionid = coalesce(excluded.wechat_unionid, public.profiles.wechat_unionid),
         password_hash = coalesce(excluded.password_hash, public.profiles.password_hash),
         role = excluded.role,
         status = excluded.status,
         updated_at = excluded.updated_at
       returning *`,
      [
        input.id,
        input.email.trim().toLowerCase(),
        input.name.trim(),
        input.avatarUrl ?? null,
        input.wechatOpenId ?? null,
        input.wechatUnionId ?? null,
        input.passwordHash ?? null,
        input.role ?? 'member',
        input.status ?? 'active',
        now,
        now,
      ],
    );
    return mapUserProfileRow(res.rows[0]);
  }

  async updateUserProfile(id: string, input: UpdateUserProfileInput): Promise<UserProfile | null> {
    const sets: string[] = ['updated_at = $2'];
    const params: unknown[] = [id, new Date().toISOString()];
    const pushField = (column: string, value: unknown) => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };

    if (input.email !== undefined) pushField('email', input.email.trim().toLowerCase());
    if (input.name !== undefined) pushField('name', input.name.trim());
    if (input.avatarUrl !== undefined) pushField('avatar_url', input.avatarUrl);
    if (input.wechatOpenId !== undefined) pushField('wechat_openid', input.wechatOpenId);
    if (input.wechatUnionId !== undefined) pushField('wechat_unionid', input.wechatUnionId);
    if (input.passwordHash !== undefined) pushField('password_hash', input.passwordHash);
    if (input.role !== undefined) pushField('role', input.role);
    if (input.status !== undefined) pushField('status', input.status);

    const res = await this.db.query<UserProfileRow>(
      `update public.profiles set ${sets.join(', ')} where id = $1 returning *`,
      params,
    );
    return res.rows[0] ? mapUserProfileRow(res.rows[0]) : null;
  }

  async listProjects(userId: string): Promise<Project[]> {
    const res = await this.db.query<ProjectRow>(
      'select * from public.projects where user_id = $1 and deleted_at is null order by created_at desc',
      [userId],
    );
    return res.rows.map(mapProjectRow);
  }

  async createProject(input: CreateProjectInput): Promise<Project> {
    const now = new Date().toISOString();
    const res = await this.db.query<ProjectRow>(
      `insert into public.projects (
         id, user_id, name, description, status, cover_image_url, created_at, updated_at, deleted_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, null)
       returning *`,
      [
        `project_${randomUUID()}`,
        input.userId,
        input.name,
        input.description ?? '',
        input.status ?? 'active',
        input.coverImageUrl ?? null,
        now,
        now,
      ],
    );
    return mapProjectRow(res.rows[0]);
  }

  async getProject(id: string, userId?: string): Promise<Project | null> {
    const res = userId
      ? await this.db.query<ProjectRow>(
          'select * from public.projects where id = $1 and user_id = $2 and deleted_at is null limit 1',
          [id, userId],
        )
      : await this.db.query<ProjectRow>(
          'select * from public.projects where id = $1 and deleted_at is null limit 1',
          [id],
        );
    return res.rows[0] ? mapProjectRow(res.rows[0]) : null;
  }

  async updateProject(id: string, userId: string, input: UpdateProjectInput): Promise<Project | null> {
    const sets: string[] = ['updated_at = $3'];
    const params: unknown[] = [id, userId, new Date().toISOString()];
    const pushField = (column: string, value: unknown) => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (input.name !== undefined) pushField('name', input.name);
    if (input.description !== undefined) pushField('description', input.description);
    if (input.status !== undefined) pushField('status', input.status);
    if (input.coverImageUrl !== undefined) pushField('cover_image_url', input.coverImageUrl);

    const res = await this.db.query<ProjectRow>(
      `update public.projects set ${sets.join(', ')} where id = $1 and user_id = $2 and deleted_at is null returning *`,
      params,
    );
    return res.rows[0] ? mapProjectRow(res.rows[0]) : null;
  }

  async softDeleteProject(id: string, userId: string): Promise<Project | null> {
    const now = new Date().toISOString();
    const res = await this.db.query<ProjectRow>(
      `update public.projects
         set deleted_at = $3, status = 'archived', updated_at = $3
       where id = $1 and user_id = $2 and deleted_at is null
       returning *`,
      [id, userId, now],
    );
    return res.rows[0] ? mapProjectRow(res.rows[0]) : null;
  }

  async listProjectGenerations(projectId: string, userId: string): Promise<GenerationRecord[]> {
    const res = await this.db.query<GenerationRecordRow>(
      `select * from public.generation_records
       where project_id = $1 and user_id = $2
       order by created_at desc`,
      [projectId, userId],
    );
    const records = res.rows.map(mapGenerationRecordRow);
    return Promise.all(records.map(async record => ({
      ...record,
      results: record.jobId ? await this.listGenerationResults(record.jobId, userId) : [],
    })));
  }

  async createGenerationRecord(input: CreateGenerationRecordInput): Promise<GenerationRecord | null> {
    const project = await this.getProject(input.projectId, input.userId);
    if (!project) return null;

    const now = new Date().toISOString();
    const res = await this.db.query<GenerationRecordRow>(
      `insert into public.generation_records (
         id, user_id, project_id, job_id, mode, step, prompt,
         input_image_url, input_image_data_preview,
         output_image_url, output_image_data_preview,
         provider, status, created_at, updated_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       returning *`,
      [
        `generation_${randomUUID()}`,
        input.userId,
        input.projectId,
        input.jobId ?? null,
        input.mode,
        input.step ?? null,
        input.prompt,
        input.inputImageUrl ?? null,
        input.inputImageDataPreview ?? null,
        input.outputImageUrl ?? null,
        input.outputImageDataPreview ?? null,
        input.provider,
        input.status ?? 'succeeded',
        now,
        now,
      ],
    );

    if (!project.coverImageUrl && (input.outputImageDataPreview || input.outputImageUrl)) {
      await this.db.query(
        'update public.projects set cover_image_url = $1, updated_at = $2 where id = $3 and user_id = $4',
        [input.outputImageDataPreview || input.outputImageUrl, now, input.projectId, input.userId],
      );
    } else {
      await this.db.query(
        'update public.projects set updated_at = $1 where id = $2 and user_id = $3',
        [now, input.projectId, input.userId],
      );
    }

    return mapGenerationRecordRow(res.rows[0]);
  }

  async listGenerationResults(jobId: string, userId?: string): Promise<GenerationResult[]> {
    const res = userId
      ? await this.db.query<GenerationResultRow>(
          'select * from public.generation_results where job_id = $1 and user_id = $2 order by created_at asc',
          [jobId, userId],
        )
      : await this.db.query<GenerationResultRow>(
          'select * from public.generation_results where job_id = $1 order by created_at asc',
          [jobId],
        );
    return res.rows.map(mapGenerationResultRow);
  }

  async createGenerationResult(input: CreateGenerationResultInput): Promise<GenerationResult | null> {
    const project = await this.getProject(input.projectId, input.userId);
    const job = await this.getGenerationJob(input.jobId, input.userId);
    if (!project || !job) return null;

    if (input.resultKey) {
      const existing = await this.db.query<GenerationResultRow>(
        'select * from public.generation_results where job_id = $1 and result_key = $2 limit 1',
        [input.jobId, input.resultKey],
      );
      if (existing.rows[0]) return mapGenerationResultRow(existing.rows[0]);
    }

    const now = new Date().toISOString();
    if (input.isSelected) {
      await this.db.query(
        'update public.generation_results set is_selected = false, updated_at = $1 where job_id = $2 and user_id = $3',
        [now, input.jobId, input.userId],
      );
    }

    const res = await this.db.query<GenerationResultRow>(
      `insert into public.generation_results (
         id, user_id, project_id, job_id, asset_id, image_url,
         is_selected, is_favorite, result_key, metadata, created_at, updated_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12)
       returning *`,
      [
        `result_${randomUUID()}`,
        input.userId,
        input.projectId,
        input.jobId,
        input.assetId,
        input.imageUrl,
        input.isSelected ?? false,
        input.isFavorite ?? false,
        input.resultKey ?? null,
        input.metadata ? JSON.stringify(input.metadata) : null,
        now,
        now,
      ],
    );
    return mapGenerationResultRow(res.rows[0]);
  }

  async updateGenerationResult(id: string, userId: string, input: UpdateGenerationResultInput): Promise<GenerationResult | null> {
    const current = await this.db.query<GenerationResultRow>(
      'select * from public.generation_results where id = $1 and user_id = $2 limit 1',
      [id, userId],
    );
    if (!current.rows[0]) return null;

    const now = new Date().toISOString();
    if (input.isSelected) {
      await this.db.query(
        'update public.generation_results set is_selected = false, updated_at = $1 where job_id = $2 and user_id = $3',
        [now, current.rows[0].job_id, userId],
      );
    }

    const sets: string[] = ['updated_at = $3'];
    const params: unknown[] = [id, userId, now];
    if (input.isSelected !== undefined) {
      params.push(input.isSelected);
      sets.push(`is_selected = $${params.length}`);
    }
    if (input.isFavorite !== undefined) {
      params.push(input.isFavorite);
      sets.push(`is_favorite = $${params.length}`);
    }
    if (input.metadata !== undefined) {
      const merged = { ...(current.rows[0].metadata || {}), ...input.metadata };
      params.push(JSON.stringify(merged));
      sets.push(`metadata = $${params.length}::jsonb`);
    }

    const res = await this.db.query<GenerationResultRow>(
      `update public.generation_results set ${sets.join(', ')} where id = $1 and user_id = $2 returning *`,
      params,
    );
    return res.rows[0] ? mapGenerationResultRow(res.rows[0]) : null;
  }

  async createGenerationJob(input: CreateGenerationJobInput): Promise<GenerationJob | null> {
    const project = await this.getProject(input.projectId, input.userId);
    if (!project) return null;

    const now = new Date().toISOString();
    const step = input.step ?? readGenerationJobStep(input.config) ?? null;
    const configPayload = {
      ...input.config,
      ...(step && input.config.step === undefined ? { step } : {}),
      __diagnostics: {
        phase: 'queued',
        timing: { jobCreatedAt: now },
      },
    };
    const maxAttempts = Math.max(1, input.maxAttempts ?? readPositiveInteger(process.env.GENERATION_JOB_MAX_ATTEMPTS, 3));

    try {
      const res = await this.db.query<GenerationJobRow>(
        `insert into public.generation_jobs (
           id, user_id, project_id, mode, step, prompt, config, input_asset_ids,
           status, progress, provider, output_asset_id, output_asset_ids, error_message,
           created_at, updated_at, started_at, finished_at,
           credit_cost, credit_refunded, failure_reason, idempotency_key,
           attempt_count, max_attempts
         ) values (
           $1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb,
           'queued', 0, $9, null, '[]'::jsonb, null,
           $10, $10, null, null,
           $11, false, null, $12,
           0, $13
         )
         returning *`,
        [
          `job_${randomUUID()}`,
          input.userId,
          input.projectId,
          input.mode,
          step,
          input.prompt,
          JSON.stringify(configPayload),
          JSON.stringify(input.inputAssetIds),
          input.provider,
          now,
          input.creditCost ?? 0,
          input.idempotencyKey ?? null,
          maxAttempts,
        ],
      );
      await this.db.query(
        'update public.projects set updated_at = $1 where id = $2 and user_id = $3',
        [now, input.projectId, input.userId],
      );
      return mapGenerationJobRow(res.rows[0]);
    } catch (error) {
      if (input.idempotencyKey && isPgUniqueViolation(error)) {
        return this.getGenerationJobByIdempotencyKey(input.userId, input.idempotencyKey);
      }
      throw error;
    }
  }

  async getGenerationJob(id: string, userId?: string): Promise<GenerationJob | null> {
    const res = userId
      ? await this.db.query<GenerationJobRow>(
          'select * from public.generation_jobs where id = $1 and user_id = $2 limit 1',
          [id, userId],
        )
      : await this.db.query<GenerationJobRow>(
          'select * from public.generation_jobs where id = $1 limit 1',
          [id],
        );
    return res.rows[0] ? mapGenerationJobRow(res.rows[0]) : null;
  }

  async getGenerationJobByIdempotencyKey(userId: string, idempotencyKey: string): Promise<GenerationJob | null> {
    const res = await this.db.query<GenerationJobRow>(
      'select * from public.generation_jobs where user_id = $1 and idempotency_key = $2 limit 1',
      [userId, idempotencyKey],
    );
    return res.rows[0] ? mapGenerationJobRow(res.rows[0]) : null;
  }

  async listRunnableGenerationJobs(): Promise<GenerationJob[]> {
    const res = await this.db.query<GenerationJobRow>(
      `select * from public.generation_jobs
       where status in ('queued', 'running')
       order by created_at asc`,
    );
    return res.rows.map(mapGenerationJobRow);
  }

  async claimGenerationJob(input: ClaimGenerationJobInput): Promise<GenerationJob | null> {
    const res = await this.db.query<GenerationJobRow>(
      'select * from public.claim_generation_job($1, $2, $3, $4)',
      [
        input.workerId,
        Math.max(1, Math.ceil(input.leaseDurationMs / 1000)),
        Math.max(1, Math.ceil(input.executionTimeoutMs / 1000)),
        input.preferredJobId ?? null,
      ],
    );
    return res.rows[0] ? mapGenerationJobRow(res.rows[0]) : null;
  }

  async renewGenerationJobLease(id: string, workerId: string, leaseDurationMs: number): Promise<boolean> {
    const res = await this.db.query<{ renewed: boolean }>(
      'select public.renew_generation_job_lease($1, $2, $3) as renewed',
      [id, workerId, Math.max(1, Math.ceil(leaseDurationMs / 1000))],
    );
    return res.rows[0]?.renewed === true;
  }

  async updateGenerationJobWithLease(
    id: string,
    workerId: string,
    input: UpdateGenerationJobInput,
  ): Promise<GenerationJob | null> {
    return this.updateGenerationJobInternal(id, input, workerId);
  }

  async updateGenerationJob(id: string, input: UpdateGenerationJobInput): Promise<GenerationJob | null> {
    return this.updateGenerationJobInternal(id, input);
  }

  private async updateGenerationJobInternal(
    id: string,
    input: UpdateGenerationJobInput,
    workerId?: string,
  ): Promise<GenerationJob | null> {
    const sets: string[] = ['updated_at = $2'];
    const params: unknown[] = [id, new Date().toISOString()];
    const push = (column: string, value: unknown, cast = '') => {
      params.push(value);
      sets.push(`${column} = $${params.length}${cast}`);
    };

    if (input.status !== undefined) push('status', input.status);
    if (input.progress !== undefined) push('progress', input.progress);
    if (input.outputAssetId !== undefined) push('output_asset_id', input.outputAssetId);
    if (input.outputAssetIds !== undefined) push('output_asset_ids', JSON.stringify(input.outputAssetIds), '::jsonb');
    if (input.errorMessage !== undefined) push('error_message', input.errorMessage);
    if (input.startedAt !== undefined) push('started_at', input.startedAt);
    if (input.finishedAt !== undefined) push('finished_at', input.finishedAt);
    if (input.creditCost !== undefined) push('credit_cost', input.creditCost);
    if (input.creditRefunded !== undefined) push('credit_refunded', input.creditRefunded);
    if (input.failureReason !== undefined) push('failure_reason', input.failureReason);
    if (input.attemptCount !== undefined) push('attempt_count', input.attemptCount);
    if (input.maxAttempts !== undefined) push('max_attempts', input.maxAttempts);
    if (input.nextAttemptAt !== undefined) push('next_attempt_at', input.nextAttemptAt);
    if (input.leaseOwner !== undefined) push('lease_owner', input.leaseOwner);
    if (input.leaseExpiresAt !== undefined) push('lease_expires_at', input.leaseExpiresAt);
    if (input.heartbeatAt !== undefined) push('heartbeat_at', input.heartbeatAt);
    if (input.executionTimeoutAt !== undefined) push('execution_timeout_at', input.executionTimeoutAt);
    if (input.providerStartedAt !== undefined) push('provider_started_at', input.providerStartedAt);
    if (input.providerFinishedAt !== undefined) push('provider_finished_at', input.providerFinishedAt);
    if (input.providerDurationMs !== undefined) push('provider_duration_ms', input.providerDurationMs);
    if (input.lastErrorCode !== undefined) push('last_error_code', input.lastErrorCode);
    if (input.lastErrorCategory !== undefined) push('last_error_category', input.lastErrorCategory);
    if (input.lastErrorRetryable !== undefined) push('last_error_retryable', input.lastErrorRetryable);
    if (input.diagnostics !== undefined) {
      const current = await this.getGenerationJob(id);
      const nextConfig = {
        ...(current?.config || {}),
        __diagnostics: input.diagnostics,
      };
      push('config', JSON.stringify(nextConfig), '::jsonb');
    }

    let whereClause = 'where id = $1';
    if (workerId) {
      params.push(workerId);
      whereClause += ` and lease_owner = $${params.length}`;
    }

    const res = await this.db.query<GenerationJobRow>(
      `update public.generation_jobs set ${sets.join(', ')} ${whereClause} returning *`,
      params,
    );
    return res.rows[0] ? mapGenerationJobRow(res.rows[0]) : null;
  }

  async cancelGenerationJob(id: string, userId?: string): Promise<GenerationJob | null> {
    const current = await this.getGenerationJob(id, userId);
    if (!current) return null;
    if (current.status === 'succeeded' || current.status === 'failed' || current.status === 'cancelled' || current.status === 'timeout') {
      return current;
    }

    const now = new Date().toISOString();
    return this.updateGenerationJob(id, {
      status: 'cancelled',
      progress: Math.min(current.progress, 99),
      failureReason: 'cancelled',
      finishedAt: now,
      leaseOwner: null,
      leaseExpiresAt: null,
      heartbeatAt: null,
    });
  }

  async createImageAsset(input: CreateImageAssetInput): Promise<ImageAsset> {
    const res = await this.db.query<ImageAssetRow>(
      `insert into public.image_assets (id, user_id, url, filename, mime_type, size, created_at)
       values ($1, $2, $3, $4, $5, $6, $7)
       returning *`,
      [
        `image_${randomUUID()}`,
        input.userId,
        input.url,
        input.filename,
        input.mimeType,
        input.size,
        new Date().toISOString(),
      ],
    );
    return mapImageAssetRow(res.rows[0]);
  }

  async getImageAsset(id: string, userId?: string): Promise<ImageAsset | null> {
    const res = userId
      ? await this.db.query<ImageAssetRow>(
          'select * from public.image_assets where id = $1 and user_id = $2 limit 1',
          [id, userId],
        )
      : await this.db.query<ImageAssetRow>(
          'select * from public.image_assets where id = $1 limit 1',
          [id],
        );
    return res.rows[0] ? mapImageAssetRow(res.rows[0]) : null;
  }

  async listImageAssets(userId: string, limit = 40): Promise<ImageAsset[]> {
    const res = await this.db.query<ImageAssetRow>(
      'select * from public.image_assets where user_id = $1 order by created_at desc limit $2',
      [userId, Math.max(1, Math.min(100, limit))],
    );
    return res.rows.map(mapImageAssetRow);
  }

  async createFloorPlanRegionSet(input: CreateFloorPlanRegionSetInput): Promise<FloorPlanRegionSet> {
    const now = new Date().toISOString();
    const res = await this.db.query<FloorPlanRegionSetRow>(
      `insert into public.floor_plan_region_sets (
         id, user_id, source_asset_id, width, height, regions, auto_regions,
         overlay_asset_id, status, version_number, base_region_set_id,
         locked_at, confirmed_at, created_at, updated_at
       ) values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11, $12, $13, $14, $15)
       returning *`,
      [
        `floor_regions_${randomUUID()}`,
        input.userId,
        input.sourceAssetId,
        input.width,
        input.height,
        JSON.stringify(input.regions),
        JSON.stringify(input.autoRegions.length ? input.autoRegions : input.regions),
        input.overlayAssetId,
        input.status ?? 'recognized',
        input.versionNumber ?? 1,
        input.baseRegionSetId ?? null,
        input.lockedAt ?? null,
        input.confirmedAt ?? null,
        now,
        now,
      ],
    );
    return mapFloorPlanRegionSetRow(res.rows[0], input.overlayUrl);
  }

  async getFloorPlanRegionSet(id: string, userId: string): Promise<FloorPlanRegionSet | null> {
    const res = await this.db.query<FloorPlanRegionSetRow>(
      'select * from public.floor_plan_region_sets where id = $1 and user_id = $2 limit 1',
      [id, userId],
    );
    if (!res.rows[0]) return null;
    const row = res.rows[0];
    const overlay = row.overlay_asset_id ? await this.getImageAsset(row.overlay_asset_id, userId) : null;
    return mapFloorPlanRegionSetRow(row, overlay?.url || null);
  }

  async getLatestFloorPlanRegionSet(sourceAssetId: string, userId: string): Promise<FloorPlanRegionSet | null> {
    const res = await this.db.query<FloorPlanRegionSetRow>(
      `select * from public.floor_plan_region_sets
       where source_asset_id = $1 and user_id = $2
       order by version_number desc, updated_at desc
       limit 1`,
      [sourceAssetId, userId],
    );
    if (!res.rows[0]) return null;
    const row = res.rows[0];
    const overlay = row.overlay_asset_id ? await this.getImageAsset(row.overlay_asset_id, userId) : null;
    return mapFloorPlanRegionSetRow(row, overlay?.url || null);
  }

  async updateFloorPlanRegionSet(
    id: string,
    userId: string,
    input: {
      regions?: FloorPlanRegion[];
      autoRegions?: FloorPlanRegion[];
      overlayAssetId?: string | null;
      overlayUrl?: string | null;
      status?: FloorPlanRegionSet['status'];
      confirmedAt?: string | null;
      lockedAt?: string | null;
    },
  ): Promise<FloorPlanRegionSet | null> {
    const sets: string[] = ['updated_at = $3'];
    const params: unknown[] = [id, userId, new Date().toISOString()];
    const push = (column: string, value: unknown, cast = '') => {
      params.push(value);
      sets.push(`${column} = $${params.length}${cast}`);
    };
    if (input.regions) push('regions', JSON.stringify(input.regions), '::jsonb');
    if (input.autoRegions) push('auto_regions', JSON.stringify(input.autoRegions), '::jsonb');
    if (input.overlayAssetId !== undefined) push('overlay_asset_id', input.overlayAssetId);
    if (input.status) push('status', input.status);
    if (input.confirmedAt !== undefined) push('confirmed_at', input.confirmedAt);
    if (input.lockedAt !== undefined) push('locked_at', input.lockedAt);

    const res = await this.db.query<FloorPlanRegionSetRow>(
      `update public.floor_plan_region_sets set ${sets.join(', ')} where id = $1 and user_id = $2 returning *`,
      params,
    );
    if (!res.rows[0]) return null;
    const row = res.rows[0];
    const overlay = row.overlay_asset_id ? await this.getImageAsset(row.overlay_asset_id, userId) : null;
    return mapFloorPlanRegionSetRow(row, overlay?.url || null);
  }

  async listFloorPlanRegionMaterials(regionSetId: string, userId: string): Promise<FloorPlanRegionMaterial[]> {
    const res = await this.db.query<FloorPlanRegionMaterialRow>(
      `select * from public.floor_plan_region_materials
       where region_set_id = $1 and user_id = $2
       order by created_at asc`,
      [regionSetId, userId],
    );
    return Promise.all(res.rows.map(async row => {
      const asset = row.material_asset_id ? await this.getImageAsset(row.material_asset_id, userId) : null;
      return mapFloorPlanRegionMaterialRow(row, asset?.url || null);
    }));
  }

  async saveFloorPlanRegionMaterials(
    regionSetId: string,
    userId: string,
    materials: SaveFloorPlanRegionMaterialInput[],
  ): Promise<FloorPlanRegionMaterial[]> {
    const now = new Date().toISOString();
    const existing = new Map((await this.listFloorPlanRegionMaterials(regionSetId, userId)).map(m => [m.regionId, m]));

    for (const material of materials) {
      const id = existing.get(material.regionId)?.id || `floor_material_${randomUUID()}`;
      const createdAt = existing.get(material.regionId)?.createdAt || now;
      await this.db.query(
        `insert into public.floor_plan_region_materials (
           id, user_id, region_set_id, region_id, material_asset_id, material_name,
           scale, rotation, direction, joint_mode, fallback_mode, created_at, updated_at
         ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         on conflict (region_set_id, region_id) do update set
           material_asset_id = excluded.material_asset_id,
           material_name = excluded.material_name,
           scale = excluded.scale,
           rotation = excluded.rotation,
           direction = excluded.direction,
           joint_mode = excluded.joint_mode,
           fallback_mode = excluded.fallback_mode,
           updated_at = excluded.updated_at`,
        [
          id,
          userId,
          regionSetId,
          material.regionId,
          material.materialAssetId,
          material.materialName,
          material.scale,
          material.rotation,
          material.direction,
          material.jointMode,
          material.fallbackMode,
          createdAt,
          now,
        ],
      );
    }

    return this.listFloorPlanRegionMaterials(regionSetId, userId);
  }

  async createEditSession(input: CreateEditSessionInput, sourceAsset: ImageAsset): Promise<{ session: EditSession; version: AssetVersion }> {
    const now = new Date().toISOString();
    const sessionId = `edit_session_${randomUUID()}`;
    const versionId = `asset_version_${randomUUID()}`;

    await this.db.query(
      `insert into public.edit_sessions (
         id, user_id, project_id, source_asset_id, original_version_id, current_version_id,
         primary_version_id, final_version_id, title, permanent_constraints, aspect_ratio, status, created_at, updated_at
       ) values ($1, $2, $3, $4, null, null, null, null, $5, $6::jsonb, $7, 'active', $8, $8)`,
      [
        sessionId,
        input.userId,
        input.projectId,
        input.sourceAssetId,
        input.title,
        JSON.stringify(input.permanentConstraints),
        input.aspectRatio,
        now,
      ],
    );

    const versionRes = await this.db.query<AssetVersionRow>(
      `insert into public.asset_versions (
         id, asset_id, session_id, parent_version_id, restored_from_version_id, version_number,
         display_name, note, storage_path, public_url, user_instruction, compiled_prompt,
         provider, model, generation_job_id, created_by, created_at, exported_at
       ) values ($1, $2, $3, null, null, 0, '原图', '', $4, $5, '', '', null, null, null, $6, $7, null)
       returning *`,
      [
        versionId,
        sourceAsset.id,
        sessionId,
        sourceAsset.path || sourceAsset.filename,
        sourceAsset.publicUrl || sourceAsset.url,
        input.userId,
        now,
      ],
    );

    const sessionRes = await this.db.query<EditSessionRow>(
      `update public.edit_sessions
         set original_version_id = $1, current_version_id = $1, updated_at = $2
       where id = $3
       returning *`,
      [versionId, now, sessionId],
    );

    return {
      session: mapEditSessionRow(sessionRes.rows[0]),
      version: mapAssetVersionRow(versionRes.rows[0]),
    };
  }

  async listEditSessions(userId: string, projectId?: string | null): Promise<EditSession[]> {
    const res = projectId
      ? await this.db.query<EditSessionRow>(
          'select * from public.edit_sessions where user_id = $1 and project_id = $2 order by updated_at desc',
          [userId, projectId],
        )
      : await this.db.query<EditSessionRow>(
          'select * from public.edit_sessions where user_id = $1 order by updated_at desc',
          [userId],
        );
    return res.rows.map(mapEditSessionRow);
  }

  async getEditSession(id: string, userId: string): Promise<EditSession | null> {
    const res = await this.db.query<EditSessionRow>(
      'select * from public.edit_sessions where id = $1 and user_id = $2 limit 1',
      [id, userId],
    );
    return res.rows[0] ? mapEditSessionRow(res.rows[0]) : null;
  }

  async updateEditSession(
    id: string,
    userId: string,
    input: Partial<Pick<EditSession, 'currentVersionId' | 'primaryVersionId' | 'finalVersionId' | 'status' | 'title'>>,
  ): Promise<EditSession | null> {
    const sets: string[] = ['updated_at = $3'];
    const params: unknown[] = [id, userId, new Date().toISOString()];
    const push = (column: string, value: unknown) => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (input.currentVersionId !== undefined) push('current_version_id', input.currentVersionId);
    if (input.primaryVersionId !== undefined) push('primary_version_id', input.primaryVersionId);
    if (input.finalVersionId !== undefined) push('final_version_id', input.finalVersionId);
    if (input.status !== undefined) push('status', input.status);
    if (input.title !== undefined) push('title', input.title);

    const res = await this.db.query<EditSessionRow>(
      `update public.edit_sessions set ${sets.join(', ')} where id = $1 and user_id = $2 returning *`,
      params,
    );
    return res.rows[0] ? mapEditSessionRow(res.rows[0]) : null;
  }

  async listAssetVersions(sessionId: string, userId: string): Promise<AssetVersion[]> {
    const session = await this.getEditSession(sessionId, userId);
    if (!session) return [];
    const res = await this.db.query<AssetVersionRow>(
      'select * from public.asset_versions where session_id = $1 order by version_number asc',
      [sessionId],
    );
    return res.rows.map(mapAssetVersionRow);
  }

  async getAssetVersion(id: string, sessionId: string, userId: string): Promise<AssetVersion | null> {
    const session = await this.getEditSession(sessionId, userId);
    if (!session) return null;
    const res = await this.db.query<AssetVersionRow>(
      'select * from public.asset_versions where id = $1 and session_id = $2 limit 1',
      [id, sessionId],
    );
    return res.rows[0] ? mapAssetVersionRow(res.rows[0]) : null;
  }

  async createAssetVersion(input: CreateAssetVersionInput): Promise<AssetVersion> {
    const res = await this.db.query<AssetVersionRow>(
      `insert into public.asset_versions (
         id, asset_id, session_id, parent_version_id, restored_from_version_id, version_number,
         display_name, note, storage_path, public_url, user_instruction, compiled_prompt,
         provider, model, generation_job_id, created_by, created_at, exported_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
       returning *`,
      [
        `asset_version_${randomUUID()}`,
        input.assetId,
        input.sessionId,
        input.parentVersionId,
        input.restoredFromVersionId || null,
        input.versionNumber,
        input.displayName || null,
        input.note || '',
        input.storagePath,
        input.publicUrl,
        input.userInstruction,
        input.compiledPrompt,
        input.provider,
        input.model,
        input.generationJobId,
        input.createdBy,
        new Date().toISOString(),
        input.exportedAt || null,
      ],
    );
    return mapAssetVersionRow(res.rows[0]);
  }

  async updateAssetVersion(
    id: string,
    sessionId: string,
    userId: string,
    input: Partial<Pick<AssetVersion, 'displayName' | 'note' | 'exportedAt'>>,
  ): Promise<AssetVersion | null> {
    const session = await this.getEditSession(sessionId, userId);
    if (!session) return null;
    const sets: string[] = [];
    const params: unknown[] = [id, sessionId];
    const push = (column: string, value: unknown) => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (input.displayName !== undefined) push('display_name', input.displayName);
    if (input.note !== undefined) push('note', input.note);
    if (input.exportedAt !== undefined) push('exported_at', input.exportedAt);
    if (sets.length === 0) return this.getAssetVersion(id, sessionId, userId);

    const res = await this.db.query<AssetVersionRow>(
      `update public.asset_versions set ${sets.join(', ')} where id = $1 and session_id = $2 returning *`,
      params,
    );
    return res.rows[0] ? mapAssetVersionRow(res.rows[0]) : null;
  }

  async createEditMessage(input: CreateEditMessageInput): Promise<EditMessage> {
    if (input.clientRequestId) {
      const existing = await this.getEditMessageByClientRequest(input.sessionId, input.clientRequestId);
      if (existing) return existing;
    }
    const res = await this.db.query<EditMessageRow>(
      `insert into public.edit_messages (
         id, session_id, role, content, base_version_id, output_version_id,
         generation_job_id, status, client_request_id, error_code, error_message, created_at
       ) values ($1, $2, $3, $4, $5, null, null, $6, $7, null, null, $8)
       returning *`,
      [
        `edit_message_${randomUUID()}`,
        input.sessionId,
        input.role,
        input.content,
        input.baseVersionId,
        input.status,
        input.clientRequestId,
        new Date().toISOString(),
      ],
    );
    return mapEditMessageRow(res.rows[0]);
  }

  async getEditMessage(id: string): Promise<EditMessage | null> {
    const res = await this.db.query<EditMessageRow>(
      'select * from public.edit_messages where id = $1 limit 1',
      [id],
    );
    return res.rows[0] ? mapEditMessageRow(res.rows[0]) : null;
  }

  async getEditMessageByClientRequest(sessionId: string, clientRequestId: string): Promise<EditMessage | null> {
    const res = await this.db.query<EditMessageRow>(
      'select * from public.edit_messages where session_id = $1 and client_request_id = $2 limit 1',
      [sessionId, clientRequestId],
    );
    return res.rows[0] ? mapEditMessageRow(res.rows[0]) : null;
  }

  async listEditMessages(sessionId: string, userId: string): Promise<EditMessage[]> {
    const session = await this.getEditSession(sessionId, userId);
    if (!session) return [];
    const res = await this.db.query<EditMessageRow>(
      'select * from public.edit_messages where session_id = $1 order by created_at asc',
      [sessionId],
    );
    return res.rows.map(mapEditMessageRow);
  }

  async updateEditMessage(
    id: string,
    input: Partial<Pick<EditMessage, 'outputVersionId' | 'generationJobId' | 'status' | 'errorCode' | 'errorMessage'>>,
  ): Promise<EditMessage | null> {
    const sets: string[] = [];
    const params: unknown[] = [id];
    const push = (column: string, value: unknown) => {
      params.push(value);
      sets.push(`${column} = $${params.length}`);
    };
    if (input.outputVersionId !== undefined) push('output_version_id', input.outputVersionId);
    if (input.generationJobId !== undefined) push('generation_job_id', input.generationJobId);
    if (input.status !== undefined) push('status', input.status);
    if (input.errorCode !== undefined) push('error_code', input.errorCode);
    if (input.errorMessage !== undefined) push('error_message', input.errorMessage);
    if (sets.length === 0) return this.getEditMessage(id);

    const res = await this.db.query<EditMessageRow>(
      `update public.edit_messages set ${sets.join(', ')} where id = $1 returning *`,
      params,
    );
    return res.rows[0] ? mapEditMessageRow(res.rows[0]) : null;
  }

  async listPromptTemplates(filters: PromptTemplateFilters = {}): Promise<PromptTemplateRecord[]> {
    const conditions = ['is_public = true'];
    const params: unknown[] = [];

    if (filters.generationStep) {
      params.push(filters.generationStep);
      conditions.push(`generation_step = $${params.length}`);
    }
    if (filters.tag) {
      params.push(filters.tag);
      conditions.push(`$${params.length} = any(tags)`);
    }
    if (filters.search) {
      params.push(`%${filters.search.trim()}%`);
      const p = `$${params.length}`;
      conditions.push(`(name ilike ${p} or description ilike ${p} or prompt ilike ${p} or coalesce(feature_name, '') ilike ${p})`);
    }

    const res = await this.db.query<PromptTemplateRow>(
      `select * from public.prompt_templates where ${conditions.join(' and ')} order by created_at desc`,
      params,
    );
    return res.rows.map(mapPromptTemplateRow);
  }

  async getPromptTemplate(id: string): Promise<PromptTemplateRecord | null> {
    const res = await this.db.query<PromptTemplateRow>(
      'select * from public.prompt_templates where id = $1 and is_public = true limit 1',
      [id],
    );
    return res.rows[0] ? mapPromptTemplateRow(res.rows[0]) : null;
  }

  async createPromptTemplate(input: CreatePromptTemplateInput): Promise<PromptTemplateRecord> {
    const now = new Date().toISOString();
    const coverAssetId = input.coverAssetId || input.outputAssetId || input.previewAssetId || null;
    const coverUrl = input.coverUrl || input.outputUrl || null;
    const res = await this.db.query<PromptTemplateRow>(
      `insert into public.prompt_templates (
         id, name, description, generation_step, feature_name, prompt, negative_prompt,
         config, input_asset_ids, reference_asset_ids, material_asset_ids,
         source_asset_id, placement_preview_asset_id, output_asset_id, output_url, preview_asset_id,
         tags, is_public, created_by, created_from_generation_record_id, created_from_job_id,
         input_previews, output_preview, parameter_summary, template_source,
         cover_asset_id, cover_url, created_at, updated_at
       ) values (
         $1, $2, $3, $4, $5, $6, $7,
         $8::jsonb, $9::jsonb, $10::jsonb, $11::jsonb,
         $12, $13, $14, $15, $16,
         $17::text[], $18, $19, $20, $21,
         $22::jsonb, $23::jsonb, $24::jsonb, $25,
         $26, $27, $28, $28
       )
       returning *`,
      [
        `tpl_${randomUUID()}`,
        input.name,
        input.description || '',
        input.generationStep,
        input.featureName,
        input.prompt,
        input.negativePrompt || null,
        JSON.stringify(input.config || {}),
        JSON.stringify(input.inputAssetIds || []),
        JSON.stringify(input.referenceAssetIds || []),
        JSON.stringify(input.materialAssetIds || []),
        input.sourceAssetId || null,
        input.placementPreviewAssetId || null,
        input.outputAssetId || null,
        input.outputUrl,
        input.previewAssetId || input.outputAssetId || null,
        input.tags || [],
        input.isPublic !== false,
        input.createdBy,
        input.createdFromGenerationRecordId || null,
        input.createdFromJobId || null,
        JSON.stringify(input.inputPreviews || []),
        JSON.stringify(input.outputPreview || {}),
        JSON.stringify(input.parameterSummary || {}),
        input.templateSource || 'generation_result',
        coverAssetId,
        coverUrl,
        now,
      ],
    );
    return mapPromptTemplateRow(res.rows[0]);
  }

  async deletePromptTemplate(id: string): Promise<PromptTemplateRecord | null> {
    const res = await this.db.query<PromptTemplateRow>(
      'delete from public.prompt_templates where id = $1 returning *',
      [id],
    );
    return res.rows[0] ? mapPromptTemplateRow(res.rows[0]) : null;
  }

  async listModelAssets(userId: string): Promise<ModelAsset[]> {
    const res = await this.db.query<ModelAssetRow>(
      'select * from public.model_assets where user_id = $1 and deleted_at is null order by created_at desc',
      [userId],
    );
    return res.rows.map(mapModelAssetRow);
  }

  async getModelAsset(id: string, userId?: string): Promise<ModelAsset | null> {
    const res = userId
      ? await this.db.query<ModelAssetRow>(
          'select * from public.model_assets where id = $1 and user_id = $2 and deleted_at is null limit 1',
          [id, userId],
        )
      : await this.db.query<ModelAssetRow>(
          'select * from public.model_assets where id = $1 and deleted_at is null limit 1',
          [id],
        );
    return res.rows[0] ? mapModelAssetRow(res.rows[0]) : null;
  }

  async createModelAsset(input: CreateModelAssetInput): Promise<ModelAsset> {
    const res = await this.db.query<ModelAssetRow>(
      `insert into public.model_assets (
         id, user_id, url, preview_url, optimized_url, thumbnail_url,
         filename, original_filename, file_type, mime_type, size, metadata, created_at, deleted_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, null)
       returning *`,
      [
        `model_${randomUUID()}`,
        input.userId,
        input.url,
        input.previewUrl ?? null,
        input.optimizedUrl ?? null,
        input.thumbnailUrl ?? null,
        input.filename,
        input.originalFilename,
        input.fileType,
        input.mimeType,
        input.size,
        JSON.stringify(input.metadata ?? {}),
        new Date().toISOString(),
      ],
    );
    return mapModelAssetRow(res.rows[0]);
  }

  async updateModelAsset(id: string, input: UpdateModelAssetInput): Promise<ModelAsset | null> {
    const sets: string[] = [];
    const params: unknown[] = [id];
    const push = (column: string, value: unknown, cast = '') => {
      params.push(value);
      sets.push(`${column} = $${params.length}${cast}`);
    };
    if (input.previewUrl !== undefined) push('preview_url', input.previewUrl);
    if (input.optimizedUrl !== undefined) push('optimized_url', input.optimizedUrl);
    if (input.thumbnailUrl !== undefined) push('thumbnail_url', input.thumbnailUrl);
    if (input.metadata !== undefined) push('metadata', JSON.stringify(input.metadata), '::jsonb');
    if (sets.length === 0) return this.getModelAsset(id);

    const res = await this.db.query<ModelAssetRow>(
      `update public.model_assets set ${sets.join(', ')} where id = $1 and deleted_at is null returning *`,
      params,
    );
    return res.rows[0] ? mapModelAssetRow(res.rows[0]) : null;
  }

  async deleteModelAsset(id: string, userId: string): Promise<ModelAsset | null> {
    const res = await this.db.query<ModelAssetRow>(
      `update public.model_assets set deleted_at = $3
       where id = $1 and user_id = $2 and deleted_at is null
       returning *`,
      [id, userId, new Date().toISOString()],
    );
    return res.rows[0] ? mapModelAssetRow(res.rows[0]) : null;
  }

  async createShareLink(input: CreateShareLinkInput): Promise<ShareLink | null> {
    const project = await this.getProject(input.projectId, input.userId);
    if (!project) return null;

    const res = await this.db.query<ShareLinkRow>(
      `insert into public.share_links (id, project_id, token, permission, expires_at, created_at, revoked_at)
       values ($1, $2, $3, 'view', $4, $5, null)
       returning *`,
      [
        `share_${randomUUID()}`,
        input.projectId,
        input.token,
        input.expiresAt,
        new Date().toISOString(),
      ],
    );
    return mapShareLinkRow(res.rows[0]);
  }

  async listProjectShareLinks(projectId: string, userId: string): Promise<ShareLink[]> {
    const project = await this.getProject(projectId, userId);
    if (!project) return [];
    const res = await this.db.query<ShareLinkRow>(
      'select * from public.share_links where project_id = $1 order by created_at desc',
      [projectId],
    );
    return res.rows.map(mapShareLinkRow);
  }

  async getShareLinkByToken(token: string): Promise<ShareLink | null> {
    const res = await this.db.query<ShareLinkRow>(
      'select * from public.share_links where token = $1 limit 1',
      [token],
    );
    return res.rows[0] ? mapShareLinkRow(res.rows[0]) : null;
  }

  async revokeShareLink(projectId: string, userId: string, shareLinkId: string): Promise<ShareLink | null> {
    const project = await this.getProject(projectId, userId);
    if (!project) return null;

    const res = await this.db.query<ShareLinkRow>(
      'update public.share_links set revoked_at = $3 where id = $1 and project_id = $2 returning *',
      [shareLinkId, projectId, new Date().toISOString()],
    );
    return res.rows[0] ? mapShareLinkRow(res.rows[0]) : null;
  }

  async listShareFeedback(projectId: string): Promise<ShareFeedback[]> {
    const res = await this.db.query<ShareFeedbackRow>(
      'select * from public.share_feedback where project_id = $1 order by created_at desc',
      [projectId],
    );
    return res.rows.map(mapShareFeedbackRow);
  }

  async createShareFeedback(input: CreateShareFeedbackInput): Promise<ShareFeedback> {
    const res = await this.db.query<ShareFeedbackRow>(
      `insert into public.share_feedback (
         id, project_id, share_link_id, generation_id, result_id, reviewer_name, decision, comment, created_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       returning *`,
      [
        `share_feedback_${randomUUID()}`,
        input.projectId,
        input.shareLinkId,
        input.generationId,
        input.resultId ?? null,
        input.reviewerName,
        input.decision,
        input.comment,
        new Date().toISOString(),
      ],
    );
    return mapShareFeedbackRow(res.rows[0]);
  }

  async getCreditBalance(userId: string): Promise<CreditBalance> {
    const existing = await this.db.query<CreditBalanceRow>(
      'select * from public.credit_balances where user_id = $1 limit 1',
      [userId],
    );
    if (existing.rows[0]) return mapCreditBalanceRow(existing.rows[0]);

    const now = new Date().toISOString();
    const res = await this.db.query<CreditBalanceRow>(
      `insert into public.credit_balances (user_id, balance, updated_at)
       values ($1, 0, $2)
       on conflict (user_id) do update set updated_at = public.credit_balances.updated_at
       returning *`,
      [userId, now],
    );
    return mapCreditBalanceRow(res.rows[0]);
  }

  async listCreditTransactions(userId: string): Promise<CreditTransaction[]> {
    const res = await this.db.query<CreditTransactionRow>(
      'select * from public.credit_transactions where user_id = $1 order by created_at desc',
      [userId],
    );
    return res.rows.map(mapCreditTransactionRow);
  }

  async adjustCredits(input: CreditTransactionInput): Promise<{ balance: CreditBalance; transaction: CreditTransaction } | null> {
    const res = await this.db.query<CreditAdjustmentRpcRow>(
      'select * from public.adjust_credits_atomic($1, $2, $3, $4, $5, $6)',
      [
        input.userId,
        input.type,
        input.amount,
        input.reason,
        input.referenceType ?? null,
        input.referenceId ?? null,
      ],
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      balance: {
        userId: row.balance_user_id,
        balance: Number(row.balance),
        updatedAt: toIsoString(row.balance_updated_at),
      },
      transaction: {
        id: row.transaction_id,
        userId: row.transaction_user_id,
        type: row.transaction_type,
        amount: Number(row.transaction_amount),
        balanceAfter: Number(row.transaction_balance_after),
        reason: row.transaction_reason,
        referenceType: row.transaction_reference_type,
        referenceId: row.transaction_reference_id,
        createdAt: toIsoString(row.transaction_created_at),
      },
    };
  }

  async getCreditTransactionByReference(
    userId: string,
    type: CreditTransaction['type'],
    referenceId: string,
  ): Promise<CreditTransaction | null> {
    const res = await this.db.query<CreditTransactionRow>(
      `select * from public.credit_transactions
       where user_id = $1 and type = $2 and reference_id = $3
       limit 1`,
      [userId, type, referenceId],
    );
    return res.rows[0] ? mapCreditTransactionRow(res.rows[0]) : null;
  }

  async refundGenerationJobOnce(jobId: string): Promise<boolean> {
    const res = await this.db.query<{ refunded: boolean }>(
      'select public.refund_generation_job_once($1) as refunded',
      [jobId],
    );
    return res.rows[0]?.refunded === true;
  }

  async getAdminDashboard(): Promise<AdminDashboard> {
    const [profiles, projects, jobs, balances, transactions] = await Promise.all([
      this.db.query<UserProfileRow>('select * from public.profiles'),
      this.db.query<ProjectRow>('select * from public.projects where deleted_at is null'),
      this.db.query<GenerationJobRow>('select * from public.generation_jobs'),
      this.db.query<CreditBalanceRow>('select * from public.credit_balances'),
      this.db.query<CreditTransactionRow>('select * from public.credit_transactions'),
    ]);

    const mappedJobs = jobs.rows.map(mapGenerationJobRow);
    const userIds = new Set<string>();
    for (const p of profiles.rows) userIds.add(p.id);
    for (const p of projects.rows) userIds.add(p.user_id);
    for (const j of jobs.rows) userIds.add(j.user_id);
    for (const b of balances.rows) userIds.add(b.user_id);
    for (const t of transactions.rows) userIds.add(t.user_id);

    const now = Date.now();
    const providerDurations = mappedJobs
      .map(job => job.providerDurationMs)
      .filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0);

    return {
      stats: {
        userCount: userIds.size,
        projectCount: projects.rows.length,
        generationJobCount: jobs.rows.length,
        succeededJobCount: jobs.rows.filter(job => job.status === 'succeeded').length,
        failedJobCount: jobs.rows.filter(job => job.status === 'failed' || job.status === 'timeout').length,
        totalCreditsConsumed: transactions.rows.reduce((total, tx) => {
          if (tx.type === 'generate_charge' || tx.type === 'debit') return total + Math.abs(Number(tx.amount));
          if (tx.type === 'generate_refund' || tx.type === 'refund') return total - Math.abs(Number(tx.amount));
          return total;
        }, 0),
        queuedJobCount: mappedJobs.filter(job => job.status === 'queued').length,
        runningJobCount: mappedJobs.filter(job => job.status === 'running').length,
        retryingJobCount: mappedJobs.filter(job => job.status === 'queued' && job.attemptCount > 0).length,
        expiredLeaseJobCount: mappedJobs.filter(job => (
          job.status === 'running' && (!job.leaseExpiresAt || new Date(job.leaseExpiresAt).getTime() <= now)
        )).length,
        leasedJobCount: mappedJobs.filter(job => job.status === 'running' && Boolean(job.leaseOwner)).length,
        averageProviderDurationMs: providerDurations.length > 0
          ? Math.round(providerDurations.reduce((sum, value) => sum + value, 0) / providerDurations.length)
          : 0,
      },
      recentJobs: [...mappedJobs].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 20),
      recentErrorJobs: mappedJobs
        .filter(job => job.status === 'failed' || job.status === 'timeout')
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, 20),
    };
  }
}

// ============================================================================
// Row Types & Mapping Helpers
// ============================================================================

type TimestampLike = string | Date;

type UserProfileRow = {
  id: string;
  email: string;
  name: string;
  avatar_url?: string | null;
  wechat_openid?: string | null;
  wechat_unionid?: string | null;
  password_hash?: string | null;
  role: UserProfile['role'];
  status: UserProfile['status'];
  created_at: TimestampLike;
  updated_at: TimestampLike;
};

type ProjectRow = {
  id: string;
  user_id: string;
  name: string;
  description: string;
  status: Project['status'];
  cover_image_url: string | null;
  created_at: TimestampLike;
  updated_at: TimestampLike;
  deleted_at: TimestampLike | null;
};

type GenerationRecordRow = {
  id: string;
  user_id: string;
  project_id: string;
  job_id: string | null;
  mode: GenerationRecord['mode'];
  step?: GenerationRecord['step'];
  prompt: string;
  input_image_url: string | null;
  input_image_data_preview: string | null;
  output_image_url: string | null;
  output_image_data_preview: string | null;
  provider: string;
  status: GenerationRecord['status'];
  created_at: TimestampLike;
  updated_at: TimestampLike;
};

type GenerationJobRow = {
  id: string;
  user_id: string;
  project_id: string;
  mode: GenerationJob['mode'];
  step?: GenerationJob['step'];
  prompt: string;
  config: Record<string, unknown>;
  input_asset_ids: string[];
  status: GenerationJob['status'];
  progress: number;
  provider: string;
  output_asset_id: string | null;
  output_asset_ids: string[];
  error_message: string | null;
  created_at: TimestampLike;
  updated_at: TimestampLike;
  started_at: TimestampLike | null;
  finished_at: TimestampLike | null;
  credit_cost?: number | null;
  credit_refunded?: boolean | null;
  failure_reason?: string | null;
  idempotency_key?: string | null;
  attempt_count?: number | null;
  max_attempts?: number | null;
  next_attempt_at?: TimestampLike | null;
  lease_owner?: string | null;
  lease_expires_at?: TimestampLike | null;
  heartbeat_at?: TimestampLike | null;
  execution_timeout_at?: TimestampLike | null;
  provider_started_at?: TimestampLike | null;
  provider_finished_at?: TimestampLike | null;
  provider_duration_ms?: number | null;
  last_error_code?: string | null;
  last_error_category?: GenerationJob['lastErrorCategory'];
  last_error_retryable?: boolean | null;
};

type GenerationResultRow = {
  id: string;
  user_id: string;
  project_id: string;
  job_id: string;
  asset_id: string;
  image_url: string;
  is_selected: boolean;
  is_favorite: boolean;
  result_key?: string | null;
  metadata?: Record<string, unknown> | null;
  created_at: TimestampLike;
  updated_at: TimestampLike;
};

type ImageAssetRow = {
  id: string;
  user_id: string;
  url: string;
  filename: string;
  mime_type: string;
  size: number;
  created_at: TimestampLike;
};

type FloorPlanRegionSetRow = {
  id: string;
  user_id: string;
  source_asset_id: string;
  width: number;
  height: number;
  regions: FloorPlanRegion[];
  auto_regions: FloorPlanRegion[];
  overlay_asset_id: string | null;
  status: FloorPlanRegionSet['status'];
  version_number: number;
  base_region_set_id: string | null;
  locked_at: TimestampLike | null;
  confirmed_at: TimestampLike | null;
  created_at: TimestampLike;
  updated_at: TimestampLike;
};

type FloorPlanRegionMaterialRow = {
  id: string;
  user_id: string;
  region_set_id: string;
  region_id: string;
  material_asset_id: string | null;
  material_name: string;
  scale: number | string;
  rotation: number | string;
  direction: FloorPlanRegionMaterial['direction'];
  joint_mode: FloorPlanRegionMaterial['jointMode'];
  fallback_mode: FloorPlanRegionMaterial['fallbackMode'];
  created_at: TimestampLike;
  updated_at: TimestampLike;
};

type EditSessionRow = {
  id: string;
  user_id: string;
  project_id: string | null;
  source_asset_id: string;
  original_version_id: string | null;
  current_version_id: string | null;
  primary_version_id?: string | null;
  final_version_id?: string | null;
  title: string;
  permanent_constraints: Record<string, unknown>;
  aspect_ratio: string | null;
  status: EditSession['status'];
  created_at: TimestampLike;
  updated_at: TimestampLike;
};

type EditMessageRow = {
  id: string;
  session_id: string;
  role: EditMessage['role'];
  content: string;
  base_version_id: string | null;
  output_version_id: string | null;
  generation_job_id: string | null;
  status: EditMessage['status'];
  client_request_id: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: TimestampLike;
};

type AssetVersionRow = {
  id: string;
  asset_id: string;
  session_id: string;
  parent_version_id: string | null;
  restored_from_version_id?: string | null;
  version_number: number;
  display_name?: string | null;
  note?: string | null;
  storage_path: string;
  public_url: string;
  user_instruction: string;
  compiled_prompt: string;
  provider: string | null;
  model: string | null;
  generation_job_id: string | null;
  created_by: string;
  created_at: TimestampLike;
  exported_at?: TimestampLike | null;
};

type PromptTemplateRow = {
  id: string;
  name: string;
  description: string | null;
  generation_step: PromptTemplateRecord['generationStep'];
  feature_name: string | null;
  prompt: string;
  negative_prompt: string | null;
  config: Record<string, unknown>;
  input_asset_ids: string[];
  reference_asset_ids: string[];
  material_asset_ids: string[];
  source_asset_id: string | null;
  placement_preview_asset_id: string | null;
  output_asset_id: string | null;
  output_url: string | null;
  preview_asset_id: string | null;
  tags: string[];
  is_public: boolean;
  created_by: string | null;
  created_from_generation_record_id: string | null;
  created_from_job_id: string | null;
  input_previews: PromptTemplateRecord['inputPreviews'] | null;
  output_preview: Record<string, unknown> | null;
  parameter_summary: Record<string, unknown> | null;
  template_source: string | null;
  cover_asset_id: string | null;
  cover_url: string | null;
  created_at: TimestampLike;
  updated_at: TimestampLike;
};

type ModelAssetRow = {
  id: string;
  user_id: string;
  url: string;
  preview_url?: string | null;
  optimized_url?: string | null;
  thumbnail_url?: string | null;
  filename: string;
  original_filename: string;
  file_type: ModelAsset['fileType'];
  mime_type: string;
  size: number | string;
  metadata?: ModelAsset['metadata'] | null;
  created_at: TimestampLike;
  deleted_at: TimestampLike | null;
};

type ShareLinkRow = {
  id: string;
  project_id: string;
  token: string;
  permission: ShareLink['permission'];
  expires_at: TimestampLike;
  created_at: TimestampLike;
  revoked_at: TimestampLike | null;
};

type ShareFeedbackRow = {
  id: string;
  project_id: string;
  share_link_id: string;
  generation_id: string;
  result_id: string | null;
  reviewer_name: string;
  decision: ShareFeedback['decision'];
  comment: string;
  created_at: TimestampLike;
};

type CreditBalanceRow = {
  user_id: string;
  balance: number | string;
  updated_at: TimestampLike;
};

type CreditTransactionRow = {
  id: string;
  user_id: string;
  type: CreditTransaction['type'];
  amount: number | string;
  balance_after: number | string;
  reason: string;
  reference_type: CreditTransaction['referenceType'];
  reference_id: string | null;
  created_at: TimestampLike;
};

type CreditAdjustmentRpcRow = {
  balance_user_id: string;
  balance: number | string;
  balance_updated_at: TimestampLike;
  transaction_id: string;
  transaction_user_id: string;
  transaction_type: CreditTransaction['type'];
  transaction_amount: number | string;
  transaction_balance_after: number | string;
  transaction_reason: string;
  transaction_reference_type: CreditTransaction['referenceType'];
  transaction_reference_id: string | null;
  transaction_created_at: TimestampLike;
};

function toIsoString(value: TimestampLike): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function toNullableIsoString(value: TimestampLike | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  return toIsoString(value);
}

function mapUserProfileRow(row: UserProfileRow): UserProfile {
  return {
    id: row.id,
    email: row.email || '',
    name: row.name || '',
    avatarUrl: row.avatar_url ?? null,
    wechatOpenId: row.wechat_openid ?? null,
    wechatUnionId: row.wechat_unionid ?? null,
    passwordHash: row.password_hash ?? null,
    role: row.role,
    status: row.status,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapProjectRow(row: ProjectRow): Project {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    description: row.description,
    status: row.status,
    coverImageUrl: row.cover_image_url,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
    deletedAt: toNullableIsoString(row.deleted_at),
  };
}

function mapGenerationRecordRow(row: GenerationRecordRow): GenerationRecord {
  return {
    id: row.id,
    userId: row.user_id,
    projectId: row.project_id,
    jobId: row.job_id,
    mode: row.mode,
    step: row.step ?? null,
    prompt: row.prompt,
    inputImageUrl: row.input_image_url,
    inputImageDataPreview: row.input_image_data_preview,
    outputImageUrl: row.output_image_url,
    outputImageDataPreview: row.output_image_data_preview,
    provider: row.provider,
    status: row.status,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapGenerationJobRow(row: GenerationJobRow): GenerationJob {
  const config = isRecord(row.config) ? row.config : {};
  const diagnostics = isRecord(config.__diagnostics) ? (config.__diagnostics as GenerationJob['diagnostics']) : undefined;
  return {
    id: row.id,
    userId: row.user_id,
    projectId: row.project_id,
    mode: row.mode,
    step: row.step ?? readGenerationJobStep(config) ?? null,
    prompt: row.prompt,
    config,
    inputAssetIds: Array.isArray(row.input_asset_ids) ? row.input_asset_ids : [],
    status: row.status,
    progress: Number(row.progress ?? 0),
    provider: row.provider,
    outputAssetId: row.output_asset_id,
    outputAssetIds: Array.isArray(row.output_asset_ids) ? row.output_asset_ids : [],
    errorMessage: row.error_message,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
    startedAt: toNullableIsoString(row.started_at),
    finishedAt: toNullableIsoString(row.finished_at),
    diagnostics,
    creditCost: Number(row.credit_cost ?? 0),
    creditRefunded: Boolean(row.credit_refunded),
    failureReason: row.failure_reason ?? null,
    idempotencyKey: row.idempotency_key ?? null,
    attemptCount: Number(row.attempt_count ?? 0),
    maxAttempts: Number(row.max_attempts ?? readPositiveInteger(process.env.GENERATION_JOB_MAX_ATTEMPTS, 3)),
    nextAttemptAt: toNullableIsoString(row.next_attempt_at),
    leaseOwner: row.lease_owner ?? null,
    leaseExpiresAt: toNullableIsoString(row.lease_expires_at),
    heartbeatAt: toNullableIsoString(row.heartbeat_at),
    executionTimeoutAt: toNullableIsoString(row.execution_timeout_at),
    providerStartedAt: toNullableIsoString(row.provider_started_at),
    providerFinishedAt: toNullableIsoString(row.provider_finished_at),
    providerDurationMs: row.provider_duration_ms ?? diagnostics?.timing?.providerDurationMs ?? null,
    lastErrorCode: row.last_error_code ?? null,
    lastErrorCategory: row.last_error_category ?? null,
    lastErrorRetryable: row.last_error_retryable ?? null,
  };
}

function mapGenerationResultRow(row: GenerationResultRow): GenerationResult {
  return {
    id: row.id,
    userId: row.user_id,
    projectId: row.project_id,
    jobId: row.job_id,
    assetId: row.asset_id,
    imageUrl: row.image_url,
    isSelected: Boolean(row.is_selected),
    isFavorite: Boolean(row.is_favorite),
    resultKey: row.result_key ?? null,
    metadata: row.metadata ?? undefined,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapImageAssetRow(row: ImageAssetRow): ImageAsset {
  const storageProvider = /^https?:\/\//iu.test(row.url)
    ? (process.env.FILE_STORAGE === 'supabase' ? 'supabase' : 's3')
    : 'local';
  return {
    id: row.id,
    userId: row.user_id,
    url: row.url,
    publicUrl: row.url,
    thumbnailUrl: row.url,
    path: row.filename,
    storageProvider,
    filename: row.filename,
    mimeType: row.mime_type,
    size: Number(row.size),
    createdAt: toIsoString(row.created_at),
  };
}

function mapFloorPlanRegionSetRow(row: FloorPlanRegionSetRow, overlayUrl: string | null): FloorPlanRegionSet {
  return {
    id: row.id,
    userId: row.user_id,
    sourceAssetId: row.source_asset_id,
    width: Number(row.width),
    height: Number(row.height),
    regions: Array.isArray(row.regions) ? row.regions : [],
    autoRegions: Array.isArray(row.auto_regions) ? row.auto_regions : Array.isArray(row.regions) ? row.regions : [],
    overlayAssetId: row.overlay_asset_id,
    overlayUrl,
    status: row.status,
    versionNumber: Number(row.version_number ?? 1),
    baseRegionSetId: row.base_region_set_id,
    lockedAt: toNullableIsoString(row.locked_at),
    confirmedAt: toNullableIsoString(row.confirmed_at),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapFloorPlanRegionMaterialRow(row: FloorPlanRegionMaterialRow, materialUrl: string | null): FloorPlanRegionMaterial {
  return {
    id: row.id,
    userId: row.user_id,
    regionSetId: row.region_set_id,
    regionId: row.region_id,
    materialAssetId: row.material_asset_id,
    materialUrl,
    materialName: row.material_name,
    scale: Number(row.scale),
    rotation: Number(row.rotation),
    direction: row.direction,
    jointMode: row.joint_mode,
    fallbackMode: row.fallback_mode,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapEditSessionRow(row: EditSessionRow): EditSession {
  return {
    id: row.id,
    userId: row.user_id,
    projectId: row.project_id,
    sourceAssetId: row.source_asset_id,
    originalVersionId: row.original_version_id || '',
    currentVersionId: row.current_version_id || '',
    primaryVersionId: row.primary_version_id || null,
    finalVersionId: row.final_version_id || null,
    title: row.title,
    permanentConstraints: row.permanent_constraints || {},
    aspectRatio: row.aspect_ratio,
    status: row.status,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapEditMessageRow(row: EditMessageRow): EditMessage {
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role,
    content: row.content,
    baseVersionId: row.base_version_id,
    outputVersionId: row.output_version_id,
    generationJobId: row.generation_job_id,
    status: row.status,
    clientRequestId: row.client_request_id,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    createdAt: toIsoString(row.created_at),
  };
}

function mapAssetVersionRow(row: AssetVersionRow): AssetVersion {
  return {
    id: row.id,
    assetId: row.asset_id,
    sessionId: row.session_id,
    parentVersionId: row.parent_version_id,
    restoredFromVersionId: row.restored_from_version_id || null,
    versionNumber: Number(row.version_number),
    displayName: row.display_name || null,
    note: row.note || '',
    storagePath: row.storage_path,
    publicUrl: row.public_url,
    userInstruction: row.user_instruction,
    compiledPrompt: row.compiled_prompt,
    provider: row.provider,
    model: row.model,
    generationJobId: row.generation_job_id,
    createdBy: row.created_by,
    createdAt: toIsoString(row.created_at),
    exportedAt: toNullableIsoString(row.exported_at),
  };
}

function mapPromptTemplateRow(row: PromptTemplateRow): PromptTemplateRecord {
  return {
    id: row.id,
    name: row.name,
    description: row.description || '',
    generationStep: row.generation_step,
    feature: inferPromptTemplateFeature(row.generation_step),
    featureName: row.feature_name || row.generation_step,
    prompt: row.prompt,
    negativePrompt: row.negative_prompt || undefined,
    config: row.config || {},
    inputAssetIds: Array.isArray(row.input_asset_ids) ? row.input_asset_ids : [],
    referenceAssetIds: Array.isArray(row.reference_asset_ids) ? row.reference_asset_ids : [],
    materialAssetIds: Array.isArray(row.material_asset_ids) ? row.material_asset_ids : [],
    sourceAssetId: row.source_asset_id,
    placementPreviewAssetId: row.placement_preview_asset_id,
    outputAssetId: row.output_asset_id,
    outputUrl: row.output_url || '',
    previewAssetId: row.preview_asset_id,
    tags: Array.isArray(row.tags) ? row.tags : [],
    isPublic: Boolean(row.is_public),
    createdBy: row.created_by || '',
    createdFromGenerationRecordId: row.created_from_generation_record_id,
    createdFromJobId: row.created_from_job_id,
    inputPreviews: Array.isArray(row.input_previews) ? row.input_previews : [],
    outputPreview: isRecord(row.output_preview) ? row.output_preview : {},
    parameterSummary: isRecord(row.parameter_summary) ? row.parameter_summary : {},
    templateSource: row.template_source || 'generation_result',
    coverAssetId: row.cover_asset_id,
    coverUrl: row.cover_url,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapModelAssetRow(row: ModelAssetRow): ModelAsset {
  const metadata = row.metadata && Object.keys(row.metadata).length > 0 ? row.metadata : undefined;
  return {
    id: row.id,
    userId: row.user_id,
    url: row.url,
    originalUrl: metadata?.originalUrl || row.url,
    convertedUrl: metadata?.convertedUrl,
    convertedFormat: metadata?.convertedFormat,
    conversionStatus: metadata?.conversionStatus,
    conversionError: metadata?.conversionError ?? null,
    convertedAt: metadata?.convertedAt,
    conversionStartedAt: metadata?.conversionStartedAt,
    previewUrl: row.preview_url || metadata?.previewUrl || undefined,
    optimizedUrl: row.optimized_url || metadata?.optimizedUrl || undefined,
    thumbnailUrl: row.thumbnail_url || metadata?.thumbnailUrl || undefined,
    filename: row.filename,
    originalFilename: row.original_filename,
    fileType: row.file_type,
    format: metadata?.format || row.file_type,
    mimeType: row.mime_type,
    size: Number(row.size),
    metadata,
    createdAt: toIsoString(row.created_at),
    deletedAt: toNullableIsoString(row.deleted_at),
  };
}

function mapShareLinkRow(row: ShareLinkRow): ShareLink {
  return {
    id: row.id,
    projectId: row.project_id,
    token: row.token,
    permission: row.permission,
    expiresAt: toIsoString(row.expires_at),
    createdAt: toIsoString(row.created_at),
    revokedAt: toNullableIsoString(row.revoked_at),
  };
}

function mapShareFeedbackRow(row: ShareFeedbackRow): ShareFeedback {
  return {
    id: row.id,
    projectId: row.project_id,
    shareLinkId: row.share_link_id,
    generationId: row.generation_id,
    resultId: row.result_id,
    reviewerName: row.reviewer_name,
    decision: row.decision,
    comment: row.comment || '',
    createdAt: toIsoString(row.created_at),
  };
}

function mapCreditBalanceRow(row: CreditBalanceRow): CreditBalance {
  return {
    userId: row.user_id,
    balance: Number(row.balance),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapCreditTransactionRow(row: CreditTransactionRow): CreditTransaction {
  return {
    id: row.id,
    userId: row.user_id,
    type: row.type,
    amount: Number(row.amount),
    balanceAfter: Number(row.balance_after),
    reason: row.reason,
    referenceType: row.reference_type,
    referenceId: row.reference_id,
    createdAt: toIsoString(row.created_at),
  };
}

function inferPromptTemplateFeature(step: PromptTemplateRecord['generationStep']): PromptTemplateRecord['feature'] {
  switch (step) {
    case 'floorplan_to_3d': return 'floorplan';
    case 'style_render': return 'style-render';
    case 'design_variants': return 'design-variants';
    case 'material_replace': return 'material-replace';
    case 'object_insert': return 'object-insert';
    case 'free_reference_image': return 'free-reference-image';
    case 'image_polish': return 'image-polish';
    default: return 'floorplan';
  }
}

function readGenerationJobStep(config: Record<string, unknown> | undefined): GenerationJob['step'] {
  const value = config?.step;
  if (
    value === 'floorplan_to_3d'
    || value === 'style_render'
    || value === 'local_inpainting'
    || value === 'model_snapshot_render'
    || value === 'design_variants'
    || value === 'material_replace'
    || value === 'plan_colorize'
    || value === 'panorama_quick_render'
    || value === 'object_insert'
    || value === 'free_reference_image'
    || value === 'image_polish'
  ) {
    return value;
  }
  return isRecord(config?.objectInsert) ? 'object_insert' : null;
}

function readPositiveInteger(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : fallback;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPgUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505';
}
