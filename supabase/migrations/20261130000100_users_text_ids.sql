-- HIP-51: users are no longer Supabase Auth users. The web app runs its own
-- Google OAuth flow (no Supabase Auth — portability requirement), so
-- public.users.id can no longer be a uuid FK into auth.users. It is now the
-- Google `sub` claim (text), and user_sessions.session_id is the app-minted
-- per-login `sid` from the HMAC session token. Both are written only by the
-- /me edge function via service_role.
--
-- Re-runnable: the drops use `if exists`, and the re-added FK is dropped
-- first, so a second apply is a no-op equivalent. Existing uuid rows cast
-- cleanly to text via the explicit `using ...::text`.

alter table public.user_sessions
  drop constraint if exists user_sessions_user_id_fkey;

alter table public.users
  drop constraint if exists users_id_fkey;

alter table public.users
  alter column id type text using id::text;

alter table public.user_sessions
  alter column user_id type text using user_id::text;

alter table public.user_sessions
  add constraint user_sessions_user_id_fkey
  foreign key (user_id) references public.users(id) on delete cascade;
