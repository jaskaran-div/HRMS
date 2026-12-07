// SERVER ONLY. What the office-timing rules need to know about an employee's day: their shift, their short leave /
// half day that day, and how many late check-ins they already used that month. Shared by live check-in
// (/api/mobile/punch) and attendance corrections (lib/attendance-correct.ts).
import { supabaseAdmin } from './supabase/admin';
import { decideCheckIn, type CheckInDecision, type DayLeave, type ShiftTimes } from './late';
import type { Employee, Settings, Shift } from './types';

/** The employee's shift with its own timing rules, or null (= the company office timing). */
export async function shiftOf(me: Pick<Employee, 'shift_id'>): Promise<Shift | null> {
  if (!me.shift_id) return null;
  const { data } = await supabaseAdmin().from('shifts').select('*').eq('id', me.shift_id).maybeSingle();
  return (data as Shift | null) ?? null;
}

export type DayLeaveRow = { leave_type: string; short_session: string | null; status: string };

/** The employee's short leaves / half days on `day` (approved or pending). */
export async function leavesOn(employeeId: string, day: string): Promise<DayLeaveRow[]> {
  const { data } = await supabaseAdmin().from('leave_requests').select('leave_type, short_session, status').eq('employee_id', employeeId)
    .in('leave_type', ['short', 'half']).eq('start_date', day).in('status', ['approved', 'pending']);
  return (data ?? []) as DayLeaveRow[];
}

/** An evening short leave / half day that day (approved or pending): leaving early is then expected, not a half day. */
export const leavesEarly = (leaves: DayLeaveRow[]) => leaves.some(l => l.short_session === 'evening');

/** Late check-ins earlier in `day`'s month (the monthly late allowance). */
export async function lateCount(employeeId: string, day: string): Promise<number> {
  const { count } = await supabaseAdmin().from('attendance_punches').select('id', { count: 'exact', head: true }).eq('employee_id', employeeId)
    .eq('in_status', 'late').gte('day', `${day.slice(0, 7)}-01`).lt('day', day);
  return count ?? 0;
}

/** The leave that matters for the day: a half day outweighs a short leave; an approved one outweighs a pending one. */
export function dayLeave(leaves: DayLeaveRow[]): DayLeave | null {
  const l = [...leaves].sort((a, b) => (a.leave_type === 'half' ? -1 : 1) - (b.leave_type === 'half' ? -1 : 1)
    || (a.status === 'approved' ? -1 : 1) - (b.status === 'approved' ? -1 : 1))[0];
  return l ? { type: l.leave_type as DayLeave['type'], session: (l.short_session ?? null) as DayLeave['session'], approved: l.status === 'approved' } : null;
}

/**
 * Applies the office-timing rules (Company & Rules → Office timing: the employee's shift tab, else "No shift") to a
 * check-in at `minute` (minutes after midnight): the late allowance, the morning / second-half check-in windows, and
 * the employee's morning or evening short leave / half day that day (approved, or still pending).
 */
export function checkInRule(st: Settings, shift: ShiftTimes, leaves: DayLeaveRow[], late: number, minute: number): CheckInDecision {
  return decideCheckIn(minute, st, late, dayLeave(leaves), shift);
}
