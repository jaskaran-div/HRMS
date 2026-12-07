// SERVER ONLY. Regularisation data access and notifications. Every query is scoped to the caller's organization.
import { supabaseAdmin } from './supabase/admin';
import { hrUsers, notifyUsers, usersOfEmployees } from './push';
import { fmtDay, hhmmIn, minutesIn, openCycle, daysLeft, todayIn, type Cycle, type PolicyRow, type RegStatus, type RegType } from './regularisation';
import type { Settings } from './types';

export async function loadPolicies(orgId: string): Promise<PolicyRow[]> {
  const { data, error } = await supabaseAdmin().from('regularisation_policies').select('cutoff_day, effective_month, created_at')
    .eq('org_id', orgId).order('effective_month').order('created_at');
  if (error) throw new Error(error.message);
  return (data ?? []) as PolicyRow[];
}

export interface RequestRow {
  id: string; org_id: string; employee_id: string; day: string; type: RegType;
  orig_in_at: string | null; orig_out_at: string | null; orig_code: string | null;
  req_in_at: string | null; req_out_at: string | null; reason: string; status: RegStatus;
  cycle_start: string; cycle_end: string;
  final_in_at: string | null; final_out_at: string | null; final_code: string | null; modified: boolean;
  hr_remarks: string | null; decided_by_name: string | null; decided_at: string | null;
  created_at: string; updated_at: string;
}

export const REQUEST_COLUMNS = 'id, org_id, employee_id, day, type, orig_in_at, orig_out_at, orig_code, req_in_at, req_out_at, reason, status, cycle_start, cycle_end, final_in_at, final_out_at, final_code, modified, hr_remarks, decided_by_name, decided_at, created_at, updated_at';

/** A request for the web / app: times as HH:MM in the organization's zone, and whether the employee may still change it. */
export function requestView(r: RequestRow, tz: string | null | undefined, today: string) {
  return {
    id: r.id, day: r.day, type: r.type, status: r.status, reason: r.reason, cycle_start: r.cycle_start, cycle_end: r.cycle_end,
    orig_in: hhmmIn(r.orig_in_at, tz), orig_out: hhmmIn(r.orig_out_at, tz), orig_code: r.orig_code,
    req_in: hhmmIn(r.req_in_at, tz), req_out: hhmmIn(r.req_out_at, tz),
    final_in: hhmmIn(r.final_in_at, tz), final_out: hhmmIn(r.final_out_at, tz), final_code: r.final_code, modified: r.modified,
    hr_remarks: r.hr_remarks, decided_by_name: r.decided_by_name, decided_at: r.decided_at, created_at: r.created_at, updated_at: r.updated_at,
    /** still open for the employee to edit / withdraw */
    editable: r.status === 'pending' && r.cycle_end >= today,
  };
}
export type RequestView = ReturnType<typeof requestView>;

export function cycleView(c: Cycle | null, today: string) {
  if (!c) return null;
  return { start: c.start, end: c.end, cutoff_day: c.cutoffDay, days_left: daysLeft(c, today), deadline: `11:59 PM on ${fmtDay(c.end)}` };
}

export const tzOf = (st: Pick<Settings, 'timezone'>) => st.timezone || 'Asia/Kolkata';

// ---------- notifications (in-app inbox + push, best effort: never break the action) ----------

const short = (iso: string) => fmtDay(iso);

export async function notifySubmitted(orgId: string, employeeName: string, day: string, edited = false) {
  await notifyUsers(await hrUsers(orgId), {
    kind: 'regularisation_request',
    title: edited ? 'Regularisation request edited' : 'Attendance regularisation request',
    body: `${employeeName} ${edited ? 'edited their' : 'asked to correct their'} attendance for ${short(day)}.`,
    data: {},
  });
}

export async function notifyDecision(employeeId: string, day: string, action: 'approved' | 'modified' | 'rejected', remarks?: string | null) {
  const title = action === 'rejected' ? 'Regularisation rejected' : action === 'modified' ? 'Regularisation approved with changes' : 'Regularisation approved';
  const body = action === 'rejected'
    ? `Your request for ${short(day)} was rejected${remarks ? `: ${remarks}` : '.'}`
    : `Your attendance for ${short(day)} was updated${action === 'modified' ? ' with changes by HR' : ''}${remarks ? `. HR: ${remarks}` : '.'}`;
  await notifyUsers(await usersOfEmployees([employeeId]), { kind: 'regularisation_decision', title, body, data: { screen: '/regularisation' } });
}

export async function notifyCorrected(employeeId: string, day: string, reason: string) {
  await notifyUsers(await usersOfEmployees([employeeId]), {
    kind: 'attendance_corrected', title: 'Attendance corrected by HR', body: `HR corrected your attendance for ${short(day)}: ${reason}`,
    data: { screen: '/regularisation' },
  });
}

/**
 * Deadline reminders, called by the 10-minute cron: once per organization per cycle, from 10:00 AM (organization
 * time) when 2 days or fewer are left. The reminders table makes it exactly-once even if two runs overlap.
 */
export async function sendDeadlineReminders(settings: Settings[], hasAccess: (orgId: string) => boolean, now = new Date()): Promise<number> {
  const admin = supabaseAdmin();
  const orgIds = settings.map(s => s.org_id).filter(hasAccess);
  if (!orgIds.length) return 0;
  const { data: rows, error } = await admin.from('regularisation_policies').select('org_id, cutoff_day, effective_month, created_at').in('org_id', orgIds);
  if (error || !rows?.length) return 0;
  const byOrg = new Map<string, PolicyRow[]>();
  for (const r of rows as (PolicyRow & { org_id: string })[]) byOrg.set(r.org_id, [...(byOrg.get(r.org_id) ?? []), r]);
  let sent = 0;
  for (const st of settings) {
    const policies = byOrg.get(st.org_id);
    if (!policies || !hasAccess(st.org_id)) continue;
    const tz = tzOf(st);
    const today = todayIn(tz, now);
    const c = openCycle(policies, today);
    if (!c || daysLeft(c, today) > 2 || minutesIn(tz, now) < 600) continue;
    const { data: ins } = await admin.from('regularisation_reminders').upsert({ org_id: st.org_id, cycle_end: c.end }, { onConflict: 'org_id,cycle_end', ignoreDuplicates: true }).select('org_id');
    if (!ins?.length) continue; // already sent for this cycle
    const { data: users } = await admin.from('profiles').select('id').eq('org_id', st.org_id).eq('active', true).not('employee_id', 'is', null);
    const left = daysLeft(c, today);
    await notifyUsers((users ?? []).map(u => u.id as string), {
      kind: 'regularisation_deadline',
      title: left === 0 ? 'Regularisation closes tonight' : `Regularisation closes in ${left} day${left === 1 ? '' : 's'}`,
      body: `Submit any attendance corrections for ${fmtDay(c.start)} – ${fmtDay(c.end)} before 11:59 PM on ${fmtDay(c.end)}.`,
      data: { screen: '/regularisation' },
    });
    sent++;
  }
  return sent;
}
