import { supabaseAdmin } from './supabase/admin';
import { daysInMonth, isOffSaturday } from './dates';

type CountKey = 'present_days' | 'absent_days' | 'weekoff_days' | 'half_days' | 'leave_days' | 'holiday_days' | 'short_leave_days';
const KEY_OF: Record<string, CountKey> = {
  P: 'present_days', A: 'absent_days', W: 'weekoff_days', H: 'half_days', L: 'leave_days', O: 'holiday_days', S: 'short_leave_days',
};

/** The month's attendance row as stored (only what the calculation needs). */
export interface MonthRow {
  salary?: number | string | null;
  arrears?: number | string | null;
  other_deduction?: number | string | null;
  daily?: Record<string, string> | null;
}

export interface BuiltMonth {
  salary: number; arrears: number; other_deduction: number;
  present_days: number; absent_days: number; weekoff_days: number; half_days: number; leave_days: number; holiday_days: number; short_leave_days: number;
  half_leave_days: number;
  daily: Record<string, string>;
}

/**
 * The one month calculation (live check-ins, the absence job and every correction use it): sets `day` (YYYY-MM-DD) to
 * `code`, fills unmarked 2nd / 4th Saturdays from the joining date as week offs (as the HR grid does on save) and
 * recounts the month. `halfLeaveDays` = days of the month (as numbers) that are approved half-day leave.
 * Returns null when the month was entered as totals only (no day-wise map): that stays HR's to edit.
 */
export function buildMonthRow(row: MonthRow | null, halfLeaveDays: Set<string>, day: string, code: string, doj: string | null, salary: number): BuiltMonth | null {
  if (row && !row.daily) return null;
  const [y, m] = day.split('-').map(Number);
  const d = Number(day.slice(8, 10));
  const daily: Record<string, string> = { ...(row?.daily ?? {}) };
  daily[String(d)] = code;
  let first = 1;
  if (doj) {
    const [jy, jm, jd] = doj.split('-').map(Number);
    if (jy === y && jm === m) first = jd;
  }
  for (let i = first; i <= daysInMonth(y, m); i++) if (!daily[String(i)] && isOffSaturday(y, m, i)) daily[String(i)] = 'W';
  const counts: Record<CountKey, number> = { present_days: 0, absent_days: 0, weekoff_days: 0, half_days: 0, leave_days: 0, holiday_days: 0, short_leave_days: 0 };
  for (const c of Object.values(daily)) if (KEY_OF[c]) counts[KEY_OF[c]]++;
  const half_leave_days = Object.entries(daily).filter(([k, v]) => v === 'H' && halfLeaveDays.has(k)).length;
  return {
    salary: Number(row?.salary) || salary || 0, arrears: Number(row?.arrears ?? 0), other_deduction: Number(row?.other_deduction ?? 0),
    ...counts, half_leave_days, daily,
  };
}

/** The month's row and the days of it that are approved half-day leave, in one round trip. */
export async function loadMonth(employeeId: string, day: string) {
  const admin = supabaseAdmin();
  const month = `${day.slice(0, 7)}-01`;
  const [y, m] = month.split('-').map(Number);
  const last = `${month.slice(0, 8)}${String(daysInMonth(y, m)).padStart(2, '0')}`;
  const [{ data: row, error }, { data: halves }] = await Promise.all([
    admin.from('attendance').select('*').eq('employee_id', employeeId).eq('month', month).maybeSingle(),
    // half days that are approved half-day leave (paid within the monthly half-day allowance)
    admin.from('leave_requests').select('start_date').eq('employee_id', employeeId)
      .eq('leave_type', 'half').eq('status', 'approved').gte('start_date', month).lte('start_date', last),
  ]);
  if (error) throw new Error(error.message);
  const halfDays = new Set((halves ?? []).map(h => String(Number(String(h.start_date).slice(8, 10)))));
  return { row: row as (MonthRow & { updated_at: string; id: string }) | null, halfDays };
}

/**
 * Marks one day (YYYY-MM-DD) in the employee's monthly attendance, in the same shape the HR grid saves, unless HR
 * already marked that day (or entered the month as totals only). Unmarked 2nd / 4th Saturdays are filled as week offs,
 * exactly as the grid does on save, so the totals match. Returns whether the day was marked.
 */
export function markDay(employeeId: string, doj: string | null, salary: number, day: string, code: 'P' | 'H' | 'S' | 'A'): Promise<boolean> {
  return writeDay(employeeId, doj, salary, day, code, cur => !cur);
}

/**
 * Checked in but did not check out in time: the day becomes a Half day — only when it is still what a check-in marks
 * (Present / Short leave). Anything HR set by hand stays.
 */
export function downgradeToHalf(employeeId: string, doj: string | null, salary: number, day: string): Promise<boolean> {
  return writeDay(employeeId, doj, salary, day, 'H', cur => cur === 'P' || cur === 'S');
}

async function writeDay(
  employeeId: string, doj: string | null, salary: number, day: string, code: string, may: (cur: string | undefined) => boolean,
): Promise<boolean> {
  // (a failed read must not be taken for "no row yet": the upsert below would wipe the month's other days)
  const loaded = await loadMonth(employeeId, day).catch(() => null);
  if (!loaded) return false;
  const { row, halfDays } = loaded;
  if (row && !row.daily) return false; // HR entered this month as totals only: leave it to HR
  if (!may(row?.daily?.[String(Number(day.slice(8, 10)))])) return false;
  const built = buildMonthRow(row, halfDays, day, code, doj, salary);
  if (!built) return false;
  const { error } = await supabaseAdmin().from('attendance').upsert({
    employee_id: employeeId, month: `${day.slice(0, 7)}-01`, ...built,
  }, { onConflict: 'employee_id,month' });
  return !error;
}
