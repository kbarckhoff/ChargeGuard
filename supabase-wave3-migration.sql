-- ============================================================
-- Wave 3: columns the scan and the CMS RVU / GPCI loaders write.
-- ------------------------------------------------------------
-- Most of these were introduced by supabase-locality-levels-migration.sql and
-- supabase-reference-source-url-migration.sql. This file re-asserts them so an
-- environment that skipped either still gets everything the wave 3 code writes:
--
-- findings.part2_redacted        42 CFR Part 2: claim-level evidence withheld
--                                (written by the scan job, read by every output)
-- cms_reference RVU components   work / PE (non-facility, facility) / MP RVUs and
--                                the conversion factor, from the CMS PPRRVU file
--                                (src/lib/rvu-loader.ts, scripts/refresh-reference.mjs)
-- cms_gpci                       GPCIs by MAC + locality, from the GPCI file in the
--                                same CMS RVU zip (or POST /api/admin/gpci)
-- cms_reference_sources          source_url / last_checked (refresher metadata)
-- audits (org_id, created_at)    index for the prior-engagement lookup (level counts)
--
-- Engagement metadata written by the scan (no schema change, jsonb):
--   audits.metadata.level_counts  level counts per distribution (X1-X4), the next
--                                 engagement's "prior" comparison
--   audits.metadata.part2         { applies, redacted, at } from the last run
--
-- Reference tables are global (no org): any signed-in user reads, only the
-- service role / platform owner writes. Idempotent: safe to re-run.
-- ============================================================

alter table findings add column if not exists part2_redacted boolean not null default false;

alter table cms_reference add column if not exists work_rvu    numeric;
alter table cms_reference add column if not exists pe_rvu_nf   numeric;
alter table cms_reference add column if not exists pe_rvu_fac  numeric;
alter table cms_reference add column if not exists mp_rvu      numeric;
alter table cms_reference add column if not exists conv_factor numeric;

alter table cms_reference_sources add column if not exists source_url   text;
alter table cms_reference_sources add column if not exists last_checked timestamptz;

create table if not exists cms_gpci (
  id            bigint generated always as identity primary key,
  year          integer not null,
  mac           text not null,
  locality_code text not null,
  locality_name text,
  state         text,
  pw_gpci       numeric not null,
  pe_gpci       numeric not null,
  mp_gpci       numeric not null,
  source_file   text,
  uploaded_by   uuid references users(id) on delete set null,
  created_at    timestamptz not null default now(),
  constraint cms_gpci_positive check (pw_gpci > 0 and pe_gpci > 0 and mp_gpci > 0)
);
create unique index if not exists idx_cms_gpci_key on cms_gpci(year, mac, locality_code);

alter table cms_gpci enable row level security;
drop policy if exists policy_cms_gpci_read on cms_gpci;
create policy policy_cms_gpci_read on cms_gpci for select using (auth.uid() is not null);
drop policy if exists policy_cms_gpci_owner on cms_gpci;
create policy policy_cms_gpci_owner on cms_gpci for all using (
  exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner)
) with check (
  exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner)
);

create index if not exists idx_audits_org_created on audits(org_id, created_at desc);
