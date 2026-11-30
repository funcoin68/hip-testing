-- Users + sessions: persist Google sign-up users and their per-login
-- sessions. Rows are written only by the /me edge function
-- (supabase/functions/me/) via service_role, which bypasses RLS. The
-- session_id is the `session_id` claim Supabase embeds in every user access
-- token: stable across token refreshes within one login, new on each fresh
-- login.

-- Idempotent: safe to re-apply; existing tables, triggers, and rows are
-- left untouched.
create table if not exists public.users (
  id            uuid primary key references auth.users(id) on delete cascade,
  email         text not null,
  full_name     text,
  avatar_url    text,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

drop trigger if exists users_set_updated_at on public.users;
create trigger users_set_updated_at
  before update on public.users
  for each row execute function public.set_updated_at();

create table if not exists public.user_sessions (
  id            bigint generated always as identity primary key,
  user_id       uuid not null references public.users(id) on delete cascade,
  session_id    text not null,
  created_at    timestamptz not null default now(),
  last_seen_at  timestamptz not null default now(),
  unique (user_id, session_id)
);

create index if not exists user_sessions_user_id_idx
  on public.user_sessions (user_id);

alter table public.users enable row level security;
alter table public.user_sessions enable row level security;

-- No anon/authenticated policies: /me is the only read path, so API roles
-- get nothing. The explicit revokes make anon/authenticated
-- INSERT/UPDATE/DELETE fail loudly (permission denied) instead of silently
-- matching zero rows under RLS — Supabase default privileges would
-- otherwise grant them.
revoke insert, update, delete on public.users from anon, authenticated;
revoke insert, update, delete on public.user_sessions from anon, authenticated;
