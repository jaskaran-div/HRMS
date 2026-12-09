// SERVER ONLY. The attendance correction service: HR direct corrections and approved / modified regularisation
// requests both go through applyCorrection(), so there is exactly one way attendance is corrected and recalculated:
//   times → recalcDay() (lib/day-calc.ts, the live check-in rules) → buildMonthRow() (lib/attendance-mark.ts, the live
//   month calculation) → apply_attendance_correction() (supabase/regularisation.sql: one transaction, row locks,
//   optimistic checks, history with the original values).
import { supabaseAdmin } from './supabase/admin';
import { buildMonthRow, loadMonth, type MonthRow } from './attendance-mark';
import { recalcDay, DAY_CODES, type DayCode, type RecalcResult } from './day-calc';
import { lateCount, leavesEarly, leavesOn, shiftOf, dayLeave } from './day-rules';
import { windows } from './late';
import { hhmmIn, hhmmToMin, minutesIn, regError, todayIn, zonedToUtc } from './regularisation';
import type { Punch, Role, Settings } from './types';

export interface Actor { id: string; name: string; role: Role; employee_id?: string | null }

export type CorrectedPunch = Punch & { corrected_at?: string | null; corrected_by?: string | null };

export interface DayEmployee {
  id: string; name: string; emp_code: string; department: string | null; doj: string | null; monthly_salary: number;
  shift_id: string | null; archived_at: string | null;
}

export interface PendingRequest { id: string; type: string; req_in_at: string | null; req_out_at: string | null; reason: string; created_at: string }

export interface DayState {
  employee: DayEmployee;
  day: string;
  punch: CorrectedPunch | null;
  month: (MonthRow & { updated_at: string; id: string }) | null;
  halfDays: Set<string>;
  /** the day's mark in the month (P, A, H…) or null */
  code: string | null;
  /** the month was entered as totals only: single days cannot be changed */
  totalsOnly: boolean;
  /** a payslip was already generated for the month (it is never changed by a correction) */
  payslip: boolean;
  pending: PendingRequest[];
}

const EMP_COLUMNS = 'id, name, emp_code, department, doj, monthly_salary, shift_id, archived_at';

/** Everything about one employee-day, read in one round trip. null = no such employee in this organization. */
export async function loadDayState(orgId: string, employeeId: string, day: string): Promise<DayState | null> {
  const admin = supabaseAdmin();
  const [{ data: emp }, { data: punch }, month, { count: slips }, { data: pending }] = await Promise.all([
    admin.from('employees').select(EMP_COLUMNS).eq('id', employeeId).eq('org_id', orgId).maybeSingle(),
    admin.from('attendance_punches').select('*').eq('employee_id', employeeId).eq('org_id', orgId).eq('day', day).maybeSingle(),
    loadMonth(employeeId, day),
    admin.from('payslips').select('id', { count: 'exact', head: true }).eq('employee_id', employeeId).eq('org_id', orgId).eq('month', `${day.slice(0, 7)}-01`),
    admin.from('regularisation_requests').select('id, type, req_in_at, req_out_at, reason, created_at')
      .eq('employee_id', employeeId).eq('org_id', orgId).eq('day', day).eq('status', 'pending'),
  ]);
  if (!emp) return null;
  const row = month.row;
  return {
    employee: emp as DayEmployee, day, punch: (punch as CorrectedPunch | null) ?? null, month: row, halfDays: month.halfDays,
    code: row?.daily?.[String(Number(day.slice(8, 10)))] ?? null,
    totalsOnly: !!row && !row.daily,
    payslip: (slips ?? 0) > 0,
    pending: (pending ?? []) as PendingRequest[],
  };
}

export interface CorrectionInput {
  /** 'HH:MM' in the organization's time zone, or null = no check-in / check-out */
  in: string | null;
  out: string | null;
  /** the day's status chosen by HR; null = from the times */
  override: DayCode | null;
}

export type Prepared =
  | { ok: true; result: RecalcResult; inAt: string | null; outAt: string | null }
  | { ok: false; status: number; error: string };

/** Validates the input and works out what the day comes to (nothing is saved). */
export async function prepareCorrection(settings: Settings, state: DayState, input: CorrectionInput): Promise<Prepared> {
  const tz = settings.timezone;
  const today = todayIn(tz);
  const nowMin = minutesIn(tz);
  const { day } = state;
  if (day > today) return { ok: false, status: 400, error: 'Attendance cannot be corrected for a future date.' };
  if (state.employee.doj && day < state.employee.doj) return { ok: false, status: 400, error: 'This date is before the employee’s joining date.' };
  if (state.totalsOnly) return { ok: false, status: 409, error: 'This month was entered as totals only, so single days cannot be changed. Correct it in Attendance.' };
  if (input.override && !DAY_CODES.includes(input.override)) return { ok: false, status: 400, error: 'Unknown status.' };
  const inMin = input.in ? hhmmToMin(input.in) : null;
  const outMin = input.out ? hhmmToMin(input.out) : null;
  if (input.in && inMin == null) return { ok: false, status: 400, error: 'Enter the check-in time as HH:MM.' };
  if (input.out && outMin == null) return { ok: false, status: 400, error: 'Enter the check-out time as HH:MM.' };
  if (outMin != null && inMin == null) return { ok: false, status: 400, error: 'A check-out needs a check-in time.' };
  if (inMin != null && outMin != null && outMin <= inMin) return { ok: false, status: 400, error: 'The check-out time must be after the check-in time.' };
  if (day === today && ((inMin ?? 0) > nowMin || (outMin ?? 0) > nowMin)) return { ok: false, status: 400, error: 'Times cannot be in the future.' };

  const [shift, leaves, late] = await Promise.all([
    shiftOf(state.employee), leavesOn(state.employee.id, day), inMin != null ? lateCount(state.employee.id, day) : Promise.resolve(0),
  ]);
  const w = windows(settings, shift);
  const result = recalcDay({
    rules: settings, shift, inMin, outMin, lateUsed: late, leave: dayLeave(leaves), eveningLeave: leavesEarly(leaves),
    checkoutClosed: day < today || (w?.checkoutBy != null && nowMin > w.checkoutBy),
    override: input.override,
  });
  return {
    ok: true, result,
    inAt: input.in ? zonedToUtc(day, input.in, tz) : null,
    outAt: input.out ? zonedToUtc(day, input.out, tz) : null,
  };
}

/** The day as HH:MM + code, for history, previews and the forms. */
export function dayView(state: DayState, tz: string | null | undefined) {
  return {
    in: hhmmIn(state.punch?.in_at, tz), out: hhmmIn(state.punch?.out_at, tz),
    in_at: state.punch?.in_at ?? null, out_at: state.punch?.out_at ?? null,
    in_status: state.punch?.in_status ?? null, out_missed: !!state.punch?.out_missed, code: state.code,
    corrected_at: state.punch?.corrected_at ?? null,
  };
}

export interface ApplyArgs {
  orgId: string;
  settings: Settings;
  actor: Actor;
  employeeId: string;
  day: string;
  input: CorrectionInput;
  /** the correction reason (direct correction) or the employee's reason (request) */
  reason: string;
  remarks?: string | null;
  /** approving a request: its id, and whether HR changed the times / status */
  request?: { id: string; modified: boolean; requested: Record<string, unknown> } | null;
  /** close the employee's pending requests for the day (direct correction only) */
  resolvePending?: boolean;
}

export type ApplyResult =
  | { ok: true; result: RecalcResult; after: Record<string, unknown>; superseded: number; payslip: boolean; employee: DayEmployee }
  | { ok: false; status: number; error: string; code?: string; pending?: PendingRequest[] };

/**
 * Corrects one employee-day atomically. Re-reads and retries (up to 3 times) when the day changed between reading
 * and writing (a live check-in, another HR user), so nothing is ever overwritten blindly.
 */
export async function applyCorrection(a: ApplyArgs): Promise<ApplyResult> {
  const admin = supabaseAdmin();
  for (let attempt = 0; attempt < 3; attempt++) {
    const state = await loadDayState(a.orgId, a.employeeId, a.day);
    if (!state) return { ok: false, status: 404, error: 'Employee not found.' };
    if (!a.request && state.pending.length && !a.resolvePending)
      return { ok: false, status: 409, code: 'pending_exists', error: 'The employee has a pending regularisation request for this date.', pending: state.pending };
    const prep = await prepareCorrection(a.settings, state, a.input);
    if (!prep.ok) return prep;
    const built = buildMonthRow(state.month, state.halfDays, a.day, prep.result.code, state.employee.doj, Number(state.employee.monthly_salary));
    if (!built) return { ok: false, status: 409, error: 'This month was entered as totals only, so single days cannot be changed. Correct it in Attendance.' };
    const after = {
      in_at: prep.inAt, out_at: prep.outAt, in_status: prep.result.in_status, out_missed: prep.result.out_missed, code: prep.result.code,
      work_min: prep.result.metrics.workMin, late_min: prep.result.metrics.lateMin, early_min: prep.result.metrics.earlyMin,
      overtime_min: prep.result.metrics.overtimeMin,
    };
    const { data, error } = await admin.rpc('apply_attendance_correction', {
      p: {
        org_id: a.orgId, employee_id: a.employeeId, day: a.day,
        actor_id: a.actor.id, actor_name: a.actor.name, actor_role: a.actor.role,
        request_id: a.request?.id ?? null,
        action: a.request ? (a.request.modified ? 'modified' : 'approved') : 'corrected',
        modified: !!a.request?.modified,
        expect: {
          punch_id: state.punch?.id ?? null, in_at: state.punch?.in_at ?? null, out_at: state.punch?.out_at ?? null,
          out_missed: !!state.punch?.out_missed, att_updated_at: state.month?.updated_at ?? null,
        },
        punch: prep.inAt ? { in_at: prep.inAt, out_at: prep.outAt, in_status: prep.result.in_status, out_missed: prep.result.out_missed } : null,
        attendance: built,
        requested: a.request?.requested ?? { in: a.input.in, out: a.input.out, status: a.input.override },
        after,
        reason: a.reason,
        remarks: a.remarks ?? null,
        resolve_pending: !!a.resolvePending,
        supersede_note: `Closed because HR corrected this day directly${a.reason ? `: ${a.reason}` : '.'}`,
        fulfil_note: `Approved: HR corrected this day directly${a.reason ? `: ${a.reason}` : '.'}`,
      },
    });
    if (error) {
      const e = regError(error.message);
      if (e?.code === 'conflict' && attempt < 2) continue;
      if (e) return { ok: false, status: e.status, error: e.error, code: e.code };
      return { ok: false, status: 500, error: error.message };
    }
    return { ok: true, result: prep.result, after, superseded: Number((data as { superseded?: number } | null)?.superseded ?? 0), payslip: state.payslip, employee: state.employee };
  }
  return { ok: false, status: 409, error: 'This attendance keeps changing (someone else is editing it). Try again in a moment.' };
}
