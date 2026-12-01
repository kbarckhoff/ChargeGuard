-- ============================================================
-- Locality pricing (GPCI), MPFS RVU components, level-distribution
-- benchmarks, and the 42 CFR Part 2 flag on findings.
-- ------------------------------------------------------------
-- cms_gpci          CMS Geographic Practice Cost Indices by MAC + locality.
--                   Ships EMPTY. A platform admin uploads the CMS GPCI file
--                   (POST /api/admin/gpci). Until then the fee-schedule pricing
--                   rules are blocked ("awaiting locality-adjusted fee schedule").
-- cms_reference     + work_rvu, pe_rvu_nf, pe_rvu_fac, mp_rvu, conv_factor (MPFS
--                   PPRRVU components). Not filled by the current MPFS refresher.
-- level_benchmarks  Peer shares for the X1 to X4 level distributions. Ships EMPTY;
--                   uploaded from a named public source (POST /api/admin/gpci/level-benchmarks).
-- findings.part2_redacted  42 CFR Part 2: claim-level evidence withheld.
--
-- Reference tables are global (no org): any signed-in user reads, only the
-- service role / platform owner writes. Idempotent: safe to re-run.
-- ============================================================

create table if not exists cms_gpci (
  id            bigint generated always as identity primary key,
  year          integer not null,
  mac           text not null,            -- 5-digit MAC contractor number
  locality_code text not null,            -- 2-digit locality number
  locality_name text,
  state         text,
  pw_gpci       numeric not null,         -- work GPCI (with the 1.0 floor where CMS applies it)
  pe_gpci       numeric not null,
  mp_gpci       numeric not null,
  source_file   text,
  uploaded_by   uuid references users(id) on delete set null,
  created_at    timestamptz not null default now(),
  constraint cms_gpci_positive check (pw_gpci > 0 and pe_gpci > 0 and mp_gpci > 0)
);
create unique index if not exists idx_cms_gpci_key on cms_gpci(year, mac, locality_code);

alter table cms_reference add column if not exists work_rvu    numeric;
alter table cms_reference add column if not exists pe_rvu_nf   numeric;
alter table cms_reference add column if not exists pe_rvu_fac  numeric;
alter table cms_reference add column if not exists mp_rvu      numeric;
alter table cms_reference add column if not exists conv_factor numeric;

create table if not exists level_benchmarks (
  id           bigint generated always as identity primary key,
  service_line text not null,             -- ED, ED_TYPE_B, CLINIC_NEW, CLINIC_EST, SURGERY_TIER, ENDOSCOPY_TIER, ENDO_<family>
  level_code   text not null,             -- 99281..99285, 99291, G0380..G0384, 99202..99215, L1..L9, DIAG / THER
  share        numeric not null check (share >= 0),
  source       text not null,             -- the published source the share came from
  year         integer,
  uploaded_by  uuid references users(id) on delete set null,
  created_at   timestamptz not null default now()
);
create unique index if not exists idx_level_benchmarks_key on level_benchmarks(service_line, level_code, year, source);

alter table findings add column if not exists part2_redacted boolean not null default false;

-- ── RLS: read for signed-in users, write for platform owners (the app uses the service role) ──
alter table cms_gpci enable row level security;
alter table level_benchmarks enable row level security;

drop policy if exists policy_cms_gpci_read on cms_gpci;
create policy policy_cms_gpci_read on cms_gpci for select using (auth.uid() is not null);
drop policy if exists policy_cms_gpci_owner on cms_gpci;
create policy policy_cms_gpci_owner on cms_gpci for all using (
  exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner)
) with check (
  exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner)
);

drop policy if exists policy_level_benchmarks_read on level_benchmarks;
create policy policy_level_benchmarks_read on level_benchmarks for select using (auth.uid() is not null);
drop policy if exists policy_level_benchmarks_owner on level_benchmarks;
create policy policy_level_benchmarks_owner on level_benchmarks for all using (
  exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner)
) with check (
  exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner)
);
