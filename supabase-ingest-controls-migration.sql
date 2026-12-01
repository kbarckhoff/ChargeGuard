-- ============================================================
-- Ingest controls: import batches, staged rows, atomic commit
-- ------------------------------------------------------------
-- Every upload becomes an import_batches row. Its parsed rows are staged as
-- jsonb in import_batch_rows (one row per data row, keyed by batch + seq). No
-- reader (scan, findings, review, exports) ever looks at import_batch_rows, so
-- staged data is invisible by construction and no reader had to change.
--
-- POST /api/import-batches/<id>/commit calls ingest_commit_batch(), which in ONE
-- transaction:
--   1. checks staged row count == rows_expected,
--   2. deletes the previously committed rows for (audit, kind[, competitor]),
--   3. inserts the staged rows into the live table tagged import_batch_id,
--   4. recomputes the control totals FROM THE LIVE ROWS just inserted and
--      compares them with the client's totals to the cent,
--   5. marks earlier committed batches superseded and this one committed.
-- Any mismatch or insert error rolls steps 2-4 back (the old rows stay), the
-- staged rows are deleted, the batch is marked failed with a diagnostic.
-- The commit is therefore the only moment old rows disappear, and it is all or
-- nothing: there is never a partial load in a live table.
--
-- Abandoned staging batches (staging for more than 1 hour) are failed and
-- their staged rows deleted by ingest_cleanup_abandoned(), which the app calls
-- on every new upload.
--
-- Live tables get an import_batch_id column (provenance: which file each row
-- came from). Rows loaded before this migration have import_batch_id null.
--
-- RLS: org check like supabase-greg-model-migration.sql. The app uses the
-- service role. The two functions are not callable by anon/authenticated.
-- Idempotent: safe to re-run.
-- ============================================================

create extension if not exists pgcrypto;

create table if not exists import_batches (
  id            uuid primary key default gen_random_uuid(),
  audit_id      uuid not null references audits(id) on delete cascade,
  org_id        uuid not null references organizations(id) on delete cascade,
  kind          text not null,
  scope         text,                       -- peer: competitor name; else null
  file_name     text,
  file_sha256   text,
  byte_size     bigint,
  header_list   jsonb not null default '[]'::jsonb,
  rows_expected integer not null default 0,
  rows_loaded   integer,
  totals        jsonb not null default '{}'::jsonb,   -- client-computed control totals (+ file trailer)
  server_totals jsonb,                                -- recomputed from the live rows at commit
  status        text not null default 'staging',
  diagnostic    jsonb,
  created_by    uuid references users(id) on delete set null,
  created_at    timestamptz not null default now(),
  committed_at  timestamptz,
  superseded_at timestamptz,
  superseded_by uuid
);
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'import_batches_kind_check') then
    alter table import_batches add constraint import_batches_kind_check
      check (kind in ('cdm', 'ru', 'formulary', 'claims_extract', 'item_master', 'gl', 'peer'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'import_batches_status_check') then
    alter table import_batches add constraint import_batches_status_check
      check (status in ('staging', 'committed', 'failed', 'superseded'));
  end if;
end $$;
create index if not exists idx_import_batches_audit on import_batches(audit_id, kind, created_at desc);
create index if not exists idx_import_batches_staging on import_batches(status, created_at) where status = 'staging';

create table if not exists import_batch_rows (
  batch_id uuid not null references import_batches(id) on delete cascade,
  seq      integer not null,               -- 0-based position among the rows sent
  payload  jsonb not null,
  primary key (batch_id, seq)              -- a retried chunk cannot double-load
);

-- Provenance on every live table the importers write.
alter table charge_items     add column if not exists import_batch_id uuid;
alter table charge_usage     add column if not exists import_batch_id uuid;
alter table charge_formulary add column if not exists import_batch_id uuid;
alter table claims_extract   add column if not exists import_batch_id uuid;
alter table item_master      add column if not exists import_batch_id uuid;
alter table gl_departments   add column if not exists import_batch_id uuid;
alter table peer_prices      add column if not exists import_batch_id uuid;
create index if not exists idx_charge_items_import_batch     on charge_items(import_batch_id);
create index if not exists idx_charge_usage_import_batch     on charge_usage(import_batch_id);
create index if not exists idx_charge_formulary_import_batch on charge_formulary(import_batch_id);
create index if not exists idx_claims_extract_import_batch   on claims_extract(import_batch_id);
create index if not exists idx_item_master_import_batch      on item_master(import_batch_id);
create index if not exists idx_gl_departments_import_batch   on gl_departments(import_batch_id);
create index if not exists idx_peer_prices_import_batch      on peer_prices(import_batch_id);

-- ── kind -> live table ──────────────────────────────────────
create or replace function ingest_table_for(p_kind text)
returns text language sql immutable as $$
  select case p_kind
    when 'cdm' then 'charge_items'
    when 'ru' then 'charge_usage'
    when 'formulary' then 'charge_formulary'
    when 'claims_extract' then 'claims_extract'
    when 'item_master' then 'item_master'
    when 'gl' then 'gl_departments'
    when 'peer' then 'peer_prices'
  end
$$;

-- ── abandoned staging cleanup ───────────────────────────────
create or replace function ingest_cleanup_abandoned(p_max_age interval default interval '1 hour')
returns integer language plpgsql as $$
declare
  v_ids uuid[];
begin
  select coalesce(array_agg(id), '{}') into v_ids
    from import_batches
   where status = 'staging' and created_at < now() - p_max_age;
  if array_length(v_ids, 1) is null then
    return 0;
  end if;
  delete from import_batch_rows where batch_id = any(v_ids);
  update import_batches
     set status = 'failed',
         diagnostic = coalesce(diagnostic, '{}'::jsonb) || jsonb_build_object(
           'reason', 'abandoned',
           'message', 'The upload did not finish within an hour. Nothing was loaded from it.')
   where id = any(v_ids);
  return array_length(v_ids, 1);
end $$;

-- ── atomic commit ───────────────────────────────────────────
-- p_total_fields: the numeric columns whose sums are control totals for this
-- kind (e.g. {billed_amount,allowed_amount,paid_amount,units}). The client's
-- values are read from import_batches.totals->'loaded'.
create or replace function ingest_commit_batch(p_batch_id uuid, p_total_fields text[] default '{}')
returns jsonb language plpgsql as $$
declare
  b          import_batches%rowtype;
  v_table    text;
  v_staged   integer;
  v_cols     text;
  v_pcols    text;
  v_loaded   integer;
  v_field    text;
  v_sum      numeric;
  v_client   numeric;
  v_server   jsonb := '{}'::jsonb;
  v_mismatch jsonb := '[]'::jsonb;
  v_diag     jsonb;
  v_scope_sql text := '';
begin
  select * into b from import_batches where id = p_batch_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found', 'message', 'Import batch not found.');
  end if;
  if b.status <> 'staging' then
    return jsonb_build_object('ok', false, 'reason', 'not_staging', 'status', b.status,
      'message', format('This upload is already %s.', b.status));
  end if;
  v_table := ingest_table_for(b.kind);
  if v_table is null then
    return jsonb_build_object('ok', false, 'reason', 'bad_kind', 'message', 'Unknown import kind.');
  end if;

  -- One commit at a time per (audit, kind, scope).
  perform pg_advisory_xact_lock(hashtext(b.audit_id::text || ':' || b.kind || ':' || coalesce(b.scope, '')));

  select count(*) into v_staged from import_batch_rows where batch_id = b.id;

  if v_staged <> b.rows_expected then
    v_diag := jsonb_build_object('reason', 'row_count',
      'message', format('Row count does not match: the file has %s rows, %s arrived. Nothing was loaded.', b.rows_expected, v_staged),
      'rows_expected', b.rows_expected, 'rows_staged', v_staged);
  else
    begin
      -- Columns present in the staged rows that exist on the live table.
      select string_agg(quote_ident(c.column_name), ', ' order by c.ordinal_position),
             string_agg('p.' || quote_ident(c.column_name), ', ' order by c.ordinal_position)
        into v_cols, v_pcols
        from information_schema.columns c
       where c.table_schema = 'public' and c.table_name = v_table
         and c.column_name not in ('id', 'import_batch_id', 'audit_id', 'org_id', 'created_at')
         and exists (select 1 from import_batch_rows s where s.batch_id = b.id and s.payload ? c.column_name);

      if b.kind = 'peer' then
        v_scope_sql := ' and competitor = $2';
      end if;

      -- 2. previous committed rows (and pre-controls rows) for this kind go.
      execute format('delete from %I where audit_id = $1%s', v_table, v_scope_sql) using b.audit_id, b.scope;

      -- 3. staged rows become live, tagged with the batch.
      if v_cols is not null then
        execute format(
          'insert into %1$I (audit_id, org_id, import_batch_id, %2$s) '
          'select $1, $2, $3, %3$s from import_batch_rows s cross join lateral jsonb_populate_record(null::%1$I, s.payload) p '
          'where s.batch_id = $3 order by s.seq',
          v_table, v_cols, v_pcols) using b.audit_id, b.org_id, b.id;
      end if;

      -- 4. recompute from the live rows and compare to the cent.
      execute format('select count(*) from %I where import_batch_id = $1', v_table) into v_loaded using b.id;
      if v_loaded <> b.rows_expected then
        raise exception 'ingest_mismatch: loaded % rows, expected %', v_loaded, b.rows_expected;
      end if;
      foreach v_field in array coalesce(p_total_fields, '{}') loop
        if exists (select 1 from information_schema.columns c
                    where c.table_schema = 'public' and c.table_name = v_table and c.column_name = v_field) then
          execute format('select round(coalesce(sum(%I), 0)::numeric, 2) from %I where import_batch_id = $1', v_field, v_table)
            into v_sum using b.id;
          v_server := v_server || jsonb_build_object(v_field, v_sum);
          v_client := round(coalesce(nullif(b.totals #>> array['loaded', v_field], ''), '0')::numeric, 2);
          if v_sum <> v_client then
            v_mismatch := v_mismatch || jsonb_build_object('field', v_field, 'file', v_client, 'loaded', v_sum);
          end if;
        end if;
      end loop;
      if jsonb_array_length(v_mismatch) > 0 then
        raise exception 'ingest_mismatch: totals';
      end if;
    exception when others then
      -- Rolls back the delete and insert above; the old rows are untouched.
      v_diag := jsonb_build_object(
        'reason', case when jsonb_array_length(v_mismatch) > 0 then 'totals' when sqlerrm like 'ingest_mismatch:%' then 'row_count' else 'load_error' end,
        'message', case
          when jsonb_array_length(v_mismatch) > 0 then 'Control totals do not match the file. Nothing was loaded; the previous file is still in place.'
          when sqlerrm like 'ingest_mismatch:%' then 'Row count after loading does not match the file. Nothing was loaded; the previous file is still in place.'
          else 'The database rejected the rows: ' || sqlerrm || '. Nothing was loaded; the previous file is still in place.' end,
        'mismatches', v_mismatch, 'server_totals', v_server, 'sqlstate', sqlstate);
    end;
  end if;

  delete from import_batch_rows where batch_id = b.id;

  if v_diag is not null then
    update import_batches
       set status = 'failed', rows_loaded = 0, server_totals = nullif(v_server, '{}'::jsonb),
           diagnostic = coalesce(diagnostic, '{}'::jsonb) || v_diag
     where id = b.id;
    return jsonb_build_object('ok', false) || v_diag;
  end if;

  update import_batches
     set status = 'superseded', superseded_at = now(), superseded_by = b.id
   where audit_id = b.audit_id and kind = b.kind and coalesce(scope, '') = coalesce(b.scope, '')
     and status = 'committed' and id <> b.id;
  update import_batches
     set status = 'committed', committed_at = now(), rows_loaded = v_loaded, server_totals = v_server
   where id = b.id;
  return jsonb_build_object('ok', true, 'rows_loaded', v_loaded, 'server_totals', v_server);
end $$;

revoke all on function ingest_commit_batch(uuid, text[]) from public;
revoke all on function ingest_cleanup_abandoned(interval) from public;
do $$ begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all on function ingest_commit_batch(uuid, text[]) from anon;
    revoke all on function ingest_cleanup_abandoned(interval) from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all on function ingest_commit_batch(uuid, text[]) from authenticated;
    revoke all on function ingest_cleanup_abandoned(interval) from authenticated;
  end if;
  if exists (select 1 from pg_roles where rolname = 'service_role') then
    grant execute on function ingest_commit_batch(uuid, text[]) to service_role;
    grant execute on function ingest_cleanup_abandoned(interval) to service_role;
  end if;
end $$;

-- ── Row level security ──────────────────────────────────────
alter table import_batches enable row level security;
alter table import_batch_rows enable row level security;

drop policy if exists policy_import_batches_org on import_batches;
create policy policy_import_batches_org on import_batches for select using (
  org_id = (select u0.org_id from users u0 where u0.id = auth.uid())
  or exists (select 1 from org_members m where m.user_id = auth.uid() and m.org_id = import_batches.org_id)
  or exists (select 1 from users u where u.id = auth.uid() and u.is_platform_owner)
);
-- import_batch_rows: no policy, so only the service role can read or write it.
