import { NextResponse } from 'next/server';
import { guard } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { ADMIN_ROLES } from '@/lib/roles';
import { STAFF_ROLES } from '@/lib/types';
import { cycleOf, addDays, effectiveMonthForChange, openCycle, policyFor, todayIn, validTimezone, type PolicyRow } from '@/lib/regularisation';
import { cycleView, loadPolicies, tzOf } from '@/lib/regularisation-server';
import type { Settings } from '@/lib/types';

export const dynamic = 'force-dynamic';

async function state(orgId: string) {
  const [{ data: st }, policies] = await Promise.all([
    supabaseAdmin().from('settings').select('timezone').eq('org_id', orgId).single(),
    loadPolicies(orgId),
  ]);
  const tz = tzOf((st ?? {}) as Pick<Settings, 'timezone'>);
  const today = todayIn(tz);
  const open = openCycle(policies, today);
  const current = open ? policyFor(policies, open.month) : null;
  // a change saved during this cycle, waiting for the next one
  const nextCycle = open ? cycleOf(policies, addDays(open.end, 1)) : null;
  const scheduled = nextCycle && current && nextCycle.cutoffDay !== current.cutoff_day ? nextCycle : null;
  return {
    timezone: tz, today, configured: policies.length > 0,
    cutoff_day: current?.cutoff_day ?? null,
    open_cycle: cycleView(open, today),
    scheduled: scheduled ? { cutoff_day: scheduled.cutoffDay, from_cycle: { start: scheduled.start, end: scheduled.end } } : null,
  };
}

/** The organization's regularisation cutoff (HR staff). */
export async function GET() {
  const g = await guard(STAFF_ROLES);
  if (!g.ok) return g.response;
  return NextResponse.json(await state(g.org.id));
}

/**
 * Body: { cutoff_day: 1–31, timezone?: IANA zone } — owners and admins (Company & Rules).
 * The cutoff is stored as a new policy row: the first one applies straight away; a change applies from the cycle after
 * the open one, so the open cycle keeps its deadline and closed cycles stay closed. Existing requests keep the cycle
 * they were submitted in.
 */
export async function POST(req: Request) {
  const g = await guard(ADMIN_ROLES);
  if (!g.ok) return g.response;
  const b = (await req.json().catch(() => ({}))) as { cutoff_day?: unknown; timezone?: unknown };
  const day = Number(b.cutoff_day);
  if (!Number.isInteger(day) || day < 1 || day > 31) return NextResponse.json({ error: 'The cutoff date must be a day of the month from 1 to 31.' }, { status: 400 });
  const admin = supabaseAdmin();

  if (b.timezone !== undefined) {
    if (!validTimezone(b.timezone)) return NextResponse.json({ error: 'Unknown time zone.' }, { status: 400 });
    const { error } = await admin.from('settings').update({ timezone: b.timezone }).eq('org_id', g.org.id);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  }

  const before = await state(g.org.id);
  const policies: PolicyRow[] = await loadPolicies(g.org.id);
  const effective = effectiveMonthForChange(policies, before.today);
  const inForce = policyFor(policies, effective);
  // same as what already applies from then: nothing to store
  if (!(inForce && inForce.cutoff_day === day && policies.length)) {
    const { error } = await admin.from('regularisation_policies').insert({
      org_id: g.org.id, cutoff_day: day, effective_month: effective, created_by: g.profile.id, created_by_name: g.profile.full_name,
    });
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  }
  return NextResponse.json({ ok: true, ...(await state(g.org.id)) });
}
