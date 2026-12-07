'use client';

import { Modal } from './Modal';
import { ErrorBox, Skeleton } from './ui';
import { useLoad } from '@/lib/use-load';
import { callApi } from '@/lib/api-client';
import { fmtDate } from '@/lib/dates';
import { fmtTime } from '@/lib/late';
import { ACTION_LABEL, hhmmIn, REG_TYPE_LABEL, type RegType } from '@/lib/regularisation';
import { DAY_CODE_LABEL, type DayCode } from '@/lib/day-calc';

export interface HistoryRow {
  id: string; day: string; source: 'hr_direct' | 'regularisation'; action: string; request_id: string | null;
  before: { in_at?: string | null; out_at?: string | null; code?: string | null } | null;
  requested: { type?: string; in_at?: string | null; out_at?: string | null; in?: string | null; out?: string | null; status?: string | null } | null;
  after: { in_at?: string | null; out_at?: string | null; code?: string | null } | null;
  reason: string | null; remarks: string | null; actor_name: string | null; actor_role: string | null; created_at: string;
  employees?: { name: string; emp_code: string } | null;
}

const t = (iso: string | null | undefined, tz: string) => (iso ? fmtTime(hhmmIn(iso, tz)) : '—');
const code = (c: string | null | undefined) => (c ? DAY_CODE_LABEL[c as DayCode] ?? c : '—');

/** "In 9:30 AM · Out 6:00 PM · Present" for one side of a change. */
function side(v: HistoryRow['before'], tz: string) {
  if (!v) return null;
  return `In ${t(v.in_at, tz)} · Out ${t(v.out_at, tz)}${'code' in v ? ` · ${code(v.code)}` : ''}`;
}

/** One history entry (shared by the per-day dialog and the History tab). */
export function HistoryItem({ h, tz, showEmployee }: { h: HistoryRow; tz: string; showEmployee?: boolean }) {
  const req = h.requested;
  const asked = req && (req.in_at !== undefined || req.out_at !== undefined)
    ? `In ${t(req.in_at, tz)} · Out ${t(req.out_at, tz)}`
    : req && (req.in !== undefined || req.out !== undefined) ? `In ${req.in ? fmtTime(req.in) : '—'} · Out ${req.out ? fmtTime(req.out) : '—'}${req.status ? ` · ${code(req.status)}` : ''}` : null;
  return (
    <li>
      <div><b>{ACTION_LABEL[h.action] ?? h.action}</b>
        {' '}<span className={`pill ${h.source === 'hr_direct' ? 'blue' : 'gray'}`}>{h.source === 'hr_direct' ? 'Direct HR correction' : 'Employee regularisation'}</span>
        {showEmployee && h.employees && <> · <b>{h.employees.name}</b> <span className="muted small">{h.employees.emp_code}</span> · {fmtDate(h.day)}</>}
      </div>
      <div className="meta">{h.actor_name ?? 'System'}{h.actor_role ? ` (${h.actor_role.replace('_', ' ')})` : ''} · {new Date(h.created_at).toLocaleString('en-IN', { timeZone: tz, dateStyle: 'medium', timeStyle: 'short' })}</div>
      <div className="small" style={{ marginTop: 4 }}>
        {req?.type && <div>Type: {REG_TYPE_LABEL[req.type as RegType] ?? req.type}</div>}
        {h.before && ['approved', 'modified', 'corrected', 'submitted'].includes(h.action) && <div>Original: {side(h.before, tz)}</div>}
        {asked && ['submitted', 'edited', 'approved', 'modified', 'corrected'].includes(h.action) && <div>Requested: {asked}</div>}
        {h.after && <div>Final: <b>{side(h.after, tz)}</b></div>}
        {h.reason && <div>Reason: {h.reason}</div>}
        {h.remarks && <div>HR remarks: {h.remarks}</div>}
      </div>
    </li>
  );
}

/** Every change ever made to one employee-day (permanent history). */
export function AttendanceHistoryModal({ employeeId, day, title, onClose }: { employeeId: string; day: string; title: string; onClose: () => void }) {
  const { data, loading, error, reload } = useLoad(
    () => callApi<{ history: HistoryRow[]; timezone: string }>(`/api/hr/attendance/history?employee_id=${employeeId}&day=${day}`),
    [employeeId, day],
  );
  return (
    <Modal title={`History · ${title} · ${fmtDate(day)}`} onClose={onClose}>
      {error ? <ErrorBox message={error} onRetry={reload} /> : loading && !data ? <Skeleton rows={4} /> : !data?.history.length
        ? <p className="muted">No corrections or regularisation requests for this day yet. Check-ins from the app or the web portal are shown on the Check-ins page.</p>
        : <ul className="timeline">{data.history.map(h => <HistoryItem key={h.id} h={h} tz={data.timezone} />)}</ul>}
      <div className="mfoot"><button className="btn" onClick={onClose}>Close</button></div>
    </Modal>
  );
}
