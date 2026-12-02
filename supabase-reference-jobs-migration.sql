-- ============================================================
-- Reference loads that span several requests, and CLIA codes with their source.
-- ------------------------------------------------------------
-- reference_load_jobs  Progress of a reference load that cannot finish inside
--                      one 60 s request (level benchmarks from data.cms.gov, the
--                      CLIA crawl of CMS change requests): one row per source
--                      key with the saved state (offset per data-api query, rows
--                      so far, transmittals read). The References page button,
--                      POST /api/admin/reference-refresh and the cron continue
--                      from it. Deleted when the load finishes.
-- clia_waived_tests    + source_transmittal (e.g. R13465CP), cr_number (e.g.
--                      14273) and effective_date: the CMS "New Waived Tests"
--                      change request that added each waived code.
--
-- Platform owners only (the app writes with the service role). Idempotent:
-- safe to re-run. Needs supabase-reference-wave4-migration.sql first (it
-- creates clia_waived_tests); the clia block is skipped if that table is absent.
-- ============================================================

create table if not exists reference_load_jobs (
  key        text primary key,
  state      jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

alter table reference_load_jobs enable row level security;
drop policy if exists policy_reference_load_jobs_owner on reference_load_jobs;
create policy policy_reference_load_jobs_owner on reference_load_jobs for all
  using (exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner))
  with check (exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner));

do $$
begin
  if exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'clia_waived_tests') then
    alter table clia_waived_tests add column if not exists source_transmittal text;
    alter table clia_waived_tests add column if not exists cr_number text;
    alter table clia_waived_tests add column if not exists effective_date date;
  end if;
end $$;
