-- ============================================================
-- Subject-matter expert answers, Dec 2026 (branch converge-greg-model)
-- ------------------------------------------------------------
-- 1. Count-only findings are client-facing as "Not valued": findings.value_note
--    keeps the reason a finding carries no dollar figure.
-- 2. Confidence and cadence per rule: rule_sources.confidence / .cadence are
--    per-rule overrides of the default map in src/lib/greg-model.ts
--    (RULE_DEFAULTS). Null = use the default. The scan applies override > default.
--    findings.confidence now holds High / Medium / Low (older rows may still say
--    Expected; the app reads Expected as Medium, so no data update is needed).
-- 7. Retired codes (#20): charge_items.coding_method holds the hospital's answer
--    from the department workbook (Soft-coded / Hard-coded); findings.secondary_dept
--    names a department that is also notified (PFS / HIM on soft-coded lines).
--
-- Per-engagement phase overrides (item 3) live in audits.metadata.phase_overrides
-- and CC-10 follow-on counts in audits.metadata.follow_on_counts (JSONB, no column).
-- Setup question 31 (soft-coded vs hard-coded areas) is stored with the other
-- answers in audits.metadata.setup_facts.q31 (no column).
--
-- RLS: no new tables. The columns below sit on tables whose policies already
-- exist (supabase-schema.sql / supabase-greg-model-migration.sql): org-scoped
-- tables check org_id = (select u0.org_id from users u0 where u0.id = auth.uid())
-- or an org_members grant or a platform owner; rule_sources is read by any
-- signed-in user and written by platform owners. Policies are re-asserted for
-- rule_sources below so this file is safe to run on its own. The app uses the
-- service role. Idempotent: safe to re-run.
-- ============================================================

-- ── rule_sources: per-rule confidence and cadence overrides ──
alter table rule_sources add column if not exists confidence text;
alter table rule_sources add column if not exists cadence text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'rule_sources_confidence_check') then
    alter table rule_sources add constraint rule_sources_confidence_check check (confidence is null or confidence in ('High', 'Medium', 'Low'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'rule_sources_cadence_check') then
    alter table rule_sources add constraint rule_sources_cadence_check check (cadence is null or cadence in ('recurring', 'one_time'));
  end if;
end $$;

-- ── findings: not-valued reason and secondary owner ─────────
alter table findings add column if not exists value_note text;
alter table findings add column if not exists secondary_dept text;

-- ── charge_items: coding method answered in the department workbook ──
alter table charge_items add column if not exists coding_method text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'charge_items_coding_method_check') then
    alter table charge_items add constraint charge_items_coding_method_check check (coding_method is null or coding_method in ('Soft-coded', 'Hard-coded'));
  end if;
end $$;

-- ── RLS (re-asserted; unchanged from supabase-greg-model-migration.sql) ──
alter table rule_sources enable row level security;
drop policy if exists policy_rule_sources_read on rule_sources;
create policy policy_rule_sources_read on rule_sources for select using (auth.uid() is not null);
drop policy if exists policy_rule_sources_write on rule_sources;
create policy policy_rule_sources_write on rule_sources for all
  using (exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner))
  with check (exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner));

-- PostgREST: pick up the new columns right away.
notify pgrst, 'reload schema';
