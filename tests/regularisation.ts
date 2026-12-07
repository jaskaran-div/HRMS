// Attendance regularisation: cycles, cutoff changes, time zones, request rules and the day recalculation.
import assert from 'node:assert/strict';
import {
  addDays, checkRequest, cycleOf, daysLeft, effectiveMonthForChange, eligibility, FIRST_EFFECTIVE, hhmmIn, minutesIn, openCycle,
  regError, todayIn, validTimezone, zonedToUtc, type PolicyRow,
} from '../lib/regularisation';
import { recalcDay, dayMetrics } from '../lib/day-calc';
import { buildMonthRow } from '../lib/attendance-mark';
import type { LateRules } from '../lib/late';

let passed = 0;
const test = (name: string, fn: () => void) => {
  try { fn(); passed++; console.log('  ok  ', name); }
  catch (e) { console.error('  FAIL', name, '\n', e); process.exitCode = 1; }
};
const pol = (cutoff_day: number, effective_month = FIRST_EFFECTIVE, created_at = '2026-01-01T00:00:00Z'): PolicyRow => ({ cutoff_day, effective_month, created_at });
const cyc = (p: PolicyRow[], day: string) => { const c = cycleOf(p, day)!; return `${c.start}..${c.end}`; };

console.log('Regularisation cycles');

test('cutoff 25: the December cycle runs 26 Nov – 25 Dec', () => {
  const p = [pol(25)];
  assert.equal(cyc(p, '2026-11-26'), '2026-11-26..2026-12-25');
  assert.equal(cyc(p, '2026-12-07'), '2026-11-26..2026-12-25');
  assert.equal(cyc(p, '2026-12-25'), '2026-11-26..2026-12-25');
  assert.equal(cyc(p, '2026-12-26'), '2026-12-26..2027-01-25');
});

test('before, on and after the cutoff (employee side)', () => {
  const p = [pol(25)];
  assert.ok(eligibility(p, '2026-12-01', '2026-12-20').ok, 'before the cutoff');
  assert.ok(eligibility(p, '2026-11-26', '2026-12-25').ok, 'on the cutoff day itself');
  const after = eligibility(p, '2026-12-20', '2026-12-26');
  assert.ok(!after.ok && /closed at 11:59 PM on 25 Dec 2026/.test(after.reason), 'after the cutoff the old cycle is closed');
  assert.ok(eligibility(p, '2026-12-26', '2026-12-26').ok, 'the new cycle is open from the 26th');
});

test('a future date, a date before joining and no policy are refused with a reason', () => {
  const p = [pol(25)];
  assert.match((eligibility(p, '2026-12-21', '2026-12-20') as { reason: string }).reason, /future/);
  assert.match((eligibility(p, '2026-12-01', '2026-12-20', '2026-12-05') as { reason: string }).reason, /joining/);
  assert.match((eligibility([], '2026-12-01', '2026-12-20') as { reason: string }).reason, /not set up/);
});

test('cutoff 31 in 30-day months uses the last day', () => {
  const p = [pol(31)];
  assert.equal(cyc(p, '2026-04-15'), '2026-04-01..2026-04-30');
  assert.equal(cyc(p, '2026-05-01'), '2026-05-01..2026-05-31');
  assert.equal(cyc(p, '2026-06-30'), '2026-06-01..2026-06-30');
  assert.equal(cyc(p, '2026-07-31'), '2026-07-01..2026-07-31');
});

test('February: 28 days, and 29 in a leap year', () => {
  // 2026 is not a leap year: cutoff 29 / 30 / 31 all end February on the 28th; January ends on the 29th / 30th / 31st
  assert.equal(cyc([pol(29)], '2026-02-28'), '2026-01-30..2026-02-28');
  assert.equal(cyc([pol(30)], '2026-02-28'), '2026-01-31..2026-02-28');
  assert.equal(cyc([pol(31)], '2026-02-28'), '2026-02-01..2026-02-28');
  assert.equal(cycleOf([pol(30)], '2026-02-28')!.end, '2026-02-28');
  assert.equal(cycleOf([pol(30)], '2026-03-01')!.start, '2026-03-01');
  assert.equal(cycleOf([pol(30)], '2028-02-29')!.end, '2028-02-29', 'leap year');
  assert.equal(cycleOf([pol(29)], '2028-02-29')!.end, '2028-02-29');
  assert.equal(cycleOf([pol(29)], '2027-02-28')!.end, '2027-02-28', 'non-leap year');
  assert.equal(cycleOf([pol(29)], '2027-03-01')!.start, '2027-03-01');
  assert.equal(cycleOf([pol(29)], '2027-03-29')!.start, '2027-03-01');
  assert.equal(cycleOf([pol(25)], '2028-02-26')!.end, '2028-03-25');
});

test('months of 28, 29, 30 and 31 days never leave a gap or an overlap', () => {
  for (const cutoff of [1, 5, 15, 25, 28, 29, 30, 31]) {
    const p = [pol(cutoff)];
    let prev = cycleOf(p, '2027-12-31')!;
    for (let d = '2028-01-01'; d <= '2029-12-31'; d = addDays(d, 1)) {
      const c = cycleOf(p, d)!;
      assert.ok(c.start <= d && d <= c.end, `${d} inside its cycle (cutoff ${cutoff})`);
      if (c.start !== prev.start) assert.equal(c.start, addDays(prev.end, 1), `no gap before ${c.start} (cutoff ${cutoff})`);
      prev = c;
    }
  }
});

test('December to January transition', () => {
  const p = [pol(25)];
  const c = cycleOf(p, '2026-12-31')!;
  assert.deepEqual([c.start, c.end, c.month], ['2026-12-26', '2027-01-25', '2027-01-01']);
  assert.equal(cycleOf([pol(31)], '2026-12-31')!.end, '2026-12-31');
  assert.equal(cycleOf([pol(31)], '2027-01-01')!.start, '2027-01-01');
  assert.equal(cycleOf([pol(5)], '2027-01-03')!.start, '2026-12-06');
});

test('days left counts down to 0 on the cutoff day', () => {
  const p = [pol(25)];
  assert.equal(daysLeft(openCycle(p, '2026-12-20')!, '2026-12-20'), 5);
  assert.equal(daysLeft(openCycle(p, '2026-12-25')!, '2026-12-25'), 0);
  assert.equal(daysLeft(openCycle(p, '2026-12-26')!, '2026-12-26'), 30);
});

test('different organizations, different cutoffs, same day', () => {
  const a = [pol(25)], b = [pol(10)];
  assert.ok(eligibility(a, '2026-12-01', '2026-12-15').ok);
  assert.ok(!eligibility(b, '2026-12-01', '2026-12-15').ok, 'org B closed its December cycle on the 10th');
});

test('changing the cutoff never reopens a closed cycle and keeps the open deadline', () => {
  const first = [pol(25, FIRST_EFFECTIVE, '2026-01-01T00:00:00Z')];
  assert.equal(effectiveMonthForChange([], '2026-12-07'), FIRST_EFFECTIVE, 'the first policy applies straight away');
  // on 7 Dec (open cycle = December) HR changes 25 → 10: applies from the January cycle
  const eff = effectiveMonthForChange(first, '2026-12-07');
  assert.equal(eff, '2027-01-01');
  const changed = [...first, pol(10, eff, '2026-12-07T10:00:00Z')];
  assert.equal(openCycle(changed, '2026-12-07')!.end, '2026-12-25', 'the open cycle keeps its 25 Dec deadline');
  assert.equal(cyc(changed, '2026-12-28'), '2026-12-26..2027-01-10', 'the next cycle uses the new day, no gap');
  assert.ok(!eligibility(changed, '2026-11-20', '2026-12-07').ok, 'November stays closed');
  // a later day (31) on 27 Dec: the open cycle is January (ends 10 Jan) → applies from February
  const eff2 = effectiveMonthForChange(changed, '2026-12-27');
  assert.equal(eff2, '2027-02-01');
  const again = [...changed, pol(31, eff2, '2026-12-27T10:00:00Z')];
  assert.equal(openCycle(again, '2027-01-05')!.end, '2027-01-10');
  assert.equal(cyc(again, '2027-01-11'), '2027-01-11..2027-02-28');
  // changing the scheduled value back within the same cycle: the latest saved wins
  const back = [...again, pol(25, eff2, '2026-12-28T10:00:00Z')];
  assert.equal(cycleOf(back, '2027-01-20')!.end, '2027-02-25');
});

test('a closed request stays closed whatever the configuration later says', () => {
  // requests keep the cycle_end they were submitted with; eligibility is only for new submissions
  const p = [pol(5)];
  assert.ok(!eligibility(p, '2026-12-01', '2026-12-07').ok, 'cutoff 5: 1 Dec closed by 7 Dec');
});

console.log('Time zones');

test('today and minutes follow the organization time zone, not the server clock', () => {
  const at = new Date('2026-12-25T18:45:00Z'); // 00:15 on 26 Dec in India
  assert.equal(todayIn('Asia/Kolkata', at), '2026-12-26');
  assert.equal(todayIn('UTC', at), '2026-12-25');
  assert.equal(todayIn('America/New_York', at), '2026-12-25');
  assert.equal(minutesIn('Asia/Kolkata', at), 15);
  // 11:59 PM India on the 25th is still open; one minute later it is closed
  const p = [pol(25)];
  assert.ok(eligibility(p, '2026-12-10', todayIn('Asia/Kolkata', new Date('2026-12-25T18:29:00Z'))).ok);
  assert.ok(!eligibility(p, '2026-12-10', todayIn('Asia/Kolkata', new Date('2026-12-25T18:30:00Z'))).ok);
});

test('HH:MM ↔ UTC round trip, including a daylight-saving zone', () => {
  assert.equal(zonedToUtc('2026-12-07', '09:30', 'Asia/Kolkata'), '2026-12-07T04:00:00.000Z');
  assert.equal(hhmmIn('2026-12-07T04:00:00.000Z', 'Asia/Kolkata'), '09:30');
  assert.equal(zonedToUtc('2026-07-01', '09:00', 'Europe/London'), '2026-07-01T08:00:00.000Z');
  assert.equal(zonedToUtc('2026-01-01', '09:00', 'Europe/London'), '2026-01-01T09:00:00.000Z');
  assert.equal(hhmmIn(zonedToUtc('2026-03-29', '10:15', 'Europe/London'), 'Europe/London'), '10:15');
  assert.ok(validTimezone('Asia/Kolkata') && !validTimezone('Mars/Base') && !validTimezone(''));
  assert.equal(todayIn('Not/AZone', new Date('2026-12-25T18:45:00Z')), '2026-12-26', 'an unknown zone falls back to India');
});

console.log('Request rules');

const none = { in: '', out: '' };
const both = { in: '09:40', out: '18:00' };
const onlyIn = { in: '09:40', out: '' };
const R = (type: string, i = '', o = '', reason = 'Biometric was down') => ({ type, day: '2026-12-05', in: i, out: o, reason });

test('each request type needs the right times', () => {
  assert.ok(checkRequest(R('missing_in', '09:30'), none, '2026-12-07', 600).ok);
  assert.ok(!checkRequest(R('missing_in'), none, '2026-12-07', 600).ok);
  assert.ok(checkRequest(R('missing_out', '', '18:30'), onlyIn, '2026-12-07', 600).ok);
  assert.match((checkRequest(R('missing_out', '', '18:30'), none, '2026-12-07', 600) as { error: string }).error, /no check-in/);
  assert.match((checkRequest(R('missing_out', '', '18:30'), both, '2026-12-07', 600) as { error: string }).error, /already a check-out/);
  assert.ok(checkRequest(R('wrong_in', '09:00'), both, '2026-12-07', 600).ok);
  assert.match((checkRequest(R('wrong_in', '09:40'), both, '2026-12-07', 600) as { error: string }).error, /already recorded/);
  assert.ok(checkRequest(R('missing_day', '09:30', '18:30'), none, '2026-12-07', 600).ok);
  assert.ok(!checkRequest(R('missing_day', '09:30'), none, '2026-12-07', 600).ok);
  assert.ok(checkRequest(R('other', '', '', 'Marked absent but I was on client visit'), both, '2026-12-07', 600).ok);
});

test('a reason is mandatory and cleaned; times must make sense', () => {
  assert.match((checkRequest(R('missing_in', '09:30', '', '  hi '), none, '2026-12-07', 600) as { error: string }).error, /reason/);
  const ok = checkRequest(R('missing_in', '09:30', '', '  late\u0000 bus  '), none, '2026-12-07', 600);
  assert.ok(ok.ok && ok.reason === 'late bus');
  assert.match((checkRequest(R('missing_day', '18:00', '09:00'), none, '2026-12-07', 600) as { error: string }).error, /after the check-in/);
  assert.match((checkRequest(R('missing_day', '25:00', '26:00'), none, '2026-12-07', 600) as { error: string }).error, /HH:MM/);
  assert.match((checkRequest({ ...R('missing_in', '11:00'), day: '2026-12-07' }, none, '2026-12-07', 600) as { error: string }).error, /future/);
  assert.match((checkRequest(R('nonsense'), none, '2026-12-07', 600) as { error: string }).error, /Choose/);
});

test('database errors become readable messages', () => {
  assert.equal(regError('reg:closed')?.status, 403);
  assert.equal(regError('reg:not_pending')?.status, 409);
  assert.equal(regError('duplicate key value violates unique constraint "regularisation_one_pending"')?.code, 'duplicate');
  assert.equal(regError('something else'), null);
});

console.log('Recalculation after a correction');

const rules: LateRules = {
  office_start_time: '10:00', late_grace_until: '10:30', late_allowed_per_month: 3, checkin_close_time: '11:00',
  second_half_start: '14:00', checkin_extra_min: 60, morning_short_back: '12:30', office_end_time: '19:00', checkout_by: '20:00',
  early_checkout_before: '17:30',
};
const day = (inMin: number | null, outMin: number | null, extra: Partial<Parameters<typeof recalcDay>[0]> = {}) =>
  recalcDay({ rules, inMin, outMin, lateUsed: 0, leave: null, eveningLeave: false, checkoutClosed: true, ...extra });
const m = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3));

test('on time with a full day = Present, hours and overtime counted', () => {
  const r = day(m('09:50'), m('19:30'));
  assert.deepEqual([r.code, r.in_status, r.out_missed], ['P', 'on_time', false]);
  assert.deepEqual(r.metrics, { workMin: 580, lateMin: 0, earlyMin: 0, overtimeMin: 30 });
});

test('late within the allowance = Present; allowance used = Half day', () => {
  assert.deepEqual([day(m('10:20'), m('19:00')).code, day(m('10:20'), m('19:00')).in_status], ['P', 'late']);
  assert.equal(day(m('10:20'), m('19:00')).metrics.lateMin, 20);
  assert.deepEqual([day(m('10:20'), m('19:00'), { lateUsed: 3 }).code, day(m('10:20'), m('19:00'), { lateUsed: 3 }).in_status], ['H', 'half_day']);
  assert.equal(day(m('10:45'), m('19:00')).code, 'H');
});

test('early departure = Half day unless an evening leave; early minutes counted', () => {
  const r = day(m('09:55'), m('17:00'));
  assert.equal(r.code, 'H');
  assert.equal(r.metrics.earlyMin, 120);
  assert.equal(day(m('09:55'), m('17:00'), { eveningLeave: true }).code, 'P');
  assert.equal(day(m('09:55'), m('18:00')).code, 'P');
});

test('no check-out after the deadline = Half day (missed); today before the deadline is not missed', () => {
  const r = day(m('09:55'), null);
  assert.deepEqual([r.code, r.out_missed], ['H', true]);
  const t = day(m('09:55'), null, { checkoutClosed: false });
  assert.deepEqual([t.code, t.out_missed], ['P', false]);
});

test('no check-in = Absent; second-half and very late check-ins follow the windows', () => {
  assert.equal(day(null, null).code, 'A');
  assert.equal(day(m('14:30'), m('19:00')).code, 'H');
  assert.equal(day(m('12:00'), m('19:00')).code, 'H');
  assert.equal(day(m('15:30'), m('19:00')).code, 'A');
});

test('approved morning short leave and half day keep their marks', () => {
  assert.equal(day(m('12:00'), m('19:00'), { leave: { type: 'short', session: 'morning', approved: true } }).code, 'S');
  assert.equal(day(m('14:10'), m('19:00'), { leave: { type: 'half', session: 'morning', approved: true } }).code, 'H');
});

test('HR override wins and says so', () => {
  const r = day(null, null, { override: 'L' });
  assert.equal(r.code, 'L');
  assert.ok(r.notes.some(n => /set by hand/.test(n)));
  assert.equal(day(m('09:50'), m('19:00'), { override: 'P' }).notes.length, 0);
});

test('no office timing rule: any check-in is Present', () => {
  const r = recalcDay({ rules: { office_start_time: null, late_grace_until: null, late_allowed_per_month: 3 }, inMin: m('13:00'), outMin: m('15:00'), lateUsed: 0, leave: null, eveningLeave: false, checkoutClosed: true });
  assert.deepEqual([r.code, r.out_missed, r.metrics.workMin], ['P', false, 120]);
  assert.equal(dayMetrics(null, null, rules).workMin, null);
});

test('month recount: the corrected day replaces the old mark, Saturdays filled, totals-only months refused', () => {
  const row = { salary: 30000, arrears: 500, other_deduction: 0, daily: { '1': 'P', '2': 'A', '3': 'P' } };
  const b = buildMonthRow(row, new Set(), '2026-12-02', 'P', null, 30000)!;
  assert.equal(b.daily['2'], 'P');
  assert.equal(b.absent_days, 0);
  assert.equal(b.arrears, 500, 'arrears are kept');
  assert.equal(b.weekoff_days, 2, '12 and 26 December 2026 are the 2nd and 4th Saturdays');
  assert.equal(b.present_days, 3);
  const h = buildMonthRow(row, new Set(['2']), '2026-12-02', 'H', null, 30000)!;
  assert.deepEqual([h.half_days, h.half_leave_days], [1, 1]);
  assert.equal(buildMonthRow({ daily: null }, new Set(), '2026-12-02', 'P', null, 0), null);
  const fresh = buildMonthRow(null, new Set(), '2026-12-15', 'P', '2026-12-14', 25000)!;
  assert.deepEqual([fresh.salary, fresh.present_days, fresh.weekoff_days], [25000, 1, 1], 'joined on the 14th: only the 26th is a week off');
});

console.log(`\n${passed} regularisation tests passed${process.exitCode ? ' (some FAILED)' : ''}`);
