-- Rule re-validation: distinct status indicators / NCCI modifier indicators in one query
-- (rule-revalidation.ts computeRefSignatures). Only these two columns can be read.
create index if not exists ncci_ptp_modifier_indicator_idx on public.ncci_ptp (modifier_indicator);
create or replace function public.ref_distinct_values(tbl text, col text)
returns setof text
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if tbl = 'cms_reference' and col = 'si' then
    return query select distinct upper(trim(si))::text from cms_reference where si is not null and trim(si) <> '';
  elsif tbl = 'ncci_ptp' and col = 'modifier_indicator' then
    return query select distinct upper(trim(modifier_indicator::text))::text from ncci_ptp where modifier_indicator is not null;
  else
    raise exception 'ref_distinct_values: % . % is not allowed', tbl, col;
  end if;
end $$;
revoke all on function public.ref_distinct_values(text, text) from public, anon, authenticated;
grant execute on function public.ref_distinct_values(text, text) to service_role;
