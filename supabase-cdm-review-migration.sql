-- CDM Review engagement type + threshold change log (Dec 2026, register crosswalk).
-- Safe to run more than once.

-- 1. Allow the CDM Review tier on audits.
alter table audits drop constraint if exists audits_tier_check;
alter table audits add constraint audits_tier_check check (tier in ('cdm_review', 'rapid', 'full', 'remediation'));

-- 2. Threshold change log: every change to a client's rule thresholds, with who and when.
create table if not exists threshold_changes (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references organizations(id) on delete cascade,
  key text not null,
  old_value jsonb,
  new_value jsonb,
  default_value jsonb,
  changed_by uuid,
  changed_by_email text,
  changed_at timestamptz not null default now()
);
create index if not exists threshold_changes_org_idx on threshold_changes (organization_id, changed_at desc);
alter table threshold_changes enable row level security;

-- 3. Finding evidence: register ID, threshold used and dollar basis (proven / estimated / count only).
alter table findings add column if not exists register_id text;
alter table findings add column if not exists threshold_used text;
alter table findings add column if not exists dollar_basis text;
