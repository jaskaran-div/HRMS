import { NextResponse } from 'next/server';
import { guard } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { EDIT_ROLES } from '@/lib/roles';
import { STAFF_ROLES } from '@/lib/types';
import { applyCorrection, dayView, loadDayState, prepareCorrection, type CorrectionInput } from '@/lib/attendance-correct';
import { DAY_CODES, type DayCode } from '@/lib/day-calc';
import { cleanText, hhmmIn, regError, todayIn } from '@/lib/regularisation';
import { notifyDecision, REQUEST_COLUMNS, requestView, tzOf, type RequestRow } from '@/lib/regularisation-server';
import type { Settings } from '@/lib/types';

export const dynamic = 'force-dynamic';

const validId = (id: string) => /^[0-9a-f-]{36}$/i.test(id);

async function load(orgId: string, id: string) {
  const admin = supabaseAdmin();
  const [{ data: row }, { data: st }] = await Promise.all([
    admin.from('regularisation_requests').select(`${REQUEST_COLUMNS}, employees(name, emp_code, department)`).eq('id', id).eq('org_id', orgId).maybeSingle(),
    admin.from('settings').select('*').eq('org_id', orgId).single(),
  ]);
  return { row: row as (RequestRow & { employees: { name: string; emp_code: string; department: string | null } }) | null, settings: st as Settings };
}

/** HR: one request, the attendance as it is now, what approving it would come to, and the day's full history. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const g = await guard(STAFF_ROLES);
  if (!g.ok) return g.response;
  const { id } = await params;
  if (!validId(id)) return NextResponse.json({ error: 'Request not found.' }, { status: 404 });
  const { row, settings } = await load(g.org.id, id);
  if (!row) return NextResponse.json({ error: 'Request not found.' }, { status: 404 });
  const tz = tzOf(settings);
  const today = todayIn(tz);
  const [state, { data: history }] = await Promise.all([
    loadDayState(g.org.id, row.employee_id, row.day),
    supabaseAdmin().from('attendance_corrections').select('*').eq('org_id', g.org.id).eq('employee_id', row.employee_id).eq('day', row.day)
      .order('created_at', { ascending: false }).limit(50),
  ]);
  if (!state) return NextResponse.json({ error: 'Employee not found.' }, { status: 404 });
  const current = dayView(state, tz);
  const proposed: CorrectionInput = { in: hhmmIn(row.req_in_at, tz) || current.in || null, out: hhmmIn(row.req_out_at, tz) || current.out || null, override: null };
  const preview = row.status === 'pending' ? await prepareCorrection(settings, state, proposed) : null;
  return NextResponse.json({
    request: { ...requestView(row, tz, today), employee_id: row.employee_id, employee: row.employees, cycle_closed: row.cycle_end < today },
    timezone: tz, current, payslip: state.payslip, totals_only: state.totalsOnly,
    proposed,
    preview: preview?.ok ? { code: preview.result.code, in_status: preview.result.in_status, out_missed: preview.result.out_missed, metrics: preview.result.metrics, notes: preview.result.notes }
      : preview ? { error: preview.error } : null,
    history: history ?? [],
    self: !!g.profile.employee_id && g.profile.employee_id === row.employee_id,
  });
}

/**
 * HR decision. Body:
 *  { action: 'approve', remarks? }                                   — the requested times (over the current ones)
 *  { action: 'modify', in, out, status?, remarks }                   — HR's own times / status, remarks required
 *  { action: 'reject', remarks }                                     — remarks required; attendance is not touched
 * Allowed whatever the cycle: the employee deadline never limits HR. One decision only: the database locks the
 * request and refuses a second approval (double click, two HR users at once).
 */
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const g = await guard(EDIT_ROLES);
  if (!g.ok) return g.response;
  const { id } = await params;
  if (!validId(id)) return NextResponse.json({ error: 'Request not found.' }, { status: 404 });
  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const remarks = cleanText(b.remarks);
  const { row, settings } = await load(g.org.id, id);
  if (!row) return NextResponse.json({ error: 'Request not found.' }, { status: 404 });
  if (row.status !== 'pending') return NextResponse.json({ error: 'This request was already decided or withdrawn. Refresh to see its status.', code: 'not_pending' }, { status: 409 });
  if (g.profile.employee_id && g.profile.employee_id === row.employee_id)
    return NextResponse.json({ error: 'You cannot decide your own request. Another HR user must do it.' }, { status: 403 });
  const actor = { id: g.profile.id, name: g.profile.full_name, role: g.profile.role };
  const tz = tzOf(settings);

  if (b.action === 'reject') {
    if (remarks.length < 3) return NextResponse.json({ error: 'Give the reason for rejecting (remarks are required).' }, { status: 400 });
    const { error } = await supabaseAdmin().rpc('reg_transition', {
      p: { id, org_id: g.org.id, action: 'rejected', remarks, tz, actor_id: actor.id, actor_name: actor.name, actor_role: actor.role },
    });
    if (error) {
      const e = regError(error.message);
      return NextResponse.json({ error: e?.error ?? error.message, code: e?.code }, { status: e?.status ?? 500 });
    }
    await notifyDecision(row.employee_id, row.day, 'rejected', remarks);
    return NextResponse.json({ ok: true, status: 'rejected' });
  }

  if (b.action !== 'approve' && b.action !== 'modify') return NextResponse.json({ error: 'Unknown action.' }, { status: 400 });
  const state = await loadDayState(g.org.id, row.employee_id, row.day);
  if (!state) return NextResponse.json({ error: 'Employee not found.' }, { status: 404 });
  const current = dayView(state, tz);
  let input: CorrectionInput;
  if (b.action === 'modify') {
    if (remarks.length < 3) return NextResponse.json({ error: 'Remarks are required when you change the requested times.' }, { status: 400 });
    const status = cleanText(b.status, 2);
    if (status && !DAY_CODES.includes(status as DayCode)) return NextResponse.json({ error: 'Unknown status.' }, { status: 400 });
    input = { in: cleanText(b.in, 5) || null, out: cleanText(b.out, 5) || null, override: (status || null) as DayCode | null };
  } else {
    input = { in: hhmmIn(row.req_in_at, tz) || current.in || null, out: hhmmIn(row.req_out_at, tz) || current.out || null, override: null };
  }

  const res = await applyCorrection({
    orgId: g.org.id, settings, actor, employeeId: row.employee_id, day: row.day, input,
    reason: row.reason, remarks: remarks || null,
    request: { id, modified: b.action === 'modify', requested: { type: row.type, in_at: row.req_in_at, out_at: row.req_out_at } },
  });
  if (!res.ok) return NextResponse.json({ error: res.error, code: res.code }, { status: res.status });
  await notifyDecision(row.employee_id, row.day, b.action === 'modify' ? 'modified' : 'approved', remarks || null);
  return NextResponse.json({
    ok: true, status: 'approved', code: res.result.code, notes: res.result.notes,
    warning: res.payslip ? 'A payslip for this month was already generated and has not been changed. Regenerate it in Payroll if the pay should change.' : null,
  });
}
