-- ============================================================================
-- ArchAI Expression Engine / 烛照AI — 国内独立云 PostgreSQL 完整建表脚本
-- 兼容任意标准 PostgreSQL 14 / 15 / 16（阿里云 RDS PG、腾讯云 PG、华为云 RDS PG、
-- 火山引擎 PG 或自建 Docker PostgreSQL），无任何 Supabase / 海外依赖。
-- 全部语句幂等，可重复执行。
-- ============================================================================

create extension if not exists pgcrypto;

-- 1. 用户档案（支持微信开放平台网站应用扫码登录 + 管理员本地密码登录）
create table if not exists public.profiles (
  id text primary key,
  email text not null default '',
  name text not null default '',
  avatar_url text,
  wechat_openid text,
  wechat_unionid text,
  password_hash text,
  role text not null default 'member' check (role in ('admin', 'member')),
  status text not null default 'active' check (status in ('active', 'disabled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists idx_profiles_email_unique
  on public.profiles (lower(email))
  where email <> '';

create unique index if not exists idx_profiles_wechat_openid_unique
  on public.profiles (wechat_openid)
  where wechat_openid is not null and wechat_openid <> '';

create index if not exists idx_profiles_wechat_unionid
  on public.profiles (wechat_unionid)
  where wechat_unionid is not null and wechat_unionid <> '';

-- 2. 项目表
create table if not exists public.projects (
  id text primary key,
  user_id text not null references public.profiles(id) on delete cascade,
  name text not null,
  description text not null default '',
  status text not null default 'active' check (status in ('active', 'archived')),
  cover_image_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create index if not exists idx_projects_user_created
  on public.projects (user_id, created_at desc)
  where deleted_at is null;

-- 3. 图片资产
create table if not exists public.image_assets (
  id text primary key,
  user_id text not null references public.profiles(id) on delete cascade,
  url text not null,
  filename text not null,
  mime_type text not null,
  size integer not null default 0,
  created_at timestamptz not null default now()
);

create index if not exists idx_image_assets_user_created
  on public.image_assets (user_id, created_at desc);

-- 4. 3D 模型资产（含轻量化与格式转换元数据）
create table if not exists public.model_assets (
  id text primary key,
  user_id text not null references public.profiles(id) on delete cascade,
  url text not null,
  preview_url text,
  optimized_url text,
  thumbnail_url text,
  filename text not null,
  original_filename text not null,
  file_type text not null,
  mime_type text not null,
  size bigint not null default 0,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create index if not exists idx_model_assets_user_created
  on public.model_assets (user_id, created_at desc)
  where deleted_at is null;

-- 5. 生成任务队列（含分布式 Worker 租约、幂等键、计费与错误分类）
create table if not exists public.generation_jobs (
  id text primary key,
  user_id text not null references public.profiles(id) on delete cascade,
  project_id text not null references public.projects(id) on delete cascade,
  mode text not null,
  step text,
  prompt text not null default '',
  config jsonb not null default '{}'::jsonb,
  input_asset_ids jsonb not null default '[]'::jsonb,
  status text not null default 'queued' check (status in ('queued', 'running', 'succeeded', 'failed', 'cancelled', 'timeout')),
  progress integer not null default 0,
  provider text not null default 'apiyi',
  output_asset_id text,
  output_asset_ids jsonb not null default '[]'::jsonb,
  error_message text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  credit_cost integer not null default 0,
  credit_refunded boolean not null default false,
  failure_reason text,
  idempotency_key text,
  attempt_count integer not null default 0 check (attempt_count >= 0),
  max_attempts integer not null default 3 check (max_attempts > 0),
  next_attempt_at timestamptz,
  lease_owner text,
  lease_expires_at timestamptz,
  heartbeat_at timestamptz,
  execution_timeout_at timestamptz,
  provider_started_at timestamptz,
  provider_finished_at timestamptz,
  provider_duration_ms integer check (provider_duration_ms is null or provider_duration_ms >= 0),
  last_error_code text,
  last_error_category text,
  last_error_retryable boolean
);

create unique index if not exists generation_jobs_user_idempotency_unique_idx
  on public.generation_jobs (user_id, idempotency_key)
  where idempotency_key is not null;

create index if not exists generation_jobs_worker_claim_idx
  on public.generation_jobs (status, next_attempt_at, lease_expires_at, created_at);

create index if not exists generation_jobs_lease_owner_idx
  on public.generation_jobs (lease_owner, lease_expires_at)
  where lease_owner is not null;

-- 6. 生成历史记录
create table if not exists public.generation_records (
  id text primary key,
  user_id text not null references public.profiles(id) on delete cascade,
  project_id text not null references public.projects(id) on delete cascade,
  job_id text references public.generation_jobs(id) on delete set null,
  mode text not null,
  step text,
  prompt text not null default '',
  input_image_url text,
  input_image_data_preview text,
  output_image_url text,
  output_image_data_preview text,
  provider text not null default 'apiyi',
  status text not null default 'succeeded' check (status in ('succeeded', 'failed')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_generation_records_project_created
  on public.generation_records (project_id, user_id, created_at desc);

-- 7. 多方案生成结果明细
create table if not exists public.generation_results (
  id text primary key,
  user_id text not null references public.profiles(id) on delete cascade,
  project_id text not null references public.projects(id) on delete cascade,
  job_id text not null references public.generation_jobs(id) on delete cascade,
  asset_id text not null,
  image_url text not null,
  is_selected boolean not null default false,
  is_favorite boolean not null default false,
  result_key text,
  metadata jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists generation_results_job_result_key_unique_idx
  on public.generation_results (job_id, result_key)
  where result_key is not null;

create index if not exists idx_generation_results_job_created
  on public.generation_results (job_id, created_at asc);

-- 8. 提示词模板库
create table if not exists public.prompt_templates (
  id text primary key default ('tpl_' || gen_random_uuid()::text),
  name text not null,
  description text not null default '',
  generation_step text not null,
  feature_name text,
  prompt text not null default '',
  negative_prompt text,
  config jsonb not null default '{}'::jsonb,
  input_asset_ids jsonb not null default '[]'::jsonb,
  reference_asset_ids jsonb not null default '[]'::jsonb,
  material_asset_ids jsonb not null default '[]'::jsonb,
  source_asset_id text,
  placement_preview_asset_id text,
  output_asset_id text,
  output_url text,
  preview_asset_id text,
  tags text[] not null default '{}',
  is_public boolean not null default true,
  created_by text,
  created_from_generation_record_id text,
  created_from_job_id text,
  input_previews jsonb not null default '[]'::jsonb,
  output_preview jsonb not null default '{}'::jsonb,
  parameter_summary jsonb not null default '{}'::jsonb,
  template_source text not null default 'generation_result',
  cover_asset_id text,
  cover_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_prompt_templates_public_step
  on public.prompt_templates (is_public, generation_step, created_at desc);

-- 9. 分享链接与客户评审反馈
create table if not exists public.share_links (
  id text primary key,
  project_id text not null references public.projects(id) on delete cascade,
  token text not null unique,
  permission text not null default 'view' check (permission in ('view')),
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  revoked_at timestamptz
);

create index if not exists idx_share_links_project_created
  on public.share_links (project_id, created_at desc);

create table if not exists public.share_feedback (
  id text primary key,
  project_id text not null references public.projects(id) on delete cascade,
  share_link_id text not null references public.share_links(id) on delete cascade,
  generation_id text not null,
  result_id text,
  reviewer_name text not null,
  decision text not null check (decision in ('approved', 'needs_revision', 'favorite')),
  comment text not null default '',
  created_at timestamptz not null default now()
);

create index if not exists idx_share_feedback_project_created
  on public.share_feedback (project_id, created_at desc);

create index if not exists idx_share_feedback_generation
  on public.share_feedback (generation_id, created_at desc);

-- 10. 算力积分余额与流水
create table if not exists public.credit_balances (
  user_id text primary key references public.profiles(id) on delete cascade,
  balance integer not null default 0 check (balance >= 0),
  updated_at timestamptz not null default now()
);

create table if not exists public.credit_transactions (
  id text primary key,
  user_id text not null references public.profiles(id) on delete cascade,
  type text not null check (type in ('grant', 'debit', 'refund', 'generate_charge', 'generate_refund', 'admin_grant')),
  amount integer not null,
  balance_after integer not null,
  reason text not null default '',
  reference_type text check (reference_type is null or reference_type in ('generation_job', 'video_job', 'system')),
  reference_id text,
  created_at timestamptz not null default now()
);

create index if not exists idx_credit_transactions_user_created
  on public.credit_transactions (user_id, created_at desc);

create index if not exists idx_credit_transactions_ref
  on public.credit_transactions (user_id, type, reference_id)
  where reference_id is not null;

-- 11. 连续改稿会话、版本与消息
create table if not exists public.edit_sessions (
  id text primary key,
  user_id text not null references public.profiles(id) on delete cascade,
  project_id text references public.projects(id) on delete set null,
  source_asset_id text not null,
  original_version_id text,
  current_version_id text,
  primary_version_id text,
  final_version_id text,
  title text not null default '',
  permanent_constraints jsonb not null default '{}'::jsonb,
  aspect_ratio text,
  status text not null default 'active' check (status in ('active', 'finalized', 'archived')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_edit_sessions_user_updated
  on public.edit_sessions (user_id, updated_at desc);

create table if not exists public.asset_versions (
  id text primary key,
  asset_id text not null,
  session_id text not null references public.edit_sessions(id) on delete cascade,
  parent_version_id text,
  restored_from_version_id text,
  version_number integer not null default 0,
  display_name text,
  note text not null default '',
  storage_path text not null default '',
  public_url text not null,
  user_instruction text not null default '',
  compiled_prompt text not null default '',
  provider text,
  model text,
  generation_job_id text,
  created_by text not null,
  created_at timestamptz not null default now(),
  exported_at timestamptz
);

create index if not exists idx_asset_versions_session_version
  on public.asset_versions (session_id, version_number asc);

create table if not exists public.edit_messages (
  id text primary key,
  session_id text not null references public.edit_sessions(id) on delete cascade,
  role text not null check (role in ('user', 'assistant', 'system')),
  content text not null default '',
  base_version_id text,
  output_version_id text,
  generation_job_id text,
  status text not null default 'queued',
  client_request_id text,
  error_code text,
  error_message text,
  created_at timestamptz not null default now()
);

create unique index if not exists idx_edit_messages_client_request
  on public.edit_messages (session_id, client_request_id)
  where client_request_id is not null;

create index if not exists idx_edit_messages_session_created
  on public.edit_messages (session_id, created_at asc);

-- 12. 平面彩平区域分割与材质映射
create table if not exists public.floor_plan_region_sets (
  id text primary key,
  user_id text not null references public.profiles(id) on delete cascade,
  source_asset_id text not null,
  width integer not null,
  height integer not null,
  regions jsonb not null default '[]'::jsonb,
  auto_regions jsonb not null default '[]'::jsonb,
  overlay_asset_id text,
  status text not null default 'recognized' check (status in ('recognized', 'confirmed')),
  version_number integer not null default 1,
  base_region_set_id text,
  locked_at timestamptz,
  confirmed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_floor_plan_region_sets_source
  on public.floor_plan_region_sets (source_asset_id, user_id, version_number desc, updated_at desc);

create table if not exists public.floor_plan_region_materials (
  id text primary key,
  user_id text not null references public.profiles(id) on delete cascade,
  region_set_id text not null references public.floor_plan_region_sets(id) on delete cascade,
  region_id text not null,
  material_asset_id text,
  material_name text not null default '',
  scale numeric not null default 1,
  rotation numeric not null default 0,
  direction text not null default 'auto',
  joint_mode text not null default 'subtle',
  fallback_mode text not null default 'reference',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (region_set_id, region_id)
);

-- ============================================================================
-- 核心原子存储过程（积分防并发超扣 + 分布式 Worker 认领/续租/幂等退点）
-- ============================================================================

create or replace function public.adjust_credits_atomic(
  p_user_id text,
  p_type text,
  p_amount integer,
  p_reason text,
  p_reference_type text default null,
  p_reference_id text default null
)
returns table (
  balance_user_id text,
  balance integer,
  balance_updated_at timestamptz,
  transaction_id text,
  transaction_user_id text,
  transaction_type text,
  transaction_amount integer,
  transaction_balance_after integer,
  transaction_reason text,
  transaction_reference_type text,
  transaction_reference_id text,
  transaction_created_at timestamptz
)
language plpgsql
as $$
declare
  v_balance public.credit_balances%rowtype;
  v_transaction public.credit_transactions%rowtype;
  v_next_balance integer;
  v_now timestamptz := now();
begin
  if p_type not in ('grant', 'debit', 'refund', 'generate_charge', 'generate_refund', 'admin_grant') then
    raise exception 'Invalid credit transaction type: %', p_type;
  end if;

  if p_reference_type is not null and p_reference_type not in ('generation_job', 'video_job', 'system') then
    raise exception 'Invalid credit reference type: %', p_reference_type;
  end if;

  if p_amount = 0 then
    raise exception 'Credit adjustment amount cannot be zero.';
  end if;

  if p_type in ('debit', 'generate_charge') and p_amount >= 0 then
    raise exception 'Debit amount must be negative.';
  end if;

  if p_type in ('grant', 'refund', 'generate_refund', 'admin_grant') and p_amount <= 0 then
    raise exception 'Grant and refund amounts must be positive.';
  end if;

  insert into public.credit_balances (user_id, balance, updated_at)
  values (p_user_id, 0, v_now)
  on conflict (user_id) do nothing;

  select *
    into v_balance
    from public.credit_balances
    where user_id = p_user_id
    for update;

  if p_reference_id is not null then
    select *
      into v_transaction
      from public.credit_transactions
      where user_id = p_user_id
        and type = p_type
        and reference_id = p_reference_id
      limit 1;

    if found then
      return query select
        v_balance.user_id,
        v_balance.balance,
        v_balance.updated_at,
        v_transaction.id,
        v_transaction.user_id,
        v_transaction.type,
        v_transaction.amount,
        v_transaction.balance_after,
        v_transaction.reason,
        v_transaction.reference_type,
        v_transaction.reference_id,
        v_transaction.created_at;
      return;
    end if;
  end if;

  v_next_balance := v_balance.balance + p_amount;
  if v_next_balance < 0 then
    return;
  end if;

  update public.credit_balances
     set balance = v_next_balance,
         updated_at = v_now
   where user_id = p_user_id
   returning * into v_balance;

  insert into public.credit_transactions (
    id, user_id, type, amount, balance_after, reason, reference_type, reference_id, created_at
  ) values (
    'credit_tx_' || gen_random_uuid()::text,
    p_user_id,
    p_type,
    p_amount,
    v_next_balance,
    p_reason,
    p_reference_type,
    p_reference_id,
    v_now
  )
  returning * into v_transaction;

  return query select
    v_balance.user_id,
    v_balance.balance,
    v_balance.updated_at,
    v_transaction.id,
    v_transaction.user_id,
    v_transaction.type,
    v_transaction.amount,
    v_transaction.balance_after,
    v_transaction.reason,
    v_transaction.reference_type,
    v_transaction.reference_id,
    v_transaction.created_at;
end;
$$;

create or replace function public.claim_generation_job(
  p_worker_id text,
  p_lease_seconds integer default 60,
  p_timeout_seconds integer default 600,
  p_job_id text default null
)
returns setof public.generation_jobs
language plpgsql
as $$
declare
  v_job public.generation_jobs%rowtype;
  v_now timestamptz := clock_timestamp();
begin
  if nullif(trim(p_worker_id), '') is null then
    raise exception 'worker id is required';
  end if;

  select *
    into v_job
    from public.generation_jobs
    where (p_job_id is null or id = p_job_id)
      and (
        (status = 'queued'
          and attempt_count < max_attempts
          and (next_attempt_at is null or next_attempt_at <= v_now))
        or
        (status = 'running'
          and attempt_count <= max_attempts
          and (lease_expires_at is null or lease_expires_at <= v_now))
      )
    order by created_at asc
    for update skip locked
    limit 1;

  if not found then
    return;
  end if;

  update public.generation_jobs
    set status = 'running',
        attempt_count = attempt_count + 1,
        lease_owner = trim(p_worker_id),
        lease_expires_at = v_now + make_interval(secs => greatest(1, p_lease_seconds)),
        heartbeat_at = v_now,
        execution_timeout_at = v_now + make_interval(secs => greatest(1, p_timeout_seconds)),
        next_attempt_at = null,
        started_at = coalesce(started_at, v_now),
        finished_at = null,
        updated_at = v_now
    where id = v_job.id
    returning * into v_job;

  return next v_job;
end;
$$;

create or replace function public.renew_generation_job_lease(
  p_job_id text,
  p_worker_id text,
  p_lease_seconds integer default 60
)
returns boolean
language plpgsql
as $$
declare
  v_updated integer;
  v_now timestamptz := clock_timestamp();
begin
  update public.generation_jobs
    set heartbeat_at = v_now,
        lease_expires_at = v_now + make_interval(secs => greatest(1, p_lease_seconds)),
        updated_at = v_now
    where id = p_job_id
      and status = 'running'
      and lease_owner = p_worker_id;
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

create or replace function public.refund_generation_job_once(p_job_id text)
returns boolean
language plpgsql
as $$
declare
  v_job public.generation_jobs%rowtype;
  v_debit public.credit_transactions%rowtype;
  v_refund public.credit_transactions%rowtype;
  v_balance public.credit_balances%rowtype;
  v_amount integer;
  v_now timestamptz := clock_timestamp();
begin
  select *
    into v_job
    from public.generation_jobs
    where id = p_job_id
    for update;

  if not found or v_job.status not in ('failed', 'cancelled', 'timeout') then
    return false;
  end if;

  select *
    into v_refund
    from public.credit_transactions
    where user_id = v_job.user_id
      and type in ('generate_refund', 'refund')
      and reference_id = v_job.id
    order by created_at asc
    limit 1;

  if found then
    update public.generation_jobs
      set credit_refunded = true, updated_at = v_now
      where id = v_job.id;
    return false;
  end if;

  select *
    into v_debit
    from public.credit_transactions
    where user_id = v_job.user_id
      and type in ('generate_charge', 'debit')
      and reference_id = v_job.id
      and amount < 0
    order by created_at asc
    limit 1;

  if not found then
    return false;
  end if;

  insert into public.credit_balances (user_id, balance, updated_at)
  values (v_job.user_id, 0, v_now)
  on conflict (user_id) do nothing;

  select *
    into v_balance
    from public.credit_balances
    where user_id = v_job.user_id
    for update;

  v_amount := abs(v_debit.amount);
  update public.credit_balances
    set balance = balance + v_amount,
        updated_at = v_now
    where user_id = v_job.user_id
    returning * into v_balance;

  insert into public.credit_transactions (
    id, user_id, type, amount, balance_after, reason,
    reference_type, reference_id, created_at
  )
  values (
    'credit_tx_' || gen_random_uuid()::text,
    v_job.user_id,
    'generate_refund',
    v_amount,
    v_balance.balance,
    'Refund generation job ' || v_job.mode || ': ' || coalesce(v_job.failure_reason, v_job.error_message, v_job.status),
    'generation_job',
    v_job.id,
    v_now
  );

  update public.generation_jobs
    set credit_refunded = true,
        updated_at = v_now
    where id = v_job.id;
  return true;
end;
$$;
