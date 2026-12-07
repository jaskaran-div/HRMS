import { NextResponse } from 'next/server';
import { guard } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { STAFF_ROLES } from '@/lib/types';
import { cleanText } from '@/lib/regularisation';
import { tzOf } from '@/lib/regularisation-server';

export const dynamic = 'force-dynamic';

const PAGE = 30;
const isDay = (v: string | null): v is string => !!v && /^\d{4}-\d{2}-\d{2}$/.test(v);

/**
 * HR: attendance correction and regularisation history (permanent), newest first.
 * ?employee_id=&day=     — one employee-day (the "View history" of a record)
 * ?request_id=           — one request
 * otherwise organization-wide, with ?q= (employee), ?source=hr_direct|regularisation, ?from=, ?to=, ?page=
 */
export async function GET(req: Request) {
  const g = await guard(STAFF_ROLES);
  if (!g.ok) return g.response;
  const admin = supabaseAdmin();
  const sp = new URL(req.url).searchParams;
  const page = Math.max(1, Math.min(1000, Number(sp.get('page')) || 1));
  const employeeId = sp.get('employee_id'), day = sp.get('day'), requestId = sp.get('request_id');
  const source = sp.get('source'), from = sp.get('from'), to = sp.get('to');
  const q = cleanText(sp.get('q'), 60).replace(/[,()*%\\]/g, '');

  let list = admin.from('attendance_corrections').select('*, employees!inner(name, emp_code, department)', { count: 'exact' }).eq('org_id', g.org.id);
  if (employeeId && /^[0-9a-f-]{36}$/i.test(employeeId)) list = list.eq('employee_id', employeeId);
  if (isDay(day)) list = list.eq('day', day);
  if (requestId && /^[0-9a-f-]{36}$/i.test(requestId)) list = list.eq('request_id', requestId);
  if (source === 'hr_direct' || source === 'regularisation') list = list.eq('source', source);
  if (isDay(from)) list = list.gte('day', from);
  if (isDay(to)) list = list.lte('day', to);
  if (q) list = list.or(`name.ilike.*${q}*,emp_code.ilike.*${q}*`, { referencedTable: 'employees' });
  const [{ data, count, error }, { data: st }] = await Promise.all([
    list.order('created_at', { ascending: false }).range((page - 1) * PAGE, page * PAGE - 1),
    admin.from('settings').select('timezone').eq('org_id', g.org.id).single(),
  ]);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ history: data ?? [], total: count ?? 0, page, page_size: PAGE, timezone: tzOf((st ?? {}) as { timezone?: string | null }) });
}
