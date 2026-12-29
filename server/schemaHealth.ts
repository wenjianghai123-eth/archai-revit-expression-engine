import { getBlenderDiagnostics } from './blenderCli';
import { getModelOptimizationQueueStatus } from './modelOptimizationService';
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
  backend: 'json' | 'supabase';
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

export async function checkRuntimeSchemaHealth(): Promise<RuntimeSchemaHealthReport> {
  const backend = (process.env.DATA_BACKEND || 'json') === 'supabase' ? 'supabase' : 'json';
  const checkedAt = new Date().toISOString();

  if (backend !== 'supabase') {
    return { ok: true, backend: 'json', checkedAt, issues: [] };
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
