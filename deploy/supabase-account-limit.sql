-- Apply once in the dedicated WorkBench Supabase project after app tables.
-- Covers all Auth providers, including sign-ups made outside the web UI.
-- Run the whole file together. Reapplying reconciles the stored count.
begin;
lock table auth.users in share row exclusive mode;
insert into public.usage_limits(key, used) values ('accounts:limit', 500)
  on conflict (key) do nothing;
do $$
declare
  current_accounts integer;
begin
  select count(*) into current_accounts from auth.users where deleted_at is null;
  if current_accounts > (select used from public.usage_limits where key = 'accounts:limit') then
    raise exception 'The existing account count exceeds the configured limit. Review the limit before installing.';
  end if;
  insert into public.usage_limits(key, used) values ('accounts:total', current_accounts)
    on conflict (key) do update set used = excluded.used;
end
$$;

create schema if not exists workbench_private;
revoke all on schema workbench_private from public;
create or replace function workbench_private.count_accounts()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  delta integer := 0;
begin
  if tg_op <> 'DELETE' and new.deleted_at is null then delta := 1; end if;
  if tg_op <> 'INSERT' and old.deleted_at is null then delta := delta - 1; end if;
  if delta = 0 then return null; end if;
  -- A single locked row serializes competing registrations. If any other
  -- part of Auth rolls back, this reservation is rolled back with it.
  update public.usage_limits set used = used + delta
    where key = 'accounts:total' and used + delta >= 0 and
      (delta < 0 or used < (select used from public.usage_limits where key = 'accounts:limit'));
  if not found then
    raise exception 'WorkBench account capacity unavailable' using errcode = '23514';
  end if;
  return null;
end
$$;
revoke all on function workbench_private.count_accounts() from public;
drop trigger if exists workbench_account_limit on auth.users;
create trigger workbench_account_limit
  after insert or delete or update of deleted_at on auth.users
  for each row execute function workbench_private.count_accounts();
commit;
