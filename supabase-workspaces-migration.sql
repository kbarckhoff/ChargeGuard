-- Converge workspaces: one per Converge customer (an analyst or firm).
-- Each workspace has its own clients (organizations.workspace_id), people
-- (users.workspace_id) and Rule library (rule_sources.workspace_id). Platform
-- owners create workspaces and can open all of them.
--
-- Existing Converge clients, people and the Rule library move into one default
-- workspace ("Amelior"). The Rule library's test markings are cleared: every
-- rule goes back to Not started (confidence and cadence overrides are kept).
-- Safe to run more than once. ChargeGuard ignores the new columns.

create table if not exists workspaces (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  product    text not null default 'converge',
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now()
);
alter table workspaces enable row level security;
drop policy if exists policy_workspaces_read on workspaces;
create policy policy_workspaces_read on workspaces for select using (auth.uid() is not null);

alter table organizations add column if not exists workspace_id uuid references workspaces(id) on delete set null;
alter table users add column if not exists workspace_id uuid references workspaces(id) on delete set null;
-- A workspace Admin can exist before the workspace has any clients.
alter table users alter column org_id drop not null;
create index if not exists idx_organizations_workspace on organizations(workspace_id);
create index if not exists idx_users_workspace on users(workspace_id);

alter table rule_sources add column if not exists workspace_id uuid references workspaces(id) on delete cascade;

do $$
declare ws uuid;
begin
  select id into ws from workspaces where product = 'converge' order by created_at limit 1;
  if ws is null then
    insert into workspaces (name, product) values ('Amelior', 'converge') returning id into ws;
  end if;

  update organizations set workspace_id = ws where product = 'converge' and workspace_id is null;

  update users u set workspace_id = ws
  where u.workspace_id is null and (
    u.is_platform_owner
    or exists (select 1 from organizations o where o.id = u.org_id and o.product = 'converge')
    or exists (select 1 from org_members m join organizations o on o.id = m.org_id where m.user_id = u.id and o.product = 'converge')
  );

  -- Existing Rule library rows belong to the default workspace; clear the test markings once.
  if exists (select 1 from rule_sources where workspace_id is null) then
    update rule_sources set workspace_id = ws,
      status = 'not_started', source = null, link = null, version_checked = null, checked_on = null, notes = null,
      updated_at = now()
    where workspace_id is null;
  end if;
end $$;

-- One row per rule per workspace.
alter table rule_sources alter column workspace_id set not null;
do $$
begin
  if exists (
    select 1 from pg_constraint c join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
    where c.conname = 'rule_sources_pkey' and c.conrelid = 'rule_sources'::regclass
    group by c.conname having count(*) = 1
  ) then
    alter table rule_sources drop constraint rule_sources_pkey;
    alter table rule_sources add constraint rule_sources_pkey primary key (workspace_id, rule_id);
  end if;
end $$;

-- Platform owners: Kaylee's two accounts only (they can create and open every workspace).
update users set is_platform_owner = true where lower(email) in ('kayleerae@ameliormss.com', 'kbarckhoff@gmail.com');

select (select count(*) from workspaces) as workspaces,
       (select count(*) from organizations where workspace_id is not null) as clients_in_workspaces,
       (select count(*) from rule_sources) as rules,
       (select count(*) from rule_sources where status = 'validated') as validated,
       (select string_agg(email, ', ') from users where is_platform_owner) as owners;
