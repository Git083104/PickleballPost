-- ReplayPost schema.
--
-- Run this once against your Supabase project: paste it into the SQL Editor and
-- press Run. It is idempotent, so re-running it is safe.
--
-- There is no authentication. Knowing the 4-character session code is the whole
-- entry condition, which is a deliberate trade for a short tournament pilot and
-- is spelled out in the README's security section.
--
-- Note what is NOT here: there is no `cameras` table. The camera roster lives
-- entirely in Realtime Presence, so a phone that walks out of range disappears
-- on its own with no heartbeat writes and no staleness timer.
--
-- WebRTC signalling is likewise not stored: it goes over Realtime Broadcast,
-- which is transient by design. SDP offers and ICE candidates are worthless
-- three seconds later and have no business being rows.

------------------------------------------------------------------- sessions --

create table if not exists public.sessions (
  code         text primary key check (code ~ '^[0-9A-Z]{4}$'),
  court_number text not null default '1' check (char_length(court_number) <= 8),
  created_at   timestamptz not null default now(),
  active       boolean not null default true,
  transport    text not null default 'peer' check (transport in ('peer', 'storage', 'both'))
);

----------------------------------------------------------------- challenges --

create table if not exists public.challenges (
  id                text primary key,
  session_code      text not null references public.sessions (code) on delete cascade,
  created_at_ms     bigint not null,
  status            text not null default 'collecting'
                      check (status in ('collecting', 'ready', 'ruled')),
  court_number      text not null default '1',
  ruling            text check (ruling in ('IN', 'OUT', 'UNCLEAR')),
  notes             text not null default '' check (char_length(notes) <= 2000),
  decided_at_ms     bigint,
  seconds_to_decide double precision,
  angles_expected   integer not null default 0,
  first_clip_ms     double precision,
  all_clips_ms      double precision,
  source            text not null default 'live' check (source in ('live', 'manual', 'demo'))
);

create index if not exists challenges_session_idx
  on public.challenges (session_code, created_at_ms desc);

---------------------------------------------------------------------- clips --

-- Metadata only. Clip BYTES travel either over the WebRTC data channel or
-- through Storage; they are never rows.
create table if not exists public.clips (
  challenge_id        text not null references public.challenges (id) on delete cascade,
  camera_id           text not null,
  session_code        text not null references public.sessions (code) on delete cascade,
  position            text check (position in
                        ('near_baseline', 'far_baseline', 'left_sideline', 'right_sideline')),
  mime_type           text not null default 'video/webm',
  start_wall_clock_ms double precision not null default 0,
  duration_ms         double precision not null default 0,
  size_bytes          bigint not null default 0,
  transfer_state      text not null default 'pending'
                        check (transfer_state in ('pending', 'sending', 'ready', 'failed')),
  progress_pct        integer not null default 0,
  sync_offset_ms      double precision not null default 0,
  error               text,
  storage_path        text,
  storage_url         text,
  -- Per-route transfer timings. This is the upload analysis.
  timings             jsonb,
  primary key (challenge_id, camera_id)
);

--------------------------------------------------------------------- expiry --

-- A session is usable for 12 hours: long enough for any tournament day, short
-- enough that a leaked code does not stay live forever. Enforced in the RLS
-- policies below rather than by a cleanup job, so an expired session stops
-- working immediately whether or not anything has swept it up.
create or replace function public.session_is_live(p_code text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.sessions s
    where s.code = p_code
      and s.created_at > now() - interval '12 hours'
  );
$$;

-- Looking a session up by code, without granting the ability to list them all.
-- The client uses this instead of selecting from `sessions` directly.
create or replace function public.get_session(p_code text)
returns public.sessions
language sql
stable
security definer
set search_path = public
as $$
  select s.* from public.sessions s
  where s.code = p_code
    and s.created_at > now() - interval '12 hours';
$$;

grant execute on function public.get_session(text) to anon;
grant execute on function public.session_is_live(text) to anon;

------------------------------------------------------------------------ RLS --

alter table public.sessions   enable row level security;
alter table public.challenges enable row level security;
alter table public.clips      enable row level security;

drop policy if exists sessions_select on public.sessions;
drop policy if exists sessions_insert on public.sessions;
drop policy if exists sessions_update on public.sessions;
drop policy if exists challenges_all  on public.challenges;
drop policy if exists clips_all       on public.clips;

-- Realtime needs a SELECT policy on the table to deliver change events, so
-- sessions are readable. See the README: unlike the Firestore version this does
-- NOT stop someone enumerating active codes. Acceptable for a 90-minute pilot
-- with no personal data; add Supabase Auth before anything longer.
create policy sessions_select on public.sessions
  for select to anon
  using (created_at > now() - interval '12 hours');

create policy sessions_insert on public.sessions
  for insert to anon
  with check (active = true);

create policy sessions_update on public.sessions
  for update to anon
  using (created_at > now() - interval '12 hours')
  with check (created_at > now() - interval '12 hours');

-- No delete policy anywhere: nothing the client can do removes a session.

create policy challenges_all on public.challenges
  for all to anon
  using (public.session_is_live(session_code))
  with check (public.session_is_live(session_code));

create policy clips_all on public.clips
  for all to anon
  using (public.session_is_live(session_code))
  with check (public.session_is_live(session_code));

------------------------------------------------------------------- realtime --

-- Change events are not delivered unless the table is in this publication.
-- Forgetting this is silent: the app loads, but nothing ever updates.
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and tablename = 'sessions'
  ) then
    alter publication supabase_realtime add table public.sessions;
  end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and tablename = 'challenges'
  ) then
    alter publication supabase_realtime add table public.challenges;
  end if;
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and tablename = 'clips'
  ) then
    alter publication supabase_realtime add table public.clips;
  end if;
end
$$;

-------------------------------------------------------------------- storage --

-- Bucket for the optional Upload transport. Nothing here persists: the referee
-- deletes each object the moment the download completes, and closing a session
-- purges whatever is left. Private so objects are only reachable through the
-- API with the anon key, not by guessing a public URL.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('clips', 'clips', false, 41943040,
        array['video/mp4', 'video/webm', 'video/quicktime'])
on conflict (id) do update
  set file_size_limit    = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types,
      public             = excluded.public;

drop policy if exists clips_read   on storage.objects;
drop policy if exists clips_write  on storage.objects;
drop policy if exists clips_delete on storage.objects;

create policy clips_read on storage.objects
  for select to anon
  using (bucket_id = 'clips');

create policy clips_write on storage.objects
  for insert to anon
  with check (bucket_id = 'clips');

-- Deletion is how clips get cleaned up, so it is open to the same people who
-- can upload them.
create policy clips_delete on storage.objects
  for delete to anon
  using (bucket_id = 'clips');
