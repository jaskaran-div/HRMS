// Attendance regularisation: cycles, deadlines, time zones and request rules. Pure functions (server, browser, tests).
//
// A cycle is named by the month it ends in. With cutoff day 25 the December cycle runs 26 November – 25 December and
// employees may submit requests for its dates until 11:59 PM on 25 December (organization time zone). A cutoff day the
// month does not have (31 in a 30-day month, 29–31 in February) means the month's last day.
//
// The cutoff day lives in an append-only list of policies, each effective from a cycle-month. A change saved today
// takes effect from the cycle AFTER the one that is open now, so the open cycle keeps its deadline and a closed cycle
// can never be reopened. The first policy an organization saves applies straight away.

import { daysInMonth } from './dates';

export interface PolicyRow { cutoff_day: number; effective_month: string; created_at: string }
export interface Cycle {
  /** YYYY-MM-01 of the month the cycle ends in */
  month: string;
  /** first and last date of the cycle (YYYY-MM-DD) */
  start: string;
  end: string;
  cutoffDay: number;
}

/** effective_month of an organization's first policy: it applies to every cycle. */
export const FIRST_EFFECTIVE = '1970-01-01';

const pad = (n: number) => String(n).padStart(2, '0');

/** YYYY-MM-DD + n days (calendar arithmetic, no time zone involved). */
export function addDays(iso: string, n: number): string {
  const [y, m, d] = iso.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

/** YYYY-MM-01 + n months. */
export function addMonths(month: string, n: number): string {
  const [y, m] = month.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-01`;
}

/** Whole days from a to b (b - a). */
export function daysBetween(a: string, b: string): number {
  const [ay, am, ad] = a.split('-').map(Number);
  const [by, bm, bd] = b.split('-').map(Number);
  return Math.round((Date.UTC(by, bm - 1, bd) - Date.UTC(ay, am - 1, ad)) / 86400000);
}

/** The policy in force for the cycle ending in `month`: the latest effective by then (latest saved wins a tie). */
export function policyFor(policies: PolicyRow[], month: string): PolicyRow | null {
  let best: PolicyRow | null = null;
  for (const p of policies) {
    if (p.effective_month > month) continue;
    if (!best || p.effective_month > best.effective_month || (p.effective_month === best.effective_month && p.created_at > best.created_at)) best = p;
  }
  return best;
}

/** Last date of the cycle ending in `month` (the cutoff day, or the month's last day if it is shorter). */
export function cycleEndOf(policies: PolicyRow[], month: string): string | null {
  const p = policyFor(policies, month);
  if (!p) return null;
  const [y, m] = month.split('-').map(Number);
  return `${month.slice(0, 8)}${pad(Math.min(p.cutoff_day, daysInMonth(y, m)))}`;
}

/** The cycle a date belongs to, or null when the organization has no policy. */
export function cycleOf(policies: PolicyRow[], day: string): Cycle | null {
  let month = `${day.slice(0, 7)}-01`;
  let end = cycleEndOf(policies, month);
  if (!end) {
    // no policy in force yet for this month: maybe from the next one (a date before the first policy existed)
    month = addMonths(month, 1);
    end = cycleEndOf(policies, month);
    if (!end) return null;
  } else if (day > end) {
    month = addMonths(month, 1);
    end = cycleEndOf(policies, month)!;
  }
  const prevEnd = cycleEndOf(policies, addMonths(month, -1));
  const start = prevEnd ? addDays(prevEnd, 1) : `${month.slice(0, 7)}-01`;
  return { month, start: start > day ? day : start, end, cutoffDay: policyFor(policies, month)!.cutoff_day };
}

/** The cycle employees can submit to today (today = the organization's date, from the server clock). */
export const openCycle = (policies: PolicyRow[], today: string) => cycleOf(policies, today);

/** Days left before the cycle closes: 0 = today is the last day (until 11:59 PM). */
export const daysLeft = (c: Cycle, today: string) => Math.max(0, daysBetween(today, c.end));

/** effective_month for a cutoff change saved today: the cycle after the open one (the first policy: every cycle). */
export function effectiveMonthForChange(policies: PolicyRow[], today: string): string {
  if (!policies.length) return FIRST_EFFECTIVE;
  const open = openCycle(policies, today);
  return open ? addMonths(open.month, 1) : FIRST_EFFECTIVE;
}

export type Eligibility = { ok: true; cycle: Cycle } | { ok: false; reason: string; cycle?: Cycle };

/** May an employee raise (or change) a request for `day` today? Same answer on the server, the web and the app. */
export function eligibility(policies: PolicyRow[], day: string, today: string, doj?: string | null): Eligibility {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return { ok: false, reason: 'Pick a valid date.' };
  if (!policies.length) return { ok: false, reason: 'Attendance regularisation is not set up yet. HR can set the monthly cutoff date under Company & Rules.' };
  if (day > today) return { ok: false, reason: 'You cannot regularise a future date.' };
  if (doj && day < doj) return { ok: false, reason: `This date is before your joining date (${fmtDay(doj)}).` };
  const cycle = cycleOf(policies, day);
  if (!cycle) return { ok: false, reason: 'Attendance regularisation is not set up for this date.' };
  if (cycle.end < today)
    return { ok: false, cycle, reason: `The regularisation cycle for this date (${fmtDay(cycle.start)} – ${fmtDay(cycle.end)}) closed at 11:59 PM on ${fmtDay(cycle.end)}. Ask HR if it still needs correcting.` };
  return { ok: true, cycle };
}

export function fmtDay(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

// ---------- time zones ----------

export const DEFAULT_TZ = 'Asia/Kolkata';

export function validTimezone(tz: unknown): tz is string {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}
const zone = (tz: string | null | undefined) => (validTimezone(tz) ? tz : DEFAULT_TZ);

function parts(tz: string, at: Date) {
  const p = new Intl.DateTimeFormat('en-US', {
    timeZone: zone(tz), hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(at);
  const g = (t: string) => Number(p.find(x => x.type === t)?.value);
  return { y: g('year'), m: g('month'), d: g('day'), h: g('hour') % 24, mi: g('minute'), s: g('second') };
}

/** The date (YYYY-MM-DD) in the time zone at that moment. */
export function todayIn(tz: string | null | undefined, now = new Date()): string {
  const x = parts(zone(tz), now);
  return `${x.y}-${pad(x.m)}-${pad(x.d)}`;
}

/** Minutes after midnight in the time zone at that moment. */
export function minutesIn(tz: string | null | undefined, at = new Date()): number {
  const x = parts(zone(tz), at);
  return x.h * 60 + x.mi;
}

/** 'HH:MM' of a moment in the time zone, or '' for null. */
export function hhmmIn(iso: string | null | undefined, tz: string | null | undefined): string {
  if (!iso) return '';
  const x = parts(zone(tz), new Date(iso));
  return `${pad(x.h)}:${pad(x.mi)}`;
}

function offsetMin(tz: string, at: Date): number {
  const x = parts(tz, at);
  return (Date.UTC(x.y, x.m - 1, x.d, x.h, x.mi, x.s) - Math.floor(at.getTime() / 1000) * 1000) / 60000;
}

/** The moment (ISO, UTC) that is `hhmm` on `day` in the time zone. */
export function zonedToUtc(day: string, hhmm: string, tz: string | null | undefined): string {
  const z = zone(tz);
  const [y, m, d] = day.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  const guess = Date.UTC(y, m - 1, d, h, mi);
  let t = guess - offsetMin(z, new Date(guess)) * 60000;
  const second = offsetMin(z, new Date(t));
  t = guess - second * 60000;
  return new Date(t).toISOString();
}

/** 'HH:MM' → minutes, or null when not a valid time. */
export function hhmmToMin(v: string | null | undefined): number | null {
  const m = /^(\d{2}):(\d{2})$/.exec(v ?? '');
  if (!m) return null;
  const h = Number(m[1]), mi = Number(m[2]);
  return h < 24 && mi < 60 ? h * 60 + mi : null;
}

// ---------- requests ----------

export type RegType = 'missing_in' | 'missing_out' | 'wrong_in' | 'wrong_out' | 'missing_day' | 'other';
export type RegStatus = 'pending' | 'approved' | 'rejected' | 'withdrawn';

export const REG_TYPES: { value: RegType; label: string; hint: string; in: 'required' | 'optional' | 'no'; out: 'required' | 'optional' | 'no' }[] = [
  { value: 'missing_in', label: 'Missing check-in', hint: 'You came to work but there is no check-in.', in: 'required', out: 'optional' },
  { value: 'missing_out', label: 'Missing check-out', hint: 'You checked in but the check-out is missing.', in: 'no', out: 'required' },
  { value: 'wrong_in', label: 'Incorrect check-in time', hint: 'The check-in time recorded is wrong.', in: 'required', out: 'no' },
  { value: 'wrong_out', label: 'Incorrect check-out time', hint: 'The check-out time recorded is wrong.', in: 'no', out: 'required' },
  { value: 'missing_day', label: 'Missing attendance', hint: 'The whole day is missing or marked absent.', in: 'required', out: 'required' },
  { value: 'other', label: 'Other discrepancy', hint: 'Anything else: explain in the reason.', in: 'optional', out: 'optional' },
];
export const REG_TYPE_LABEL = Object.fromEntries(REG_TYPES.map(t => [t.value, t.label])) as Record<RegType, string>;
export const REG_STATUS_LABEL: Record<RegStatus, string> = { pending: 'Pending', approved: 'Approved', rejected: 'Rejected', withdrawn: 'Withdrawn' };
export const REG_STATUS_TONE: Record<RegStatus, 'warn' | 'ok' | 'bad' | 'gray'> = { pending: 'warn', approved: 'ok', rejected: 'bad', withdrawn: 'gray' };

export const ACTION_LABEL: Record<string, string> = {
  submitted: 'Request submitted', edited: 'Request edited', withdrawn: 'Request withdrawn', approved: 'Approved',
  modified: 'Approved with changes', rejected: 'Rejected', superseded: 'Closed by HR correction', corrected: 'Corrected by HR',
};

/**
 * The request type from what the employee changed (times 'HH:MM' or '' = not changed), so the form needs no type
 * picker. `reqIn` / `reqOut` should only be given when they differ from the recorded ones.
 */
export function inferType(existing: ExistingDay, reqIn: string, reqOut: string): RegType {
  if (!existing.in) return reqIn && reqOut ? 'missing_day' : reqIn ? 'missing_in' : 'other';
  if (reqIn && !reqOut) return 'wrong_in';
  if (reqOut && !reqIn) return existing.out ? 'wrong_out' : 'missing_out';
  return 'other';
}

/** Trims, removes control characters and limits the length of free text from a form. */
export function cleanText(v: unknown, max = 1000): string {
  return (typeof v === 'string' ? v : '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim().slice(0, max);
}

export interface RequestInput { type: string; day: string; in: string; out: string; reason: string }
export interface ExistingDay { in: string; out: string }

export type RequestCheck =
  | { ok: true; type: RegType; reqIn: string | null; reqOut: string | null; finalIn: string | null; finalOut: string | null; reason: string }
  | { ok: false; error: string };

/**
 * Checks a request against the day's existing check-in / check-out ('HH:MM' or ''). `nowMin` = minutes now in the
 * organization's time zone, used when the date is today (no time in the future).
 */
export function checkRequest(v: RequestInput, existing: ExistingDay, today: string, nowMin: number): RequestCheck {
  const t = REG_TYPES.find(x => x.value === v.type);
  if (!t) return { ok: false, error: 'Choose what needs correcting.' };
  const reason = cleanText(v.reason);
  if (reason.length < 5) return { ok: false, error: 'Give a reason (at least 5 characters).' };
  const reqIn = v.in ? v.in : null, reqOut = v.out ? v.out : null;
  if (reqIn !== null && hhmmToMin(reqIn) === null) return { ok: false, error: 'Enter the check-in time as HH:MM.' };
  if (reqOut !== null && hhmmToMin(reqOut) === null) return { ok: false, error: 'Enter the check-out time as HH:MM.' };
  if (t.in === 'required' && !reqIn) return { ok: false, error: 'Enter the correct check-in time.' };
  if (t.out === 'required' && !reqOut) return { ok: false, error: 'Enter the correct check-out time.' };
  if (t.in === 'no' && reqIn) return { ok: false, error: `${t.label}: only the check-out time can be requested.` };
  if (t.out === 'no' && reqOut) return { ok: false, error: `${t.label}: only the check-in time can be requested.` };
  if (t.value === 'missing_in' && existing.in) return { ok: false, error: 'There is already a check-in that day. Choose “Incorrect check-in time”.' };
  if (t.value === 'wrong_in' && !existing.in) return { ok: false, error: 'There is no check-in that day. Choose “Missing check-in” or “Missing attendance”.' };
  if (t.value === 'missing_out' && !existing.in) return { ok: false, error: 'There is no check-in that day. Choose “Missing attendance” to give both times.' };
  if (t.value === 'missing_out' && existing.out) return { ok: false, error: 'There is already a check-out that day. Choose “Incorrect check-out time”.' };
  if (t.value === 'wrong_out' && !existing.out) return { ok: false, error: 'There is no check-out that day. Choose “Missing check-out”.' };
  if (t.value === 'other' && !reqIn && !reqOut && reason.length < 10) return { ok: false, error: 'Explain the discrepancy in a little more detail (at least 10 characters).' };
  if (reqIn !== null && reqIn === existing.in && reqOut === null && t.value !== 'other') return { ok: false, error: 'That is the check-in time already recorded.' };
  if (reqOut !== null && reqOut === existing.out && reqIn === null && t.value !== 'other') return { ok: false, error: 'That is the check-out time already recorded.' };

  const finalIn = reqIn ?? (existing.in || null), finalOut = reqOut ?? (existing.out || null);
  if (finalOut && !finalIn) return { ok: false, error: 'A check-out needs a check-in. Enter the check-in time too.' };
  if (finalIn && finalOut && hhmmToMin(finalOut)! <= hhmmToMin(finalIn)!) return { ok: false, error: 'The check-out time must be after the check-in time.' };
  if (v.day === today) {
    if (reqIn && hhmmToMin(reqIn)! > nowMin) return { ok: false, error: 'The check-in time cannot be in the future.' };
    if (reqOut && hhmmToMin(reqOut)! > nowMin) return { ok: false, error: 'The check-out time cannot be in the future.' };
  }
  return { ok: true, type: t.value, reqIn, reqOut, finalIn, finalOut, reason };
}

/** Readable error for a 'reg:<code>' raised by the database functions. */
export function regError(message: string | undefined): { status: number; error: string; code: string } | null {
  const code = /reg:([a-z_]+)/.exec(message ?? '')?.[1];
  if (!code) {
    if (/regularisation_one_pending|duplicate key/i.test(message ?? '')) return { status: 409, code: 'duplicate', error: 'There is already a pending request for this date. Edit that one instead.' };
    return null;
  }
  const map: Record<string, [number, string]> = {
    not_found: [404, 'Request not found.'],
    not_pending: [409, 'This request was already decided or withdrawn. Refresh to see its status.'],
    closed: [403, 'The regularisation cycle for this date has closed. Requests can no longer be submitted or changed.'],
    future: [400, 'You cannot regularise a future date.'],
    conflict: [409, 'This attendance was changed by someone else just now. Refresh and try again.'],
    pending_exists: [409, 'The employee has a pending regularisation request for this date. Decide it first, or confirm closing it.'],
    totals_only: [409, 'This month was entered as totals only, so single days cannot be changed. Correct it in Attendance.'],
    remarks_required: [400, 'Remarks are required.'],
    mismatch: [400, 'The request does not match this attendance date.'],
    bad_input: [400, 'Check the times: the check-out must be after the check-in.'],
    bad_action: [400, 'Unknown action.'],
  };
  const [status, error] = map[code] ?? [400, 'Could not save.'];
  return { status, error, code };
}
