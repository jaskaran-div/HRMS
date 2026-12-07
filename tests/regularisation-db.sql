-- Database tests for supabase/regularisation.sql. Run against a THROWAWAY database that has schema.sql, saas.sql,
-- perf.sql and regularisation.sql applied (never production): psql -v ON_ERROR_STOP=1 -f tests/regularisation-db.sql
-- Every check raises an exception on failure; the last line prints ALL DB TESTS PASSED.
\set ON_ERROR_STOP 1
set client_min_messages = warning;

create or replace function pg_temp.expect_error(stmt text, pattern text) returns void language plpgsql as $$
begin
  execute stmt;
  raise exception 'expected an error matching % from: %', pattern, stmt;
exception when others then
  if sqlerrm like 'expected an error%' then raise; end if;
  if sqlerrm !~ pattern then raise exception 'wrong error for %: % (wanted %)', stmt, sqlerrm, pattern; end if;
end $$;

create or replace function pg_temp.ok(cond boolean, what text) returns void language plpgsql as $$
begin if not coalesce(cond, false) then raise exception 'FAILED: %', what; end if; raise notice 'ok  %', what; end $$;

-- ---------- fixtures: two organizations, an employee each, logins ----------
insert into auth.users (id, email) values
  ('00000000-0000-0000-0000-0000000000a1', 'hr@a.test'), ('00000000-0000-0000-0000-0000000000a2', 'emp@a.test'),
  ('00000000-0000-0000-0000-0000000000b1', 'hr@b.test');
insert into public.organizations (id, name, slug, status, billing_exempt, email_verified_at) values
  ('00000000-0000-0000-0000-00000000000a', 'Org A', 'org-a', 'active', true, now()),
  ('00000000-0000-0000-0000-00000000000b', 'Org B', 'org-b', 'active', true, now());
insert into public.settings (org_id, company_name) values ('00000000-0000-0000-0000-00000000000a', 'A'), ('00000000-0000-0000-0000-00000000000b', 'B');
insert into public.employees (id, org_id, emp_code, name, monthly_salary) values
  ('00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-00000000000a', 'A1', 'Asha', 30000),
  ('00000000-0000-0000-0000-0000000000e2', '00000000-0000-0000-0000-00000000000b', 'B1', 'Bilal', 30000);
insert into public.profiles (id, username, full_name, role, org_id, employee_id, must_change_password) values
  ('00000000-0000-0000-0000-0000000000a1', 'hra', 'HR A', 'hr_admin', '00000000-0000-0000-0000-00000000000a', null, false),
  ('00000000-0000-0000-0000-0000000000a2', 'empa', 'Asha', 'employee', '00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000e1', false),
  ('00000000-0000-0000-0000-0000000000b1', 'hrb', 'HR B', 'hr_admin', '00000000-0000-0000-0000-00000000000b', null, false);
insert into public.memberships (org_id, user_id, role) values
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000a1', 'hr_admin'),
  ('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000a2', 'employee'),
  ('00000000-0000-0000-0000-00000000000b', '00000000-0000-0000-0000-0000000000b1', 'hr_admin');

-- yesterday's punch with a missing check-out (cycle_end far ahead: open)
insert into public.attendance_punches (employee_id, day, in_at, in_status, in_source)
  values ('00000000-0000-0000-0000-0000000000e1', current_date - 1, (current_date - 1) + time '04:30', 'on_time', 'app');

create temp table ids (k text primary key, v uuid);

-- ---------- reg_submit ----------
do $$
declare rid uuid; d date := current_date - 1;
begin
  rid := public.reg_submit(jsonb_build_object(
    'org_id', '00000000-0000-0000-0000-00000000000a', 'employee_id', '00000000-0000-0000-0000-0000000000e1', 'day', d,
    'type', 'missing_out', 'tz', 'UTC', 'req_out_at', d + time '13:30', 'reason', 'Forgot to check out',
    'cycle_start', d - 10, 'cycle_end', current_date + 10, 'actor_id', '00000000-0000-0000-0000-0000000000a2', 'actor_name', 'Asha', 'actor_role', 'employee'));
  insert into ids values ('r1', rid);
  perform pg_temp.ok((select status from public.regularisation_requests where id = rid) = 'pending', 'submit creates a pending request');
  perform pg_temp.ok((select org_id from public.regularisation_requests where id = rid) = '00000000-0000-0000-0000-00000000000a', 'org_id comes from the employee');
  perform pg_temp.ok((select count(*) from public.attendance_corrections where request_id = rid and action = 'submitted') = 1, 'submit is recorded in the history');
end $$;

select pg_temp.expect_error($q$ select public.reg_submit(jsonb_build_object(
    'org_id', '00000000-0000-0000-0000-00000000000a', 'employee_id', '00000000-0000-0000-0000-0000000000e1', 'day', current_date - 1,
    'type', 'other', 'tz', 'UTC', 'reason', 'second request same day', 'cycle_start', current_date - 11, 'cycle_end', current_date + 10)) $q$,
  'regularisation_one_pending');
select pg_temp.ok(true, 'a second pending request for the same day is refused (duplicate)');

select pg_temp.expect_error($q$ select public.reg_submit(jsonb_build_object(
    'org_id', '00000000-0000-0000-0000-00000000000a', 'employee_id', '00000000-0000-0000-0000-0000000000e1', 'day', current_date - 20,
    'type', 'other', 'tz', 'UTC', 'reason', 'closed cycle', 'cycle_start', current_date - 40, 'cycle_end', current_date - 1)) $q$, 'reg:closed');
select pg_temp.ok(true, 'submitting into a cycle that ended yesterday is refused by the database clock');

-- the deadline is the whole cutoff day in the organization's zone: cycle_end = today is still open
do $$ begin
  perform public.reg_submit(jsonb_build_object(
    'org_id', '00000000-0000-0000-0000-00000000000a', 'employee_id', '00000000-0000-0000-0000-0000000000e1', 'day', current_date - 3,
    'type', 'other', 'tz', 'UTC', 'reason', 'cutoff day itself', 'cycle_start', current_date - 30, 'cycle_end', public.org_today('UTC')));
  perform pg_temp.ok(true, 'submitting on the cutoff day itself is allowed');
end $$;

select pg_temp.expect_error($q$ select public.reg_submit(jsonb_build_object(
    'org_id', '00000000-0000-0000-0000-00000000000a', 'employee_id', '00000000-0000-0000-0000-0000000000e1', 'day', current_date + 2,
    'type', 'other', 'tz', 'UTC', 'reason', 'future date', 'cycle_start', current_date - 5, 'cycle_end', current_date + 10)) $q$, 'reg:future');
select pg_temp.ok(true, 'a future date is refused');

select pg_temp.expect_error($q$ select public.reg_submit(jsonb_build_object(
    'org_id', '00000000-0000-0000-0000-00000000000b', 'employee_id', '00000000-0000-0000-0000-0000000000e1', 'day', current_date - 2,
    'type', 'other', 'tz', 'UTC', 'reason', 'wrong organization', 'cycle_start', current_date - 5, 'cycle_end', current_date + 10)) $q$, 'reg:not_found');
select pg_temp.ok(true, 'an employee of another organization cannot be used');

-- ---------- reg_transition ----------
do $$
declare rid uuid := (select v from ids where k = 'r1');
begin
  perform public.reg_transition(jsonb_build_object('id', rid, 'org_id', '00000000-0000-0000-0000-00000000000a',
    'employee_id', '00000000-0000-0000-0000-0000000000e1', 'action', 'edited', 'tz', 'UTC', 'type', 'missing_out',
    'req_out_at', (current_date - 1) + time '14:00', 'reason', 'Forgot to check out (edited)'));
  perform pg_temp.ok((select reason from public.regularisation_requests where id = rid) like '%edited%', 'the employee can edit while the cycle is open');
  -- someone else's request
  perform pg_temp.expect_error(format($q$ select public.reg_transition(jsonb_build_object('id', %L, 'org_id', '00000000-0000-0000-0000-00000000000a',
    'employee_id', '00000000-0000-0000-0000-0000000000e2', 'action', 'withdrawn', 'tz', 'UTC')) $q$, rid), 'reg:not_found');
  perform pg_temp.ok(true, 'another employee cannot touch the request');
  -- from another organization
  perform pg_temp.expect_error(format($q$ select public.reg_transition(jsonb_build_object('id', %L, 'org_id', '00000000-0000-0000-0000-00000000000b',
    'action', 'rejected', 'remarks', 'nope', 'tz', 'UTC')) $q$, rid), 'reg:not_found');
  perform pg_temp.ok(true, 'HR of another organization cannot decide it');
  perform pg_temp.expect_error(format($q$ select public.reg_transition(jsonb_build_object('id', %L, 'org_id', '00000000-0000-0000-0000-00000000000a',
    'action', 'rejected', 'remarks', ' ', 'tz', 'UTC')) $q$, rid), 'reg:remarks_required');
  perform pg_temp.ok(true, 'rejecting needs remarks');
end $$;

-- closed cycle: the employee can no longer edit or withdraw; HR can still reject
do $$
declare rid uuid;
begin
  insert into public.regularisation_requests (employee_id, day, type, reason, cycle_start, cycle_end, req_in_at)
    values ('00000000-0000-0000-0000-0000000000e1', current_date - 40, 'missing_in', 'old request', current_date - 60, current_date - 30, now())
    returning id into rid;
  insert into ids values ('old', rid);
  perform pg_temp.expect_error(format($q$ select public.reg_transition(jsonb_build_object('id', %L, 'org_id', '00000000-0000-0000-0000-00000000000a',
    'employee_id', '00000000-0000-0000-0000-0000000000e1', 'action', 'withdrawn', 'tz', 'UTC')) $q$, rid), 'reg:closed');
  perform pg_temp.ok(true, 'withdrawing a request of a closed cycle is refused');
  perform pg_temp.expect_error(format($q$ select public.reg_transition(jsonb_build_object('id', %L, 'org_id', '00000000-0000-0000-0000-00000000000a',
    'employee_id', '00000000-0000-0000-0000-0000000000e1', 'action', 'edited', 'tz', 'UTC', 'type', 'other', 'reason', 'try edit')) $q$, rid), 'reg:closed');
  perform pg_temp.ok(true, 'editing a request of a closed cycle is refused');
end $$;

-- ---------- apply_attendance_correction: approve a request (HR, after the cycle closed) ----------
do $$
declare
  rid uuid := (select v from ids where k = 'old');
  d date := current_date - 40;
  res jsonb;
begin
  res := public.apply_attendance_correction(jsonb_build_object(
    'org_id', '00000000-0000-0000-0000-00000000000a', 'employee_id', '00000000-0000-0000-0000-0000000000e1', 'day', d,
    'actor_id', '00000000-0000-0000-0000-0000000000a1', 'actor_name', 'HR A', 'actor_role', 'hr_admin',
    'request_id', rid, 'action', 'approved',
    'expect', jsonb_build_object('punch_id', null, 'in_at', null, 'out_at', null, 'out_missed', false, 'att_updated_at', null),
    'punch', jsonb_build_object('in_at', d + time '04:30', 'out_at', d + time '13:30', 'in_status', 'on_time', 'out_missed', false),
    'attendance', jsonb_build_object('salary', 30000, 'present_days', 1, 'half_days', 0, 'absent_days', 0, 'leave_days', 0, 'short_leave_days', 0,
       'weekoff_days', 0, 'holiday_days', 0, 'half_leave_days', 0, 'arrears', 0, 'other_deduction', 0,
       'daily', jsonb_build_object(extract(day from d)::int::text, 'P')),
    'after', jsonb_build_object('in_at', d + time '04:30', 'out_at', d + time '13:30', 'code', 'P'),
    'reason', 'old request', 'remarks', 'ok'));
  perform pg_temp.ok((select status from public.regularisation_requests where id = rid) = 'approved', 'HR approves a request after its cycle closed');
  perform pg_temp.ok((select count(*) from public.attendance_punches where employee_id = '00000000-0000-0000-0000-0000000000e1' and day = d) = 1, 'the punch is created (no duplicate)');
  perform pg_temp.ok((select corrected_at is not null and in_source = 'hr' from public.attendance_punches where employee_id = '00000000-0000-0000-0000-0000000000e1' and day = d), 'the punch is marked corrected, source hr');
  perform pg_temp.ok((select daily->>extract(day from d)::int::text from public.attendance where employee_id = '00000000-0000-0000-0000-0000000000e1' and month = date_trunc('month', d)::date) = 'P', 'the month attendance is updated');
  perform pg_temp.ok((select count(*) from public.attendance_corrections where request_id = rid and action = 'approved') = 1, 'the approval is in the history');
  -- approving again (double click / second HR user) is refused
  perform pg_temp.expect_error(format($q$ select public.apply_attendance_correction(jsonb_build_object(
    'org_id', '00000000-0000-0000-0000-00000000000a', 'employee_id', '00000000-0000-0000-0000-0000000000e1', 'day', %L,
    'request_id', %L, 'action', 'approved', 'expect', '{}'::jsonb)) $q$, d, rid), 'reg:not_pending');
  perform pg_temp.ok(true, 'a request cannot be approved twice');
end $$;

-- ---------- direct correction: stale read, pending request, supersede ----------
do $$
declare d date := current_date - 1; pid uuid; upd timestamptz; res jsonb;
begin
  select id into pid from public.attendance_punches where employee_id = '00000000-0000-0000-0000-0000000000e1' and day = d;
  -- stale: HR's screen thought there was no check-out time different from reality
  perform pg_temp.expect_error(format($q$ select public.apply_attendance_correction(jsonb_build_object(
    'org_id', '00000000-0000-0000-0000-00000000000a', 'employee_id', '00000000-0000-0000-0000-0000000000e1', 'day', %L,
    'action', 'corrected', 'expect', jsonb_build_object('punch_id', %L, 'in_at', %L, 'out_at', null, 'out_missed', false, 'att_updated_at', null),
    'punch', jsonb_build_object('in_at', %L, 'out_at', %L))) $q$, d, pid, (d + time '05:00')::timestamptz, (d + time '04:00')::timestamptz, (d + time '12:00')::timestamptz),
    'reg:conflict');
  perform pg_temp.ok(true, 'a correction based on stale values is refused (concurrent change)');
  -- correct values, but a pending request exists
  perform pg_temp.expect_error(format($q$ select public.apply_attendance_correction(jsonb_build_object(
    'org_id', '00000000-0000-0000-0000-00000000000a', 'employee_id', '00000000-0000-0000-0000-0000000000e1', 'day', %L,
    'action', 'corrected', 'expect', jsonb_build_object('punch_id', %L, 'in_at', %L, 'out_at', null, 'out_missed', false, 'att_updated_at', null),
    'punch', jsonb_build_object('in_at', %L, 'out_at', %L))) $q$, d, pid, (d + time '04:30')::timestamptz, (d + time '04:00')::timestamptz, (d + time '12:00')::timestamptz),
    'reg:pending_exists');
  perform pg_temp.ok(true, 'a direct correction with a pending request needs HR to confirm closing it');
  res := public.apply_attendance_correction(jsonb_build_object(
    'org_id', '00000000-0000-0000-0000-00000000000a', 'employee_id', '00000000-0000-0000-0000-0000000000e1', 'day', d,
    'actor_id', '00000000-0000-0000-0000-0000000000a1', 'actor_name', 'HR A', 'actor_role', 'hr_admin',
    'action', 'corrected', 'resolve_pending', true, 'supersede_note', 'Closed because HR corrected this day directly',
    'expect', jsonb_build_object('punch_id', pid, 'in_at', (d + time '04:30')::timestamptz, 'out_at', null, 'out_missed', false, 'att_updated_at', null),
    'punch', jsonb_build_object('in_at', d + time '04:00', 'out_at', d + time '12:00', 'in_status', 'on_time', 'out_missed', false),
    'attendance', jsonb_build_object('salary', 30000, 'present_days', 1, 'half_days', 0, 'absent_days', 0, 'leave_days', 0, 'short_leave_days', 0,
       'weekoff_days', 0, 'holiday_days', 0, 'half_leave_days', 0, 'daily', jsonb_build_object(extract(day from d)::int::text, 'P')),
    'after', jsonb_build_object('code', 'P'), 'reason', 'Biometric outage'));
  perform pg_temp.ok((res->>'superseded')::int = 1, 'the pending request is closed by the correction');
  perform pg_temp.ok((select status from public.regularisation_requests where id = (select v from ids where k = 'r1')) = 'rejected', 'the superseded request is rejected with a remark');
  perform pg_temp.ok((select before->>'in_at' is not null and (before->'punch'->>'in_source') = 'app' from public.attendance_corrections
     where action = 'corrected' and day = d), 'the history keeps the original values (whole original punch)');
  perform pg_temp.ok((select out_source from public.attendance_punches where id = pid) = 'hr' and (select in_source from public.attendance_punches where id = pid) = 'hr', 'changed times are marked as entered by HR');
  perform pg_temp.ok((select count(*) from public.attendance_punches where employee_id = '00000000-0000-0000-0000-0000000000e1' and day = d) = 1, 'still exactly one punch for the day');
end $$;

-- clearing the check-in removes the punch row; the history keeps it
do $$
declare d date := current_date - 1; pid uuid; upd timestamptz; p public.attendance_punches;
begin
  select * into p from public.attendance_punches where employee_id = '00000000-0000-0000-0000-0000000000e1' and day = d;
  select updated_at into upd from public.attendance where employee_id = '00000000-0000-0000-0000-0000000000e1' and month = date_trunc('month', d)::date;
  perform public.apply_attendance_correction(jsonb_build_object(
    'org_id', '00000000-0000-0000-0000-00000000000a', 'employee_id', '00000000-0000-0000-0000-0000000000e1', 'day', d,
    'actor_id', '00000000-0000-0000-0000-0000000000a1', 'action', 'corrected',
    'expect', jsonb_build_object('punch_id', p.id, 'in_at', p.in_at, 'out_at', p.out_at, 'out_missed', p.out_missed, 'att_updated_at', upd),
    'punch', null,
    'attendance', jsonb_build_object('salary', 30000, 'present_days', 0, 'half_days', 0, 'absent_days', 1, 'leave_days', 0, 'short_leave_days', 0,
       'weekoff_days', 0, 'holiday_days', 0, 'half_leave_days', 0, 'daily', jsonb_build_object(extract(day from d)::int::text, 'A')),
    'reason', 'Was not in the office'));
  perform pg_temp.ok(not exists (select 1 from public.attendance_punches where id = p.id), 'clearing the check-in removes the punch');
  perform pg_temp.ok((select before->'punch'->>'id' from public.attendance_corrections where reason = 'Was not in the office') = p.id::text, 'the removed punch stays in the history');
end $$;

-- ---------- immutability ----------
select pg_temp.expect_error($q$ update public.attendance_corrections set reason = 'changed' $q$, 'permanent');
select pg_temp.expect_error($q$ delete from public.attendance_corrections $q$, 'permanent');
select pg_temp.ok(true, 'history rows can never be changed or deleted');
do $$ begin
  insert into public.regularisation_policies (org_id, cutoff_day, effective_month) values ('00000000-0000-0000-0000-00000000000b', 25, '1970-01-01');
  perform pg_temp.expect_error($q$ delete from public.regularisation_policies $q$, 'permanent');
  perform pg_temp.expect_error($q$ update public.regularisation_policies set cutoff_day = 5 $q$, 'permanent');
  perform pg_temp.ok(true, 'cutoff policies are append-only');
end $$;

-- ---------- permissions and organization isolation (as real logins, through Row Level Security) ----------
grant select on all tables in schema public to authenticated;
set role authenticated;
select pg_temp.expect_error($q$ select public.reg_submit('{}'::jsonb) $q$, 'permission denied');
select pg_temp.expect_error($q$ select public.apply_attendance_correction('{}'::jsonb) $q$, 'permission denied');
select pg_temp.expect_error($q$ select public.reg_transition('{}'::jsonb) $q$, 'permission denied');
select pg_temp.ok(true, 'logins cannot call the transaction functions directly (server only)');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000b1', false);
select pg_temp.ok((select count(*) from public.regularisation_requests) = 0, 'HR of org B sees none of org A''s requests');
select pg_temp.ok((select count(*) from public.attendance_corrections) = 0, 'HR of org B sees none of org A''s history');
select pg_temp.ok((select count(*) from public.regularisation_policies) = 1, 'HR of org B sees its own policy');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a1', false);
select pg_temp.ok((select count(*) from public.regularisation_requests) >= 2, 'HR of org A sees its requests');
select pg_temp.ok((select count(*) from public.regularisation_policies) = 0, 'HR of org A does not see org B''s policy');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000a2', false);
select pg_temp.ok((select count(*) from public.regularisation_requests) = 0, 'an employee login cannot read the table directly (server only)');
select pg_temp.expect_error($q$ insert into public.regularisation_requests (employee_id, day, type, reason, cycle_start, cycle_end)
  values ('00000000-0000-0000-0000-0000000000e1', current_date, 'other', 'bypass the API', current_date, current_date) $q$, 'row-level security');
select pg_temp.ok(true, 'an employee cannot insert a request directly, bypassing the cutoff check');
reset role;

-- ---------- cascades still work (deleting an employee removes their requests and history) ----------
do $$ begin
  delete from public.employees where id = '00000000-0000-0000-0000-0000000000e1';
  perform pg_temp.ok(not exists (select 1 from public.attendance_corrections where employee_id = '00000000-0000-0000-0000-0000000000e1'), 'deleting an employee cascades through the permanent history');
end $$;

select 'ALL DB TESTS PASSED' as result;
