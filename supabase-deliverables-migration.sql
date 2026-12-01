-- ============================================================
-- Stored deliverables (outputs wave, Dec 2026)
-- ------------------------------------------------------------
-- Every client-facing file Converge generates (client workbook, department
-- workbook, Start Here, SOW draft, findings narrative, executive deck) and the
-- internal report is stored here with its SHA-256 and bytes, so the exact file
-- that went out can be downloaded later. sent_at is stamped when the analyst
-- marks it sent. Files are small, so the bytes are kept as base64 text.
--
-- RLS: org-scoped like supabase-greg-model-migration.sql (home org, org_members
-- grant, or platform owner). The app uses the service role. Idempotent.
-- ============================================================

create table if not exists deliverables (
  id          uuid primary key default uuid_generate_v4(),
  audit_id    uuid not null references audits(id) on delete cascade,
  org_id      uuid not null references organizations(id) on delete cascade,
  kind        text not null,
  department  text,
  file_name   text not null,
  sha256      text not null,
  byte_size   integer not null default 0,
  content_b64 text not null,
  version     integer,
  sent_at     timestamptz,
  created_by  uuid references users(id) on delete set null,
  created_at  timestamptz not null default now()
);

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'deliverables_kind_check') then
    alter table deliverables add constraint deliverables_kind_check check (kind in
      ('client_workbook', 'dept_workbook', 'internal_report', 'narrative', 'deck', 'sow', 'start_here'));
  end if;
end $$;

create index if not exists idx_deliverables_audit on deliverables(audit_id, created_at desc);
create index if not exists idx_deliverables_org on deliverables(org_id);
create index if not exists idx_deliverables_sent on deliverables(audit_id, kind, department, sent_at desc);

-- Stored files are a record of what went out: the bytes never change.
create or replace function deliverables_bytes_immutable()
returns trigger language plpgsql as $$
begin
  if new.content_b64 is distinct from old.content_b64 or new.sha256 is distinct from old.sha256 then
    raise exception 'deliverables: stored file bytes cannot be changed';
  end if;
  return new;
end $$;
drop trigger if exists trg_deliverables_bytes_immutable on deliverables;
create trigger trg_deliverables_bytes_immutable
  before update on deliverables
  for each row execute function deliverables_bytes_immutable();

alter table deliverables enable row level security;

drop policy if exists policy_deliverables_org on deliverables;
create policy policy_deliverables_org on deliverables for all using (
  org_id = (select u0.org_id from users u0 where u0.id = auth.uid())
  or exists (select 1 from org_members m where m.user_id = auth.uid() and m.org_id = deliverables.org_id)
  or exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner)
);
