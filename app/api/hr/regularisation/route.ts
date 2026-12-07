import { NextResponse } from 'next/server';
import { guard } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { STAFF_ROLES } from '@/lib/types';
import { addDays, cleanText, cycleOf, hhmmIn, todayIn, type Cycle } from '@/lib/regularisation';
import { loadPolicies, REQUEST_COLUMNS, requestView, tzOf, type RequestRow } from '@/lib/regularisation-server';

export const dynamic = 'force-dynamic';

const PAGE = 25;
const STATUSES = ['pending', 'approved', 'rejected', 'withdrawn'];
const isDay = (v: string | null): v is string => !!v && /^\d{4}-\d{2}-\d{2}$/.test(v);

/**
 * HR: every regularisation request of the organization, newest first, with the attendance as it is now next to what
 * was asked for. Filters: status, q (employee name / ID), department, from / to (attendance date), cycle (its last
 * date), page. Also the status counts and the recent cycles for the filter.
 */
export async function GET(req: Request) {
  const g = await guard(STAFF_ROLES);
  if (!g.ok) return g.response;
  const orgId = g.org.id;
  const admin = supabaseAdmin();
  const sp = new URL(req.url).searchParams;
  const page = Math.max(1, Math.min(1000, Number(sp.get('page')) || 1));
  const status = sp.get('status');
  const q = cleanText(sp.get('q'), 60).replace(/[,()*%\\]/g, '');
  const dept = cleanText(sp.get('department'), 120);
  const from = sp.get('from'), to = sp.get('to'), cycle = sp.get('cycle');

  let list = admin.from('regularisation_requests').select(`${REQUEST_COLUMNS}, employees!inner(name, emp_code, department)`, { count: 'exact' })
    .eq('org_id', orgId);
  if (status && STATUSES.includes(status)) list = list.eq('status', status);
  if (isDay(from)) list = list.gte('day', from);
  if (isDay(to)) list = list.lte('day', to);
  if (isDay(cycle)) list = list.eq('cycle_end', cycle);
  if (dept) list = list.eq('employees.department', dept);
  if (q) list = list.or(`name.ilike.*${q}*,emp_code.ilike.*${q}*`, { referencedTable: 'employees' });
  list = list.order(status === 'pending' ? 'created_at' : 'day', { ascending: status === 'pending' }).order('created_at', { ascending: false })
    .range((page - 1) * PAGE, page * PAGE - 1);

  const [{ data: st }, policies, res, counts, { data: deps }] = await Promise.all([
    admin.from('settings').select('timezone').eq('org_id', orgId).single(),
    loadPolicies(orgId),
    list,
    Promise.all(STATUSES.map(s => admin.from('regularisation_requests').select('id', { count: 'exact', head: true }).eq('org_id', orgId).eq('status', s))),
    admin.from('employees').select('department').eq('org_id', orgId).not('department', 'is', null).limit(5000),
  ]);
  if (res.error) return NextResponse.json({ error: res.error.message }, { status: 500 });
  const tz = tzOf((st ?? {}) as { timezone?: string | null });
  const today = todayIn(tz);
  const rows = (res.data ?? []) as unknown as (RequestRow & { employees: { name: string; emp_code: string; department: string | null } })[];

  // the attendance as it is now, for each request on the page (two queries for the whole page)
  const ids = [...new Set(rows.map(r => r.employee_id))];
  const days = [...new Set(rows.map(r => r.day))];
  const months = [...new Set(rows.map(r => `${r.day.slice(0, 7)}-01`))];
  const [{ data: punches }, { data: att }] = ids.length ? await Promise.all([
    admin.from('attendance_punches').select('employee_id, day, in_at, out_at, in_status, out_missed, corrected_at').eq('org_id', orgId).in('employee_id', ids).in('day', days),
    admin.from('attendance').select('employee_id, month, daily').eq('org_id', orgId).in('employee_id', ids).in('month', months),
  ]) : [{ data: [] }, { data: [] }];
  const punchOf = new Map((punches ?? []).map(p => [`${p.employee_id}|${p.day}`, p]));
  const dailyOf = new Map((att ?? []).map(a => [`${a.employee_id}|${a.month}`, a.daily as Record<string, string> | null]));

  // the latest 12 cycles, for the filter
  const cycles: Cycle[] = [];
  if (policies.length) {
    let d = today;
    for (let i = 0; i < 12; i++) {
      const c = cycleOf(policies, d);
      if (!c) break;
      cycles.push(c);
      d = addDays(c.start, -1);
    }
  }

  return NextResponse.json({
    today, timezone: tz, page, page_size: PAGE, total: res.count ?? 0,
    counts: Object.fromEntries(STATUSES.map((s, i) => [s, counts[i].count ?? 0])),
    departments: [...new Set((deps ?? []).map(d => String(d.department).trim()).filter(Boolean))].sort(),
    cycles: cycles.map(c => ({ start: c.start, end: c.end })),
    requests: rows.map(r => {
      const p = punchOf.get(`${r.employee_id}|${r.day}`);
      return {
        ...requestView(r, tz, today), employee_id: r.employee_id, employee: r.employees,
        current: {
          in: hhmmIn(p?.in_at, tz), out: hhmmIn(p?.out_at, tz), in_status: p?.in_status ?? null, out_missed: !!p?.out_missed,
          code: dailyOf.get(`${r.employee_id}|${r.day.slice(0, 7)}-01`)?.[String(Number(r.day.slice(8, 10)))] ?? null,
          corrected: !!p?.corrected_at,
        },
        cycle_closed: r.cycle_end < today,
      };
    }),
  });
}
