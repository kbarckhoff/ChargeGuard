-- ============================================================
-- Greg's model (branch converge-greg-model)
-- ------------------------------------------------------------
-- Engagement tiers on audits, client-facing fields on findings, department
-- workbooks, the global Rule-to-Source map, and an append-only engagement log.
-- See docs/CONVERGE-GREG-MODEL.md (Data model).
--
-- Per-client settings stay in organizations.settings (JSONB, no column needed):
--   routing             rule family -> department overrides
--   realization_rates   finding type -> share of gross counted as net
--   confidence_weights  High / Expected / Low weights
--   access_expires_at   (existing)
--
-- RLS follows supabase-schema.sql: org-scoped tables use
-- the user's home org (users.org_id), widened here to org_members grants and platform
-- owners so multi-client analysts can read their clients. The app itself uses
-- the service role. Idempotent: safe to re-run.
-- ============================================================

-- ── audits: engagement tier, label, data period ─────────────
alter table audits add column if not exists tier text not null default 'full';
alter table audits add column if not exists engagement_label text not null default 'Phase 0';
alter table audits add column if not exists data_period_start date;
alter table audits add column if not exists data_period_end date;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'audits_tier_check') then
    alter table audits add constraint audits_tier_check check (tier in ('rapid', 'full', 'remediation'));
  end if;
end $$;
-- Setup answers live in audits.metadata.setup_facts (keys q1..q30); no column.

-- ── findings: client-facing fields (existing status enum left alone) ──
alter table findings add column if not exists rule_id text;
alter table findings add column if not exists charge_code text;  -- carry key that survives a CDM re-import
alter table findings add column if not exists report_tab text;
alter table findings add column if not exists level text;
alter table findings add column if not exists owner_dept text;
alter table findings add column if not exists client_status text not null default 'included';
alter table findings add column if not exists exclude_reason text;
alter table findings add column if not exists exclude_note text;
alter table findings add column if not exists question text;
alter table findings add column if not exists question_level text;
alter table findings add column if not exists suggested_answerer text;
alter table findings add column if not exists answer text;
alter table findings add column if not exists hospital_note text;
alter table findings add column if not exists client_issue text;
alter table findings add column if not exists client_change text;
alter table findings add column if not exists net_realizable numeric;
alter table findings add column if not exists gross_scope numeric;
alter table findings add column if not exists confidence text;
alter table findings add column if not exists cadence text;
alter table findings add column if not exists basis text;
alter table findings add column if not exists line_tied boolean not null default true;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'findings_level_check') then
    alter table findings add constraint findings_level_check check (level is null or level in ('$', 'gate', 'compliance', 'none'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'findings_client_status_check') then
    alter table findings add constraint findings_client_status_check check (client_status in
      ('included', 'question_sent', 'answered', 'done', 'wont_change', 'excluded', 'internal_only'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'findings_cadence_check') then
    alter table findings add constraint findings_cadence_check check (cadence is null or cadence in ('recurring', 'one_time'));
  end if;
end $$;
create index if not exists idx_findings_audit_client_status on findings(audit_id, client_status);
create index if not exists idx_findings_audit_owner_dept on findings(audit_id, owner_dept);
create index if not exists idx_findings_audit_report_tab on findings(audit_id, report_tab);

-- ── workbooks: one per (engagement, department) ─────────────
create table if not exists workbooks (
  id            uuid primary key default uuid_generate_v4(),
  audit_id      uuid not null references audits(id) on delete cascade,
  org_id        uuid not null references organizations(id) on delete cascade,
  department    text not null,
  status        text not null default 'draft' check (status in ('draft', 'sent', 'returned', 'imported')),
  contact_email text,
  sent_at       timestamptz,
  returned_at   timestamptz,
  imported_at   timestamptz,
  version       int not null default 1,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (audit_id, department)
);
create index if not exists idx_workbooks_org on workbooks(org_id);

-- ── rule_sources: global Rule-to-Source map ─────────────────
create table if not exists rule_sources (
  rule_id         text primary key,
  name            text,
  report_tab      text,
  tier            text,
  owner_dept      text,
  source          text,
  link            text,
  version_checked text,
  checked_on      date,
  status          text not null default 'not_started' check (status in ('validated', 'not_validated', 'not_started')),
  notes           text,
  updated_by      uuid references users(id) on delete set null,
  updated_at      timestamptz not null default now()
);

-- ── engagement_events: append-only history ──────────────────
create table if not exists engagement_events (
  id         uuid primary key default uuid_generate_v4(),
  audit_id   uuid not null references audits(id) on delete cascade,
  org_id     uuid not null references organizations(id) on delete cascade,
  actor      uuid references users(id) on delete set null,
  action     text not null,
  detail     text,
  created_at timestamptz not null default now()
);
create index if not exists idx_engagement_events_audit on engagement_events(audit_id, created_at desc);

-- Append-only: block updates and deletes, even for the service role. A delete
-- that cascades from deleting the audit or organization (FK on delete cascade,
-- which runs as a nested trigger) is allowed, so engagements can still be deleted.
create or replace function engagement_events_append_only()
returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' and pg_trigger_depth() > 1 then
    return old;
  end if;
  raise exception 'engagement_events is append-only';
end $$;
drop trigger if exists trg_engagement_events_append_only on engagement_events;
create trigger trg_engagement_events_append_only
  before update or delete on engagement_events
  for each row execute function engagement_events_append_only();

-- ── Row level security ──────────────────────────────────────
alter table workbooks enable row level security;
alter table rule_sources enable row level security;
alter table engagement_events enable row level security;

-- Org-scoped: home org, membership grant, or platform owner.
drop policy if exists policy_workbooks_org on workbooks;
create policy policy_workbooks_org on workbooks for all using (
  org_id = (select u0.org_id from users u0 where u0.id = auth.uid())
  or exists (select 1 from org_members m where m.user_id = auth.uid() and m.org_id = workbooks.org_id)
  or exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner)
);

drop policy if exists policy_engagement_events_read on engagement_events;
create policy policy_engagement_events_read on engagement_events for select using (
  org_id = (select u0.org_id from users u0 where u0.id = auth.uid())
  or exists (select 1 from org_members m where m.user_id = auth.uid() and m.org_id = engagement_events.org_id)
  or exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner)
);
drop policy if exists policy_engagement_events_insert on engagement_events;
create policy policy_engagement_events_insert on engagement_events for insert with check (
  org_id = (select u0.org_id from users u0 where u0.id = auth.uid())
  or exists (select 1 from org_members m where m.user_id = auth.uid() and m.org_id = engagement_events.org_id)
  or exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner)
);

-- Global rule map: any signed-in user reads; platform owners write.
drop policy if exists policy_rule_sources_read on rule_sources;
create policy policy_rule_sources_read on rule_sources for select using (auth.uid() is not null);
drop policy if exists policy_rule_sources_write on rule_sources;
create policy policy_rule_sources_write on rule_sources for all
  using (exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner))
  with check (exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner));
