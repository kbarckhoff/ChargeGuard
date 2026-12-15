-- Greg's Meditech test sample / build guide Parts 3D-3G (hygiene-rules.ts, rule-thresholds.ts).
alter table public.cms_reference add column if not exists term_date date;          -- HY-15 codes terminating soon
alter table public.gl_departments add column if not exists cdm_department text;    -- HY-17 prefix vs department
alter table public.item_master add column if not exists unit_cost numeric;         -- IM-2 item cost vs price
alter table public.charge_formulary add column if not exists acq_cost_pkg numeric; -- CR-3 drug price below cost
alter table public.cms_reference add column if not exists apc text;               -- NT-1 New Technology APC list (Addendum B APC number)
