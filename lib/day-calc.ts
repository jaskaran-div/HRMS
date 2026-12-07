// The one calculation of what a day's attendance comes to from its check-in / check-out times, used by every
// correction (HR direct correction and approved regularisation). It applies the same office-timing rules as a live
// check-in (lib/late.ts: decideCheckIn / decideCheckOut / windows), so corrected days and live days always agree.
// Pure: tested in tests/regularisation.ts.
import { decideCheckIn, decideCheckOut, fmtTime, windows, type DayLeave, type InStatus, type LateRules, type ShiftTimes } from './late';

export type DayCode = 'P' | 'A' | 'W' | 'H' | 'L' | 'S' | 'O';
export const DAY_CODES: DayCode[] = ['P', 'H', 'A', 'S', 'L', 'W', 'O'];
export const DAY_CODE_LABEL: Record<DayCode, string> = {
  P: 'Present', A: 'Absent', W: 'Week off', H: 'Half day', L: 'Paid leave', S: 'Short leave', O: 'Holiday',
};

export interface DayMetrics {
  /** minutes between check-in and check-out (null = not both) */
  workMin: number | null;
  /** minutes after the check-in-by time */
  lateMin: number;
  /** minutes before the office end time */
  earlyMin: number;
  /** minutes after the office end time */
  overtimeMin: number;
}

export interface RecalcInput {
  rules: LateRules;
  shift?: ShiftTimes;
  /** minutes after midnight (organization time zone); null = none */
  inMin: number | null;
  outMin: number | null;
  /** late check-ins earlier in the month (the monthly late allowance) */
  lateUsed: number;
  /** the employee's short leave / half day that day (approved or pending), if any */
  leave: DayLeave | null;
  /** an evening short leave / half day that day: leaving early is expected */
  eveningLeave: boolean;
  /** the check-out deadline for the day has passed (an earlier day, or today after "check out by") */
  checkoutClosed: boolean;
  /** HR chose the day's status by hand; null = from the times */
  override?: DayCode | null;
}

export interface RecalcResult {
  in_status: InStatus | null;
  out_missed: boolean;
  code: DayCode;
  metrics: DayMetrics;
  /** why the status came out the way it did (shown to HR before saving) */
  notes: string[];
}

export function dayMetrics(inMin: number | null, outMin: number | null, rules: LateRules, shift?: ShiftTimes): DayMetrics {
  const w = windows(rules, shift);
  return {
    workMin: inMin != null && outMin != null && outMin > inMin ? outMin - inMin : null,
    lateMin: w && inMin != null ? Math.max(0, inMin - w.start) : 0,
    earlyMin: w?.end != null && outMin != null ? Math.max(0, w.end - outMin) : 0,
    overtimeMin: w?.end != null && outMin != null ? Math.max(0, outMin - w.end) : 0,
  };
}

/** What the day comes to. */
export function recalcDay(x: RecalcInput): RecalcResult {
  const w = windows(x.rules, x.shift);
  const notes: string[] = [];
  const metrics = dayMetrics(x.inMin, x.outMin, x.rules, x.shift);
  let in_status: InStatus | null = null;
  let code: DayCode;

  if (x.inMin == null) {
    code = 'A';
    notes.push('No check-in: the day is absent.');
  } else {
    const d = decideCheckIn(x.inMin, x.rules, x.lateUsed, x.leave, x.shift);
    if (d.ok) {
      in_status = d.status;
      code = d.code;
      if (d.status === 'late') notes.push(`Late check-in (after ${fmtTime(w?.start ?? null)}), within the monthly late allowance: Present.`);
      if (d.status === 'half_day' || d.code === 'H') notes.push(d.message ?? 'The check-in time makes it a half day.');
    } else if (w && x.inMin > w.deadline) {
      in_status = 'half_day';
      code = 'A';
      notes.push(`Check-in after ${fmtTime(w.deadline)} (when check-in closes): the day is absent.`);
    } else {
      in_status = 'half_day';
      code = 'H';
      notes.push('Check-in between the morning and the second-half windows: half day.');
    }
  }

  let out_missed = false;
  if (x.inMin != null) {
    if (x.outMin != null) {
      const o = decideCheckOut(x.outMin, x.rules, x.shift);
      if (o.ok && o.half && !x.eveningLeave && (code === 'P' || code === 'S')) {
        code = 'H';
        notes.push(`Checked out before ${fmtTime(o.earlyOut)}: half day.`);
      }
    } else if (x.checkoutClosed && w?.checkoutBy != null) {
      out_missed = true;
      if (code === 'P' || code === 'S') code = 'H';
      notes.push(`No check-out by ${fmtTime(w.checkoutBy)}: half day.`);
    }
  }

  if (x.override && x.override !== code) {
    notes.push(`Status set by hand to ${DAY_CODE_LABEL[x.override]} (the times alone give ${DAY_CODE_LABEL[code]}).`);
    code = x.override;
  }
  return { in_status, out_missed, code, metrics, notes };
}

/** 125 → '2h 05m'; null → '—'. */
export const fmtDuration = (m: number | null | undefined) =>
  m == null ? '—' : `${Math.floor(m / 60)}h ${String(Math.round(m) % 60).padStart(2, '0')}m`;
