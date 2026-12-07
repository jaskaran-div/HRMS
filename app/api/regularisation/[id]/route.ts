import { NextResponse } from 'next/server';
import { mobileSession } from '@/lib/mobile';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { dayView, loadDayState } from '@/lib/attendance-correct';
import { checkRequest, cleanText, eligibility, minutesIn, regError, todayIn, zonedToUtc } from '@/lib/regularisation';
import { loadPolicies, notifySubmitted, REQUEST_COLUMNS, tzOf, type RequestRow } from '@/lib/regularisation-server';

export const dynamic = 'force-dynamic';

/**
 * Body: { action: 'edit', type, in?, out?, reason } | { action: 'withdraw' }
 * Only the employee's own pending request, and only until 11:59 PM on its cycle's last day (checked again by the
 * database clock inside the transaction, so neither a direct API call nor a changed phone clock gets around it).
 */
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const r = await mobileSession();
  if (!r.ok) return r.response;
  const { me, settings, org, profile } = r.s;
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: 'Request not found.' }, { status: 404 });
  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const tz = tzOf(settings);
  const today = todayIn(tz);

  const { data: row } = await supabaseAdmin().from('regularisation_requests').select(REQUEST_COLUMNS)
    .eq('id', id).eq('org_id', org.id).eq('employee_id', me.id).maybeSingle();
  const cur = row as RequestRow | null;
  if (!cur) return NextResponse.json({ error: 'Request not found.' }, { status: 404 });
  if (cur.status !== 'pending') return NextResponse.json({ error: 'Only pending requests can be changed.', code: 'not_pending' }, { status: 409 });
  if (cur.cycle_end < today)
    return NextResponse.json({ error: 'The regularisation cycle for this date has closed. Requests can no longer be changed or withdrawn.', code: 'closed' }, { status: 403 });

  const base = { id, org_id: org.id, employee_id: me.id, tz, actor_id: profile.id, actor_name: profile.full_name, actor_role: profile.role };
  let p: Record<string, unknown>;
  if (b.action === 'withdraw') {
    p = { ...base, action: 'withdrawn' };
  } else if (b.action === 'edit') {
    const [policies, state] = await Promise.all([loadPolicies(org.id), loadDayState(org.id, me.id, cur.day)]);
    const el = eligibility(policies, cur.day, today, me.doj);
    if (!el.ok) return NextResponse.json({ error: el.reason, code: 'closed' }, { status: 403 });
    if (!state) return NextResponse.json({ error: 'Your employee record was not found.' }, { status: 404 });
    const check = checkRequest({ type: cleanText(b.type, 20), day: cur.day, in: cleanText(b.in, 5), out: cleanText(b.out, 5), reason: cleanText(b.reason) },
      dayView(state, tz), today, minutesIn(tz));
    if (!check.ok) return NextResponse.json({ error: check.error }, { status: 400 });
    const reqIn = check.reqIn ? zonedToUtc(cur.day, check.reqIn, tz) : null;
    const reqOut = check.reqOut ? zonedToUtc(cur.day, check.reqOut, tz) : null;
    p = { ...base, action: 'edited', type: check.type, req_in_at: reqIn, req_out_at: reqOut, reason: check.reason, requested: { type: check.type, in_at: reqIn, out_at: reqOut } };
  } else {
    return NextResponse.json({ error: 'Unknown action.' }, { status: 400 });
  }

  const { error } = await supabaseAdmin().rpc('reg_transition', { p });
  if (error) {
    const e = regError(error.message);
    return NextResponse.json({ error: e?.error ?? error.message, code: e?.code }, { status: e?.status ?? 500 });
  }
  if (b.action === 'edit') await notifySubmitted(org.id, me.name, cur.day, true);
  return NextResponse.json({ ok: true });
}
