'use client';

import { useMemo, useState } from 'react';
import { ErrorBox, Skeleton } from '@/components/ui';
import { Icon } from '@/components/Icon';
import { useApp } from '@/components/AppContext';
import { EditAttendanceModal, type EmpRef } from '@/components/EditAttendanceModal';
import { AttendanceHistoryModal } from '@/components/AttendanceHistoryModal';
import { supabaseBrowser } from '@/lib/supabase/client';
import { fetchAll } from '@/lib/fetch-all';
import { useLoad } from '@/lib/use-load';
import { fmtDate, todayISO } from '@/lib/dates';
import { METHOD_LABEL } from '@/lib/checkin';
import { DAY_CODE_LABEL, type DayCode } from '@/lib/day-calc';
import type { Punch } from '@/lib/types';

type Emp = { id: string; name: string; emp_code: string; department: string | null; doj: string | null };
type Row = Punch & { employees: Emp | null };

const time = (iso: string | null | undefined) =>
  iso ? new Date(iso).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Kolkata' }) : '—';

/** 'Office Wi-Fi (Main) · Web' */
function via(r: Punch) {
  if (r.in_source === 'hr' && !r.in_method) return 'Entered by HR';
  if (!r.in_method) return '—';
  return `${METHOD_LABEL[r.in_method]}${r.in_network ? ` (${r.in_network})` : ''}${r.in_source ? ` · ${r.in_source === 'web' ? 'Web' : r.in_source === 'hr' ? 'HR' : 'App'}` : ''}`;
}

const STATUS: Record<string, [string, string]> = {
  on_time: ['ok', 'On time'], late: ['warn', 'Late · Present'], half_day: ['bad', 'Late · Half day'],
};
const CODE_TONE: Record<string, string> = { P: 'ok', A: 'bad', H: 'warn', L: 'blue', S: 'blue', W: 'gray', O: 'gray' };

function hours(a: string | null | undefined, b: string | null | undefined) {
  if (!a || !b) return '—';
  const m = Math.max(0, Math.round((new Date(b).getTime() - new Date(a).getTime()) / 60000));
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/**
 * Check-ins for one day (mobile app and web portal): who checked in, when, how, and how far from the office.
 * HR can correct any record (Edit attendance) or add a missing one (All employees view), and see every change (History).
 */
export default function CheckinsPage() {
  const { canEdit } = useApp();
  const [day, setDay] = useState(todayISO());
  const [q, setQ] = useState('');
  const [view, setView] = useState<'in' | 'all'>('in');
  const [edit, setEdit] = useState<{ emp: EmpRef | null } | null>(null);
  const [hist, setHist] = useState<EmpRef | null>(null);

  const { data, loading, error, reload } = useLoad(async () => {
    const sb = supabaseBrowser();
    const month = `${day.slice(0, 7)}-01`;
    const [punches, emps, att] = await Promise.all([
      sb.from('attendance_punches').select('*, employees(id, name, emp_code, department, doj)').eq('day', day).order('in_at'),
      view === 'all'
        ? fetchAll<Emp>((a, b) => sb.from('employees').select('id, name, emp_code, department, doj').is('archived_at', null).order('emp_code').range(a, b))
        : Promise.resolve([] as Emp[]),
      view === 'all'
        ? fetchAll<{ employee_id: string; daily: Record<string, string> | null }>((a, b) => sb.from('attendance').select('employee_id, daily').eq('month', month).range(a, b))
        : Promise.resolve([]),
    ]);
    if (punches.error) throw new Error(punches.error.message);
    return { day, view, punches: (punches.data ?? []) as Row[], emps, att };
  }, [day, view]);

  const codeOf = useMemo(() => {
    const d = String(Number(day.slice(8, 10)));
    return new Map((data?.att ?? []).map(a => [a.employee_id, a.daily?.[d] ?? null]));
  }, [data, day]);

  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const match = (e: Emp | null) => !needle || [e?.name, e?.emp_code, e?.department].some(x => (x ?? '').toLowerCase().includes(needle));
    if (view === 'in') return (data?.punches ?? []).filter(r => match(r.employees)).map(r => ({ emp: r.employees, punch: r as Row | null }));
    const byEmp = new Map((data?.punches ?? []).map(p => [p.employee_id, p]));
    return (data?.emps ?? []).filter(e => (!e.doj || e.doj <= day) && match(e)).map(e => ({ emp: e, punch: byEmp.get(e.id) ?? null }));
  }, [data, q, view, day]);

  const fresh = data && data.day === day && data.view === view;
  const ref = (e: Emp | null): EmpRef | null => (e ? { id: e.id, name: e.name, emp_code: e.emp_code } : null);

  return (
    <div className="page-in">
      <div className="page-h">
        <input type="date" value={day} max={todayISO()} onChange={e => e.target.value && setDay(e.target.value)} aria-label="Day" />
        <div className="seg" role="tablist" aria-label="Who to show">
          <button className={view === 'in' ? 'on' : ''} onClick={() => setView('in')}>Checked in</button>
          <button className={view === 'all' ? 'on' : ''} onClick={() => setView('all')}>All employees</button>
        </div>
        <input placeholder="Search name, ID, department" value={q} onChange={e => setQ(e.target.value)} style={{ minWidth: 220 }} aria-label="Search" />
        <span className="sp" />
        <span className="muted small">{loading ? 'Loading…' : `${data?.punches.length ?? 0} checked in · ${fmtDate(day)}`}</span>
        {canEdit && <button className="btn primary" onClick={() => setEdit({ emp: null })}><Icon name="plus" size={15} /> Edit attendance</button>}
      </div>
      {error ? <ErrorBox message={error} onRetry={reload} /> : !fresh ? <Skeleton rows={8} /> : (
        <div className="card">
          <h3>{view === 'in' ? 'Check-ins' : 'All employees'}</h3>
          <div className="tbl-wrap">
            <table>
              <thead><tr>
                <th>Employee</th><th>Department</th>{view === 'all' && <th>Day</th>}<th>Check in</th><th>Status</th><th>Checked in via</th><th>Check out</th><th>Time at work</th>
                {view === 'in' && <><th className="n">Distance in</th><th className="n">GPS ±</th></>}<th />
              </tr></thead>
              <tbody>
                {list.map(({ emp, punch: r }) => {
                  const code = view === 'all' && emp ? codeOf.get(emp.id) : null;
                  return (
                    <tr key={emp?.id ?? r?.id}>
                      <td><b>{emp?.name ?? '—'}</b> <span className="muted small">{emp?.emp_code}</span>{r?.corrected_at && <span className="pill blue" style={{ marginLeft: 6 }} title="Corrected by HR">Corrected</span>}</td>
                      <td>{emp?.department ?? '—'}</td>
                      {view === 'all' && <td>{code ? <span className={`pill ${CODE_TONE[code] ?? 'gray'}`}>{DAY_CODE_LABEL[code as DayCode] ?? code}</span> : <span className="muted">—</span>}</td>}
                      <td>{time(r?.in_at)}</td>
                      <td>{r?.in_status ? <span className={`pill ${STATUS[r.in_status][0]}`}>{STATUS[r.in_status][1]}</span> : <span className="muted">—</span>}</td>
                      <td title={r?.in_ip ? `IP ${r.in_ip}` : undefined}>{r ? via(r) : <span className="muted">Not checked in</span>}</td>
                      <td>{r?.out_missed && !r.out_at ? <span className="pill bad" title="Did not check out in time: the day became a half day">Missed · Half day</span> : time(r?.out_at)}</td>
                      <td>{hours(r?.in_at, r?.out_at)}</td>
                      {view === 'in' && <>
                        <td className="n">{r?.in_distance_m != null ? `${Math.round(Number(r.in_distance_m))} m` : '—'}</td>
                        <td className="n">{r?.in_accuracy_m != null ? `${Math.round(Number(r.in_accuracy_m))} m` : '—'}</td>
                      </>}
                      <td style={{ textAlign: 'right' }}>
                        <div className="row tight" style={{ justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
                          {canEdit && emp && <button className="btn sm" onClick={() => setEdit({ emp: ref(emp) })}>Edit</button>}
                          {emp && <button className="btn sm" onClick={() => setHist(ref(emp))} title="View history"><Icon name="history" size={14} /> History</button>}
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {!list.length && <tr><td colSpan={view === 'in' ? 10 : 9} className="muted" style={{ textAlign: 'center', padding: 26 }}>
                  {view === 'in' ? 'Nobody checked in on this day.' : 'No employees match.'}
                </td></tr>}
              </tbody>
            </table>
          </div>
          <p className="muted small" style={{ marginBottom: 0 }}>A check-in marks the day in Attendance automatically — Present, or Half day for a late check-in under the office timing rule (unless HR had already marked that day). <b>Edit</b> corrects check-in / check-out times or the day&apos;s status for any date, with a reason; the day is recalculated with the same rules and every change is kept in its history. Use <b>All employees</b> to add a missing record.</p>
        </div>
      )}

      {edit && <EditAttendanceModal employee={edit.emp} day={day} onClose={() => setEdit(null)} onSaved={reload} />}
      {hist && <AttendanceHistoryModal employeeId={hist.id} day={day} title={hist.name} onClose={() => setHist(null)} />}
    </div>
  );
}
