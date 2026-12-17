-- ============================================================
--  RANSOM NOTES — database setup for Supabase
--  Paste this whole file into Supabase → SQL Editor → New query,
--  then press Run. Run it once per project.
--
--  How it works: the tables are locked (row level security with
--  no open access), so nobody can read or change them directly.
--  Players only act through the functions below, which check the
--  rules: your hand is private, notes stay hidden until voting,
--  votes stay hidden until results, and only the host moves the
--  game on. The one thing players may read directly is their own
--  room's row, so Realtime can tell them when something changed.
-- ============================================================


-- ---------- Tables ----------

create table if not exists rooms (
  code          text primary key,
  host_id       uuid not null,
  phase         text not null default 'lobby',   -- lobby, writing, voting, results, gameover
  round         int  not null default 0,         -- never resets, so old rounds never mix in
  game_round    int  not null default 0,         -- "Round 3" shown on screen; resets each game
  prompt        text not null default '',
  deadline      timestamptz,
  version       int  not null default 0,         -- bumped on every change, to wake up Realtime
  created_at    timestamptz not null default now()
);

create table if not exists players (
  room_code    text references rooms (code) on delete cascade,
  user_id      uuid not null,
  name         text not null,
  score        int  not null default 0,
  sent_round   int  not null default 0,          -- last round they sent a note in
  voted_round  int  not null default 0,          -- last round they voted in
  joined_at    timestamptz not null default now(),
  primary key (room_code, user_id)
);

create table if not exists hands (
  room_code  text references rooms (code) on delete cascade,
  user_id    uuid not null,
  round      int  not null,
  hand       jsonb not null default '[]',
  answer     jsonb not null default '[]',
  primary key (room_code, user_id)
);

create table if not exists notes (
  id         bigint generated always as identity primary key,
  room_code  text references rooms (code) on delete cascade,
  round      int  not null,
  user_id    uuid not null,
  words      jsonb not null,
  unique (room_code, round, user_id)
);

create table if not exists votes (
  room_code  text references rooms (code) on delete cascade,
  round      int  not null,
  voter_id   uuid not null,
  note_id    bigint not null references notes (id) on delete cascade,
  primary key (room_code, round, voter_id)
);

-- Added later: family friendly mode. (Safe to run on an existing database.)
alter table rooms add column if not exists clean boolean not null default false;

alter table rooms   enable row level security;
alter table players enable row level security;
alter table hands   enable row level security;
alter table notes   enable row level security;
alter table votes   enable row level security;


-- ---------- Small helpers ----------

create or replace function is_member(p_code text) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from players where room_code = p_code and user_id = auth.uid());
$$;

drop policy if exists "members can see their room" on rooms;
create policy "members can see their room" on rooms
  for select to authenticated using (is_member(code));

-- Let Realtime send room changes to the players in that room.
do $$ begin
  alter publication supabase_realtime add table rooms;
exception when duplicate_object then null; end $$;

-- Loads the room and checks the caller is in it (and is the host, if asked).
create or replace function load_room(p_code text, p_host_only boolean default false) returns rooms
language plpgsql security definer set search_path = public as $$
declare r rooms;
begin
  select * into r from rooms where code = p_code for update;
  if r is null then raise exception 'That room has closed.'; end if;
  if not is_member(p_code) then raise exception 'You''re not in that room.'; end if;
  if p_host_only and r.host_id <> auth.uid() then raise exception 'Only the host can do that.'; end if;
  return r;
end $$;


-- ---------- Joining and leaving ----------

create or replace function create_room(p_code text, p_name text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null then raise exception 'Not signed in.'; end if;
  delete from rooms where created_at < now() - interval '2 days';   -- tidy up old rooms
  if exists (select 1 from rooms where code = p_code) then
    raise exception 'Clash of room codes. Just press it again.';
  end if;
  insert into rooms (code, host_id) values (p_code, auth.uid());
  insert into players (room_code, user_id, name) values (p_code, auth.uid(), left(trim(p_name), 16));
end $$;

create or replace function join_room(p_code text, p_name text) returns void
language plpgsql security definer set search_path = public as $$
declare r rooms;
begin
  if auth.uid() is null then raise exception 'Not signed in.'; end if;
  select * into r from rooms where code = p_code for update;
  if r is null then raise exception 'Can''t find room %. Double-check the letters.', p_code; end if;
  if is_member(p_code) then
    update players set name = left(trim(p_name), 16) where room_code = p_code and user_id = auth.uid();
  else
    if r.phase <> 'lobby' then raise exception 'That game''s already started. Ask them to let you in next game.'; end if;
    if (select count(*) from players where room_code = p_code) >= 6 then raise exception 'That room''s full (6 max).'; end if;
    insert into players (room_code, user_id, name) values (p_code, auth.uid(), left(trim(p_name), 16));
  end if;
  update rooms set version = version + 1 where code = p_code;
end $$;

create or replace function leave_room(p_code text) returns void
language plpgsql security definer set search_path = public as $$
declare r rooms; next_host uuid;
begin
  r := load_room(p_code);
  delete from players where room_code = p_code and user_id = auth.uid();
  delete from hands   where room_code = p_code and user_id = auth.uid();
  select user_id into next_host from players where room_code = p_code order by joined_at limit 1;
  if next_host is null then
    delete from rooms where code = p_code;               -- last one out turns off the lights
  else
    update rooms set version = version + 1,
      host_id = case when host_id = auth.uid() then next_host else host_id end
    where code = p_code;
  end if;
end $$;

create or replace function kick_player(p_code text, p_user uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform load_room(p_code, true);
  delete from players where room_code = p_code and user_id = p_user and user_id <> auth.uid();
  delete from hands   where room_code = p_code and user_id = p_user and user_id <> auth.uid();
  update rooms set version = version + 1 where code = p_code;
end $$;

create or replace function make_host(p_code text, p_user uuid) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform load_room(p_code, true);
  if not exists (select 1 from players where room_code = p_code and user_id = p_user) then
    raise exception 'They''re not in this room.';
  end if;
  update rooms set host_id = p_user, version = version + 1 where code = p_code;
end $$;

-- Anyone in the room can grab host controls (the game only offers this
-- button when the host has disappeared).
create or replace function take_host(p_code text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform load_room(p_code);
  update rooms set host_id = auth.uid(), version = version + 1 where code = p_code;
end $$;


-- ---------- Playing ----------

create or replace function start_round(p_code text, p_prompt text, p_seconds int) returns void
language plpgsql security definer set search_path = public as $$
declare r rooms;
begin
  r := load_room(p_code, true);
  if r.phase not in ('lobby', 'results') then raise exception 'A round is already going.'; end if;
  if (select count(*) from players where room_code = p_code) < 2 then raise exception 'You need at least 2 players.'; end if;
  update rooms set
    phase = 'writing', round = round + 1, game_round = game_round + 1,
    prompt = p_prompt, deadline = now() + make_interval(secs => p_seconds), version = version + 1
  where code = p_code;
end $$;

-- Saves my word pile and half-written note (only I can ever read it back).
create or replace function save_hand(p_code text, p_round int, p_hand jsonb, p_answer jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not is_member(p_code) then raise exception 'You''re not in that room.'; end if;
  insert into hands (room_code, user_id, round, hand, answer)
  values (p_code, auth.uid(), p_round, p_hand, p_answer)
  on conflict (room_code, user_id) do update set round = excluded.round, hand = excluded.hand, answer = excluded.answer;
end $$;

create or replace function send_note(p_code text, p_words jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare r rooms;
begin
  r := load_room(p_code);
  if r.phase <> 'writing' then raise exception 'Too late, the notes are already up.'; end if;
  if jsonb_typeof(p_words) <> 'array' or jsonb_array_length(p_words) = 0 then raise exception 'Pick at least one word first.'; end if;
  insert into notes (room_code, round, user_id, words) values (p_code, r.round, auth.uid(), p_words)
  on conflict do nothing;
  update players set sent_round = r.round where room_code = p_code and user_id = auth.uid();
  update rooms set version = version + 1 where code = p_code;
end $$;

create or replace function cast_vote(p_code text, p_note bigint) returns void
language plpgsql security definer set search_path = public as $$
declare r rooms; author uuid; note_count int;
begin
  r := load_room(p_code);
  if r.phase <> 'voting' then raise exception 'Voting has closed.'; end if;
  select user_id into author from notes where id = p_note and room_code = p_code and round = r.round;
  if author is null then raise exception 'That note isn''t in this round.'; end if;
  select count(*) into note_count from notes where room_code = p_code and round = r.round;
  if author = auth.uid() and note_count >= 3 then raise exception 'Nice try. You can''t vote for your own.'; end if;
  insert into votes (room_code, round, voter_id, note_id) values (p_code, r.round, auth.uid(), p_note)
  on conflict do nothing;
  update players set voted_round = r.round where room_code = p_code and user_id = auth.uid();
  update rooms set version = version + 1 where code = p_code;
end $$;

-- The host's browser calls this to move on: writing → voting → results.
-- p_from stops it happening twice if the host's browser asks twice.
-- Moving to results also adds up the points: every note with the most
-- votes earns its writer a point. First to 5 wins.
create or replace function advance(p_code text, p_from text, p_seconds int default 45) returns void
language plpgsql security definer set search_path = public as $$
declare r rooms; top int;
begin
  r := load_room(p_code, true);
  if r.phase <> p_from then return; end if;

  if r.phase = 'writing' then
    update rooms set phase = 'voting', deadline = now() + make_interval(secs => p_seconds), version = version + 1
    where code = p_code;

  elsif r.phase = 'voting' then
    select max(c) into top from (
      select count(*) as c from votes where room_code = p_code and round = r.round group by note_id
    ) t;
    update players p set score = score + 1
    from notes n
    where n.room_code = p_code and n.round = r.round and p.room_code = p_code and p.user_id = n.user_id
      and (select count(*) from votes v where v.note_id = n.id) = top;
    update rooms set version = version + 1, deadline = null,
      phase = case when exists (select 1 from players where room_code = p_code and score >= 5) then 'gameover' else 'results' end
    where code = p_code;
  end if;
end $$;

-- Family friendly on/off. Host only, and only between games.
create or replace function set_clean(p_code text, p_on boolean) returns void
language plpgsql security definer set search_path = public as $$
declare r rooms;
begin
  r := load_room(p_code, true);
  if r.phase <> 'lobby' then raise exception 'You can only change that before the game starts.'; end if;
  update rooms set clean = p_on, version = version + 1 where code = p_code;
end $$;

create or replace function new_game(p_code text) returns void
language plpgsql security definer set search_path = public as $$
begin
  perform load_room(p_code, true);
  update players set score = 0 where room_code = p_code;
  update rooms set phase = 'lobby', game_round = 0, prompt = '', deadline = null, version = version + 1
  where code = p_code;
end $$;


-- ---------- Reading the game ----------

-- Everything one player is allowed to see, in one go.
create or replace function get_state(p_code text) returns json
language plpgsql security definer set search_path = public as $$
declare r rooms; reveal boolean;
begin
  select * into r from rooms where code = p_code;
  if r is null then raise exception 'That room has closed.'; end if;
  if not is_member(p_code) then raise exception 'You were removed from the room.'; end if;
  reveal := r.phase in ('results', 'gameover');

  return json_build_object(
    'now', now(),
    'room', json_build_object('code', r.code, 'host', r.host_id, 'phase', r.phase, 'round', r.round,
                              'gameRound', r.game_round, 'prompt', r.prompt, 'deadline', r.deadline,
                              'clean', r.clean),
    'players', (
      select coalesce(json_agg(json_build_object(
        'id', user_id, 'name', name, 'score', score,
        'sent', sent_round = r.round, 'voted', voted_round = r.round
      ) order by joined_at), '[]') from players where room_code = p_code),
    'hand', (
      select json_build_object('round', round, 'hand', hand, 'answer', answer)
      from hands where room_code = p_code and user_id = auth.uid()),
    -- Notes only appear once voting starts; who wrote them only at results.
    'notes', case when r.phase in ('voting', 'results', 'gameover') then (
      select coalesce(json_agg(json_build_object(
        'id', n.id, 'words', n.words, 'mine', n.user_id = auth.uid(),
        'author', case when reveal then n.user_id end,
        'votes',  case when reveal then (select count(*) from votes v where v.note_id = n.id) end
      ) order by md5(n.id::text || p_code)), '[]')     -- a fixed shuffle, same for everyone
      from notes n where n.room_code = p_code and n.round = r.round)
      else '[]' end,
    'myVote', (select note_id from votes where room_code = p_code and round = r.round and voter_id = auth.uid())
  );
end $$;


-- ---------- Who may call what ----------
-- Only signed-in players (anonymous sign-in counts) can use the game functions.

do $$
declare f text;
begin
  foreach f in array array[
    'is_member(text)', 'create_room(text, text)', 'join_room(text, text)',
    'leave_room(text)', 'kick_player(text, uuid)', 'make_host(text, uuid)', 'take_host(text)',
    'start_round(text, text, int)', 'save_hand(text, int, jsonb, jsonb)', 'send_note(text, jsonb)',
    'cast_vote(text, bigint)', 'advance(text, text, int)', 'set_clean(text, boolean)', 'new_game(text)', 'get_state(text)'
  ] loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
  -- load_room is only used inside the functions above, never called directly.
  revoke execute on function load_room(text, boolean) from public, anon, authenticated;
end $$;
