-- Visitor reports ("How did it go for you?").
-- Paste into the Supabase SQL editor and run. Safe to re-run: it only
-- creates what's missing and replaces the policies, grants and trigger.
--
-- Design: browsers talk to this table directly with the public key, so the
-- rules below are the security boundary.
--   * No free text: every column is a fixed choice, a bounded number, or
--     one of the built-in pen names.
--   * Visitors sign in anonymously; a device can only add, edit (price and
--     standing-room answers only) or delete its own reports.
--   * Who submitted a report (user_id) and when (created_at) are set by the
--     database and never readable or writable from the browser.
--   * At most 10 reports per device per hour.

create table if not exists public.reports (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  show_slug text not null check (show_slug ~ '^[a-z0-9-]{1,200}$'),
  method text not null check (method in ('rush', 'standing_room', 'lottery', 'promo')),
  got_ticket boolean not null,
  price_paid numeric(7, 2) check (price_paid between 0 and 1000),
  standing_room_available boolean,
  shared_by text not null check (shared_by in (
    'Matinee Mavis', 'Balcony Bartholomew', 'Understudy Ursula', 'Encore Eugene',
    'Mezzanine Marguerite', 'Overture Otis', 'Curtain Call Clementine', 'Footlight Felix',
    'Intermission Ida', 'Spotlight Sylvester', 'Marquee Margot', 'Rush Line Rosalind',
    'Standing Room Stanley', 'Box Office Beatrix', 'Stage Door Dorothea', 'Playbill Penelope',
    'Ghost Light Gideon', 'Half Hour Hazel', 'Callback Cordelia', 'Downstage Delphine',
    'Upstage Ulysses', 'Jazz Hands Jasper', 'Prop Table Prudence', 'Places Please Percival'
  )),
  created_at timestamptz not null default now(),
  -- A price only makes sense if they got a ticket.
  constraint price_needs_ticket check (got_ticket or price_paid is null),
  -- The standing-room question isn't asked when standing room is the method.
  constraint no_sro_answer_for_sro check (method <> 'standing_room' or standing_room_available is null)
);

create index if not exists reports_show_slug_created_at_idx
  on public.reports (show_slug, created_at desc);

-- ---------- v2: promo method + optional follow-up answers ----------
-- All new columns are optional. Reports made before this change keep NULL
-- in them (performance_date is deliberately NOT backfilled: it would be a
-- guess), and only new rows get the performance_date default.
alter table public.reports
  add column if not exists performance_date date,
  add column if not exists minutes_before_curtain smallint
    check (minutes_before_curtain between 0 and 600),
  add column if not exists wait_minutes smallint
    check (wait_minutes between 0 and 480),
  -- which structured rule (data/access.json) the report was started from, if any
  add column if not exists rule_id text
    check (rule_id ~ '^[a-z0-9-]{1,80}$');

alter table public.reports alter column performance_date
  set default ((now() at time zone 'America/New_York')::date);

-- The original inline check was auto-named reports_method_check.
alter table public.reports drop constraint if exists reports_method_check;
alter table public.reports add constraint reports_method_check
  check (method in ('rush', 'standing_room', 'lottery', 'promo'));

-- A lottery has no line to arrive at or wait in.
alter table public.reports drop constraint if exists lottery_no_line;
alter table public.reports add constraint lottery_no_line
  check (method <> 'lottery' or (minutes_before_curtain is null and wait_minutes is null));

alter table public.reports enable row level security;

-- ---------- Row level security ----------
drop policy if exists "Anyone can read reports" on public.reports;
create policy "Anyone can read reports"
  on public.reports for select
  to anon, authenticated
  using (true);

drop policy if exists "Signed-in devices add their own reports" on public.reports;
create policy "Signed-in devices add their own reports"
  on public.reports for insert
  to authenticated
  with check (user_id = (select auth.uid()));

drop policy if exists "Devices edit their own reports" on public.reports;
create policy "Devices edit their own reports"
  on public.reports for update
  to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

drop policy if exists "Devices delete their own reports" on public.reports;
create policy "Devices delete their own reports"
  on public.reports for delete
  to authenticated
  using (user_id = (select auth.uid()));

-- ---------- Column-level access ----------
-- Explicit, since new tables aren't exposed to the Data API automatically.
revoke all on public.reports from anon, authenticated;
grant select (id, show_slug, method, got_ticket, price_paid, standing_room_available, shared_by, created_at,
              performance_date, minutes_before_curtain, wait_minutes, rule_id)
  on public.reports to anon, authenticated;
grant insert (show_slug, method, got_ticket, price_paid, standing_room_available, shared_by,
              performance_date, rule_id)
  on public.reports to authenticated;
grant update (price_paid, standing_room_available,
              performance_date, minutes_before_curtain, wait_minutes)
  on public.reports to authenticated;
grant delete on public.reports to authenticated;

-- ---------- Rate limit: 10 reports per device per hour ----------
-- security definer so it can count by user_id, which visitors can't read.
create or replace function public.reports_rate_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (
    select count(*) from public.reports
    where user_id = new.user_id
      and created_at > now() - interval '1 hour'
  ) >= 10 then
    raise exception 'Too many reports from this device. Please try again later.'
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

revoke execute on function public.reports_rate_limit() from public, anon, authenticated;

drop trigger if exists reports_rate_limit on public.reports;
create trigger reports_rate_limit
  before insert on public.reports
  for each row execute function public.reports_rate_limit();

-- ---------- Validation: backdating and per-show flooding ----------
-- A trigger, not a check constraint: checks can't use now().
--  * performance_date (when set or changed) must be within the last 14 days
--    and no later than tomorrow (New York time).
--  * At most 3 reports per device per show per day.
-- Uses errcode P0001 like the hourly limit; the app shows its generic
-- "shared a lot" message for both.
create or replace function public.reports_validate()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  today_ny date := (now() at time zone 'America/New_York')::date;
begin
  if new.performance_date is not null
     and (tg_op = 'INSERT' or new.performance_date is distinct from old.performance_date)
     and (new.performance_date < today_ny - 14 or new.performance_date > today_ny + 1) then
    raise exception 'performance_date must be within the last 14 days.'
      using errcode = '22023';
  end if;

  if tg_op = 'INSERT' and (
    select count(*) from public.reports
    where user_id = new.user_id
      and show_slug = new.show_slug
      and created_at > now() - interval '1 day'
  ) >= 3 then
    raise exception 'Too many reports for this show from this device today.'
      using errcode = 'P0001';
  end if;
  return new;
end;
$$;

revoke execute on function public.reports_validate() from public, anon, authenticated;

drop trigger if exists reports_validate on public.reports;
create trigger reports_validate
  before insert or update on public.reports
  for each row execute function public.reports_validate();

-- ---------- Aggregates: report_stats(window days) ----------
-- Security definer because it de-duplicates by device (user_id), which
-- visitors can't read; it returns aggregates only. One row per show +
-- method, every figure with its own count, so the app can apply its
-- display thresholds (REPORT_CONFIG in the app) and never show a number
-- without "based on N reports".
--  * Window: last p_days days (default 180, clamped to 30..365).
--  * De-duplicated: one report per device per show + method + performance
--    day (the newest), so repeated taps can't over-count.
--  * Waits over 300 minutes are left out of the wait figures (the table
--    already caps entries at 480); medians are robust to the rest.
create or replace function public.report_stats(p_days int default 180)
returns table (
  show_slug text,
  method text,
  n_reports int,
  n_got int,
  success_rate numeric,
  n_wait int,
  median_wait_min numeric,
  wait_p25 numeric,
  wait_p75 numeric,
  n_arrival int,
  median_min_before_curtain numeric,
  window_days int,
  newest_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  with win as (
    select least(greatest(coalesce(p_days, 180), 30), 365) as days
  ),
  recent as (
    select distinct on (r.user_id, r.show_slug, r.method,
                        coalesce(r.performance_date, (r.created_at at time zone 'America/New_York')::date))
           r.show_slug, r.method, r.got_ticket, r.wait_minutes,
           r.minutes_before_curtain, r.created_at
    from public.reports r, win
    where r.created_at > now() - make_interval(days => win.days)
    order by r.user_id, r.show_slug, r.method,
             coalesce(r.performance_date, (r.created_at at time zone 'America/New_York')::date),
             r.created_at desc
  )
  select
    rc.show_slug,
    rc.method,
    count(*)::int,
    (count(*) filter (where rc.got_ticket))::int,
    round(avg(rc.got_ticket::int)::numeric, 3),
    (count(rc.wait_minutes) filter (where rc.wait_minutes <= 300))::int,
    (percentile_cont(0.5) within group (order by rc.wait_minutes) filter (where rc.wait_minutes <= 300))::numeric,
    (percentile_cont(0.25) within group (order by rc.wait_minutes) filter (where rc.wait_minutes <= 300))::numeric,
    (percentile_cont(0.75) within group (order by rc.wait_minutes) filter (where rc.wait_minutes <= 300))::numeric,
    count(rc.minutes_before_curtain)::int,
    (percentile_cont(0.5) within group (order by rc.minutes_before_curtain))::numeric,
    (select days from win)::int,
    max(rc.created_at)
  from recent rc
  group by rc.show_slug, rc.method;
$$;

revoke execute on function public.report_stats(int) from public;
grant execute on function public.report_stats(int) to anon, authenticated;

-- Make the Data API pick up the new table and grants right away.
notify pgrst, 'reload schema';
