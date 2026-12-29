import { getBlenderDiagnostics } from './blenderCli';
import { getModelOptimizationQueueStatus } from './modelOptimizationService';
import { getPostgresPool } from './storage/postgresStorage';
import { getSupabaseAdminClient } from './supabaseAdmin';

export interface SchemaHealthIssue {
  area: string;
  severity: 'error' | 'warning';
  code?: string;
  message: string;
  migration: string;
}

export interface RuntimeSchemaHealthReport {
  ok: boolean;
  backend: 'json' | 'supabase' | 'postgres';
  checkedAt: string;
  issues: SchemaHealthIssue[];
}

export interface SystemHealthReport {
  ok: boolean;
  status: 'healthy' | 'degraded';
  version: string;
  provider: string;
  authMode: string;
  dataBackend: string;
  fileStorage: string;
  apiyiConfigured: boolean;
  blender: {
    configured: boolean;
    exists: boolean | null;
    accessible: boolean | null;
  };
  modelOptimization: {
    enabled: boolean;
    concurrency: number;
    activeCount: number;
    queuedCount: number;
  };
  schema?: RuntimeSchemaHealthReport;
}

interface SchemaProbe {
  area: string;
  table: string;
  columns: string;
  severity: 'error' | 'warning';
  migration: string;
}

const SUPABASE_SCHEMA_PROBES: readonly SchemaProbe[] = [
  {
    area: 'generation_jobs.billing_and_worker',
    table: 'generation_jobs',
    columns: 'id,credit_cost,credit_refunded,idempotency_key,lease_owner',
    severity: 'error',
    migration: 'supabase/migrations/20260725000000_align_credits_and_share_feedback.sql',
  },
  {
    area: 'credits.tables',
    table: 'credit_transactions',
    columns: 'id,user_id,type,amount,balance_after',
    severity: 'error',
    migration: 'supabase/migrations/20260725000000_align_credits_and_share_feedback.sql',
  },
  {
    area: 'model_assets.optimization',
    table: 'model_assets',
    columns: 'id,preview_url,optimized_url,metadata',
    severity: 'warning',
    migration: 'supabase/migrations/20260725000000_align_credits_and_share_feedback.sql',
  },
  {
    area: 'share_feedback.table',
    table: 'share_feedback',
    columns: 'id,project_id,generation_id,decision,comment',
    severity: 'warning',
    migration: 'supabase/migrations/20260725000000_align_credits_and_share_feedback.sql',
  },
];

const POSTGRES_SCHEMA_PROBES: readonly SchemaProbe[] = [
  {
    area: 'profiles.wechat_and_password',
    table: 'profiles',
    columns: 'id,email,name,wechat_openid,wechat_unionid,password_hash,role,status',
    severity: 'error',
    migration: 'db/postgres/001_standalone_schema.sql',
  },
  {
    area: 'generation_jobs.billing_and_worker',
    table: 'generation_jobs',
    columns: 'id,credit_cost,credit_refunded,idempotency_key,lease_owner',
    severity: 'error',
    migration: 'db/postgres/001_standalone_schema.sql',
  },
  {
    area: 'credits.tables',
    table: 'credit_transactions',
    columns: 'id,user_id,type,amount,balance_after',
    severity: 'error',
    migration: 'db/postgres/001_standalone_schema.sql',
  },
  {
    area: 'model_assets.optimization',
    table: 'model_assets',
    columns: 'id,preview_url,optimized_url,metadata',
    severity: 'warning',
    migration: 'db/postgres/001_standalone_schema.sql',
  },
  {
    area: 'share_feedback.table',
    table: 'share_feedback',
    columns: 'id,project_id,generation_id,decision,comment',
    severity: 'warning',
    migration: 'db/postgres/001_standalone_schema.sql',
  },
];

const POSTGRES_REQUIRED_FUNCTIONS = [
  'adjust_credits_atomic',
  'claim_generation_job',
  'renew_generation_job_lease',
  'refund_generation_job_once',
] as const;

export async function checkRuntimeSchemaHealth(): Promise<RuntimeSchemaHealthReport> {
  const rawBackend = process.env.DATA_BACKEND || 'json';
  const backend: RuntimeSchemaHealthReport['backend'] = rawBackend === 'supabase'
    ? 'supabase'
    : rawBackend === 'postgres'
      ? 'postgres'
      : 'json';
  const checkedAt = new Date().toISOString();

  if (backend === 'json') {
    return { ok: true, backend: 'json', checkedAt, issues: [] };
  }

  if (backend === 'postgres') {
    return checkPostgresSchemaHealth(checkedAt);
  }

  const issues: SchemaHealthIssue[] = [];
  let client;
  try {
    client = getSupabaseAdminClient();
  } catch (error) {
    issues.push({
      area: 'supabase.client',
      severity: 'error',
      message: error instanceof Error ? error.message : 'Supabase admin client initialization failed.',
      migration: 'docs/SUPABASE_SETUP.md',
    });
    return { ok: false, backend: 'supabase', checkedAt, issues };
  }

  for (const probe of SUPABASE_SCHEMA_PROBES) {
    try {
      const { error } = await client
        .from(probe.table)
        .select(probe.columns, { head: true })
        .limit(1);
      if (error) {
        issues.push({
          area: probe.area,
          severity: probe.severity,
          code: error.code,
          message: error.message,
          migration: probe.migration,
        });
      }
    } catch (error) {
      issues.push({
        area: probe.area,
        severity: probe.severity,
        message: error instanceof Error ? error.message : String(error),
        migration: probe.migration,
      });
    }
  }

  const hasBlockingError = issues.some(issue => issue.severity === 'error');
  return {
    ok: !hasBlockingError,
    backend: 'supabase',
    checkedAt,
    issues,
  };
}

async function checkPostgresSchemaHealth(checkedAt: string): Promise<RuntimeSchemaHealthReport> {
  const issues: SchemaHealthIssue[] = [];
  let pool: ReturnType<typeof getPostgresPool>;
  try {
    pool = getPostgresPool();
  } catch (error) {
    issues.push({
      area: 'postgres.connection',
      severity: 'error',
      message: error instanceof Error ? error.message : 'PostgreSQL connection pool initialization failed.',
      migration: 'db/postgres/001_standalone_schema.sql',
    });
    return { ok: false, backend: 'postgres', checkedAt, issues };
  }

  for (const probe of POSTGRES_SCHEMA_PROBES) {
    try {
      await pool.query(`select ${probe.columns} from public.${probe.table} limit 1`);
    } catch (error) {
      const pgError = error as { code?: string; message?: string };
      issues.push({
        area: probe.area,
        severity: probe.severity,
        code: pgError.code,
        message: pgError.message || String(error),
        migration: probe.migration,
      });
    }
  }

  try {
    const res = await pool.query<{ proname: string }>(
      `select proname from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
       where n.nspname = 'public' and proname = any($1::text[])`,
      [Array.from(POSTGRES_REQUIRED_FUNCTIONS)],
    );
    const present = new Set(res.rows.map(row => row.proname));
    for (const fnName of POSTGRES_REQUIRED_FUNCTIONS) {
      if (!present.has(fnName)) {
        issues.push({
          area: `postgres.function.${fnName}`,
          severity: 'error',
          message: `缺少必需的 PostgreSQL 原子函数 public.${fnName}。`,
          migration: 'db/postgres/001_standalone_schema.sql',
        });
      }
    }
  } catch (error) {
    issues.push({
      area: 'postgres.functions',
      severity: 'error',
      message: error instanceof Error ? error.message : String(error),
      migration: 'db/postgres/001_standalone_schema.sql',
    });
  }

  const hasBlockingError = issues.some(issue => issue.severity === 'error');
  return {
    ok: !hasBlockingError,
    backend: 'postgres',
    checkedAt,
    issues,
  };
}

export async function buildSystemHealthReport(input: {
  version: string;
  provider: string;
  deep?: boolean;
}): Promise<SystemHealthReport> {
  const blenderDiagnostics = getBlenderDiagnostics(process.env.BLENDER_BIN);
  const schema = input.deep ? await checkRuntimeSchemaHealth() : undefined;
  const ok = schema ? schema.ok : true;

  return {
    ok,
    status: ok ? 'healthy' : 'degraded',
    version: input.version,
    provider: input.provider,
    authMode: process.env.AUTH_MODE || 'dev',
    dataBackend: process.env.DATA_BACKEND || 'json',
    fileStorage: process.env.FILE_STORAGE || 'local',
    apiyiConfigured: Boolean(process.env.APIYI_API_KEY?.trim()),
    blender: {
      configured: Boolean(blenderDiagnostics.normalizedBlenderBin),
      exists: blenderDiagnostics.exists,
      accessible: blenderDiagnostics.accessible,
    },
    modelOptimization: getModelOptimizationQueueStatus(),
    ...(schema ? { schema } : {}),
  };
}
