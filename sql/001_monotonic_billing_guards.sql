-- Monotonic Stripe webhook watermarks, subscription tombstones,
-- idempotent event processing, and row-locked atomic credit ledger RPCs.
-- Target compatibility: PostgreSQL 15, 16, and 17.

begin;

-- 1. Workspace billing state
create table if not exists public.billing_workspaces (
  workspace_id text primary key check (length(btrim(workspace_id)) > 0),
  plan_id text not null default 'free' check (length(btrim(plan_id)) > 0),
  credit_balance bigint not null default 0 check (credit_balance >= 0),
  stripe_customer_id text,
  stripe_subscription_id text,
  last_stripe_event_created bigint not null default 0 check (last_stripe_event_created >= 0),
  last_stripe_event_id text,
  canceled_subscription_ids text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_billing_workspaces_customer
  on public.billing_workspaces (stripe_customer_id)
  where stripe_customer_id is not null;

create index if not exists idx_billing_workspaces_subscription
  on public.billing_workspaces (stripe_subscription_id)
  where stripe_subscription_id is not null;

-- 2. Subscription tombstones (blocks late updates/invoices from resurrecting deleted subscriptions)
create table if not exists public.billing_subscription_tombstones (
  workspace_id text not null references public.billing_workspaces(workspace_id) on delete cascade,
  subscription_id text not null check (length(btrim(subscription_id)) > 0),
  canceled_event_id text not null check (length(btrim(canceled_event_id)) > 0),
  canceled_event_created bigint not null check (canceled_event_created >= 0),
  reason text not null default 'subscription_canceled',
  tombstoned_at timestamptz not null default now(),
  constraint pk_billing_subscription_tombstones primary key (workspace_id, subscription_id)
);

-- 3. Processed Stripe webhook events (deduplicates at-least-once webhook deliveries)
create table if not exists public.billing_processed_events (
  event_id text primary key check (length(btrim(event_id)) > 0),
  workspace_id text not null references public.billing_workspaces(workspace_id) on delete cascade,
  event_type text not null check (length(btrim(event_type)) > 0),
  event_created bigint not null check (event_created >= 0),
  outcome text not null check (
    outcome in (
      'applied',
      'tombstoned_unrelated',
      'tombstoned_subscription',
      'stale_event',
      'unmapped_plan',
      'unhandled_event'
    )
  ),
  processed_at timestamptz not null default now()
);

create index if not exists idx_billing_processed_events_workspace
  on public.billing_processed_events (workspace_id, processed_at desc);

-- 4. Append-only credit audit ledger (sum(delta) = billing_workspaces.credit_balance)
create table if not exists public.billing_credit_ledger (
  seq bigint generated always as identity primary key,
  workspace_id text not null references public.billing_workspaces(workspace_id) on delete cascade,
  idempotency_key text not null check (length(btrim(idempotency_key)) > 0),
  entry_type text not null check (
    entry_type in ('grant', 'period_reset', 'debit', 'refund', 'subscription_adjustment')
  ),
  delta bigint not null,
  balance_after bigint not null check (balance_after >= 0),
  requested_amount bigint not null check (requested_amount >= 0),
  credit_mode text not null check (credit_mode in ('add', 'replace', 'deduct')),
  reason text not null default '',
  stripe_event_id text,
  original_usage_ref text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  constraint uq_billing_credit_ledger_workspace_idempotency unique (workspace_id, idempotency_key)
);

create index if not exists idx_billing_credit_ledger_workspace_seq
  on public.billing_credit_ledger (workspace_id, seq);

create index if not exists idx_billing_credit_ledger_original_usage_ref
  on public.billing_credit_ledger (workspace_id, original_usage_ref)
  where original_usage_ref is not null;

-- Enforce append-only immutability on billing_credit_ledger
create or replace function public.prevent_billing_credit_ledger_mutation()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
begin
  raise exception 'billing_credit_ledger is append-only; % is prohibited', tg_op
    using errcode = '42501';
end;
$$;

drop trigger if exists trg_billing_credit_ledger_immutable on public.billing_credit_ledger;
create trigger trg_billing_credit_ledger_immutable
  before update or delete on public.billing_credit_ledger
  for each row
  execute function public.prevent_billing_credit_ledger_mutation();

-- 5. Idempotent workspace provisioning preserving ledger conservation from creation
create or replace function public.provision_billing_workspace(
  p_workspace_id text,
  p_plan_id text default 'free',
  p_initial_credits bigint default 0
)
returns public.billing_workspaces
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_ws public.billing_workspaces;
  v_clean_workspace_id text := btrim(coalesce(p_workspace_id, ''));
  v_clean_plan_id text := btrim(coalesce(p_plan_id, 'free'));
begin
  if length(v_clean_workspace_id) = 0 then
    raise exception 'workspace_id must be non-empty' using errcode = '22023';
  end if;
  if length(v_clean_plan_id) = 0 then
    raise exception 'plan_id must be non-empty' using errcode = '22023';
  end if;
  if p_initial_credits is null or p_initial_credits < 0 then
    raise exception 'initial_credits must be a non-negative integer' using errcode = '22023';
  end if;

  insert into public.billing_workspaces (workspace_id, plan_id, credit_balance)
  values (v_clean_workspace_id, v_clean_plan_id, 0)
  on conflict (workspace_id) do nothing;

  select *
    into v_ws
    from public.billing_workspaces bw
   where bw.workspace_id = v_clean_workspace_id
     for update;

  if p_initial_credits > 0 and not exists (
    select 1
      from public.billing_credit_ledger cl
     where cl.workspace_id = v_clean_workspace_id
       and cl.idempotency_key = 'provision:' || v_clean_workspace_id
  ) then
    update public.billing_workspaces bw
       set credit_balance = bw.credit_balance + p_initial_credits,
           updated_at = now()
     where bw.workspace_id = v_clean_workspace_id
    returning * into v_ws;

    insert into public.billing_credit_ledger (
      workspace_id,
      idempotency_key,
      entry_type,
      delta,
      balance_after,
      requested_amount,
      credit_mode,
      reason
    ) values (
      v_clean_workspace_id,
      'provision:' || v_clean_workspace_id,
      'grant',
      p_initial_credits,
      v_ws.credit_balance,
      p_initial_credits,
      'add',
      'initial_provision'
    );
  end if;

  return v_ws;
end;
$$;

-- 6. Monotonic Stripe subscription webhook state transition RPC
create or replace function public.apply_stripe_subscription_event(
  p_workspace_id text,
  p_event_id text,
  p_event_type text,
  p_event_created bigint,
  p_plan_id text default null,
  p_subscription_id text default null,
  p_customer_id text default null,
  p_subscription_status text default null,
  p_credit_mode text default 'none',
  p_credit_amount bigint default 0,
  p_free_plan_id text default 'free'
)
returns table (
  status text,
  applied boolean,
  workspace_id text,
  event_id text,
  plan_id text,
  previous_plan_id text,
  credit_balance bigint,
  credit_delta bigint,
  subscription_id text,
  watermark bigint,
  original_outcome text
)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_ws public.billing_workspaces;
  v_existing_outcome text;
  v_is_cancel boolean;
  v_owns_active boolean;
  v_canceled text[];
  v_new_balance bigint;
  v_delta bigint := 0;
  v_next_watermark bigint;
  v_clean_sub_id text := nullif(btrim(coalesce(p_subscription_id, '')), '');
  v_clean_customer_id text := nullif(btrim(coalesce(p_customer_id, '')), '');
  v_clean_plan_id text := nullif(btrim(coalesce(p_plan_id, '')), '');
  v_clean_free_plan text := coalesce(nullif(btrim(coalesce(p_free_plan_id, '')), ''), 'free');
begin
  if length(btrim(coalesce(p_workspace_id, ''))) = 0
     or length(btrim(coalesce(p_event_id, ''))) = 0
     or length(btrim(coalesce(p_event_type, ''))) = 0
     or p_event_created is null
     or p_event_created < 0
     or p_credit_mode not in ('none', 'add', 'replace', 'replace_on_plan_change')
     or p_credit_amount is null
     or p_credit_amount < 0 then
    raise exception 'invalid arguments to apply_stripe_subscription_event' using errcode = '22023';
  end if;

  -- Serialize all billing mutations for this workspace on its row lock.
  select *
    into v_ws
    from public.billing_workspaces bw
   where bw.workspace_id = p_workspace_id
     for update;

  if not found then
    return query select
      'workspace_not_found'::text,
      false,
      p_workspace_id,
      p_event_id,
      null::text,
      null::text,
      0::bigint,
      0::bigint,
      null::text,
      0::bigint,
      null::text;
    return;
  end if;

  -- Guard 1: Deduplicate repeated Stripe webhook deliveries by event_id.
  select pe.outcome
    into v_existing_outcome
    from public.billing_processed_events pe
   where pe.event_id = p_event_id;

  if found then
    return query select
      'duplicate_event'::text,
      false,
      v_ws.workspace_id,
      p_event_id,
      v_ws.plan_id,
      v_ws.plan_id,
      v_ws.credit_balance,
      0::bigint,
      v_ws.stripe_subscription_id,
      v_ws.last_stripe_event_created,
      v_existing_outcome;
    return;
  end if;

  v_is_cancel :=
    p_event_type = 'customer.subscription.deleted'
    or (
      p_event_type = 'customer.subscription.updated'
      and coalesce(p_subscription_status, '') in ('canceled', 'unpaid', 'incomplete_expired')
    );

  if v_is_cancel then
    v_canceled := v_ws.canceled_subscription_ids;

    if v_clean_sub_id is not null then
      insert into public.billing_subscription_tombstones (
        workspace_id,
        subscription_id,
        canceled_event_id,
        canceled_event_created,
        reason
      ) values (
        p_workspace_id,
        v_clean_sub_id,
        p_event_id,
        p_event_created,
        coalesce(nullif(btrim(coalesce(p_subscription_status, '')), ''), p_event_type)
      )
      on conflict on constraint pk_billing_subscription_tombstones do nothing;

      if not (v_clean_sub_id = any(v_canceled)) then
        v_canceled := array_append(v_canceled, v_clean_sub_id);
      end if;
    end if;

    v_owns_active :=
      v_clean_sub_id is null
      or v_ws.stripe_subscription_id is null
      or v_ws.stripe_subscription_id = v_clean_sub_id;

    -- Isolate cancellation: never downgrade a newer active subscription when an older one finishes canceling.
    if not v_owns_active then
      update public.billing_workspaces bw
         set canceled_subscription_ids = v_canceled,
             updated_at = now()
       where bw.workspace_id = p_workspace_id;

      insert into public.billing_processed_events (
        event_id, workspace_id, event_type, event_created, outcome
      ) values (
        p_event_id, p_workspace_id, p_event_type, p_event_created, 'tombstoned_unrelated'
      );

      return query select
        'tombstoned_unrelated'::text,
        true,
        v_ws.workspace_id,
        p_event_id,
        v_ws.plan_id,
        v_ws.plan_id,
        v_ws.credit_balance,
        0::bigint,
        v_ws.stripe_subscription_id,
        v_ws.last_stripe_event_created,
        null::text;
      return;
    end if;

    if p_credit_mode = 'replace' then
      v_new_balance := p_credit_amount;
      v_delta := v_new_balance - v_ws.credit_balance;
    else
      v_new_balance := v_ws.credit_balance;
      v_delta := 0;
    end if;

    v_next_watermark := greatest(v_ws.last_stripe_event_created, p_event_created);

    update public.billing_workspaces bw
       set plan_id = v_clean_free_plan,
           stripe_subscription_id = null,
           credit_balance = v_new_balance,
           last_stripe_event_created = v_next_watermark,
           last_stripe_event_id = p_event_id,
           canceled_subscription_ids = v_canceled,
           updated_at = now()
     where bw.workspace_id = p_workspace_id;

    if p_credit_mode = 'replace' then
      insert into public.billing_credit_ledger (
        workspace_id,
        idempotency_key,
        entry_type,
        delta,
        balance_after,
        requested_amount,
        credit_mode,
        reason,
        stripe_event_id
      ) values (
        p_workspace_id,
        'stripe:' || p_event_id,
        'subscription_adjustment',
        v_delta,
        v_new_balance,
        p_credit_amount,
        'replace',
        p_event_type,
        p_event_id
      );
    end if;

    insert into public.billing_processed_events (
      event_id, workspace_id, event_type, event_created, outcome
    ) values (
      p_event_id, p_workspace_id, p_event_type, p_event_created, 'applied'
    );

    return query select
      'applied'::text,
      true,
      v_ws.workspace_id,
      p_event_id,
      v_clean_free_plan,
      v_ws.plan_id,
      v_new_balance,
      v_delta,
      null::text,
      v_next_watermark,
      null::text;
    return;
  end if;

  if p_event_type in (
    'checkout.session.completed',
    'invoice.paid',
    'customer.subscription.created',
    'customer.subscription.updated'
  ) then
    if v_clean_plan_id is null then
      insert into public.billing_processed_events (
        event_id, workspace_id, event_type, event_created, outcome
      ) values (
        p_event_id, p_workspace_id, p_event_type, p_event_created, 'unmapped_plan'
      );

      return query select
        'unmapped_plan'::text,
        false,
        v_ws.workspace_id,
        p_event_id,
        v_ws.plan_id,
        v_ws.plan_id,
        v_ws.credit_balance,
        0::bigint,
        v_ws.stripe_subscription_id,
        v_ws.last_stripe_event_created,
        null::text;
      return;
    end if;

    -- Guard 2: Block tombstoned subscription resurrection even if event_created >= watermark.
    if v_clean_sub_id is not null and (
      v_clean_sub_id = any(v_ws.canceled_subscription_ids)
      or exists (
        select 1
          from public.billing_subscription_tombstones t
         where t.workspace_id = p_workspace_id
           and t.subscription_id = v_clean_sub_id
      )
    ) then
      insert into public.billing_processed_events (
        event_id, workspace_id, event_type, event_created, outcome
      ) values (
        p_event_id, p_workspace_id, p_event_type, p_event_created, 'tombstoned_subscription'
      );

      return query select
        'tombstoned_subscription'::text,
        false,
        v_ws.workspace_id,
        p_event_id,
        v_ws.plan_id,
        v_ws.plan_id,
        v_ws.credit_balance,
        0::bigint,
        v_ws.stripe_subscription_id,
        v_ws.last_stripe_event_created,
        null::text;
      return;
    end if;

    -- Guard 3: Enforce monotonic event_created watermark.
    if p_event_created > 0
       and v_ws.last_stripe_event_created > 0
       and p_event_created < v_ws.last_stripe_event_created then
      insert into public.billing_processed_events (
        event_id, workspace_id, event_type, event_created, outcome
      ) values (
        p_event_id, p_workspace_id, p_event_type, p_event_created, 'stale_event'
      );

      return query select
        'stale_event'::text,
        false,
        v_ws.workspace_id,
        p_event_id,
        v_ws.plan_id,
        v_ws.plan_id,
        v_ws.credit_balance,
        0::bigint,
        v_ws.stripe_subscription_id,
        v_ws.last_stripe_event_created,
        null::text;
      return;
    end if;

    if p_credit_mode = 'add' and p_credit_amount > 0 then
      v_new_balance := v_ws.credit_balance + p_credit_amount;
      v_delta := p_credit_amount;
    elsif p_credit_mode = 'replace'
       or (p_credit_mode = 'replace_on_plan_change' and v_ws.plan_id <> v_clean_plan_id) then
      v_new_balance := p_credit_amount;
      v_delta := v_new_balance - v_ws.credit_balance;
    else
      v_new_balance := v_ws.credit_balance;
      v_delta := 0;
    end if;

    v_next_watermark := greatest(v_ws.last_stripe_event_created, p_event_created);

    update public.billing_workspaces bw
       set plan_id = v_clean_plan_id,
           stripe_customer_id = coalesce(v_clean_customer_id, bw.stripe_customer_id),
           stripe_subscription_id = coalesce(v_clean_sub_id, bw.stripe_subscription_id),
           credit_balance = v_new_balance,
           last_stripe_event_created = v_next_watermark,
           last_stripe_event_id = p_event_id,
           updated_at = now()
     where bw.workspace_id = p_workspace_id;

    if (p_credit_mode = 'add' and p_credit_amount > 0)
       or p_credit_mode = 'replace'
       or (p_credit_mode = 'replace_on_plan_change' and v_ws.plan_id <> v_clean_plan_id) then
      insert into public.billing_credit_ledger (
        workspace_id,
        idempotency_key,
        entry_type,
        delta,
        balance_after,
        requested_amount,
        credit_mode,
        reason,
        stripe_event_id
      ) values (
        p_workspace_id,
        'stripe:' || p_event_id,
        case when p_credit_mode = 'add' then 'grant' else 'period_reset' end,
        v_delta,
        v_new_balance,
        p_credit_amount,
        case when p_credit_mode = 'add' then 'add' else 'replace' end,
        p_event_type,
        p_event_id
      );
    end if;

    insert into public.billing_processed_events (
      event_id, workspace_id, event_type, event_created, outcome
    ) values (
      p_event_id, p_workspace_id, p_event_type, p_event_created, 'applied'
    );

    return query select
      'applied'::text,
      true,
      v_ws.workspace_id,
      p_event_id,
      v_clean_plan_id,
      v_ws.plan_id,
      v_new_balance,
      v_delta,
      coalesce(v_clean_sub_id, v_ws.stripe_subscription_id),
      v_next_watermark,
      null::text;
    return;
  end if;

  insert into public.billing_processed_events (
    event_id, workspace_id, event_type, event_created, outcome
  ) values (
    p_event_id, p_workspace_id, p_event_type, p_event_created, 'unhandled_event'
  );

  return query select
    'unhandled_event'::text,
    false,
    v_ws.workspace_id,
    p_event_id,
    v_ws.plan_id,
    v_ws.plan_id,
    v_ws.credit_balance,
    0::bigint,
    v_ws.stripe_subscription_id,
    v_ws.last_stripe_event_created,
    null::text;
end;
$$;

-- 7. Row-locked atomic credit deduction with usage_ref idempotency and negative-balance refusal
create or replace function public.deduct_workspace_credits(
  p_workspace_id text,
  p_amount bigint,
  p_usage_ref text,
  p_reason text default 'usage_debit',
  p_metadata jsonb default '{}'::jsonb
)
returns table (
  status text,
  applied boolean,
  workspace_id text,
  idempotency_key text,
  delta bigint,
  balance_after bigint,
  ledger_seq bigint
)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_ws public.billing_workspaces;
  v_existing public.billing_credit_ledger;
  v_new_balance bigint;
  v_seq bigint;
  v_clean_ref text := btrim(coalesce(p_usage_ref, ''));
begin
  if length(btrim(coalesce(p_workspace_id, ''))) = 0
     or length(v_clean_ref) = 0
     or p_amount is null
     or p_amount <= 0 then
    return query select
      'invalid_input'::text,
      false,
      coalesce(p_workspace_id, ''),
      v_clean_ref,
      0::bigint,
      0::bigint,
      null::bigint;
    return;
  end if;

  select *
    into v_ws
    from public.billing_workspaces bw
   where bw.workspace_id = p_workspace_id
     for update;

  if not found then
    return query select
      'workspace_not_found'::text,
      false,
      p_workspace_id,
      v_clean_ref,
      0::bigint,
      0::bigint,
      null::bigint;
    return;
  end if;

  select *
    into v_existing
    from public.billing_credit_ledger cl
   where cl.workspace_id = p_workspace_id
     and cl.idempotency_key = v_clean_ref;

  if found then
    if v_existing.entry_type = 'debit' and v_existing.requested_amount = p_amount then
      return query select
        'duplicate'::text,
        false,
        v_ws.workspace_id,
        v_clean_ref,
        v_existing.delta,
        v_ws.credit_balance,
        v_existing.seq;
    else
      return query select
        'idempotency_conflict'::text,
        false,
        v_ws.workspace_id,
        v_clean_ref,
        0::bigint,
        v_ws.credit_balance,
        v_existing.seq;
    end if;
    return;
  end if;

  if v_ws.credit_balance < p_amount then
    return query select
      'insufficient_credits'::text,
      false,
      v_ws.workspace_id,
      v_clean_ref,
      0::bigint,
      v_ws.credit_balance,
      null::bigint;
    return;
  end if;

  v_new_balance := v_ws.credit_balance - p_amount;

  update public.billing_workspaces bw
     set credit_balance = v_new_balance,
         updated_at = now()
   where bw.workspace_id = p_workspace_id;

  insert into public.billing_credit_ledger (
    workspace_id,
    idempotency_key,
    entry_type,
    delta,
    balance_after,
    requested_amount,
    credit_mode,
    reason,
    metadata
  ) values (
    p_workspace_id,
    v_clean_ref,
    'debit',
    -p_amount,
    v_new_balance,
    p_amount,
    'deduct',
    coalesce(p_reason, 'usage_debit'),
    coalesce(p_metadata, '{}'::jsonb)
  )
  returning seq into v_seq;

  return query select
    'applied'::text,
    true,
    v_ws.workspace_id,
    v_clean_ref,
    -p_amount,
    v_new_balance,
    v_seq;
end;
$$;

-- 8. Row-locked idempotent top-up or period-reset credit grant RPC
create or replace function public.grant_workspace_credits(
  p_workspace_id text,
  p_amount bigint,
  p_grant_ref text,
  p_mode text default 'add',
  p_reason text default 'credit_grant',
  p_metadata jsonb default '{}'::jsonb
)
returns table (
  status text,
  applied boolean,
  workspace_id text,
  idempotency_key text,
  delta bigint,
  balance_after bigint,
  ledger_seq bigint
)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_ws public.billing_workspaces;
  v_existing public.billing_credit_ledger;
  v_new_balance bigint;
  v_delta bigint;
  v_entry_type text;
  v_seq bigint;
  v_clean_ref text := btrim(coalesce(p_grant_ref, ''));
begin
  if length(btrim(coalesce(p_workspace_id, ''))) = 0
     or length(v_clean_ref) = 0
     or p_mode not in ('add', 'replace')
     or p_amount is null
     or (p_mode = 'add' and p_amount <= 0)
     or (p_mode = 'replace' and p_amount < 0) then
    return query select
      'invalid_input'::text,
      false,
      coalesce(p_workspace_id, ''),
      v_clean_ref,
      0::bigint,
      0::bigint,
      null::bigint;
    return;
  end if;

  select *
    into v_ws
    from public.billing_workspaces bw
   where bw.workspace_id = p_workspace_id
     for update;

  if not found then
    return query select
      'workspace_not_found'::text,
      false,
      p_workspace_id,
      v_clean_ref,
      0::bigint,
      0::bigint,
      null::bigint;
    return;
  end if;

  select *
    into v_existing
    from public.billing_credit_ledger cl
   where cl.workspace_id = p_workspace_id
     and cl.idempotency_key = v_clean_ref;

  if found then
    if v_existing.credit_mode = p_mode and v_existing.requested_amount = p_amount then
      return query select
        'duplicate'::text,
        false,
        v_ws.workspace_id,
        v_clean_ref,
        v_existing.delta,
        v_ws.credit_balance,
        v_existing.seq;
    else
      return query select
        'idempotency_conflict'::text,
        false,
        v_ws.workspace_id,
        v_clean_ref,
        0::bigint,
        v_ws.credit_balance,
        v_existing.seq;
    end if;
    return;
  end if;

  if p_mode = 'add' then
    v_new_balance := v_ws.credit_balance + p_amount;
    v_delta := p_amount;
    v_entry_type := 'grant';
  else
    v_new_balance := p_amount;
    v_delta := v_new_balance - v_ws.credit_balance;
    v_entry_type := 'period_reset';
  end if;

  update public.billing_workspaces bw
     set credit_balance = v_new_balance,
         updated_at = now()
   where bw.workspace_id = p_workspace_id;

  insert into public.billing_credit_ledger (
    workspace_id,
    idempotency_key,
    entry_type,
    delta,
    balance_after,
    requested_amount,
    credit_mode,
    reason,
    metadata
  ) values (
    p_workspace_id,
    v_clean_ref,
    v_entry_type,
    v_delta,
    v_new_balance,
    p_amount,
    p_mode,
    coalesce(p_reason, 'credit_grant'),
    coalesce(p_metadata, '{}'::jsonb)
  )
  returning seq into v_seq;

  return query select
    'applied'::text,
    true,
    v_ws.workspace_id,
    v_clean_ref,
    v_delta,
    v_new_balance,
    v_seq;
end;
$$;

-- 9. Row-locked idempotent credit refund RPC with over-refund protection
create or replace function public.refund_workspace_credits(
  p_workspace_id text,
  p_amount bigint,
  p_refund_ref text,
  p_original_usage_ref text default null,
  p_reason text default 'credit_refund',
  p_metadata jsonb default '{}'::jsonb
)
returns table (
  status text,
  applied boolean,
  workspace_id text,
  idempotency_key text,
  delta bigint,
  balance_after bigint,
  ledger_seq bigint
)
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  v_ws public.billing_workspaces;
  v_existing public.billing_credit_ledger;
  v_original public.billing_credit_ledger;
  v_already_refunded bigint := 0;
  v_new_balance bigint;
  v_seq bigint;
  v_clean_ref text := btrim(coalesce(p_refund_ref, ''));
  v_clean_usage_ref text := nullif(btrim(coalesce(p_original_usage_ref, '')), '');
begin
  if length(btrim(coalesce(p_workspace_id, ''))) = 0
     or length(v_clean_ref) = 0
     or p_amount is null
     or p_amount <= 0 then
    return query select
      'invalid_input'::text,
      false,
      coalesce(p_workspace_id, ''),
      v_clean_ref,
      0::bigint,
      0::bigint,
      null::bigint;
    return;
  end if;

  select *
    into v_ws
    from public.billing_workspaces bw
   where bw.workspace_id = p_workspace_id
     for update;

  if not found then
    return query select
      'workspace_not_found'::text,
      false,
      p_workspace_id,
      v_clean_ref,
      0::bigint,
      0::bigint,
      null::bigint;
    return;
  end if;

  select *
    into v_existing
    from public.billing_credit_ledger cl
   where cl.workspace_id = p_workspace_id
     and cl.idempotency_key = v_clean_ref;

  if found then
    if v_existing.entry_type = 'refund'
       and v_existing.requested_amount = p_amount
       and coalesce(v_existing.original_usage_ref, '') = coalesce(v_clean_usage_ref, '') then
      return query select
        'duplicate'::text,
        false,
        v_ws.workspace_id,
        v_clean_ref,
        v_existing.delta,
        v_ws.credit_balance,
        v_existing.seq;
    else
      return query select
        'idempotency_conflict'::text,
        false,
        v_ws.workspace_id,
        v_clean_ref,
        0::bigint,
        v_ws.credit_balance,
        v_existing.seq;
    end if;
    return;
  end if;

  if v_clean_usage_ref is not null then
    select *
      into v_original
      from public.billing_credit_ledger cl
     where cl.workspace_id = p_workspace_id
       and cl.idempotency_key = v_clean_usage_ref
       and cl.entry_type = 'debit';

    if not found then
      return query select
        'original_debit_not_found'::text,
        false,
        v_ws.workspace_id,
        v_clean_ref,
        0::bigint,
        v_ws.credit_balance,
        null::bigint;
      return;
    end if;

    select coalesce(sum(cl.delta), 0)
      into v_already_refunded
      from public.billing_credit_ledger cl
     where cl.workspace_id = p_workspace_id
       and cl.entry_type = 'refund'
       and cl.original_usage_ref = v_clean_usage_ref;

    if v_already_refunded + p_amount > v_original.requested_amount then
      return query select
        'refund_exceeds_debit'::text,
        false,
        v_ws.workspace_id,
        v_clean_ref,
        0::bigint,
        v_ws.credit_balance,
        null::bigint;
      return;
    end if;
  end if;

  v_new_balance := v_ws.credit_balance + p_amount;

  update public.billing_workspaces bw
     set credit_balance = v_new_balance,
         updated_at = now()
   where bw.workspace_id = p_workspace_id;

  insert into public.billing_credit_ledger (
    workspace_id,
    idempotency_key,
    entry_type,
    delta,
    balance_after,
    requested_amount,
    credit_mode,
    reason,
    original_usage_ref,
    metadata
  ) values (
    p_workspace_id,
    v_clean_ref,
    'refund',
    p_amount,
    v_new_balance,
    p_amount,
    'add',
    coalesce(p_reason, 'credit_refund'),
    v_clean_usage_ref,
    coalesce(p_metadata, '{}'::jsonb)
  )
  returning seq into v_seq;

  return query select
    'applied'::text,
    true,
    v_ws.workspace_id,
    v_clean_ref,
    p_amount,
    v_new_balance,
    v_seq;
end;
$$;

-- 10. Least-privilege RPC lockdown (grant execute only to your dedicated billing backend role)
revoke all on function public.prevent_billing_credit_ledger_mutation() from public;
revoke all on function public.provision_billing_workspace(text, text, bigint) from public;
revoke all on function public.apply_stripe_subscription_event(text, text, text, bigint, text, text, text, text, text, bigint, text) from public;
revoke all on function public.deduct_workspace_credits(text, bigint, text, text, jsonb) from public;
revoke all on function public.grant_workspace_credits(text, bigint, text, text, text, jsonb) from public;
revoke all on function public.refund_workspace_credits(text, bigint, text, text, text, jsonb) from public;

-- Example grant for your backend application role:
-- grant execute on function public.provision_billing_workspace(text, text, bigint) to billing_service;
-- grant execute on function public.apply_stripe_subscription_event(text, text, text, bigint, text, text, text, text, text, bigint, text) to billing_service;
-- grant execute on function public.deduct_workspace_credits(text, bigint, text, text, jsonb) to billing_service;
-- grant execute on function public.grant_workspace_credits(text, bigint, text, text, text, jsonb) to billing_service;
-- grant execute on function public.refund_workspace_credits(text, bigint, text, text, text, jsonb) to billing_service;

commit;
