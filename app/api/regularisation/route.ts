import { NextResponse } from 'next/server';
import { mobileSession } from '@/lib/mobile';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { rateLimit } from '@/lib/rate-limit';
import { dayView, loadDayState } from '@/lib/attendance-correct';
import { checkRequest, cleanText, eligibility, minutesIn, openCycle, regError, todayIn, zonedToUtc } from '@/lib/regularisation';
import { cycleView, loadPolicies, notifySubmitted, REQUEST_COLUMNS, requestView, tzOf, type RequestRow } from '@/lib/regularisation-server';

export const dynamic = 'force-dynamic';

const PAGE = 20;
const STATUSES = ['pending', 'approved', 'rejected', 'withdrawn'];

/**
 * The logged-in employee's regularisation (web portal and mobile app).
 * GET ?page=1&status=pending — the open cycle, its deadline and the request history (paged).
 * GET ?day=YYYY-MM-DD        — also that day's recorded check-in / check-out and whether a request is allowed
 *                              (&only=day: without the history, for the form).
 * Every date and deadline comes from the server clock in the organization's time zone, never from the device.
 */
export async function GET(req: Request) {
  const r = await mobileSession();
  if (!r.ok) return r.response;
  const { me, settings, org } = r.s;
  const tz = tzOf(settings);
  const today = todayIn(tz);
  const sp = new URL(req.url).searchParams;
  const page = Math.max(1, Math.min(500, Number(sp.get('page')) || 1));
  const status = sp.get('status');
  const day = sp.get('day');

  let q = supabaseAdmin().from('regularisation_requests').select(REQUEST_COLUMNS, { count: 'exact' })
    .eq('org_id', org.id).eq('employee_id', me.id).order('day', { ascending: false }).order('created_at', { ascending: false })
    .range((page - 1) * PAGE, page * PAGE - 1);
  if (status && STATUSES.includes(status)) q = q.eq('status', status);
  const onlyDay = sp.get('only') === 'day';
  const [policies, { data, count, error }, state] = await Promise.all([
    loadPolicies(org.id),
    onlyDay ? Promise.resolve({ data: [], count: 0, error: null }) : q,
    day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? loadDayState(org.id, me.id, day) : Promise.resolve(null),
  ]);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const cycle = openCycle(policies, today);
  let dayInfo = null;
  if (day && state) {
    const el = eligibility(policies, day, today, me.doj);
    dayInfo = {
      date: day, ...dayView(state, tz),
      allowed: el.ok, reason: el.ok ? null : el.reason,
      cycle: el.cycle ? { start: el.cycle.start, end: el.cycle.end } : null,
      pending_id: state.pending[0]?.id ?? null,
    };
  }
  return NextResponse.json({
    today, timezone: tz, now_min: minutesIn(tz),
    configured: policies.length > 0,
    cycle: cycleView(cycle, today),
    requests: ((data ?? []) as RequestRow[]).map(x => requestView(x, tz, today)),
    total: count ?? 0, page, page_size: PAGE,
    day: dayInfo,
  });
}

/** Body: { day, type, in?: 'HH:MM', out?: 'HH:MM', reason } — submits a request for a date in the open cycle. */
export async function POST(req: Request) {
  const r = await mobileSession();
  if (!r.ok) return r.response;
  const { me, settings, org, profile } = r.s;
  if (!rateLimit(`reg:${profile.id}`, 20, 60_000)) return NextResponse.json({ error: 'Too many requests. Wait a minute and try again.' }, { status: 429 });
  const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const day = cleanText(b.day, 10);
  const tz = tzOf(settings);
  const today = todayIn(tz);

  const [policies, state] = await Promise.all([loadPolicies(org.id), /^\d{4}-\d{2}-\d{2}$/.test(day) ? loadDayState(org.id, me.id, day) : null]);
  const el = eligibility(policies, day, today, me.doj);
  if (!el.ok) return NextResponse.json({ error: el.reason, code: 'not_allowed' }, { status: 403 });
  if (!state) return NextResponse.json({ error: 'Your employee record was not found.' }, { status: 404 });
  if (state.pending.length) return NextResponse.json({ error: 'You already have a pending request for this date. Edit that one instead.', code: 'duplicate' }, { status: 409 });

  const cur = dayView(state, tz);
  const check = checkRequest({ type: cleanText(b.type, 20), day, in: cleanText(b.in, 5), out: cleanText(b.out, 5), reason: cleanText(b.reason) }, cur, today, minutesIn(tz));
  if (!check.ok) return NextResponse.json({ error: check.error }, { status: 400 });

  const reqIn = check.reqIn ? zonedToUtc(day, check.reqIn, tz) : null;
  const reqOut = check.reqOut ? zonedToUtc(day, check.reqOut, tz) : null;
  const { data, error } = await supabaseAdmin().rpc('reg_submit', {
    p: {
      org_id: org.id, employee_id: me.id, day, type: check.type, tz,
      orig_in_at: cur.in_at, orig_out_at: cur.out_at, orig_code: cur.code,
      req_in_at: reqIn, req_out_at: reqOut, reason: check.reason,
      cycle_start: el.cycle.start, cycle_end: el.cycle.end,
      actor_id: profile.id, actor_name: profile.full_name, actor_role: profile.role,
      before: { in_at: cur.in_at, out_at: cur.out_at, in_status: cur.in_status, out_missed: cur.out_missed, code: cur.code },
      requested: { type: check.type, in_at: reqIn, out_at: reqOut },
    },
  });
  if (error) {
    const e = regError(error.message);
    return NextResponse.json({ error: e?.error ?? error.message, code: e?.code }, { status: e?.status ?? 500 });
  }
  await notifySubmitted(org.id, me.name, day);
  return NextResponse.json({ ok: true, id: data });
}
