-- Attendance regularisation + direct HR attendance correction.
-- Run AFTER schema.sql, saas.sql and perf.sql (Supabase → SQL Editor → paste all of this file → Run). Safe to re-run.
-- Additive only: new tables, new nullable / defaulted columns, widened check constraints. No existing row is changed.
--
--  * settings.timezone                — the organization's time zone for regularisation deadlines (default India).
--  * regularisation_policies          — the monthly cutoff day, append-only. A change applies from the NEXT cycle,
--                                       so a cycle that already closed is never reopened and the open one keeps its deadline.
--  * regularisation_requests          — employee requests (pending / approved / rejected / withdrawn).
--  * attendance_corrections           — immutable history of every request action and every attendance correction,
--                                       with the original, requested and final values (rows can never be changed).
--  * attendance_punches.corrected_*   — the day was corrected by HR: the automatic jobs leave it alone.
--  * reg_submit / reg_transition / apply_attendance_correction — each change happens in ONE transaction, with row locks,
--    so a request is never approved twice and attendance is never half-updated. Server (service role) only.

begin;

------------------------------------------------------------------------------
-- Organization time zone (regularisation deadlines are 11:59 PM on the cutoff day, in this zone)
------------------------------------------------------------------------------
alter table public.settings add column if not exists timezone text not null default 'Asia/Kolkata';

------------------------------------------------------------------------------
-- Immutable rows: no UPDATE / DELETE, except the database's own cascades (deleting the employee or organization,
-- or a login being removed: "on delete set null"), which run one trigger level deeper.
------------------------------------------------------------------------------
create or replace function public.forbid_change() returns trigger
language plpgsql as $$
begin
  if pg_trigger_depth() > 1 then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;
  raise exception '% rows are permanent and cannot be changed or deleted', tg_table_name using errcode = 'P0001';
end $$;

------------------------------------------------------------------------------
-- Cutoff policy (Company & Rules → Attendance Regularisation Policy)
------------------------------------------------------------------------------
create table if not exists public.regularisation_policies (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  cutoff_day int not null check (cutoff_day between 1 and 31),
  -- the first cycle (named by the month it ends in) that uses this cutoff day
  effective_month date not null check (effective_month = date_trunc('month', effective_month)::date),
  created_by uuid references public.profiles (id) on delete set null,
  created_by_name text,
  created_at timestamptz not null default now()
);
create index if not exists regularisation_policies_org_idx on public.regularisation_policies (org_id, effective_month, created_at);
drop trigger if exists regularisation_policies_immutable on public.regularisation_policies;
create trigger regularisation_policies_immutable before update or delete on public.regularisation_policies
  for each row execute function public.forbid_change();
alter table public.regularisation_policies enable row level security;
drop policy if exists regularisation_policies_read on public.regularisation_policies;
create policy regularisation_policies_read on public.regularisation_policies for select to authenticated
  using (org_id = (select public.current_org_id()) and (select public.can_read()));

------------------------------------------------------------------------------
-- Requests
------------------------------------------------------------------------------
create table if not exists public.regularisation_requests (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  employee_id uuid not null references public.employees (id) on delete cascade,
  day date not null,
  type text not null check (type in ('missing_in', 'missing_out', 'wrong_in', 'wrong_out', 'missing_day', 'other')),
  -- what the attendance showed when the request was made
  orig_in_at timestamptz,
  orig_out_at timestamptz,
  orig_code text,
  -- what the employee asks for (null = keep the existing value)
  req_in_at timestamptz,
  req_out_at timestamptz,
  reason text not null check (length(btrim(reason)) between 5 and 1000),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected', 'withdrawn')),
  -- the cycle the date belonged to when submitted: employees may change the request until 11:59 PM on cycle_end
  cycle_start date not null,
  cycle_end date not null,
  -- what HR approved (may differ from the request: modified = true)
  final_in_at timestamptz,
  final_out_at timestamptz,
  final_code text,
  modified boolean not null default false,
  hr_remarks text,
  decided_by uuid references public.profiles (id) on delete set null,
  decided_by_name text,
  decided_at timestamptz,
  created_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint regularisation_cycle check (cycle_start <= day and day <= cycle_end)
);
-- one pending request per employee per day (duplicates and conflicting requests are refused by the database)
create unique index if not exists regularisation_one_pending on public.regularisation_requests (employee_id, day) where status = 'pending';
create index if not exists regularisation_org_status_idx on public.regularisation_requests (org_id, status, created_at desc);
create index if not exists regularisation_org_day_idx on public.regularisation_requests (org_id, day desc);
create index if not exists regularisation_org_cycle_idx on public.regularisation_requests (org_id, cycle_end);
create index if not exists regularisation_emp_idx on public.regularisation_requests (employee_id, created_at desc);
drop trigger if exists regularisation_requests_org on public.regularisation_requests;
create trigger regularisation_requests_org before insert or update on public.regularisation_requests
  for each row execute function public.set_org_id('employee');
alter table public.regularisation_requests enable row level security;
-- HR staff may read; every write goes through the server (which checks the cutoff and the role)
drop policy if exists regularisation_requests_read on public.regularisation_requests;
create policy regularisation_requests_read on public.regularisation_requests for select to authenticated
  using (org_id = (select public.current_org_id()) and (select public.can_read()));

------------------------------------------------------------------------------
-- History: every request action and every correction, permanent
------------------------------------------------------------------------------
create table if not exists public.attendance_corrections (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations (id) on delete cascade,
  employee_id uuid not null references public.employees (id) on delete cascade,
  day date not null,
  source text not null check (source in ('hr_direct', 'regularisation')),
  action text not null check (action in ('submitted', 'edited', 'withdrawn', 'approved', 'modified', 'rejected', 'superseded', 'corrected')),
  request_id uuid references public.regularisation_requests (id) on delete set null,
  -- {in_at, out_at, in_status, out_missed, code, punch: <the whole original row>}
  before jsonb,
  -- {type, in_at, out_at}
  requested jsonb,
  -- {in_at, out_at, in_status, out_missed, code}
  after jsonb,
  reason text,
  remarks text,
  actor_id uuid references public.profiles (id) on delete set null,
  actor_name text,
  actor_role text,
  created_at timestamptz not null default now()
);
create index if not exists attendance_corrections_org_idx on public.attendance_corrections (org_id, created_at desc);
create index if not exists attendance_corrections_emp_day_idx on public.attendance_corrections (employee_id, day desc, created_at desc);
create index if not exists attendance_corrections_request_idx on public.attendance_corrections (request_id);
drop trigger if exists attendance_corrections_org on public.attendance_corrections;
create trigger attendance_corrections_org before insert on public.attendance_corrections
  for each row execute function public.set_org_id('employee');
drop trigger if exists attendance_corrections_immutable on public.attendance_corrections;
create trigger attendance_corrections_immutable before update or delete on public.attendance_corrections
  for each row execute function public.forbid_change();
alter table public.attendance_corrections enable row level security;
drop policy if exists attendance_corrections_read on public.attendance_corrections;
create policy attendance_corrections_read on public.attendance_corrections for select to authenticated
  using (org_id = (select public.current_org_id()) and (select public.can_read()));

------------------------------------------------------------------------------
-- Punches: corrected by HR (the automatic jobs leave such a day alone); HR-entered times have source 'hr'
------------------------------------------------------------------------------
alter table public.attendance_punches add column if not exists corrected_at timestamptz;
alter table public.attendance_punches add column if not exists corrected_by uuid references public.profiles (id) on delete set null;
alter table public.attendance_punches drop constraint if exists attendance_punches_in_source_check;
alter table public.attendance_punches add constraint attendance_punches_in_source_check check (in_source in ('app', 'web', 'hr'));
alter table public.attendance_punches drop constraint if exists attendance_punches_out_source_check;
alter table public.attendance_punches add constraint attendance_punches_out_source_check check (out_source in ('app', 'web', 'hr'));

------------------------------------------------------------------------------
-- Deadline reminders already sent (one per organization per cycle). Server only.
------------------------------------------------------------------------------
create table if not exists public.regularisation_reminders (
  org_id uuid not null references public.organizations (id) on delete cascade,
  cycle_end date not null,
  sent_at timestamptz not null default now(),
  primary key (org_id, cycle_end)
);
alter table public.regularisation_reminders enable row level security;

------------------------------------------------------------------------------
-- Transactions (server only). Errors are raised as 'reg:<code>' so the server can explain them.
------------------------------------------------------------------------------

-- Today in the organization's time zone, from the database clock (never the device's).
create or replace function public.org_today(tz text) returns date
language sql stable as $$ select (now() at time zone coalesce(nullif(tz, ''), 'Asia/Kolkata'))::date $$;

-- An employee submits a request. The cycle must still be open by the database clock.
create or replace function public.reg_submit(p jsonb) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  rid uuid;
  emp uuid := (p->>'employee_id')::uuid;
begin
  if not exists (select 1 from public.employees where id = emp and org_id = (p->>'org_id')::uuid and archived_at is null) then
    raise exception 'reg:not_found';
  end if;
  if (p->>'cycle_end')::date < public.org_today(p->>'tz') then raise exception 'reg:closed'; end if;
  if (p->>'day')::date > public.org_today(p->>'tz') then raise exception 'reg:future'; end if;
  insert into public.regularisation_requests (employee_id, day, type, orig_in_at, orig_out_at, orig_code, req_in_at, req_out_at,
    reason, cycle_start, cycle_end, created_by)
  values (emp, (p->>'day')::date, p->>'type', (p->>'orig_in_at')::timestamptz, (p->>'orig_out_at')::timestamptz, p->>'orig_code',
    (p->>'req_in_at')::timestamptz, (p->>'req_out_at')::timestamptz, p->>'reason', (p->>'cycle_start')::date, (p->>'cycle_end')::date,
    (p->>'actor_id')::uuid)
  returning id into rid;
  insert into public.attendance_corrections (employee_id, day, source, action, request_id, before, requested, reason, actor_id, actor_name, actor_role)
  values (emp, (p->>'day')::date, 'regularisation', 'submitted', rid, p->'before', p->'requested', p->>'reason',
    (p->>'actor_id')::uuid, p->>'actor_name', p->>'actor_role');
  return rid;
end $$;

-- edited / withdrawn (employee, only while the request's cycle is open) and rejected (HR, any time).
create or replace function public.reg_transition(p jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare
  r public.regularisation_requests;
  act text := p->>'action';
begin
  select * into r from public.regularisation_requests where id = (p->>'id')::uuid and org_id = (p->>'org_id')::uuid for update;
  if not found then raise exception 'reg:not_found'; end if;
  if p ? 'employee_id' and r.employee_id <> (p->>'employee_id')::uuid then raise exception 'reg:not_found'; end if;
  if r.status <> 'pending' then raise exception 'reg:not_pending'; end if;
  if act in ('edited', 'withdrawn') then
    if r.cycle_end < public.org_today(p->>'tz') then raise exception 'reg:closed'; end if;
  end if;

  if act = 'edited' then
    update public.regularisation_requests set type = p->>'type', req_in_at = (p->>'req_in_at')::timestamptz,
      req_out_at = (p->>'req_out_at')::timestamptz, reason = p->>'reason', updated_at = now() where id = r.id;
  elsif act = 'withdrawn' then
    update public.regularisation_requests set status = 'withdrawn', updated_at = now() where id = r.id;
  elsif act = 'rejected' then
    if length(btrim(coalesce(p->>'remarks', ''))) < 3 then raise exception 'reg:remarks_required'; end if;
    update public.regularisation_requests set status = 'rejected', hr_remarks = p->>'remarks', decided_by = (p->>'actor_id')::uuid,
      decided_by_name = p->>'actor_name', decided_at = now(), updated_at = now() where id = r.id;
  else
    raise exception 'reg:bad_action';
  end if;

  insert into public.attendance_corrections (employee_id, day, source, action, request_id, before, requested, reason, remarks, actor_id, actor_name, actor_role)
  values (r.employee_id, r.day, 'regularisation', act, r.id,
    jsonb_build_object('in_at', r.orig_in_at, 'out_at', r.orig_out_at, 'code', r.orig_code),
    coalesce(p->'requested', jsonb_build_object('type', r.type, 'in_at', r.req_in_at, 'out_at', r.req_out_at)),
    coalesce(p->>'reason', r.reason), p->>'remarks', (p->>'actor_id')::uuid, p->>'actor_name', p->>'actor_role');
end $$;

-- The one way attendance is corrected (HR direct correction, or approving / modifying a request). In one transaction:
-- locks the day, checks nothing changed since the server read it (else 'reg:conflict' and the server retries),
-- closes or refuses other pending requests for the day, writes the punch and the month's attendance, updates the
-- request, and records the history with the original values read inside the transaction.
create or replace function public.apply_attendance_correction(p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  emp uuid := (p->>'employee_id')::uuid;
  o uuid := (p->>'org_id')::uuid;
  d date := (p->>'day')::date;
  actor uuid := (p->>'actor_id')::uuid;
  rid uuid := nullif(p->>'request_id', '')::uuid;
  dkey text := extract(day from (p->>'day')::date)::int::text;
  r public.regularisation_requests;
  cur public.attendance_punches;
  att public.attendance;
  pend public.regularisation_requests;
  np jsonb := p->'punch';
  na jsonb := p->'attendance';
  superseded int := 0;
  before_v jsonb;
  new_in timestamptz;
  new_out timestamptz;
begin
  if not exists (select 1 from public.employees where id = emp and org_id = o) then raise exception 'reg:not_found'; end if;
  -- one correction of this employee-day at a time (approvals, direct corrections, double clicks)
  perform pg_advisory_xact_lock(hashtext('attday:' || emp::text || ':' || d::text));

  if rid is not null then
    select * into r from public.regularisation_requests where id = rid and org_id = o for update;
    if not found then raise exception 'reg:not_found'; end if;
    if r.status <> 'pending' then raise exception 'reg:not_pending'; end if;
    if r.employee_id <> emp or r.day <> d then raise exception 'reg:mismatch'; end if;
  end if;

  select * into cur from public.attendance_punches where employee_id = emp and day = d for update;
  if (cur.id is null) <> (p->'expect'->>'punch_id' is null)
     or cur.id is distinct from nullif(p->'expect'->>'punch_id', '')::uuid
     or cur.in_at is distinct from (p->'expect'->>'in_at')::timestamptz
     or cur.out_at is distinct from (p->'expect'->>'out_at')::timestamptz
     or coalesce(cur.out_missed, false) is distinct from coalesce((p->'expect'->>'out_missed')::boolean, false) then
    raise exception 'reg:conflict';
  end if;
  select * into att from public.attendance where employee_id = emp and month = date_trunc('month', d)::date for update;
  if att.updated_at is distinct from (p->'expect'->>'att_updated_at')::timestamptz then raise exception 'reg:conflict'; end if;
  if att.id is not null and att.daily is null and na is not null and jsonb_typeof(na) = 'object' then
    raise exception 'reg:totals_only';
  end if;

  before_v := jsonb_build_object('in_at', cur.in_at, 'out_at', cur.out_at, 'in_status', cur.in_status, 'out_missed', cur.out_missed,
    'code', att.daily->>dkey, 'punch', case when cur.id is null then null else to_jsonb(cur) end);

  if np is not null and jsonb_typeof(np) <> 'null' then
    new_in := (np->>'in_at')::timestamptz;
    new_out := (np->>'out_at')::timestamptz;
  end if;

  -- other pending requests for the same day: refused unless HR chose to close them. A request the correction
  -- fulfils (the corrected times are the requested ones) is approved; any other is rejected with the note.
  for pend in select * from public.regularisation_requests
      where employee_id = emp and day = d and status = 'pending' and (rid is null or id <> rid) for update loop
    if not coalesce((p->>'resolve_pending')::boolean, false) then raise exception 'reg:pending_exists'; end if;
    if new_in is not null
       and (pend.req_in_at is null or pend.req_in_at = new_in)
       and (pend.req_out_at is null or pend.req_out_at = new_out) then
      update public.regularisation_requests set status = 'approved',
        final_in_at = new_in, final_out_at = new_out, final_code = p->'after'->>'code', modified = false,
        hr_remarks = p->>'fulfil_note', decided_by = actor, decided_by_name = p->>'actor_name', decided_at = now(), updated_at = now()
      where id = pend.id;
    else
      update public.regularisation_requests set status = 'rejected', hr_remarks = p->>'supersede_note', decided_by = actor,
        decided_by_name = p->>'actor_name', decided_at = now(), updated_at = now() where id = pend.id;
    end if;
    insert into public.attendance_corrections (employee_id, day, source, action, request_id, before, requested, reason, remarks, actor_id, actor_name, actor_role)
    values (emp, d, 'regularisation', 'superseded', pend.id, before_v,
      jsonb_build_object('type', pend.type, 'in_at', pend.req_in_at, 'out_at', pend.req_out_at), pend.reason, p->>'supersede_note',
      actor, p->>'actor_name', p->>'actor_role');
    superseded := superseded + 1;
  end loop;

  -- the punch (null = no check-in that day: the row is removed; its values stay in the history)
  if np is null or jsonb_typeof(np) = 'null' then
    if cur.id is not null then delete from public.attendance_punches where id = cur.id; end if;
  else
    if new_in is null then raise exception 'reg:bad_input'; end if;
    if new_out is not null and new_out <= new_in then raise exception 'reg:bad_input'; end if;
    if cur.id is null then
      insert into public.attendance_punches (employee_id, day, in_at, out_at, in_status, out_missed, in_source, out_source,
        created_by, corrected_at, corrected_by)
      values (emp, d, new_in, new_out, np->>'in_status', coalesce((np->>'out_missed')::boolean, false), 'hr',
        case when new_out is null then null else 'hr' end, actor, now(), actor);
    else
      update public.attendance_punches set
        in_at = new_in,
        out_at = new_out,
        in_status = np->>'in_status',
        out_missed = coalesce((np->>'out_missed')::boolean, false),
        in_source = case when cur.in_at is distinct from new_in then 'hr' else cur.in_source end,
        out_source = case when new_out is null then null when cur.out_at is distinct from new_out then 'hr' else cur.out_source end,
        corrected_at = now(), corrected_by = actor
      where id = cur.id;
    end if;
  end if;

  -- the month's attendance (counts recalculated by the server's single attendance calculation)
  if na is not null and jsonb_typeof(na) = 'object' then
    insert into public.attendance (employee_id, month, salary, present_days, half_days, absent_days, leave_days, short_leave_days,
      weekoff_days, holiday_days, half_leave_days, arrears, other_deduction, daily)
    select emp, date_trunc('month', d)::date, a.salary, a.present_days, a.half_days, a.absent_days, a.leave_days, a.short_leave_days,
      a.weekoff_days, a.holiday_days, a.half_leave_days, coalesce(a.arrears, 0), coalesce(a.other_deduction, 0), a.daily
    from jsonb_to_record(na) as a(salary numeric, present_days numeric, half_days numeric, absent_days numeric, leave_days numeric,
      short_leave_days numeric, weekoff_days numeric, holiday_days numeric, half_leave_days numeric, arrears numeric,
      other_deduction numeric, daily jsonb)
    on conflict (employee_id, month) do update set
      present_days = excluded.present_days, half_days = excluded.half_days, absent_days = excluded.absent_days,
      leave_days = excluded.leave_days, short_leave_days = excluded.short_leave_days, weekoff_days = excluded.weekoff_days,
      holiday_days = excluded.holiday_days, half_leave_days = excluded.half_leave_days, daily = excluded.daily;
  end if;

  if rid is not null then
    update public.regularisation_requests set status = 'approved',
      final_in_at = (p->'after'->>'in_at')::timestamptz, final_out_at = (p->'after'->>'out_at')::timestamptz,
      final_code = p->'after'->>'code', modified = coalesce((p->>'modified')::boolean, false), hr_remarks = p->>'remarks',
      decided_by = actor, decided_by_name = p->>'actor_name', decided_at = now(), updated_at = now()
    where id = rid;
  end if;

  insert into public.attendance_corrections (employee_id, day, source, action, request_id, before, requested, after, reason, remarks,
    actor_id, actor_name, actor_role)
  values (emp, d, case when rid is null then 'hr_direct' else 'regularisation' end, p->>'action', rid, before_v,
    p->'requested', p->'after', p->>'reason', p->>'remarks', actor, p->>'actor_name', p->>'actor_role');

  return jsonb_build_object('superseded', superseded);
end $$;

revoke all on function public.reg_submit(jsonb) from public, anon, authenticated;
revoke all on function public.reg_transition(jsonb) from public, anon, authenticated;
revoke all on function public.apply_attendance_correction(jsonb) from public, anon, authenticated;
grant execute on function public.reg_submit(jsonb) to service_role;
grant execute on function public.reg_transition(jsonb) to service_role;
grant execute on function public.apply_attendance_correction(jsonb) to service_role;

commit;
