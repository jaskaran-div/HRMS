import { NextResponse } from 'next/server';
import { guard } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { EDIT_ROLES } from '@/lib/roles';
import { STAFF_ROLES } from '@/lib/types';
import { applyCorrection, dayView, loadDayState, prepareCorrection, type CorrectionInput } from '@/lib/attendance-correct';
import { DAY_CODES, type DayCode } from '@/lib/day-calc';
import { cleanText, hhmmIn, todayIn } from '@/lib/regularisation';
import { notifyCorrected, tzOf } from '@/lib/regularisation-server';
import type { Settings } from '@/lib/types';

export const dynamic = 'force-dynamic';

const isDay = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const isId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v);

const settingsOf = async (orgId: string) =>
  (await supabaseAdmin().from('settings').select('*').eq('org_id', orgId).single()).data as Settings;

/** HR: one employee-day as it is now (for the Edit attendance dialog): times, status, pending requests, payslip. */
export async function GET(req: Request) {
  const g = await guard(STAFF_ROLES);
  if (!g.ok) return g.response;
  const sp = new URL(req.url).searchParams;
  const employeeId = sp.get('employee_id'), day = sp.get('day');
  if (!isId(employeeId) || !isDay(day)) return NextResponse.json({ error: 'Pick an employee and a date.' }, { status: 400 });
  const [settings, state] = await Promise.all([settingsOf(g.org.id), loadDayState(g.org.id, employeeId, day)]);
  if (!state) return NextResponse.json({ error: 'Employee not found.' }, { status: 404 });
  const tz = tzOf(settings);
  return NextResponse.json({
    today: todayIn(tz), timezone: tz,
    employee: { id: state.employee.id, name: state.employee.name, emp_code: state.employee.emp_code, department: state.employee.department, doj: state.employee.doj },
    current: dayView(state, tz), totals_only: state.totalsOnly, payslip: state.payslip,
    pending: state.pending.map(p => ({ ...p, req_in: hhmmIn(p.req_in_at, tz), req_out: hhmmIn(p.req_out_at, tz) })),
    self: !!g.profile.employee_id && g.profile.employee_id === employeeId,
  });
}

/**
 * HR direct correction (no request needed; any date, before or after the regularisation deadline).
 * Body: { employee_id, day, in: 'HH:MM' | '', out: 'HH:MM' | '', status?: P|H|A|S|L|W|O|'' , reason, resolve_pending?, preview? }
 * preview: true = only work out what the day comes to (for the confirmation step), nothing is saved.
 */
export async function POST(req: Request) {
  const g = await guard(EDIT_ROLES);
  if (!g.ok) return g.response;
  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  if (!isId(b.employee_id) || !isDay(b.day)) return NextResponse.json({ error: 'Pick an employee and a date.' }, { status: 400 });
  if (g.profile.employee_id && g.profile.employee_id === b.employee_id)
    return NextResponse.json({ error: 'You cannot correct your own attendance. Another HR user must do it.' }, { status: 403 });
  const status = cleanText(b.status, 2);
  if (status && !DAY_CODES.includes(status as DayCode)) return NextResponse.json({ error: 'Unknown status.' }, { status: 400 });
  const input: CorrectionInput = { in: cleanText(b.in, 5) || null, out: cleanText(b.out, 5) || null, override: (status || null) as DayCode | null };
  const reason = cleanText(b.reason);
  const settings = await settingsOf(g.org.id);

  if (b.preview) {
    const state = await loadDayState(g.org.id, b.employee_id, b.day);
    if (!state) return NextResponse.json({ error: 'Employee not found.' }, { status: 404 });
    const prep = await prepareCorrection(settings, state, input);
    if (!prep.ok) return NextResponse.json({ error: prep.error }, { status: prep.status });
    return NextResponse.json({ ok: true, preview: { code: prep.result.code, in_status: prep.result.in_status, out_missed: prep.result.out_missed, metrics: prep.result.metrics, notes: prep.result.notes } });
  }

  if (reason.length < 5) return NextResponse.json({ error: 'Give a reason for the correction (at least 5 characters).' }, { status: 400 });
  const res = await applyCorrection({
    orgId: g.org.id, settings, actor: { id: g.profile.id, name: g.profile.full_name, role: g.profile.role },
    employeeId: b.employee_id, day: b.day, input, reason, resolvePending: b.resolve_pending === true,
  });
  if (!res.ok) return NextResponse.json({ error: res.error, code: res.code, pending: res.pending }, { status: res.status });
  await notifyCorrected(b.employee_id, b.day, reason);
  return NextResponse.json({
    ok: true, code: res.result.code, notes: res.result.notes, superseded: res.superseded,
    warning: res.payslip ? 'A payslip for this month was already generated and has not been changed. Regenerate it in Payroll if the pay should change.' : null,
  });
}
