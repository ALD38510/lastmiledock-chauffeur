-- LastMile Dock : base de la synchro (à coller une fois dans Supabase > SQL Editor > Run)
-- Sociétés, membres (gérant / chauffeur), codes d'invitation, données partagées.
-- Chaque société ne voit que ses propres données (Row Level Security).

create extension if not exists pgcrypto;

create table if not exists public.companies (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 120),
  created_by uuid not null default auth.uid() references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

create table if not exists public.members (
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('gerant','chauffeur')),
  name text not null default '',
  created_at timestamptz not null default now(),
  primary key (company_id, user_id)
);
create index if not exists members_user_idx on public.members(user_id);

create table if not exists public.invites (
  code text primary key,
  company_id uuid not null references public.companies(id) on delete cascade,
  role text not null default 'chauffeur' check (role in ('gerant','chauffeur')),
  created_by uuid not null default auth.uid() references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '30 days',
  uses int not null default 0,
  max_uses int not null default 50
);

-- Données synchronisées : kind = 'report' (bilan), 'note' (codes et consignes),
-- 'hours' (pointage), 'msg' (message), 'plan' (planning), etc.
create table if not exists public.records (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  owner uuid not null default auth.uid() references auth.users(id) on delete cascade,
  kind text not null check (char_length(kind) between 1 and 30),
  key text not null,
  data jsonb not null default '{}'::jsonb check (pg_column_size(data) < 400000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, kind, key)
);
create index if not exists records_company_kind_idx on public.records(company_id, kind, updated_at desc);

-- Rôle de l'utilisateur connecté dans une société (null si pas membre)
create or replace function public.my_role(cid uuid) returns text
language sql stable security definer set search_path = public as $$
  select role from public.members where company_id = cid and user_id = auth.uid()
$$;

-- Kinds visibles par tous les membres de la société (les autres : seulement l'auteur et le gérant)
create or replace function public.is_shared_kind(k text) returns boolean
language sql immutable as $$ select k in ('note','plan','annonce') $$;

alter table public.companies enable row level security;
alter table public.members   enable row level security;
alter table public.invites   enable row level security;
alter table public.records   enable row level security;

drop policy if exists co_read on public.companies;
create policy co_read on public.companies for select using (public.my_role(id) is not null);
drop policy if exists co_update on public.companies;
create policy co_update on public.companies for update using (public.my_role(id) = 'gerant');

drop policy if exists mb_read on public.members;
create policy mb_read on public.members for select using (public.my_role(company_id) is not null);
drop policy if exists mb_update_self on public.members;
create policy mb_update_self on public.members for update using (user_id = auth.uid()) with check (user_id = auth.uid() and role = public.my_role(company_id));
drop policy if exists mb_delete on public.members;
create policy mb_delete on public.members for delete using (public.my_role(company_id) = 'gerant' or user_id = auth.uid());

drop policy if exists iv_all on public.invites;
create policy iv_all on public.invites for all using (public.my_role(company_id) = 'gerant') with check (public.my_role(company_id) = 'gerant');

drop policy if exists rc_read on public.records;
create policy rc_read on public.records for select using (
  public.my_role(company_id) is not null
  and (owner = auth.uid() or public.my_role(company_id) = 'gerant' or public.is_shared_kind(kind)));
drop policy if exists rc_insert on public.records;
create policy rc_insert on public.records for insert with check (
  owner = auth.uid() and public.my_role(company_id) is not null
  and (public.my_role(company_id) = 'gerant' or kind not in ('plan','annonce')));
drop policy if exists rc_update on public.records;
create policy rc_update on public.records for update using (
  public.my_role(company_id) is not null
  and (owner = auth.uid() or public.my_role(company_id) = 'gerant' or kind = 'note'))
  with check (public.my_role(company_id) is not null);
drop policy if exists rc_delete on public.records;
create policy rc_delete on public.records for delete using (
  owner = auth.uid() or public.my_role(company_id) = 'gerant');

-- Créer sa société (l'utilisateur devient gérant)
create or replace function public.create_company(p_name text, p_me text) returns uuid
language plpgsql security definer set search_path = public as $$
declare cid uuid;
begin
  if auth.uid() is null then raise exception 'Connexion requise'; end if;
  insert into companies(name, created_by) values (trim(p_name), auth.uid()) returning id into cid;
  insert into members(company_id, user_id, role, name) values (cid, auth.uid(), 'gerant', coalesce(trim(p_me),''));
  return cid;
end $$;

-- Rejoindre une société avec un code d'invitation
create or replace function public.join_company(p_code text, p_me text) returns uuid
language plpgsql security definer set search_path = public as $$
declare iv invites;
begin
  if auth.uid() is null then raise exception 'Connexion requise'; end if;
  select * into iv from invites where code = upper(trim(p_code)) for update;
  if not found or iv.expires_at < now() or iv.uses >= iv.max_uses then raise exception 'Code invalide ou expiré'; end if;
  insert into members(company_id, user_id, role, name) values (iv.company_id, auth.uid(), iv.role, coalesce(trim(p_me),''))
    on conflict (company_id, user_id) do update set name = excluded.name;
  update invites set uses = uses + 1 where code = iv.code;
  return iv.company_id;
end $$;

-- Créer un code d'invitation (gérant seulement)
create or replace function public.make_invite(p_company uuid, p_role text default 'chauffeur') returns text
language plpgsql security definer set search_path = public as $$
declare c text; alphabet text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; i int;
begin
  if public.my_role(p_company) is distinct from 'gerant' then raise exception 'Réservé au gérant'; end if;
  loop
    c := '';
    for i in 1..6 loop c := c || substr(alphabet, 1 + floor(random()*length(alphabet))::int, 1); end loop;
    exit when not exists (select 1 from invites where code = c);
  end loop;
  insert into invites(code, company_id, role, created_by) values (c, p_company, coalesce(p_role,'chauffeur'), auth.uid());
  return c;
end $$;

revoke all on function public.create_company(text,text) from public, anon;
revoke all on function public.join_company(text,text) from public, anon;
revoke all on function public.make_invite(uuid,text) from public, anon;
grant execute on function public.create_company(text,text) to authenticated;
grant execute on function public.join_company(text,text) to authenticated;
grant execute on function public.make_invite(uuid,text) to authenticated;
grant execute on function public.my_role(uuid) to authenticated;

-- Mise à jour automatique de updated_at
create or replace function public.touch() returns trigger language plpgsql as $$
begin new.updated_at := now(); return new; end $$;
drop trigger if exists records_touch on public.records;
create trigger records_touch before update on public.records for each row execute function public.touch();
