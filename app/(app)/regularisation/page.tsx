'use client';

import { useEffect, useState } from 'react';
import { useApp } from '@/components/AppContext';
import { Empty, ErrorBox, Skeleton, Spinner } from '@/components/ui';
import { Icon } from '@/components/Icon';
import { EditAttendanceModal } from '@/components/EditAttendanceModal';
import { HistoryItem, type HistoryRow } from '@/components/AttendanceHistoryModal';
import { useLoad } from '@/lib/use-load';
import { callApi, errText } from '@/lib/api-client';
import { fmtDate } from '@/lib/dates';
import { fmtTime } from '@/lib/late';
import { DAY_CODES, DAY_CODE_LABEL, fmtDuration, type DayCode, type DayMetrics } from '@/lib/day-calc';
import { fmtDay, REG_STATUS_LABEL, REG_STATUS_TONE, REG_TYPE_LABEL, type RegStatus, type RegType } from '@/lib/regularisation';

interface Current { in: string; out: string; in_status: string | null; out_missed: boolean; code: string | null; corrected?: boolean }
interface Req {
  id: string; day: string; type: RegType; status: RegStatus; reason: string; cycle_start: string; cycle_end: string;
  orig_in: string; orig_out: string; orig_code: string | null; req_in: string; req_out: string;
  final_in: string; final_out: string; final_code: string | null; modified: boolean;
  hr_remarks: string | null; decided_by_name: string | null; decided_at: string | null; created_at: string;
  employee_id: string; employee: { name: string; emp_code: string; department: string | null }; cycle_closed: boolean;
}
interface ListRes {
  today: string; timezone: string; page: number; page_size: number; total: number;
  counts: Record<RegStatus, number>; departments: string[]; cycles: { start: string; end: string }[];
  requests: (Req & { current: Current })[];
}
interface Detail {
  request: Req; timezone: string; current: Current; payslip: boolean; totals_only: boolean; self: boolean;
  proposed: { in: string | null; out: string | null };
  preview: { code: DayCode; in_status: string | null; out_missed: boolean; metrics: DayMetrics; notes: string[] } | { error: string } | null;
  history: HistoryRow[];
}

const tm = (v: string | null | undefined) => (v ? fmtTime(v) : '—');
const code = (c: string | null | undefined) => (c ? DAY_CODE_LABEL[c as DayCode] ?? c : '—');
const Pill = ({ s }: { s: RegStatus }) => <span className={`pill ${REG_STATUS_TONE[s]}`}>{REG_STATUS_LABEL[s]}</span>;

function useDebounced<T>(v: T, ms = 300): T {
  const [d, setD] = useState(v);
  useEffect(() => { const t = setTimeout(() => setD(v), ms); return () => clearTimeout(t); }, [v, ms]);
  return d;
}

/** The review drawer: original vs requested, what approving comes to, the history, and the decision. */
function ReviewDrawer({ id, canEdit, onClose, onDone }: { id: string; canEdit: boolean; onClose: () => void; onDone: () => void }) {
  const { notify } = useApp();
  const { data, loading, error, reload } = useLoad(() => callApi<Detail>(`/api/hr/regularisation/${id}`), [id]);
  const [mode, setMode] = useState<'' | 'modify' | 'reject'>('');
  const [remarks, setRemarks] = useState('');
  const [inT, setInT] = useState('');
  const [outT, setOutT] = useState('');
  const [status, setStatus] = useState<DayCode | ''>('');
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');

  useEffect(() => { if (data) { setInT(data.proposed.in ?? ''); setOutT(data.proposed.out ?? ''); } }, [data]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) onClose(); };
    document.addEventListener('keydown', k);
    return () => document.removeEventListener('keydown', k);
  }, [busy, onClose]);

  async function decide(action: 'approve' | 'modify' | 'reject') {
    if ((action === 'reject' || action === 'modify') && remarks.trim().length < 3) { setErr(action === 'reject' ? 'Give the reason for rejecting.' : 'Remarks are required when you change the times.'); return; }
    if (action === 'modify' && outT && !inT) { setErr('A check-out needs a check-in time.'); return; }
    setBusy(action); setErr('');
    try {
      const r = await callApi<{ code?: DayCode; warning?: string | null }>(`/api/hr/regularisation/${id}`, {
        body: { action, remarks: remarks.trim(), ...(action === 'modify' ? { in: inT, out: outT, status } : {}) },
      });
      notify(action === 'reject' ? 'Request rejected. The employee has been notified.'
        : `Request approved${action === 'modify' ? ' with changes' : ''}: the day is now ${r.code ? DAY_CODE_LABEL[r.code] : 'updated'}.`);
      if (r.warning) notify(r.warning, 'info');
      onDone();
      onClose();
    } catch (e) {
      setErr(errText(e));
      setBusy('');
      reload();
    }
  }

  const r = data?.request;
  const pending = r?.status === 'pending';
  const pv = data?.preview && 'code' in data.preview ? data.preview : null;
  return (
    <div className="drawer-wrap" onMouseDown={e => e.target === e.currentTarget && !busy && onClose()}>
      <aside className="drawer" role="dialog" aria-modal="true" aria-label="Regularisation request">
        <div className="drawer-h">
          <h3>{r ? <>{r.employee.name} <span className="muted small">{r.employee.emp_code}</span></> : 'Request'}</h3>
          {r && <Pill s={r.status} />}
          <button className="icon-btn" onClick={onClose} aria-label="Close" disabled={!!busy}><Icon name="x" size={16} /></button>
        </div>
        <div className="drawer-b">
          {error ? <ErrorBox message={error} onRetry={reload} /> : !data || !r ? <Skeleton rows={6} /> : (
            <>
              <div className="row tight" style={{ marginBottom: 6 }}>
                <b>{fmtDate(r.day)}</b><span className="muted">·</span><span>{REG_TYPE_LABEL[r.type]}</span>
                {r.employee.department && <span className="muted small">· {r.employee.department}</span>}
              </div>
              <div className="muted small">Cycle {fmtDay(r.cycle_start)} – {fmtDay(r.cycle_end)} {r.cycle_closed ? <span className="pill gray">Closed for the employee</span> : <span className="pill ok">Open</span>} · submitted {new Date(r.created_at).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}</div>

              <div className="cmp">
                <div>
                  <small>Attendance now</small>
                  <dl>
                    <dt>Check in</dt><dd>{tm(data.current.in)}</dd>
                    <dt>Check out</dt><dd>{data.current.out_missed && !data.current.out ? 'Missed' : tm(data.current.out)}</dd>
                    <dt>Status</dt><dd>{code(data.current.code)}</dd>
                  </dl>
                  {(data.current.in !== r.orig_in || data.current.out !== r.orig_out) && <div className="muted small" style={{ marginTop: 6 }}>When submitted: in {tm(r.orig_in)}, out {tm(r.orig_out)}</div>}
                </div>
                <div className="new">
                  <small>{pending ? 'Requested' : 'Final'}</small>
                  <dl>
                    {pending ? <>
                      <dt>Check in</dt><dd className={r.req_in ? 'chg' : ''}>{r.req_in ? tm(r.req_in) : `${tm(data.current.in)} (unchanged)`}</dd>
                      <dt>Check out</dt><dd className={r.req_out ? 'chg' : ''}>{r.req_out ? tm(r.req_out) : `${tm(data.current.out)} (unchanged)`}</dd>
                      {pv && <><dt>Would be</dt><dd>{DAY_CODE_LABEL[pv.code]} · {fmtDuration(pv.metrics.workMin)}</dd></>}
                    </> : <>
                      <dt>Check in</dt><dd>{tm(r.final_in)}</dd>
                      <dt>Check out</dt><dd>{tm(r.final_out)}</dd>
                      <dt>Status</dt><dd>{code(r.final_code)}</dd>
                    </>}
                  </dl>
                </div>
              </div>

              <div className="note" style={{ marginBottom: 10 }}><b>Employee&apos;s reason:</b> {r.reason}</div>
              {pending && pv && pv.notes.length > 0 && <div className="small muted" style={{ marginBottom: 10 }}>If approved: {pv.notes.join(' ')}</div>}
              {pending && data.preview && 'error' in data.preview && <div className="note warn" style={{ marginBottom: 10 }}>As requested this cannot be applied: {data.preview.error} Modify it or reject it.</div>}
              {r.hr_remarks && <div className="note ok" style={{ marginBottom: 10 }}><b>HR remarks{r.decided_by_name ? ` (${r.decided_by_name})` : ''}:</b> {r.hr_remarks}</div>}
              {data.payslip && pending && <div className="note warn" style={{ marginBottom: 10 }}>A payslip for this month was already generated. Approving will not change it; regenerate it in Payroll if needed.</div>}
              {data.self && pending && <div className="note bad" style={{ marginBottom: 10 }}>This is your own request. Another HR user must decide it.</div>}

              {pending && canEdit && !data.self && mode === 'modify' && (
                <div className="card" style={{ padding: 14, boxShadow: 'none' }}>
                  <div className="mgrid" style={{ gridTemplateColumns: 'repeat(auto-fit,minmax(130px,1fr))', gap: 10 }}>
                    <label>Check in<input type="time" value={inT} onChange={e => setInT(e.target.value)} /></label>
                    <label>Check out<input type="time" value={outT} onChange={e => setOutT(e.target.value)} disabled={!inT} /></label>
                    <label>Status
                      <select value={status} onChange={e => setStatus(e.target.value as DayCode | '')}>
                        <option value="">Automatic</option>
                        {DAY_CODES.map(c => <option key={c} value={c}>{DAY_CODE_LABEL[c]}</option>)}
                      </select>
                    </label>
                  </div>
                </div>
              )}
              {pending && canEdit && !data.self && (
                <label className="dlg-field">HR remarks {mode === 'reject' || mode === 'modify' ? '*' : '(optional)'}
                  <textarea rows={2} maxLength={1000} value={remarks} onChange={e => setRemarks(e.target.value)}
                    placeholder={mode === 'reject' ? 'Why it is rejected (the employee sees this)' : mode === 'modify' ? 'What you changed and why' : 'Shown to the employee'} />
                </label>
              )}
              {err && <p className="err small" role="alert">{err}</p>}

              <h4 style={{ margin: '20px 0 10px' }}>History of this day</h4>
              {data.history.length ? <ul className="timeline">{data.history.map(h => <HistoryItem key={h.id} h={h} tz={data.timezone} />)}</ul> : <p className="muted small">No history yet.</p>}
            </>
          )}
        </div>
        {r && pending && canEdit && data && !data.self && (
          <div className="drawer-f">
            {mode === '' && <>
              <button className="btn danger" onClick={() => { setMode('reject'); setErr(''); }} disabled={!!busy}>Reject…</button>
              <button className="btn" onClick={() => { setMode('modify'); setErr(''); }} disabled={!!busy}>Modify…</button>
              <button className="btn primary" onClick={() => decide('approve')} disabled={!!busy || !pv}>{busy === 'approve' ? <><Spinner size={14} /> Approving…</> : 'Approve'}</button>
            </>}
            {mode === 'reject' && <>
              <button className="btn" onClick={() => setMode('')} disabled={!!busy}>Back</button>
              <button className="btn danger-solid" onClick={() => decide('reject')} disabled={!!busy}>{busy === 'reject' ? <><Spinner size={14} /> Rejecting…</> : 'Reject request'}</button>
            </>}
            {mode === 'modify' && <>
              <button className="btn" onClick={() => setMode('')} disabled={!!busy}>Back</button>
              <button className="btn primary" onClick={() => decide('modify')} disabled={!!busy}>{busy === 'modify' ? <><Spinner size={14} /> Saving…</> : 'Approve with changes'}</button>
            </>}
          </div>
        )}
      </aside>
    </div>
  );
}

function HistoryTab() {
  const [q, setQ] = useState('');
  const [source, setSource] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(1);
  const dq = useDebounced(q);
  useEffect(() => setPage(1), [dq, source, from, to]);
  const params = new URLSearchParams({ page: String(page), ...(dq ? { q: dq } : {}), ...(source ? { source } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}) });
  const { data, loading, error, reload } = useLoad(
    () => callApi<{ history: HistoryRow[]; total: number; page_size: number; timezone: string }>(`/api/hr/attendance/history?${params}`),
    [params.toString()],
  );
  const pages = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1;
  return (
    <div className="card">
      <div className="filters">
        <input placeholder="Search employee" value={q} onChange={e => setQ(e.target.value)} aria-label="Search employee" />
        <select value={source} onChange={e => setSource(e.target.value)} aria-label="Source">
          <option value="">All sources</option><option value="hr_direct">Direct HR corrections</option><option value="regularisation">Employee regularisation</option>
        </select>
        <input type="date" value={from} onChange={e => setFrom(e.target.value)} aria-label="From date" title="Attendance date from" />
        <input type="date" value={to} onChange={e => setTo(e.target.value)} aria-label="To date" title="Attendance date to" />
      </div>
      {error ? <ErrorBox message={error} onRetry={reload} /> : loading && !data ? <Skeleton rows={6} /> : !data?.history.length
        ? <Empty icon="history" title="No history yet">Corrections and regularisation requests appear here, permanently.</Empty>
        : <>
          <ul className="timeline" style={{ opacity: loading ? 0.6 : 1 }}>{data.history.map(h => <HistoryItem key={h.id} h={h} tz={data.timezone} showEmployee />)}</ul>
          <div className="pager">
            <span>{data.total} entries</span>
            <button className="btn sm" disabled={page <= 1 || loading} onClick={() => setPage(p => p - 1)}><Icon name="chevronLeft" size={14} /> Newer</button>
            <span>Page {page} of {pages}</span>
            <button className="btn sm" disabled={page >= pages || loading} onClick={() => setPage(p => p + 1)}>Older <Icon name="chevronRight" size={14} /></button>
          </div>
        </>}
    </div>
  );
}

/** HR: attendance regularisation requests from employees, decisions, and the full correction history. */
export default function RegularisationPage() {
  const { canEdit } = useApp();
  const [tab, setTab] = useState<'requests' | 'history'>('requests');
  const [status, setStatus] = useState<RegStatus | ''>('pending');
  const [q, setQ] = useState('');
  const [dept, setDept] = useState('');
  const [cycle, setCycle] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [page, setPage] = useState(1);
  const [open, setOpen] = useState<string | null>(null);
  const [correct, setCorrect] = useState(false);
  const dq = useDebounced(q);
  useEffect(() => setPage(1), [status, dq, dept, cycle, from, to]);

  const params = new URLSearchParams({
    page: String(page), ...(status ? { status } : {}), ...(dq ? { q: dq } : {}), ...(dept ? { department: dept } : {}),
    ...(cycle ? { cycle } : {}), ...(from ? { from } : {}), ...(to ? { to } : {}),
  });
  const { data, loading, error, reload } = useLoad(() => callApi<ListRes>(`/api/hr/regularisation?${params}`), [params.toString()]);
  const pages = data ? Math.max(1, Math.ceil(data.total / data.page_size)) : 1;

  return (
    <div className="page-in">
      <div className="page-h">
        <div className="seg" role="tablist" aria-label="View">
          <button className={tab === 'requests' ? 'on' : ''} onClick={() => setTab('requests')}>Requests{data?.counts.pending ? ` (${data.counts.pending} pending)` : ''}</button>
          <button className={tab === 'history' ? 'on' : ''} onClick={() => setTab('history')}>History</button>
        </div>
        <span className="sp" />
        {canEdit && <button className="btn primary" onClick={() => setCorrect(true)}><Icon name="plus" size={15} /> Correct attendance</button>}
      </div>

      {tab === 'history' ? <HistoryTab /> : (
        <div className="card">
          <div className="row">
            <div className="seg" role="tablist" aria-label="Status">
              {(['pending', 'approved', 'rejected', 'withdrawn', ''] as const).map(s => (
                <button key={s || 'all'} className={status === s ? 'on' : ''} onClick={() => setStatus(s)}>
                  {s ? REG_STATUS_LABEL[s] : 'All'}{s && data ? ` · ${data.counts[s]}` : ''}
                </button>
              ))}
            </div>
          </div>
          <div className="filters">
            <input placeholder="Search employee name or ID" value={q} onChange={e => setQ(e.target.value)} aria-label="Search employee" />
            <select value={dept} onChange={e => setDept(e.target.value)} aria-label="Department">
              <option value="">All departments</option>{data?.departments.map(d => <option key={d} value={d}>{d}</option>)}
            </select>
            <select value={cycle} onChange={e => setCycle(e.target.value)} aria-label="Cycle">
              <option value="">All cycles</option>{data?.cycles.map(c => <option key={c.end} value={c.end}>{fmtDay(c.start)} – {fmtDay(c.end)}</option>)}
            </select>
            <input type="date" value={from} onChange={e => setFrom(e.target.value)} aria-label="Attendance date from" title="Attendance date from" />
            <input type="date" value={to} onChange={e => setTo(e.target.value)} aria-label="Attendance date to" title="Attendance date to" />
          </div>
          {error ? <ErrorBox message={error} onRetry={reload} /> : loading && !data ? <Skeleton rows={8} /> : !data?.requests.length ? (
            <Empty icon="approve" title={status === 'pending' ? 'No pending requests' : 'No requests match'}>
              {status === 'pending' ? 'Employees raise regularisation requests from their panel or the app. They show up here.' : 'Try other filters.'}
            </Empty>
          ) : (
            <>
              <div className="tbl-wrap" style={{ opacity: loading ? 0.6 : 1, transition: 'opacity .15s' }}>
                <table>
                  <thead><tr><th>Employee</th><th>Date</th><th>Type</th><th>Recorded now</th><th>Requested</th><th>Status</th><th>Cycle</th><th>Submitted</th></tr></thead>
                  <tbody>
                    {data.requests.map(r => (
                      <tr key={r.id} className="click" onClick={() => setOpen(r.id)} tabIndex={0} onKeyDown={e => e.key === 'Enter' && setOpen(r.id)}>
                        <td><b>{r.employee.name}</b> <span className="muted small">{r.employee.emp_code}</span>{r.employee.department && <div className="muted small">{r.employee.department}</div>}</td>
                        <td>{fmtDate(r.day)}</td>
                        <td>{REG_TYPE_LABEL[r.type]}</td>
                        <td>{tm(r.current.in)} – {r.current.out_missed && !r.current.out ? 'missed' : tm(r.current.out)} <span className="muted small">{code(r.current.code)}</span></td>
                        <td>{r.status === 'approved'
                          ? <>{tm(r.final_in)} – {tm(r.final_out)} <span className="muted small">{code(r.final_code)}{r.modified ? ' · modified' : ''}</span></>
                          : <><b>{r.req_in ? tm(r.req_in) : tm(r.current.in)}</b> – <b>{r.req_out ? tm(r.req_out) : tm(r.current.out)}</b></>}</td>
                        <td><Pill s={r.status} /></td>
                        <td>{r.cycle_closed ? <span className="pill gray" title={`${fmtDay(r.cycle_start)} – ${fmtDay(r.cycle_end)}`}>Closed</span> : <span className="muted small">until {fmtDay(r.cycle_end)}</span>}</td>
                        <td className="muted small">{new Date(r.created_at).toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="pager">
                <span>{data.total} request{data.total === 1 ? '' : 's'}</span>
                <button className="btn sm" disabled={page <= 1 || loading} onClick={() => setPage(p => p - 1)}><Icon name="chevronLeft" size={14} /> Previous</button>
                <span>Page {page} of {pages}</span>
                <button className="btn sm" disabled={page >= pages || loading} onClick={() => setPage(p => p + 1)}>Next <Icon name="chevronRight" size={14} /></button>
              </div>
            </>
          )}
          <p className="muted small" style={{ marginBottom: 0 }}>HR can approve, modify or reject any request at any time, including requests from closed cycles. The employee deadline (Company &amp; Rules → Attendance Regularisation Policy) only limits employees.</p>
        </div>
      )}

      {open && <ReviewDrawer id={open} canEdit={canEdit} onClose={() => setOpen(null)} onDone={reload} />}
      {correct && <EditAttendanceModal onClose={() => setCorrect(false)} onSaved={reload} />}
    </div>
  );
}
