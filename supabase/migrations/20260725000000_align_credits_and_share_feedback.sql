-- 幂等对齐线上 Supabase 表结构、积分原子 RPC 与客户评审反馈表
-- 解决生产日志中出现的 generation_jobs.credit_cost 缺失与 adjust_credits_atomic 类型枚举不匹配问题

-- 1. 补齐 generation_jobs 计费与分布式 Worker 所需列
alter table if exists public.generation_jobs
  add column if not exists step text,
  add column if not exists credit_cost integer not null default 0,
  add column if not exists credit_refunded boolean not null default false,
  add column if not exists failure_reason text,
  add column if not exists idempotency_key text,
  add column if not exists attempt_count integer not null default 0,
  add column if not exists max_attempts integer not null default 3,
  add column if not exists next_attempt_at timestamptz,
  add column if not exists lease_owner text,
  add column if not exists lease_expires_at timestamptz,
  add column if not exists heartbeat_at timestamptz,
  add column if not exists execution_timeout_at timestamptz,
  add column if not exists provider_started_at timestamptz,
  add column if not exists provider_finished_at timestamptz,
  add column if not exists provider_duration_ms integer,
  add column if not exists last_error_code text,
  add column if not exists last_error_category text,
  add column if not exists last_error_retryable boolean;

-- 2. 补齐 model_assets 轻量化与转换字段
alter table if exists public.model_assets
  add column if not exists preview_url text,
  add column if not exists optimized_url text,
  add column if not exists thumbnail_url text,
  add column if not exists metadata jsonb not null default '{}'::jsonb;

-- 3. 放宽并统一 credit_transactions.type 约束，兼容新旧积分流水类型
alter table if exists public.credit_transactions
  drop constraint if exists credit_transactions_type_check;

alter table if exists public.credit_transactions
  add constraint credit_transactions_type_check
  check (type in ('grant', 'debit', 'refund', 'generate_charge', 'generate_refund', 'admin_grant'));

-- 4. 升级 adjust_credits_atomic 原子扣点/充值/退点 RPC
create or replace function public.adjust_credits_atomic(
  p_user_id uuid,
  p_type text,
  p_amount integer,
  p_reason text,
  p_reference_type text default null,
  p_reference_id text default null
)
returns table (
  balance_user_id uuid,
  balance integer,
  balance_updated_at timestamptz,
  transaction_id text,
  transaction_user_id uuid,
  transaction_type text,
  transaction_amount integer,
  transaction_balance_after integer,
  transaction_reason text,
  transaction_reference_type text,
  transaction_reference_id text,
  transaction_created_at timestamptz
)
language plpgsql
security definer
set search_path = public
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

-- 5. 新增客户在线方案评审反馈表（share_feedback）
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

alter table public.share_feedback enable row level security;

drop policy if exists share_feedback_owner_read on public.share_feedback;
create policy share_feedback_owner_read
  on public.share_feedback
  for select
  using (
    exists (
      select 1 from public.projects p
      where p.id = share_feedback.project_id
        and p.user_id = auth.uid()
    )
  );
