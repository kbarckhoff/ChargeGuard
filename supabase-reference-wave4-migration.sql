-- ============================================================
-- Reference wave 4: level benchmarks from CMS, CLIA waived tests, Lab NCDs.
-- ------------------------------------------------------------
-- level_benchmarks  + scope ('national' for now; a state / peer option later),
--                   level_label, volume (the CMS service count behind the share),
--                   source_url, dataset_id. Loaded from data.cms.gov
--                   (POST /api/admin/level-benchmarks, or the refresh cron / Action).
-- apc_hcpcs_map     HCPCS -> surgical APC level (family, level number) from the
--                   CMS outpatient hospital file, for X3 by APC level.
-- clia_waived_tests CMS "Tests granted waived status under CLIA": which lab codes
--                   take modifier QW (POST /api/admin/clia-waived). Its own table
--                   (not a cms_reference column) because each load REPLACES the
--                   whole list: a code dropped from the CMS list must stop being
--                   flagged, which an upsert of owned columns would not do.
-- lab_ncd, lab_ncd_hcpcs, lab_ncd_icd10
--                   CMS "Lab NCDs - ICD-10" quarterly code list: per NCD the
--                   covered HCPCS and the ICD-10-CM codes (or ranges) that
--                   support ('covered') or do not support ('non_covered')
--                   coverage (POST /api/admin/lab-ncd).
--
-- Reference tables are global (no org): any signed-in user reads; only the
-- service role / platform owner writes (same pattern as
-- supabase-locality-levels-migration.sql). Idempotent: safe to re-run.
-- ============================================================

-- ── level_benchmarks: new columns ──
alter table level_benchmarks add column if not exists scope       text not null default 'national';
alter table level_benchmarks add column if not exists level_label text;
alter table level_benchmarks add column if not exists volume      numeric;
alter table level_benchmarks add column if not exists source_url  text;
alter table level_benchmarks add column if not exists dataset_id  text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'level_benchmarks_scope_check') then
    alter table level_benchmarks add constraint level_benchmarks_scope_check check (scope in ('national', 'state', 'peer'));
  end if;
end $$;
create index if not exists idx_level_benchmarks_line on level_benchmarks(service_line, year);

-- ── HCPCS to surgical APC level ──
create table if not exists apc_hcpcs_map (
  id           bigint generated always as identity primary key,
  year         integer not null,
  hcpcs        text not null,
  apc          text not null,
  apc_desc     text,
  family       text not null,             -- e.g. MUSCULOSKELETAL_PROCEDURES
  family_label text,
  level_no     integer not null,
  source       text,
  created_at   timestamptz not null default now()
);
create unique index if not exists idx_apc_hcpcs_map_key on apc_hcpcs_map(year, hcpcs);

-- ── CLIA waived tests ──
create table if not exists clia_waived_tests (
  id           bigint generated always as identity primary key,
  hcpcs        text not null,
  qw_required  boolean not null default true,   -- false = waived but on the list's QW-exempt codes
  tests        integer,                        -- how many listed tests use the code
  test_names   text,
  vintage      text,
  source_url   text,
  created_at   timestamptz not null default now()
);
create unique index if not exists idx_clia_waived_tests_hcpcs on clia_waived_tests(hcpcs);

-- ── Lab NCDs ──
create table if not exists lab_ncd (
  ncd_id     text primary key,                 -- e.g. 190.15
  title      text,
  vintage    text,
  source_url text,
  created_at timestamptz not null default now()
);
create table if not exists lab_ncd_hcpcs (
  id     bigint generated always as identity primary key,
  ncd_id text not null references lab_ncd(ncd_id) on delete cascade,
  hcpcs  text not null
);
create unique index if not exists idx_lab_ncd_hcpcs_key on lab_ncd_hcpcs(ncd_id, hcpcs);
create index if not exists idx_lab_ncd_hcpcs_code on lab_ncd_hcpcs(hcpcs);
create table if not exists lab_ncd_icd10 (
  id         bigint generated always as identity primary key,
  ncd_id     text not null references lab_ncd(ncd_id) on delete cascade,
  list       text not null check (list in ('covered', 'non_covered')),
  icd10_from text not null,                    -- ICD-10-CM without the dot
  icd10_to   text                              -- end of a range, else null
);
create index if not exists idx_lab_ncd_icd10_ncd on lab_ncd_icd10(ncd_id, list);

-- ── RLS: read for signed-in users, write for platform owners (the app uses the service role) ──
alter table apc_hcpcs_map enable row level security;
alter table clia_waived_tests enable row level security;
alter table lab_ncd enable row level security;
alter table lab_ncd_hcpcs enable row level security;
alter table lab_ncd_icd10 enable row level security;

do $$
declare t text;
begin
  foreach t in array array['apc_hcpcs_map', 'clia_waived_tests', 'lab_ncd', 'lab_ncd_hcpcs', 'lab_ncd_icd10'] loop
    execute format('drop policy if exists %I on %I', 'policy_' || t || '_read', t);
    execute format('create policy %I on %I for select using (auth.uid() is not null)', 'policy_' || t || '_read', t);
    execute format('drop policy if exists %I on %I', 'policy_' || t || '_owner', t);
    execute format('create policy %I on %I for all using (exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner)) with check (exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner))', 'policy_' || t || '_owner', t);
  end loop;
end $$;

-- cms_reference_sources needs source_url (supabase-reference-source-url-migration.sql); repeated here so this file stands alone.
alter table cms_reference_sources add column if not exists source_url text;
