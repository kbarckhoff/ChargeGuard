-- ============================================================
-- Scan infrastructure (branch converge-greg-model, build wave 1)
-- ------------------------------------------------------------
-- Run AFTER supabase-greg-model-migration.sql. Idempotent: safe to re-run.
--
--   scan_jobs              resumable background scan (one unfinished job per engagement)
--   scan_job_chunks        the job's staged inputs, rule outputs and finished rows
--   findings               run_id, source_lines (evidence), authority, ref_vintage
--   engagement_snapshots   append-only frozen engagement state (run / workbook_sent / completed)
--
-- RLS: org-scoped like supabase-greg-model-migration.sql (home org, org_members
-- grant, or platform owner). The app writes with the service role.
-- ============================================================

-- ── scan_jobs ───────────────────────────────────────────────
create table if not exists scan_jobs (
  id           uuid primary key default uuid_generate_v4(),
  audit_id     uuid not null references audits(id) on delete cascade,
  org_id       uuid not null references organizations(id) on delete cascade,
  status       text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed')),
  stage        text not null default 'load',
  progress     jsonb not null default '{}'::jsonb,
  cursor       jsonb not null default '{}'::jsonb,
  config       jsonb not null default '{}'::jsonb,   -- scan sizes + the engagement state pinned at start (incl. reference vintages)
  diff         jsonb,                                -- re-run comparison (new / resolved / changed)
  error        text,
  started_by   uuid references users(id) on delete set null,
  started_at   timestamptz not null default now(),
  finished_at  timestamptz,
  updated_at   timestamptz not null default now(),
  lease_until  timestamptz,                          -- a step holds the job until then
  step_count   int not null default 0
);
create index if not exists idx_scan_jobs_audit on scan_jobs(audit_id, started_at desc);
create index if not exists idx_scan_jobs_org on scan_jobs(org_id);
-- One unfinished job per engagement (this is the scan's concurrency guard).
create unique index if not exists uq_scan_jobs_one_active on scan_jobs(audit_id) where status in ('queued', 'running');

-- ── scan_job_chunks (staging) ───────────────────────────────
create table if not exists scan_job_chunks (
  job_id     uuid not null references scan_jobs(id) on delete cascade,
  kind       text not null,      -- in:<table> | res | final
  seq        bigint not null,
  row_count  int not null default 0,
  payload    jsonb not null,     -- { cols: [...], rows: [[...], ...] }
  created_at timestamptz not null default now(),
  primary key (job_id, kind, seq)
);

-- ── findings: run id + evidence ─────────────────────────────
alter table findings add column if not exists run_id uuid;            -- the scan job that produced the row
alter table findings add column if not exists source_lines jsonb;     -- { refs: [...up to 25], total, basis }
alter table findings add column if not exists authority text;         -- CMS / NCCI / CPT source the rule relies on
alter table findings add column if not exists ref_vintage jsonb;      -- reference versions pinned for the run
create index if not exists idx_findings_audit_run on findings(audit_id, run_id);
create index if not exists idx_findings_audit_id on findings(audit_id, id);

-- Keyset paging (audit_id, id) on the input tables the scan reads, when they exist.
do $$
declare t text;
begin
  foreach t in array array['charge_items', 'charge_usage', 'charge_formulary', 'claim_lines', 'claims_extract', 'item_master', 'peer_prices'] loop
    if to_regclass(t) is not null then
      execute format('create index if not exists %I on %I(audit_id, id)', 'idx_' || t || '_audit_id_id', t);
    end if;
  end loop;
end $$;

-- ── engagement_snapshots (append-only) ──────────────────────
create table if not exists engagement_snapshots (
  id         uuid primary key default uuid_generate_v4(),
  audit_id   uuid not null references audits(id) on delete cascade,
  org_id     uuid not null references organizations(id) on delete cascade,
  kind       text not null check (kind in ('run', 'workbook_sent', 'completed')),
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  payload    jsonb not null,
  sha256     text not null
);
create index if not exists idx_engagement_snapshots_audit on engagement_snapshots(audit_id, created_at desc);

-- Block updates and deletes, even for the service role. A delete cascading from
-- the engagement or organization (nested trigger) is allowed.
create or replace function engagement_snapshots_append_only()
returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' and pg_trigger_depth() > 1 then
    return old;
  end if;
  raise exception 'engagement_snapshots is append-only';
end $$;
drop trigger if exists trg_engagement_snapshots_append_only on engagement_snapshots;
create trigger trg_engagement_snapshots_append_only
  before update or delete on engagement_snapshots
  for each row execute function engagement_snapshots_append_only();

-- ── Row level security ──────────────────────────────────────
alter table scan_jobs enable row level security;
alter table scan_job_chunks enable row level security;   -- no policy: service role only
alter table engagement_snapshots enable row level security;

drop policy if exists policy_scan_jobs_read on scan_jobs;
create policy policy_scan_jobs_read on scan_jobs for select using (
  org_id = (select u0.org_id from users u0 where u0.id = auth.uid())
  or exists (select 1 from org_members m where m.user_id = auth.uid() and m.org_id = scan_jobs.org_id)
  or exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner)
);

drop policy if exists policy_engagement_snapshots_read on engagement_snapshots;
create policy policy_engagement_snapshots_read on engagement_snapshots for select using (
  org_id = (select u0.org_id from users u0 where u0.id = auth.uid())
  or exists (select 1 from org_members m where m.user_id = auth.uid() and m.org_id = engagement_snapshots.org_id)
  or exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner)
);
drop policy if exists policy_engagement_snapshots_insert on engagement_snapshots;
create policy policy_engagement_snapshots_insert on engagement_snapshots for insert with check (
  org_id = (select u0.org_id from users u0 where u0.id = auth.uid())
  or exists (select 1 from org_members m where m.user_id = auth.uid() and m.org_id = engagement_snapshots.org_id)
  or exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner)
);
