-- ============================================================
-- Greg's test sample, files 04b, 04c and 09 to 12: professional claims,
-- inpatient / behavioral health claims, encounter charge log, provider-based
-- site inventory, payer contract terms and cost report cost-to-charge ratios.
-- Each is a controlled upload (import_batches) like the other inputs.
-- Patient identifiers are never stored: patient_key is a one-way hash made in
-- the browser and salted with the engagement id (phi-guard.ts).
-- Idempotent: safe to re-run.
-- ============================================================

-- Facility claims: patient linkage key and the clinic department of a level file.
alter table public.claims_extract add column if not exists patient_key text;
alter table public.claims_extract add column if not exists clinic_department text;

create table if not exists public.claims_professional (
  id uuid primary key default gen_random_uuid(),
  audit_id uuid not null references audits(id) on delete cascade,
  org_id uuid not null references organizations(id) on delete cascade,
  import_batch_id uuid,
  claim_id text, line_control text, service_date text, hcpcs text, mod1 text, mod2 text, mod3 text, mod4 text,
  rev_code text, units numeric, dx_code text, place_of_service text,
  billed_amount numeric, allowed_amount numeric, paid_amount numeric, contractual_adj numeric, patient_resp numeric,
  denial_code text, rarc_code text, cas_group text, payer text,
  patient_key text, rendering_npi text, specialty text, charge_entry_date text,
  created_at timestamptz default now()
);

create table if not exists public.claims_inpatient (
  id uuid primary key default gen_random_uuid(),
  audit_id uuid not null references audits(id) on delete cascade,
  org_id uuid not null references organizations(id) on delete cascade,
  import_batch_id uuid,
  claim_id text, line_control text, service_date text, hcpcs text, mod1 text, mod2 text, mod3 text, mod4 text,
  rev_code text, units numeric, dx_code text, place_of_service text,
  billed_amount numeric, allowed_amount numeric, paid_amount numeric, contractual_adj numeric, patient_resp numeric,
  denial_code text, rarc_code text, cas_group text, payer text,
  patient_key text, admit_date text, discharge_date text, bill_type text, bill_date text, drg text, secondary_dx text, discharge_status text,
  created_at timestamptz default now()
);

create table if not exists public.encounter_log (
  id uuid primary key default gen_random_uuid(),
  audit_id uuid not null references audits(id) on delete cascade,
  org_id uuid not null references organizations(id) on delete cascade,
  import_batch_id uuid,
  encounter_id text, patient_key text, record_type text, encounter_date text, service_line text, provider_npi text,
  service_documented boolean, charge_posted boolean, charge_code text, charge_entry_date text, bill_drop_date text, claim_id text, doc_source text,
  created_at timestamptz default now()
);

create table if not exists public.pbd_sites (
  id uuid primary key default gen_random_uuid(),
  audit_id uuid not null references audits(id) on delete cascade,
  org_id uuid not null references organizations(id) on delete cascade,
  import_batch_id uuid,
  site_id text, site_name text, location_type text, pbd_status text, scope text,
  created_at timestamptz default now()
);

create table if not exists public.payer_contracts (
  id uuid primary key default gen_random_uuid(),
  audit_id uuid not null references audits(id) on delete cascade,
  org_id uuid not null references organizations(id) on delete cascade,
  import_batch_id uuid,
  payer text, product text, effective_date text, term_date text, applies_to text, methodology text, rate numeric,
  lesser_of boolean, stop_loss numeric, carve_outs text, notes text,
  created_at timestamptz default now()
);

create table if not exists public.cost_report_ccr (
  id uuid primary key default gen_random_uuid(),
  audit_id uuid not null references audits(id) on delete cascade,
  org_id uuid not null references organizations(id) on delete cascade,
  import_batch_id uuid,
  cost_center text, report_line text, cdm_department text, total_charges numeric, total_cost numeric, ccr numeric, source text,
  created_at timestamptz default now()
);

create index if not exists idx_claims_professional_audit on public.claims_professional(audit_id);
create index if not exists idx_claims_inpatient_audit on public.claims_inpatient(audit_id);
create index if not exists idx_encounter_log_audit on public.encounter_log(audit_id);
create index if not exists idx_pbd_sites_audit on public.pbd_sites(audit_id);
create index if not exists idx_payer_contracts_audit on public.payer_contracts(audit_id);
create index if not exists idx_cost_report_ccr_audit on public.cost_report_ccr(audit_id);
alter table public.claims_professional enable row level security;
alter table public.claims_inpatient enable row level security;
alter table public.encounter_log enable row level security;
alter table public.pbd_sites enable row level security;
alter table public.payer_contracts enable row level security;
alter table public.cost_report_ccr enable row level security;

-- Controlled-upload kinds for the new inputs.
alter table public.import_batches drop constraint if exists import_batches_kind_check;
alter table public.import_batches add constraint import_batches_kind_check
  check (kind in ('cdm', 'ru', 'formulary', 'claims_extract', 'item_master', 'gl', 'peer',
                  'claims_pro', 'claims_ip', 'encounters', 'pbd_sites', 'contracts', 'ccr'));

create or replace function public.ingest_table_for(p_kind text) returns text language sql immutable as $$
  select case p_kind
    when 'cdm' then 'charge_items'
    when 'ru' then 'charge_usage'
    when 'formulary' then 'charge_formulary'
    when 'claims_extract' then 'claims_extract'
    when 'item_master' then 'item_master'
    when 'gl' then 'gl_departments'
    when 'peer' then 'peer_prices'
    when 'claims_pro' then 'claims_professional'
    when 'claims_ip' then 'claims_inpatient'
    when 'encounters' then 'encounter_log'
    when 'pbd_sites' then 'pbd_sites'
    when 'contracts' then 'payer_contracts'
    when 'ccr' then 'cost_report_ccr'
  end
$$;
