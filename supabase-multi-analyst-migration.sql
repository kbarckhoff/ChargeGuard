-- ============================================================
-- Multi-analyst safeguards (wave 2)
-- ------------------------------------------------------------
--   findings.updated_at      optimistic concurrency token, bumped by trigger
--   findings.last_edited_by  who last changed the finding from the app
--   findings.assigned_to     soft assignment (already added by
--                            supabase-roles-assignment-migration.sql; re-asserted)
--   engagement_presence      heartbeats: who has an engagement open (last 2 min)
-- Idempotent: safe to re-run. Client settings stay in organizations.settings;
-- the owner-only rule for them is enforced in the API.
-- ============================================================

alter table findings add column if not exists updated_at timestamptz not null default now();
alter table findings add column if not exists last_edited_by uuid references users(id) on delete set null;
alter table findings add column if not exists assigned_to uuid references users(id) on delete set null;
alter table findings add column if not exists assigned_by uuid references users(id) on delete set null;
alter table findings add column if not exists assigned_at timestamptz;
create index if not exists idx_findings_assigned_to on findings(assigned_to);

-- Every update bumps updated_at, whoever writes the row (app, scan, import).
create or replace function multi_analyst_touch_updated_at()
returns trigger as $$
begin
  new.updated_at = clock_timestamp();
  return new;
end;
$$ language plpgsql;

drop trigger if exists trg_findings_updated_at on findings;
drop trigger if exists trg_findings_touch_updated_at on findings;
create trigger trg_findings_touch_updated_at
  before update on findings
  for each row execute function multi_analyst_touch_updated_at();

-- Presence: one row per (engagement, user), upserted every 60 seconds while a
-- page is open. Readers treat rows older than 2 minutes as gone.
create table if not exists engagement_presence (
  audit_id  uuid not null references audits(id) on delete cascade,
  user_id   uuid not null references users(id) on delete cascade,
  org_id    uuid not null references organizations(id) on delete cascade,
  page      text,
  seen_at   timestamptz not null default now(),
  primary key (audit_id, user_id)
);
create index if not exists idx_engagement_presence_seen on engagement_presence(audit_id, seen_at desc);

alter table engagement_presence enable row level security;
drop policy if exists policy_engagement_presence_org on engagement_presence;
create policy policy_engagement_presence_org on engagement_presence for all using (
  org_id = (select u0.org_id from users u0 where u0.id = auth.uid())
  or exists (select 1 from org_members m where m.user_id = auth.uid() and m.org_id = engagement_presence.org_id)
  or exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner)
) with check (
  user_id = auth.uid() and (
    org_id = (select u0.org_id from users u0 where u0.id = auth.uid())
    or exists (select 1 from org_members m where m.user_id = auth.uid() and m.org_id = engagement_presence.org_id)
    or exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner)
  )
);
